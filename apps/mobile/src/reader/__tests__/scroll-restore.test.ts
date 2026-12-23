/**
 * T-M5-UX3-round3 项 2（UX-12）：阅读器长章节续读防抢跑。
 *
 * 覆盖：
 * - 纯决策 `resolveScrollRestoreAction`（未测量等待 / 可滚足够立即 / 不足延后）；
 * - 状态机四步时序：onLayout 先到不抢跑停 0；内容 1300 / 视口 700 不抢跑停 600；
 *   后续内容 1800 / 视口 700 精确滚到 1000 并标完成；整章最大可滚 600 且不再涨高
 *   时 350ms 兜底停在 600 不死锁；
 * - 每次 onContentSizeChange 重置兜底定时器；用户拖动 / cancel 清定时器；
 * - BookReaderOverlay 接线断言（只读源码，不加载 React / RN）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  SCROLL_RESTORE_SETTLE_DELAY_MS,
  createScrollRestoreController,
  resolveScrollRestoreAction,
  type ScrollRestoreTimer,
} from '../scroll-restore';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

interface ScheduledEntry {
  readonly at: number;
  readonly callback: () => void;
}

/** 可控时钟：按毫秒推进并只触发到点定时器。 */
function makeHarness(target = 1000) {
  const scrolls: number[] = [];
  const marks: (number | null)[] = [];
  let now = 0;
  let nextId = 1;
  const scheduled = new Map<number, ScheduledEntry>();
  const timer: ScrollRestoreTimer = {
    schedule: (callback, delayMs) => {
      const id = nextId++;
      scheduled.set(id, { at: now + delayMs, callback });
      return id;
    },
    cancel: (handle) => {
      scheduled.delete(handle as number);
    },
  };
  const controller = createScrollRestoreController({
    target,
    scrollToOffset: (offset) => {
      scrolls.push(offset);
    },
    markRestored: (offset) => {
      marks.push(offset);
    },
    timer,
  });
  const advance = (deltaMs: number): void => {
    now += deltaMs;
    const due = [...scheduled.entries()]
      .filter(([, entry]) => entry.at <= now)
      .sort((a, b) => a[1].at - b[1].at);
    for (const [id, entry] of due) {
      if (!scheduled.has(id)) {
        continue;
      }
      scheduled.delete(id);
      entry.callback();
    }
  };
  return {
    controller,
    scrolls,
    marks,
    advance,
    pendingCount: () => scheduled.size,
  };
}

describe('UX-12 resolveScrollRestoreAction', () => {
  it('视口或内容高度未测量 / 目标非法 → 等待', () => {
    expect(resolveScrollRestoreAction({ target: 1000, contentHeight: 0, listHeight: 700 })).toEqual({
      kind: 'wait',
    });
    expect(resolveScrollRestoreAction({ target: 1000, contentHeight: 1800, listHeight: 0 })).toEqual({
      kind: 'wait',
    });
    expect(resolveScrollRestoreAction({ target: 0, contentHeight: 1800, listHeight: 700 })).toEqual({
      kind: 'wait',
    });
    expect(
      resolveScrollRestoreAction({
        target: 1000,
        contentHeight: Number.NaN,
        listHeight: 700,
      }),
    ).toEqual({ kind: 'wait' });
  });

  it('maxScrollable >= target → 立即精确到目标；不足 → defer 到当前最大可滚', () => {
    expect(
      resolveScrollRestoreAction({ target: 1000, contentHeight: 1800, listHeight: 700 }),
    ).toEqual({ kind: 'immediate', offset: 1000 });
    expect(
      resolveScrollRestoreAction({ target: 1000, contentHeight: 1700, listHeight: 700 }),
    ).toEqual({ kind: 'immediate', offset: 1000 });
    expect(
      resolveScrollRestoreAction({ target: 1000, contentHeight: 1300, listHeight: 700 }),
    ).toEqual({ kind: 'defer', offset: 600 });
    expect(
      resolveScrollRestoreAction({ target: 1000, contentHeight: 800, listHeight: 700 }),
    ).toEqual({ kind: 'defer', offset: 100 });
  });
});

