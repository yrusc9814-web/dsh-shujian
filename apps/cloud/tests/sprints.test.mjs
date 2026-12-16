/**
 * T-M4-B5a（VAN-255）— 周末限时 10 题冲榜赛云端契约测试。
 *
 * 覆盖：
 * 1. 冻结快照：创建后升级 / 修改 R2 书包不影响当期 10 道赛题与判分；
 * 2. 防作弊：未交卷前接口绝不泄露答案（无 correctOptionIndex / correctBoolean）；
 * 3. 服务端权威 started_at + min(window_end, started_at + 330s) 截止；
 * 4. 冲榜赛不产生日常分（sync_events 零写入、日常客观题 +2/+20 不变）；
 * 5. 周一 00:00 (Asia/Shanghai) 周榜冻结前幂等结算 +50/+30/+20，sync.ts 与 club.ts 口径一致；
 * 6. 每自然周仅 1 场、权限边界、不足 10 题 400。
 */

import { afterAll, describe, expect, it } from 'vitest';
import {
  computeSprintDeadlineMs,
  DAILY_SCORE_CAPS,
  evaluateSprintSubmission,
  getSprintRankReward,
  toShanghaiDate,
  toShanghaiWeekStart,
} from '@glint/core/scoring';
import { R2Stub } from './helpers/r2-stub.mjs';
import { bearer, bootstrapAdmin, createTestEnv, getJson, postJson } from './helpers/test-env.mjs';

const SECRET = '{{SECRET_batch5a_sprint_secret}}';
/** 2026-01-16 (Fri) 12:00 Asia/Shanghai → week start 2026-01-12, Friday 18:00 仍未来到。 */
const FRIDAY_NOON = Date.UTC(2026, 0, 16, 4, 0, 0);
/** Friday 2026-01-16 18:00:00 +08:00 = Date.UTC(2026, 0, 16, 10, 0, 0). */
const FRIDAY_18 = Date.UTC(2026, 0, 16, 10, 0, 0);
/** Sunday 2026-01-18 23:59:59 +08:00. */
const SUNDAY_END_APPROX = Date.UTC(2026, 0, 18, 15, 59, 59);
/** Monday 2026-01-19 00:00:05 +08:00. */
const MONDAY_AFTER = Date.UTC(2026, 0, 18, 16, 0, 5);

const envs = [];

