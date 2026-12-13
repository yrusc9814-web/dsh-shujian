/**
 * 阅读器面板尺寸口径（VAN-242，纯函数、零原生依赖）。
 *
 * 独立成文件的原因：`reader-panels.tsx` 会 import `react-native`，
 * Node 单测环境无法解析；这里只保留可确定断言的数值公式，
 * UI 与测试共用同一份真源，避免「文档写一套、代码写一套」。
 */

/** 面板最小触控热区（dp）。 */
export const READER_PANEL_MIN_TOUCH = 48;

/** 输入框默认高度（dp）：约四行正文。 */
export const READER_INPUT_MIN_HEIGHT = 96;

/** 键盘弹起时的输入框高度（dp）：压到两行，给「保存想法」让位。 */
export const READER_INPUT_COMPACT_HEIGHT = 72;

/**
 * 面板底部内边距：`max(16, safeAreaBottom) + keyboardHeight`。
 *
 * Android 15 edge-to-edge + adjustPan 下软键盘不会自动缩根视图，
 * 必须由面板自己把这个高度垫出来，输入框与主按钮才不会被输入法盖住。
 */
export function resolvePanelBottomPadding(insetsBottom: number, keyboardHeight: number): number {
  const safe = Number.isFinite(insetsBottom) ? insetsBottom : 0;
  const keyboard = Number.isFinite(keyboardHeight) ? keyboardHeight : 0;
  return Math.max(16, safe) + Math.max(0, keyboard);
}

/** 键盘弹起时收紧输入框高度，保证小屏也能同时看到输入框与保存按钮。 */
export function resolveInputHeight(keyboardHeight: number): number {
  const keyboard = Number.isFinite(keyboardHeight) ? keyboardHeight : 0;
  return keyboard > 0 ? READER_INPUT_COMPACT_HEIGHT : READER_INPUT_MIN_HEIGHT;
}
