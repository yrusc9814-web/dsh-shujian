/**
 * 纸面与台呢上的表面 / 小瓷砖 / 标题栏组件。
 *
 * 纸面（FolioSheet / FreeCard）零阴影零描边，分隔只靠 hairline；
 * 胶囊 / 圆形严格用 `radii.full`；所有文字通过 SerifText / SansText 排字。
 */
import type { ReactElement, ReactNode } from 'react';
import { useWindowDimensions } from 'react-native';
import { StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';

import type { LucideIcon } from 'lucide-react-native';

import {
  SansText,
  SerifText,
  colors,
  radii,
  resolveResponsiveTypography,
} from '../../theme';

/** FolioSheet 的 props：padding 决定左右内边距模式，style 放最后便于覆盖 flex。 */
export interface FolioSheetProps {
  readonly children?: ReactNode;
  readonly padding?: 'default' | 'feed';
  /** 顶部圆角关闭：用于 SheetBar 已经占据 sheet 顶端的场景。 */
  readonly flushTop?: boolean;
  /** 底部内边距归零：让内部滚动列表直接延伸到底栏上沿，不留截断白边。 */
  readonly flushBottom?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** 纯白纸面：顶部大圆角、底直角、零阴影零描边。 */
export function FolioSheet({
  children,
  padding = 'default',
  flushTop = false,
  flushBottom = false,
  style,
}: FolioSheetProps): ReactElement {
  return (
    <View
      style={[
        {
          flex: 1,
          backgroundColor: colors.sheet,
          borderTopLeftRadius: flushTop ? 0 : radii.sheet,
          borderTopRightRadius: flushTop ? 0 : radii.sheet,
          paddingTop: 18,
          paddingHorizontal: padding === 'feed' ? 20 : 24,
          paddingBottom: flushBottom ? 0 : 20,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** FreeCard 的 props：style 放最后便于调用方覆盖。 */
export interface FreeCardProps {
  readonly children?: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

/** 悬浮白卡片：大圆角、左右 16 外边距、零阴影零描边。 */
export function FreeCard({ children, style }: FreeCardProps): ReactElement {
  return (
    <View
      style={[
        {
          backgroundColor: colors.sheet,
          borderRadius: radii.card,
          marginHorizontal: 16,
          paddingHorizontal: 20,
          paddingVertical: 18,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/** WashWell 的 props。 */
export interface WashWellProps {
  readonly children?: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

/** 暖米色凹面（well）：仅底色与圆角，无描边。 */
export function WashWell({ children, style }: WashWellProps): ReactElement {
  return (
    <View style={[{ backgroundColor: colors.wash, borderRadius: radii.well }, style]}>
      {children}
    </View>
  );
}

/** DateTile 的 props。 */
export interface DateTileProps {
  readonly weekday: string;
  readonly day: string;
  readonly style?: StyleProp<ViewStyle>;
}

/** 日期瓷砖：46×50 暖米圆角块，上周几、下日期。 */
export function DateTile({ weekday, day, style }: DateTileProps): ReactElement {
  return (
    <View
      style={[
        {
          width: 46,
          height: 50,
          backgroundColor: colors.wash,
          borderRadius: radii.well,
          alignItems: 'center',
          justifyContent: 'center',
        },
        style,
      ]}
    >
      <SansText
        style={{ fontSize: 9.5, lineHeight: 13, fontWeight: '600', color: colors.ink2, letterSpacing: 0.8 }}
      >
        {weekday}
      </SansText>
      <SerifText style={{ fontSize: 19, lineHeight: 23, color: colors.ink }}>{day}</SerifText>
    </View>
  );
}

/** GlyphTile 的 props。 */
export interface GlyphTileProps {
  readonly icon: LucideIcon;
  readonly accessibilityLabel?: string;
  readonly size?: number;
  readonly style?: StyleProp<ViewStyle>;
}

/** 图标瓷砖：默认 44×44 暖米圆角块，图标居中，纯装饰（默认对无障碍隐藏）。 */
export function GlyphTile({ icon, accessibilityLabel, size = 44, style }: GlyphTileProps): ReactElement {
  const IconGlyph = icon;
  const hasLabel = accessibilityLabel !== undefined && accessibilityLabel !== '';
  return (
    <View
      accessibilityLabel={hasLabel ? accessibilityLabel : undefined}
      accessibilityElementsHidden={!hasLabel}
      importantForAccessibility={hasLabel ? 'yes' : 'no'}
      style={[
        {
          width: size,
          height: size,
          backgroundColor: colors.wash,
          borderRadius: radii.well,
          alignItems: 'center',
          justifyContent: 'center',
        },
        style,
      ]}
    >
      <IconGlyph size={20} strokeWidth={1.8} color={colors.ink} />
    </View>
  );
}

/** Hairline 的 props：surface 决定用纸面分隔线还是台呢分隔线。 */
export interface HairlineProps {
  readonly surface?: 'paper' | 'felt';
  readonly style?: StyleProp<ViewStyle>;
}

/** 一条发丝分隔线：唯一允许的纸面分隔方式。 */
export function Hairline({ surface = 'paper', style }: HairlineProps): ReactElement {
  return (
    <View
      style={[
        {
          height: StyleSheet.hairlineWidth,
          backgroundColor: surface === 'felt' ? colors.baizeHairline : colors.hairline,
        },
        style,
      ]}
    />
  );
}

/** SectionHead 的 props：右侧优先 action，其次 count。 */
export interface SectionHeadProps {
  readonly title: string;
  readonly action?: ReactNode;
  readonly count?: string;
  readonly subtitle?: string;
}

/** 纸面章节标题：左衬线大标题，右计数或自定义动作，可选副标题。 */
export function SectionHead({ title, action, count, subtitle }: SectionHeadProps): ReactElement {
  return (
    <View>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <SerifText
          variant="sectionHead"
          numberOfLines={1}
          style={{ flexShrink: 1, color: colors.ink }}
        >
          {title}
        </SerifText>
        <View style={{ marginLeft: 'auto', paddingLeft: 12 }}>
          {action !== undefined ? (
            action
          ) : count !== undefined ? (
            <SansText variant="meta" style={{ color: colors.ink3 }}>
              {count}
            </SansText>
          ) : null}
        </View>
      </View>
      {subtitle === undefined ? null : (
        <SansText variant="meta" style={{ marginTop: 4, color: colors.ink2 }}>
          {subtitle}
        </SansText>
      )}
    </View>
  );
}

/** FeltTitleBlock 的 props：trailing 作为右侧插槽与标题同排。 */
export interface FeltTitleBlockProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly trailing?: ReactNode;
}

/** 台呢侧边标题块：响应式大标题白字 + 可选副标题 + 右侧插槽（流式，守 24dp 页边距）。 */
export function FeltTitleBlock({ title, subtitle, trailing }: FeltTitleBlockProps): ReactElement {
  const { width } = useWindowDimensions();
  const screenTitle = resolveResponsiveTypography(width).screenTitle;
  return (
    <View style={{ paddingHorizontal: 24 }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', columnGap: 12 }}>
        <View style={{ flex: 1 }}>
          <SerifText
            numberOfLines={2}
            style={{
              fontSize: screenTitle.fontSize,
              lineHeight: screenTitle.lineHeight,
              color: colors.onBaize,
            }}
          >
            {title}
          </SerifText>
          {subtitle === undefined ? null : (
            <SansText style={{ marginTop: 4, fontSize: 13, lineHeight: 18, color: colors.onBaize2 }}>
              {subtitle}
            </SansText>
          )}
        </View>
        {trailing === undefined ? null : trailing}
      </View>
    </View>
  );
}

/** FeltBar 的 props：两端插槽 + 居中标签。 */
export interface FeltBarProps {
  readonly left?: ReactNode;
  readonly label?: string;
  readonly right?: ReactNode;
}

/** 台呢顶栏：左右插槽夹一个居中标签。 */
export function FeltBar({ left, label, right }: FeltBarProps): ReactElement {
  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: 52,
        paddingHorizontal: 16,
      }}
    >
      <View style={{ minWidth: 44, alignItems: 'flex-start' }}>{left === undefined ? null : left}</View>
      {label === undefined ? null : (
        <SansText style={{ fontSize: 13.5, lineHeight: 18, fontWeight: '500', color: colors.onBaize2 }}>
          {label}
        </SansText>
      )}
      <View style={{ minWidth: 44, alignItems: 'flex-end' }}>
        {right === undefined ? null : right}
      </View>
    </View>
  );
}

/** SheetBar 的 props：mark 可选左标记，trailing 右插槽。 */
export interface SheetBarProps {
  readonly title: string;
  readonly mark?: ReactNode;
  readonly trailing?: ReactNode;
  readonly style?: StyleProp<ViewStyle>;
}

/** 纸面顶栏：mark + 17dp 标题 + trailing，底部 hairline 横跨整个 sheet 宽。 */
export function SheetBar({ title, mark, trailing, style }: SheetBarProps): ReactElement {
  return (
    <View style={[{ paddingBottom: 0 }, style]}>
      <View
        style={{
          height: 54,
          flexDirection: 'row',
          alignItems: 'center',
          paddingHorizontal: 20,
        }}
      >
        {mark === undefined ? null : mark}
        <SansText
          numberOfLines={1}
          style={{
            flexShrink: 1,
            fontSize: 15.5,
            lineHeight: 20,
            fontWeight: '600',
            color: colors.ink,
          }}
        >
          {title}
        </SansText>
        <View style={{ marginLeft: 'auto' }}>{trailing === undefined ? null : trailing}</View>
      </View>
      <Hairline />
    </View>
  );
}
