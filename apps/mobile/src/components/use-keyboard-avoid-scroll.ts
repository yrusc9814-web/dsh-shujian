/**
 * 键盘弹起时按「提交按钮锚点」精确滚动 ScrollView，避免整页滚到底或表单被顶出屏幕。
 *
 * 触发时机：
 * 1. 输入框 `onFocus`：登记当前聚焦输入框，并在键盘已弹起时立即重测；
 * 2. `keyboardDidShow`：更新键盘高度 / 键盘顶边，待布局生效后测量；
 * 3. `onContentSizeChange` / `onLayout`：键盘弹起期间内容或视口变化（多行输入变高、
 *    校验红字出现、窗口 resize）时重新测量；
 * 4. 延迟兜底（100 / 300 / 600ms）：覆盖 RN Android 在 `keyboardDidShow` 之后
 *    执行的系统级「聚焦输入框滚入视野」，避免它覆盖掉我们提前做好的滚动。
 *
 * 每次测量都基于最新布局与 `onScroll` 跟踪的当前偏移重新计算；目标已满足时
 * 纯函数返回 null，不调用 `scrollTo`，因此不会出现重复滚动或渲染循环。
 * 未布局完成（`measureInWindow` 返回 0 / NaN）时直接跳过。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Keyboard } from 'react-native';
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
} from './keyboard-avoid-logic';

/** 键盘避让滚动控制器。 */
export interface KeyboardAvoidScrollController {
  /** 当前软键盘高度（dp），未弹起时为 0。 */
  readonly keyboardHeight: number;
  /** 挂到 ScrollView 的 ref。 */
  readonly scrollRef: RefObject<ScrollView | null>;
  /** 挂到表单最下方提交按钮外层 View（需 `collapsable={false}`）：测量按钮底边。 */
  readonly targetRef: RefObject<View | null>;
  /** 挂到已接入表单的输入框 `onFocus`，传入该输入框自己的 ref。 */
  readonly onInputFocus: (input: RefObject<TextInput | null>) => void;
  /** 挂到输入框 `onBlur`，清掉当前聚焦输入框。 */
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

/** 兜底测量延迟（ms）：覆盖键盘动画与系统聚焦滚动的落地时间。 */
const KEYBOARD_SETTLE_DELAYS_MS = [100, 300, 600] as const;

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

export function useKeyboardAvoidScroll(
  options: KeyboardAvoidScrollOptions = {},
): KeyboardAvoidScrollController {
  const scrollRef = useRef<ScrollView | null>(null);
  const targetRef = useRef<View | null>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  /** 镜像键盘高度：异步回调里读最新值，不依赖可能陈旧的 state 闭包。 */
  const keyboardHeightRef = useRef(0);
  /** 键盘事件给出的键盘顶边（屏幕 dp）；缺失时用视口底边反推。 */
  const keyboardScreenYRef = useRef<number | null>(null);
  /** 当前聚焦的已接入输入框；null 表示键盘不是因为本 hook 管理的表单而弹起。 */
  const activeInputRef = useRef<RefObject<TextInput | null> | null>(null);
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

  const clearSettleTimers = useCallback(() => {
    for (const timer of settleTimersRef.current) {
      clearTimeout(timer);
    }
    settleTimersRef.current = [];
  }, []);

  const ensureVisible = useCallback(async (): Promise<void> => {
    if (keyboardHeightRef.current <= 0) {
      return;
    }
    const activeInput = activeInputRef.current;
    if (activeInput === null) {
      return;
    }
    const inputView = activeInput.current;
    if (inputView === null) {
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
      measureInWindow(inputView),
      measureInWindow(nativeScroll),
    ]);

    // 过期请求 / 键盘已收 / 焦点已换：丢弃这次测量结果。
    if (seq !== requestSeqRef.current) {
      return;
    }
    if (keyboardHeightRef.current <= 0) {
      return;
    }
    if (
      activeInputRef.current !== activeInput ||
      activeInput.current !== inputView
    ) {
      return;
    }
    if (targetRect === null) {
      return;
    }

    const keyboardHeight = keyboardHeightRef.current;
    const viewportBottom =
      viewportRect !== null
        ? viewportRect.y + viewportRect.height
        : (viewportHeightRef.current ?? 0);
    const keyboardTop =
      keyboardScreenYRef.current !== null
        ? keyboardScreenYRef.current
        : viewportBottom - keyboardHeight - bottomInsetRef.current;

    const contentHeight = contentHeightRef.current;
    const viewportHeight =
      viewportRect !== null ? viewportRect.height : viewportHeightRef.current;

    const nextY = computeKeyboardAvoidScrollY({
      targetBottomInWindow: targetRect.y + targetRect.height,
      keyboardTop,
      currentScrollY: currentScrollYRef.current,
      margin: KEYBOARD_AVOID_MARGIN_DP,
      ...(contentHeight === null ? {} : { contentHeight }),
      ...(viewportHeight === null ? {} : { viewportHeight }),
      ...(inputRect === null ? {} : { inputTopInWindow: inputRect.y }),
      viewportTopInWindow: viewportRect !== null ? viewportRect.y : 0,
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
      setKeyboardHeight(nextHeight);
      if (nextHeight > 0 && activeInputRef.current !== null) {
        void ensureVisible();
        scheduleSettleScroll();
      }
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardHeightRef.current = 0;
      keyboardScreenYRef.current = null;
      activeInputRef.current = null;
      requestSeqRef.current += 1;
      clearSettleTimers();
      setKeyboardHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
      activeInputRef.current = null;
      requestSeqRef.current += 1;
      clearSettleTimers();
    };
  }, [clearSettleTimers, ensureVisible, scheduleSettleScroll]);

  const onInputFocus = useCallback(
    (input: RefObject<TextInput | null>) => {
      activeInputRef.current = input;
      if (keyboardHeightRef.current > 0) {
        void ensureVisible();
      }
      scheduleSettleScroll();
    },
    [ensureVisible, scheduleSettleScroll],
  );

  const onInputBlur = useCallback(
    (input: RefObject<TextInput | null>) => {
      if (activeInputRef.current !== null && activeInputRef.current !== input) {
        return;
      }
      activeInputRef.current = null;
      requestSeqRef.current += 1;
      clearSettleTimers();
    },
    [clearSettleTimers],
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
      if (
        changed &&
        keyboardHeightRef.current > 0 &&
        activeInputRef.current !== null
      ) {
        void ensureVisible();
      }
    },
    [ensureVisible],
  );

  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      if (Number.isFinite(height) && height >= 0) {
        contentHeightRef.current = height;
      }
      if (keyboardHeightRef.current > 0 && activeInputRef.current !== null) {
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
