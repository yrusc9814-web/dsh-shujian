/**
 * T-M4-B2 Batch 2 — club aggregate suite (`/api/v1/club/*`).
 *
 * Covers the 10-member leaderboard (ordering + study days + reading progress),
 * the club feed, pokes (daily limit / cross-day recovery / read), check-in
 * likes (idempotent), shared highlights (share toggle / delete / removal) and
 * the auth gate.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { bearer, bootstrapAdmin, createTestEnv, deleteJson, getJson, postJson } from './helpers/test-env.mjs';

const SECRET = '{{SECRET_batch2_club_secret}}';
/** Thursday 2026-01-15 12:00 Asia/Shanghai; week starts 2026-01-12. */
const NOON = Date.UTC(2026, 0, 15, 4, 0, 0);
const MINUTE = 60_000;

const envs = [];

function makeEnv(initialMs = NOON) {
  const state = { nowMs: initialMs };
  const envState = createTestEnv(() => state.nowMs, { bootstrapSecret: SECRET });
  // Always-fresh accessor so assertions never read a stale clock value.
  Object.defineProperty(envState, 'nowMs', {
    configurable: true,
    get: () => state.nowMs,
  });
  envState.clock = state;
  envState.setNow = (ms) => {
    state.nowMs = ms;
  };
  envState.advance = (ms) => {
    state.nowMs += ms;
  };
  envs.push(envState);
  return envState;
}

afterAll(() => {
  for (const envState of envs) {
    try {
      envState.close();
    } catch {
      // already closed
    }
  }
});

async function createMember(envState, adminToken, displayName, avatarHue) {
  const app = await envState.app();
  const invite = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(adminToken));
  expect(invite.status).toBe(200);
  const redeem = await postJson(
    app,
    '/api/v1/auth/redeem-invite',
    avatarHue === undefined ? { code: invite.json.code, displayName } : { code: invite.json.code, displayName, avatarHue },
    envState.env,
  );
  expect(redeem.status).toBe(200);
  return redeem.json;
}

async function push(envState, token, events, deviceId = 'd1') {
  const app = await envState.app();
  return postJson(app, '/api/v1/sync/push', { schemaVersion: 1, deviceId, events }, envState.env, bearer(token));
}

function quizEvent(clientEventId, questionId, localDate) {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate,
    historical: false,
    type: 'quiz_attempt',
    payload: {
      bookId: 'b-1',
      questionId,
      questionType: 'single_choice',
      status: 'graded',
      isCorrect: true,
      aiScore: null,
    },
  };
}

function checkinEvent(clientEventId, { localDate = '2026-01-15', sharedToClub = true, historical = false, title = '书名', note = '笔记' } = {}) {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate,
    historical,
    type: 'action_checkin',
    payload: { actionId: 'a-1', bookId: 'book-x', title, note, sharedToClub },
  };
}

function highlightEvent(highlightId, { packId = 'pack-1', bookId = 'pack-1', packVersion = 1, sharedToClub = true, historical = false, quote = '句子', userNote = '感悟', clientEventId } = {}) {
  return {
    clientEventId: clientEventId ?? `hl-${highlightId}-${sharedToClub ? 'on' : 'off'}-${historical ? 'hist' : 'live'}`,
    schemaVersion: 1,
    localDate: '2026-01-15',
    historical,
    type: 'highlight_upsert',
    payload: {
      highlightId,
      bookId,
      packId,
      packVersion,
      chapterIndex: 0,
      paragraphIndex: 1,
      chapterContentHash: 'hash-a',
      quote,
      userNote,
      sharedToClub,
    },
  };
}

async function overview(envState, token, query = '') {
  const app = await envState.app();
  const res = await getJson(app, `/api/v1/club/overview${query}`, envState.env, bearer(token));
  expect(res.status).toBe(200);
  return res.json;
}

function entryOf(body, memberId) {
  const entry = body.leaderboard.find((row) => row.memberId === memberId);
  expect(entry, `leaderboard entry ${memberId}`).toBeDefined();
  return entry;
}

// ---------------------------------------------------------------------------

