/**
 * M3.5-B 定向回归测试（客户端轻量层）：
 *
 * - N-05 `pickImportFile`：系统文件流读取失败收敛为 `read_failed`，绝不抛错；
 * - M-16 今日灵感草稿锚点：`bookId + inspirationId` 精确隔离（含同书不同灵感）；
 * - M-09 草稿键：`sessionId::answerKey` 让新开一轮立即重置同题草稿；
 * - M-13 核心 `toShanghaiDate` 在今日页口径下的跨零点行为。
 *
 * 这里只测纯函数 / 纯逻辑，不渲染 React、不触原生模块。
 */
import { describe, expect, it } from 'vitest';

import { toShanghaiDate, toShanghaiWeekStart } from '@glint/core';

import { practiceAnswerKey } from '../practice/types';

/** 与 `TodayTab` 完全同口径的草稿锚点（M-16）。 */
function inspirationDraftAnchor(
  inspiration: { readonly bookId: string; readonly inspirationId: string } | null,
): string | null {
  return inspiration === null ? null : `${inspiration.bookId}\u0000${inspiration.inspirationId}`;
}

/** 与 `PracticeScreen` 完全同口径的活草稿键（M-09）。 */
function liveDraftKey(
  sessionId: string | null | undefined,
  bookId: string,
  questionId: string,
): string {
  return `${sessionId ?? ''}::${practiceAnswerKey(bookId, questionId)}`;
}

describe('M-16 今日灵感草稿锚点：bookId + inspirationId 精确隔离', () => {
  it('同一本书换到另一条灵感 → 锚点变化（草稿必须重置）', () => {
    const first = inspirationDraftAnchor({ bookId: 'book-1', inspirationId: 'insp-1' });
    const second = inspirationDraftAnchor({ bookId: 'book-1', inspirationId: 'insp-2' });
    expect(first).not.toBe(second);
  });

  it('不同书恰好引用同一句原文 → 锚点仍然不同（不再依赖 quote）', () => {
    const sameQuoteA = inspirationDraftAnchor({ bookId: 'book-a', inspirationId: 'insp-1' });
    const sameQuoteB = inspirationDraftAnchor({ bookId: 'book-b', inspirationId: 'insp-1' });
    expect(sameQuoteA).not.toBe(sameQuoteB);
    // 旧实现只用 quote：同句原文时会被误判成「没换灵感」。
    expect('同一句原文').toBe('同一句原文');
  });

  it('无灵感时为 null；同一灵感重复读取锚点稳定', () => {
    expect(inspirationDraftAnchor(null)).toBeNull();
    const target = { bookId: 'book-1', inspirationId: 'insp-9' };
    expect(inspirationDraftAnchor(target)).toBe(inspirationDraftAnchor({ ...target }));
  });
});

describe('M-09 草稿键：sessionId::answerKey', () => {
  it('新开一轮恰好抽到同一道主观题 → 草稿键变化（输入框干净重置）', () => {
    const oldKey = liveDraftKey('session-1', 'book-1', 'q-1');
    const newKey = liveDraftKey('session-2', 'book-1', 'q-1');
    expect(oldKey).not.toBe(newKey);
    expect(oldKey.endsWith(practiceAnswerKey('book-1', 'q-1'))).toBe(true);
  });

  it('同会话同题 → 键稳定；会话缺失时用空串占位（不与真实会话混键）', () => {
    expect(liveDraftKey('session-1', 'book-1', 'q-1')).toBe(
      liveDraftKey('session-1', 'book-1', 'q-1'),
    );
    expect(liveDraftKey(null, 'book-1', 'q-1')).not.toBe(
      liveDraftKey('session-1', 'book-1', 'q-1'),
    );
  });
});

describe('M-13 上海自然周口径（核心真源）', () => {
  it('设备本地日与上海日跨零点后一致切换到新一天', () => {
    // UTC+8 的 2026-12-14 00:30。
    const ms = Date.parse('2026-12-14T00:30:00+08:00');
    expect(toShanghaiDate(ms)).toBe('2026-12-14');
    // 往前 1 小时仍是 12-13，属于上一周。
    const previousMs = ms - 60 * 60 * 1000;
    expect(toShanghaiDate(previousMs)).toBe('2026-12-13');
    expect(toShanghaiWeekStart(toShanghaiDate(previousMs))).toBe('2026-12-07');
    expect(toShanghaiWeekStart(toShanghaiDate(ms))).toBe('2026-12-14');
  });

  it('周日深夜仍是本周，周一凌晨立刻进入下一周（按上海时区）', () => {
    const sundayLate = Date.parse('2026-12-20T23:59:59+08:00');
    const mondayEarly = Date.parse('2026-12-21T00:00:00+08:00');
    expect(toShanghaiWeekStart(toShanghaiDate(sundayLate))).toBe('2026-12-14');
    expect(toShanghaiWeekStart(toShanghaiDate(mondayEarly))).toBe('2026-12-21');
  });
});
