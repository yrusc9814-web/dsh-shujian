/**
 * 台呢底（BaizeGround）：全应用最底层的绿色台呢背景。
 *
 * 两个纯平同色系大圆盘（纯 RN 圆角 View）营造呢面光感，
 * 零渐变、零模糊、零阴影；圆盘不参与事件（pointerEvents none）。
 */
import type { ReactElement, ReactNode } from 'react';
import { View } from 'react-native';

import { colors } from '../../theme';

export interface BaizeGroundProps {
  readonly children?: ReactNode;
}

/** 台呢底容器：flex 铺满 + 两个绝对定位的装饰圆盘，children 放在最上层。 */
export function BaizeGround({ children }: BaizeGroundProps): ReactElement {
  return (
    <View style={styles.root}>
      <View style={styles.discUpperRight} pointerEvents="none" />
      <View style={styles.discLeftMiddle} pointerEvents="none" />
      <View style={styles.content}>{children}</View>
    </View>
  );
}

const styles = {
  root: {
    flex: 1,
    backgroundColor: colors.baize,
    overflow: 'hidden',
  },
  discUpperRight: {
    position: 'absolute',
    top: -220,
    right: -260,
    width: 580,
    height: 580,
    borderRadius: 290,
    backgroundColor: colors.baizeLift,
    opacity: 0.75,
  },
  discLeftMiddle: {
    position: 'absolute',
    top: '36%',
    left: -400,
    width: 620,
    height: 620,
    borderRadius: 310,
    backgroundColor: colors.baizeDeep,
    opacity: 0.7,
  },
  content: {
    flex: 1,
  },
} as const;
