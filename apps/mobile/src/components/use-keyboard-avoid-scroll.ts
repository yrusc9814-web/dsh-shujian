/**
 * 键盘弹起时把 ScrollView 滚动到底部（TodayTab 打卡表单 / Settings 加入书院表单共用）。
 *
 * 正确顺序：
 * 1. `keyboardDidShow` / 输入框聚焦：只登记 `pendingScroll` 并更新键盘高度；
 * 2. 等 `paddingBottom` 随状态提交、原生内容尺寸变化后，在 `onContentSizeChange`
 *    里再 `scrollToEnd({ animated: false })` —— 此时滚到的是包含键盘留白的新底部；
 * 3. 50ms 定时器兜底（个别机型内容尺寸未变化时也补一次）；
 * 4. 键盘已弹起期间内容尺寸继续变化（多行输入长高、校验红字出现）仍贴底，
 *    输入框与提交按钮不会再次被顶到键盘下面。
 *
 * 旧实现是在 `keyboardDidShow` 回调里 `setKeyboardHeight()` 后立刻 `scrollToEnd()`，
 * 早于 padding 生效，所以真机上按钮仍被键盘挡住。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Keyboard } from 'react-native';
import type { ScrollView } from 'react-native';

import {
  normalizeKeyboardHeight,
  shouldScrollToEndOnContentSizeChange,
} from './keyboard-avoid-logic';

/** 键盘避让滚动控制器。 */
export interface KeyboardAvoidScrollController {
  /** 当前软键盘高度（dp），未弹起时为 0。 */
  readonly keyboardHeight: number;
  /** 挂到 ScrollView 的 ref。 */
  readonly scrollRef: RefObject<ScrollView | null>;
  /** 挂到输入框 `onFocus`：键盘弹起前先登记一次布局完成后的贴底滚动。 */
  readonly onInputFocus: () => void;
  /** 挂到 ScrollView `onContentSizeChange`：在内容布局更新后贴底。 */
  readonly onScrollContentSizeChange: () => void;
}

/** 兜底滚动延迟（ms）：等 React 提交 + 安卓一帧原生布局。 */
const FALLBACK_SCROLL_DELAY_MS = 50;

export function useKeyboardAvoidScroll(): KeyboardAvoidScrollController {
  const scrollRef = useRef<ScrollView | null>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const pendingRef = useRef(false);
  /** 镜像键盘高度：事件回调里读最新值，不依赖可能陈旧的 state 闭包。 */
  const keyboardHeightRef = useRef(0);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearFallback = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const scrollToEndNow = useCallback(() => {
    pendingRef.current = false;
    clearFallback();
    scrollRef.current?.scrollToEnd({ animated: false });
  }, [clearFallback]);

  const requestScrollAfterLayout = useCallback(() => {
    pendingRef.current = true;
    clearFallback();
    fallbackTimerRef.current = setTimeout(() => {
      fallbackTimerRef.current = null;
      if (pendingRef.current) {
        scrollToEndNow();
      }
    }, FALLBACK_SCROLL_DELAY_MS);
  }, [clearFallback, scrollToEndNow]);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      const nextHeight = normalizeKeyboardHeight(event.endCoordinates?.height);
      keyboardHeightRef.current = nextHeight;
      // 先登记贴底，等 setKeyboardHeight 让 paddingBottom 生效、原生内容尺寸
      // 更新后由 onScrollContentSizeChange 执行；兜底定时器保证一定滚到。
      requestScrollAfterLayout();
      setKeyboardHeight(nextHeight);
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      keyboardHeightRef.current = 0;
      pendingRef.current = false;
      clearFallback();
      setKeyboardHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
      pendingRef.current = false;
      clearFallback();
    };
  }, [clearFallback, requestScrollAfterLayout]);

  const onInputFocus = useCallback(() => {
    requestScrollAfterLayout();
  }, [requestScrollAfterLayout]);

  const onScrollContentSizeChange = useCallback(() => {
    if (
      shouldScrollToEndOnContentSizeChange({
        keyboardHeight: keyboardHeightRef.current,
        pendingScroll: pendingRef.current,
      })
    ) {
      scrollToEndNow();
    }
  }, [scrollToEndNow]);

  return { keyboardHeight, scrollRef, onInputFocus, onScrollContentSizeChange };
}