describe('club auth gate', () => {
  it('rejects unauthenticated overview, pokes, likes and highlights', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    expect(admin.member.id).toBeTruthy();
    const app = await envState.app();
    const requests = [
      ['GET', '/api/v1/club/overview'],
      ['POST', '/api/v1/club/pokes'],
      ['POST', '/api/v1/club/pokes/read'],
      ['POST', '/api/v1/club/checkins/x/like'],
      ['GET', '/api/v1/club/books/pack-1/highlights'],
    ];
    for (const [method, path] of requests) {
      const res = await app.request(path, { method }, envState.env);
      expect(res.status, `${method} ${path}`).toBe(401);
      expect((await res.json()).errorCode, `${method} ${path}`).toBe('auth.session_ended');
    }
    expect(admin.member.id).toBeTruthy();
  });
});

describe('leaderboard', () => {
  it('ranks 10 members by total points, study days, then a deterministic tie-break', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);

    // Create members with strictly increasing createdAtMs so a createdAt-based
    // tie-break would be observable.
    const members = {};
    for (let i = 1; i <= 9; i += 1) {
      envState.advance(MINUTE);
      members[`m${i}`] = await createMember(envState, admin.token, `成员${i}`, 100 + i);
    }

    const plans = [
      [admin, [quizEvent('a1', 'q-1', '2026-01-13')]],
      [members.m1, [1, 2, 3, 4, 5].map((n) => quizEvent(`m1-${n}`, `q-${n}`, '2026-01-13'))],
      [members.m2, [
        ...['a', 'b', 'c'].map((tag) => quizEvent(`m2-${tag}`, `q-${tag}`, '2026-01-13')),
        ...['d', 'e'].map((tag) => quizEvent(`m2-${tag}`, `q-${tag}`, '2026-01-14')),
      ]],
      [members.m3, [quizEvent('m3-a', 'q-a', '2026-01-13'), quizEvent('m3-b', 'q-b', '2026-01-13')]],
      [members.m4, [quizEvent('m4-a', 'q-a', '2026-01-13'), quizEvent('m4-b', 'q-b', '2026-01-13')]],
      [members.m5, [quizEvent('m5-a', 'q-a', '2026-01-12'), quizEvent('m5-b', 'q-b', '2026-01-15')]],
      [members.m6, []],
      [members.m7, [quizEvent('m7-a', 'q-a', '2026-01-14')]],
      [members.m8, [quizEvent('m8-a', 'q-a', '2026-01-15')]],
      [members.m9, [quizEvent('m9-a', 'q-a', '2026-01-14'), quizEvent('m9-b', 'q-b', '2026-01-14'), quizEvent('m9-c', 'q-c', '2026-01-14')]],
    ];

    for (const [session, events] of plans) {
      if (events.length === 0) continue;
      const res = await push(envState, session.token, events);
      expect(res.status).toBe(200);
    }

    const body = await overview(envState, admin.token);
    expect(body.ok).toBe(true);
    expect(body.clubName).toBe('测试书院');
    expect(body.weekStart).toBe('2026-01-12');
    expect(body.isFrozen).toBe(false);
    expect(body.shanghaiDate).toBe('2026-01-15');
    expect(typeof body.serverNowMs).toBe('number');
    expect(body.leaderboard).toHaveLength(10);

    // Ranks are 1..N with no gaps.
    expect(body.leaderboard.map((entry) => entry.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const expected = new Map([
      [admin.member.id, { dailyPoints: 2, studyDayCount: 1 }],
      [members.m1.member.id, { dailyPoints: 10, studyDayCount: 1 }],
      [members.m2.member.id, { dailyPoints: 10, studyDayCount: 2 }],
      [members.m3.member.id, { dailyPoints: 4, studyDayCount: 1 }],
      [members.m4.member.id, { dailyPoints: 4, studyDayCount: 1 }],
      [members.m5.member.id, { dailyPoints: 4, studyDayCount: 2 }],
      [members.m6.member.id, { dailyPoints: 0, studyDayCount: 0 }],
      [members.m7.member.id, { dailyPoints: 2, studyDayCount: 1 }],
      [members.m8.member.id, { dailyPoints: 2, studyDayCount: 1 }],
      [members.m9.member.id, { dailyPoints: 6, studyDayCount: 1 }],
    ]);
    for (const [memberId, want] of expected) {
      const entry = entryOf(body, memberId);
      expect(entry.dailyPoints, memberId).toBe(want.dailyPoints);
      expect(entry.studyDayCount, memberId).toBe(want.studyDayCount);
      expect(entry.totalPoints, memberId).toBe(want.dailyPoints);
      expect(entry.sprintBonusPoints, memberId).toBe(0);
    }

    // Point totals are non-increasing; equal totals prefer more study days.
    for (let i = 1; i < body.leaderboard.length; i += 1) {
      const prev = body.leaderboard[i - 1];
      const cur = body.leaderboard[i];
      expect(prev.totalPoints).toBeGreaterThanOrEqual(cur.totalPoints);
      if (prev.totalPoints === cur.totalPoints) {
        expect(prev.studyDayCount).toBeGreaterThanOrEqual(cur.studyDayCount);
      }
    }

    // Top two: same 10 points, m2 studied 2 days so it must lead m1.
    expect(body.leaderboard[0].memberId).toBe(members.m2.member.id);
    expect(body.leaderboard[1].memberId).toBe(members.m1.member.id);
    // 4-point group: the 2-day member leads the 1-day members.
    expect(body.leaderboard[3].memberId).toBe(members.m5.member.id);

    // Full tie (same total AND same study days): ordering must be deterministic.
    // The spec requires createdAtMs ASC here; see the `it.fails` case below which
    // pins that requirement explicitly (current src breaks ties by memberId).
    const tied = body.leaderboard.filter((entry) => entry.totalPoints === 4 && entry.studyDayCount === 1);
    expect(tied).toHaveLength(2);
    const again = await overview(envState, admin.token);
    expect(again.leaderboard.map((entry) => entry.memberId)).toEqual(body.leaderboard.map((entry) => entry.memberId));

    // Entry shape.
    const first = body.leaderboard[0];
    expect(Object.keys(first).sort()).toEqual(
      [
        'avatarHue',
        'dailyPoints',
        'displayName',
        'latestReading',
        'memberId',
        'pokedTodayByMe',
        'rank',
        'role',
        'sprintBonusPoints',
        'studyDayCount',
        'totalPoints',
      ].sort(),
    );
    expect(first.displayName).toBe('成员2');
    expect(first.avatarHue).toBe(102);
    expect(first.role).toBe('member');
    expect(first.pokedTodayByMe).toBe(false);
    expect(entryOf(body, admin.member.id).role).toBe('admin');
    expect(entryOf(body, members.m6.member.id).latestReading).toBeNull();
  });

  // Spec requirement: tie-break must be `totalPoints DESC, studyDayCount DESC,
  // createdAtMs ASC`. `apps/cloud/src/club.ts:168-173` sorts the last key by
  // memberId, so this case fails until src is fixed (reported separately).
  it('breaks a full tie by createdAtMs ASC (spec)', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const created = [];
    for (let i = 1; i <= 3; i += 1) {
      envState.advance(MINUTE);
      created.push(await createMember(envState, admin.token, `成员${i}`, 100 + i));
    }
    // Identical 2-point / 1-day weeks for all three.
    for (const [index, session] of created.entries()) {
      const res = await push(envState, session.token, [quizEvent(`tie-${index}`, 'q-a', '2026-01-13')]);
      expect(res.status).toBe(200);
    }

    // Force createdAtMs to contradict memberId ordering so the two rules cannot
    // coincide: the id-last member becomes the earliest member.
    const ids = created.map((session) => session.member.id);
    const sortedIds = [...ids].sort();
    const idFirst = sortedIds[0];
    const idLast = sortedIds[sortedIds.length - 1];
    envState.db.prepare('UPDATE members SET created_at_ms = ? WHERE id = ?').bind(NOON + MINUTE, idLast).run();
    envState.db.prepare('UPDATE members SET created_at_ms = ? WHERE id = ?').bind(NOON + 2 * MINUTE, sortedIds[1]).run();
    envState.db.prepare('UPDATE members SET created_at_ms = ? WHERE id = ?').bind(NOON + 3 * MINUTE, idFirst).run();

    const body = await overview(envState, admin.token);
    const tied = body.leaderboard.filter((entry) => entry.totalPoints === 2);
    expect(tied).toHaveLength(3);
    expect(tied.map((entry) => entry.memberId)).toEqual([idLast, sortedIds[1], idFirst]);
  });

  it('tracks latest reading through furthest / reset evolution', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const member = await createMember(envState, admin.token, '读书人', 210);

    const furthest = (clientEventId, resetEpoch, chapterIndex, paragraphIndex) => ({
      clientEventId,
      schemaVersion: 1,
      localDate: '2026-01-15',
      historical: false,
      type: 'reading_progress_furthest',
      payload: { bookId: 'book-x', resetEpoch, chapterIndex, paragraphIndex },
    });
    const reset = (clientEventId, resetEpoch) => ({
      clientEventId,
      schemaVersion: 1,
      localDate: '2026-01-15',
      historical: false,
      type: 'reading_progress_reset',
      payload: { bookId: 'book-x', resetEpoch },
    });

    expect((await push(envState, member.token, [furthest('rd-1', 0, 2, 5)])).status).toBe(200);
    let body = await overview(envState, admin.token);
    let reading = entryOf(body, member.member.id).latestReading;
    expect(reading).toMatchObject({
      bookKey: 'book-x',
      resetEpoch: 0,
      chapterIndex: 2,
      paragraphIndex: 5,
      updatedAtMs: envState.nowMs,
    });
    expect(reading.title).toBeNull();

    // A checkin for the same book supplies the display title.
    expect((await push(envState, member.token, [checkinEvent('rd-checkin')])).status).toBe(200);
    body = await overview(envState, admin.token);
    expect(entryOf(body, member.member.id).latestReading.title).toBe('书名');

    // Lower progress never regresses the merged state.
    expect((await push(envState, member.token, [furthest('rd-2', 0, 1, 0)])).status).toBe(200);
    body = await overview(envState, admin.token);
    reading = entryOf(body, member.member.id).latestReading;
    expect(reading).toMatchObject({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 5 });

    // New epoch resets to 0,0.
    expect((await push(envState, member.token, [reset('rd-3', 1)])).status).toBe(200);
    body = await overview(envState, admin.token);
    reading = entryOf(body, member.member.id).latestReading;
    expect(reading).toMatchObject({ bookKey: 'book-x', resetEpoch: 1, chapterIndex: 0, paragraphIndex: 0 });

    // Stale epoch reset is ignored.
    expect((await push(envState, member.token, [reset('rd-4', 0)])).status).toBe(200);
    body = await overview(envState, admin.token);
    expect(entryOf(body, member.member.id).latestReading.resetEpoch).toBe(1);

    // Progress within the new epoch is applied.
    expect((await push(envState, member.token, [furthest('rd-5', 1, 3, 1)])).status).toBe(200);
    body = await overview(envState, admin.token);
    expect(entryOf(body, member.member.id).latestReading).toMatchObject({
      resetEpoch: 1,
      chapterIndex: 3,
      paragraphIndex: 1,
    });
  });
});

