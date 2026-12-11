/**
 * 行组件：StateRow（别名 ItemRow）——列表中的单行条目。
 *
 * 行高 64 起步已满足 48dp 热区；底部通栏 hairline 横跨整行（含 leading 下方）；
 * done 态只降色、严禁删除线；不允许右侧 chevron 箭头。
 */
import type { ReactElement, ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import type { PressableStateCallbackType, StyleProp, ViewStyle } from 'react-native';

import { colors } from '../../theme';
import { SansText, SerifText } from '../../theme';

import { Hairline } from './Surfaces';

/** StateRow 的 props：leading 容器宽 50 居中，可放 DateTile / GlyphTile / CheckRing / Portrait。 */
export interface StateRowProps {
  readonly title: string;
  readonly meta?: string;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly done?: boolean;
  readonly onPress?: () => void;
  readonly showDivider?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** 列表单行：50 宽 leading 槽 + 衬线标题（可带 meta）+ 可选 trailing + 通栏 hairline。 */
export function StateRow({
  title,
  meta,
  leading,
  trailing,
  done = false,
  onPress,
  showDivider = true,
  style,
}: StateRowProps): ReactElement {
  const rowStyle: ViewStyle = {
    minHeight: 66,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  };
  const inner = (
    <>
      <View style={{ width: 50, alignItems: 'center' }}>
        {leading === undefined ? null : leading}
      </View>
      <View style={{ flex: 1 }}>
        <SerifText variant="name" numberOfLines={1} style={{ color: done ? colors.ink3 : colors.ink }}>
          {title}
        </SerifText>
        {meta === undefined ? null : (
          <SansText
            variant="meta"
            numberOfLines={1}
            style={{ marginTop: 3, color: done ? colors.ink3 : colors.ink2 }}
          >
            {meta}
          </SansText>
        )}
      </View>
      {trailing === undefined ? null : trailing}
    </>
  );
  return (
    <View style={style}>
      {onPress === undefined ? (
        <View style={rowStyle}>{inner}</View>
      ) : (
        <Pressable
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={title}
          style={({ pressed }: PressableStateCallbackType): StyleProp<ViewStyle> => [
            rowStyle,
            { opacity: pressed ? 0.7 : 1 },
          ]}
        >
          {inner}
        </Pressable>
      )}
      {showDivider ? <Hairline /> : null}
    </View>
  );
}

/** ItemRow 是 StateRow 的别名（历史命名兼容）。 */
export const ItemRow = StateRow;
