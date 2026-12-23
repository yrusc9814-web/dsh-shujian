/**
 * Baize Folio Token 唯一真源（VAN-234 / DESIGN.md）。
 *
 * 约束（与 DESIGN.md PO-1 ~ PO-4、第 2~8 节一致）：
 * - 颜色 / 圆角 / 间距 / 布局 / 字阶只允许在本文件定义；业务代码禁止硬编码十六进制色值。
 * - `poster` 是「仅限内容」的海报色：书封、插画、头像等色块，绝不用于按钮 / 标签 / 图标 / 文字 / 卡片背景。
 * - `readerPaperThemes` 是轻阅读器的局部护眼纸色：只允许轻阅读器页面引用，禁止其他页面引用；
 *   离开阅读器立即回到 Baize Folio（台呢 #0E3B2C + 白纸）。
 */

/**
 * 衬线字体在 expo-font 里的注册键。
 *
 * 必须与 `apps/mobile/app/_layout.tsx` 里 `useFonts` 的 key 逐字一致；
 * 运行期字体文件是构建期裁剪的 ~3MB 子集
 * `apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf`（GB2312 常用字 ∪ 内置示范书全文字符）。
 */
export const SERIF_FONT_FAMILY = 'GlintSerifSC_400Regular' as const;

/**
 * Baize Folio 全量色板。
 *
 * 分三层：台呢（ground）、纸面（paper）、双界面墨色（indigo 链接 / 近黑实心键）；
 * 另加启动宣纸底与 PO-3 刷题语义色。海报色单独收在 `poster` 里，规则更严。
 */
export const colors = {
  // ---- 台呢层：每屏的地面，永远铺在内容之下 ----
  /** 台呢主色：屏幕背景，状态栏与手势条下方也铺满。 */
  baize: '#0E3B2C',
  /** 更深的台呢：大色盘与台呢上深色 Tab Bar 的填充。 */
  baizeDeep: '#0A2E22',
  /** 提亮的台呢：台呢上的大色盘。 */
  baizeLift: '#15493A',
  /** 台呢上的主文字（白）。 */
  onBaize: '#FFFFFF',
  /** 台呢上的次级文字。 */
  onBaize2: '#A9C4B7',
  /** 台呢上的三级文字（时间、计数、未选中 Tab）。 */
  onBaize3: '#6E9483',
  /** 台呢上的分隔线（白 13%）。 */
  baizeHairline: 'rgba(255,255,255,0.13)',
  /** 台呢上 chip / 圆形键的填充（白 9%）。 */
  baizeChip: 'rgba(255,255,255,0.09)',
  /** 台呢上 chip 的文字。 */
  baizeChipText: '#D3E2DA',
  /** 台呢上 Tab Bar 中间 plus 的描边环（白 28%）。 */
  baizePlusRing: 'rgba(255,255,255,0.28)',

  // ---- 纸面层：白纸与纸上的墨 ----
  /** 纸：整幅 sheet / 自由卡片 / Tab Bar，纯白，不用米白或灰。 */
  sheet: '#FFFFFF',
  /** 纸内的小水洼（日期块、输入框、静默胶囊），绝不整页或整卡铺底。 */
  wash: '#F4F2EC',
  /** 纸上的 1pt 分隔线，也是 Tab Bar plus 的环。 */
  hairline: '#E9E7E1',
  /** 墨：衬线标题、人名、数字、图标。 */
  ink: '#17171A',
  /** 次级墨：署名、正文、说明。 */
  ink2: '#5E6064',
  /** 三级墨：时间、计数、eyebrow、未选中 Tab。 */
  ink3: '#9A9CA1',
  /** 书封外沿 0.5dp 细边（黑 10%，DESIGN.md Cover Tile）；只做书封轮廓，不做纸面描边。 */
  coverEdge: 'rgba(0,0,0,0.10)',

  // ---- 双界面墨色：界面只拥有这两种有彩色 ----
  /** indigo：只用于文字链接与未读点，绝不做按钮 / chip / 条 / 图标的填充；台呢上不可用。 */
  link: '#3B36D9',
  /** 近黑：每屏唯一实心胶囊键的填充；台呢上反转为白底墨字。 */
  key: '#1B1B1F',

  // ---- 启动宣纸底（图标 / Splash 背景）----
  /** 宣纸底：图标与 SplashScreen 背景色。 */
  splashPaper: '#F7F4EC',

  // ---- 刷题 / 数据语义（PO-3）----
  /** 已完成 / 进度：勾环、进度线、数据条的填充；不用亮绿。 */
  done: '#0E3B2C',
  /** 选对选项的极淡高亮底（不算实心键）。 */
  correctOptionTint: '#EAF3EE',
  /** 选错 / 逾期：锈橙，只做 13.5pt 文字与描边，禁止红色大面积填色。 */
  warning: '#C9500F',

  // ---- 海报色：仅限内容 ----
  /**
   * 海报色（11 键，与 `packages/core/src/poster/palette.ts` 的 `POSTER_HUES` 逐字对齐）。
   *
   * 绝不用于按钮 / 标签 / 图标 / 文字 / 卡片背景；只做书封、插画、头像的平面色块。
   */
  poster: {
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
  },
} as const;