describe('club feed', () => {
  it('shows only shared, non-historical check-ins from active members in newest-first order', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const memberA = await createMember(envState, admin.token, '甲', 120);
    const memberB = await createMember(envState, admin.token, '乙', 130);
    const memberC = await createMember(envState, admin.token, '丙', 140);
    const app = await envState.app();

    envState.advance(MINUTE);
    expect((await push(envState, memberA.token, [checkinEvent('ck-a', { title: '甲的书', note: '甲的笔记' })])).status).toBe(200);
    const aCreatedAt = envState.nowMs;

    envState.advance(MINUTE);
    expect((await push(envState, memberB.token, [checkinEvent('ck-b', { title: '乙的书' })])).status).toBe(200);
    const bCreatedAt = envState.nowMs;

    // Not shared, historical, and removed-member checkins must all be excluded.
    envState.advance(MINUTE);
    expect((await push(envState, memberC.token, [
      checkinEvent('ck-c-private', { sharedToClub: false }),
      checkinEvent('ck-c-historical', { historical: true }),
    ])).status).toBe(200);
    envState.advance(MINUTE);
    expect((await push(envState, memberC.token, [checkinEvent('ck-c-removed')])).status).toBe(200);

    let body = await overview(envState, admin.token);
    expect(body.feed).toHaveLength(3);
    expect(body.feed.map((item) => item.memberId)).toEqual([memberC.member.id, memberB.member.id, memberA.member.id]);
    expect(body.feed[0].createdAtMs).toBeGreaterThan(body.feed[1].createdAtMs);
    expect(body.feed[1].createdAtMs).toBe(bCreatedAt);
    expect(body.feed[2].createdAtMs).toBe(aCreatedAt);

    const item = body.feed[2];
    expect(Object.keys(item).sort()).toEqual(
      [
        'actionId',
        'avatarHue',
        'bookId',
        'checkinId',
        'createdAtMs',
        'displayName',
        'likeCount',
        'likedByMe',
        'memberId',
        'note',
        'scoringDate',
        'title',
      ].sort(),
    );
    expect(item.checkinId).toBe(`${memberA.member.id}:ck-a`);
    expect(item.displayName).toBe('甲');
    expect(item.avatarHue).toBe(120);
    expect(item.actionId).toBe('a-1');
    expect(item.bookId).toBe('book-x');
    expect(item.title).toBe('甲的书');
    expect(item.note).toBe('甲的笔记');
    expect(item.scoringDate).toBe('2026-01-15');
    expect(item.likeCount).toBe(0);
    expect(item.likedByMe).toBe(false);

    // Removing a member hides their checkins immediately.
    const removal = await deleteJson(app, `/api/v1/admin/members/${memberC.member.id}`, envState.env, bearer(admin.token));
    expect(removal.status).toBe(200);
    body = await overview(envState, admin.token);
    expect(body.feed.map((row) => row.memberId)).toEqual([memberB.member.id, memberA.member.id]);
    expect(body.leaderboard.map((row) => row.memberId)).not.toContain(memberC.member.id);
  });

  it('orders same-millisecond check-ins by serverSeq DESC', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    // Three check-ins in one batch share createdAtMs; the tie-break must be
    // serverSeq DESC (spec). `apps/cloud/src/sync.ts:396-412` writes
    // club_checkins.server_seq = 0 for every row, so this assertion documents a
    // real src defect (feed order is currently insertion order).
    const res = await push(envState, admin.token, [
      checkinEvent('ck-1', { title: '第一' }),
      checkinEvent('ck-2', { title: '第二' }),
      checkinEvent('ck-3', { title: '第三' }),
    ]);
    expect(res.status).toBe(200);
    expect(res.json.acks.map((ack) => ack.serverSeq)).toEqual([1, 2, 3]);

    const stored = envState.db
      .prepare('SELECT id, server_seq FROM club_checkins ORDER BY id ASC')
      .all().results;
    expect(stored.map((row) => row.server_seq)).toEqual([1, 2, 3]);

    const body = await overview(envState, admin.token);
    expect(body.feed.map((item) => item.title)).toEqual(['第三', '第二', '第一']);
  });
});

