/**
 * 阅读器前台计时刷库节奏（VAN-242，纯函数、零原生依赖）。
 *
 * 背景：`BookReaderOverlay` 每秒累计前台有效阅读秒数。
 * - 当日还没领奖时，跨过 180 秒门槛的那一秒必须立刻落库（服务层只发一次分）；
 * - 当日已领奖后，没有任何「必须马上写」的理由，回到 5 秒批处理即可，
 *   不必每秒写一次库（老实现会在领奖后仍然每秒写库）。
 */
import { DAILY_READING_REWARD_SECONDS } from '../db/reader-store';

/** 前台秒数攒批落库粒度（秒）。 */
export const SECONDS_FLUSH_EVERY = 5;

/** 单日积分门槛（秒）：唯一真源在 `db/reader-store`，这里只做别名导出。 */
export const REWARD_THRESHOLD_SECONDS = DAILY_READING_REWARD_SECONDS;

/** 判断当前这一秒是否需要 flush。 */
export interface ReadingSecondsFlushInput {
  /** 尚未落库的秒数。 */
  readonly pending: number;
  /** 已落库的当日累计秒数。 */
  readonly known: number;
  /** 当日是否已经领过 180 秒奖励。 */
  readonly rewarded: boolean;
}

/**
 * 是否立即 flush。
 *
 * - 已攒满 5 秒：flush（批处理上限，避免长时间不落库）；
 * - 当日未领奖且累计已够 180 秒：立刻 flush（领奖那一秒必须马上写）；
 * - 其余情况（含领奖后不足 5 秒）：等下一秒继续攒。
 */
export function shouldFlushReadingSeconds(input: ReadingSecondsFlushInput): boolean {
  const pending = Number.isFinite(input.pending) ? Math.max(0, input.pending) : 0;
  const known = Number.isFinite(input.known) ? Math.max(0, input.known) : 0;
  if (pending >= SECONDS_FLUSH_EVERY) {
    return true;
  }
  return !input.rewarded && known + pending >= REWARD_THRESHOLD_SECONDS;
}
