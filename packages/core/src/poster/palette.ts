/**
 * 海报书封色板（VAN-231）：DESIGN.md 11 个 Poster hue 与 WCAG 对比度的唯一真源。
 *
 * 纯函数模块：只做 sRGB 十六进制颜色解析、WCAG 2.x 相对亮度 / 对比度计算与
 * 线性插值；不依赖任何 Node / 浏览器专有 API，无随机、无时钟，可在 Hermes、
 * Cloudflare Workers 与 Node 上确定性运行。
 *
 * 红线：
 * - 11 个 hue 的键名与十六进制值逐字来自 DESIGN.md，不得改动；
 * - field → primary / secondary / ink 配色表已由 WCAG 公式验算（图形对比度
 *   ≥ 3.0:1、标题墨色对比度 ≥ 4.5:1），`assertPosterPalette` 在模块加载与
 *   `resolvePosterPalette` 时做运行时守卫，坏数据快速失败；
 * - `PosterCoverInputError` 是本模块与 generator 共用的唯一错误类型。
 */

/** 海报输入 / 数据非法时抛出的统一错误（palette 与 generator 共用）。 */
export class PosterCoverInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PosterCoverInputError';
  }
}

/** 11 个 Poster hue 的键名（DESIGN.md 顺序，固定用于哈希索引）。 */
export type PosterHue =
  | 'orange'
  | 'rust'
  | 'yellow'
  | 'cobalt'
  | 'cream'
  | 'pink'
  | 'rose'
  | 'plum'
  | 'leaf'
  | 'mint'
  | 'night';

/** hue → 十六进制色值（逐字来自 DESIGN.md，键序与 POSTER_HUE_NAMES 一致）。 */
export const POSTER_HUES: Readonly<Record<PosterHue, string>> = {
  orange: '#F2681C',
  rust: '#C9500F',
  yellow: '#F6C32C',
  cobalt: '#2457E6',
  cream: '#F4EEDD',
  pink: '#F2A7B8',
  rose: '#E8527A',
  plum: '#4B2A63',
  leaf: '#1F7A4D',
  mint: '#BFE3D0',
  night: '#12231C',
};

/** 固定顺序的 hue 键名序列：未传 hue 时用 `hashBookId(bookId) % 11` 索引。 */
export const POSTER_HUE_NAMES: readonly PosterHue[] = [
  'orange',
  'rust',
  'yellow',
  'cobalt',
  'cream',
  'pink',
  'rose',
  'plum',
  'leaf',
  'mint',
  'night',
];

/** 浅底墨色（与 DESIGN.md 的 `ink: #17171A` 逐字一致）。 */
export const POSTER_INK = '#17171A';

/** 暗底墨色（纯白）。 */
export const POSTER_WHITE = '#FFFFFF';

/** WCAG 图形对比度下限（primary / secondary 对 field）。 */
const POSTER_MIN_GRAPHIC_CONTRAST = 3;

/** WCAG 标题墨色对比度下限（ink 对 field）。 */
const POSTER_MIN_INK_CONTRAST = 4.5;

/** WCAG 2.x 相对亮度的 sRGB 线性化阈值。 */
const SRGB_LINEAR_THRESHOLD = 0.03928;

/** 合法十六进制颜色：`#RRGGBB`（大小写均可）。 */
const POSTER_HEX_PATTERN = /^#[0-9A-Fa-f]{6}$/;

/** 顶带折页色：field 向黑色线性插值 12%。 */
const BAND_SHADE_TARGET = '#000000';
const BAND_SHADE_AMOUNT = 0.12;

/** 一组海报配色：field 底色 + 主 / 次纹样色 + 标题墨色。 */
export interface PosterPalette {
  readonly hue: PosterHue;
  /** 字段底色（= POSTER_HUES[hue]）。 */
  readonly field: string;
  /** 主纹样色。 */
  readonly primary: string;
  /** 次纹样色。 */
  readonly secondary: string;
  /** 标题 / 细线墨色：POSTER_WHITE 或 POSTER_INK。 */
  readonly ink: string;
}