describe('pokes', () => {
  it('enforces one poke per member per Shanghai day, then recovers the next day', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const memberA = await createMember(envState, admin.token, '甲', 120);
    const memberB = await createMember(envState, admin.token, '乙', 130);
    const memberC = await createMember(envState, admin.token, '丙', 140);
    const app = await envState.app();

    const poke = (token, toMemberId) => postJson(app, '/api/v1/club/pokes', { toMemberId }, envState.env, bearer(token));

    const first = await poke(memberA.token, memberB.member.id);
    expect(first.status).toBe(200);
    expect(first.json.ok).toBe(true);
    expect(typeof first.json.pokeId).toBe('string');
    expect(first.json.pokeDate).toBe('2026-01-15');
    const firstPokeAt = envState.nowMs;

    // Duplicate same-day poke → 409 with the exact user-facing copy.
    const duplicate = await poke(memberA.token, memberB.member.id);
    expect(duplicate.status).toBe(409);
    expect(duplicate.json).toEqual({
      ok: false,
      errorCode: 'club.poke_daily_limit',
      message: '今天已经拍过这位书友啦，明天再来打招呼吧。',
    });

    // Self-poke and unknown targets.
    const self = await poke(memberA.token, memberA.member.id);
    expect(self.status).toBe(400);
    const missing = await poke(memberA.token, 'no-such-member');
    expect(missing.status).toBe(404);
    const blank = await poke(memberA.token, '   ');
    expect(blank.status).toBe(400);

    // Recipient view.
    let bodyB = await overview(envState, memberB.token);
    expect(bodyB.unreadPokeCount).toBe(1);
    expect(bodyB.unreadPokes).toHaveLength(1);
    expect(bodyB.unreadPokes[0]).toMatchObject({
      pokeId: first.json.pokeId,
      fromMemberId: memberA.member.id,
      displayName: '甲',
      avatarHue: 120,
      pokeDate: '2026-01-15',
      createdAtMs: firstPokeAt,
    });

    // pokedTodayByMe is viewer-relative.
    const viewA = await overview(envState, memberA.token);
    expect(entryOf(viewA, memberB.member.id).pokedTodayByMe).toBe(true);
    expect(entryOf(viewA, memberC.member.id).pokedTodayByMe).toBe(false);
    const viewC = await overview(envState, memberC.token);
    expect(entryOf(viewC, memberB.member.id).pokedTodayByMe).toBe(false);

    // Next Shanghai day: A can poke B again, B accumulates a second unread poke.
    envState.advance(86_400_000);
    const nextDay = await poke(memberA.token, memberB.member.id);
    expect(nextDay.status).toBe(200);
    expect(nextDay.json.pokeDate).toBe('2026-01-16');
    expect(nextDay.json.pokeId).not.toBe(first.json.pokeId);

    bodyB = await overview(envState, memberB.token);
    expect(bodyB.unreadPokeCount).toBe(2);
    expect(bodyB.unreadPokes.map((item) => item.pokeDate)).toEqual(['2026-01-16', '2026-01-15']);

    // Read up to the first poke only.
    const partial = await postJson(app, '/api/v1/club/pokes/read', { upToCreatedAtMs: firstPokeAt }, envState.env, bearer(memberB.token));
    expect(partial.status).toBe(200);
    expect(partial.json).toEqual({ ok: true, markedCount: 1 });
    bodyB = await overview(envState, memberB.token);
    expect(bodyB.unreadPokeCount).toBe(1);
    expect(bodyB.unreadPokes[0].pokeId).toBe(nextDay.json.pokeId);

    // Read-all is idempotent.
    const all = await postJson(app, '/api/v1/club/pokes/read', {}, envState.env, bearer(memberB.token));
    expect(all.status).toBe(200);
    expect(all.json).toEqual({ ok: true, markedCount: 1 });
    const again = await postJson(app, '/api/v1/club/pokes/read', {}, envState.env, bearer(memberB.token));
    expect(again.json).toEqual({ ok: true, markedCount: 0 });
    bodyB = await overview(envState, memberB.token);
    expect(bodyB.unreadPokeCount).toBe(0);
    expect(bodyB.unreadPokes).toEqual([]);

    // Reading B's inbox must not touch C's or B's own sent pokes.
    const cView = await overview(envState, memberC.token);
    expect(cView.unreadPokeCount).toBe(0);

    // Invalid upToCreatedAtMs is rejected (null is not a valid integer).
    for (const value of [-1, 1.5, 'x', null]) {
      const res = await postJson(app, '/api/v1/club/pokes/read', { upToCreatedAtMs: value }, envState.env, bearer(memberB.token));
      expect(res.status, String(value)).toBe(400);
      expect(res.json.errorCode, String(value)).toBe('sync.failed_retry');
    }

    // Poking a removed member is a 404.
    const removal = await deleteJson(app, `/api/v1/admin/members/${memberC.member.id}`, envState.env, bearer(admin.token));
    expect(removal.status).toBe(200);
    const removedPoke = await poke(memberA.token, memberC.member.id);
    expect(removedPoke.status).toBe(404);
  });
});

