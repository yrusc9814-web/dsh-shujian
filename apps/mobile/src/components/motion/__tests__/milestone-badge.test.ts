/**
 * ObsidianMilestoneBadge3D 文字颜色决策单测（小问题 徽章标题可读性）。
 *
 * 覆盖：默认 paper / felt 口径不变；显式 titleColor / subtitleColor 覆盖优先。
 *
 * `ObsidianMilestoneBadge3D.tsx` 同时承载 Skia / Reanimated / RN 渲染，
 * Node 环境下无法原生加载；这里用最小 `vi.mock` 桩掉原生模块
 * （与 file-picker.test.ts 的既有做法一致），只真正执行纯函数
 * `resolveMilestoneTextColors`。生产代码零改动。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: {
    create: (styles: Record<string, unknown>): Record<string, unknown> => styles,
    absoluteFillObject: {},
  },
  View: () => null,
  Pressable: () => null,
  ScrollView: () => null,
  StatusBar: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaProvider: () => null,
  SafeAreaView: () => null,
}));
vi.mock('expo-status-bar', () => ({ StatusBar: () => null }));
vi.mock('lucide-react-native', () => ({
  ArrowLeft: () => null,
  Check: () => null,
  Clock: () => null,
}));
vi.mock('react-native-reanimated', () => ({
  useSharedValue: (initial: number) => ({ value: initial }),
  useDerivedValue: (compute: () => unknown) => ({ value: compute() }),
  useAnimatedStyle: (compute: () => unknown) => compute(),
  withSpring: (value: number) => value,
  withTiming: (value: number) => value,
  cancelAnimation: () => undefined,
  Easing: { inOut: () => (x: number) => x, quad: (x: number) => x },
  Animated: { View: () => null },
}));
vi.mock('react-native-gesture-handler', () => ({
  Gesture: {
    Pan: () => {
      const builder = { activeOffsetX: () => builder, failOffsetY: () => builder, onUpdate: () => builder, onEnd: () => builder };
      return builder;
    },
    Tap: () => {
      const builder = { onEnd: () => builder };
      return builder;
    },
    Exclusive: () => ({}),
  },
  GestureDetector: () => null,
}));
vi.mock('@shopify/react-native-skia', () => ({
  Canvas: () => null,
  Circle: () => null,
  Group: () => null,
  LinearGradient: () => null,
  Path: () => null,
  Rect: () => null,
  Skia: { Color: () => [0, 0, 0, 1], Path: { Make: () => ({}) } },
  vec: (x: number, y: number) => ({ x, y }),
}));
vi.mock('../../theme/Typography', () => ({
  SansText: () => null,
  SerifText: () => null,
}));
vi.mock('../../theme', () => ({
  colors: {
    ink: '#17171A',
    ink2: '#5E6064',
    onBaize: '#FFFFFF',
    onBaize2: '#A9C4B7',
    poster: {
      cream: '#F4EEDD',
      night: '#12231C',
      yellow: '#F6C32C',
    },
  },
  SansText: () => null,
  SerifText: () => null,
}));
vi.mock('../ReducedMotionContext', () => ({
  REDUCED_MOTION_DURATION_MS: 150,
  useEffectiveReducedMotion: () => false,
}));

import { resolveMilestoneTextColors } from '../ObsidianMilestoneBadge3D';

describe('resolveMilestoneTextColors', () => {
  it('默认（surface 缺省 = paper）用墨色 ink / ink2，保持既有现状', () => {
    expect(resolveMilestoneTextColors({})).toEqual({
      titleColor: '#17171A',
      subtitleColor: '#5E6064',
    });
    expect(resolveMilestoneTextColors({ surface: 'paper' })).toEqual({
      titleColor: '#17171A',
      subtitleColor: '#5E6064',
    });
  });

  it('surface = felt 用台呢反白 onBaize / onBaize2', () => {
    expect(resolveMilestoneTextColors({ surface: 'felt' })).toEqual({
      titleColor: '#FFFFFF',
      subtitleColor: '#A9C4B7',
    });
  });

  it('显式 titleColor 覆盖优先（深绿徽章底上传浅色）', () => {
    expect(
      resolveMilestoneTextColors({ surface: 'paper', titleColor: '#FFFFFF' }),
    ).toEqual({
      titleColor: '#FFFFFF',
      subtitleColor: '#5E6064',
    });
  });

  it('显式 subtitleColor 覆盖优先，且只影响副标题', () => {
    expect(
      resolveMilestoneTextColors({ surface: 'felt', subtitleColor: '#A9C4B7' }),
    ).toEqual({
      titleColor: '#FFFFFF',
      subtitleColor: '#A9C4B7',
    });
  });

  it('显式覆盖同时给出时全部生效', () => {
    expect(
      resolveMilestoneTextColors({
        surface: 'paper',
        titleColor: '#FFFFFF',
        subtitleColor: '#A9C4B7',
      }),
    ).toEqual({
      titleColor: '#FFFFFF',
      subtitleColor: '#A9C4B7',
    });
  });
});
