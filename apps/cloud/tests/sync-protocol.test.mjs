/**
 * T-M4-B2 Batch 2 — sync protocol suite (`/api/v1/sync/*`).
 *
 * Covers: auth gate, push idempotency (in-batch + cross-request), cross-member
 * isolation, 48h scoring-date clamping, dual-cursor pull pagination, and
 * malformed push bodies.
 *
 * Expectations are cross-checked against `@glint/core` (never re-implemented
 * here); architecture check forbids local definitions of scoring identifiers,
 * imports are allowed.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { clampScoringDate, computeWeeklyScoreSummary, toShanghaiDate } from '@glint/core/scoring';
import { syncRecordsToDailyScoreEvents } from '@glint/core/sync';
import { bearer, bootstrapAdmin, createTestEnv, getJson, postJson } from './helpers/test-env.mjs';

const SECRET = '{{SECRET_batch2_sync_secret}}';
/** 2026-01-15 12:00 Asia/Shanghai (Thursday, week starts 2026-01-12). */
const NOON = Date.UTC(2026, 0, 15, 4, 0, 0);
const WEEK_START = '2026-01-12';

const envs = [];

/** Fresh env bound to a mutable clock (`state.nowMs`). */
function makeEnv(initialMs = NOON) {
  const state = { nowMs: initialMs };
  const envState = createTestEnv(() => state.nowMs, { bootstrapSecret: SECRET });
  envState.nowMs = initialMs;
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

/** Admin + one member via invite. */
async function setupClub(envState) {
  const admin = await bootstrapAdmin(envState);
  const app = await envState.app();
  const invite = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
  expect(invite.status).toBe(200);
  const redeem = await postJson(
    app,
    '/api/v1/auth/redeem-invite',
    { code: invite.json.code, displayName: '成员甲' },
    envState.env,
  );
  expect(redeem.status).toBe(200);
  return { admin, member: redeem.json };
}

async function push(envState, token, events, deviceId = 'd1') {
  const app = await envState.app();
  return postJson(
    app,
    '/api/v1/sync/push',
    { schemaVersion: 1, deviceId, events },
    envState.env,
    bearer(token),
  );
}

async function pullAll(envState, token) {
  const app = await envState.app();
  const res = await getJson(app, '/api/v1/sync/pull?since=0&limit=200', envState.env, bearer(token));
  expect(res.status).toBe(200);
  return res.json.events;
}

/** One correct single-choice answer. */
function quizEvent(clientEventId, questionId, overrides = {}) {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate: overrides.localDate ?? '2026-01-15',
    historical: overrides.historical ?? false,
    type: 'quiz_attempt',
    payload: {
      bookId: overrides.bookId ?? 'b-1',
      questionId,
      questionType: 'single_choice',
      status: 'graded',
      isCorrect: true,
      aiScore: null,
      ...(overrides.payload ?? {}),
    },
  };
}

function dailyReadingEvent(clientEventId, localDate = '2026-01-15') {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate,
    historical: false,
    type: 'daily_reading',
    payload: { bookId: 'b-1', activeSeconds: 180 },
  };
}

function actionCheckinEvent(clientEventId, localDate = '2026-01-15') {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate,
    historical: false,
    type: 'action_checkin',
    payload: { actionId: 'a-1', bookId: 'b-1', title: '书名', note: '笔记', sharedToClub: true },
  };
}

/** Expected week summary derived from the authoritative pulled records. */
function expectedWeek(pulledEvents, weekStart = WEEK_START) {
  const records = pulledEvents.map((entry) => ({
    event: entry.event,
    serverSeq: entry.serverSeq,
    localSeq: entry.serverSeq,
    receivedAtMs: entry.receivedAtMs,
  }));
  return computeWeeklyScoreSummary(syncRecordsToDailyScoreEvents(records), weekStart);
}

function countSyncEvents(envState) {
  return envState.db.prepare('SELECT COUNT(*) AS c FROM sync_events').first().c;
}

// ---------------------------------------------------------------------------
// 1. Auth gate
// ---------------------------------------------------------------------------

