/**
 * T-M4-B2 Batch 2 — weekly freeze suite.
 *
 * Time base: Asia/Shanghai (UTC+8, no DST).
 *   2026-01-15 (Thu) 12:00 = Date.UTC(2026, 0, 15, 4, 0, 0)
 *   week of 2026-01-15 starts Monday 2026-01-12
 *   previous week starts Monday 2026-01-05, ends Sunday 2026-01-11
 *   Monday 2026-01-12 00:00 +08:00 = Date.UTC(2026, 0, 11, 16, 0, 0)
 *
 * Every expected value is derived from `@glint/core` helpers so a date slip in
 * the fixture cannot silently pass.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { isWeekFrozen, toShanghaiDate, toShanghaiWeekStart } from '@glint/core/scoring';
import { bearer, bootstrapAdmin, createTestEnv, getJson, postJson } from './helpers/test-env.mjs';

const SECRET = '{{SECRET_batch2_freeze_secret}}';

/** Sunday 2026-01-11 23:59:00 +08:00. */
const SUNDAY_LATE = Date.UTC(2026, 0, 11, 15, 59, 0);
/** Monday 2026-01-12 00:00:00 +08:00 (exact week boundary). */
const MONDAY_START = Date.UTC(2026, 0, 11, 16, 0, 0);
/** Monday 2026-01-12 00:05:00 +08:00. */
const MONDAY_AFTER = MONDAY_START + 5 * 60_000;
/** Monday 2026-01-12 00:00:30 +08:00. */
const MONDAY_30S = MONDAY_START + 30_000;

const envs = [];

function makeEnv(initialMs) {
  const state = { nowMs: initialMs };
  const envState = createTestEnv(() => state.nowMs, { bootstrapSecret: SECRET });
  envState.nowMs = initialMs;
  envState.clock = state;
  envState.setNow = (ms) => {
    state.nowMs = ms;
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

async function setupClub(envState) {
  const admin = await bootstrapAdmin(envState);
  const app = await envState.app();
  const invite = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
  expect(invite.status).toBe(200);
  const redeem = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.json.code, displayName: '成员甲' }, envState.env);
  expect(redeem.status).toBe(200);
  return { admin, member: redeem.json };
}

async function push(envState, token, events, deviceId = 'd1') {
  const app = await envState.app();
  return postJson(app, '/api/v1/sync/push', { schemaVersion: 1, deviceId, events }, envState.env, bearer(token));
}

