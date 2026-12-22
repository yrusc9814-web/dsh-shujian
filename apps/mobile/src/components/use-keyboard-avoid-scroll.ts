/**
 * 键盘弹起时按「提交按钮锚点」精确滚动 ScrollView，避免整页滚到底或表单被顶出屏幕。
 *
 * 设计前提：RN 0.86 + Android 16 edge-to-edge 下 `keyboardDidShow` 可能不触发、
 * `endCoordinates.height` 可能为 0，页面也不会随键盘 resize。因此**任何一次校正都
 * 不以键盘事件或键盘高度为前提**：
 *
 * 1. 触发时机：
 *    - 输入框 `onFocus`：登记当前聚焦输入框，无条件安排多次延迟校正
 *      （50 / 150 / 300 / 500 / 800 / 1200ms），覆盖键盘动画、系统聚焦滚动
 *      以及内容区因底部留白更新而重新布局的时间点；
 *    - `keyboardDidShow`：更新键盘高度 / 键盘顶边，并重新安排校正序列；
 *    - `onContentSizeChange` / `onLayout`：聚焦期间内容或视口变化时立即重测。
 * 2. 键盘顶边（安全线）：
 *    - 优先取 `endCoordinates.screenY` / `Keyboard.metrics()`，其次用高度按视口
 *      底边反推（`resolveKeyboardSafeTopInWindow`）；
 *    - 拿不到时回落保守安全线：`min(视口上半部, 视口底边上半部)`，把按钮滚到屏幕
 *      上半部，常见软键盘都挡不到；
 *    - 即使拿到键盘顶边，也始终与兜底安全线取更靠上者，避免陈旧 / 偏小的键盘
 *      高度把按钮留在键盘下面。
 * 3. 底部留白：聚焦期间键盘高度不可读时用「视口高度与窗口高度中较大者」的 45%
 *    兜底（`resolveEffectiveKeyboardHeight`），保证内容滚得动。
 * 4. 每次校正都重新 `measureInWindow` 测量目标、输入框、视口，并基于 `onScroll`
 *    跟踪的最新偏移计算；目标已满足时纯函数返回 null，不调用 `scrollTo`。
 *    序号只丢弃过期的异步测量结果，不会取消已排定的定时器序列。
 * 5. 聚焦期间 `onBlur` 只立即停止旧字段的校正；延迟 120ms 再清 activeInput，
 *    避免「旧输入框 blur → 新输入框 focus」的切换顺序把新焦点清掉。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Dimensions, Keyboard } from 'react-native';
import type {
  LayoutChangeEvent,
  NativeScrollEvent,
  NativeSyntheticEvent,
  ScrollView,
  TextInput,
  View,
} from 'react-native';

import {
  KEYBOARD_AVOID_MARGIN_DP,
  KEYBOARD_AVOID_TOP_MARGIN_DP,
  computeKeyboardAvoidScrollY,
  normalizeKeyboardHeight,
  resolveEffectiveKeyboardHeight,
  resolveKeyboardSafeTopInWindow,
} from './keyboard-avoid-logic';

/** 键盘避让滚动控制器。 */
export interface KeyboardAvoidScrollController {
  /**
   * 底部留白使用的有效键盘高度（dp）：
   * 聚焦期间优先真实键盘高度，读不到时用视口 / 窗口高度较大者的 45% 兜底；未聚焦时为 0。
   */
  readonly keyboardHeight: number;
  /** 挂到 ScrollView 的 ref。 */
  readonly scrollRef: RefObject<ScrollView | null>;
  /** 挂到表单最下方提交按钮外层 View（需 `collapsable={false}`）：测量按钮底边。 */
  readonly targetRef: RefObject<View | null>;
  /** 挂到已接入表单的输入框 `onFocus`，传入该输入框自己的 ref。 */
  readonly onInputFocus: (input: RefObject<TextInput | null>) => void;
  /** 挂到输入框 `onBlur`，延迟清理当前聚焦输入框（不打断切换到下一个输入框）。 */
  readonly onInputBlur: (input: RefObject<TextInput | null>) => void;
  /** 挂到 ScrollView `onScroll`：跟踪当前滚动偏移。 */
  readonly onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  /** 挂到 ScrollView `onLayout`：记录视口高度，视口变化时重测。 */
  readonly onLayout: (event: LayoutChangeEvent) => void;
  /** 挂到 ScrollView `onContentSizeChange`：更新内容高度并重测。 */
  readonly onContentSizeChange: (width: number, height: number) => void;
}