describe('UX-12 续读状态机时序', () => {
  it('目标 1000：onLayout 先到不抢跑停 0；内容 1300 / 视口 700 不抢跑；后续 1800 精确到 1000 并标完成', () => {
    const h = makeHarness(1000);

    // 1) onLayout 先到（内容高度尚未测量）→ 不滚、不标完成。
    h.controller.onLayout(700);
    expect(h.scrolls).toEqual([]);
    expect(h.marks).toEqual([]);
    expect(h.controller.isRestored()).toBe(false);
    expect(h.pendingCount()).toBe(0);

    // 2) 内容 1300 / 视口 700（最大可滚 600 < 1000）→ 不抢跑：未立即滚 600。
    h.controller.onContentSizeChange(1300);
    expect(h.scrolls).toEqual([]);
    expect(h.marks).toEqual([]);
    expect(h.controller.isRestored()).toBe(false);
    expect(h.pendingCount()).toBe(1);

    // 倒计时未到不滚。
    h.advance(SCROLL_RESTORE_SETTLE_DELAY_MS - 1);
    expect(h.scrolls).toEqual([]);

    // 3) 定时器到点前内容涨到 1800（最大可滚 1100 >= 1000）→ 精确滚到 1000 并标完成。
    h.controller.onContentSizeChange(1800);
    expect(h.scrolls).toEqual([1000]);
    expect(h.marks).toEqual([1000]);
    expect(h.controller.isRestored()).toBe(true);
    expect(h.pendingCount()).toBe(0);

    // 旧定时器已清，绝不出现第二次滚动。
    h.advance(1000);
    expect(h.scrolls).toEqual([1000]);
    expect(h.marks).toEqual([1000]);
  });

  it('内容 1300 / 视口 700 时停住不抢跑，350ms 内无新高度才兜底停在 600 并标完成（不死锁）', () => {
    const h = makeHarness(1000);
    h.controller.onLayout(700);
    h.controller.onContentSizeChange(1300);
    h.advance(SCROLL_RESTORE_SETTLE_DELAY_MS - 1);
    expect(h.scrolls).toEqual([]);
    expect(h.controller.isRestored()).toBe(false);

    h.advance(1);
    expect(h.scrolls).toEqual([600]);
    expect(h.marks).toEqual([600]);
    expect(h.controller.isRestored()).toBe(true);
    expect(h.pendingCount()).toBe(0);

    // 已完成后即使再收到高度变化也不会重复滚动或覆盖用户位置。
    h.controller.onContentSizeChange(2000);
    expect(h.scrolls).toEqual([600]);
    expect(h.marks).toEqual([600]);
  });

  it('每次新的 onContentSizeChange 都重置 350ms 兜底定时器', () => {
    const h = makeHarness(1000);
    h.controller.onLayout(700);
    h.controller.onContentSizeChange(1300);
    h.advance(200);
    // 高度没变但事件再次到来：重新计时。
    h.controller.onContentSizeChange(1300);
    h.advance(SCROLL_RESTORE_SETTLE_DELAY_MS - 1);
    expect(h.scrolls).toEqual([]);
    h.advance(1);
    expect(h.scrolls).toEqual([600]);
    expect(h.controller.isRestored()).toBe(true);
  });

  it('用户主动拖动：立即标完成并清定时器，不再自动滚动', () => {
    const h = makeHarness(1000);
    h.controller.onLayout(700);
    h.controller.onContentSizeChange(1300);
    expect(h.pendingCount()).toBe(1);

    h.controller.onUserDrag();
    expect(h.controller.isRestored()).toBe(true);
    expect(h.marks).toEqual([null]);
    expect(h.pendingCount()).toBe(0);
    h.advance(1000);
    expect(h.scrolls).toEqual([]);
    expect(h.marks).toEqual([null]);
  });

  it('cancel（切章 / 重置 / 卸载）：清定时器且不触发滚动 / 完成标记', () => {
    const h = makeHarness(1000);
    h.controller.onLayout(700);
    h.controller.onContentSizeChange(1300);
    h.controller.cancel();
    expect(h.controller.isRestored()).toBe(true);
    expect(h.pendingCount()).toBe(0);
    h.advance(1000);
    expect(h.scrolls).toEqual([]);
    expect(h.marks).toEqual([]);
  });
});

describe('UX-12 BookReaderOverlay 接线', () => {
  const source = readSource('../BookReaderOverlay.tsx');

  it('同时记录 contentHeightRef / listHeightRef，onLayout 走状态机守卫不再绕过内容高度', () => {
    expect(source).toContain('const contentHeightRef = useRef(0);');
    expect(source).toContain('contentHeightRef.current = height;');
    expect(source).toContain('listHeightRef.current = event.nativeEvent.layout.height;');
    expect(source).toContain('controller.onLayout(listHeightRef.current);');
    expect(source).toContain('controller.onContentSizeChange(contentHeight);');
    expect(source).not.toContain(
      'if (contentHeight !== undefined && contentHeight > 0 && contentHeight <= target)',
    );
  });

  it('onScrollBeginDrag 接管恢复；切章 / 重置 / 卸载清掉定时器', () => {
    expect(source).toContain('onScrollBeginDrag={handleScrollBeginDrag}');
    expect(source).toContain('restoreControllerRef.current.onUserDrag()');
    expect(source.match(/clearScrollRestore\(\);/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(source).toContain('createScrollRestoreController({');
  });
});