describe('check-in likes', () => {
  it('is idempotent per member and viewer-relative', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const author = await createMember(envState, admin.token, '作者', 120);
    const memberA = await createMember(envState, admin.token, '甲', 130);
    const memberB = await createMember(envState, admin.token, '乙', 140);
    const app = await envState.app();

    expect((await push(envState, author.token, [checkinEvent('ck-1')])).status).toBe(200);
    let body = await overview(envState, memberA.token);
    expect(body.feed).toHaveLength(1);
    const checkinId = body.feed[0].checkinId;
    const likePath = `/api/v1/club/checkins/${encodeURIComponent(checkinId)}/like`;

    const likeA = await postJson(app, likePath, {}, envState.env, bearer(memberA.token));
    expect(likeA.status).toBe(200);
    expect(likeA.json).toEqual({ ok: true, checkinId, liked: true, likeCount: 1 });

    // Repeat like is idempotent.
    const likeAAgain = await postJson(app, likePath, {}, envState.env, bearer(memberA.token));
    expect(likeAAgain.status).toBe(200);
    expect(likeAAgain.json).toEqual({ ok: true, checkinId, liked: true, likeCount: 1 });

    const likeB = await postJson(app, likePath, { liked: true }, envState.env, bearer(memberB.token));
    expect(likeB.status).toBe(200);
    expect(likeB.json).toEqual({ ok: true, checkinId, liked: true, likeCount: 2 });

    // likedByMe is per viewer.
    expect((await overview(envState, memberA.token)).feed[0].likedByMe).toBe(true);
    expect((await overview(envState, memberB.token)).feed[0].likedByMe).toBe(true);
    expect((await overview(envState, author.token)).feed[0].likedByMe).toBe(false);
    expect((await overview(envState, author.token)).feed[0].likeCount).toBe(2);

    // Unlike is idempotent.
    const unlikeA = await postJson(app, likePath, { liked: false }, envState.env, bearer(memberA.token));
    expect(unlikeA.status).toBe(200);
    expect(unlikeA.json).toEqual({ ok: true, checkinId, liked: false, likeCount: 1 });
    const unlikeAAgain = await postJson(app, likePath, { liked: false }, envState.env, bearer(memberA.token));
    expect(unlikeAAgain.status).toBe(200);
    expect(unlikeAAgain.json).toEqual({ ok: true, checkinId, liked: false, likeCount: 1 });
    expect((await overview(envState, memberA.token)).feed[0].likedByMe).toBe(false);

    // Unknown checkin id.
    const missing = await postJson(app, '/api/v1/club/checkins/does-not-exist/like', {}, envState.env, bearer(memberA.token));
    expect(missing.status).toBe(404);
    expect(missing.json.ok).toBe(false);

    // Invalid `liked` payload.
    const badPayload = await postJson(app, likePath, { liked: 'yes' }, envState.env, bearer(memberA.token));
    expect(badPayload.status).toBe(400);
  });

  it('excludes removed members from like counts in both feed and like responses', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const author = await createMember(envState, admin.token, '作者', 120);
    const memberA = await createMember(envState, admin.token, '甲', 130);
    const memberB = await createMember(envState, admin.token, '乙', 140);
    const app = await envState.app();

    expect((await push(envState, author.token, [checkinEvent('ck-like-removal')])).status).toBe(200);
    const body = await overview(envState, memberA.token);
    expect(body.feed).toHaveLength(1);
    const checkinId = body.feed[0].checkinId;
    const likePath = `/api/v1/club/checkins/${encodeURIComponent(checkinId)}/like`;

    // A 与 B 各点赞一次：计数为 2。
    const likeA = await postJson(app, likePath, {}, envState.env, bearer(memberA.token));
    expect(likeA.status).toBe(200);
    expect(likeA.json).toEqual({ ok: true, checkinId, liked: true, likeCount: 1 });
    const likeB = await postJson(app, likePath, {}, envState.env, bearer(memberB.token));
    expect(likeB.status).toBe(200);
    expect(likeB.json).toEqual({ ok: true, checkinId, liked: true, likeCount: 2 });
    expect((await overview(envState, author.token)).feed[0].likeCount).toBe(2);

    // admin 移除 B：其历史点赞必须立即从所有计数中消失。
    const removal = await deleteJson(app, `/api/v1/admin/members/${memberB.member.id}`, envState.env, bearer(admin.token));
    expect(removal.status).toBe(200);

    const afterRemoval = await overview(envState, author.token);
    expect(afterRemoval.feed[0].likeCount).toBe(1);
    expect(afterRemoval.feed[0].likedByMe).toBe(false);

    // 点赞接口返回的计数同样只统计 active 成员。
    const likeAAgain = await postJson(app, likePath, { liked: false }, envState.env, bearer(memberA.token));
    expect(likeAAgain.status).toBe(200);
    expect(likeAAgain.json).toEqual({ ok: true, checkinId, liked: false, likeCount: 0 });
    const likeAReturn = await postJson(app, likePath, { liked: true }, envState.env, bearer(memberA.token));
    expect(likeAReturn.status).toBe(200);
    expect(likeAReturn.json).toEqual({ ok: true, checkinId, liked: true, likeCount: 1 });
    expect((await overview(envState, memberA.token)).feed[0].likeCount).toBe(1);

    // 移除成员的 session 已被撤销，token 不再可用。
    const removedAccess = await getJson(app, '/api/v1/club/overview', envState.env, bearer(memberB.token));
    expect(removedAccess.status).toBe(401);
    expect(removedAccess.json.errorCode).toBe('auth.session_ended');
  });
});

