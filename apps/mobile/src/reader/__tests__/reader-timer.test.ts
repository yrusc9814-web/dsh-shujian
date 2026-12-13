/**
 * VAN-242：阅读器前台计时刷库节奏（纯函数）。
 *
 * 验收点：当日跨过 180 秒领完奖励后，不再每秒写库，而是回到 5 秒批处理。
 */
import { describe, expect, it } from 'vitest';

import {
  REWARD_THRESHOLD_SECONDS,
  SECONDS_FLUSH_EVERY,
  shouldFlushReadingSeconds,
} from '../reader-timer';

describe('前台计时刷库节奏', () => {
  it('常量口径：5 秒批处理、180 秒门槛', () => {
    expect(SECONDS_FLUSH_EVERY).toBe(5);
    expect(REWARD_THRESHOLD_SECONDS).toBe(180);
  });

  it('未领奖：攒满 5 秒才批处理，第 1~4 秒不写库', () => {
    for (let pending = 1; pending < SECONDS_FLUSH_EVERY; pending += 1) {
      expect(shouldFlushReadingSeconds({ pending, known: 0, rewarded: false })).toBe(false);
    }
    expect(
      shouldFlushReadingSeconds({ pending: SECONDS_FLUSH_EVERY, known: 0, rewarded: false }),
    ).toBe(true);
  });

  it('未领奖且跨过 180 秒：当秒立即 flush（只发一次分）', () => {
    expect(shouldFlushReadingSeconds({ pending: 1, known: 179, rewarded: false })).toBe(true);
    expect(shouldFlushReadingSeconds({ pending: 1, known: 178, rewarded: false })).toBe(false);
    expect(shouldFlushReadingSeconds({ pending: 2, known: 178, rewarded: false })).toBe(true);
  });

  it('已领奖：即使累计远超 180 秒也回到 5 秒批处理，不再每秒写库', () => {
    expect(shouldFlushReadingSeconds({ pending: 1, known: 180, rewarded: true })).toBe(false);
    expect(shouldFlushReadingSeconds({ pending: 3, known: 900, rewarded: true })).toBe(false);
    expect(shouldFlushReadingSeconds({ pending: 4, known: 1_800, rewarded: true })).toBe(false);
    expect(shouldFlushReadingSeconds({ pending: 5, known: 1_800, rewarded: true })).toBe(true);
  });

  it('脏值（NaN / 负数）按 0 处理，不会误触发或死等', () => {
    expect(shouldFlushReadingSeconds({ pending: Number.NaN, known: 0, rewarded: false })).toBe(
      false,
    );
    expect(shouldFlushReadingSeconds({ pending: -3, known: -100, rewarded: false })).toBe(false);
    expect(shouldFlushReadingSeconds({ pending: 1, known: Number.NaN, rewarded: false })).toBe(
      false,
    );
  });
});