/** hook 可选项。 */
export interface KeyboardAvoidScrollOptions {
  /**
   * 系统底部安全区高度（dp）。
   * 仅在键盘事件缺少 `screenY` 时用于从视口底边反推键盘顶边（与底部 padding 口径一致）。
   */
  readonly bottomInset?: number;
}

/** 聚焦后无条件安排的多轮校正延迟（ms）：覆盖键盘动画与系统聚焦滚动落地时间。 */
const KEYBOARD_SETTLE_DELAYS_MS = [50, 150, 300, 500, 800, 1200] as const;

/** 失焦后延迟清理聚焦态的时长（ms）：覆盖旧输入框 blur → 新输入框 focus 的切换顺序。 */
const BLUR_CLEAR_DELAY_MS = 120;

interface WindowRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface Measurable {
  measureInWindow: (
    callback: (x: number, y: number, width: number, height: number) => void,
  ) => void;
}

interface KeyboardMetricsSnapshot {
  readonly screenY: number | null;
  readonly height: number | null;
}

/** 安全的 `measureInWindow` 包装：未布局完成 / 尺寸为 0 / 抛错一律返回 null。 */
function measureInWindow(view: Measurable | null): Promise<WindowRect | null> {
  return new Promise((resolve) => {
    if (view === null) {
      resolve(null);
      return;
    }
    try {
      view.measureInWindow((x, y, width, height) => {
        if (
          Number.isFinite(x) &&
          Number.isFinite(y) &&
          Number.isFinite(width) &&
          Number.isFinite(height) &&
          width > 0 &&
          height > 0
        ) {
          resolve({ x, y, width, height });
        } else {
          resolve(null);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

/** 同步读取当前窗口高度（dp）；异常时返回 0。 */
function readWindowHeight(): number {
  try {
    const height = Dimensions.get('window')?.height;
    return typeof height === 'number' && Number.isFinite(height) && height > 0
      ? height
      : 0;
  } catch {
    return 0;
  }
}

/** 同步读取 `Keyboard.metrics()`（RN 0.86 支持；旧版本 / 异常时静默返回空）。 */
function readKeyboardMetrics(): KeyboardMetricsSnapshot {
  try {
    if (typeof Keyboard.metrics !== 'function') {
      return { screenY: null, height: null };
    }
    const metrics = Keyboard.metrics();
    if (metrics === undefined || metrics === null) {
      return { screenY: null, height: null };
    }
    const screenY =
      typeof metrics.screenY === 'number' && Number.isFinite(metrics.screenY)
        ? metrics.screenY
        : null;
    const height =
      typeof metrics.height === 'number' && Number.isFinite(metrics.height)
        ? metrics.height
        : null;
    return { screenY, height };
  } catch {
    return { screenY: null, height: null };
  }
}

export function useKeyboardAvoidScroll(
  options: KeyboardAvoidScrollOptions = {},
): KeyboardAvoidScrollController {
  const scrollRef = useRef<ScrollView | null>(null);
  const targetRef = useRef<View | null>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  /** 真实键盘事件高度（dp）：仅作底部留白与键盘顶边推导的首选来源。 */
  const keyboardHeightRef = useRef(0);
  /** 键盘事件给出的键盘顶边（屏幕 dp）；缺失时用视口底边反推或兜底安全线。 */
  const keyboardScreenYRef = useRef<number | null>(null);
  /** 当前聚焦的已接入输入框；null 表示键盘不是因为本 hook 管理的表单而弹起。 */
  const activeInputRef = useRef<RefObject<TextInput | null> | null>(null);
  /** 是否处于已接入输入框的聚焦态（失焦延迟清理期间仍为 true 直到确认无新焦点）。 */
  const focusedRef = useRef(false);
  /** 当前滚动偏移：由 onScroll 与程序化 scrollTo 共同维护。 */
  const currentScrollYRef = useRef(0);
  const contentHeightRef = useRef<number | null>(null);
  const viewportHeightRef = useRef<number | null>(null);
  const bottomInsetRef = useRef(0);
  bottomInsetRef.current =
    typeof options.bottomInset === 'number' &&
    Number.isFinite(options.bottomInset) &&
    options.bottomInset > 0
      ? options.bottomInset
      : 0;
  /** 请求序号：只采纳最后一次测量的结果，避免并发回调互相覆盖。 */
  const requestSeqRef = useRef(0);
  const settleTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearSettleTimers = useCallback(() => {
    for (const timer of settleTimersRef.current) {
      clearTimeout(timer);
    }
    settleTimersRef.current = [];
  }, []);

  const clearBlurTimer = useCallback(() => {
    if (blurTimerRef.current !== null) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
  }, []);

  /** 按「是否聚焦 + 真实键盘高度（可缺省） + 视口高度」刷新底部留白用高度。 */
  const syncKeyboardHeightState = useCallback(() => {
    const next = focusedRef.current
      ? resolveEffectiveKeyboardHeight(
          keyboardHeightRef.current,
          viewportHeightRef.current,
          readWindowHeight(),
        )
      : 0;
    setKeyboardHeight((previous) => (previous === next ? previous : next));
  }, []);

  const ensureVisible = useCallback(async (): Promise<void> => {
    if (!focusedRef.current) {
      return;
    }
    const activeInput = activeInputRef.current;
    if (activeInput === null) {
      return;
    }
    const scrollView = scrollRef.current;
    const targetView = targetRef.current;
    if (scrollView === null || targetView === null) {
      return;
    }

    const nativeScroll =
      typeof scrollView.getNativeScrollRef === 'function'
        ? scrollView.getNativeScrollRef()
        : null;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    const [targetRect, inputRect, viewportRect] = await Promise.all([
      measureInWindow(targetView),
      measureInWindow(activeInput.current),
      measureInWindow(nativeScroll),
    ]);

    // 过期请求 / 已失焦 / 焦点已换：丢弃这次测量结果。
    if (seq !== requestSeqRef.current) {
      return;
    }
    if (!focusedRef.current || activeInputRef.current !== activeInput) {
      return;
    }
    if (targetRect === null) {
      return;
    }

    const viewportHeight =
      viewportRect !== null ? viewportRect.height : viewportHeightRef.current;
    if (
      viewportHeight === null ||
      !Number.isFinite(viewportHeight) ||
      viewportHeight <= 0
    ) {
      return;
    }
    const viewportTop = viewportRect !== null ? viewportRect.y : 0;

    // 键盘顶边：事件 screenY → Keyboard.metrics() → 高度反推 → 上半屏兜底安全线。
    const metrics = readKeyboardMetrics();
    const safeTop = resolveKeyboardSafeTopInWindow({
      viewportTopInWindow: viewportTop,
      viewportHeight,
      screenY: keyboardScreenYRef.current ?? metrics.screenY,
      keyboardHeight:
        keyboardHeightRef.current > 0
          ? keyboardHeightRef.current
          : metrics.height,
      bottomInset: bottomInsetRef.current,
    });
    if (safeTop === null) {
      return;
    }

    const nextY = computeKeyboardAvoidScrollY({
      targetBottomInWindow: targetRect.y + targetRect.height,
      keyboardTop: safeTop,
      currentScrollY: currentScrollYRef.current,
      margin: KEYBOARD_AVOID_MARGIN_DP,
      ...(contentHeightRef.current === null
        ? {}
        : { contentHeight: contentHeightRef.current }),
      viewportHeight,
      ...(inputRect === null ? {} : { inputTopInWindow: inputRect.y }),
      viewportTopInWindow: viewportTop,
      topMargin: KEYBOARD_AVOID_TOP_MARGIN_DP,
    });
    if (nextY === null) {
      return;
    }

    scrollView.scrollTo({ y: nextY, animated: false });
    currentScrollYRef.current = nextY;
  }, []);

  const scheduleSettleScroll = useCallback(() => {
    clearSettleTimers();
    settleTimersRef.current = KEYBOARD_SETTLE_DELAYS_MS.map((delay) =>
      setTimeout(() => {
        void ensureVisible();
      }, delay),
    );
  }, [clearSettleTimers, ensureVisible]);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      const coords = event.endCoordinates;
      const nextHeight = normalizeKeyboardHeight(coords?.height);
      keyboardHeightRef.current = nextHeight;
      const screenY = coords?.screenY;
      keyboardScreenYRef.current =
        typeof screenY === 'number' && Number.isFinite(screenY) && screenY > 0
          ? screenY
          : null;
      syncKeyboardHeightState();
      if (focusedRef.current && activeInputRef.current !== null) {
        void ensureVisible();
        scheduleSettleScroll();
      }
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardHeightRef.current = 0;
      keyboardScreenYRef.current = null;
      activeInputRef.current = null;
      focusedRef.current = false;
      requestSeqRef.current += 1;
      clearSettleTimers();
      clearBlurTimer();
      setKeyboardHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
      activeInputRef.current = null;
      focusedRef.current = false;
      requestSeqRef.current += 1;
      clearSettleTimers();
      clearBlurTimer();
    };
  }, [
    clearBlurTimer,
    clearSettleTimers,
    ensureVisible,
    scheduleSettleScroll,
    syncKeyboardHeightState,
  ]);

  const onInputFocus = useCallback(
    (input: RefObject<TextInput | null>) => {
      clearBlurTimer();
      activeInputRef.current = input;
      focusedRef.current = true;
      syncKeyboardHeightState();
      // 不依赖 keyboardDidShow / keyboardHeight：无条件多轮校正。
      void ensureVisible();
      scheduleSettleScroll();
    },
    [clearBlurTimer, ensureVisible, scheduleSettleScroll, syncKeyboardHeightState],
  );

  const onInputBlur = useCallback(
    (input: RefObject<TextInput | null>) => {
      if (activeInputRef.current !== null && activeInputRef.current !== input) {
        return;
      }
      // 立刻停掉旧字段的校正序列与在途测量；延迟清聚焦态，避免切换输入框时误清。
      clearSettleTimers();
      requestSeqRef.current += 1;
      focusedRef.current = false;
      clearBlurTimer();
      blurTimerRef.current = setTimeout(() => {
        blurTimerRef.current = null;
        if (activeInputRef.current !== input) {
          return;
        }
        activeInputRef.current = null;
        focusedRef.current = false;
        requestSeqRef.current += 1;
        clearSettleTimers();
        setKeyboardHeight(0);
      }, BLUR_CLEAR_DELAY_MS);
    },
    [clearBlurTimer, clearSettleTimers],
  );

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset?.y;
      if (typeof offset === 'number' && Number.isFinite(offset)) {
        currentScrollYRef.current = Math.max(0, offset);
      }
    },
    [],
  );

  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      if (!Number.isFinite(height) || height <= 0) {
        return;
      }
      const changed = Math.abs(height - (viewportHeightRef.current ?? 0)) >= 1;
      viewportHeightRef.current = height;
      if (changed && focusedRef.current) {
        syncKeyboardHeightState();
        if (activeInputRef.current !== null) {
          void ensureVisible();
        }
      }
    },
    [ensureVisible, syncKeyboardHeightState],
  );

  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      if (Number.isFinite(height) && height >= 0) {
        contentHeightRef.current = height;
      }
      if (focusedRef.current && activeInputRef.current !== null) {
        void ensureVisible();
      }
    },
    [ensureVisible],
  );

  return {
    keyboardHeight,
    scrollRef,
    targetRef,
    onInputFocus,
    onInputBlur,
    onScroll,
    onLayout,
    onContentSizeChange,
  };
}
