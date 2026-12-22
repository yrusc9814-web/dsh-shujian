/**
 * VAN-241：4 级物理返回键优先级状态机单测。
 *
 * `resolveBackAction` 是纯函数，这里逐级覆盖全部优先级与 2 秒双击窗口边界。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  EXIT_CONFIRM_MIN_GAP_MS,
  EXIT_CONFIRM_WINDOW_MS,
  resolveBackAction,
  type BackPriorityState,
} from '../back-priority-decision';

/** 首页、无任何覆盖层、未提示过的基线快照。 */
function baseState(patch: Partial<BackPriorityState> = {}): BackPriorityState {
  return {
    settingsOpen: false,
    favoritesOpen: false,
    createSheetOpen: false,
    readerPanelOpen: false,
    clubWelcomeOpen: false,
    readerOpen: false,
    bookDetailOpen: false,
    activeTab: 'today',
    lastExitPromptAtMs: null,
    nowMs: 10_000,
    ...patch,
  };
}

describe('第 1 级：关闭顶层抽屉 / 面板 / 欢迎层', () => {
  it('新建抽屉打开时优先关抽屉（即使阅读器 / 详情也开着）', () => {
    expect(
      resolveBackAction(
        baseState({
          createSheetOpen: true,
          readerOpen: true,
          readerPanelOpen: true,
          bookDetailOpen: true,
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('阅读器目录 / 外观面板打开时优先关面板', () => {
    expect(resolveBackAction(baseState({ readerOpen: true, readerPanelOpen: true }))).toEqual({
      kind: 'close_overlay_or_panel',
    });
  });

  it('书院欢迎层打开时优先关欢迎层', () => {
    expect(
      resolveBackAction(baseState({ activeTab: 'club', clubWelcomeOpen: true })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });
});

describe('第 2 级：退出阅读器', () => {
  it('阅读器打开（无面板）→ exit_reader，优先于单书详情', () => {
    expect(
      resolveBackAction(baseState({ readerOpen: true, bookDetailOpen: true })),
    ).toEqual({ kind: 'exit_reader' });
  });
});

describe('第 3 级：关单书详情 / 回今日 Tab', () => {
  it('单书详情打开 → close_book_detail', () => {
    expect(resolveBackAction(baseState({ bookDetailOpen: true }))).toEqual({
      kind: 'close_book_detail',
    });
  });

  it('书房 / 训练 / 书院 Tab → back_to_today_tab', () => {
    expect(resolveBackAction(baseState({ activeTab: 'library' }))).toEqual({
      kind: 'back_to_today_tab',
    });
    expect(resolveBackAction(baseState({ activeTab: 'practice' }))).toEqual({
      kind: 'back_to_today_tab',
    });
    expect(resolveBackAction(baseState({ activeTab: 'club' }))).toEqual({
      kind: 'back_to_today_tab',
    });
  });
});

describe('第 4 级：今日 Tab 双击退出', () => {
  it('首次按 → prompt_exit_again，并记录提示时刻', () => {
    expect(resolveBackAction(baseState({ nowMs: 5_000 }))).toEqual({
      kind: 'prompt_exit_again',
      nextPromptAtMs: 5_000,
    });
  });

  it('2 秒内二次按 → exit_app', () => {
    expect(
      resolveBackAction(
        baseState({ lastExitPromptAtMs: 5_000, nowMs: 5_000 + EXIT_CONFIRM_WINDOW_MS - 1 }),
      ),
    ).toEqual({ kind: 'exit_app' });
  });

  it('正好 2 秒整 → 重新计时弹提示（窗口是左闭右开）', () => {
    expect(
      resolveBackAction(
        baseState({ lastExitPromptAtMs: 5_000, nowMs: 5_000 + EXIT_CONFIRM_WINDOW_MS }),
      ),
    ).toEqual({ kind: 'prompt_exit_again', nextPromptAtMs: 5_000 + EXIT_CONFIRM_WINDOW_MS });
  });

  it('超过 2 秒后再按 → 重新计时弹提示', () => {
    expect(
      resolveBackAction(baseState({ lastExitPromptAtMs: 5_000, nowMs: 5_000 + 2_500 })),
    ).toEqual({ kind: 'prompt_exit_again', nextPromptAtMs: 7_500 });
  });

  it('任何覆盖层 / 非首页态都会压过双击窗口', () => {
    expect(
      resolveBackAction(
        baseState({
          lastExitPromptAtMs: 5_000,
          nowMs: 5_400,
          createSheetOpen: true,
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
    expect(
      resolveBackAction(
        baseState({
          lastExitPromptAtMs: 5_000,
          nowMs: 5_400,
          bookDetailOpen: true,
        }),
      ),
    ).toEqual({ kind: 'close_book_detail' });
    expect(
      resolveBackAction(
        baseState({
          lastExitPromptAtMs: 5_000,
          nowMs: 5_400,
          activeTab: 'practice',
        }),
      ),
    ).toEqual({ kind: 'back_to_today_tab' });
  });
});

describe('完整逐级回归：一次连续按返回的过程', () => {
  it('面板 → 阅读器 → 详情 → 回今日 → 提示 → 退出', () => {
    const steps: BackPriorityState[] = [
      baseState({ readerOpen: true, readerPanelOpen: true, nowMs: 1_000 }),
      baseState({ readerOpen: true, nowMs: 2_000 }),
      baseState({ bookDetailOpen: true, activeTab: 'library', nowMs: 3_000 }),
      baseState({ activeTab: 'library', nowMs: 4_000 }),
      baseState({ nowMs: 5_000 }),
      baseState({ lastExitPromptAtMs: 5_000, nowMs: 5_800 }),
    ];
    expect(steps.map((step) => resolveBackAction(step).kind)).toEqual([
      'close_overlay_or_panel',
      'exit_reader',
      'close_book_detail',
      'back_to_today_tab',
      'prompt_exit_again',
      'exit_app',
    ]);
  });
});

describe('新增顶层覆盖层：设置页 / 收藏金句本（VAN-241 追加）', () => {
  it('阅读器开着时先关设置页，关掉后下一次返回才退出阅读器', () => {
    expect(
      resolveBackAction(baseState({ readerOpen: true, settingsOpen: true })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
    // 关掉设置页后的同一状态（settingsOpen 归零）→ 纯函数证据：
    // 第一次返回只关设置，第二次才退阅读器。
    expect(resolveBackAction(baseState({ readerOpen: true }))).toEqual({
      kind: 'exit_reader',
    });
  });

  it('阅读器 + 阅读器面板 + 设置页同时开 → 只关最上层（设置页）', () => {
    // 纯函数只返回统一动作；Hook 的关闭分支按「设置 > 金句本 > 新建抽屉 >
    // 阅读器面板 > 书院欢迎」先关设置页，面板留到后续返回。
    expect(
      resolveBackAction(
        baseState({ readerOpen: true, readerPanelOpen: true, settingsOpen: true }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('金句本打开 → close_overlay_or_panel；金句本 + 阅读器 + 单书详情同开亦然', () => {
    expect(resolveBackAction(baseState({ favoritesOpen: true }))).toEqual({
      kind: 'close_overlay_or_panel',
    });
    expect(
      resolveBackAction(
        baseState({ favoritesOpen: true, readerOpen: true, bookDetailOpen: true }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('设置页 / 金句本开着时即使处于双击窗口内也绝不 exit_app', () => {
    expect(
      resolveBackAction(
        baseState({ settingsOpen: true, lastExitPromptAtMs: 5_000, nowMs: 5_400 }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
    expect(
      resolveBackAction(
        baseState({ favoritesOpen: true, lastExitPromptAtMs: 5_000, nowMs: 5_400 }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('两个覆盖层都关、回到今日 Tab 双击窗口内 → exit_app 保持不变', () => {
    expect(
      resolveBackAction(
        baseState({ lastExitPromptAtMs: 5_000, nowMs: 5_000 + EXIT_CONFIRM_MIN_GAP_MS + 100 }),
      ),
    ).toEqual({ kind: 'exit_app' });
  });

  it('金句本连按 3 次返回：关金句本 → 提示 → 连按只续提示，不直接退到桌面', () => {
    // 第 1 次：关闭金句本（回到来源页）。
    expect(resolveBackAction(baseState({ favoritesOpen: true, nowMs: 1_000 }))).toEqual({
      kind: 'close_overlay_or_panel',
    });
    // 第 2 次：第一次按在今日页 → 弹出「再按一次」。
    const second = resolveBackAction(baseState({ nowMs: 1_200 }));
    expect(second).toEqual({ kind: 'prompt_exit_again', nextPromptAtMs: 1_200 });
    // 第 3 次：紧接着连按（< 最小间隔）→ 仍只提示，绝不 exit_app。
    expect(
      resolveBackAction(
        baseState({ lastExitPromptAtMs: 1_200, nowMs: 1_200 + EXIT_CONFIRM_MIN_GAP_MS - 50 }),
      ),
    ).toEqual({
      kind: 'prompt_exit_again',
      nextPromptAtMs: 1_200 + EXIT_CONFIRM_MIN_GAP_MS - 50,
    });
    // 停下来再按（落在 2 秒窗口内、且超过最小间隔）才退出。
    expect(
      resolveBackAction(
        baseState({ lastExitPromptAtMs: 1_200, nowMs: 1_200 + EXIT_CONFIRM_MIN_GAP_MS }),
      ),
    ).toEqual({ kind: 'exit_app' });
  });

  it('金句本来源是书院：关金句本 → 回书院 → 回今日 → 提示 → 连按不退出', () => {
    // 第 1 次：关闭金句本（回到来源页书院）。
    expect(
      resolveBackAction(baseState({ favoritesOpen: true, activeTab: 'club', nowMs: 1_000 })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
    // 第 2 次：在书院 Tab → 回今日 Tab（正常层级，不弹退出提示）。
    expect(resolveBackAction(baseState({ activeTab: 'club', nowMs: 1_100 }))).toEqual({
      kind: 'back_to_today_tab',
    });
    // 第 3 次：今日页首次 → 弹「再按一次」，绝不直接退出。
    expect(resolveBackAction(baseState({ nowMs: 1_200 }))).toEqual({
      kind: 'prompt_exit_again',
      nextPromptAtMs: 1_200,
    });
    // 第 4 次：连按（< 最小间隔）→ 只续提示，不退到桌面。
    expect(
      resolveBackAction(baseState({ lastExitPromptAtMs: 1_200, nowMs: 1_500 })),
    ).toEqual({ kind: 'prompt_exit_again', nextPromptAtMs: 1_500 });
    // 停顿后（>= 最小间隔且 < 2 秒窗口）才真正退出。
    expect(
      resolveBackAction(baseState({ lastExitPromptAtMs: 1_200, nowMs: 1_950 })),
    ).toEqual({ kind: 'exit_app' });
  });
});

describe('今日页打卡表单返回优先级（T-M5-UX1-FIX-A / 问题 9）', () => {
  it('今日页打卡表单展开 → close_overlay_or_panel（不是 prompt_exit_again / exit_app）', () => {
    expect(
      resolveBackAction(baseState({ todayCheckinOpen: true })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('打卡表单展开且在双击退出窗口内 → 仍先收表单，绝不 exit_app', () => {
    expect(
      resolveBackAction(
        baseState({ todayCheckinOpen: true, lastExitPromptAtMs: 5_000, nowMs: 5_800 }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('打卡表单展开时仍让位给更高层覆盖层（设置 / 金句本 / 冲榜）', () => {
    expect(
      resolveBackAction(baseState({ todayCheckinOpen: true, settingsOpen: true })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('表单收起后回归今日页双击退出逻辑', () => {
    expect(resolveBackAction(baseState({ todayCheckinOpen: false }))).toEqual({
      kind: 'prompt_exit_again',
      nextPromptAtMs: 10_000,
    });
  });
});

describe('书院管理页优先级（T-M4-B4 追加）', () => {
  it('clubAdminOpen: true（settingsOpen false）→ close_overlay_or_panel', () => {
    expect(resolveBackAction(baseState({ clubAdminOpen: true }))).toEqual({
      kind: 'close_overlay_or_panel',
    });
  });

  it('clubAdminOpen: true 且 settingsOpen: true → 仍只关最上层（管理页）', () => {
    // 管理页是设置页内的子页面，必须先关管理页回到设置页；
    // 关闭顺序由 Hook 保证，纯决策只统一返回 close_overlay_or_panel。
    expect(
      resolveBackAction(baseState({ clubAdminOpen: true, settingsOpen: true })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('clubAdminOpen: true 且阅读器 / 面板 / 详情同开 → 压过全部下层', () => {
    expect(
      resolveBackAction(
        baseState({
          clubAdminOpen: true,
          readerOpen: true,
          readerPanelOpen: true,
          bookDetailOpen: true,
          activeTab: 'library',
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('clubAdminOpen: true 且处于双击窗口内 → 绝不 exit_app', () => {
    expect(
      resolveBackAction(
        baseState({ clubAdminOpen: true, lastExitPromptAtMs: 5_000, nowMs: 5_400 }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('clubAdminOpen: false / undefined → 回归既有行为', () => {
    expect(resolveBackAction(baseState({ clubAdminOpen: false }))).toEqual({
      kind: 'prompt_exit_again',
      nextPromptAtMs: 10_000,
    });
    expect(resolveBackAction(baseState({}))).toEqual({
      kind: 'prompt_exit_again',
      nextPromptAtMs: 10_000,
    });
    expect(resolveBackAction(baseState({ clubAdminOpen: false, readerOpen: true }))).toEqual({
      kind: 'exit_reader',
    });
    expect(resolveBackAction(baseState({ clubAdminOpen: undefined, settingsOpen: true }))).toEqual({
      kind: 'close_overlay_or_panel',
    });
  });

  it('管理页关闭后同一状态（归零）→ 下一次返回按既有层级走', () => {
    expect(resolveBackAction(baseState({ settingsOpen: true }))).toEqual({
      kind: 'close_overlay_or_panel',
    });
    expect(resolveBackAction(baseState({}))).toEqual({
      kind: 'prompt_exit_again',
      nextPromptAtMs: 10_000,
    });
  });
});

describe('设置页「退出书院」确认框优先级（T-M5-UX2 追加）', () => {
  it('settingsLogoutConfirmOpen: true → close_overlay_or_panel，而不是直接关设置页或退出 App', () => {
    expect(
      resolveBackAction(baseState({ settingsOpen: true, settingsLogoutConfirmOpen: true })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
    expect(
      resolveBackAction(
        baseState({
          settingsLogoutConfirmOpen: true,
          lastExitPromptAtMs: 5_000,
          nowMs: 5_400,
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('确认框展开时仍让位给更高层的冲榜赛 / 书院管理页', () => {
    expect(
      resolveBackAction(
        baseState({
          settingsOpen: true,
          settingsLogoutConfirmOpen: true,
          sprintQuizOpen: true,
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
    expect(
      resolveBackAction(
        baseState({
          settingsOpen: true,
          settingsLogoutConfirmOpen: true,
          clubAdminOpen: true,
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('Hook 分发：确认框分支位于设置页之前；并支持设置页内注册的拦截器', () => {
    const hookUrl = new URL('../back-priority.ts', import.meta.url);
    const hookPath = decodeURIComponent(hookUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    const hookSource = readFileSync(hookPath, 'utf8');
    const confirmIndex = hookSource.indexOf('if (current.settingsLogoutConfirmOpen === true)');
    const interceptIndex = hookSource.indexOf('if (current.settingsOpen && settingsDialogIntercept !== null)');
    const settingsIndex = hookSource.indexOf('if (current.settingsOpen) {');
    expect(confirmIndex).toBeGreaterThan(0);
    expect(interceptIndex).toBeGreaterThan(confirmIndex);
    expect(settingsIndex).toBeGreaterThan(interceptIndex);
    expect(hookSource).toContain('h.closeSettingsLogoutConfirm()');
    // 设置页注册 / 注销自己的确认框拦截。
    const settingsUrl = new URL('../../settings/SettingsOverlay.tsx', import.meta.url);
    const settingsPath = decodeURIComponent(settingsUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    const settingsSource = readFileSync(settingsPath, 'utf8');
    expect(settingsSource).toContain('registerSettingsDialogBackIntercept({ close: closeLogoutConfirm })');
    expect(settingsSource).toContain('closeLogoutConfirm');
  });
});

describe('冲榜赛答题层优先级（T-M4-B5a-round2 追加）', () => {
  it('activeTab: club + sprintQuizOpen: true → close_overlay_or_panel，而不是切回今日 Tab', () => {
    expect(
      resolveBackAction(baseState({ activeTab: 'club', sprintQuizOpen: true })),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('sprintQuizOpen 高于 clubAdminOpen / settingsOpen / 阅读器 / 单书详情与 back_to_today_tab', () => {
    expect(
      resolveBackAction(
        baseState({
          activeTab: 'club',
          sprintQuizOpen: true,
          clubAdminOpen: true,
          settingsOpen: true,
          readerOpen: true,
          readerPanelOpen: true,
          favoritesOpen: true,
          createSheetOpen: true,
          clubWelcomeOpen: true,
          bookDetailOpen: true,
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('sprintQuizOpen: true 且处于双击窗口内 → 绝不 exit_app', () => {
    expect(
      resolveBackAction(
        baseState({
          sprintQuizOpen: true,
          lastExitPromptAtMs: 5_000,
          nowMs: 5_400,
        }),
      ),
    ).toEqual({ kind: 'close_overlay_or_panel' });
  });

  it('sprintQuizOpen: false / undefined → 回归既有行为', () => {
    expect(
      resolveBackAction(baseState({ activeTab: 'club', sprintQuizOpen: false })),
    ).toEqual({ kind: 'back_to_today_tab' });
    expect(resolveBackAction(baseState({ activeTab: 'club' }))).toEqual({
      kind: 'back_to_today_tab',
    });
  });

  it('Hook 分发：close_overlay_or_panel 下 closeSprintQuiz 先于 closeClubAdmin / closeSettings 被触发', () => {
    const hookUrl = new URL('../back-priority.ts', import.meta.url);
    const hookPath = decodeURIComponent(hookUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    const hookSource = readFileSync(hookPath, 'utf8');
    const order = [
      hookSource.indexOf('if (current.sprintQuizOpen === true)'),
      hookSource.indexOf('if (current.clubAdminOpen === true)'),
      hookSource.indexOf('if (current.settingsOpen)'),
      hookSource.indexOf('if (current.favoritesOpen)'),
      hookSource.indexOf('if (current.createSheetOpen)'),
      hookSource.indexOf('if (current.todayCheckinOpen === true)'),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    // 分支内先调用 closeSprintQuiz，缺省时退回 closeOverlayOrPanel 并消费事件。
    const sprintBranch = hookSource.slice(order[0], order[1]);
    expect(sprintBranch).toContain('h.closeSprintQuiz()');
    expect(sprintBranch).toContain('h.closeOverlayOrPanel()');
    expect(sprintBranch).toContain('return true;');
  });

  it('Hook 分发：todayCheckinOpen 分支调用 closeTodayCheckin 并消费事件（问题 9）', () => {
    const hookUrl = new URL('../back-priority.ts', import.meta.url);
    const hookPath = decodeURIComponent(hookUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    const hookSource = readFileSync(hookPath, 'utf8');
    const checkinStart = hookSource.indexOf('if (current.todayCheckinOpen === true)');
    expect(checkinStart).toBeGreaterThan(0);
    const checkinBranch = hookSource.slice(
      checkinStart,
      // 该分支终止于「阅读器面板」兜底注释/代码，用下一个标志性片段截取。
      hookSource.indexOf('const closedByReader'),
    );
    expect(checkinBranch).toContain('h.closeTodayCheckin()');
    expect(checkinBranch).toContain('h.closeOverlayOrPanel()');
    expect(checkinBranch).toContain('return true;');
  });
});
