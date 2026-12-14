/**
 * 阅读器前台计时刷库节奏（VAN-242 / M3.5-B M-11，纯函数、零原生依赖）。
 *
 * 背景：`BookReaderOverlay` 每秒累计前台有效阅读秒数。
 * - 当日还没领奖时，跨过 180 秒门槛的那一秒必须立刻落库（服务层只发一次分）；
 * - 当日已领奖后，没有任何「必须马上写」的理由，回到 5 秒批处理即可，
 *   不必每秒写一次库（老实现会在领奖后仍然每秒写库）；
 * - 待写秒数按「设备本地自然日」分桶：熬夜跨过 00:00 后，昨天的残余秒数仍记
 *   在昨天，绝不错记到今天（`shouldRolloverReadingDate`）；
 * - 排空时按日期升序逐桶写（`listPendingSecondsBuckets`），先落昨天的账再落今天。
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

/**
 * 是否需要把计时切换到新的自然日（熬夜跨过 00:00）。
 *
 * 切换时必须把 `known` / `rewarded` 归零并异步对齐当天真实累计 ——
 * 昨天的 180 秒奖励绝不占今天的名额。
 */
export function shouldRolloverReadingDate(activeDate: string, today: string): boolean {
  return activeDate !== today;
}

/** 待排空的一个自然日桶。 */
export interface PendingSecondsBucket {
  readonly date: string;
  readonly seconds: number;
}

/**
 * 待排空的桶列表：只含正秒数，按日期**升序**（先落昨天的账，再落今天）。
 *
 * 排序用码点比较：`YYYY-MM-DD` 的字典序即时间序，不依赖 locale。
 */
export function listPendingSecondsBuckets(
  pendingByDate: ReadonlyMap<string, number>,
): PendingSecondsBucket[] {
  const buckets: PendingSecondsBucket[] = [];
  for (const [date, rawSeconds] of pendingByDate) {
    const seconds = Number.isFinite(rawSeconds) ? Math.round(rawSeconds) : 0;
    if (seconds > 0) {
      buckets.push({ date, seconds });
    }
  }
  buckets.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return buckets;
}
