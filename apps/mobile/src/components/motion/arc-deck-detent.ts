/**
 * 知识卡扇形拨卡的棘轮阻尼纯数学 helper（VAN-325）。
 *
 * 供 Vitest 直接导入做单测；同时 `ArcCardDeckFanPicker.tsx` 的手势 worklet
 * 内部必须**内联同等公式**（绝不跨模块调用这里的函数），避免 Reanimated
 * Release 序列化 / 跨线程调用问题。两处公式由单测与源码断言共同保证一致。
 *
 * 公式说明：
 * - 磁吸阻尼：小数部分 `u` 施加 `u - A * sin(2πu)`，把靠近整点的部分拉向
 *   整点（A ≈ 0.14，中点 u=0.5 不动，整数槽位是固定点）；
 * - 边界橡皮筋：越界部分乘 `RUBBER_BAND_FACTOR` 并以 `RUBBER_BAND_MAX` 封顶；
 * - 棘轮限档：常规轻拨 / 短拖的目标严格钳制在起点槽位 ±1 内，杜绝高速远抛；
 *   长拖按当前实时磁吸位置的最近整数落位，不叠加任何速度惯性项。
 */

/** 物理步距：横向拖 90dp 换一张。 */
export const CARD_STEP = 90;
/** 磁吸阻尼幅度：小数部分向整点拉近的最大比例。 */
export const DETENT_MAGNET_AMPLITUDE = 0.14;
/** 边界橡皮筋系数：越界位移按此比例折算。 */
export const RUBBER_BAND_FACTOR = 0.15;
/** 边界橡皮筋最大越界量（槽位单位）。 */
export const RUBBER_BAND_MAX = 0.28;
/** 常规轻拨 / 短拖的最大位移系数：超过即按长拖落位。 */
export const FLICK_MAX_TRANSLATION_FACTOR = 1.35;
/** 轻拨步进 1 档所需位移系数：位移未过此值时靠同向速度判定。 */
export const FLICK_STEP_DISTANCE_FACTOR = 0.24;
/** 轻拨步进 1 档所需同向速度阈值（px/s）。 */
export const FLICK_VELOCITY_THRESHOLD = 260;

/**
 * 磁吸阻尼曲线：把原始连续偏移的小数部分向最近整点拉拢。
 *
 * 公式：`damped = slot + u - A * sin(2πu)`，其中 `u ∈ [0, 1)`。
 * 必须与 `ArcCardDeckFanPicker.tsx` 的 onUpdate worklet 内联公式保持一致。
 *
 * @param rawOffset 未夹取的连续偏移（负数表示向右拨向下一张的方向语义无关）。
 */
export function applyDetentCurve(rawOffset: number): number {
  'worklet';
  const slot = Math.floor(rawOffset);
  const u = rawOffset - slot;
  return slot + u - DETENT_MAGNET_AMPLITUDE * Math.sin(2 * Math.PI * u);
}

/**
 * 边界橡皮筋：区间 `[0, maxIndex]` 内原样返回；越界部分乘 0.15 并以 0.28 封顶。
 * 必须与 `ArcCardDeckFanPicker.tsx` 的 onUpdate worklet 内联公式保持一致。
 */
export function applyEdgeRubberBand(value: number, maxIndex: number): number {
  'worklet';
  if (value < 0) {
    return -Math.min(RUBBER_BAND_MAX, -value * RUBBER_BAND_FACTOR);
  }
  if (value > maxIndex) {
    return maxIndex + Math.min(RUBBER_BAND_MAX, (value - maxIndex) * RUBBER_BAND_FACTOR);
  }
  return value;
}

/**
 * 拖拽过程完整落位：以 `panStartIndex` 为基准叠加位移，先磁吸阻尼再边界橡皮筋。
 * 必须与 `ArcCardDeckFanPicker.tsx` 的 onUpdate worklet 内联公式保持一致。
 */
export function computeDetentPosition(
  panStartIndex: number,
  translationX: number,
  cardStep: number,
  maxIndex: number,
): number {
  'worklet';
  const rawOffset = -translationX / cardStep;
  const raw = panStartIndex + rawOffset;
  return applyEdgeRubberBand(applyDetentCurve(raw), maxIndex);
}

/** `resolveDetentEndTarget` 的入参。 */
export interface DetentEndTargetInput {
  /** 拖拽起点槽位：`Math.round(panStartIndex)`。 */
  readonly startSlot: number;
  /** 手势水平位移（px，左负右正）。 */
  readonly translationX: number;
  /** 手势瞬时速度（px/s，左负右正）。 */
  readonly velocityX: number;
  /** 松手时刻的实时连续下标（已含磁吸与橡皮筋）。 */
  readonly currentContinuousIndex: number;
  /** 卡组最大下标。 */
  readonly maxIndex: number;
  /** 物理步距（px）。 */
  readonly cardStep: number;
}

/**
 * 松手棘轮限档落位：
 *
 * - 常规轻拨 / 短拖（`distance < cardStep * 1.35`）：目标严格钳制在
 *   `startSlot ± 1`；步进 1 档需位移过 `0.24 * cardStep` 或同向速度过 260；
 *   否则回吸 `startSlot`；
 * - 长拖（`distance >= cardStep * 1.35`）：按实时磁吸位置的最近整数落位，
 *   绝不叠加 `velocityX * 0.08` 之类惯性远抛；
 * - 最终结果夹取到 `[0, maxIndex]`。
 */
export function resolveDetentEndTarget({
  startSlot,
  translationX,
  velocityX,
  currentContinuousIndex,
  maxIndex,
  cardStep,
}: DetentEndTargetInput): number {
  'worklet';
  const distance = Math.abs(translationX);
  let target: number;
  if (distance < cardStep * FLICK_MAX_TRANSLATION_FACTOR) {
    // 常规轻拨 / 短拖：棘轮限档，最多 ±1 档。
    const direction = translationX < 0 ? 1 : translationX > 0 ? -1 : 0;
    const sameDirection = translationX * velocityX > 0;
    const shouldStep =
      distance > cardStep * FLICK_STEP_DISTANCE_FACTOR ||
      (sameDirection && Math.abs(velocityX) > FLICK_VELOCITY_THRESHOLD);
    target = Math.max(startSlot - 1, Math.min(startSlot + 1, startSlot + (shouldStep ? direction : 0)));
  } else {
    // 长拖：按当前实时磁吸位置落位，不叠加速度惯性。
    target = Math.round(
      Math.min(maxIndex, Math.max(0, currentContinuousIndex)),
    );
  }
  return Math.min(maxIndex, Math.max(0, target));
}