function quizEvent(clientEventId, questionId, localDate, historical = false) {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate,
    historical,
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

function checkinEvent(clientEventId, localDate, historical = false) {
  return {
    clientEventId,
    schemaVersion: 1,
    localDate,
    historical,
    type: 'action_checkin',
    payload: { actionId: 'a-1', bookId: 'b-1', title: '书名', note: '笔记', sharedToClub: false },
  };
}

async function overview(envState, token, weekStart) {
  const app = await envState.app();
  const path = weekStart === undefined ? '/api/v1/club/overview' : `/api/v1/club/overview?weekStart=${weekStart}`;
  const res = await getJson(app, path, envState.env, bearer(token));
  expect(res.status, path).toBe(200);
  return res.json;
}

function entryOf(overviewBody, memberId) {
  const entry = overviewBody.leaderboard.find((row) => row.memberId === memberId);
  expect(entry, `leaderboard entry ${memberId}`).toBeDefined();
  return entry;
}

function frozenRow(envState, weekStart, memberId) {
  return envState.db
    .prepare('SELECT daily_points, sprint_bonus_points, total_points, study_day_count FROM frozen_weekly_scores WHERE week_start = ? AND member_id = ?')
    .bind(weekStart, memberId)
    .first();
}

// ---------------------------------------------------------------------------

describe('calendar fixtures', () => {
  it('matches the documented Shanghai week arithmetic', () => {
    expect(toShanghaiDate(SUNDAY_LATE)).toBe('2026-01-11');
    expect(toShanghaiDate(MONDAY_START)).toBe('2026-01-12');
    expect(toShanghaiWeekStart('2026-01-15')).toBe('2026-01-12');
    expect(toShanghaiWeekStart('2026-01-11')).toBe('2026-01-05');
    expect(toShanghaiWeekStart('2026-01-12')).toBe('2026-01-12');
    // Sunday 23:59 is still in the previous week; Monday 00:00 flips.
    expect(isWeekFrozen('2026-01-11', SUNDAY_LATE)).toBe(false);
    expect(isWeekFrozen('2026-01-11', MONDAY_START)).toBe(true);
    expect(isWeekFrozen('2026-01-12', MONDAY_START)).toBe(false);
  });
});

describe('current week scoring', () => {
  it('sums quiz + reading + checkin and reports the correct study days', async () => {
    const nowMs = Date.UTC(2026, 0, 15, 4, 0, 0);
    const envState = makeEnv(nowMs);
    const { admin } = await setupClub(envState);

    const res = await push(envState, admin.token, [
      quizEvent('c-q1', 'q-1', '2026-01-13'),
      quizEvent('c-q2', 'q-2', '2026-01-14'),
      {
        clientEventId: 'c-read',
        schemaVersion: 1,
        localDate: '2026-01-13',
        historical: false,
        type: 'daily_reading',
        payload: { bookId: 'b-1', activeSeconds: 180 },
      },
      checkinEvent('c-checkin', '2026-01-15'),
    ]);
    expect(res.status).toBe(200);

    const body = await overview(envState, admin.token, '2026-01-12');
    expect(body.weekStart).toBe('2026-01-12');
    expect(body.isFrozen).toBe(false);
    expect(body.shanghaiDate).toBe('2026-01-15');
    expect(body.serverNowMs).toBe(nowMs);
    expect(body.clubName).toBe('测试书院');

    const entry = entryOf(body, admin.member.id);
    // 2 + 2 (objective) + 2 (daily reading) + 5 (checkin) = 11 across 3 days.
    expect(entry.dailyPoints).toBe(11);
    expect(entry.sprintBonusPoints).toBe(0);
    expect(entry.totalPoints).toBe(11);
    expect(entry.studyDayCount).toBe(3);
    expect(frozenRow(envState, '2026-01-12', admin.member.id)).toBeNull();
  });
});

describe('weekly freeze on Monday 00:00', () => {
  it('freezes the previous week, keeps late events out and never rewrites the snapshot', async () => {
    const envState = makeEnv(SUNDAY_LATE);
    const { admin } = await setupClub(envState);
    const memberId = admin.member.id;

    // Phase 1 — Sunday 23:59: 2 + 5 = 7 points, all in week 2026-01-05.
    const phase1 = await push(envState, admin.token, [
      quizEvent('p1-q1', 'q-1', '2026-01-11'),
      checkinEvent('p1-checkin', '2026-01-11'),
    ]);
    expect(phase1.status).toBe(200);
    for (const ack of phase1.json.acks) {
      expect(ack.scoringDate).toBe('2026-01-11');
      expect(ack.receivedAtMs).toBe(SUNDAY_LATE);
    }
    const beforeFreeze = await overview(envState, admin.token, '2026-01-05');
    // 周日晚 23:59 时 2026-01-05 仍是当前周，尚未冻结，分数来自实时计算。
    expect(beforeFreeze.weekStart).toBe('2026-01-05');
    expect(beforeFreeze.isFrozen).toBe(false);
    expect(entryOf(beforeFreeze, memberId).dailyPoints).toBe(7);
    expect(entryOf(beforeFreeze, memberId).studyDayCount).toBe(1);
    expect(frozenRow(envState, '2026-01-05', memberId)).toBeNull();

    // Phase 2 — Monday 00:00:30, current week is 2026-01-12.
    envState.setNow(MONDAY_30S);
    const currentWeek = await overview(envState, admin.token);
    expect(currentWeek.weekStart).toBe('2026-01-12');
    expect(currentWeek.isFrozen).toBe(false);
    expect(currentWeek.shanghaiDate).toBe('2026-01-12');
    expect(entryOf(currentWeek, memberId).dailyPoints).toBe(0);
    expect(entryOf(currentWeek, memberId).studyDayCount).toBe(0);

    const lastWeek = await overview(envState, admin.token, '2026-01-05');
    expect(lastWeek.isFrozen).toBe(true);
    const frozenEntry = entryOf(lastWeek, memberId);
    expect(frozenEntry.dailyPoints).toBe(7);
    expect(frozenEntry.totalPoints).toBe(7);
    expect(frozenEntry.studyDayCount).toBe(1);
    expect(frozenEntry.sprintBonusPoints).toBe(0);

    // Phase 3 — Monday 00:05, still inside the 48h window: localDate 2026-01-11.
    envState.setNow(MONDAY_AFTER);
    expect(isWeekFrozen('2026-01-11', MONDAY_AFTER)).toBe(true);
    const late = await push(envState, admin.token, [quizEvent('p3-q2', 'q-2', '2026-01-11')]);
    expect(late.status).toBe(200);
    expect(late.json.acks[0].scoringDate).toBe('2026-01-11');
    expect(late.json.acks[0].receivedAtMs).toBe(MONDAY_AFTER);

    // Physical snapshot untouched.
    expect(frozenRow(envState, '2026-01-05', memberId)).toEqual({
      daily_points: 7,
      sprint_bonus_points: 0,
      total_points: 7,
      study_day_count: 1,
    });
    expect(entryOf(await overview(envState, admin.token, '2026-01-05'), memberId).dailyPoints).toBe(7);
    // Late event does not roll forward into the new week.
    const currentAfterLate = await overview(envState, admin.token, '2026-01-12');
    expect(entryOf(currentAfterLate, memberId).dailyPoints).toBe(0);
    expect(entryOf(currentAfterLate, memberId).studyDayCount).toBe(0);

    // The late event is still pullable (state restore) and marked historical:false.
    const app = await envState.app();
    const pull = await getJson(app, '/api/v1/sync/pull?since=0&limit=50', envState.env, bearer(admin.token));
    expect(pull.status).toBe(200);
    const lateEvent = pull.json.events.find((entry) => entry.event.clientEventId === 'p3-q2');
    expect(lateEvent).toBeDefined();
    expect(lateEvent.event.payload.questionId).toBe('q-2');
    expect(lateEvent.scoringDate).toBe('2026-01-11');
    expect(lateEvent.receivedAtMs).toBe(MONDAY_AFTER);
    expect(lateEvent.serverSeq).toBe(late.json.acks[0].serverSeq);

    // Phase 4 — repeated reads and further late pushes never change the snapshot.
    envState.setNow(MONDAY_AFTER + 60_000);
    await push(envState, admin.token, [quizEvent('p4-q3', 'q-3', '2026-01-11')]);
    expect((await overview(envState, admin.token, '2026-01-05')).isFrozen).toBe(true);
    expect(entryOf(await overview(envState, admin.token, '2026-01-05'), memberId).dailyPoints).toBe(7);
    expect(frozenRow(envState, '2026-01-05', memberId).daily_points).toBe(7);
  });

  it('reads frozen history straight from the snapshot instead of recomputing', async () => {
    const envState = makeEnv(SUNDAY_LATE);
    const { admin } = await setupClub(envState);
    const memberId = admin.member.id;
    await push(envState, admin.token, [quizEvent('f-q1', 'q-1', '2026-01-11')]);
    envState.setNow(MONDAY_30S);
    await overview(envState, admin.token);
    expect(frozenRow(envState, '2026-01-05', memberId).daily_points).toBe(2);

    // White-box: a manual snapshot edit must be reflected verbatim, proving the
    // overview trusts `frozen_weekly_scores` for past weeks.
    envState.db
      .prepare('UPDATE frozen_weekly_scores SET daily_points = 99, total_points = 99 WHERE week_start = ? AND member_id = ?')
      .bind('2026-01-05', memberId)
      .run();
    const frozen = await overview(envState, admin.token, '2026-01-05');
    expect(entryOf(frozen, memberId).dailyPoints).toBe(99);
    expect(entryOf(frozen, memberId).totalPoints).toBe(99);
  });
});

describe('partial freeze recovery', () => {
  it('补齐部分归档缺失的成员快照', async () => {
    const envState = makeEnv(SUNDAY_LATE);
    const { admin, member } = await setupClub(envState);
    const memberId = member.member.id;
    const adminId = admin.member.id;

    // 周日 23:59 成员答对 q-1：+2，落在 2026-01-05 周。
    const pushed = await push(envState, member.token, [quizEvent('pr-q1', 'q-1', '2026-01-11')]);
    expect(pushed.status).toBe(200);
    expect(pushed.json.acks[0].scoringDate).toBe('2026-01-11');

    // 模拟上次归档中断：手工插入仅包含 admin 的零分快照，成员快照缺失。
    // 旧实现会因该周已有任意行而永远跳过整周归档，导致成员快照永不补齐。
    envState.db
      .prepare(
        'INSERT OR IGNORE INTO frozen_weekly_scores (week_start, member_id, daily_points, sprint_bonus_points, total_points, study_day_count, frozen_at_ms) '
          + "VALUES ('2026-01-05', ?, 0, 0, 0, 0, 0)",
      )
      .bind(adminId)
      .run();

    // 周一 00:00:30 读当前周：ensureFrozenWeeks 必须续跑补齐成员快照。
    envState.setNow(MONDAY_30S);
    await overview(envState, admin.token);

    expect(frozenRow(envState, '2026-01-05', memberId)).toEqual({
      daily_points: 2,
      sprint_bonus_points: 0,
      total_points: 2,
      study_day_count: 1,
    });
    // 既有 admin 假快照未被重算覆盖（INSERT OR IGNORE 幂等，绝不改写已冻结行）。
    expect(frozenRow(envState, '2026-01-05', adminId)).toEqual({
      daily_points: 0,
      sprint_bonus_points: 0,
      total_points: 0,
      study_day_count: 0,
    });

    // 历史周读取直接来自快照：成员 2 分 / admin 保持 0 分。
    const lastWeek = await overview(envState, admin.token, '2026-01-05');
    expect(lastWeek.isFrozen).toBe(true);
    expect(entryOf(lastWeek, memberId).dailyPoints).toBe(2);
    expect(entryOf(lastWeek, memberId).studyDayCount).toBe(1);
    expect(entryOf(lastWeek, adminId).dailyPoints).toBe(0);
    expect(entryOf(lastWeek, adminId).studyDayCount).toBe(0);
  });
});

describe('Monday 00:00 boundary precision', () => {
  it('treats Sunday 23:59:59 as previous week and Monday 00:00:00 as crossed', async () => {
    const envState = makeEnv(SUNDAY_LATE);
    const { admin } = await setupClub(envState);
    const memberId = admin.member.id;
    await push(envState, admin.token, [quizEvent('b-q1', 'q-1', '2026-01-11')]);
    expect(entryOf(await overview(envState, admin.token, '2026-01-05'), memberId).dailyPoints).toBe(2);

    // Exactly Monday 00:00:00 +08:00 — the previous week is frozen from here on.
    envState.setNow(MONDAY_START);
    const frozen = await overview(envState, admin.token, '2026-01-05');
    expect(frozen.isFrozen).toBe(true);
    expect(entryOf(frozen, memberId).dailyPoints).toBe(2);

    const late = await push(envState, admin.token, [quizEvent('b-q2', 'q-2', '2026-01-11')]);
    expect(late.status).toBe(200);
    expect(late.json.acks[0].scoringDate).toBe('2026-01-11');
    // Monday 00:00:00 is already past the boundary → zero points, no rewrite.
    expect(frozenRow(envState, '2026-01-05', memberId).daily_points).toBe(2);
    const current = await overview(envState, admin.token, '2026-01-12');
    expect(entryOf(current, memberId).dailyPoints).toBe(0);
  });
});

describe('weekStart validation', () => {
  it('rejects non-Monday and malformed weekStart with 400', async () => {
    const envState = makeEnv(MONDAY_30S);
    const { admin } = await setupClub(envState);
    const app = await envState.app();
    for (const value of ['2026-01-13', '2026-01-14', 'abc', '2026-1-12', '2026-02-30', '2026-01-12T00:00']) {
      const res = await getJson(app, `/api/v1/club/overview?weekStart=${encodeURIComponent(value)}`, envState.env, bearer(admin.token));
      expect(res.status, value).toBe(400);
      expect(res.json.errorCode, value).toBe('sync.failed_retry');
    }
    // An empty value falls back to the current week.
    const fallback = await getJson(app, '/api/v1/club/overview?weekStart=', envState.env, bearer(admin.token));
    expect(fallback.status).toBe(200);
    expect(fallback.json.weekStart).toBe('2026-01-12');
  });
});
