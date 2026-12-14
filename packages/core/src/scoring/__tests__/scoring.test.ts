/**
 * 积分域（VAN-230）单元测试：日历工具、规则常量、日常积分、冲榜赛。
 *
 * 平台约束：只从 `../index` barrel 导入，保证对外导出面完整；所有时间点都用固定
 * `Date.UTC(...)` 构造，绝不读取系统时间，因此结果与运行机器时区无关。
 */
import { describe, expect, it } from 'vitest';

import {
  clampScoringDate,
  computeDailyScore,
  computeSprintDeadlineMs,
  computeSprintScore,
  computeWeeklyScoreSummary,
  DAILY_SCORE_CAPS,
  DAILY_TOTAL_CAP,
  evaluateSprintSubmission,
  getSprintRankReward,
  isScoreEventSource,
  isWeekFrozen,
  reviewIntervalForStage,
  SCORE_RULES,
  SCORING_RULE_VERSION,
  SHANGHAI_OFFSET_MS,
  SPRINT_BASE_SECONDS,
  SPRINT_GRACE_SECONDS,
  SPRINT_QUESTION_COUNT,
  SPRINT_RANK_REWARDS,
  toShanghaiDate,
  toShanghaiWeekStart,
  type DailyScoreEvent,
  type DailyScoreKind,
  type SprintSubmission,
} from '../index';

/** 服务端收到时间：2026-03-10T02:00Z = 上海 2026-03-10 10:00（48h 下界日 = 2026-03-08）。 */
const SERVER_MS = Date.UTC(2026, 2, 10, 2, 0, 0);

/** 上海 2026-03-09（周一）00:00 对应的 epoch，用于周冻结边界。 */
const MONDAY_MS = Date.UTC(2026, 2, 8, 16, 0, 0);

/** 上海 2026-03-15（周日）20:00，用于周内最晚一天的合法提交时间。 */
const SUNDAY_MS = Date.UTC(2026, 2, 15, 12, 0, 0);

/** 上海 2026-03-16（下周一）10:00。 */
const NEXT_MONDAY_MS = Date.UTC(2026, 2, 16, 2, 0, 0);

/** 构造一条日常积分事件（默认服务端时间取 `SERVER_MS`、非历史补录）。 */
function event(
  eventId: string,
  kind: DailyScoreKind,
  answeredLocalDate: string,
  overrides: Partial<DailyScoreEvent> = {},
): DailyScoreEvent {
  return {
    eventId,
    kind,
    answeredLocalDate,
    receivedAtMs: SERVER_MS,
    historical: false,
    ...overrides,
  };
}

/** 批量构造同一天、互不重复的客观题事件。 */
function objectiveBatch(count: number, localDate = '2026-03-10'): DailyScoreEvent[] {
  return Array.from({ length: count }, (_, index) =>
    event(`obj-${index}`, 'objective_correct', localDate, { questionId: `q-obj-${index}` }),
  );
}

/** 批量构造同一天、互不重复的主观题事件。 */
function subjectiveBatch(count: number, localDate = '2026-03-10'): DailyScoreEvent[] {
  return Array.from({ length: count }, (_, index) =>
    event(`sub-${index}`, 'subjective_passed', localDate, { questionId: `q-sub-${index}` }),
  );
}

/** 单日 5 类全部打满的 30 条事件（20 + 5 + 2 + 2 + 1 = 77 分）。 */
const FULL_DAY_EVENTS: readonly DailyScoreEvent[] = [
  ...objectiveBatch(20),
  ...subjectiveBatch(5),
  event('roleplay-1', 'roleplay_completed', '2026-03-10'),
  event('roleplay-2', 'roleplay_completed', '2026-03-10'),
  event('action-1', 'action_checkin', '2026-03-10'),
  event('action-2', 'action_checkin', '2026-03-10'),
  event('reading-1', 'daily_reading', '2026-03-10'),
];

