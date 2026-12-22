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

export {
  EXIT_CONFIRM_MIN_GAP_MS,
  EXIT_CONFIRM_WINDOW_MS,
  resolveBackAction,
} from './back-priority-decision';
export type { BackAction, BackPriorityState, BackTabKey } from './back-priority-decision';

/** `useBackPriority` 的副作用注入。 */
export interface BackPriorityHandlers {
  /** 关闭设置页（最顶层覆盖层）。 */
  readonly closeSettings?: () => void;
  /** 关闭收藏金句本覆盖层。 */
  readonly closeFavorites?: () => void;
  /** 关闭书院管理页（设置页内的子页面），返回 true 表示确实关掉了东西。 */
  readonly closeClubAdmin?: () => void;
  /** 关闭设置页内「退出书院」确认框（返回键先关确认框，再关设置页）。 */
  readonly closeSettingsLogoutConfirm?: () => void;
  /** 收起周末限时冲榜赛答题层。 */
  readonly closeSprintQuiz?: () => void;
  /** 收起今日页展开中的打卡表单（问题 9：第 1 次返回收键盘，第 2 次收表单）。 */
  readonly closeTodayCheckin?: () => void;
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
  /** 设置页全屏覆盖层是否打开。 */
  readonly settingsOpen: boolean;
  /** 收藏金句本覆盖层是否打开。 */
  readonly favoritesOpen: boolean;
  readonly createSheetOpen: boolean;
  readonly readerPanelOpen: boolean;
  readonly readerOpen: boolean;
  readonly bookDetailOpen: boolean;
  readonly activeTab: BackTabKey;
  readonly clubWelcomeOpen: boolean;
  /** 书院管理页（设置页内的子页面）是否展开。 */
  readonly clubAdminOpen?: boolean;
  /** 设置页内「退出书院」确认框是否展开（返回键先关确认框）。 */
  readonly settingsLogoutConfirmOpen?: boolean;
  /** 周末限时冲榜赛全屏答题层是否展开（最高优先收起）。 */
  readonly sprintQuizOpen?: boolean;
  /** 今日页打卡表单是否展开（返回键先收起表单）。 */
  readonly todayCheckinOpen?: boolean;
  /** 关闭阅读器内部面板（目录 / 外观）的专用回调；缺省退回到 `closeOverlayOrPanel`。 */
  readonly closeReaderPanel?: () => boolean;
  /** 关闭书院管理页的专用回调；缺省退回到 `closeOverlayOrPanel`。 */
  readonly closeClubAdmin?: () => void;
}

/** 设置页内确认框的返回拦截。 */
export interface BackPriorityDialogIntercept {
  /** 收起确认框（只关确认框，不关设置页）。 */
  readonly close: () => void;
}

/**
 * 当前展开的设置页内确认框拦截器。
 *
 * 宿主 `app/index.tsx` 不感知设置页内部弹窗；确认框展开时由设置页注册到这里，
 * `useBackPriority` 在关闭设置页之前先调用它，保证返回键只关确认框。
 */
let settingsDialogIntercept: BackPriorityDialogIntercept | null = null;

/** 注册 / 注销设置页内确认框的返回拦截；返回注销函数。 */
export function registerSettingsDialogBackIntercept(
  intercept: BackPriorityDialogIntercept | null,
): () => void {
  settingsDialogIntercept = intercept;
  return () => {
    if (settingsDialogIntercept === intercept) {
      settingsDialogIntercept = null;
    }
  };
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
        // 第 1 级内部的关闭顺序（先关最上层）：
        // 冲榜赛 > 书院管理页 > 设置页退出确认框 > 设置 > 金句本 > 新建抽屉 > 阅读器面板 > 书院欢迎。
        // 依据：书院管理页是设置页内的子页面，必须先于设置页关闭（先回到设置页，
        // 再下一次返回关设置页）；设置页 / 收藏金句本是用户主动进入的全屏阅读上下文，
        // 物理返回应先退出该上下文，再处理下层；新建抽屉语义只是草稿容器，
        // 而非阅读上下文，故排在设置 / 金句本之后（产品定稿顺序）。
        if (current.sprintQuizOpen === true) {
          if (h.closeSprintQuiz !== undefined) {
            h.closeSprintQuiz();
          } else {
            h.closeOverlayOrPanel();
          }
          return true;
        }
        if (current.clubAdminOpen === true) {
          if (h.closeClubAdmin !== undefined) {
            h.closeClubAdmin();
          } else {
            h.closeOverlayOrPanel();
          }
          return true;
        }
        // 设置页内的「退出书院」确认框高于设置页本身：先关确认框，再关设置页。
        if (current.settingsLogoutConfirmOpen === true) {
          if (h.closeSettingsLogoutConfirm !== undefined) {
            h.closeSettingsLogoutConfirm();
          } else {
            h.closeOverlayOrPanel();
          }
          return true;
        }
        if (current.settingsOpen && settingsDialogIntercept !== null) {
          settingsDialogIntercept.close();
          return true;
        }
        if (current.settingsOpen) {
          if (h.closeSettings !== undefined) {
            h.closeSettings();
          } else {
            h.closeOverlayOrPanel();
          }
          return true;
        }
        if (current.favoritesOpen) {
          if (h.closeFavorites !== undefined) {
            h.closeFavorites();
          } else {
            h.closeOverlayOrPanel();
          }
          return true;
        }
        if (current.createSheetOpen) {
          h.closeOverlayOrPanel();
          return true;
        }
        if (current.todayCheckinOpen === true) {
          if (h.closeTodayCheckin !== undefined) {
            h.closeTodayCheckin();
          } else {
            h.closeOverlayOrPanel();
          }
          return true;
        }
        // 其余（阅读器面板 / 书院欢迎）：面板专用回调成功则结束，否则兜底关闭。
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
      state.clubAdminOpen === true ||
      state.sprintQuizOpen === true ||
      state.settingsOpen ||
      state.favoritesOpen ||
      state.createSheetOpen ||
      state.clubWelcomeOpen ||
      state.readerPanelOpen ||
      state.todayCheckinOpen === true
    ) {
      lastPromptAtRef.current = null;
    }
  }, [
    state.activeTab,
    state.bookDetailOpen,
    state.clubAdminOpen,
    state.sprintQuizOpen,
    state.clubWelcomeOpen,
    state.createSheetOpen,
    state.favoritesOpen,
    state.readerOpen,
    state.readerPanelOpen,
    state.settingsOpen,
    state.todayCheckinOpen,
  ]);
}
