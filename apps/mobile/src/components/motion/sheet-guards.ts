/**
 * 新建抽屉 / 表单的纯决策函数（无 React、无原生依赖，可被单测直接执行）。
 *
 * 这些规则原先散在组件闭包里，连点、键盘、关闭时机等问题难以用测试钉住；
 * 抽成纯函数后由 `sheet-guards.test.ts` 覆盖。
 */

/** 「收入书房」的提交结果。 */
export type PasteSubmitOutcome = 'success' | 'rejected' | 'error';

/** 粘贴长文提交失败时按钮下方的内联错误（按结果区分文案）。 */
export const PASTE_ERROR_COPY: Readonly<Record<Exclude<PasteSubmitOutcome, 'success'>, string>> = {
  rejected: '这次没有存进去，请再试一次',
  error: '保存没有成功，请稍后再试',
} as const;

/** 抽屉关闭后，这段时间内忽略底栏「+」的点击（防止关闭动画期间的触摸穿透）。 */
export const CREATE_PRESS_GUARD_MS = 500;

/** 「+」点击是否应被忽略。 */
export function shouldIgnoreCreatePress(input: {
  readonly nowMs: number;
  readonly lastSheetClosedAtMs: number | null;
}): boolean {
  const { nowMs, lastSheetClosedAtMs } = input;
  if (lastSheetClosedAtMs === null) {
    return false;
  }
  const delta = nowMs - lastSheetClosedAtMs;
  return delta >= 0 && delta < CREATE_PRESS_GUARD_MS;
}

/**
 * 多行输入框自动长高：在 `min` 与 `max` 之间跟随内容高度，超过上限后交给内部滚动。
 * 高度非有限值时回落到 `min`。
 */
export function resolveAutoGrowHeight(
  contentHeight: number,
  limits: { readonly min: number; readonly max: number },
): number {
  const upper = Math.max(limits.min, limits.max);
  const lower = Math.min(limits.min, limits.max);
  if (!Number.isFinite(contentHeight)) {
    return lower;
  }
  return Math.min(upper, Math.max(lower, contentHeight));
}

/**
 * 滚动内容底部内边距：键盘弹起时至少给到键盘高度，保证最底下的按钮能滚到键盘上方。
 * 额外的 `extra` 只在键盘弹起时叠加，避免无键盘时白白拉长列表。
 */
export function resolveKeyboardBottomPadding(input: {
  readonly keyboardHeight: number;
  readonly bottomInset: number;
  readonly base: number;
  readonly extra?: number;
}): number {
  const keyboard = Number.isFinite(input.keyboardHeight) ? Math.max(0, input.keyboardHeight) : 0;
  const inset = Number.isFinite(input.bottomInset) ? Math.max(0, input.bottomInset) : 0;
  const base = Number.isFinite(input.base) ? Math.max(0, input.base) : 0;
  return inset + base + (keyboard > 0 ? keyboard + (input.extra ?? 0) : 0);
}