describe('shared highlights', () => {
  it('lists shared highlights per pack and honours share toggles, delete and member removal', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const memberA = await createMember(envState, admin.token, '甲', 120);
    const memberB = await createMember(envState, admin.token, '乙', 130);
    const app = await envState.app();

    const list = async (token, packId = 'pack-1') => {
      const res = await getJson(app, `/api/v1/club/books/${encodeURIComponent(packId)}/highlights`, envState.env, bearer(token));
      return res;
    };

    expect((await push(envState, memberA.token, [highlightEvent('h1', { clientEventId: 'hl-h1-v1' })])).status).toBe(200);
    let res = await list(memberA.token);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.packId).toBe('pack-1');
    expect(res.json.highlights).toHaveLength(1);
    expect(res.json.highlights[0]).toEqual({
      highlightId: 'h1',
      memberId: memberA.member.id,
      displayName: '甲',
      avatarHue: 120,
      packId: 'pack-1',
      packVersion: 1,
      chapterIndex: 0,
      paragraphIndex: 1,
      chapterContentHash: 'hash-a',
      quote: '句子',
      userNote: '感悟',
      updatedAtMs: envState.nowMs,
    });

    // Member B shares another highlight on the same book.
    envState.advance(MINUTE);
    expect((await push(envState, memberB.token, [highlightEvent('h2', { quote: '乙的句子', userNote: '乙的感悟' })])).status).toBe(200);
    res = await list(memberA.token);
    expect(res.json.highlights.map((row) => row.highlightId)).toEqual(['h2', 'h1']);
    expect(res.json.highlights[0].memberId).toBe(memberB.member.id);

    // Other pack, unshared and historical highlights stay out of pack-1.
    expect((await push(envState, memberB.token, [
      highlightEvent('h-other', { packId: 'pack-2', bookId: 'pack-2' }),
      highlightEvent('h-private', { sharedToClub: false }),
      highlightEvent('h-hist', { historical: true }),
    ])).status).toBe(200);
    res = await list(memberA.token);
    expect(res.json.highlights.map((row) => row.highlightId).sort()).toEqual(['h1', 'h2']);
    const otherPack = await list(memberA.token, 'pack-2');
    expect(otherPack.json.highlights.map((row) => row.highlightId)).toEqual(['h-other']);

    // Un-sharing removes it immediately; re-sharing restores it.
    envState.advance(MINUTE);
    expect((await push(envState, memberA.token, [highlightEvent('h1', { sharedToClub: false, clientEventId: 'hl-h1-off' })])).status).toBe(200);
    res = await list(memberA.token);
    expect(res.json.highlights.map((row) => row.highlightId)).toEqual(['h2']);

    envState.advance(MINUTE);
    expect((await push(envState, memberA.token, [highlightEvent('h1', { sharedToClub: true, clientEventId: 'hl-h1-back' })])).status).toBe(200);
    res = await list(memberA.token);
    expect(res.json.highlights.map((row) => row.highlightId)).toEqual(['h1', 'h2']);
    expect(res.json.highlights[0].updatedAtMs).toBe(envState.nowMs);

    // Deletion removes it immediately.
    envState.advance(MINUTE);
    expect((await push(envState, memberA.token, [{
      clientEventId: 'hl-delete-1',
      schemaVersion: 1,
      localDate: '2026-01-15',
      historical: false,
      type: 'highlight_delete',
      payload: { highlightId: 'h1' },
    }])).status).toBe(200);
    res = await list(memberA.token);
    expect(res.json.highlights.map((row) => row.highlightId)).toEqual(['h2']);

    // Re-upserting a deleted highlight restores it.
    envState.advance(MINUTE);
    expect((await push(envState, memberA.token, [highlightEvent('h1', { sharedToClub: true, clientEventId: 'hl-h1-restored' })])).status).toBe(200);
    res = await list(memberA.token);
    expect(res.json.highlights.map((row) => row.highlightId)).toEqual(['h1', 'h2']);

    // Removed members disappear from the shared list.
    const removal = await deleteJson(app, `/api/v1/admin/members/${memberB.member.id}`, envState.env, bearer(admin.token));
    expect(removal.status).toBe(200);
    res = await list(admin.token);
    expect(res.json.highlights.map((row) => row.highlightId)).toEqual(['h1']);
    expect(res.json.highlights[0].memberId).toBe(memberA.member.id);
  });

  it('rejects unsafe pack ids and unauthenticated access', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();

    for (const badId of ['a..b', 'bad%20id', 'a%2Fb']) {
      const res = await app.request(`/api/v1/club/books/${badId}/highlights`, { headers: bearer(admin.token) }, envState.env);
      expect(res.status, badId).toBe(400);
      expect((await res.json()).errorCode, badId).toBe('import.glint_json_invalid');
    }

    const anonymous = await app.request('/api/v1/club/books/pack-1/highlights', undefined, envState.env);
    expect(anonymous.status).toBe(401);
  });
});