/** 解析 `#RRGGBB` 十六进制颜色；非法输入（含非 string 的 JS 调用）快速失败。 */
export function parseHexColor(hex: string): { r: number; g: number; b: number } {
  if (typeof hex !== 'string' || !POSTER_HEX_PATTERN.test(hex)) {
    throw new PosterCoverInputError(`非法的十六进制颜色：${String(hex)}`);
  }
  return {
    r: Number.parseInt(hex.slice(1, 3), 16),
    g: Number.parseInt(hex.slice(3, 5), 16),
    b: Number.parseInt(hex.slice(5, 7), 16),
  };
}

/** sRGB 通道（0..1）→ 线性光强；越界输入快速失败。 */
export function srgbChannelToLinear(channel: number): number {
  if (!Number.isFinite(channel) || channel < 0 || channel > 1) {
    throw new PosterCoverInputError(`sRGB 通道值必须在 0..1 之间：${String(channel)}`);
  }
  if (channel <= SRGB_LINEAR_THRESHOLD) {
    return channel / 12.92;
  }
  return Math.pow((channel + 0.055) / 1.055, 2.4);
}

/** WCAG 2.x 相对亮度（0..1）。 */
export function computeRelativeLuminance(hex: string): number {
  const { r, g, b } = parseHexColor(hex);
  const rs = srgbChannelToLinear(r / 255);
  const gs = srgbChannelToLinear(g / 255);
  const bs = srgbChannelToLinear(b / 255);
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

/** WCAG 2.x 对比度：(Lmax + 0.05) / (Lmin + 0.05)，对称且 ≥ 1。 */
export function computeContrastRatio(a: string, b: string): number {
  const la = computeRelativeLuminance(a);
  const lb = computeRelativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

/** 线性 sRGB 通道插值；amount 越界快速失败，返回大写 `#RRGGBB`。 */
export function mixHexColor(hex: string, targetHex: string, amount: number): string {
  if (!Number.isFinite(amount) || amount < 0 || amount > 1) {
    throw new PosterCoverInputError(`插值比例 amount 必须在 0..1 之间：${String(amount)}`);
  }
  const from = parseHexColor(hex);
  const to = parseHexColor(targetHex);
  const toHex = (channel: number): string => channel.toString(16).padStart(2, '0').toUpperCase();
  const mix = (fromChannel: number, toChannel: number): number =>
    Math.round(fromChannel + (toChannel - fromChannel) * amount);
  return `#${toHex(mix(from.r, to.r))}${toHex(mix(from.g, to.g))}${toHex(mix(from.b, to.b))}`;
}

/** 顶带折页色：field 向黑色变暗 12%。 */
export function shadeForBand(field: string): string {
  return mixHexColor(field, BAND_SHADE_TARGET, BAND_SHADE_AMOUNT);
}

/**
 * 运行时对比度守卫：primary / secondary 对 field ≥ 3.0:1、ink 对 field ≥ 4.5:1，
 * 否则抛 `PosterCoverInputError`。正常配色表恒通过；单测用坏数据覆盖 throw 分支。
 */
export function assertPosterPalette(palette: PosterPalette): PosterPalette {
  for (const color of [palette.primary, palette.secondary] as const) {
    if (computeContrastRatio(palette.field, color) < POSTER_MIN_GRAPHIC_CONTRAST) {
      throw new PosterCoverInputError(
        `海报纹样对比度不足：field ${palette.field} 与 ${color} 低于 ${POSTER_MIN_GRAPHIC_CONTRAST}:1`,
      );
    }
  }
  if (computeContrastRatio(palette.field, palette.ink) < POSTER_MIN_INK_CONTRAST) {
    throw new PosterCoverInputError(
      `海报标题墨色对比度不足：field ${palette.field} 与 ink ${palette.ink} 低于 ${POSTER_MIN_INK_CONTRAST}:1`,
    );
  }
  return palette;
}

/** 运行时校验 hue 键名（JS 调用方可能传任意值；`hasOwn` 防原型链键误判）。 */
export function isPosterHue(value: unknown): value is PosterHue {
  return typeof value === 'string' && Object.hasOwn(POSTER_HUES, value);
}

/** 由 hue 键名取 hex（模块内 11 键恒有值，专供 buildPalette 提取）。 */
export function posterHueHex(hue: PosterHue): string {
  return POSTER_HUES[hue] as string;
}

/** 墨色纯函数推导：field 对哪种墨色的对比度更高就用哪种（与契约表一致）。 */
function resolveInkForField(field: string): string {
  return computeContrastRatio(field, POSTER_WHITE) >= computeContrastRatio(field, POSTER_INK)
    ? POSTER_WHITE
    : POSTER_INK;
}

/** 由三色 hue 构建一组色板。 */
function buildPalette(fieldHue: PosterHue, primaryHue: PosterHue, secondaryHue: PosterHue): PosterPalette {
  const field = posterHueHex(fieldHue);
  return {
    hue: fieldHue,
    field,
    primary: posterHueHex(primaryHue),
    secondary: posterHueHex(secondaryHue),
    ink: resolveInkForField(field),
  };
}

/** field → primary / secondary 配色表（主代理已按 WCAG 验算，不得改动）。 */
interface PosterPaletteSpec {
  readonly fieldHue: PosterHue;
  readonly primaryHue: PosterHue;
  readonly secondaryHue: PosterHue;
}

const POSTER_PALETTE_SPECS: readonly PosterPaletteSpec[] = [
  { fieldHue: 'orange', primaryHue: 'night', secondaryHue: 'plum' },
  { fieldHue: 'rust', primaryHue: 'cream', secondaryHue: 'night' },
  { fieldHue: 'yellow', primaryHue: 'leaf', secondaryHue: 'night' },
  { fieldHue: 'cobalt', primaryHue: 'cream', secondaryHue: 'mint' },
  { fieldHue: 'cream', primaryHue: 'cobalt', secondaryHue: 'leaf' },
  { fieldHue: 'pink', primaryHue: 'plum', secondaryHue: 'night' },
  { fieldHue: 'rose', primaryHue: 'night', secondaryHue: 'cream' },
  { fieldHue: 'plum', primaryHue: 'yellow', secondaryHue: 'mint' },
  { fieldHue: 'leaf', primaryHue: 'cream', secondaryHue: 'yellow' },
  { fieldHue: 'mint', primaryHue: 'plum', secondaryHue: 'leaf' },
  { fieldHue: 'night', primaryHue: 'orange', secondaryHue: 'mint' },
];

/** 11 组完整色板（每组一个不同的 field hue，顺序与 POSTER_HUE_NAMES 一致）。 */
export const POSTER_PALETTES: readonly PosterPalette[] = POSTER_PALETTE_SPECS.map((spec) =>
  buildPalette(spec.fieldHue, spec.primaryHue, spec.secondaryHue),
);

// 模块加载即对整表做一次运行时守卫：任何手改配色导致的对比度回退都会在
// import 阶段快速失败，而不是渲染出不合格的书封。
for (const palette of POSTER_PALETTES) {
  assertPosterPalette(palette);
}

/** hue → 色板的只读索引（解析用，避免每次线性查找）。 */
const POSTER_PALETTE_BY_HUE: ReadonlyMap<PosterHue, PosterPalette> = new Map(
  POSTER_PALETTES.map((palette) => [palette.hue, palette]),
);

/** 解析色板；运行时传入非法 hue（JS 调用方）时快速失败。 */
export function resolvePosterPalette(hue: PosterHue): PosterPalette {
  const palette = POSTER_PALETTE_BY_HUE.get(hue);
  if (palette === undefined) {
    throw new PosterCoverInputError(`未知的 Poster 色相：${String(hue)}`);
  }
  return assertPosterPalette(palette);
}
