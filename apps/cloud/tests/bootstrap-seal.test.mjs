/**
 * T-M4-B2 Batch 2 — bootstrap seal suite (`/api/v1/sync/bootstrap/*`).
 *
 * Historical replay must be replayable exactly once per (member, device):
 * - historical events never score and never enter the club feed;
 * - a historical event consumes the global "first correct" slot;
 * - sealing is idempotent, immutable, and blocks *new* historical events with
 *   409 `sync.migration_interrupted` (whole batch, zero writes);
 * - devices and members are isolated from each other.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { bearer, bootstrapAdmin, createTestEnv, getJson, postJson } from './helpers/test-env.mjs';

const SECRET = '{{SECRET_batch2_seal_secret}}';
const NOON = Date.UTC(2026, 0, 15, 4, 0, 0);

const envs = [];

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

async function setupClub(envState, memberName = '成员甲') {
  const admin = await bootstrapAdmin(envState);
  const app = await envState.app();
  const invite = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
  expect(invite.status).toBe(200);
  const redeem = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.json.code, displayName: memberName }, envState.env);
  expect(redeem.status).toBe(200);
  return { admin, member: redeem.json };
}

async function push(envState, token, events, deviceId = 'd1') {
  const app = await envState.app();
  return postJson(app, '/api/v1/sync/push', { schemaVersion: 1, deviceId, events }, envState.env, bearer(token));
}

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
    },
  };
}

function checkinEvent(clientEventId, overrides = {}) {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate: overrides.localDate ?? '2026-01-15',
    historical: overrides.historical ?? false,
    type: 'action_checkin',
    payload: { actionId: 'a-1', bookId: 'b-1', title: '书名', note: '笔记', sharedToClub: true },
  };
}

async function overviewOf(envState, token, query = '') {
  const app = await envState.app();
  const res = await getJson(app, `/api/v1/club/overview${query}`, envState.env, bearer(token));
  expect(res.status).toBe(200);
  return res.json;
}

function leaderboardEntry(overview, memberId) {
  const entry = overview.leaderboard.find((row) => row.memberId === memberId);
  expect(entry, `leaderboard entry for ${memberId}`).toBeDefined();
  return entry;
}

async function bootstrapStatus(envState, token, deviceId) {
  const app = await envState.app();
  return getJson(app, `/api/v1/sync/bootstrap/status?deviceId=${encodeURIComponent(deviceId)}`, envState.env, bearer(token));
}

async function completeSeal(envState, token, deviceId, completedAtMs = NOON) {
  const app = await envState.app();
  return postJson(app, '/api/v1/sync/bootstrap/complete', { schemaVersion: 1, deviceId, completedAtMs }, envState.env, bearer(token));
}

// ---------------------------------------------------------------------------

describe('bootstrap status', () => {
  it('reports unsealed initially and requires deviceId', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);

    const status = await bootstrapStatus(envState, admin.token, 'd1');
    expect(status.status).toBe(200);
    expect(status.json).toEqual({ ok: true, deviceId: 'd1', sealed: false, completedAtMs: null });

    const app = await envState.app();
    const missing = await getJson(app, '/api/v1/sync/bootstrap/status', envState.env, bearer(admin.token));
    expect(missing.status).toBe(400);
    expect(missing.json.errorCode).toBe('sync.failed_retry');

    const blank = await getJson(app, '/api/v1/sync/bootstrap/status?deviceId=%20%20', envState.env, bearer(admin.token));
    expect(blank.status).toBe(400);

    const tooLong = await getJson(
      app,
      `/api/v1/sync/bootstrap/status?deviceId=${'x'.repeat(129)}`,
      envState.env,
      bearer(admin.token),
    );
    expect(tooLong.status).toBe(400);

    // Other devices stay unsealed and are reported independently.
    const other = await bootstrapStatus(envState, admin.token, 'd2');
    expect(other.json).toEqual({ ok: true, deviceId: 'd2', sealed: false, completedAtMs: null });
  });

  it('rejects a malformed complete body with 400', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const app = await envState.app();
    const cases = [
      ['no body', undefined],
      ['empty object', {}],
      ['wrong schemaVersion', { schemaVersion: 2, deviceId: 'd1', completedAtMs: NOON }],
      ['missing deviceId', { schemaVersion: 1, completedAtMs: NOON }],
      ['blank deviceId', { schemaVersion: 1, deviceId: '  ', completedAtMs: NOON }],
      ['missing completedAtMs', { schemaVersion: 1, deviceId: 'd1' }],
      ['negative completedAtMs', { schemaVersion: 1, deviceId: 'd1', completedAtMs: -1 }],
      ['fractional completedAtMs', { schemaVersion: 1, deviceId: 'd1', completedAtMs: 1.5 }],
      ['unknown field', { schemaVersion: 1, deviceId: 'd1', completedAtMs: NOON, extra: 1 }],
    ];
    for (const [name, body] of cases) {
      const res = await postJson(app, '/api/v1/sync/bootstrap/complete', body, envState.env, bearer(admin.token));
      expect(res.status, name).toBe(400);
      expect(res.json.errorCode, name).toBe('sync.failed_retry');
    }
    const seals = envState.db.prepare('SELECT COUNT(*) AS c FROM bootstrap_seals').first();
    expect(seals.c).toBe(0);
  });
});

describe('historical replay', () => {
  it('stores historical events, awards no points and keeps the club feed empty', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);

    const res = await push(envState, admin.token, [
      quizEvent('hist-q1', 'q-1', { historical: true }),
      checkinEvent('hist-checkin', { historical: true }),
    ]);
    expect(res.status).toBe(200);
    expect(res.json.acks).toHaveLength(2);
    for (const ack of res.json.acks) {
      expect(ack.serverSeq).toBeGreaterThan(0);
      expect(ack.scoringDate).toBe('2026-01-15');
      expect(ack.receivedAtMs).toBe(NOON);
    }

    const rows = envState.db
      .prepare('SELECT client_event_id, historical FROM sync_events ORDER BY server_seq ASC')
      .all().results;
    expect(rows).toEqual([
      { client_event_id: 'hist-q1', historical: 1 },
      { client_event_id: 'hist-checkin', historical: 1 },
    ]);

    const overview = await overviewOf(envState, admin.token);
    const entry = leaderboardEntry(overview, admin.member.id);
    expect(entry.dailyPoints).toBe(0);
    expect(entry.totalPoints).toBe(0);
    expect(entry.studyDayCount).toBe(0);
    // Even a historical checkin with sharedToClub:true must never reach the wall.
    expect(overview.feed).toEqual([]);

    // Pull still returns both events so the client can rebuild local state.
    const app = await envState.app();
    const pull = await getJson(app, '/api/v1/sync/pull?since=0&limit=50', envState.env, bearer(admin.token));
    expect(pull.status).toBe(200);
    expect(pull.json.events).toHaveLength(2);
    expect(pull.json.events.map((entry2) => entry2.event.historical)).toEqual([true, true]);
  });

  it('historical answer consumes the global first-correct slot', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);

    const hist = await push(envState, admin.token, [quizEvent('hist-q1', 'q-1', { historical: true })]);
    expect(hist.status).toBe(200);

    const live = await push(envState, admin.token, [
      quizEvent('live-q1', 'q-1'),
      quizEvent('live-q2', 'q-2'),
    ]);
    expect(live.status).toBe(200);

    const overview = await overviewOf(envState, admin.token);
    const entry = leaderboardEntry(overview, admin.member.id);
    // Only q-2 scores; q-1 was already consumed by the historical replay.
    expect(entry.dailyPoints).toBe(2);
    expect(entry.studyDayCount).toBe(1);

    const liveAgain = await push(envState, admin.token, [quizEvent('live-q1b', 'q-1')]);
    expect(liveAgain.status).toBe(200);
    const after = await overviewOf(envState, admin.token);
    expect(leaderboardEntry(after, admin.member.id).dailyPoints).toBe(2);
  });
});

describe('bootstrap sealing', () => {
  it('seals once, reports sealed status and rejects duplicate completion with 409', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    await push(envState, admin.token, [quizEvent('hist-q1', 'q-1', { historical: true })]);

    const first = await completeSeal(envState, admin.token, 'd1');
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ ok: true, sealed: true, alreadySealed: false, completedAtMs: NOON });

    const status = await bootstrapStatus(envState, admin.token, 'd1');
    expect(status.json).toEqual({ ok: true, deviceId: 'd1', sealed: true, completedAtMs: NOON });

    const sealRow = envState.db
      .prepare('SELECT completed_at_ms, sealed_at_ms FROM bootstrap_seals WHERE member_id = ? AND device_id = ?')
      .bind(admin.member.id, 'd1')
      .first();
    expect(sealRow).toEqual({ completed_at_ms: NOON, sealed_at_ms: NOON });

    // A later duplicate keeps the original timestamp and never rewrites the row.
    envState.advance(3_600_000);
    const duplicate = await completeSeal(envState, admin.token, 'd1', NOON + 5_000);
    expect(duplicate.status).toBe(409);
    expect(duplicate.json.ok).toBe(false);
    expect(duplicate.json.errorCode).toBe('sync.migration_interrupted');
    expect(duplicate.json.alreadySealed).toBe(true);
    expect(duplicate.json.completedAtMs).toBe(NOON);
    expect(typeof duplicate.json.message).toBe('string');
    expect(duplicate.json.message.length).toBeGreaterThan(0);

    const sealRowAfter = envState.db
      .prepare('SELECT completed_at_ms, sealed_at_ms FROM bootstrap_seals WHERE member_id = ? AND device_id = ?')
      .bind(admin.member.id, 'd1')
      .first();
    expect(sealRowAfter).toEqual(sealRow);
    const sealCount = envState.db.prepare('SELECT COUNT(*) AS c FROM bootstrap_seals').first();
    expect(sealCount.c).toBe(1);
  });

  it('blocks new historical events after sealing while replaying known ones idempotently', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const known = await push(envState, admin.token, [quizEvent('hist-q1', 'q-1', { historical: true })]);
    expect(known.status).toBe(200);
    const knownAck = known.json.acks[0];

    expect((await completeSeal(envState, admin.token, 'd1')).status).toBe(200);
    const rowsBefore = envState.db.prepare('SELECT COUNT(*) AS c FROM sync_events').first().c;

    // Brand new historical event -> 409, nothing written.
    const blocked = await push(envState, admin.token, [quizEvent('hist-q2', 'q-2', { historical: true })]);
    expect(blocked.status).toBe(409);
    expect(blocked.json.ok).toBe(false);
    expect(blocked.json.errorCode).toBe('sync.migration_interrupted');
    expect(envState.db.prepare('SELECT COUNT(*) AS c FROM sync_events').first().c).toBe(rowsBefore);

    // Mixed batch: one new historical event poisons the whole batch.
    const mixed = await push(envState, admin.token, [
      quizEvent('live-after-seal', 'q-3'),
      quizEvent('hist-q3', 'q-3', { historical: true }),
    ]);
    expect(mixed.status).toBe(409);
    expect(envState.db.prepare('SELECT COUNT(*) AS c FROM sync_events').first().c).toBe(rowsBefore);

    // Replaying the already-stored historical event is idempotent (200 + same ack).
    const replay = await push(envState, admin.token, [quizEvent('hist-q1', 'q-1', { historical: true })]);
    expect(replay.status).toBe(200);
    expect(replay.json.acks[0]).toEqual(knownAck);
    expect(envState.db.prepare('SELECT COUNT(*) AS c FROM sync_events').first().c).toBe(rowsBefore);

    // Non-historical events remain accepted after sealing.
    const live = await push(envState, admin.token, [quizEvent('live-ok', 'q-4')]);
    expect(live.status).toBe(200);
    expect(envState.db.prepare('SELECT COUNT(*) AS c FROM sync_events').first().c).toBe(rowsBefore + 1);

    const overview = await overviewOf(envState, admin.token);
    expect(leaderboardEntry(overview, admin.member.id).dailyPoints).toBe(2);
  });

  it('isolates seals per device and per member', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);

    expect((await completeSeal(envState, admin.token, 'd1')).status).toBe(200);

    // Same member, other device: still unsealed and free to replay history.
    const otherDevice = await bootstrapStatus(envState, admin.token, 'd2');
    expect(otherDevice.json.sealed).toBe(false);
    const otherPush = await push(envState, admin.token, [quizEvent('hist-d2', 'q-9', { historical: true })], 'd2');
    expect(otherPush.status).toBe(200);
    expect((await completeSeal(envState, admin.token, 'd2', NOON + 1_000)).status).toBe(200);

    // Different member on the same device id is unaffected by the admin's seal.
    const memberStatus = await bootstrapStatus(envState, member.token, 'd1');
    expect(memberStatus.json.sealed).toBe(false);
    const memberPush = await push(envState, member.token, [quizEvent('hist-m1', 'q-1', { historical: true })], 'd1');
    expect(memberPush.status).toBe(200);
    expect((await completeSeal(envState, member.token, 'd1', NOON + 2_000)).status).toBe(200);

    const seals = envState.db
      .prepare('SELECT member_id, device_id FROM bootstrap_seals ORDER BY device_id ASC, member_id ASC')
      .all().results;
    expect(seals).toHaveLength(3);
    expect(seals).toEqual(
      expect.arrayContaining([
        { member_id: admin.member.id, device_id: 'd1' },
        { member_id: admin.member.id, device_id: 'd2' },
        { member_id: member.member.id, device_id: 'd1' },
      ]),
    );

    // The member's own replay slot was consumed by their historical event only.
    const overview = await overviewOf(envState, member.token);
    expect(leaderboardEntry(overview, member.member.id).dailyPoints).toBe(0);
  });

  it('treats an already-stored historical id as a replay even when another device stored it', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    // Device d2 replays history first, then seals.
    const d2Push = await push(envState, admin.token, [quizEvent('hist-shared', 'q-5', { historical: true })], 'd2');
    expect(d2Push.status).toBe(200);
    expect((await completeSeal(envState, admin.token, 'd2')).status).toBe(200);
    expect((await completeSeal(envState, admin.token, 'd1')).status).toBe(200);

    // 规范只把「从未入库的 clientEventId」判为 409；该 id 已入库，故为幂等重放。
    const replay = await push(envState, admin.token, [quizEvent('hist-shared', 'q-5', { historical: true })], 'd1');
    expect(replay.status).toBe(200);
    expect(replay.json.acks[0]).toEqual(d2Push.json.acks[0]);
    expect(envState.db.prepare('SELECT COUNT(*) AS c FROM sync_events').first().c).toBe(1);

    // A genuinely unseen historical id is still refused for the sealed device.
    const fresh = await push(envState, admin.token, [quizEvent('hist-unseen', 'q-6', { historical: true })], 'd1');
    expect(fresh.status).toBe(409);
    expect(fresh.json.errorCode).toBe('sync.migration_interrupted');
  });
});
