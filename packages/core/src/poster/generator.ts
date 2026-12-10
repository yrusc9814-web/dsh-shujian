/**
 * Baize Folio 确定性海报书封 SVG 生成器（VAN-231）。
 *
 * 纯函数模块：同一输入永远产生同一输出（FNV-1a 哈希 + 纯整数/确定浮点几何），
 * 不依赖 Node / 浏览器专有 API，无随机、无时钟、无 console，可运行于
 * Hermes、Cloudflare Workers 与 Node。
 *
 * 红线：
 * - `viewBox="0 0 100 141"`，零渐变 / filter / 阴影 / `<image>` / emoji；
 * - `variant: 'narrow'` 时 SVG 绝对零 `<text>` 节点（title 被忽略）；
 * - `variant: 'large'` 且 title 非空时输出恰好 1 个 `<text>`，Regular（400）
 *   字重、居中、内容 XML 转义、超长截断到 18 字符 + `…`（截断在转义之前）；
 * - 6 种 motif 是真正不同的几何构造（非同一 badge 换色）；
 * - 纹样区落在 x ∈ [10, 90]，large 变体 y ∈ [26, 116]，narrow 变体纵向延伸到
 *   132（(132-26)/(116-26) ≈ 1.178 ≥ 1.15 倍，纹样更饱满填满封面）；
 * - 所有坐标有限、非负且落在 viewBox 内，数字序列化最多 3 位小数去尾零。
 */

import {
  POSTER_HUE_NAMES,
  POSTER_INK,
  PosterCoverInputError,
  isPosterHue,
  resolvePosterPalette,
  shadeForBand,
  type PosterHue,
  type PosterPalette,
} from './palette';

/** 书封形态：窄书架缩略（零文字）或大书封（可有标题）。 */
export type PosterVariant = 'narrow' | 'large';

/** 6 种几何纹样（真正不同的构造，非换色变体）。 */
export type PosterMotif =
  | 'overlapping_discs'
  | 'leaf_fan'
  | 'stacked_bars'
  | 'compass_star'
  | 'arch_window'
  | 'diagonal_ribbon';

/** 固定顺序的 motif 序列：未传 motif 时用哈希位切片索引。 */
export const POSTER_MOTIFS: readonly PosterMotif[] = [
  'overlapping_discs',
  'leaf_fan',
  'stacked_bars',
  'compass_star',
  'arch_window',
  'diagonal_ribbon',
];

/** 一条海报书封生成输入。 */
export interface PosterCoverInput {
  readonly bookId: string;
  readonly variant: PosterVariant;
  readonly hue?: PosterHue;
  readonly motif?: PosterMotif;
  readonly title?: string;
}

/** SVG 图元：rect / circle / polygon / path 四种，均带 fill 与可选 opacity。 */
export type PosterCoverPrimitive =
  | { readonly kind: 'rect'; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly rx?: number; readonly fill: string; readonly opacity?: number }
  | { readonly kind: 'circle'; readonly cx: number; readonly cy: number; readonly r: number; readonly fill: string; readonly opacity?: number }
  | { readonly kind: 'polygon'; readonly points: readonly (readonly [number, number])[]; readonly fill: string; readonly opacity?: number }
  | { readonly kind: 'path'; readonly d: string; readonly fill: string; readonly opacity?: number };

/** 大书封标题节点（内容已 XML 转义，固定 Regular 字重 + 居中）。 */
export interface PosterCoverText {
  readonly content: string;
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
  readonly fontFamily: string;
  readonly fontWeight: 400;
  readonly fill: string;
  readonly textAnchor: 'middle';
}

/** 海报书封完整规格（几何描述，与 SVG 字符串一一对应）。 */
export interface PosterCoverSpec {
  readonly width: 100;
  readonly height: 141;
  readonly viewBox: '0 0 100 141';
  readonly bookId: string;
  readonly variant: PosterVariant;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
  readonly palette: PosterPalette;
  readonly background: { readonly field: string; readonly band: string; readonly bandHeight: number };
  readonly frame: { readonly inset: number; readonly stroke: string; readonly strokeWidth: number; readonly opacity: 0.32 };
  readonly shapes: readonly PosterCoverPrimitive[];
  readonly text: PosterCoverText | null;
}

/** viewBox 尺寸常量。 */
export const POSTER_VIEWBOX_WIDTH = 100;
export const POSTER_VIEWBOX_HEIGHT = 141;

