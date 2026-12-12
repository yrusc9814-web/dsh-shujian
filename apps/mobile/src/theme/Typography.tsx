/**
 * 衬线 / 无衬线排印封装（VAN-234 / DESIGN.md PO-1）。
 *
 * 两条铁律：
 * 1. 衬线只有 Regular 一个字重，且永不斜体。`<SerifText>` 在**类型层**封死
 *    `fontWeight` / `fontFamily` / `fontStyle`，运行时再用 `SERIF_LOCK` 兜底，
 *    即使 JS 侧绕过类型也绝不触发 Android 的合成粗体 / 斜体。
 * 2. 无衬线完全沿用 Android 系统默认字体，**不写死任何 fontFamily**
 *    （不出现任何具体无衬线字体名、厂商定制字体名或系统字体别名），
 *    保证 100% 零缺字并跟随系统字体设置。
 *
 * 业务代码只允许通过 `<SerifText>` / `<SansText>` 排字，禁止自行书写衬线 `fontFamily`。
 */
import { forwardRef } from 'react';
import { Text } from 'react-native';
import type { StyleProp, TextProps, TextStyle } from 'react-native';

import { SERIF_FONT_FAMILY, typography } from './tokens';

/**
 * 衬线样式：从 `TextStyle` 中摘掉字重 / 字体族 / 斜体，再以 `never` 显式钉死。
 *
 * 为什么不是简单 `Omit`：只 Omit 的话，多出来的 `fontWeight` 只会触发「多余属性」检查，
 * 通过变量或 `StyleSheet.create` 间接传入就可能漏网；写成 `?: never` 后，
 * 任何来源的 `fontWeight: 'bold'`（含 `'600'`、数字 `600`、乃至 `'normal'`）都无法赋给它。
 */
export type SerifTextStyle = Omit<TextStyle, 'fontWeight' | 'fontFamily' | 'fontStyle'> & {
  readonly fontWeight?: never;
  readonly fontFamily?: never;
  readonly fontStyle?: never;
};

/**
 * 衬线角色：从 `typography` 里按 `fontRole: 'serif'` 派生，
 * 避免把字号 / 角色名重复写第二遍。
 */
export type SerifVariant = {
  [K in keyof typeof typography]: (typeof typography)[K] extends { fontRole: 'serif' } ? K : never;
}[keyof typeof typography];

/** 无衬线角色：同样从 `typography` 按 `fontRole: 'sans'` 派生。 */
export type SansVariant = {
  [K in keyof typeof typography]: (typeof typography)[K] extends { fontRole: 'sans' } ? K : never;
}[keyof typeof typography];

/**
 * 衬线角色样式表：只带字号 / 行高，**绝不包含 fontFamily / fontWeight / fontStyle**。
 *
 * 类型直接标成 `SerifTextStyle`，让「样式表里混进字重」在编译期就失败。
 */
const serifVariantStyles: Readonly<Record<SerifVariant, SerifTextStyle>> = {
  sectionHead: {
    fontSize: typography.sectionHead.fontSize,
    lineHeight: typography.sectionHead.lineHeight,
  },
  factFigure: {
    fontSize: typography.factFigure.fontSize,
    lineHeight: typography.factFigure.lineHeight,
  },
  name: {
    fontSize: typography.name.fontSize,
    lineHeight: typography.name.lineHeight,
  },
  shelfTitle: {
    fontSize: typography.shelfTitle.fontSize,
    lineHeight: typography.shelfTitle.lineHeight,
  },
};

/**
 * 无衬线角色样式表：字号 / 行高 / 字重 / 字距全部取自 `typography`。
 *
 * 不设 `fontFamily`——沿用 Android 系统默认无衬线字体（PO-1）。
 */
const sansVariantStyles: Readonly<Record<SansVariant, TextStyle>> = {
  barTitle: {
    fontSize: typography.barTitle.fontSize,
    lineHeight: typography.barTitle.lineHeight,
    fontWeight: typography.barTitle.fontWeight,
  },
  body: {
    fontSize: typography.body.fontSize,
    lineHeight: typography.body.lineHeight,
    fontWeight: typography.body.fontWeight,
  },
  byline: {
    fontSize: typography.byline.fontSize,
    lineHeight: typography.byline.lineHeight,
  },
  action: {
    fontSize: typography.action.fontSize,
    lineHeight: typography.action.lineHeight,
  },
  link: {
    fontSize: typography.link.fontSize,
    lineHeight: typography.link.lineHeight,
    fontWeight: typography.link.fontWeight,
  },
  meta: {
    fontSize: typography.meta.fontSize,
    lineHeight: typography.meta.lineHeight,
    fontWeight: typography.meta.fontWeight,
  },
  caption: {
    fontSize: typography.caption.fontSize,
    lineHeight: typography.caption.lineHeight,
  },
  eyebrow: {
    fontSize: typography.eyebrow.fontSize,
    lineHeight: typography.eyebrow.lineHeight,
    fontWeight: typography.eyebrow.fontWeight,
    letterSpacing: typography.eyebrow.letterSpacing,
  },
  tabLabel: {
    fontSize: typography.tabLabel.fontSize,
    lineHeight: typography.tabLabel.lineHeight,
  },
};

/**
 * 运行时双保险：固定放在 style 数组**最后一位**。
 *
 * 类型层已经封死字重 / 字体族 / 斜体，但 `as any`、模块补丁或原生层默认值仍可能
 * 让 Android 去合成粗体 / 斜体；这里显式写回 Regular + 正体，任何覆盖都失效。
 */
const SERIF_LOCK = {
  fontFamily: SERIF_FONT_FAMILY,
  fontWeight: 'normal',
  fontStyle: 'normal',
} as const;

/** `<SerifText>` 的 props：`style` 换成衬线专用样式，另加可选角色。 */
export interface SerifTextProps extends Omit<TextProps, 'style'> {
  readonly style?: StyleProp<SerifTextStyle>;
  readonly variant?: SerifVariant;
}

/**
 * 衬线文字。所有屏幕 / 章节 / 人名 / 数字的「名字」都用它。
 *
 * 样式叠加顺序：角色 → 调用方 style → `SERIF_LOCK`。锁定项永远最后生效。
 */
export const SerifText = forwardRef<Text, SerifTextProps>(function SerifText(
  { style, variant, maxFontSizeMultiplier, ...rest },
  ref,
) {
  return (
    <Text
      {...rest}
      ref={ref}
      maxFontSizeMultiplier={maxFontSizeMultiplier ?? 1.1}
      style={[variant === undefined ? null : serifVariantStyles[variant], style, SERIF_LOCK]}
    />
  );
});

/** `<SansText>` 的 props：标准 `TextProps`，另加可选角色；`style` 不做锁定。 */
export interface SansTextProps extends TextProps {
  readonly variant?: SansVariant;
}

/**
 * 无衬线文字。所有「描述」——署名、计数、日期、按钮标签、说明——都用它。
 *
 * 样式叠加顺序：角色 → 调用方 style，因此调用方可以正常覆盖字号 / 颜色 / 字重。
 */
export const SansText = forwardRef<Text, SansTextProps>(function SansText(
  { style, variant, maxFontSizeMultiplier, ...rest },
  ref,
) {
  return (
    <Text
      {...rest}
      ref={ref}
      maxFontSizeMultiplier={maxFontSizeMultiplier ?? 1.1}
      style={[variant === undefined ? null : sansVariantStyles[variant], style]}
    />
  );
});