/**
 * 轻阅读器三档护眼纸色（DESIGN.md PO-2）。
 *
 * 只允许轻阅读器页面引用，禁止其他页面引用；离开阅读器立即回到 Baize Folio
 * （台呢 #0E3B2C + 白纸），这三档纸色绝不进入全局主题。
 * 夜读的正文是浅米 `#EAE4D7`，`ink2` / `link` 统一用 `#A9C4B7`（不新增颜色），
 * 正文与纸底对比度 ≥ 4.5:1。
 * `evidenceInk` 专供「原书依据」高亮字色：暖纸 / 白纸上的水洼底与夜读 8% 暖色
 * 高亮底上对比度均 ≥ 4.5:1（橙色竖线仍用 `colors.warning`，不随本字段变化）。
 */
export const readerPaperThemes = {
  white: {
    key: 'white',
    paper: '#FFFFFF',
    ink: '#17171A',
    ink2: '#5E6064',
    link: '#3B36D9',
    hairline: '#E9E7E1',
    evidenceInk: '#A8430B',
    barStyle: 'dark',
  },
  warm: {
    key: 'warm',
    paper: '#F5F0E4',
    ink: '#17171A',
    ink2: '#5E6064',
    link: '#3B36D9',
    hairline: '#E4DCCB',
    evidenceInk: '#A8430B',
    barStyle: 'dark',
  },
  night: {
    key: 'night',
    paper: '#10201A',
    ink: '#EAE4D7',
    ink2: '#A9C4B7',
    link: '#A9C4B7',
    hairline: 'rgba(234,228,215,0.18)',
    evidenceInk: '#F6C177',
    barStyle: 'light',
  },
} as const;

export type ReaderPaperKey = keyof typeof readerPaperThemes;
export type ReaderPaperTheme = (typeof readerPaperThemes)[ReaderPaperKey];

/**
 * 圆角刻度（DESIGN.md 第 5 节）。
 *
 * 没有 14–16dp 的「圆角矩形按钮」，也没有直角卡片；按钮 / chip / 键 / 头像一律胶囊或圆形（`full`）。
 */
export const radii = {
  /** 数据条。 */
  bar: 4,
  /** 书封（默认值，实际按宽度插值）。 */
  cover: 6,
  /** 纸内水洼：日期块、图标块、输入框的兄弟刻度。 */
  well: 10,
  /** 纸内插画。 */
  picture: 12,
  /** 输入框。 */
  input: 12,
  /** 自由卡片。 */
  card: 18,
  /** Sheet 顶部圆角。 */
  sheet: 28,
  /** 胶囊 / 圆形（按钮、chip、键、头像）。 */
  full: 9999,
} as const;