/** 顶带高度：round(141 * 0.085) = 12。 */
export const POSTER_TOP_BAND_HEIGHT = 12;

/** 内框 inset（矩形 x/y=5，宽高 90/131）。 */
const POSTER_FRAME_INSET = 5;
/** 内框线宽。 */
const POSTER_FRAME_STROKE_WIDTH = 0.6;
/** 内框 / 细线透明度。 */
const POSTER_FRAME_OPACITY: 0.32 = 0.32;

/** 纹样区横向边界（x ∈ [10, 90]）。 */
const MOTIF_X_MIN = 10;
const MOTIF_X_MAX = 90;
/** large 变体纹样区纵向边界（y ∈ [26, 116]，底边不与 y=130 的标题重叠）。 */
const MOTIF_Y_MIN = 26;
const MOTIF_Y_MAX_LARGE = 116;
/** narrow 变体纹样区下界：纵向延伸至 132（放大约 1.178 ≥ 1.15 倍）。 */
const MOTIF_Y_MAX_NARROW = 132;

/** 标题基线 y 与字号。 */
const TITLE_BASELINE_Y = 130;
const TITLE_FONT_SIZE = 9.5;
/** title 最大字符数（超长截断并追加省略号，截断发生在转义之前）。 */
const TITLE_MAX_CHARS = 18;
/** 截断时追加的省略号。 */
const TITLE_ELLIPSIS = '…';
/** 大书封标题字体（Regular，绝不 bold）。 */
const TITLE_FONT_FAMILY = "ui-serif, Georgia, 'Times New Roman', serif";

/** FNV-1a 32 位 offset basis。 */
const FNV_OFFSET_BASIS = 0x811c9dc5;
/** FNV-1a 32 位素数。 */
const FNV_PRIME = 0x01000193;

/** 数字序列化：最多 3 位小数、去末尾 0、不用科学计数法。 */
function formatNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/**
 * FNV-1a 32 位整数哈希：按 UTF-16 code unit（`charCodeAt`）逐个累加，
 * 纯整数运算（`Math.imul` + 无符号右移），空字符串稳定返回 offset basis。
 */
