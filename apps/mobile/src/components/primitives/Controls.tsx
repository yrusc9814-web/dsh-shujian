/**
 * 控件原语（KeyCapsule / QuietCapsule / TextLink / RoundKey / Chip / CheckRing / Portrait）。
 *
 * 所有可点元素热区 ≥ 48×48dp（视觉高度不足时内置 hitSlop 与 minWidth 兜底）；
 * 胶囊 / 圆形严格用 radii.full；颜色只取自 theme colors；图标只用 lucide-react-native。
 */
import type { ReactElement } from 'react';
import { Pressable, View } from 'react-native';
import type { PressableStateCallbackType, StyleProp, TextStyle, ViewStyle } from 'react-native';
import type { LucideIcon } from 'lucide-react-native';
import { Check } from 'lucide-react-native';

import { computeContrastRatio } from '@glint/core';
import type { PosterHue } from '@glint/core';

import { colors, layout, radii } from '../../theme';
import { SansText, SerifText } from '../../theme';

const HIT_SLOP_8 = { top: 8, bottom: 8, left: 8, right: 8 } as const;
const HIT_SLOP_12 = { top: 12, bottom: 12, left: 12, right: 12 } as const;
const HIT_SLOP_TEXT_LINK = { top: 15, bottom: 15, left: 12, right: 12 } as const;

/** 按压时降到 0.85 不透明度的统一样式回调。 */
function pressedStyle(opacity: number) {
  return ({ pressed }: PressableStateCallbackType): StyleProp<ViewStyle> => ({
    opacity: pressed ? opacity : 1,
  });
}

/** KeyCapsule 的 props。 */
export interface KeyCapsuleProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly surface?: 'paper' | 'felt';
  readonly size?: 'big' | 'small';
  readonly disabled?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly accessibilityLabel?: string;
}

/** 主操作胶囊键：paper 为钥匙色白字，felt 为反转纯白底墨字；严格 radii.full。 */
export function KeyCapsule({
  label,
  onPress,
  surface = 'paper',
  size = 'big',
  disabled = false,
  style,
  accessibilityLabel,
}: KeyCapsuleProps): ReactElement {
  const big = size === 'big';
  const felt = surface === 'felt';
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      style={(state) => [
        {
          borderRadius: radii.full,
          backgroundColor: felt ? colors.sheet : colors.key,
          opacity: disabled ? 0.5 : 1,
          alignItems: 'center',
          justifyContent: 'center',
        },
        big
          ? {
              alignSelf: 'stretch',
              height: felt ? layout.keyCapsuleFeltHeight : layout.keyCapsuleHeight,
            }
          : {
              height: layout.smallCapsuleHeight,
              paddingHorizontal: 17,
              minWidth: 48,
            },
        pressedStyle(0.85)(state),
        style,
      ]}
      hitSlop={big ? undefined : HIT_SLOP_8}
    >
      <SansText
        style={{
          fontSize: big ? 15 : 13,
          lineHeight: big ? 19 : 17,
          fontWeight: '600',
          color: felt ? colors.ink : colors.sheet,
        }}
      >
        {label}
      </SansText>
    </Pressable>
  );
}

/** QuietCapsule 的 props。 */
export interface QuietCapsuleProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly surface?: 'paper' | 'felt';
  readonly size?: 'big' | 'small';
  readonly disabled?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly accessibilityLabel?: string;
}

/** 次要胶囊键：paper 暖米底墨字，felt 台呢 chip 底，零描边零彩色。 */
export function QuietCapsule({
  label,
  onPress,
  surface = 'paper',
  size = 'big',
  disabled = false,
  style,
  accessibilityLabel,
}: QuietCapsuleProps): ReactElement {
  const big = size === 'big';
  const felt = surface === 'felt';
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      style={(state) => [
        {
          borderRadius: radii.full,
          backgroundColor: felt ? colors.baizeChip : colors.wash,
          opacity: disabled ? 0.5 : 1,
          alignItems: 'center',
          justifyContent: 'center',
        },
        big
          ? {
              alignSelf: 'stretch',
              height: felt ? layout.keyCapsuleFeltHeight : layout.keyCapsuleHeight,
            }
          : {
              height: layout.smallCapsuleHeight,
              paddingHorizontal: 17,
              minWidth: 48,
            },
        pressedStyle(0.85)(state),
        style,
      ]}
      hitSlop={big ? undefined : HIT_SLOP_8}
    >
      <SansText
        style={{
          fontSize: big ? 15 : 13,
          lineHeight: big ? 19 : 17,
          fontWeight: felt ? '500' : '600',
          color: felt ? colors.baizeChipText : colors.ink,
        }}
      >
        {label}
      </SansText>
    </Pressable>
  );
}