/**
 * 封面圆角：DESIGN.md 规定「封面圆角 ≈ 宽度的 5.5%，钳制在 5–8dp」。
 * 书封是 1 : 1.41 的竖版海报，圆角随宽度线性变化但绝不越界。
 */
export function resolveCoverRadius(width: number): number {
  return Math.min(8, Math.max(5, width * 0.055));
}

/** 间距刻度：2pt 步进（DESIGN.md 第 5 节 Spacing System）。 */
export const spacing = {
  s2: 2,
  s4: 4,
  s6: 6,
  s8: 8,
  s10: 10,
  s12: 12,
  s14: 14,
  s16: 16,
  s18: 18,
  s20: 20,
  s22: 22,
  s24: 24,
  s26: 26,
  s32: 32,
} as const;

/** 间距刻度的数组形态（供 `.map` / 步进器使用），顺序与 `spacing` 的键一致。 */
export const SPACING_STEPS = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 32] as const;

/** 固定布局尺寸（dp；DESIGN.md 的 pt 与 Android dp 1:1）。 */
export const layout = {
  /** 所有可点元素的最小触控热区。 */
  minTouchTarget: 48,
  /** Tab Bar 本体高度（不含底部安全区）。 */
  tabBarHeight: 58,
  /** 纸上的大实心键（Key Capsule）高度。 */
  keyCapsuleHeight: 48,
  /** 台呢上的大实心键高度（比纸上高 2dp）。 */
  keyCapsuleFeltHeight: 50,
  /** 小键 / chip 的高度。 */
  smallCapsuleHeight: 32,
  /** 输入框高度。 */
  inputHeight: 48,
  /** 书封纵横比（1 : 1.41）。 */
  coverAspectRatio: 1.41,
  /** Inset Cover 的纯白外边宽度（DESIGN.md §6「Laid on top」）。 */
  insetRimWidth: 2.5,
} as const;

/**
 * Inset Cover 唯一允许的投影（DESIGN.md §6「Laid on top」）。
 *
 * 纸与卡片永远零阴影；`rgba(0,0,0,0.22) 0 5 10` 只属于两处「物理压在别的东西上」的小物件：
 * Inset Cover（本常量）与可选的 Floating Button。业务代码不得另写投影色值，
 * 也不得把本常量用于 sheet / card / tab bar / 胶囊键。
 *
 * 同时给出 `elevation`，保证 Android（targetSdk 36）上投影真实可见；
 * 10 与 shadowRadius 同值，避免两端明暗差异过大。
 */
export const insetCoverShadow = {
  shadowColor: '#000000',
  shadowOffset: { width: 0, height: 5 },
  shadowOpacity: 0.22,
  shadowRadius: 10,
  elevation: 10,
} as const;

/**
 * 固定字阶（不随屏宽变化，响应式只作用于 `resolveResponsiveTypography` 的 5 个展示角色）。
 *
 * 每条都带 `fontRole`，`SerifText` / `SansText` 的变体联合类型从这里派生，避免数字重复。
 * 衬线只有 Regular 一个字重，层级只靠字号与颜色表达，因此 serif 条目没有 fontWeight / letterSpacing。
 */
export const typography = {
  // ---- Serif：命名（屏幕、章节、人名、数字）----
  sectionHead: { fontRole: 'serif', fontSize: 19, lineHeight: 24 },
  factFigure: { fontRole: 'serif', fontSize: 19, lineHeight: 24 },
  name: { fontRole: 'serif', fontSize: 16, lineHeight: 21 },
  shelfTitle: { fontRole: 'serif', fontSize: 13, lineHeight: 17 },

  // ---- Sans：描述（说明、署名、动作、链接、元信息）----
  barTitle: { fontRole: 'sans', fontSize: 15.5, lineHeight: 20, fontWeight: '600' },
  body: { fontRole: 'sans', fontSize: 13.5, lineHeight: 20, fontWeight: '400' },
  byline: { fontRole: 'sans', fontSize: 13.5, lineHeight: 18 },
  action: { fontRole: 'sans', fontSize: 13, lineHeight: 17 },
  link: { fontRole: 'sans', fontSize: 13, lineHeight: 17, fontWeight: '500' },
  meta: { fontRole: 'sans', fontSize: 12, lineHeight: 17, fontWeight: '400' },
  caption: { fontRole: 'sans', fontSize: 11, lineHeight: 15 },
  eyebrow: { fontRole: 'sans', fontSize: 10.5, lineHeight: 13, fontWeight: '600', letterSpacing: 1.0 },
  tabLabel: { fontRole: 'sans', fontSize: 10, lineHeight: 13 },
} as const;