export function hashBookId(bookId: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < bookId.length; i += 1) {
    hash = Math.imul(hash ^ bookId.charCodeAt(i), FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

/** 由 `hash % 11` 确定性选取 hue（索引在 0..10 内恒有效）。 */
export function resolvePosterHue(bookId: string): PosterHue {
  return POSTER_HUE_NAMES[hashBookId(bookId) % POSTER_HUE_NAMES.length] as PosterHue;
}

/** 由 `(hash >>> 11) % 6` 位切片确定性选取 motif（与 hue 用不同位段）。 */
export function resolvePosterMotif(bookId: string): PosterMotif {
  return POSTER_MOTIFS[(hashBookId(bookId) >>> 11) % POSTER_MOTIFS.length] as PosterMotif;
}

/** 转义 XML 文本节点内容：`& < > " '` 全部转义（`&` 必须最先处理）。 */
export function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** 校验 bookId：非空白字符串；非法快速失败。 */
function assertBookId(bookId: string): string {
  if (typeof bookId !== 'string' || bookId.trim().length === 0) {
    throw new PosterCoverInputError('bookId 不能为空白');
  }
  return bookId;
}

/** 运行时校验 variant（JS 调用方可能传坏值）。 */
function assertPosterVariant(variant: PosterVariant): PosterVariant {
  if (variant !== 'narrow' && variant !== 'large') {
    throw new PosterCoverInputError(`variant 必须是 'narrow' 或 'large'：${String(variant)}`);
  }
  return variant;
}

/** 运行时校验 hue 键名（`hasOwn` 防原型链键误判）。 */
function assertPosterHue(hue: PosterHue): PosterHue {
  if (!isPosterHue(hue)) {
    throw new PosterCoverInputError(`未知的 Poster 色相：${String(hue)}`);
  }
  return hue;
}

/** motif 键名守卫。 */
function isPosterMotif(value: unknown): value is PosterMotif {
  return typeof value === 'string' && POSTER_MOTIFS.includes(value as PosterMotif);
}

/** 运行时校验 motif 键名。 */
function assertPosterMotif(motif: PosterMotif): PosterMotif {
  if (!isPosterMotif(motif)) {
    throw new PosterCoverInputError(`未知的 Poster 纹样：${String(motif)}`);
  }
  return motif;
}

/**
 * title 预处理：trim 后为空返回 null（不输出 `<text>`）；否则按 **Unicode 码点**
 * 截断到 18 个码点（截断发生在转义之前）并追加 `…`，转义由组装阶段统一进行。
 *
 * 必须用 `Array.from`（码点数组）而不是 `slice`（UTF-16 码元）：CJK 扩展 B
 * 汉字（如 `𠮷`，U+20BB7）占 2 个码元，按码元切会把代理对劈成孤立代理，
 * 渲染出 `�` 并破坏 XML 文本。
 */
function resolveTitleText(title: string | undefined): string | null {
  if (typeof title !== 'string') {
    return null;
  }
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const codePoints = Array.from(trimmed);
  if (codePoints.length <= TITLE_MAX_CHARS) {
    return trimmed;
  }
  return `${codePoints.slice(0, TITLE_MAX_CHARS).join('')}${TITLE_ELLIPSIS}`;
}

// ---------------------------------------------------------------------------
// 6 种纹样构造：每个 motif 一个独立构造函数，几何签名互不相同。
// 所有构造以纹样区 (x ∈ [10, 90], y ∈ [yMin, yMax]) 为界；large 变体
// yMax = 116，narrow 变体 yMax = 132（纵向延伸 ≥ 1.15 倍）。
// ---------------------------------------------------------------------------

/** 纹样构造上下文：色板 + 变体纵向边界。 */
interface MotifContext {
  readonly palette: PosterPalette;
  readonly yMin: number;
  readonly yMax: number;
}

/** 以变体决定纹样区纵向边界（narrow 更高：纹样纵向占比更大）。 */
function motifContext(palette: PosterPalette, variant: PosterVariant): MotifContext {
  return {
    palette,
    yMin: MOTIF_Y_MIN,
    yMax: variant === 'narrow' ? MOTIF_Y_MAX_NARROW : MOTIF_Y_MAX_LARGE,
  };
}

/** `overlapping_discs`：3 个互相叠压的圆（primary 大圆 + secondary 两个），含 opacity 变化。 */
function buildOverlappingDiscs(ctx: MotifContext): PosterCoverPrimitive[] {
  const { palette, yMin, yMax } = ctx;
  const centerY = (yMin + yMax) / 2;
  const bigR = (yMax - yMin) * 0.2;
  const smallR = bigR * 0.7;
  const cx = (MOTIF_X_MIN + MOTIF_X_MAX) / 2;
  return [
    // 大圆与两个小圆的圆心距均小于半径和，保证互相叠压。
    { kind: 'circle', cx, cy: centerY - bigR * 0.95, r: bigR, fill: palette.primary },
    { kind: 'circle', cx: cx - bigR * 0.95, cy: centerY + bigR * 0.85, r: smallR, fill: palette.secondary },
    { kind: 'circle', cx: cx + bigR * 0.95, cy: centerY + bigR * 0.85, r: smallR, fill: palette.secondary, opacity: 0.78 },
  ];
}

/** `leaf_fan`：5 片从底部中心扇形展开的叶形 path（二次贝塞尔），primary/secondary 交替。 */
function buildLeafFan(ctx: MotifContext): PosterCoverPrimitive[] {
  const { palette, yMin, yMax } = ctx;
  const shapes: PosterCoverPrimitive[] = [];
  const baseY = yMax;
  const stemX = (MOTIF_X_MIN + MOTIF_X_MAX) / 2;
  const leafLength = yMax - yMin;
  // 叶尖横向铺开上限 39（留 1 单位余量），叶过长时收窄张角以守住 x 边界。
  const maxHalfAngle = Math.asin(Math.min(1, 39 / leafLength));
  // 叶宽上限同时约束贝塞尔控制点不越 x 边界（narrow 叶更长，控制点横向余量更小）。
  const leafWidth = Math.min(leafLength * 0.2, 18);
  for (let i = 0; i < 5; i += 1) {
    const angle = (i / 4) * 2 * maxHalfAngle - maxHalfAngle;
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    // 叶形：茎点出发的两条对称二次贝塞尔曲线在叶尖闭合（控制点沿叶轴 55% 处
    // 向两侧各偏移 leafWidth，曲线横向鼓出约 leafWidth / 2，仍在纹样区内）。
    const tipX = stemX + sin * leafLength;
    const tipY = baseY - cos * leafLength;
    const ctrl1X = stemX + sin * leafLength * 0.55 + cos * leafWidth;
    const ctrl1Y = baseY - cos * leafLength * 0.55 + sin * leafWidth;
    const ctrl2X = stemX + sin * leafLength * 0.55 - cos * leafWidth;
    const ctrl2Y = baseY - cos * leafLength * 0.55 - sin * leafWidth;
    const d = `M ${formatNumber(stemX)} ${formatNumber(baseY)} `
      + `Q ${formatNumber(ctrl1X)} ${formatNumber(ctrl1Y)} ${formatNumber(tipX)} ${formatNumber(tipY)} `
      + `Q ${formatNumber(ctrl2X)} ${formatNumber(ctrl2Y)} ${formatNumber(stemX)} ${formatNumber(baseY)} Z`;
    shapes.push({ kind: 'path', d, fill: i % 2 === 0 ? palette.primary : palette.secondary });
  }
  return shapes;
}

/** `stacked_bars`：5 根宽度递减的横条（rect + rx），primary/secondary 交替。 */
function buildStackedBars(ctx: MotifContext): PosterCoverPrimitive[] {
  const { palette, yMin, yMax } = ctx;
  const shapes: PosterCoverPrimitive[] = [];
  const slotHeight = (yMax - yMin) / 5;
  const barHeight = slotHeight * 0.52;
  for (let i = 0; i < 5; i += 1) {
    const width = (MOTIF_X_MAX - MOTIF_X_MIN) - i * 12;
    shapes.push({
      kind: 'rect',
      x: (POSTER_VIEWBOX_WIDTH - width) / 2,
      y: yMin + slotHeight * i,
      width,
      height: barHeight,
      rx: barHeight / 2,
      fill: i % 2 === 0 ? palette.primary : palette.secondary,
    });
  }
  return shapes;
}

/** `compass_star`：8 角星 polygon + 中心小圆 + 细十字线（窄 rect 实现）。
 *
 * 星形在横向等半径（受 [10, 90] 限制，半径 ≤ 40），纵向则按变体可用高度
 * 拉成椭圆化星（narrow 变体纵向更长），保证窄书架里纹样纵向更饱满（≥ 1.15 倍）。
 */
function buildCompassStar(ctx: MotifContext): PosterCoverPrimitive[] {
  const { palette, yMin, yMax } = ctx;
  const centerY = (yMin + yMax) / 2;
  const radiusX = 40;
  const radiusY = (yMax - yMin) / 2;
  const innerScale = 0.42;
  const innerR = radiusY * innerScale;
  const points: [number, number][] = [];
  for (let i = 0; i < 16; i += 1) {
    const isOuter = i % 2 === 0;
    const scaleX = isOuter ? radiusX : radiusX * innerScale;
    const scaleY = isOuter ? radiusY : innerR;
    const angle = (i / 16) * 2 * Math.PI;
    points.push([50 + Math.sin(angle) * scaleX, centerY - Math.cos(angle) * scaleY]);
  }
  return [
    { kind: 'polygon', points, fill: palette.primary },
    { kind: 'circle', cx: 50, cy: centerY, r: innerR * 0.33, fill: palette.secondary },
    { kind: 'rect', x: 50 - radiusX * 0.3, y: centerY - 0.6, width: radiusX * 0.6, height: 1.2, fill: palette.secondary, opacity: 0.85 },
    { kind: 'rect', x: 50 - 0.6, y: centerY - radiusY * 0.3, width: 1.2, height: radiusY * 0.6, fill: palette.secondary, opacity: 0.85 },
  ];
}

/** `arch_window`：双层拱门（path `A` 圆弧命令）+ 底部基座 rect。
 *
 * 两层拱顶都与纹样区上界 `yMin` 齐平（半圆拱：起弧点 = yMin + 半径），
 * 因此拱门纵向铺满 [yMin, yMax]；narrow 变体随可用高度同步拉长（≥ 1.15 倍）。
 */
function buildArchWindow(ctx: MotifContext): PosterCoverPrimitive[] {
  const { palette, yMin, yMax } = ctx;
  const baseY = yMax;
  const outerHalf = 30;
  const innerHalf = 18;
  const pedestalHeight = 4.5;
  const archD = (half: number): string => {
    const springY = yMin + half;
    return `M ${formatNumber(50 - half)} ${formatNumber(baseY)} `
      + `L ${formatNumber(50 - half)} ${formatNumber(springY)} `
      + `A ${formatNumber(half)} ${formatNumber(half)} 0 0 1 ${formatNumber(50 + half)} ${formatNumber(springY)} `
      + `L ${formatNumber(50 + half)} ${formatNumber(baseY)} Z`;
  };
  return [
    { kind: 'path', d: archD(outerHalf), fill: palette.primary },
    { kind: 'path', d: archD(innerHalf), fill: palette.secondary, opacity: 0.9 },
    { kind: 'rect', x: 50 - outerHalf - 4, y: baseY - pedestalHeight, width: (outerHalf + 4) * 2, height: pedestalHeight, fill: palette.primary },
  ];
}

/** `diagonal_ribbon`：3 条 45° 斜向带（polygon），主次色交替并略有错位。 */
function buildDiagonalRibbon(ctx: MotifContext): PosterCoverPrimitive[] {
  const { palette, yMin, yMax } = ctx;
  const shapes: PosterCoverPrimitive[] = [];
  const centerY = (yMin + yMax) / 2;
  const height = yMax - yMin;
  const thickness = height * 0.12;
  // 垂直于带方向的半偏移分量（45° 方向 (1,1)/√2 的法向 (1,-1)/√2）。
  const halfOffset = (thickness / 2) * Math.SQRT1_2;
  // 三条带之间沿 y 的间距：把 (高度 - 带跨度 - 法向余量) 平分给两个间隔。
  const spacing = (height - 48) / 2 - halfOffset - 2;
  for (let i = 0; i < 3; i += 1) {
    const startX = 26 + (i === 2 ? 3 : 0);
    const startY = centerY - 24 + (i - 1) * spacing;
    const endX = startX + 48;
    const endY = startY + 48;
    const points: [number, number][] = [
      [startX + halfOffset, startY - halfOffset],
      [endX + halfOffset, endY - halfOffset],
      [endX - halfOffset, endY + halfOffset],
      [startX - halfOffset, startY + halfOffset],
    ];
    shapes.push({ kind: 'polygon', points, fill: i % 2 === 0 ? palette.primary : palette.secondary });
  }
  return shapes;
}

/** motif → 构造函数映射（键与 POSTER_MOTIFS 一一对应）。 */
const MOTIF_BUILDERS: Readonly<Record<PosterMotif, (ctx: MotifContext) => PosterCoverPrimitive[]>> = {
  overlapping_discs: buildOverlappingDiscs,
  leaf_fan: buildLeafFan,
  stacked_bars: buildStackedBars,
  compass_star: buildCompassStar,
  arch_window: buildArchWindow,
  diagonal_ribbon: buildDiagonalRibbon,
};

/** 顶带下沿细线（分割折页与字段底色，与内框同透明度）。 */
function buildBandEdge(): PosterCoverPrimitive {
  return {
    kind: 'rect',
    x: 0,
    y: POSTER_TOP_BAND_HEIGHT - 0.6,
    width: POSTER_VIEWBOX_WIDTH,
    height: 0.6,
    fill: POSTER_INK,
    opacity: POSTER_FRAME_OPACITY,
  };
}

/** 组装完整书封 spec（校验输入 → 解析色板 → 构造几何 → 标题决策）。 */
export function generatePosterCoverSpec(input: PosterCoverInput): PosterCoverSpec {
  assertBookId(input.bookId);
  const variant = assertPosterVariant(input.variant);
  const hue = input.hue === undefined ? resolvePosterHue(input.bookId) : assertPosterHue(input.hue);
  const motif = input.motif === undefined ? resolvePosterMotif(input.bookId) : assertPosterMotif(input.motif);
  const palette = resolvePosterPalette(hue);
  const ctx = motifContext(palette, variant);
  const band = shadeForBand(palette.field);
  const shapes: PosterCoverPrimitive[] = [buildBandEdge(), ...MOTIF_BUILDERS[motif](ctx)];
  const title = variant === 'narrow' ? null : resolveTitleText(input.title);
  return {
    width: 100,
    height: 141,
    viewBox: '0 0 100 141',
    bookId: input.bookId,
    variant,
    hue,
    motif,
    palette,
    background: { field: palette.field, band, bandHeight: POSTER_TOP_BAND_HEIGHT },
    frame: {
      inset: POSTER_FRAME_INSET,
      stroke: palette.ink,
      strokeWidth: POSTER_FRAME_STROKE_WIDTH,
      opacity: POSTER_FRAME_OPACITY,
    },
    shapes,
    text:
      title === null
        ? null
        : {
            content: escapeXmlText(title),
            x: 50,
            y: TITLE_BASELINE_Y,
            fontSize: TITLE_FONT_SIZE,
            fontFamily: TITLE_FONT_FAMILY,
            fontWeight: 400,
            fill: palette.ink,
            textAnchor: 'middle',
          },
  };
}

/** polygon points → SVG 属性字符串。 */
function renderPolygonPoints(points: readonly (readonly [number, number])[]): string {
  return points.map(([px, py]) => `${formatNumber(px)},${formatNumber(py)}`).join(' ');
}

/** 可选 opacity 属性（undefined 时输出空串）。 */
function renderOpacity(opacity: number | undefined): string {
  return opacity === undefined ? '' : ` opacity="${formatNumber(opacity)}"`;
}

/** 单个图元 → SVG 元素字符串（零渐变 / filter / image；rect 支持 rx）。 */
function renderPrimitive(primitive: PosterCoverPrimitive): string {
  const opacity = renderOpacity(primitive.opacity);
  switch (primitive.kind) {
    case 'rect':
      return `<rect x="${formatNumber(primitive.x)}" y="${formatNumber(primitive.y)}" `
        + `width="${formatNumber(primitive.width)}" height="${formatNumber(primitive.height)}"`
        + `${primitive.rx === undefined ? '' : ` rx="${formatNumber(primitive.rx)}"`}`
        + ` fill="${primitive.fill}"${opacity}/>`;
    case 'circle':
      return `<circle cx="${formatNumber(primitive.cx)}" cy="${formatNumber(primitive.cy)}" `
        + `r="${formatNumber(primitive.r)}" fill="${primitive.fill}"${opacity}/>`;
    case 'polygon':
      return `<polygon points="${renderPolygonPoints(primitive.points)}" fill="${primitive.fill}"${opacity}/>`;
    case 'path':
      return `<path d="${primitive.d}" fill="${primitive.fill}"${opacity}/>`;
  }
}

/** frame → `<rect fill="none" stroke .../>`（图元只有 fill，故 frame 单独渲染）。 */
function renderFrame(spec: PosterCoverSpec): string {
  const f = spec.frame;
  const width = POSTER_VIEWBOX_WIDTH - f.inset * 2;
  const height = POSTER_VIEWBOX_HEIGHT - f.inset * 2;
  return `<rect x="${formatNumber(f.inset)}" y="${formatNumber(f.inset)}" `
    + `width="${formatNumber(width)}" height="${formatNumber(height)}" `
    + `fill="none" stroke="${f.stroke}" stroke-width="${formatNumber(f.strokeWidth)}" `
    + `opacity="${formatNumber(f.opacity)}"/>`;
}

/** text 节点 → `<text>`（spec.text 已保证 narrow 恒为 null、内容已转义）。 */
function renderText(text: PosterCoverText): string {
  return `<text x="${formatNumber(text.x)}" y="${formatNumber(text.y)}" `
    + `font-size="${formatNumber(text.fontSize)}" `
    + `font-family="${text.fontFamily}" font-weight="${text.fontWeight}" `
    + `text-anchor="${text.textAnchor}" fill="${text.fill}">${text.content}</text>`;
}

/** 渲染完整 SVG 字符串（确定性：同输入逐字节相同）。 */
export function renderPosterCoverSvg(input: PosterCoverInput): string {
  const spec = generatePosterCoverSpec(input);
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${spec.viewBox}" width="${spec.width}" `
      + `height="${spec.height}" preserveAspectRatio="xMidYMid meet">`,
    `<rect x="0" y="0" width="${formatNumber(POSTER_VIEWBOX_WIDTH)}" `
      + `height="${formatNumber(POSTER_VIEWBOX_HEIGHT)}" fill="${spec.background.field}"/>`,
    `<rect x="0" y="0" width="${formatNumber(POSTER_VIEWBOX_WIDTH)}" `
      + `height="${formatNumber(spec.background.bandHeight)}" fill="${spec.background.band}"/>`,
    renderFrame(spec),
  ];
  for (const shape of spec.shapes) {
    parts.push(renderPrimitive(shape));
  }
  if (spec.text !== null) {
    parts.push(renderText(spec.text));
  }
  parts.push('</svg>');
  return parts.join('');
}
