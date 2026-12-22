/**
 * 键盘避让滚动的纯决策函数（无 React / 无 RN 依赖，可被单测直接执行）。
 *
 * 方案：以表单最下方的提交按钮为锚点，精确计算需要滚到的偏移：
 * 1. 按钮底边在键盘顶边上方留出 `margin` 即可；已经满足时不滚；
 * 2. 用当前聚焦输入框的顶边限制滚动上限，避免把输入框滚出视口顶部；
 * 3. 最终把目标偏移钳制到 [0, max(0, contentHeight - viewportHeight)]。
 *
 * 所有坐标均为同一坐标系下的 dp（RN Android 的 `measureInWindow` 与
 * `endCoordinates.screenY` 在 edge-to-edge 下均为屏幕 dp）。
 */

/** 提交按钮底边与键盘顶边之间默认保留的间距（dp）。 */
export const KEYBOARD_AVOID_MARGIN_DP = 16;

/** 聚焦输入框顶边与视口顶部之间默认保留的间距（dp）。 */
export const KEYBOARD_AVOID_TOP_MARGIN_DP = 8;

/** 小于该值（dp）视为无需滚动，避免重复调用产生抖动/渲染循环。 */
const MIN_SCROLL_DELTA_DP = 1;

/** 键盘事件高度净化：非数值 / 非有限 / 负数 → 0，其余四舍五入到整数 dp。 */
export function normalizeKeyboardHeight(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.round(raw);
}

/** 键盘避让偏移计算入参。坐标为同一窗口坐标系下的 dp。 */
export interface KeyboardAvoidScrollInput {
  /** 锚点（提交按钮）底边当前在窗口中的 y 坐标。 */
  readonly targetBottomInWindow: number;
  /** 键盘顶边在窗口中的 y 坐标。 */
  readonly keyboardTop: number;
  /** 当前 ScrollView 滚动偏移。 */
  readonly currentScrollY: number;
  /** 按钮底边与键盘顶部至少保留的间距；非法值回落 16。 */
  readonly margin?: number;
  /** 内容总高度（含底部 padding）；与 viewportHeight 同时有效时才钳制上限。 */
  readonly contentHeight?: number;
  /** ScrollView 视口高度；与 contentHeight 同时有效时才钳制上限。 */
  readonly viewportHeight?: number;
  /** 当前聚焦输入框顶边在窗口中的 y 坐标（未测量到可省略）。 */
  readonly inputTopInWindow?: number;
  /** ScrollView 视口顶部在窗口中的 y 坐标；省略按 0 处理。 */
  readonly viewportTopInWindow?: number;
  /** 输入框顶边与视口顶部至少保留的间距；非法值回落 8。 */
  readonly topMargin?: number;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeNonNegative(value: unknown, fallback: number): number {
  if (!isFiniteNumber(value) || value < 0) {
    return fallback;
  }
  return value;
}

/**
 * 计算键盘避让应滚动到的 y 偏移；返回 null 表示不需要滚动。
 *
 * - 目标已在键盘上方（留够 margin）→ null；
 * - 目标被键盘挡住 → 滚到刚好露出按钮底边（键盘顶上方 margin）；
 * - 聚焦输入框会被滚出视口顶部时，以输入框顶边为上限；
 * - 内容不够高时钳制到最大可滚动偏移；非法坐标/键盘顶边一律不滚。
 */
export function computeKeyboardAvoidScrollY(
  input: KeyboardAvoidScrollInput,
): number | null {
  const { targetBottomInWindow, keyboardTop, currentScrollY } = input;
  // measureInWindow 未完成布局时可能返回 0 / NaN：一律不滚。
  if (!isFiniteNumber(targetBottomInWindow) || targetBottomInWindow <= 0) {
    return null;
  }
  if (!isFiniteNumber(keyboardTop) || keyboardTop <= 0) {
    return null;
  }
  if (!isFiniteNumber(currentScrollY)) {
    return null;
  }

  const margin = normalizeNonNegative(input.margin, KEYBOARD_AVOID_MARGIN_DP);
  const current = Math.max(0, currentScrollY);

  // 往下滚的增量：目标底边越过键盘上方 margin 多少，就需要滚多少。
  const targetDelta = targetBottomInWindow + margin - keyboardTop;
  let delta = targetDelta > 0 ? targetDelta : 0;

  // 聚焦输入框的顶边不能被滚出视口顶部：限制最大下滚增量。
  // 若输入框顶边已经在视口顶部上方，delta 会变成负数，向上滚回使其可见。
  if (isFiniteNumber(input.inputTopInWindow)) {
    const viewportTop = isFiniteNumber(input.viewportTopInWindow)
      ? input.viewportTopInWindow
      : 0;
    const topMargin = normalizeNonNegative(
      input.topMargin,
      KEYBOARD_AVOID_TOP_MARGIN_DP,
    );
    const maxDeltaToKeepInputTop =
      input.inputTopInWindow - (viewportTop + topMargin);
    if (delta > maxDeltaToKeepInputTop) {
      delta = maxDeltaToKeepInputTop;
    }
  }

  if (Math.abs(delta) < MIN_SCROLL_DELTA_DP) {
    return null;
  }

  const contentHeight = input.contentHeight;
  const viewportHeight = input.viewportHeight;
  const hasScrollRange =
    isFiniteNumber(contentHeight) &&
    isFiniteNumber(viewportHeight) &&
    contentHeight >= 0 &&
    viewportHeight > 0;
  const maxScrollY = hasScrollRange
    ? Math.max(0, contentHeight - viewportHeight)
    : Number.POSITIVE_INFINITY;

  const nextScrollY = Math.min(Math.max(current + delta, 0), maxScrollY);
  if (Math.abs(nextScrollY - current) < MIN_SCROLL_DELTA_DP) {
    return null;
  }
  return nextScrollY;
}
