/**
 * VAN-241：4 级物理返回键优先级状态机单测。
 *
 * `resolveBackAction` 是纯函数，这里逐级覆盖全部优先级与 2 秒双击窗口边界。
 */
import { describe, expect, it } from 'vitest';

import {
  EXIT_CONFIRM_WINDOW_MS,
  resolveBackAction,
  type BackPriorityState,
} from '../back-priority-decision';

/** 首页、无任何覆盖层、未提示过的基线快照。 */
function baseState(patch: Partial<BackPriorityState> = {}): BackPriorityState {
  return {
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
