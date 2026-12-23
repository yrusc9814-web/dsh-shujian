/**
 * 阅读器长章节续读防抢跑（UX-12）。
 *
 * 修复背景：FlatList 挂载时 `onLayout` 先于 `onContentSizeChange` 到达，
 * 旧实现无参调用恢复逻辑直接 `scrollToOffset(target)` 并标记完成；内容高度
 * 尚未测量时该调用会被静默吞掉，后续 `onContentSizeChange` 又因已标记完成
 * 不再恢复，长章节续读就丢在章首。
 *
 * 纯逻辑（零 React / RN 依赖）：
 * - `resolveScrollRestoreAction`：给定目标偏移、内容高度与视口高度给出决策；
 * - `createScrollRestoreController`：带 350ms 防抖兜底的状态机，可注入定时器。
 */

/** 内容高度迟迟不再增长时，等待多久后按真实最大可滚位置兜底。 */
export const SCROLL_RESTORE_SETTLE_DELAY_MS = 350;

/** 归一化高度：非法 / 负数按 0 处理。 */
function normalizeHeight(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** 单次布局快照下的续读决策入参。 */
export interface ScrollRestoreInput {
  readonly target: number;
  readonly contentHeight: number;
  readonly listHeight: number;
}

/** 单次布局快照下的续读决策。 */
export type ScrollRestoreAction =
  | { readonly kind: 'wait' }
  | { readonly kind: 'immediate'; readonly offset: number }
  | { readonly kind: 'defer'; readonly offset: number };

/**
 * 决策纯函数：
 * - 目标 <= 0、视口 / 内容高度尚未测量（<= 0）→ `wait`（不滚、不标完成）；
 * - `maxScrollable = max(0, contentHeight - listHeight)`；
 * - `maxScrollable >= target` → `immediate`（精确滚到 target 并完成）；
 * - `maxScrollable < target` → `defer`（先等后续高度补齐；兜底偏移 = maxScrollable）。
 */
export function resolveScrollRestoreAction(input: ScrollRestoreInput): ScrollRestoreAction {
  const target =
    typeof input.target === 'number' && Number.isFinite(input.target)
      ? Math.max(0, input.target)
      : 0;
  const contentHeight = normalizeHeight(input.contentHeight);
  const listHeight = normalizeHeight(input.listHeight);
  if (target <= 0 || contentHeight <= 0 || listHeight <= 0) {
    return { kind: 'wait' };
  }
  const maxScrollable = Math.max(0, contentHeight - listHeight);
  if (maxScrollable >= target) {
    return { kind: 'immediate', offset: target };
  }
  return { kind: 'defer', offset: Math.min(target, maxScrollable) };
}

/** 可注入定时器（单测用假时钟，生产用全局 setTimeout / clearTimeout）。 */
export interface ScrollRestoreTimer {
  readonly schedule: (callback: () => void, delayMs: number) => unknown;
  readonly cancel: (handle: unknown) => void;
}

const DEFAULT_TIMER: ScrollRestoreTimer = {
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** 续读状态机创建入参。 */
export interface ScrollRestoreControllerOptions {
  /** 首帧续读目标偏移（像素）。 */
  readonly target: number;
  readonly initialContentHeight?: number;
  readonly initialListHeight?: number;
  /** 执行真实列表滚动（`animated: false`）。 */
  readonly scrollToOffset: (offset: number) => void;
  /**
   * 标记续读完成：
   * - `offset` 为数字：本次恢复已滚到该偏移；
   * - `offset` 为 null：用户主动拖动 / 取消，不覆盖用户当前偏移。
   */
  readonly markRestored: (offset: number | null) => void;
  readonly settleDelayMs?: number;
  readonly timer?: ScrollRestoreTimer;
}

/** 阅读器续读防抢跑控制器。 */
export interface ScrollRestoreController {
  readonly isRestored: () => boolean;
  readonly onLayout: (listHeight: number) => void;
  readonly onContentSizeChange: (contentHeight: number) => void;
  readonly onUserDrag: () => void;
  readonly cancel: () => void;
}

/**
 * 创建续读状态机：
 * - 视口 / 内容未测量：等待；
 * - 可滚范围足够：立即精确恢复；
 * - 可滚范围暂时不足：暂不滚，每次新的内容高度重置 350ms 定时器；
 *   定时器到点说明整章确实变短，停在真实最大可滚位置并标完成，绝不死锁。
 */
export function createScrollRestoreController(
  options: ScrollRestoreControllerOptions,
): ScrollRestoreController {
  const timer = options.timer ?? DEFAULT_TIMER;
  const settleDelayMs =
    typeof options.settleDelayMs === 'number' && Number.isFinite(options.settleDelayMs) && options.settleDelayMs >= 0
      ? options.settleDelayMs
      : SCROLL_RESTORE_SETTLE_DELAY_MS;
  const target =
    typeof options.target === 'number' && Number.isFinite(options.target)
      ? Math.max(0, options.target)
      : 0;
  let contentHeight = normalizeHeight(options.initialContentHeight);
  let listHeight = normalizeHeight(options.initialListHeight);
  let restored = target <= 0;
  let timerHandle: unknown = null;
  let pendingOffset = 0;

  const clearPendingTimer = (): void => {
    if (timerHandle !== null) {
      timer.cancel(timerHandle);
      timerHandle = null;
    }
  };

  const complete = (offset: number): void => {
    clearPendingTimer();
    if (restored) {
      return;
    }
    restored = true;
    options.markRestored(offset);
  };

  const evaluate = (): void => {
    if (restored) {
      return;
    }
    const action = resolveScrollRestoreAction({ target, contentHeight, listHeight });
    if (action.kind === 'wait') {
      return;
    }
    if (action.kind === 'immediate') {
      options.scrollToOffset(action.offset);
      complete(action.offset);
      return;
    }
    // defer：内容高度暂时不足以滚到目标，先不滚；每次新高度重置兜底定时器。
    pendingOffset = action.offset;
    clearPendingTimer();
    timerHandle = timer.schedule(() => {
      timerHandle = null;
      if (restored) {
        return;
      }
      options.scrollToOffset(pendingOffset);
      complete(pendingOffset);
    }, settleDelayMs);
  };

  evaluate();

  return {
    isRestored: () => restored,
    onLayout: (nextListHeight) => {
      listHeight = normalizeHeight(nextListHeight);
      evaluate();
    },
    onContentSizeChange: (nextContentHeight) => {
      contentHeight = normalizeHeight(nextContentHeight);
      // 每次新的内容高度都先重置兜底定时器，等待布局补齐。
      clearPendingTimer();
      evaluate();
    },
    onUserDrag: () => {
      if (restored) {
        return;
      }
      clearPendingTimer();
      restored = true;
      options.markRestored(null);
    },
    cancel: () => {
      clearPendingTimer();
      restored = true;
    },
  };
}