/** 响应式字阶档位：`> 402` 为 wide，`375..402` 为 regular，`< 375` 为 narrow。 */
export type TypeTier = 'wide' | 'regular' | 'narrow';

/** 单条字阶：字号 + 行高（dp）。 */
export interface TypeStep {
  readonly fontSize: number;
  readonly lineHeight: number;
}

/** 响应式展示字阶：随屏宽换档的 5 个展示角色 + 命中档位与输入宽度。 */
export interface ResponsiveTypography {
  readonly tier: TypeTier;
  readonly width: number;
  readonly welcome: TypeStep;
  readonly screenTitle: TypeStep;
  readonly feltFigure: TypeStep;
  readonly cardTitle: TypeStep;
  readonly headline: TypeStep;
}

/** 档位边界：`> 402` wide；`375 <= width <= 402` regular；`< 375` narrow。 */
const REGULAR_MAX_WIDTH = 402;
const REGULAR_MIN_WIDTH = 375;

/**
 * 校验并解析档位。
 *
 * 非法输入（NaN / Infinity / 非正数）快速失败抛 `RangeError`（本模块选择「抛错」而非静默回退，
 * 以便真机宽度取错时在开发期立刻暴露）；档位阈值取闭区间边界，`375` 与 `402` 都归 regular。
 */
function resolveTypeTier(windowWidth: number): TypeTier {
  if (!Number.isFinite(windowWidth) || windowWidth <= 0) {
    throw new RangeError(`windowWidth 必须是有限正数（dp），收到：${String(windowWidth)}`);
  }
  if (windowWidth > REGULAR_MAX_WIDTH) {
    return 'wide';
  }
  if (windowWidth >= REGULAR_MIN_WIDTH) {
    return 'regular';
  }
  return 'narrow';
}

interface ResponsiveTypeSteps {
  readonly welcome: TypeStep;
  readonly screenTitle: TypeStep;
  readonly feltFigure: TypeStep;
  readonly cardTitle: TypeStep;
  readonly headline: TypeStep;
}

/**
 * 硬规格字阶表（DESIGN.md 第 8 节 + 真机 360dp 档）。
 *
 * - wide（> 402，430–440 基准）：42/46 · 34/38 · 40/42 · 28/32 · 24/28
 * - regular（375..402，390–402 基准）：38/42 · 31/35 · 36/38 · 25/29 · 22/26
 * - narrow（< 375，主力测试机 360dp）：34/38 · 26/30 · 28/30 · 22/26 · 20/24
 *
 * 注：DESIGN.md §8 里 375pt 的中间值（44/36/42/30/26）已被 regular 档吸收——
 * 375 落在 regular 区间内，采用 38/31/36/25/22，偏大一档，待真机微调时只改本表。
 */