describe('积分规则常量', () => {
  it('版本号与单日总上限符合规格', () => {
    expect(SCORING_RULE_VERSION).toBe(1);
    expect(DAILY_TOTAL_CAP).toBe(77);
  });

  it('5 类分项上限之和恰好等于 77，且每项分值自洽', () => {
    const caps = Object.values(DAILY_SCORE_CAPS);
    expect(caps).toHaveLength(5);
    const sum = caps.reduce((total, cap) => total + cap.maxPointsPerDay, 0);
    expect(sum).toBe(DAILY_TOTAL_CAP);
    expect(DAILY_SCORE_CAPS.objective_correct).toEqual({
      pointsPerEvent: 2,
      maxEventsPerDay: 20,
      maxPointsPerDay: 40,
    });
    expect(DAILY_SCORE_CAPS.subjective_passed).toEqual({
      pointsPerEvent: 3,
      maxEventsPerDay: 5,
      maxPointsPerDay: 15,
    });
    expect(DAILY_SCORE_CAPS.roleplay_completed).toEqual({
      pointsPerEvent: 5,
      maxEventsPerDay: 2,
      maxPointsPerDay: 10,
    });
    expect(DAILY_SCORE_CAPS.action_checkin).toEqual({
      pointsPerEvent: 5,
      maxEventsPerDay: 2,
      maxPointsPerDay: 10,
    });
    expect(DAILY_SCORE_CAPS.daily_reading).toEqual({
      pointsPerEvent: 2,
      maxEventsPerDay: 1,
      maxPointsPerDay: 2,
    });
    for (const cap of caps) {
      expect(cap.pointsPerEvent * cap.maxEventsPerDay).toBe(cap.maxPointsPerDay);
    }
  });

  it('上限表与规则表均被冻结，禁止运行时改写', () => {
    expect(Object.isFrozen(DAILY_SCORE_CAPS)).toBe(true);
    expect(Object.isFrozen(DAILY_SCORE_CAPS.objective_correct)).toBe(true);
    expect(Object.isFrozen(DAILY_SCORE_CAPS.daily_reading)).toBe(true);
    expect(Object.isFrozen(SCORE_RULES)).toBe(true);
    expect(Object.isFrozen(SPRINT_RANK_REWARDS)).toBe(true);
  });

  it('SCORE_RULES 含 5 条规则，id / 来源 / 分值 / 次数上限与上限表一致', () => {
    expect(SCORE_RULES).toHaveLength(5);
    expect(SCORE_RULES.map((rule) => rule.id)).toEqual([
      'objective_first_correct',
      'subjective_passed',
      'roleplay_completed',
      'action_checkin',
      'daily_reading',
    ]);
    expect(SCORE_RULES.map((rule) => rule.source)).toEqual([
      'quiz',
      'review',
      'review',
      'reading',
      'reading',
    ]);
    for (const rule of SCORE_RULES) {
      const cap = DAILY_SCORE_CAPS[rule.kind];
      expect(rule.points).toBe(cap.pointsPerEvent);
      expect(rule.dailyLimit).toBe(cap.maxEventsPerDay);
      expect(Object.isFrozen(rule)).toBe(true);
      expect(rule.description.length).toBeGreaterThan(0);
    }
  });

  it('冲榜赛常量符合规格', () => {
    expect(SPRINT_QUESTION_COUNT).toBe(10);
    expect(SPRINT_BASE_SECONDS).toBe(300);
    expect(SPRINT_GRACE_SECONDS).toBe(30);
    expect(SPRINT_RANK_REWARDS[1]).toBe(50);
    expect(SPRINT_RANK_REWARDS[2]).toBe(30);
    expect(SPRINT_RANK_REWARDS[3]).toBe(20);
  });

  it('isScoreEventSource 只认 4 个来源', () => {
    expect(isScoreEventSource('reading')).toBe(true);
    expect(isScoreEventSource('quiz')).toBe(true);
    expect(isScoreEventSource('review')).toBe(true);
    expect(isScoreEventSource('sprint')).toBe(true);
    expect(isScoreEventSource('')).toBe(false);
    expect(isScoreEventSource('reading ')).toBe(false);
    expect(isScoreEventSource('Reading')).toBe(false);
    expect(isScoreEventSource('book-pack')).toBe(false);
  });

  it('barrel 重新导出 reviewIntervalForStage', () => {
    expect(reviewIntervalForStage(0)).toBe(2);
    expect(reviewIntervalForStage(1)).toBe(4);
  });
});

