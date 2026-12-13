/**
 * 4 级物理返回键 Hook（VAN-241）。
 *
 * 决策逻辑拆在 `./back-priority-decision`（纯函数，零原生依赖，供 Vitest 直接覆盖）；
 * 本文件只负责把决策挂到 `BackHandler`，并自管「再按一次」提示时刻。
 *
 * 设计要点：
 * - 每次按返回都会重新读取最新状态（ref 同步），快速连按不会拿到旧快照；
 * - 双击窗口内重复按返回只会延长提示，绝不误退；
 * - 离开今日 Tab 或打开任意覆盖层即清空双击窗口，避免回到首页后第一次按返回被误判。
 */
import { useCallback, useEffect, useRef } from 'react';
import { BackHandler } from 'react-native';

import {
  resolveBackAction,
  type BackTabKey,
} from './back-priority-decision';

export { EXIT_CONFIRM_WINDOW_MS, resolveBackAction } from './back-priority-decision';
export type { BackAction, BackPriorityState, BackTabKey } from './back-priority-decision';

/** `useBackPriority` 的副作用注入。 */
export interface BackPriorityHandlers {
  /** 关闭当前最上层抽屉 / 面板 / 欢迎层，返回 true 表示确实关掉了东西。 */
  readonly closeOverlayOrPanel: () => boolean;
  /** 退出阅读器并保存进度（必须同步触发保存编排）。 */
  readonly exitReader: () => void;
  readonly closeBookDetail: () => void;
  readonly backToTodayTab: () => void;
  /** 弹出「再按一次返回退出书见」提示。 */
  readonly promptExitAgain: () => void;
  /** 真正退出 App（内部调用 `BackHandler.exitApp()`）。 */
  readonly exitApp: () => void;
}

/** `useBackPriority` 的状态入参（`nowMs` / 提示时刻由 Hook 自管）。 */
export interface BackPrioritySnapshot {
  readonly createSheetOpen: boolean;
  readonly readerPanelOpen: boolean;
  readonly readerOpen: boolean;
  readonly bookDetailOpen: boolean;
  readonly activeTab: BackTabKey;
  readonly clubWelcomeOpen: boolean;
  /** 关闭阅读器内部面板（目录 / 外观）的专用回调；缺省退回到 `closeOverlayOrPanel`。 */
  readonly closeReaderPanel?: () => boolean;
}

/**
 * 挂载系统返回键监听。
 *
 * 所有动作都消费掉返回事件（返回 true），因此不会触发系统默认的 Activity 回退。
 */
export function useBackPriority(
  state: BackPrioritySnapshot,
  handlers: BackPriorityHandlers,
): void {
  const stateRef = useRef(state);
  const handlersRef = useRef(handlers);
  const lastPromptAtRef = useRef<number | null>(null);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  const handleBack = useCallback((): boolean => {
    const current = stateRef.current;
    const h = handlersRef.current;
    const action = resolveBackAction({
      ...current,
      lastExitPromptAtMs: lastPromptAtRef.current,
      nowMs: Date.now(),
    });
    switch (action.kind) {
      case 'close_overlay_or_panel': {
        // 严格按层级关闭：新建抽屉 → 阅读器内部面板 → 书院欢迎层。
        if (current.createSheetOpen) {
          h.closeOverlayOrPanel();
          return true;
        }
        const closedByReader =
          current.readerPanelOpen && current.closeReaderPanel !== undefined
            ? current.closeReaderPanel()
            : false;
        if (!closedByReader) {
          h.closeOverlayOrPanel();
        }
        return true;
      }
      case 'exit_reader':
        h.exitReader();
        return true;
      case 'close_book_detail':
        h.closeBookDetail();
        return true;
      case 'back_to_today_tab':
        h.backToTodayTab();
        return true;
      case 'prompt_exit_again':
        lastPromptAtRef.current = action.nextPromptAtMs;
        h.promptExitAgain();
        return true;
      case 'exit_app':
        lastPromptAtRef.current = null;
        h.exitApp();
        return true;
      default:
        return false;
    }
  }, []);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', handleBack);
    return () => {
      subscription.remove();
    };
  }, [handleBack]);

  /** 离开首页或打开覆盖层时清空双击窗口。 */
  useEffect(() => {
    if (
      state.activeTab !== 'today' ||
      state.readerOpen ||
      state.bookDetailOpen ||
      state.createSheetOpen ||
      state.clubWelcomeOpen ||
      state.readerPanelOpen
    ) {
      lastPromptAtRef.current = null;
    }
  }, [
    state.activeTab,
    state.bookDetailOpen,
    state.clubWelcomeOpen,
    state.createSheetOpen,
    state.readerOpen,
    state.readerPanelOpen,
  ]);
}