const RESPONSIVE_TYPE_STEPS: Readonly<Record<TypeTier, ResponsiveTypeSteps>> = {
  wide: {
    welcome: { fontSize: 42, lineHeight: 46 },
    screenTitle: { fontSize: 34, lineHeight: 38 },
    feltFigure: { fontSize: 40, lineHeight: 42 },
    cardTitle: { fontSize: 28, lineHeight: 32 },
    headline: { fontSize: 24, lineHeight: 28 },
  },
  regular: {
    welcome: { fontSize: 38, lineHeight: 42 },
    screenTitle: { fontSize: 31, lineHeight: 35 },
    feltFigure: { fontSize: 36, lineHeight: 38 },
    cardTitle: { fontSize: 25, lineHeight: 29 },
    headline: { fontSize: 22, lineHeight: 26 },
  },
  narrow: {
    welcome: { fontSize: 34, lineHeight: 38 },
    screenTitle: { fontSize: 26, lineHeight: 30 },
    feltFigure: { fontSize: 28, lineHeight: 30 },
    cardTitle: { fontSize: 22, lineHeight: 26 },
    headline: { fontSize: 20, lineHeight: 24 },
  },
};

/**
 * 按窗口宽度解析 5 个展示角色（welcome / screenTitle / feltFigure / cardTitle / headline）。
 * 非法宽度抛 `RangeError`。
 */
export function resolveResponsiveTypography(windowWidth: number): ResponsiveTypography {
  const tier = resolveTypeTier(windowWidth);
  const steps = RESPONSIVE_TYPE_STEPS[tier];
  return {
    tier,
    width: windowWidth,
    welcome: steps.welcome,
    screenTitle: steps.screenTitle,
    feltFigure: steps.feltFigure,
    cardTitle: steps.cardTitle,
    headline: steps.headline,
  };
}

/** 书架固定 4 列（DESIGN.md：四列等距）。 */
const SHELF_COLUMNS = 4;

/** 封面内印刷书名的宽度下限：中文书名在封面宽 < 100dp 时不印，由纹样填满画面。 */
const COVER_TITLE_MIN_WIDTH = 100;

/** 书架布局：4 列封面 + 每列下方书名 / 进度 / 说明。 */
export interface ShelfLayout {
  readonly tier: TypeTier;
  readonly columns: 4;
  readonly edgeInset: number;
  readonly columnGap: number;
  readonly coverWidth: number;
  readonly coverHeight: number;
  readonly coverRadius: number;
  readonly showsCoverTitle: boolean;
}

interface ShelfMetrics {
  readonly edgeInset: number;
  readonly columnGap: number;
}

/**
 * 书架外边距与列间距（DESIGN.md Shelf Item）。
 *
 * - wide：24 / 10 —— 430dp 时封面 `(430 - 48 - 30) / 4 = 88dp`，对齐 88pt 参考值
 * - regular：20 / 12 —— 390dp 时封面 `(390 - 40 - 36) / 4 = 78.5dp`，对齐 78pt 参考值
 * - narrow：20 / 10 —— 360dp 时封面 `(360 - 40 - 30) / 4 = 72.5dp`
 */
const SHELF_METRICS: Readonly<Record<TypeTier, ShelfMetrics>> = {
  wide: { edgeInset: 24, columnGap: 10 },
  regular: { edgeInset: 20, columnGap: 12 },
  narrow: { edgeInset: 20, columnGap: 10 },
};

/**
 * 按窗口宽度解析书架布局。
 *
 * 360dp 推导：`coverWidth = (360 - 20*2 - 10*3) / 4 = (360 - 40 - 30) / 4 = 290 / 4 = 72.5dp`；
 * `72.5 < 100` ⇒ `showsCoverTitle === false`，严格不印封面内文字，由纹样填满画面。
 * 非法宽度抛 `RangeError`（与 `resolveResponsiveTypography` 一致）。
 */
export function resolveShelfLayout(windowWidth: number): ShelfLayout {
  const tier = resolveTypeTier(windowWidth);
  const { edgeInset, columnGap } = SHELF_METRICS[tier];
  const coverWidth = (windowWidth - edgeInset * 2 - columnGap * 3) / SHELF_COLUMNS;
  return {
    tier,
    columns: SHELF_COLUMNS,
    edgeInset,
    columnGap,
    coverWidth,
    coverHeight: coverWidth * layout.coverAspectRatio,
    coverRadius: resolveCoverRadius(coverWidth),
    showsCoverTitle: coverWidth >= COVER_TITLE_MIN_WIDTH,
  };
}