describe('上海日历工具', () => {
  it('上海固定偏移为 UTC+8', () => {
    expect(SHANGHAI_OFFSET_MS).toBe(8 * 3600 * 1000);
  });

  it('toShanghaiDate 在上海时间 00:00 整点切换日期', () => {
    expect(toShanghaiDate(Date.UTC(2026, 2, 8, 15, 59, 59, 999))).toBe('2026-03-08');
    expect(toShanghaiDate(Date.UTC(2026, 2, 8, 16, 0, 0))).toBe('2026-03-09');
    expect(toShanghaiDate(SERVER_MS)).toBe('2026-03-10');
  });

  it('toShanghaiDate 跨年边界正确', () => {
    expect(toShanghaiDate(Date.UTC(2025, 11, 31, 15, 59, 59, 999))).toBe('2025-12-31');
    expect(toShanghaiDate(Date.UTC(2025, 11, 31, 16, 0, 0))).toBe('2026-01-01');
  });

  it('toShanghaiDate 拒绝非有限或非整数 epoch', () => {
    expect(() => toShanghaiDate(Number.NaN)).toThrow(RangeError);
    expect(() => toShanghaiDate(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => toShanghaiDate(1.5)).toThrow(RangeError);
  });

  it('toShanghaiDate 拒绝超出 0000-9999 年的 epoch', () => {
    // 公历 -0001-12-31 与 10000-01-01 的上海零点。
    expect(() => toShanghaiDate(-62_167_334_400_000)).toThrow(RangeError);
    expect(() => toShanghaiDate(253_402_272_000_000)).toThrow(RangeError);
  });

  it('toShanghaiWeekStart 返回所在自然周的周一', () => {
    expect(toShanghaiWeekStart('2026-03-09')).toBe('2026-03-09');
    expect(toShanghaiWeekStart('2026-03-08')).toBe('2026-03-02');
    expect(toShanghaiWeekStart('2026-03-15')).toBe('2026-03-09');
    expect(toShanghaiWeekStart('2026-03-10')).toBe('2026-03-09');
    // 跨月：2026-04-01 是周三。
    expect(toShanghaiWeekStart('2026-04-01')).toBe('2026-03-30');
    // 跨年：2027-01-01 是周五。
    expect(toShanghaiWeekStart('2027-01-01')).toBe('2026-12-28');
    // 一月的日期走 month <= 2 的换算分支。
    expect(toShanghaiWeekStart('2026-01-05')).toBe('2026-01-05');
  });

  it('toShanghaiWeekStart 拒绝非法日历日期', () => {
    for (const value of [
      '2026-02-30',
      '2026-13-01',
      '2026-00-10',
      '2026-01-00',
      '2026-04-31',
      '2026-06-31',
      '2026-09-31',
      '2026-11-31',
      '2026-1-1',
      ' 2026-01-01',
      '20260101',
      '',
    ]) {
      expect(() => toShanghaiWeekStart(value)).toThrow(RangeError);
    }
  });

  it('闰年判定覆盖 4 / 100 / 400 年规则', () => {
    expect(toShanghaiWeekStart('2024-02-29')).toBe('2024-02-26');
    expect(toShanghaiWeekStart('2000-02-29')).toBe('2000-02-28');
    expect(() => toShanghaiWeekStart('1900-02-29')).toThrow(RangeError);
    expect(() => toShanghaiWeekStart('2023-02-29')).toThrow(RangeError);
  });

  it('clampScoringDate 把答题日钳制在服务端前后 48 小时内', () => {
    expect(clampScoringDate('2026-03-07', SERVER_MS)).toBe('2026-03-08');
    expect(clampScoringDate('2026-03-20', SERVER_MS)).toBe('2026-03-10');
    expect(clampScoringDate('2026-03-09', SERVER_MS)).toBe('2026-03-09');
    expect(clampScoringDate('2026-03-08', SERVER_MS)).toBe('2026-03-08');
    expect(clampScoringDate('2026-03-10', SERVER_MS)).toBe('2026-03-10');
  });

  it('clampScoringDate 拒绝非法入参', () => {
    expect(() => clampScoringDate('2026-02-30', SERVER_MS)).toThrow(RangeError);
    expect(() => clampScoringDate('2026-03-09', Number.NaN)).toThrow(RangeError);
    expect(() => clampScoringDate('2026-03-09', 1.5)).toThrow(RangeError);
  });

  it('isWeekFrozen 在上海时间周一 00:00 冻结上一自然周', () => {
    // 周一 00:00 前一刻：仍属于上一周，不冻结。
    expect(isWeekFrozen('2026-03-08', MONDAY_MS - 1)).toBe(false);
    // 周一 00:00：当前周已推进，上周日冻结。
    expect(isWeekFrozen('2026-03-08', MONDAY_MS)).toBe(true);
    expect(isWeekFrozen('2026-03-02', MONDAY_MS)).toBe(true);
    expect(isWeekFrozen('2026-03-09', MONDAY_MS)).toBe(false);
    expect(isWeekFrozen('2026-03-15', MONDAY_MS)).toBe(false);
  });

  it('isWeekFrozen 拒绝非法入参', () => {
    expect(() => isWeekFrozen('2026-02-30', MONDAY_MS)).toThrow(RangeError);
    expect(() => isWeekFrozen('2026-03-08', Number.NaN)).toThrow(RangeError);
  });
});

describe('日常积分：单条分值与触顶', () => {
  it('5 类各给一次时按 2/3/5/5/2 计分', () => {
    const result = computeDailyScore([
      event('e1', 'objective_correct', '2026-03-10', { questionId: 'q-obj' }),
      event('e2', 'subjective_passed', '2026-03-10', { questionId: 'q-sub' }),
      event('e3', 'roleplay_completed', '2026-03-10'),
      event('e4', 'action_checkin', '2026-03-10'),
      event('e5', 'daily_reading', '2026-03-10'),
    ]);
    expect(result.awards.map((award) => award.awardedPoints)).toEqual([2, 3, 5, 5, 2]);
    expect(result.awards.map((award) => award.status)).toEqual([
      'awarded',
      'awarded',
      'awarded',
      'awarded',
      'awarded',
    ]);
    expect(result.awards.map((award) => award.questionId)).toEqual([
      'q-obj',
      'q-sub',
      null,
      null,
      null,
    ]);
    expect(result.totalPoints).toBe(17);
    expect(result.days).toEqual([{ scoringDate: '2026-03-10', points: 17, awardedEvents: 5 }]);
  });

  it('客观题单日第 21 条触顶（20 条 = 40 分）', () => {
    const result = computeDailyScore(objectiveBatch(21));
    expect(result.awards).toHaveLength(21);
    expect(result.awards.slice(0, 20).every((award) => award.status === 'awarded')).toBe(true);
    expect(result.awards[20]).toMatchObject({ status: 'daily_cap', awardedPoints: 0 });
    expect(result.totalPoints).toBe(40);
    expect(result.days).toEqual([{ scoringDate: '2026-03-10', points: 40, awardedEvents: 20 }]);
  });

  it('主观题单日第 6 条触顶（5 条 = 15 分）', () => {
    const result = computeDailyScore(subjectiveBatch(6));
    expect(result.awards[5]).toMatchObject({ status: 'daily_cap', awardedPoints: 0 });
    expect(result.totalPoints).toBe(15);
  });

  it('角色扮演单日第 3 条触顶（2 条 = 10 分）', () => {
    const result = computeDailyScore([
      event('r1', 'roleplay_completed', '2026-03-10'),
      event('r2', 'roleplay_completed', '2026-03-10'),
      event('r3', 'roleplay_completed', '2026-03-10'),
    ]);
    expect(result.awards.map((award) => award.status)).toEqual([
      'awarded',
      'awarded',
      'daily_cap',
    ]);
    expect(result.totalPoints).toBe(10);
  });

  it('行动打卡单日第 3 条触顶（2 条 = 10 分）', () => {
    const result = computeDailyScore([
      event('a1', 'action_checkin', '2026-03-10'),
      event('a2', 'action_checkin', '2026-03-10'),
      event('a3', 'action_checkin', '2026-03-10'),
    ]);
    expect(result.awards[2]).toMatchObject({ status: 'daily_cap', awardedPoints: 0 });
    expect(result.totalPoints).toBe(10);
  });

  it('每日阅读单日第 2 条触顶（1 条 = 2 分）', () => {
    const result = computeDailyScore([
      event('d1', 'daily_reading', '2026-03-10'),
      event('d2', 'daily_reading', '2026-03-10'),
    ]);
    expect(result.awards[1]).toMatchObject({ status: 'daily_cap', awardedPoints: 0 });
    expect(result.totalPoints).toBe(2);
  });

  it('5 类全部打满正好 77 分，再来一条被 77 分截断', () => {
    const full = computeDailyScore(FULL_DAY_EVENTS);
    expect(full.awards).toHaveLength(30);
    expect(full.awards.every((award) => award.status === 'awarded')).toBe(true);
    expect(full.totalPoints).toBe(77);
    expect(full.days).toEqual([{ scoringDate: '2026-03-10', points: 77, awardedEvents: 30 }]);

    // 当日额度已耗尽：即使该分项同时触顶，也统一按防御性 77 分截断记 total_cap。
    const overflow = computeDailyScore([
      ...FULL_DAY_EVENTS,
      event('overflow', 'daily_reading', '2026-03-10'),
    ]);
    expect(overflow.awards.at(-1)).toMatchObject({ status: 'total_cap', awardedPoints: 0 });
    expect(overflow.totalPoints).toBe(77);
  });
});

describe('日常积分：单一全局首次答对去重', () => {
  it('同一 questionId 第二次客观题记 duplicate 且 0 分', () => {
    const result = computeDailyScore([
      event('e1', 'objective_correct', '2026-03-10', { questionId: 'q1' }),
      event('e2', 'objective_correct', '2026-03-10', { questionId: 'q1' }),
    ]);
    expect(result.awards[0]).toMatchObject({ status: 'awarded', awardedPoints: 2 });
    expect(result.awards[1]).toMatchObject({ status: 'duplicate', awardedPoints: 0 });
    expect(result.totalPoints).toBe(2);
  });

  it('客观题后主观题同 id 也去重（共用同一集合）', () => {
    const result = computeDailyScore([
      event('e1', 'objective_correct', '2026-03-10', { questionId: 'q1' }),
      event('e2', 'subjective_passed', '2026-03-10', { questionId: 'q1' }),
      event('e3', 'subjective_passed', '2026-03-10', { questionId: '  q1  ' }),
    ]);
    expect(result.awards.map((award) => award.status)).toEqual([
      'awarded',
      'duplicate',
      'duplicate',
    ]);
    expect(result.awards[1]?.questionId).toBe('q1');
    expect(result.awards[2]?.questionId).toBe('q1');
    expect(result.totalPoints).toBe(2);
  });

  it('去重跨自然日生效（首次答对只算一次）', () => {
    const result = computeDailyScore([
      event('e1', 'objective_correct', '2026-03-09', { questionId: 'q1' }),
      event('e2', 'objective_correct', '2026-03-10', { questionId: 'q1' }),
    ]);
    expect(result.awards.map((award) => award.status)).toEqual(['awarded', 'duplicate']);
    expect(result.days).toEqual([{ scoringDate: '2026-03-09', points: 2, awardedEvents: 1 }]);
  });
});

describe('日常积分：历史补录与周冻结', () => {
  it('historical 记 0 分、消耗去重、不计学习天数', () => {
    const result = computeDailyScore([
      event('h1', 'objective_correct', '2026-03-09', {
        questionId: 'q1',
        historical: true,
      }),
      event('h2', 'daily_reading', '2026-03-09', { historical: true }),
      event('e1', 'objective_correct', '2026-03-10', { questionId: 'q1' }),
    ]);
    expect(result.awards.map((award) => award.status)).toEqual([
      'historical',
      'historical',
      'duplicate',
    ]);
    expect(result.awards.every((award) => award.awardedPoints === 0)).toBe(true);
    expect(result.days).toEqual([]);
    expect(result.totalPoints).toBe(0);
  });

  it('historical 之后的同题 live 事件记 duplicate（历史补录占用名额）', () => {
    const result = computeDailyScore([
      event('h1', 'subjective_passed', '2026-03-10', {
        questionId: 'q9',
        historical: true,
      }),
      event('l1', 'subjective_passed', '2026-03-10', { questionId: 'q9' }),
    ]);
    expect(result.awards[1]).toMatchObject({ status: 'duplicate', awardedPoints: 0 });
    expect(result.totalPoints).toBe(0);
  });

  it('周一 00:00 后上周事件记 frozen_week：0 分、消耗去重、不顺延', () => {
    const result = computeDailyScore([
      event('f1', 'objective_correct', '2026-03-08', {
        questionId: 'q1',
        receivedAtMs: MONDAY_MS,
      }),
      event('f2', 'objective_correct', '2026-03-09', {
        questionId: 'q1',
        receivedAtMs: MONDAY_MS,
      }),
      event('f3', 'action_checkin', '2026-03-08', { receivedAtMs: MONDAY_MS }),
    ]);
    expect(result.awards.map((award) => award.status)).toEqual([
      'frozen_week',
      'duplicate',
      'frozen_week',
    ]);
    expect(result.awards[0]?.scoringDate).toBe('2026-03-08');
    expect(result.awards.every((award) => award.awardedPoints === 0)).toBe(true);
    expect(result.days).toEqual([]);
  });

  it('上周事件不会被顺延到本周（本周同题首次答对仍可得 2 分）', () => {
    const result = computeDailyScore([
      event('f1', 'objective_correct', '2026-03-08', {
        questionId: 'q2',
        receivedAtMs: SERVER_MS,
      }),
      event('n1', 'objective_correct', '2026-03-10', {
        questionId: 'q3',
        receivedAtMs: SERVER_MS,
      }),
    ]);
    expect(result.awards.map((award) => award.status)).toEqual(['frozen_week', 'awarded']);
    expect(result.awards[0]?.scoringDate).toBe('2026-03-08');
    expect(result.totalPoints).toBe(2);
    expect(result.days).toEqual([{ scoringDate: '2026-03-10', points: 2, awardedEvents: 1 }]);
  });
});

describe('日常积分：48 小时钳制与学习天数', () => {
  it('计分日被钳制到服务端前后 48 小时窗口内', () => {
    const result = computeDailyScore([
      event('late', 'daily_reading', '2026-03-12', { receivedAtMs: SUNDAY_MS }),
      event('early', 'action_checkin', '2026-03-20', { receivedAtMs: SUNDAY_MS }),
      event('exact', 'roleplay_completed', '2026-03-14', { receivedAtMs: SUNDAY_MS }),
    ]);
    expect(result.awards.map((award) => award.scoringDate)).toEqual([
      '2026-03-13',
      '2026-03-15',
      '2026-03-14',
    ]);
    expect(result.days.map((day) => day.scoringDate)).toEqual([
      '2026-03-13',
      '2026-03-14',
      '2026-03-15',
    ]);
    expect(result.totalPoints).toBe(12);
  });

  it('同一天多条只算 1 个学习日，days 按日期升序', () => {
    const result = computeDailyScore([
      event('e1', 'daily_reading', '2026-03-10'),
      event('e2', 'action_checkin', '2026-03-09'),
      event('e3', 'roleplay_completed', '2026-03-09'),
      event('e4', 'objective_correct', '2026-03-10', { questionId: 'q1' }),
      event('e5', 'objective_correct', '2026-03-10', { questionId: 'q1' }),
      event('e6', 'daily_reading', '2026-03-10'),
    ]);
    expect(result.days).toEqual([
      { scoringDate: '2026-03-09', points: 10, awardedEvents: 2 },
      { scoringDate: '2026-03-10', points: 4, awardedEvents: 2 },
    ]);
    expect(result.totalPoints).toBe(14);
  });

  it('cap / duplicate / historical / frozen 都不产生学习日', () => {
    const result = computeDailyScore([
      ...objectiveBatch(21),
      event('dup', 'objective_correct', '2026-03-10', { questionId: 'q-obj-0' }),
      event('hist', 'action_checkin', '2026-03-09', { historical: true }),
      event('frozen', 'roleplay_completed', '2026-03-08', { receivedAtMs: MONDAY_MS }),
    ]);
    expect(result.days).toEqual([{ scoringDate: '2026-03-10', points: 40, awardedEvents: 20 }]);
    expect(result.totalPoints).toBe(40);
  });
});

describe('日常积分：周汇总', () => {
  /** 跨两周的混合事件：上周日冻结、本周一、本周日、下周一。 */
  const weeklyEvents: readonly DailyScoreEvent[] = [
    event('w1', 'daily_reading', '2026-03-08', { receivedAtMs: MONDAY_MS }),
    event('w2', 'objective_correct', '2026-03-09', { questionId: 'q-w2' }),
    event('w3', 'action_checkin', '2026-03-15', { receivedAtMs: SUNDAY_MS }),
    event('w4', 'roleplay_completed', '2026-03-15', { receivedAtMs: SUNDAY_MS }),
    event('w5', 'daily_reading', '2026-03-16', { receivedAtMs: NEXT_MONDAY_MS }),
  ];

  it('weekStart 必须是周一，否则 RangeError', () => {
    expect(() => computeWeeklyScoreSummary([], '2026-03-10')).toThrow(RangeError);
    expect(() => computeWeeklyScoreSummary([], '2026-03-15')).toThrow(RangeError);
    expect(() => computeWeeklyScoreSummary([], '2026-02-30')).toThrow(RangeError);
  });

  it('weekEnd = weekStart + 6 天，且正确跨月 / 跨年', () => {
    expect(computeWeeklyScoreSummary([], '2026-03-09').weekEnd).toBe('2026-03-15');
    expect(computeWeeklyScoreSummary([], '2026-01-26').weekEnd).toBe('2026-02-01');
    expect(computeWeeklyScoreSummary([], '2026-12-28').weekEnd).toBe('2027-01-03');
  });

  it('只汇总本周有效计分事件，冻结 / 上周 / 下周均被排除', () => {
    const summary = computeWeeklyScoreSummary(weeklyEvents, '2026-03-09');
    expect(summary.weekStart).toBe('2026-03-09');
    expect(summary.weekEnd).toBe('2026-03-15');
    expect(summary.totalPoints).toBe(12);
    expect(summary.studyDayCount).toBe(2);
    expect(summary.days).toEqual([
      { scoringDate: '2026-03-09', points: 2, awardedEvents: 1 },
      { scoringDate: '2026-03-15', points: 10, awardedEvents: 2 },
    ]);
    expect(summary.awards.map((award) => award.eventId)).toEqual(['w2', 'w3', 'w4']);
  });

  it('下一周只汇总自己的事件（上周事件不会顺延进来）', () => {
    const summary = computeWeeklyScoreSummary(weeklyEvents, '2026-03-16');
    expect(summary.weekEnd).toBe('2026-03-22');
    expect(summary.totalPoints).toBe(2);
    expect(summary.studyDayCount).toBe(1);
    expect(summary.awards.map((award) => award.eventId)).toEqual(['w5']);
    expect(summary.days).toEqual([{ scoringDate: '2026-03-16', points: 2, awardedEvents: 1 }]);
  });

  it('weekEnd 之后的事件不计入本周（迟到事件不改写上周）', () => {
    const summary = computeWeeklyScoreSummary(weeklyEvents, '2026-03-02');
    expect(summary.weekEnd).toBe('2026-03-08');
    expect(summary.totalPoints).toBe(0);
    expect(summary.studyDayCount).toBe(0);
    expect(summary.days).toEqual([]);
    expect(summary.awards).toEqual([]);
  });

  it('weekEnd（nextWeekStart 前一天）计入，nextWeekStart 当天排除', () => {
    const summary = computeWeeklyScoreSummary(
      [
        event('last-day', 'daily_reading', '2026-03-15', { receivedAtMs: SUNDAY_MS }),
        event('next-week', 'daily_reading', '2026-03-16', { receivedAtMs: NEXT_MONDAY_MS }),
      ],
      '2026-03-09',
    );
    expect(summary.awards.map((award) => award.eventId)).toEqual(['last-day']);
    expect(summary.awards[0]?.scoringDate).toBe('2026-03-15');
    expect(summary.totalPoints).toBe(2);
    expect(summary.days).toEqual([{ scoringDate: '2026-03-15', points: 2, awardedEvents: 1 }]);

    // 同一批事件在下周视角里只保留 03-16 那条（跨周边界互不串味）。
    const nextWeek = computeWeeklyScoreSummary(
      [
        event('last-day', 'daily_reading', '2026-03-15', { receivedAtMs: SUNDAY_MS }),
        event('next-week', 'daily_reading', '2026-03-16', { receivedAtMs: NEXT_MONDAY_MS }),
      ],
      '2026-03-16',
    );
    expect(nextWeek.awards.map((award) => award.eventId)).toEqual(['next-week']);
    expect(nextWeek.totalPoints).toBe(2);
  });

  it('周边界精确到毫秒：周日晚 23:59:59.999 仍属本周，下周一 00:00 属于下周', () => {
    const mondayZeroMs = Date.UTC(2026, 2, 15, 16, 0, 0); // 上海 2026-03-16 00:00
    const weekEndLastMs = mondayZeroMs - 1; // 上海 2026-03-15 23:59:59.999
    expect(toShanghaiDate(weekEndLastMs)).toBe('2026-03-15');
    expect(toShanghaiDate(mondayZeroMs)).toBe('2026-03-16');
    expect(toShanghaiWeekStart('2026-03-15')).toBe('2026-03-09');
    expect(toShanghaiWeekStart('2026-03-16')).toBe('2026-03-16');

    const inWeek = computeWeeklyScoreSummary(
      [event('edge-in', 'daily_reading', '2026-03-15', { receivedAtMs: weekEndLastMs })],
      '2026-03-09',
    );
    expect(inWeek.awards.map((award) => award.eventId)).toEqual(['edge-in']);
    expect(inWeek.weekEnd).toBe('2026-03-15');

    const nextWeek = computeWeeklyScoreSummary(
      [event('edge-in', 'daily_reading', '2026-03-15', { receivedAtMs: weekEndLastMs })],
      '2026-03-16',
    );
    expect(nextWeek.awards).toEqual([]);
  });

  it('空事件列表得到全零汇总', () => {
    const summary = computeWeeklyScoreSummary([], '2026-03-09');
    expect(summary.totalPoints).toBe(0);
    expect(summary.studyDayCount).toBe(0);
    expect(summary.days).toEqual([]);
    expect(summary.awards).toEqual([]);
  });

  it('M-13：unackedCount 只统计本周有效且未确认的事件（未提供集合时为 0）', () => {
    // 未提供集合：默认 0（向后兼容既有调用方）。
    expect(computeWeeklyScoreSummary(weeklyEvents, '2026-03-09').unackedCount).toBe(0);

    // 本周有效事件是 w2 / w3 / w4；上周冻结的 w1 与下周的 w5 不计入。
    const unackedAll = computeWeeklyScoreSummary(weeklyEvents, '2026-03-09', {
      unackedEventIds: new Set(['w1', 'w2', 'w3', 'w4', 'w5']),
    });
    expect(unackedAll.totalPoints).toBe(12);
    expect(unackedAll.unackedCount).toBe(3);

    const unackedOne = computeWeeklyScoreSummary(weeklyEvents, '2026-03-09', {
      unackedEventIds: new Set(['w3']),
    });
    expect(unackedOne.unackedCount).toBe(1);

    // 集合里全是本周之外的事件：待确认数为 0。
    const noneInWeek = computeWeeklyScoreSummary(weeklyEvents, '2026-03-09', {
      unackedEventIds: new Set(['w1', 'w5', 'nope']),
    });
    expect(noneInWeek.unackedCount).toBe(0);
  });
});

describe('日常积分：非法入参', () => {
  it('objective_correct / subjective_passed 缺 questionId 时抛 RangeError', () => {
    expect(() => computeDailyScore([event('e1', 'objective_correct', '2026-03-10')])).toThrow(
      RangeError,
    );
    expect(() => computeDailyScore([event('e1', 'subjective_passed', '2026-03-10')])).toThrow(
      RangeError,
    );
  });

  it('questionId 为 null 或全空白时抛 RangeError', () => {
    expect(() =>
      computeDailyScore([
        event('e1', 'objective_correct', '2026-03-10', { questionId: null }),
      ]),
    ).toThrow(RangeError);
    expect(() =>
      computeDailyScore([event('e1', 'subjective_passed', '2026-03-10', { questionId: '   ' })]),
    ).toThrow(RangeError);
    expect(() =>
      computeDailyScore([event('e1', 'objective_correct', '2026-03-10', { questionId: '' })]),
    ).toThrow(RangeError);
  });

  it('非法答题日或非法服务端时间抛 RangeError', () => {
    expect(() => computeDailyScore([event('e1', 'daily_reading', '2026-02-30')])).toThrow(
      RangeError,
    );
    expect(() =>
      computeDailyScore([
        event('e1', 'daily_reading', '2026-03-10', { receivedAtMs: Number.NaN }),
      ]),
    ).toThrow(RangeError);
  });

  it('非去重 kind 的 questionId 被忽略并记为 null', () => {
    const result = computeDailyScore([
      event('e1', 'action_checkin', '2026-03-10', { questionId: '   ' }),
    ]);
    expect(result.awards[0]?.questionId).toBeNull();
    expect(result.awards[0]?.status).toBe('awarded');
  });
});

describe('冲榜赛', () => {
  const startedAtMs = Date.UTC(2026, 2, 10, 2, 0, 0);
  const windowEndMs = startedAtMs + 3_600_000;

  it('截止时间取「窗口结束」与「开始 + 330 秒」的较小值', () => {
    expect(computeSprintDeadlineMs(startedAtMs, startedAtMs + 60_000)).toBe(startedAtMs + 60_000);
    expect(computeSprintDeadlineMs(startedAtMs, windowEndMs)).toBe(startedAtMs + 330_000);
  });

  it('基础分值：0 题 0 秒 = 300，10 题 0 秒 = 1300，10 题 400 秒 = 1000', () => {
    expect(computeSprintScore(0, 0)).toBe(300);
    expect(computeSprintScore(10, 0)).toBe(1300);
    expect(computeSprintScore(10, 400)).toBe(1000);
    expect(computeSprintScore(10, 300)).toBe(1000);
  });

  it('题数与用时先 floor，负用时钳到 0', () => {
    expect(computeSprintScore(3.9, 12.9)).toBe(588);
    expect(computeSprintScore(0, -50)).toBe(300);
    expect(computeSprintScore(10, -1)).toBe(1300);
  });

  it('题数超范围被钳制到 [0, 10]', () => {
    expect(computeSprintScore(12, 0)).toBe(1300);
    expect(computeSprintScore(10.7, 0)).toBe(1300);
    expect(computeSprintScore(-3, 0)).toBe(300);
  });

  it('非有限入参归 0', () => {
    expect(computeSprintScore(Number.NaN, Number.NaN)).toBe(300);
    expect(computeSprintScore(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(300);
    expect(computeSprintScore(Number.NaN, 100)).toBe(200);
    expect(computeSprintScore(5, Number.POSITIVE_INFINITY)).toBe(800);
  });

  it('submittedAt 恰好等于截止时间仍入榜，+1ms 不入榜但仍给分', () => {
    const onTime = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 330_000,
      correctCount: 8,
      serverElapsedSeconds: 100,
      clientElapsedSeconds: 120,
    });
    expect(onTime.deadlineMs).toBe(startedAtMs + 330_000);
    expect(onTime.eligibleForLeaderboard).toBe(true);
    expect(onTime.effectiveElapsedSeconds).toBe(120);
    expect(onTime.score).toBe(980);

    const late = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 330_001,
      correctCount: 8,
      serverElapsedSeconds: 100,
      clientElapsedSeconds: 120,
    });
    expect(late.eligibleForLeaderboard).toBe(false);
    expect(late.score).toBe(980);
  });

  it('截止时间受窗口结束时间约束', () => {
    const evaluation = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs: startedAtMs + 10_000,
      submittedAtMs: startedAtMs + 10_001,
      correctCount: 1,
      serverElapsedSeconds: 5,
    });
    expect(evaluation.deadlineMs).toBe(startedAtMs + 10_000);
    expect(evaluation.eligibleForLeaderboard).toBe(false);
  });

  it('有效用时取服务端与客户端较大值（客户端更慢时取客户端）', () => {
    const evaluation = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 100_000,
      correctCount: 4,
      serverElapsedSeconds: 60,
      clientElapsedSeconds: 250.9,
    });
    expect(evaluation.effectiveElapsedSeconds).toBe(250);
    expect(evaluation.score).toBe(450);
  });

  it('客户端用时缺失或为 null 时回退到服务端用时', () => {
    const nullClient = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 100_000,
      correctCount: 4,
      serverElapsedSeconds: 60,
      clientElapsedSeconds: null,
    });
    expect(nullClient.effectiveElapsedSeconds).toBe(60);
    expect(nullClient.score).toBe(640);

    const missingClient = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 100_000,
      correctCount: 4,
      serverElapsedSeconds: 60,
    });
    expect(missingClient.effectiveElapsedSeconds).toBe(60);
    expect(missingClient.score).toBe(640);
  });

  it('客户端用时更慢时取客户端，且服务端 / 客户端都按 floor 归一化', () => {
    const evaluation = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 100_000,
      correctCount: 4,
      serverElapsedSeconds: 59.9,
      clientElapsedSeconds: 120.7,
    });
    expect(evaluation.effectiveElapsedSeconds).toBe(120);
    expect(evaluation.score).toBe(580);

    const serverWins = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 100_000,
      correctCount: 4,
      serverElapsedSeconds: 200,
      clientElapsedSeconds: 120,
    });
    expect(serverWins.effectiveElapsedSeconds).toBe(200);
    expect(serverWins.score).toBe(500);
  });

  it('超期提交仍返回分数，只是不入榜', () => {
    const evaluation = evaluateSprintSubmission({
      startedAtMs,
      windowEndMs,
      submittedAtMs: startedAtMs + 900_000,
      correctCount: 10,
      serverElapsedSeconds: 330,
      clientElapsedSeconds: 330,
    });
    expect(evaluation.eligibleForLeaderboard).toBe(false);
    expect(evaluation.score).toBe(1000);
  });

  it('名次奖励覆盖 1/2/3 与全部兜底分支', () => {
    expect(getSprintRankReward(1)).toBe(50);
    expect(getSprintRankReward(2)).toBe(30);
    expect(getSprintRankReward(3)).toBe(20);
    expect(getSprintRankReward(0)).toBe(0);
    expect(getSprintRankReward(-1)).toBe(0);
    expect(getSprintRankReward(1.5)).toBe(0);
    expect(getSprintRankReward(4)).toBe(0);
    expect(getSprintRankReward(Number.NaN)).toBe(0);
    expect(getSprintRankReward(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('日常分与冲榜分完全隔离', () => {
  it('冲榜满分不影响日常积分，日常积分也不影响冲榜得分', () => {
    const before = computeDailyScore(objectiveBatch(20));
    const submission: SprintSubmission = {
      startedAtMs: Date.UTC(2026, 2, 10, 2, 0, 0),
      windowEndMs: Date.UTC(2026, 2, 10, 3, 0, 0),
      submittedAtMs: Date.UTC(2026, 2, 10, 2, 1, 0),
      correctCount: 10,
      serverElapsedSeconds: 0,
      clientElapsedSeconds: 0,
    };
    const sprint = evaluateSprintSubmission(submission);
    const after = computeDailyScore(objectiveBatch(20));

    expect(sprint.score).toBe(1300);
    expect(sprint.eligibleForLeaderboard).toBe(true);
    // 冲榜 10 题不产生日常 objective_correct 分，也不占 20 题上限。
    expect(before.totalPoints).toBe(40);
    expect(after).toEqual(before);
    expect(after.awards.every((award) => award.kind === 'objective_correct')).toBe(true);
    expect(computeSprintScore(10, 0)).toBe(1300);
    expect(computeDailyScore([]).totalPoints).toBe(0);
  });
});
