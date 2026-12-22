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

/**
 * 键盘高度不可读时（`keyboardDidShow` 未触发 / height 为 0）的兜底安全线：
 * 把按钮底边滚到视口上半部（再与「视口底边上半部」取更靠上者）。
 */
export const KEYBOARD_FALLBACK_SAFE_RATIO = 0.5;

/** 键盘高度不可读时的兜底底部留白：视口 / 窗口高度（取较大者）的 45%，保证内容仍有足够空间上滚。 */
export const KEYBOARD_FALLBACK_PADDING_RATIO = 0.45;

/** 小于该值（dp）的键盘高度视为不可信（事件里的 0 或残留脏值）。 */
const MIN_PLAUSIBLE_KEYBOARD_HEIGHT_DP = 80;

/** 小于该值（dp）视为无需滚动，避免重复调用产生抖动/渲染循环。 */
const MIN_SCROLL_DELTA_DP = 1;

/** 键盘事件 / `Keyboard.metrics()` 的高度净化：非数值 / 非有限 / 负数 → 0，其余四舍五入到整数 dp。 */
export function normalizeKeyboardHeight(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.round(raw);
}

/** 键盘安全线解析入参。坐标均为窗口坐标系下的 dp。 */
export interface KeyboardSafeTopInput {
  /** ScrollView 视口顶部在窗口中的 y 坐标。 */
  readonly viewportTopInWindow: number;
  /** ScrollView 视口高度。 */
  readonly viewportHeight: number;
  /** 键盘事件 / `Keyboard.metrics()` 给出的键盘顶边（`endCoordinates.screenY`）。 */
  readonly screenY?: number | null;
  /** 键盘高度（`endCoordinates.height` / `Keyboard.metrics().height`）。 */
  readonly keyboardHeight?: number | null;
  /** 系统底部安全区高度（dp），从视口底边反推键盘顶边时扣除。 */
  readonly bottomInset?: number;
}

/**
 * 解析键盘避让的「安全顶边」：返回的 y 与 `computeKeyboardAvoidScrollY` 的
 * `keyboardTop` 同义（16dp 间距由后者扣除）。
 *
 * 不依赖单一来源，也不假设 `keyboardDidShow` 一定触发：
 * 1. 兜底安全线 = min(视口上半部, 视口底边上半部) —— 即使视口起点较低（页面有
 *    标题区）或键盘高度完全不可读，按钮也落在常见软键盘之上（屏幕上半部）；
 * 2. 若 `screenY` 落在视口内，取 `min(兜底安全线, screenY)`；
 * 3. 若 `keyboardHeight` 合理（≥80dp），按视口底边反推键盘顶边，同样取更靠上者；
 * 4. 视口非法时返回 null（调用方放弃本次校正）。
 */
export function resolveKeyboardSafeTopInWindow(
  input: KeyboardSafeTopInput,
): number | null {
  const { viewportTopInWindow, viewportHeight } = input;
  if (
    !isFiniteNumber(viewportTopInWindow) ||
    !isFiniteNumber(viewportHeight) ||
    viewportHeight <= 0
  ) {
    return null;
  }
  const viewportBottom = viewportTopInWindow + viewportHeight;
  let safeTop = Math.min(
    viewportTopInWindow + viewportHeight * KEYBOARD_FALLBACK_SAFE_RATIO,
    viewportBottom * KEYBOARD_FALLBACK_SAFE_RATIO,
  );

  const screenY = input.screenY;
  if (
    isFiniteNumber(screenY) &&
    screenY > viewportTopInWindow &&
    screenY < viewportBottom
  ) {
    safeTop = Math.min(safeTop, screenY);
  }

  const height = normalizeKeyboardHeight(input.keyboardHeight);
  if (height >= MIN_PLAUSIBLE_KEYBOARD_HEIGHT_DP) {
    const inset = normalizeNonNegative(input.bottomInset, 0);
    const derivedTop = viewportBottom - height - inset;
    if (derivedTop > viewportTopInWindow && derivedTop < viewportBottom) {
      safeTop = Math.min(safeTop, derivedTop);
    }
  }

  return safeTop > 0 ? safeTop : null;
}

/**
 * 底部留白使用的「有效键盘高度」：
 * - 真实键盘高度可读（>0）时直接用；
 * - 不可读（`keyboardDidShow` 未触发 / height=0）时用「视口高度与窗口高度中较大者」的
 *   45% 保守兜底（视口起点较低时仍能提供足够的上滚空间）；
 * - 视口 / 窗口也未测量到时返回 0（由调用方原有样式兜底）。
 */
export function resolveEffectiveKeyboardHeight(
  keyboardHeight: unknown,
  viewportHeight: unknown,
  windowHeight?: unknown,
): number {
  const real = normalizeKeyboardHeight(keyboardHeight);
  if (real > 0) {
    return real;
  }
  const viewport =
    isFiniteNumber(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  const window =
    isFiniteNumber(windowHeight) && windowHeight > 0 ? windowHeight : 0;
  const basis = Math.max(viewport, window);
  if (basis > 0) {
    return Math.round(basis * KEYBOARD_FALLBACK_PADDING_RATIO);
  }
  return 0;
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