describe('sync auth gate', () => {
  it('every /sync endpoint rejects missing or bogus tokens with 401 auth.session_ended', async () => {
    const envState = makeEnv();
    await setupClub(envState);
    const app = await envState.app();
    const bogus = bearer('f'.repeat(64));
    const cases = [
      ['POST', '/api/v1/sync/push'],
      ['GET', '/api/v1/sync/pull?since=0'],
      ['GET', '/api/v1/sync/bootstrap/status?deviceId=d1'],
      ['POST', '/api/v1/sync/bootstrap/complete'],
    ];
    for (const [method, path] of cases) {
      const noToken = await app.request(path, { method }, envState.env);
      expect(noToken.status, `${method} ${path} without token`).toBe(401);
      const noTokenBody = await noToken.json();
      expect(noTokenBody.ok).toBe(false);
      expect(noTokenBody.errorCode).toBe('auth.session_ended');

      const badToken = await app.request(path, { method, headers: bogus }, envState.env);
      expect(badToken.status, `${method} ${path} with bogus token`).toBe(401);
      expect((await badToken.json()).errorCode).toBe('auth.session_ended');
    }
    // Nothing was written by the unauthenticated attempts.
    expect(countSyncEvents(envState)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Push idempotency
// ---------------------------------------------------------------------------

describe('push idempotency', () => {
  it('duplicate clientEventId in one batch and across requests writes exactly one row and one score', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);

    const first = await push(envState, admin.token, [
      quizEvent('evt-dup', 'q-1'),
      quizEvent('evt-dup', 'q-1'),
      dailyReadingEvent('evt-read'),
    ]);
    expect(first.status).toBe(200);
    expect(first.json.schemaVersion).toBe(1);
    expect(first.json.acks).toHaveLength(3);
    expect(countSyncEvents(envState)).toBe(2);

    const [ackA, ackB, ackRead] = first.json.acks;
    // In-batch duplicate resolves to the same authoritative row.
    expect(ackA.clientEventId).toBe('evt-dup');
    expect(ackB.clientEventId).toBe('evt-dup');
    expect(ackB.serverSeq).toBe(ackA.serverSeq);
    expect(ackB.scoringDate).toBe(ackA.scoringDate);
    expect(ackB.receivedAtMs).toBe(ackA.receivedAtMs);
    expect(ackA.serverSeq).toBe(1);
    // AUTOINCREMENT 会为被 IGNORE 的插入消耗序号，因此允许出现空洞；
    // 权威约束是 latestServerSeq 等于最大已入库序号，且不重复分配。
    expect(ackRead.serverSeq).toBeGreaterThan(ackA.serverSeq);
    expect(first.json.latestServerSeq).toBe(ackRead.serverSeq);
    expect(ackA.scoringDate).toBe('2026-01-15');
    expect(ackA.receivedAtMs).toBe(NOON);

    // Cross-request retry returns the identical ack and allocates no new seq.
    const retry = await push(envState, admin.token, [quizEvent('evt-dup', 'q-1'), dailyReadingEvent('evt-read')]);
    expect(retry.status).toBe(200);
    expect(retry.json.acks).toEqual([ackA, ackRead]);
    expect(retry.json.latestServerSeq).toBe(first.json.latestServerSeq);
    expect(countSyncEvents(envState)).toBe(2);

    const row = envState.db
      .prepare('SELECT server_seq, scoring_date, received_at_ms FROM sync_events WHERE client_event_id = ?')
      .bind('evt-dup')
      .first();
    expect(row).toEqual({ server_seq: 1, scoring_date: '2026-01-15', received_at_ms: NOON });

    // Score is counted once: 2 (objective) + 2 (daily reading) = 4.
    const pulled = await pullAll(envState, admin.token);
    const summary = expectedWeek(pulled);
    expect(summary.totalPoints).toBe(4);
    expect(summary.studyDayCount).toBe(1);

    const app = await envState.app();
    const overview = await getJson(app, '/api/v1/club/overview', envState.env, bearer(admin.token));
    expect(overview.status).toBe(200);
    expect(overview.json.leaderboard[0].dailyPoints).toBe(4);
    expect(overview.json.leaderboard[0].studyDayCount).toBe(1);
  });

  it('idempotent retry after time moved on keeps the original receivedAtMs and scoringDate', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const first = await push(envState, admin.token, [quizEvent('evt-stable', 'q-7', { localDate: '2026-01-14' })]);
    expect(first.status).toBe(200);

    envState.advance(3 * 86_400_000);
    const retry = await push(envState, admin.token, [quizEvent('evt-stable', 'q-7', { localDate: '2026-01-14' })]);
    expect(retry.status).toBe(200);
    expect(retry.json.acks[0]).toEqual(first.json.acks[0]);
    expect(retry.json.acks[0].scoringDate).toBe('2026-01-14');
    expect(retry.json.acks[0].receivedAtMs).toBe(NOON);
    expect(countSyncEvents(envState)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Cross-member isolation
// ---------------------------------------------------------------------------

describe('cross-member isolation', () => {
  it('same clientEventId from two members yields two rows and isolated pulls', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);

    const a = await push(envState, admin.token, [quizEvent('evt-1', 'q-1')]);
    const b = await push(envState, member.token, [quizEvent('evt-1', 'q-1')]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.json.acks[0].clientEventId).toBe('evt-1');
    expect(b.json.acks[0].clientEventId).toBe('evt-1');
    expect(a.json.acks[0].serverSeq).not.toBe(b.json.acks[0].serverSeq);
    // serverSeq 是全局自增序列；每个成员看到的是自己已入库序号的最大值。
    expect(a.json.latestServerSeq).toBe(a.json.acks[0].serverSeq);
    expect(b.json.latestServerSeq).toBe(b.json.acks[0].serverSeq);
    expect(countSyncEvents(envState)).toBe(2);

    const rows = envState.db.prepare('SELECT member_id FROM sync_events ORDER BY server_seq ASC').all().results;
    expect(rows.map((row) => row.member_id).sort()).toEqual([admin.member.id, member.member.id].sort());

    const adminPull = await pullAll(envState, admin.token);
    const memberPull = await pullAll(envState, member.token);
    expect(adminPull).toHaveLength(1);
    expect(memberPull).toHaveLength(1);
    expect(adminPull[0].memberId).toBe(admin.member.id);
    expect(memberPull[0].memberId).toBe(member.member.id);
    expect(adminPull[0].serverSeq).toBe(a.json.acks[0].serverSeq);
    expect(memberPull[0].serverSeq).toBe(b.json.acks[0].serverSeq);

    // Each member's own score only reflects their own event.
    const app = await envState.app();
    const overview = await getJson(app, '/api/v1/club/overview', envState.env, bearer(admin.token));
    for (const entry of overview.json.leaderboard) {
      expect(entry.dailyPoints).toBe(2);
      expect(entry.studyDayCount).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. 48h clamp
// ---------------------------------------------------------------------------

describe('scoring date clamping', () => {
  it('clamps too-old and future localDate to the authoritative Shanghai window', async () => {
    const envState = makeEnv(NOON);
    const { admin } = await setupClub(envState);

    const oldDate = '2026-01-01';
    const futureDate = '2099-01-01';
    const expectedOld = clampScoringDate(oldDate, NOON);
    const expectedFuture = clampScoringDate(futureDate, NOON);
    expect(expectedOld).toBe(toShanghaiDate(NOON - 48 * 3_600_000));
    expect(expectedOld).toBe('2026-01-13');
    expect(expectedFuture).toBe(toShanghaiDate(NOON));
    expect(expectedFuture).toBe('2026-01-15');

    const res = await push(envState, admin.token, [
      dailyReadingEvent('evt-old', oldDate),
      dailyReadingEvent('evt-future', futureDate),
    ]);
    expect(res.status).toBe(200);
    expect(res.json.acks[0].scoringDate).toBe(expectedOld);
    expect(res.json.acks[1].scoringDate).toBe(expectedFuture);
    expect(res.json.acks[0].receivedAtMs).toBe(NOON);
    expect(res.json.acks[1].receivedAtMs).toBe(NOON);

    const rows = envState.db
      .prepare('SELECT client_event_id, local_date, scoring_date FROM sync_events ORDER BY server_seq ASC')
      .all().results;
    expect(rows).toEqual([
      { client_event_id: 'evt-old', local_date: oldDate, scoring_date: expectedOld },
      { client_event_id: 'evt-future', local_date: futureDate, scoring_date: expectedFuture },
    ]);

    const pulled = await pullAll(envState, admin.token);
    expect(pulled[0].scoringDate).toBe(expectedOld);
    expect(pulled[1].scoringDate).toBe(expectedFuture);
    expect(pulled[0].event.localDate).toBe(oldDate);
    expect(pulled[1].event.localDate).toBe(futureDate);
  });

  it('keeps a localDate inside the 48h window untouched', async () => {
    const envState = makeEnv(NOON);
    const { admin } = await setupClub(envState);
    const res = await push(envState, admin.token, [dailyReadingEvent('evt-inside', '2026-01-14')]);
    expect(res.status).toBe(200);
    expect(res.json.acks[0].scoringDate).toBe('2026-01-14');
    expect(clampScoringDate('2026-01-14', NOON)).toBe('2026-01-14');
  });
});

// ---------------------------------------------------------------------------
// 5. Pull pagination
// ---------------------------------------------------------------------------

describe('pull pagination', () => {
  it('pages with the serverSeq cursor without gaps or duplicates', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const pushed = await push(envState, admin.token, [
      quizEvent('evt-1', 'q-1'),
      quizEvent('evt-2', 'q-2'),
      quizEvent('evt-3', 'q-3'),
      quizEvent('evt-4', 'q-4'),
      quizEvent('evt-5', 'q-5'),
    ]);
    expect(pushed.status).toBe(200);
    expect(pushed.json.latestServerSeq).toBe(5);
    expect(pushed.json.acks.map((ack) => ack.serverSeq)).toEqual([1, 2, 3, 4, 5]);

    const app = await envState.app();
    const page1 = await getJson(app, '/api/v1/sync/pull?since=0&limit=2', envState.env, bearer(admin.token));
    expect(page1.status).toBe(200);
    expect(page1.json.schemaVersion).toBe(1);
    expect(page1.json.events).toHaveLength(2);
    expect(page1.json.hasMore).toBe(true);
    expect(page1.json.latestServerSeq).toBe(5);
    expect(page1.json.events.map((entry) => entry.serverSeq)).toEqual([1, 2]);

    const page2 = await getJson(
      app,
      `/api/v1/sync/pull?since=${page1.json.events[1].serverSeq}&limit=2`,
      envState.env,
      bearer(admin.token),
    );
    expect(page2.status).toBe(200);
    expect(page2.json.events.map((entry) => entry.serverSeq)).toEqual([3, 4]);
    expect(page2.json.hasMore).toBe(true);

    const page3 = await getJson(
      app,
      `/api/v1/sync/pull?since=${page2.json.events[1].serverSeq}`,
      envState.env,
      bearer(admin.token),
    );
    expect(page3.status).toBe(200);
    expect(page3.json.events.map((entry) => entry.serverSeq)).toEqual([5]);
    expect(page3.json.hasMore).toBe(false);
    expect(page3.json.latestServerSeq).toBe(5);

    const merged = [...page1.json.events, ...page2.json.events, ...page3.json.events];
    expect(merged).toHaveLength(5);
    expect(new Set(merged.map((entry) => entry.serverSeq)).size).toBe(5);
    expect(merged.map((entry) => entry.event.clientEventId)).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-4', 'evt-5']);
    for (const entry of merged) {
      expect(entry.memberId).toBe(admin.member.id);
      expect(entry.scoringDate).toBe('2026-01-15');
      expect(entry.receivedAtMs).toBe(NOON);
      expect(entry.event.schemaVersion).toBe(1);
      expect(entry.event.historical).toBe(false);
      expect(entry.event.type).toBe('quiz_attempt');
      expect(entry.event.payload).toMatchObject({
        bookId: 'b-1',
        questionType: 'single_choice',
        status: 'graded',
        isCorrect: true,
        aiScore: null,
      });
    }
  });

  it('rejects malformed since/limit and clamps an oversized limit to 200', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    await push(envState, admin.token, [quizEvent('evt-1', 'q-1'), quizEvent('evt-2', 'q-2'), quizEvent('evt-3', 'q-3')]);

    const app = await envState.app();
    for (const query of ['since=-1', 'since=abc', 'since=1.5', 'limit=0', 'limit=x', 'limit=-3']) {
      const res = await getJson(app, `/api/v1/sync/pull?${query}`, envState.env, bearer(admin.token));
      expect(res.status, query).toBe(400);
      expect(res.json.errorCode, query).toBe('sync.failed_retry');
    }

    const clamped = await getJson(app, '/api/v1/sync/pull?since=0&limit=500', envState.env, bearer(admin.token));
    expect(clamped.status).toBe(200);
    expect(clamped.json.events).toHaveLength(3);
    expect(clamped.json.hasMore).toBe(false);

    // An empty cursor is treated as 0 (default), not as an error.
    const emptyCursor = await getJson(app, '/api/v1/sync/pull?since=&limit=', envState.env, bearer(admin.token));
    expect(emptyCursor.status).toBe(200);
    expect(emptyCursor.json.events).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// 6. Invalid push bodies
// ---------------------------------------------------------------------------

describe('push request validation', () => {
  it('rejects empty, unknown, mistyped and incomplete bodies without writing', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const app = await envState.app();

    const validEvent = quizEvent('evt-valid', 'q-1');
    const cases = [
      ['no body', undefined],
      ['empty object', {}],
      ['empty events', { schemaVersion: 1, deviceId: 'd1', events: [] }],
      ['unknown top-level field', { schemaVersion: 1, deviceId: 'd1', events: [validEvent], extra: true }],
      ['wrong top-level schemaVersion', { schemaVersion: 2, deviceId: 'd1', events: [validEvent] }],
      ['missing deviceId', { schemaVersion: 1, events: [validEvent] }],
      ['blank deviceId', { schemaVersion: 1, deviceId: '   ', events: [validEvent] }],
      ['unknown event type', {
        schemaVersion: 1,
        deviceId: 'd1',
        events: [{ ...validEvent, type: 'made_up_event' }],
      }],
      ['wrong event schemaVersion', {
        schemaVersion: 1,
        deviceId: 'd1',
        events: [{ ...validEvent, schemaVersion: 2 }],
      }],
      ['unknown event field', {
        schemaVersion: 1,
        deviceId: 'd1',
        events: [{ ...validEvent, surprise: 1 }],
      }],
      ['missing payload field', {
        schemaVersion: 1,
        deviceId: 'd1',
        events: [{ ...validEvent, payload: { bookId: 'b-1', questionId: 'q-1', questionType: 'single_choice' } }],
      }],
      ['invalid calendar date', {
        schemaVersion: 1,
        deviceId: 'd1',
        events: [{ ...validEvent, localDate: '2026-02-30' }],
      }],
      ['daily reading below minimum', {
        schemaVersion: 1,
        deviceId: 'd1',
        events: [{ ...validEvent, type: 'daily_reading', payload: { bookId: 'b-1', activeSeconds: 179 } }],
      }],
    ];

    for (const [name, body] of cases) {
      const res = await postJson(app, '/api/v1/sync/push', body, envState.env, bearer(admin.token));
      expect(res.status, name).toBe(400);
      expect(res.json.ok, name).toBe(false);
      expect(res.json.errorCode, name).toBe('sync.failed_retry');
      expect(countSyncEvents(envState), name).toBe(0);
    }

    // A well-formed batch still works afterwards.
    const ok = await push(envState, admin.token, [validEvent]);
    expect(ok.status).toBe(200);
    expect(countSyncEvents(envState)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 7. Batch atomicity for validation (partial-batch rejection)
// ---------------------------------------------------------------------------

describe('push batch validation is all-or-nothing', () => {
  it('rejects the whole batch when one event is invalid', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const res = await push(envState, admin.token, [
      quizEvent('evt-good', 'q-1'),
      { clientEventId: 'evt-bad', schemaVersion: 1, localDate: '2026-01-15', historical: false, type: 'nope', payload: {} },
    ]);
    expect(res.status).toBe(400);
    expect(res.json.errorCode).toBe('sync.failed_retry');
    expect(countSyncEvents(envState)).toBe(0);
  });

  it('checkin + quiz + reading in one batch score as the core summary predicts', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const res = await push(envState, admin.token, [
      quizEvent('evt-q1', 'q-1', { localDate: '2026-01-13' }),
      quizEvent('evt-q2', 'q-2', { localDate: '2026-01-14' }),
      dailyReadingEvent('evt-read', '2026-01-13'),
      actionCheckinEvent('evt-checkin', '2026-01-15'),
    ]);
    expect(res.status).toBe(200);

    const pulled = await pullAll(envState, admin.token);
    const summary = expectedWeek(pulled);
    // 2 + 2 (objective) + 2 (daily reading) + 5 (checkin) = 11 over 3 days.
    expect(summary.totalPoints).toBe(11);
    expect(summary.studyDayCount).toBe(3);
    expect(summary.days.map((day) => day.scoringDate)).toEqual(['2026-01-13', '2026-01-14', '2026-01-15']);

    const app = await envState.app();
    const overview = await getJson(app, '/api/v1/club/overview?weekStart=2026-01-12', envState.env, bearer(admin.token));
    expect(overview.status).toBe(200);
    const entry = overview.json.leaderboard.find((row) => row.memberId === admin.member.id);
    expect(entry.dailyPoints).toBe(summary.totalPoints);
    expect(entry.studyDayCount).toBe(summary.studyDayCount);
  });
});
