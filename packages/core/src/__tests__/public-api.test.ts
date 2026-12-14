/**
 * 顶层包入口契约测试（M3.5-B / M-13）。
 *
 * 只验证「`@glint/core` 顶层 barrel 确实把关键真源导出给两端消费」，
 * 不重复测试实现细节（实现见 `scoring/__tests__` / `sync/__tests__`）。
 */
import { describe, expect, it } from 'vitest';

import * as core from '../index';

describe('@glint/core 顶层导出契约', () => {
  it('toShanghaiDate / toShanghaiWeekStart 可直接从包入口引用', () => {
    expect(typeof core.toShanghaiDate).toBe('function');
    expect(typeof core.toShanghaiWeekStart).toBe('function');
    expect(core.toShanghaiDate(0)).toBe('1970-01-01');
    // 北京时间 2026-12-14 00:30 = UTC 2026-12-13 16:30（跨零点按上海时区算新一天）。
    expect(core.toShanghaiDate(Date.UTC(2026, 11, 13, 16, 30))).toBe('2026-12-14');
    expect(core.toShanghaiWeekStart('2026-12-14')).toBe('2026-12-14');
  });

  it('DAILY_SCORE_CAPS / isAnswerCorrect / scopeBookEntityId 可从包入口引用', () => {
    expect(core.DAILY_SCORE_CAPS.action_checkin.pointsPerEvent).toBe(5);
    expect(typeof core.isAnswerCorrect).toBe('function');
    expect(typeof core.scopeBookEntityId).toBe('function');
  });
});
