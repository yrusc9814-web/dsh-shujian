/**
 * 键盘避让滚动的纯决策函数（无 React / 无 RN 依赖，可被单测直接执行）。
 *
 * 背景：TodayTab 打卡表单与设置页加入书院表单曾在 `keyboardDidShow` 回调里
 * 「setKeyboardHeight(h) 后同步 scrollToEnd()」。此时新的 `paddingBottom`
 * 还没提交到原生布局，滚到的只是旧内容底部；键盘弹起后输入框与提交按钮
 * 仍被压在键盘下方，要手动上滑一次才看得到。
 */

/** 键盘事件高度净化：非数值 / 非有限 / 负数 → 0，其余四舍五入到整数 dp。 */
export function normalizeKeyboardHeight(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.round(raw);
}

/**
 * 内容尺寸变化时是否要把滚动区贴到底部：
 * - `pendingScroll`：刚聚焦或键盘刚弹起，等待布局完成后执行的那一次滚动；
 * - `keyboardHeight > 0`：键盘还开着时内容又长高（多行输入长高 / 校验红字出现），
 *   继续贴底，保证提交按钮始终在键盘上方。
 */
export function shouldScrollToEndOnContentSizeChange(input: {
  readonly keyboardHeight: number;
  readonly pendingScroll: boolean;
}): boolean {
  if (input.pendingScroll) {
    return true;
  }
  return (
    typeof input.keyboardHeight === 'number' &&
    Number.isFinite(input.keyboardHeight) &&
    input.keyboardHeight > 0
  );
}