function makeEnv(initialMs, options = {}) {
  const state = { nowMs: initialMs };
  const envState = createTestEnv(() => state.nowMs, { bootstrapSecret: SECRET, ...options });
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

/** 构造含 12 道客观题（10 单选 + 2 判断）的合法书包。 */
function sprintPackFixture(packId, packVersion = 1, correctShift = 0) {
  const questions = [];
  for (let i = 0; i < 10; i += 1) {
    questions.push({
      id: `q-${i + 1}`,
      type: 'single_choice',
      prompt: `第 ${i + 1} 题：选择正确答案`,
      options: ['甲', '乙', '丙'],
      correctOptionIndex: (i + correctShift) % 3,
      referenceAnswer: '甲',
      explanation: `第 ${i + 1} 题解析`,
      evidenceQuote: '证据引文',
      chapterIndex: 0,
    });
  }
  questions.push({
    id: 'q-11',
    type: 'true_false',
    prompt: '第 11 题：判断题',
    correctAnswer: true,
    referenceAnswer: '正确',
    explanation: '判断题解析',
    evidenceQuote: '证据引文',
    chapterIndex: 0,
  });
  questions.push({
    id: 'q-12',
    type: 'true_false',
    prompt: '第 12 题：判断题',
    correctAnswer: false,
    referenceAnswer: '错误',
    explanation: '判断题解析',
    evidenceQuote: '证据引文',
    chapterIndex: 0,
  });
  return {
    schemaVersion: '1.0',
    packId,
    packVersion,
    book: {
      title: `冲榜测试书 v${packVersion}`,
      author: '作者',
      kind: 'literary',
      subtitle: '副标题',
      summary: '简介',
      cover: { hue: 'cobalt', motif: 'overlapping_discs' },
    },
    chapters: [{ id: 'c1', index: 0, title: '第一章', paragraphs: ['段落一', '段落二'] }],
    knowledgeCards: [{ id: 'card-1', title: '卡', frontTrigger: '前', backInsight: '后' }],
    questions,
  };
}

const PACK_ID = 'sprint-pack';

function makeBucket() {
  return new R2Stub({ [`packs/${PACK_ID}.glint.json`]: JSON.stringify(sprintPackFixture(PACK_ID, 1)) });
}

async function setupClub(envState) {
  const admin = await bootstrapAdmin(envState);
  const app = await envState.app();
  const members = [];
  for (let i = 1; i <= 2; i += 1) {
    const invite = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
    expect(invite.status).toBe(200);
    const redeem = await postJson(
      app,
      '/api/v1/auth/redeem-invite',
      { code: invite.json.code, displayName: `成员${i}` },
      envState.env,
    );
    expect(redeem.status).toBe(200);
    members.push(redeem.json);
  }
  return { admin, members };
}

function createSprint(envState, token, body) {
  return envState.app().then((app) => postJson(app, '/api/v1/admin/sprints', body, envState.env, bearer(token)));
}

function correctAnswersFor(snapshot, shift = 0) {
  return snapshot.map((question) => {
    if (question.type === 'single_choice') {
      const index = Number(question.id.replace('q-', '')) - 1;
      return { questionId: question.id, selectedOptionIndex: (index + shift) % 3 };
    }
    return {
      questionId: question.id,
      selectedBoolean: question.id === 'q-11',
    };
  });
}

// ---------------------------------------------------------------------------

describe('冲榜赛创建与权限', () => {
  it('未鉴权 401、非院长 403、未配置 BOOK_PACKS 503、书包不存在 404、不足 10 题 400', async () => {
    const envState = makeEnv(FRIDAY_NOON, { bookPacks: new R2Stub() });
    const { admin, members } = await setupClub(envState);
    const app = await envState.app();

    const unauth = await postJson(app, '/api/v1/admin/sprints', { packId: PACK_ID }, envState.env);
    expect(unauth.status).toBe(401);

    const forbidden = await createSprint(envState, members[0].token, { packId: PACK_ID });
    expect(forbidden.status).toBe(403);

    // 书包不存在
    const missing = await createSprint(envState, admin.token, { packId: 'nope' });
    expect(missing.status).toBe(404);

    // 写入不足 10 题的书包
    const small = sprintPackFixture('small-pack', 1);
    small.questions = small.questions.slice(0, 3);
    envState.env.BOOK_PACKS.put('packs/small-pack.glint.json', JSON.stringify(small));
    const notEnough = await createSprint(envState, admin.token, { packId: 'small-pack' });
    expect(notEnough.status).toBe(400);

    // 未配置 BOOK_PACKS → 503
    const envNoBucket = makeEnv(FRIDAY_NOON);
    const admin2 = await bootstrapAdmin(envNoBucket);
    const noBucket = await createSprint(envNoBucket, admin2.token, { packId: PACK_ID });
    expect(noBucket.status).toBe(503);
  });

  it('自动窗口：周五 18:00 至周日 23:59:59，归属一个上海自然周；同周重复 409', async () => {
    const envState = makeEnv(FRIDAY_NOON, { bookPacks: makeBucket() });
    const { admin } = await setupClub(envState);

    const created = await createSprint(envState, admin.token, { packId: PACK_ID, title: '周末冲榜' });
    expect(created.status).toBe(200);
    const sprint = created.json.sprint;
    expect(sprint.title).toBe('周末冲榜');
    expect(sprint.awardWeekStart).toBe(toShanghaiWeekStart(toShanghaiDate(sprint.windowEndMs)));
    expect(sprint.awardWeekStart).toBe('2026-01-12');
    // 周五 18:00 → 周日 23:59:59.999 = 2 天 6 小时减 1ms。
    expect(sprint.windowEndMs).toBe(FRIDAY_18 + 2 * 86_400_000 + 6 * 3_600_000 - 1);
    // 契约：windowStartMs = Math.min(friday18Ms, nowMs) → 周五中午创建即立即开赛。
    expect(sprint.windowStartMs).toBe(FRIDAY_NOON);

    // 同周再次发起 → 409
    const dup = await createSprint(envState, admin.token, { packId: PACK_ID });
    expect(dup.status).toBe(409);

    // 已过周五 18:00 仍在周日：windowStart = Math.min(friday18, now) = friday18（已开赛，可立即开始）
    const envSat = makeEnv(FRIDAY_18 + 3_600_000, { bookPacks: makeBucket() });
    const adminSat = await bootstrapAdmin(envSat);
    const sat = await createSprint(envSat, adminSat.token, { packId: PACK_ID });
    expect(sat.status).toBe(200);
    expect(sat.json.sprint.windowStartMs).toBe(FRIDAY_18);

    // 周三（周中）创建：windowStart = now（立即开赛），windowEnd 为本周日末（未来），不会形成过期赛事。
    const WEDNESDAY_NOON = Date.UTC(2026, 0, 14, 4, 0, 0);
    const envWed = makeEnv(WEDNESDAY_NOON, { bookPacks: makeBucket() });
    const adminWed = await bootstrapAdmin(envWed);
    const wed = await createSprint(envWed, adminWed.token, { packId: PACK_ID });
    expect(wed.status).toBe(200);
    expect(wed.json.sprint.windowStartMs).toBe(WEDNESDAY_NOON);
    expect(wed.json.sprint.windowEndMs).toBe(FRIDAY_18 + 2 * 86_400_000 + 6 * 3_600_000 - 1);
    expect(wed.json.sprint.windowEndMs).toBeGreaterThan(WEDNESDAY_NOON);

    // 周一（周首）创建：同样 windowStart = now，windowEnd 为本周日末。
    const MONDAY_NOON = Date.UTC(2026, 0, 12, 4, 0, 0);
    const envMon = makeEnv(MONDAY_NOON, { bookPacks: makeBucket() });
    const adminMon = await bootstrapAdmin(envMon);
    const mon = await createSprint(envMon, adminMon.token, { packId: PACK_ID });
    expect(mon.status).toBe(200);
    expect(mon.json.sprint.windowStartMs).toBe(MONDAY_NOON);
    expect(mon.json.sprint.windowEndMs).toBeGreaterThan(MONDAY_NOON);
    expect(mon.json.sprint.awardWeekStart).toBe('2026-01-12');
  });

  it('冻结快照：创建后升级 / 修改 R2 书包不影响当期 10 题与判分', async () => {
    const envState = makeEnv(FRIDAY_18, { bookPacks: makeBucket() });
    const { admin, members } = await setupClub(envState);
    const created = await createSprint(envState, admin.token, { packId: PACK_ID });
    expect(created.status).toBe(200);
    const sprintId = created.json.sprint.id;

    // 用 v1 快照判分：全对。
    const started = await postJson(
      await envState.app(),
      `/api/v1/sprints/${sprintId}/start`,
      {},
      envState.env,
      bearer(members[0].token),
    );
    expect(started.status).toBe(200);
    const snapshot = started.json.questions;
    expect(snapshot).toHaveLength(10);

    // 此时把 R2 书包升级为 v2 且改掉正确答案（shift=1）。
    envState.env.BOOK_PACKS.put('packs/sprint-pack.glint.json', JSON.stringify(sprintPackFixture(PACK_ID, 2, 1)));

    envState.advance(60_000);
    const submitted = await postJson(
      await envState.app(),
      `/api/v1/sprints/${sprintId}/submit`,
      { answers: correctAnswersFor(snapshot, 0), clientElapsedSeconds: 60 },
      envState.env,
      bearer(members[0].token),
    );
    expect(submitted.status).toBe(200);
    expect(submitted.json.submission.correctCount).toBe(10);
    expect(submitted.json.submission.score).toBe(10 * 100 + Math.max(0, 300 - 60));
  });
});

describe('防作弊：未交卷不泄露答案 + 服务端权威计时', () => {
  it('未交卷前 questions 无判分字段；已交卷后附带判分详情', async () => {
    const envState = makeEnv(FRIDAY_18, { bookPacks: makeBucket() });
    const { admin, members } = await setupClub(envState);
    const created = await createSprint(envState, admin.token, { packId: PACK_ID });
    const sprintId = created.json.sprint.id;
    const app = await envState.app();

    const current = await getJson(app, '/api/v1/sprints/current', envState.env, bearer(members[0].token));
    expect(current.status).toBe(200);
    expect(current.json.memberState).toBe('not_started');
    expect(current.json.questions).toHaveLength(10);
    for (const question of current.json.questions) {
      expect(question).not.toHaveProperty('correctOptionIndex');
      expect(question).not.toHaveProperty('correctBoolean');
      expect(question).not.toHaveProperty('explanation');
    }
    // 原始响应文本不得出现答案字段名。
    const rawText = JSON.stringify(current.json);
    expect(rawText).not.toContain('correctOptionIndex');
    expect(rawText).not.toContain('correctBoolean');
    expect(rawText).not.toContain('explanation');

    const started = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/start`,
      {},
      envState.env,
      bearer(members[0].token),
    );
    expect(started.status).toBe(200);
    for (const question of started.json.questions) {
      expect(question).not.toHaveProperty('correctOptionIndex');
      expect(question).not.toHaveProperty('correctBoolean');
    }

    // 幂等重进：started_at 原样返回，不重置计时。
    const firstStartedAt = started.json.startedAtMs;
    const firstDeadline = started.json.deadlineMs;
    envState.advance(120_000);
    const again = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/start`,
      {},
      envState.env,
      bearer(members[0].token),
    );
    expect(again.status).toBe(200);
    expect(again.json.startedAtMs).toBe(firstStartedAt);
    expect(again.json.deadlineMs).toBe(firstDeadline);

    // 交卷后带出判分详情，且锁死首次成绩（重复交卷不覆盖）。
    const submitted = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/submit`,
      { answers: correctAnswersFor(started.json.questions, 0), clientElapsedSeconds: 120 },
      envState.env,
      bearer(members[0].token),
    );
    expect(submitted.status).toBe(200);
    expect(submitted.json.alreadySubmitted).toBe(false);
    expect(submitted.json.submission.questions.some((q) => q.type === 'single_choice' && typeof q.correctOptionIndex === 'number')).toBe(true);

    const resubmit = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/submit`,
      { answers: [], clientElapsedSeconds: 0 },
      envState.env,
      bearer(members[0].token),
    );
    expect(resubmit.status).toBe(200);
    expect(resubmit.json.alreadySubmitted).toBe(true);
    expect(resubmit.json.submission.score).toBe(submitted.json.submission.score);
    expect(resubmit.json.submission.correctCount).toBe(10);
  });

  it('服务端 started_at + 330s 截止：篡改 clientElapsedSeconds 变小无法入榜', async () => {
    const envState = makeEnv(FRIDAY_18, { bookPacks: makeBucket() });
    const { admin, members } = await setupClub(envState);
    const created = await createSprint(envState, admin.token, { packId: PACK_ID });
    const sprintId = created.json.sprint.id;
    const app = await envState.app();

    const started = await postJson(app, `/api/v1/sprints/${sprintId}/start`, {}, envState.env, bearer(members[0].token));
    expect(started.status).toBe(200);
    const startedAt = started.json.startedAtMs;
    expect(started.json.deadlineMs).toBe(computeSprintDeadlineMs(startedAt, created.json.sprint.windowEndMs));

    // 330s 后（超过 deadline 1ms）交卷：即便 clientElapsedSeconds 谎报 1 秒，也不入榜。
    envState.setNow(startedAt + 330_000 + 1);
    const late = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/submit`,
      { answers: correctAnswersFor(started.json.questions, 0), clientElapsedSeconds: 1 },
      envState.env,
      bearer(members[0].token),
    );
    expect(late.status).toBe(200);
    const submission = late.json.submission;
    expect(submission.eligibleForLeaderboard).toBe(false);
    expect(submission.rank).toBeNull();
    expect(submission.bonusPoints).toBe(0);
    // 仍返回练习分数，但用时取自服务端权威 elapsed 与 client 取大。
    const expected = evaluateSprintSubmission({
      startedAtMs: startedAt,
      windowEndMs: created.json.sprint.windowEndMs,
      submittedAtMs: startedAt + 330_001,
      correctCount: 10,
      serverElapsedSeconds: 330,
      clientElapsedSeconds: 1,
    });
    expect(submission.effectiveElapsedSec).toBe(330);
    expect(submission.score).toBe(expected.score);

    const current = await getJson(app, '/api/v1/sprints/current', envState.env, bearer(members[0].token));
    expect(current.json.leaderboard.some((row) => row.memberId === members[0].member.id)).toBe(false);
  });

  it('未 start 直接 submit 返回 409', async () => {
    const envState = makeEnv(FRIDAY_18, { bookPacks: makeBucket() });
    const { admin, members } = await setupClub(envState);
    const created = await createSprint(envState, admin.token, { packId: PACK_ID });
    const app = await envState.app();
    const res = await postJson(
      app,
      `/api/v1/sprints/${created.json.sprint.id}/submit`,
      { answers: [] },
      envState.env,
      bearer(members[0].token),
    );
    expect(res.status).toBe(409);
  });
});

describe('隔离日常分 + 周一 00:00 统一结算 +50/+30/+20', () => {
  it('冲榜答题不写 sync_events、日常客观题分不变；周一冻结前幂等结算且 sync/club 口径一致', async () => {
    const envState = makeEnv(FRIDAY_18, { bookPacks: makeBucket() });
    const { admin, members } = await setupClub(envState);
    const app = await envState.app();
    const created = await createSprint(envState, admin.token, { packId: PACK_ID });
    const sprintId = created.json.sprint.id;
    const sprint = created.json.sprint;

    // 推送一条日常客观题事件（+2）与一条打卡（+5），作为日常分基线。
    const pushRes = await postJson(
      app,
      '/api/v1/sync/push',
      {
        schemaVersion: 1,
        deviceId: 'd1',
        events: [
          {
            clientEventId: 'daily-q1',
            schemaVersion: 1,
            localDate: '2026-01-16',
            historical: false,
            type: 'quiz_attempt',
            payload: {
              bookId: 'b-1',
              questionId: 'q-1',
              questionType: 'single_choice',
              status: 'graded',
              isCorrect: true,
              aiScore: null,
            },
          },
          {
            clientEventId: 'daily-checkin-1',
            schemaVersion: 1,
            localDate: '2026-01-16',
            historical: false,
            type: 'action_checkin',
            payload: { actionId: 'book_action', title: '书见于行', note: '打卡', sharedToClub: false },
          },
        ],
      },
      envState.env,
      bearer(admin.token),
    );
    expect(pushRes.status).toBe(200);

    const tokens = [admin.token, members[0].token, members[1].token];
    const memberIds = [admin.member.id, members[0].member.id, members[1].member.id];

    // 三位成员依次开赛并交卷，分数递减 → 排名 1/2/3。
    const startedAtList = [];
    const snapshots = [];
    for (let i = 0; i < 3; i += 1) {
      const started = await postJson(app, `/api/v1/sprints/${sprintId}/start`, {}, envState.env, bearer(tokens[i]));
      expect(started.status).toBe(200);
      startedAtList.push(started.json.startedAtMs);
      snapshots.push(started.json.questions);
    }
    // 第一名：第 0 秒起答，60 秒后交卷全对（得分 1000+240=1240）。
    envState.setNow(startedAtList[0] + 60_000);
    const sub1 = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/submit`,
      { answers: correctAnswersFor(snapshots[0], 0), clientElapsedSeconds: 60 },
      envState.env,
      bearer(tokens[0]),
    );
    expect(sub1.status).toBe(200);
    expect(sub1.json.submission.eligibleForLeaderboard).toBe(true);
    // 第二名：60 秒后起答（此刻），120 秒后交卷答对 9 题。
    // 重新 start 在交卷前已经拿到 startedAt，直接推进时间。
    envState.setNow(startedAtList[1] + 120_000);
    const sub2 = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/submit`,
      { answers: correctAnswersFor(snapshots[1], 0).slice(0, 9), clientElapsedSeconds: 120 },
      envState.env,
      bearer(tokens[1]),
    );
    expect(sub2.status).toBe(200);
    expect(sub2.json.submission.eligibleForLeaderboard).toBe(true);
    // 第三名：200 秒后交卷答对 8 题。
    envState.setNow(startedAtList[2] + 200_000);
    const sub3 = await postJson(
      app,
      `/api/v1/sprints/${sprintId}/submit`,
      { answers: correctAnswersFor(snapshots[2], 0).slice(0, 8), clientElapsedSeconds: 200 },
      envState.env,
      bearer(tokens[2]),
    );
    expect(sub3.status).toBe(200);
    expect(sub3.json.submission.eligibleForLeaderboard).toBe(true);

    // 冲榜赛不得向 sync_events 写入任何事件（仅前面 2 条日常事件）。
    const syncCount = envState.db
      .prepare('SELECT COUNT(*) AS n FROM sync_events WHERE member_id IN (?, ?, ?)')
      .bind(memberIds[0], memberIds[1], memberIds[2])
      .first();
    expect(syncCount.n).toBe(2);

    // 赛事尚未结束：未结算，不加分。
    const beforeEnd = await getJson(app, '/api/v1/club/overview', envState.env, bearer(admin.token));
    expect(beforeEnd.status).toBe(200);
    const adminBefore = beforeEnd.json.leaderboard.find((row) => row.memberId === admin.member.id);
    // 日常分 = 客观题 +2 + 打卡 +5 = 7；冲榜赛本身不产生任何日常分。
    expect(adminBefore.dailyPoints).toBe(2 + DAILY_SCORE_CAPS.action_checkin.pointsPerEvent);
    expect(adminBefore.sprintBonusPoints).toBe(0);

    // 周一 00:00:05：请求 /sprints/current 即触发幂等结算。
    envState.setNow(MONDAY_AFTER);
    const currentAfter = await getJson(app, '/api/v1/sprints/current', envState.env, bearer(admin.token));
    expect(currentAfter.status).toBe(200);
    expect(currentAfter.json.sprint.settledAtMs).toBe(MONDAY_AFTER);

    const rows = envState.db
      .prepare('SELECT member_id, rank, bonus_points FROM sprint_submissions WHERE sprint_id = ? ORDER BY rank ASC')
      .bind(sprintId)
      .all();
    expect(rows.results.map((row) => row.rank)).toEqual([1, 2, 3]);
    expect(rows.results.map((row) => row.bonus_points)).toEqual([
      getSprintRankReward(1),
      getSprintRankReward(2),
      getSprintRankReward(3),
    ]);
    expect(rows.results.map((row) => row.bonus_points)).toEqual([50, 30, 20]);

    // 幂等：重复结算不会重复加分。
    const again = await getJson(app, '/api/v1/sprints/current', envState.env, bearer(admin.token));
    expect(again.status).toBe(200);
    const rowsAfter = envState.db
      .prepare('SELECT member_id, rank, bonus_points FROM sprint_submissions WHERE sprint_id = ? ORDER BY rank ASC')
      .bind(sprintId)
      .all();
    expect(rowsAfter.results).toEqual(rows.results);

    // 冻结上周（2026-01-12）并对比 sync.ts 冻结与 club.ts 实时/历史口径。
    const history = await getJson(app, '/api/v1/club/overview?weekStart=2026-01-12', envState.env, bearer(admin.token));
    expect(history.status).toBe(200);
    expect(history.json.isFrozen).toBe(true);
    const adminHistory = history.json.leaderboard.find((row) => row.memberId === admin.member.id);
    const member0History = history.json.leaderboard.find((row) => row.memberId === members[0].member.id);
    const member1History = history.json.leaderboard.find((row) => row.memberId === members[1].member.id);
    expect(adminHistory.sprintBonusPoints).toBe(50);
    expect(member0History.sprintBonusPoints).toBe(30);
    expect(member1History.sprintBonusPoints).toBe(20);
    expect(adminHistory.totalPoints).toBe(adminHistory.dailyPoints + 50);

    // frozen_weekly_scores 与 club.ts 读出口径一致。
    const frozen = envState.db
      .prepare('SELECT daily_points, sprint_bonus_points, total_points FROM frozen_weekly_scores WHERE week_start = ? AND member_id = ?')
      .bind('2026-01-12', admin.member.id)
      .first();
    expect(frozen).toEqual({
      daily_points: adminHistory.dailyPoints,
      sprint_bonus_points: 50,
      total_points: adminHistory.totalPoints,
    });

    // 再次请求历史周：快照不被覆盖。
    const historyAgain = await getJson(app, '/api/v1/club/overview?weekStart=2026-01-12', envState.env, bearer(admin.token));
    const adminHistoryAgain = historyAgain.json.leaderboard.find((row) => row.memberId === admin.member.id);
    expect(adminHistoryAgain).toEqual(adminHistory);
    expect(sprint.awardWeekStart).toBe('2026-01-12');
    expect(SUNDAY_END_APPROX).toBeGreaterThan(sprint.windowStartMs);
  });

  it('并发结算不重复发放奖励：旧批次受认领条件保护，名次与加分只写一次', async () => {
    const envState = makeEnv(FRIDAY_18, { bookPacks: makeBucket() });
    const { admin, members } = await setupClub(envState);
    const app = await envState.app();
    const created = await createSprint(envState, admin.token, { packId: PACK_ID });
    const sprintId = created.json.sprint.id;
    const tokens = [admin.token, members[0].token, members[1].token];

    const snapshots = [];
    for (let i = 0; i < 3; i += 1) {
      const started = await postJson(app, `/api/v1/sprints/${sprintId}/start`, {}, envState.env, bearer(tokens[i]));
      expect(started.status).toBe(200);
      snapshots.push(started.json.questions);
    }
    // 三人分别以 60 / 120 / 200 秒交卷：第一名 1240 分、第二名约 1009、第三名约 812。
    envState.setNow(FRIDAY_18 + 60_000);
    await postJson(app, `/api/v1/sprints/${sprintId}/submit`, { answers: correctAnswersFor(snapshots[0], 0), clientElapsedSeconds: 60 }, envState.env, bearer(tokens[0]));
    envState.setNow(FRIDAY_18 + 120_000);
    await postJson(app, `/api/v1/sprints/${sprintId}/submit`, { answers: correctAnswersFor(snapshots[1], 0).slice(0, 9), clientElapsedSeconds: 120 }, envState.env, bearer(tokens[1]));
    envState.setNow(FRIDAY_18 + 200_000);
    await postJson(app, `/api/v1/sprints/${sprintId}/submit`, { answers: correctAnswersFor(snapshots[2], 0).slice(0, 8), clientElapsedSeconds: 200 }, envState.env, bearer(tokens[2]));

    // 推进到周一：两次并发请求同时触发结算（同一批 SQL 中的认领 + 条件写）。
    envState.setNow(MONDAY_AFTER);
    const [a, b] = await Promise.all([
      getJson(app, '/api/v1/sprints/current', envState.env, bearer(admin.token)),
      getJson(app, '/api/v1/sprints/current', envState.env, bearer(members[0].token)),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const rows = envState.db
      .prepare('SELECT member_id, rank, bonus_points FROM sprint_submissions WHERE sprint_id = ? ORDER BY rank ASC')
      .bind(sprintId)
      .all();
    expect(rows.results.map((row) => row.rank)).toEqual([1, 2, 3]);
    expect(rows.results.map((row) => row.bonus_points)).toEqual([50, 30, 20]);

    // 再次结算幂等（不会重复累加，bonus 保持原值）。
    const again = await getJson(app, '/api/v1/club/overview?weekStart=2026-01-12', envState.env, bearer(admin.token));
    expect(again.status).toBe(200);
    const rowsAfter = envState.db
      .prepare('SELECT member_id, rank, bonus_points FROM sprint_submissions WHERE sprint_id = ? ORDER BY rank ASC')
      .bind(sprintId)
      .all();
    expect(rowsAfter.results).toEqual(rows.results);
    const history = again.json.leaderboard.find((entry) => entry.memberId === admin.member.id);
    expect(history.sprintBonusPoints).toBe(50);
  });
});
