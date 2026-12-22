/**
 * 4 级物理返回键优先级决策（VAN-241，纯函数，零 React / 零原生依赖）。
 *
 * 层级（从上到下，命中即返回）：
 * 1. 关闭顶层覆盖层 / 抽屉 / 弹层：设置页、收藏金句本、新建抽屉、阅读器内部面板
 *    （目录 / 外观）、书院欢迎层；
 * 2. 退出全屏阅读器（保存进度 + 刷写前台秒数）；
 * 3. 关闭单书详情；否则若不在「今日」Tab 则回到「今日」；
 * 4. 「今日」Tab 双击退出：2 秒内二次按退出 App，否则弹「再按一次返回退出书见」。
 *
 * 设置页与收藏金句本层级高于阅读器 / 单书详情：二者是用户主动进入的全屏阅读上下文，
 * 物理返回应先退出该上下文，再处理下层阅读器 / 详情状态。
 * 新建抽屉视觉上挂载在最上层，但语义是草稿容器，关闭动作与覆盖层共用同一动作。
 *
 * 拆成独立模块的原因：真机 Hook 需要 `BackHandler`（React Native），
 * 而决策本身必须能在 Node 测试环境 100% 确定性覆盖，所以这里保持零依赖。
 */

/** 双击退出 App 的时间窗口（毫秒）。 */
export const EXIT_CONFIRM_WINDOW_MS = 2000;

/**
 * 弹出「再按一次」后允许真正退出的最小间隔（毫秒）。
 *
 * 连按 3 次返回（尤其是刚关掉金句本 / 面板之后）时，按键间隔通常远小于该值：
 * 落在最小间隔内的重复返回只续一次提示，绝不直接退出 App。
 */
export const EXIT_CONFIRM_MIN_GAP_MS = 700;

/** 可停留页签。 */
export type BackTabKey = 'today' | 'library' | 'practice' | 'club';

/** 返回键决策输入快照。 */
export interface BackPriorityState {
  /** 设置页全屏覆盖层是否打开。 */
  readonly settingsOpen: boolean;
  /** 收藏金句本覆盖层是否打开。 */
  readonly favoritesOpen: boolean;
  /** `+` 新建抽屉是否展开。 */
  readonly createSheetOpen: boolean;
  /** 阅读器内部面板（目录 / 外观设置）是否展开。 */
  readonly readerPanelOpen: boolean;
  /** 书院欢迎全屏层是否展开。 */
  readonly clubWelcomeOpen: boolean;
  /** 书院管理页（设置页内的子页面）是否展开。 */
  readonly clubAdminOpen?: boolean;
  /** 设置页内「退出书院」确认框是否展开（返回键先关确认框，再关设置页）。 */
  readonly settingsLogoutConfirmOpen?: boolean;
  /** 周末限时冲榜赛全屏答题层是否展开（最高优先收起）。 */
  readonly sprintQuizOpen?: boolean;
  /** 今日页打卡表单是否展开（返回键先收起表单，再走双击退出）。 */
  readonly todayCheckinOpen?: boolean;
  /** 全屏阅读器是否打开。 */
  readonly readerOpen: boolean;
  /** 单书详情覆盖层是否打开。 */
  readonly bookDetailOpen: boolean;
  /** 当前停留的可停留页签。 */
  readonly activeTab: BackTabKey;
  /** 上一次「再按一次」提示的时刻；null 表示尚未提示过。 */
  readonly lastExitPromptAtMs: number | null;
  /** 本次按下返回键的时刻。 */
  readonly nowMs: number;
}

/** 返回键动作。 */
export type BackAction =
  | { readonly kind: 'close_overlay_or_panel' }
  | { readonly kind: 'exit_reader' }
  | { readonly kind: 'close_book_detail' }
  | { readonly kind: 'back_to_today_tab' }
  | { readonly kind: 'prompt_exit_again'; readonly nextPromptAtMs: number }
  | { readonly kind: 'exit_app' };

/**
 * 纯决策：返回键该做什么。
 *
 * 顺序即优先级；第 1 级内部不再细分各覆盖层与抽屉，调用方按自己最小开销的关闭路径执行，
 * 因此这一级只给出统一动作 `close_overlay_or_panel`。
 */
export function resolveBackAction(state: BackPriorityState): BackAction {
  if (
    state.settingsOpen ||
    state.favoritesOpen ||
    state.createSheetOpen ||
    state.readerPanelOpen ||
    state.clubWelcomeOpen ||
    state.clubAdminOpen === true ||
    state.settingsLogoutConfirmOpen === true ||
    state.sprintQuizOpen === true ||
    state.todayCheckinOpen === true
  ) {
    return { kind: 'close_overlay_or_panel' };
  }
  if (state.readerOpen) {
    return { kind: 'exit_reader' };
  }
  if (state.bookDetailOpen) {
    return { kind: 'close_book_detail' };
  }
  if (state.activeTab !== 'today') {
    return { kind: 'back_to_today_tab' };
  }
  if (
    state.lastExitPromptAtMs !== null &&
    state.nowMs - state.lastExitPromptAtMs >= EXIT_CONFIRM_MIN_GAP_MS &&
    state.nowMs - state.lastExitPromptAtMs < EXIT_CONFIRM_WINDOW_MS
  ) {
    return { kind: 'exit_app' };
  }
  return { kind: 'prompt_exit_again', nextPromptAtMs: state.nowMs };
}
