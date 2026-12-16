/**
 * 书院头像色相工具（T-M4-B4，纯函数，零 React / 零原生依赖）。
 *
 * 头像色相与 `@glint/core` 的海报 hue 使用同一套 11 色键名；
 * 本模块只负责把 hue / 角度互相映射并给出中文标签，供 UI 渲染头像底色。
 *
 * 全部导入只允许走 `@glint/core` 根入口（架构红线，见 `scripts/check-arch.mjs`）。
 */
import { POSTER_HUE_NAMES, type PosterHue } from '@glint/core';

/** hue 数量固定为 11（与 `POSTER_HUE_NAMES` 一致）。 */
const HUE_COUNT = POSTER_HUE_NAMES.length;

/** 11 个 hue 的简短中文名，顺序与 `POSTER_HUE_NAMES` 严格一致，全部为常用字。 */
const HUE_LABELS: readonly string[] = [
  '橙',
  '棕',
  '黄',
  '蓝',
  '米白',
  '粉',
  '红',
  '紫',
  '绿',
  '青',
  '墨',
];

/** hue 选择项（顺序与 `POSTER_HUE_NAMES` 一致）。 */
export const POSTER_HUE_CHOICES: readonly {
  readonly hue: PosterHue;
  readonly label: string;
}[] = POSTER_HUE_NAMES.map((hue, index) => ({
  hue,
  label: HUE_LABELS[index] ?? '',
}));

/** 非 hue 输入的兜底 hue（leaf 在中文里叫「绿」，最中性）。 */
const FALLBACK_HUE: PosterHue = 'leaf';

/** 非法角度输入的兜底度数（ cobalt 蓝，居中且常见）。 */
const FALLBACK_DEGREES = 200;

function hueIndex(hue: PosterHue): number {
  const index = POSTER_HUE_NAMES.indexOf(hue);
  return index >= 0 ? index : POSTER_HUE_NAMES.indexOf(FALLBACK_HUE);
}

/**
 * hue → 0..360 整数角度：按 hue 在 `POSTER_HUE_NAMES` 中的索引确定性映射。
 *
 * 未知 hue（理论上类型已约束，运行时仍可能被脏数据击穿）回落 leaf 对应角度。
 */
export function posterHueToDegrees(hue: PosterHue): number {
  return Math.round((hueIndex(hue) * 360) / HUE_COUNT);
}

/**
 * 任意有限角度 → 最近的 hue；非有限值回落 `leaf`。
 *
 * 对全部 11 个 hue 满足 `degreesToPosterHue(posterHueToDegrees(hue)) === hue`。
 */
export function degreesToPosterHue(degrees: number): PosterHue {
  if (!Number.isFinite(degrees)) {
    return FALLBACK_HUE;
  }
  const normalized = ((Math.round(degrees) % 360) + 360) % 360;
  const index = Math.round((normalized * HUE_COUNT) / 360) % HUE_COUNT;
  return POSTER_HUE_NAMES[index] ?? FALLBACK_HUE;
}

/**
 * 任意输入 → 0..360（闭区间）整数角度；无效值回落 200。
 *
 * 规范化公式：`((Math.round(v) % 361) + 361) % 361`，保证 0 与 360 都落在合法区间。
 */
export function normalizeAvatarHueDegrees(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return FALLBACK_DEGREES;
  }
  return ((Math.round(value) % 361) + 361) % 361;
}

/** hue 的中文标签；未知 hue 回落空串之外的安全标签（绿）。 */
export function describeAvatarHueLabel(hue: PosterHue): string {
  return HUE_LABELS[hueIndex(hue)] ?? '';
}
