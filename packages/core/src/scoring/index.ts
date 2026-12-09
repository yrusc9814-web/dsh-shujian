/**
 * 共享积分规则的唯一真源边界。
 *
 * M1-5 会在这里落地完整的阅读 / 刷题 / 复习 / 冲榜计分规则；在此之前保持
 * 「类型 + 空表 + 版本号」的最小骨架，避免提前固化尚未评审的数值。
 *
 * 架构红线（由 scripts/check-arch.mjs 守卫）：
 * - `apps/mobile` 与 `apps/cloud` 不得出现独立的 `*scoring*.ts(x)` 文件；
 * - 也不得重复定义积分规则函数或常量（如 DAILY_SCORE_CAPS / SCORE_RULES /
 *   clampScoringDate / computeSprintScore / computeDailyScore /
 *   reviewIntervalForStage / isWeekFrozen），一律通过 `@glint/core` 引用。
 */

/** 积分规则表的结构版本，规则变更时递增，便于同步协议对账。 */
export const SCORING_RULE_VERSION = 0;

/** 会产生积分的行为来源。 */
export type ScoreEventSource = 'reading' | 'quiz' | 'review' | 'sprint';

/** 单条积分规则。 */
export interface ScoreRule {
  readonly id: string;
  readonly source: ScoreEventSource;
  readonly points: number;
  readonly description: string;
}

/**
 * 每类行为每日可得积分上限。
 * M1-5 定稿前保持空表，不提前编造数值。
 */
export const DAILY_SCORE_CAPS: Readonly<Partial<Record<ScoreEventSource, number>>> =
  Object.freeze({});

/**
 * 规则总表。
 * M1-5 定稿前保持空表，任何 workspace 都不得自行维护副本。
 */
export const SCORE_RULES: readonly ScoreRule[] = Object.freeze([]);

/** 判断一个字符串是否为已知的积分行为来源。 */
export function isScoreEventSource(value: string): value is ScoreEventSource {
  return (
    value === 'reading' || value === 'quiz' || value === 'review' || value === 'sprint'
  );
}