/** TextLink 的 props。 */
export interface TextLinkProps {
  readonly label: string;
  readonly onPress: () => void;
  readonly surface?: 'paper' | 'felt';
  readonly style?: StyleProp<TextStyle>;
  readonly accessibilityLabel?: string;
}

/** 文字链接：paper 用 link 色 13/500，felt 用 onBaize2 13.5/500；热区补到 48。 */
export function TextLink({
  label,
  onPress,
  surface = 'paper',
  style,
  accessibilityLabel,
}: TextLinkProps): ReactElement {
  const felt = surface === 'felt';
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="link"
      accessibilityLabel={accessibilityLabel}
      hitSlop={HIT_SLOP_TEXT_LINK}
      style={pressedStyle(0.7)}
    >
      <SansText
        suppressHighlighting
        variant={felt ? undefined : 'link'}
        style={[
          felt
            ? { fontSize: 13.5, lineHeight: 18, fontWeight: '500', color: colors.onBaize2 }
            : { color: colors.link },
          style,
        ]}
      >
        {label}
      </SansText>
    </Pressable>
  );
}

/** RoundKey 的 props。 */
export interface RoundKeyProps {
  readonly icon: LucideIcon;
  readonly onPress: () => void;
  readonly accessibilityLabel: string;
  readonly surface?: 'paper' | 'felt';
  readonly size?: number;
  /** 紧凑布局：视觉圆与热区盒同为 size，缺口用 hitSlop 补足 48dp；默认 false 保持既有调用不变。 */
  readonly compactLayout?: boolean;
}

