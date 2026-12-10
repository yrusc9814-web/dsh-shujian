/**
 * 积分规则表与上限常量（VAN-230 / VAN-233）。
 *
 * 平台约束：本文件只有纯数据与纯函数，不读取宿主时间、时区或任何平台 API；所有表在
 * 模块初始化时 `Object.freeze`，防止下游运行时改写规则。`DAILY_SCORE_CAPS` 的 5 项
 * `maxPointsPerDay` 之和恒等于 `DAILY_TOTAL_CAP`（40 + 15 + 10 + 10 + 2 = 77）。
 */

/** 积分规则版本号；日常分与冲榜分共用同一版本，语义变化时必须递增。 */
export const SCORING_RULE_VERSION = 1;

/** 单日日常积分总上限（恰好等于 5 个分项上限之和）。 */
export const DAILY_TOTAL_CAP = 77;

/** 计分事件来源（M0 兼容保留，零破坏）。 */
export type ScoreEventSource = 'reading' | 'quiz' | 'review' | 'sprint';

/** 日常积分种类；冲榜赛不落任何日常种类。 */
export type DailyScoreKind =
  | 'objective_correct'
  | 'subjective_passed'
  | 'roleplay_completed'
  | 'action_checkin'
  | 'daily_reading';

/** 单条积分规则的结构化描述。 */
export interface ScoreRule {
  readonly id: string;
  readonly kind: DailyScoreKind;
  readonly source: ScoreEventSource;
  readonly points: number;
  /** 每日次数上限。 */
  readonly dailyLimit: number;
  readonly description: string;
}

/** 单个日常积分种类的上限三元组。 */
export interface DailyScoreCap {
  readonly pointsPerEvent: number;
  readonly maxEventsPerDay: number;
  readonly maxPointsPerDay: number;
}

/**
 * 5 类日常积分的上限表。
 * 每项 `pointsPerEvent * maxEventsPerDay === maxPointsPerDay`，且 5 项之和为 77。
 */
export const DAILY_SCORE_CAPS: Readonly<Record<DailyScoreKind, DailyScoreCap>> = Object.freeze({
  objective_correct: Object.freeze({ pointsPerEvent: 2, maxEventsPerDay: 20, maxPointsPerDay: 40 }),
  subjective_passed: Object.freeze({ pointsPerEvent: 3, maxEventsPerDay: 5, maxPointsPerDay: 15 }),
  roleplay_completed: Object.freeze({ pointsPerEvent: 5, maxEventsPerDay: 2, maxPointsPerDay: 10 }),
  action_checkin: Object.freeze({ pointsPerEvent: 5, maxEventsPerDay: 2, maxPointsPerDay: 10 }),
  daily_reading: Object.freeze({ pointsPerEvent: 2, maxEventsPerDay: 1, maxPointsPerDay: 2 }),
});

/** 5 条日常积分规则（id 顺序固定，供 UI / 文案消费）。 */
export const SCORE_RULES: readonly ScoreRule[] = Object.freeze([
  Object.freeze({
    id: 'objective_first_correct',
    kind: 'objective_correct',
    source: 'quiz',
    points: 2,
    dailyLimit: 20,
    description: '客观题首次答对',
  }),
  Object.freeze({
    id: 'subjective_passed',
    kind: 'subjective_passed',
    source: 'review',
    points: 3,
    dailyLimit: 5,
    description: '主观题通过评分',
  }),
  Object.freeze({
    id: 'roleplay_completed',
    kind: 'roleplay_completed',
    source: 'review',
    points: 5,
    dailyLimit: 2,
    description: '完成一次角色扮演',
  }),
  Object.freeze({
    id: 'action_checkin',
    kind: 'action_checkin',
    source: 'reading',
    points: 5,
    dailyLimit: 2,
    description: '完成行动打卡',
  }),
  Object.freeze({
    id: 'daily_reading',
    kind: 'daily_reading',
    source: 'reading',
    points: 2,
    dailyLimit: 1,
    description: '完成当日阅读',
  }),
]);

/** 冲榜赛题量。 */
export const SPRINT_QUESTION_COUNT = 10;

/** 冲榜赛基准用时（秒），用于时间分。 */
export const SPRINT_BASE_SECONDS = 300;

/** 冲榜赛宽限时间（秒）；超过基准 + 宽限即视为超期。 */
export const SPRINT_GRACE_SECONDS = 30;

/** 冲榜赛名次奖励（仅前三名有奖励）。 */
export const SPRINT_RANK_REWARDS: Readonly<Record<1 | 2 | 3, number>> = Object.freeze({
  1: 50,
  2: 30,
  3: 20,
});

/** 判断一个字符串是否为已知的计分事件来源（类型守卫）。 */
export function isScoreEventSource(value: string): value is ScoreEventSource {
  return (
    value === 'reading' || value === 'quiz' || value === 'review' || value === 'sprint'
  );
}