/** 圆形图标键：40dp 视觉圆放在 48dp 热区里，按压只降透明度。 */
export function RoundKey({
  icon,
  onPress,
  accessibilityLabel,
  surface = 'paper',
  size = 40,
  compactLayout = false,
}: RoundKeyProps): ReactElement {
  const IconGlyph = icon;
  const felt = surface === 'felt';
  const slop = Math.max(0, Math.ceil((layout.minTouchTarget - size) / 2));
  const glyphSize = size <= 32 ? 14 : 16;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={compactLayout && slop > 0 ? { top: slop, bottom: slop, left: slop, right: slop } : undefined}
      style={(state) => [
        {
          width: compactLayout ? size : layout.minTouchTarget,
          height: compactLayout ? size : layout.minTouchTarget,
          alignItems: 'center',
          justifyContent: 'center',
        },
        pressedStyle(0.85)(state),
      ]}
    >
      <View
        style={{
          width: size,
          height: size,
          borderRadius: radii.full,
          backgroundColor: felt ? colors.baizeChip : colors.wash,
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <IconGlyph size={glyphSize} strokeWidth={1.8} color={felt ? colors.sheet : colors.ink} />
      </View>
    </Pressable>
  );
}

/** Chip 的 props：无 onPress 时渲染为普通 View。 */
export interface ChipProps {
  readonly label: string;
  readonly onPress?: () => void;
  readonly selected?: boolean;
  readonly surface?: 'paper' | 'felt';
  readonly style?: StyleProp<ViewStyle>;
  /** 文案右侧渲染 7pt 实心下拉小三角（默认 false，保持既有调用视觉不变）。 */
  readonly showDropdownIndicator?: boolean;
  /** 文案单行尾部省略（默认 false，保持既有调用不变）。 */
  readonly singleLine?: boolean;
}

/** 32dp 高胶囊 Chip：选中态按 surface 反转配色；热区 hitSlop 8 补到 48。 */
export function Chip({
  label,
  onPress,
  selected = false,
  surface = 'paper',
  style,
  showDropdownIndicator = false,
  singleLine = false,
}: ChipProps): ReactElement {
  const felt = surface === 'felt';
  const backgroundColor = felt
    ? selected
      ? colors.sheet
      : colors.baizeChip
    : selected
      ? colors.sheet
      : colors.wash;
  const textColor = felt
    ? selected
      ? colors.ink
      : colors.baizeChipText
    : selected
      ? colors.ink
      : colors.ink2;
  const content = (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        columnGap: 5,
        maxWidth: '100%',
      }}
    >
      <SansText
        numberOfLines={singleLine ? 1 : undefined}
        ellipsizeMode={singleLine ? 'tail' : undefined}
        style={{
          fontSize: 13,
          lineHeight: 17,
          fontWeight: '500',
          color: textColor,
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {label}
      </SansText>
      {showDropdownIndicator ? (
        <View
          style={{
            width: 0,
            height: 0,
            borderLeftWidth: 3.5,
            borderRightWidth: 3.5,
            borderTopWidth: 5,
            borderLeftColor: 'transparent',
            borderRightColor: 'transparent',
            borderTopColor: textColor,
          }}
        />
      ) : null}
    </View>
  );
  if (onPress === undefined) {
    return (
      <View
        style={[
          {
            height: layout.smallCapsuleHeight,
            borderRadius: radii.full,
            backgroundColor,
            paddingHorizontal: 14,
            alignItems: 'center',
            justifyContent: 'center',
            minWidth: 48,
          },
          selected && !felt
            ? { borderWidth: 1.2, borderColor: colors.ink }
            : null,
          style,
        ]}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      hitSlop={HIT_SLOP_8}
      style={(state) => [
        {
          height: layout.smallCapsuleHeight,
          borderRadius: radii.full,
          backgroundColor,
          paddingHorizontal: 14,
          alignItems: 'center',
          justifyContent: 'center',
          minWidth: 48,
        },
        selected && !felt ? { borderWidth: 1.2, borderColor: colors.ink } : null,
        pressedStyle(0.85)(state),
        style,
      ]}
    >
      {content}
    </Pressable>
  );
}

/** CheckRing 的 props：不可点时渲染为普通 View。 */
export interface CheckRingProps {
  readonly checked: boolean;
  readonly onPress?: () => void;
  readonly accessibilityLabel: string;
  readonly disabled?: boolean;
}

/** 24dp 勾环：未完成透明底描边，完成后 done 实底白勾。 */
export function CheckRing({
  checked,
  onPress,
  accessibilityLabel,
  disabled = false,
}: CheckRingProps): ReactElement {
  const ringStyle: ViewStyle = checked
    ? { backgroundColor: colors.done, borderWidth: 0 }
    : { backgroundColor: 'transparent', borderWidth: 1.5, borderColor: colors.ink3 };
  if (onPress === undefined || disabled) {
    return (
      <View
        accessibilityRole="checkbox"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ checked, disabled }}
        style={[
          {
            width: 24,
            height: 24,
            borderRadius: radii.full,
            alignItems: 'center',
            justifyContent: 'center',
          },
          ringStyle,
        ]}
      >
        {checked ? <Check size={13} strokeWidth={2} color={colors.sheet} /> : null}
      </View>
    );
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="checkbox"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked, disabled }}
      hitSlop={HIT_SLOP_12}
      style={(state) => [
        {
          width: 24,
          height: 24,
          borderRadius: radii.full,
          alignItems: 'center',
          justifyContent: 'center',
        },
        ringStyle,
        pressedStyle(0.85)(state),
      ]}
    >
      {checked ? <Check size={13} strokeWidth={2} color={colors.sheet} /> : null}
    </Pressable>
  );
}

/** Portrait 的 props：默认 44，也支持 26 的小头像。 */
export interface PortraitProps {
  readonly name: string;
  readonly hue: PosterHue;
  readonly size?: number;
  readonly style?: StyleProp<ViewStyle>;
}

/** 圆形人物头像：poster hue 底 + 单字衬线首字，字色按 WCAG 对比度取白或墨色。 */
export function Portrait({ name, hue, size = 44, style }: PortraitProps): ReactElement {
  const background = colors.poster[hue];
  const contrastWhite = computeContrastRatio(background, colors.sheet);
  const contrastInk = computeContrastRatio(background, colors.ink);
  const glyphColor = contrastInk > contrastWhite ? colors.ink : colors.sheet;
  const firstGlyph = Array.from(name.trim())[0] ?? '书';
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no"
      style={[
        {
          width: size,
          height: size,
          borderRadius: radii.full,
          backgroundColor: background,
          alignItems: 'center',
          justifyContent: 'center',
        },
        style,
      ]}
    >
      <SerifText
        style={{ fontSize: size * 0.42, lineHeight: Math.round(size * 0.52), color: glyphColor }}
      >
        {firstGlyph}
      </SerifText>
    </View>
  );
}
