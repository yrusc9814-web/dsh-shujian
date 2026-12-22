/**
 * 心形粒子迸发点赞 / 收藏按钮（Heart Particle Spray Burst，T-236 动效组件）。
 *
 * 行为约定：
 * - 心形用 lucide `Heart` 图标，激活填充海报橙、静息描边随 surface 变色；
 * - Pressable 热区不小于 48×48dp（layout.minTouchTarget），带计数时 `minWidth`
 *   自然撑开并保留 paddingHorizontal，数字不被挤压；
 * - 静息态绝不挂载 `<Canvas>`（粒子层为 null），不拦截任何触摸；
 * - 点击且未降级时挂载一个 120×120、pointerEvents="none" 的局部粒子浮层，
 *   progress 600ms timing 驱动最多 14 颗固定种子粒子做放射抛物线迸发；粒子层挂在
 *   24×24 心形锚点内部（偏移 -48dp），迸发原点与图标几何中心 100% 重合，
 *   无论是否传入 count 都不偏移；
 *   动画结束（runOnJS）或 650ms setTimeout 兜底都会卸载 Canvas，
 *   useEffect cleanup 清理 timeout 并 cancelAnimation；
 * - 粒子颜色只取 `colors.poster.orange` 与 `colors.poster.yellow` 交替；
 * - 系统「移除动画」或展台「减弱动态」时降级：完全不挂载 Canvas，
 *   只对图标做 150ms 透明度脉冲（0.55 → 1），仍然触发 onToggle；
 * - count 传入时由外部 RN `<SansText>` 渲染，绝不进 Canvas。
 *
 * 工艺红线：零 emoji；不用 expo-linear-gradient / expo-blur；
 * 颜色只取 `../../theme`，不硬编码 hex；中文文案只用常见规范汉字。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { Heart } from 'lucide-react-native';
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import type { SharedValue } from 'react-native-reanimated';
import { Canvas, Circle, Group } from '@shopify/react-native-skia';

import { colors, layout, SansText } from '../../theme';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';

/** 粒子浮层边长（dp），以心形锚点为中心。 */
const BURST_SIZE = 120;

/** 心形锚点容器边长（dp）：与 22dp 图标同心，保证粒子原点稳稳落在图标几何中心。 */
const ICON_ANCHOR_SIZE = 24;

/** 粒子浮层相对心形锚点的偏移：两侧各让出半个差值，使 120 见方以锚点中心对齐。 */
const BURST_OFFSET = (ICON_ANCHOR_SIZE - BURST_SIZE) / 2;

/** 一次迸发的动画时长（ms）。 */
const BURST_DURATION_MS = 600;

/** 兜底卸载 Canvas 的 setTimeout 时长（ms），略长于动画时长。 */
const BURST_FALLBACK_MS = 650;

/** 重力加速度（抛物线下坠项系数）。 */
const GRAVITY = 60;

/** 固定种子粒子的确定性参数：角度（弧度）、距离、半径、颜色、延迟比例。 */
interface ParticleSeed {
  readonly angle: number;
  readonly distance: number;
  readonly radius: number;
  readonly color: string;
  readonly delayRatio: number;
}

/** 模块级常量：14 颗粒子，橙黄交替，角度均匀铺开并带微扰，参数固定可复现。 */
const PARTICLES: readonly ParticleSeed[] = [
  { angle: 0.00, distance: 52, radius: 4.0, color: colors.poster.orange, delayRatio: 0.00 },
  { angle: 0.45, distance: 44, radius: 3.0, color: colors.poster.yellow, delayRatio: 0.05 },
  { angle: 0.90, distance: 56, radius: 4.5, color: colors.poster.orange, delayRatio: 0.10 },
  { angle: 1.35, distance: 42, radius: 3.5, color: colors.poster.yellow, delayRatio: 0.00 },
  { angle: 1.80, distance: 50, radius: 3.0, color: colors.poster.orange, delayRatio: 0.15 },
  { angle: 2.25, distance: 46, radius: 4.0, color: colors.poster.yellow, delayRatio: 0.05 },
  { angle: 2.70, distance: 58, radius: 3.5, color: colors.poster.orange, delayRatio: 0.20 },
  { angle: 3.15, distance: 44, radius: 4.5, color: colors.poster.yellow, delayRatio: 0.10 },
  { angle: 3.60, distance: 54, radius: 3.0, color: colors.poster.orange, delayRatio: 0.00 },
  { angle: 4.05, distance: 46, radius: 4.0, color: colors.poster.yellow, delayRatio: 0.15 },
  { angle: 4.50, distance: 56, radius: 3.5, color: colors.poster.orange, delayRatio: 0.05 },
  { angle: 4.95, distance: 42, radius: 3.0, color: colors.poster.yellow, delayRatio: 0.20 },
  { angle: 5.40, distance: 50, radius: 4.5, color: colors.poster.orange, delayRatio: 0.10 },
  { angle: 5.85, distance: 44, radius: 3.5, color: colors.poster.yellow, delayRatio: 0.00 },
];

/** HeartParticleSprayBurst 的 props。 */
export interface HeartParticleSprayBurstProps {
  /** 是否已激活（已收藏 / 已点赞）。 */
  readonly active?: boolean;
  /** 计数（传入才渲染），由外部 SansText 渲染。 */
  readonly count?: number;
  /** 无障碍标签，默认「收藏」。 */
  readonly label?: string;
  /** 切换回调，参数为切换后的激活态。 */
  readonly onToggle?: (nextActive: boolean) => void;
  /** 宿主底面：纸面 paper（默认）或台呢 felt。 */
  readonly surface?: 'paper' | 'felt';
  /** 额外热区（dp，四边同值），在 48×48dp 最小点击区之外继续放大命中范围。 */
  readonly hitSlop?: number;
  readonly style?: StyleProp<ViewStyle>;
}

/** 心形中心即浮层中心。 */
const BURST_CENTER = BURST_SIZE / 2;

/**
 * 单颗粒子：独立组件承载 4 个派生值，避免在 map 里调用 hooks。
 * 位置为放射抛物线，尺寸随进度先涨后收，后段透明度衰减。
 */
function Particle({
  seed,
  progress,
}: {
  readonly seed: ParticleSeed;
  readonly progress: SharedValue<number>;
}): ReactElement {
  const cxv = useDerivedValue(() => {
    const t = Math.max(0, progress.value - seed.delayRatio) / (1 - seed.delayRatio);
    return BURST_CENTER + Math.cos(seed.angle) * seed.distance * t;
  });
  const cyv = useDerivedValue(() => {
    const t = Math.max(0, progress.value - seed.delayRatio) / (1 - seed.delayRatio);
    // -14 * t 是轻微上抛初速度：粒子先略向上扬，再由 GRAVITY 拉回形成灵动弧线。
    return (
      BURST_CENTER +
      Math.sin(seed.angle) * seed.distance * t -
      14 * t +
      GRAVITY * t * t
    );
  });
  const rv = useDerivedValue(() => {
    const t = Math.max(0, progress.value - seed.delayRatio) / (1 - seed.delayRatio);
    return seed.radius * (0.5 + 0.5 * Math.sin(Math.PI * Math.min(1, t)));
  });
  const opacity = useDerivedValue(() => {
    const t = Math.max(0, progress.value - seed.delayRatio) / (1 - seed.delayRatio);
    return Math.max(0, 1 - Math.max(0, t - 0.6) / 0.4);
  });

  return <Circle cx={cxv} cy={cyv} r={rv} opacity={opacity} color={seed.color} />;
}

/**
 * 粒子浮层：只有 bursting 为 true 时才挂载；
 * progress 驱动每颗粒子的放射抛物线位置，后段透明度衰减。
 */
function ParticleBurstLayer({
  onFinish,
}: {
  readonly onFinish: () => void;
}): ReactElement {
  const progress = useSharedValue(0);

  useEffect(() => {
    progress.value = withTiming(
      1,
      { duration: BURST_DURATION_MS },
      (finished) => {
        if (finished) {
          runOnJS(onFinish)();
        }
      },
    );
    return () => {
      cancelAnimation(progress);
    };
  }, [onFinish, progress]);

  return (
    <View
      pointerEvents="none"
      style={[
        styles.burstLayer,
        {
          width: BURST_SIZE,
          height: BURST_SIZE,
          left: BURST_OFFSET,
          top: BURST_OFFSET,
        },
      ]}
    >
      <Canvas style={{ width: BURST_SIZE, height: BURST_SIZE }} accessible={false}>
        <Group origin={{ x: BURST_CENTER, y: BURST_CENTER }}>
          {PARTICLES.map((seed, index) => (
            <Particle key={`particle-${index}`} seed={seed} progress={progress} />
          ))}
        </Group>
      </Canvas>
    </View>
  );
}

/**
 * 心形粒子迸发按钮：静息零 Canvas，点击迸发 600ms 粒子后立即卸载；
 * 降级时只有 150ms 透明度脉冲，绝不挂载 Canvas。
 */
export function HeartParticleSprayBurst({
  active = false,
  count,
  label = '收藏',
  onToggle,
  surface = 'paper',
  hitSlop = 0,
  style,
}: HeartParticleSprayBurstProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const [bursting, setBursting] = useState(false);
  // 每次点击递增：作为粒子层 key 强制重挂，让连点也能重新迸发（同一时刻仍只有 1 个 Canvas）。
  const [burstKey, setBurstKey] = useState(0);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 卸载兜底：动画结束回调用 runOnJS 卸载；setTimeout 650ms 再兜底一次；
  // cleanup 清理 timeout（打断 / 卸载时保证 Canvas 归零）。
  const clearFallbackTimer = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const finishBurst = useCallback(() => {
    clearFallbackTimer();
    setBursting(false);
  }, [clearFallbackTimer]);

  useEffect(() => {
    return () => {
      clearFallbackTimer();
    };
  }, [clearFallbackTimer]);

  /** 点击：切换激活态；未降级时挂粒子浮层并安排兜底卸载。 */
  const handlePress = useCallback(() => {
    const nextActive = !active;
    onToggle?.(nextActive);
    if (reduceMotion) {
      return;
    }
    // 连点也重新迸发：换 key 重挂粒子层，同步重置 650ms 兜底计时。
    clearFallbackTimer();
    setBurstKey((previous) => previous + 1);
    setBursting(true);
    fallbackTimerRef.current = setTimeout(finishBurst, BURST_FALLBACK_MS);
  }, [active, clearFallbackTimer, finishBurst, onToggle, reduceMotion]);

  // 降级脉冲：图标透明度 1 → 0.55 → 1，两段各 75ms 共 150ms。
  const pulse = useSharedValue(1);
  const iconAnimatedStyle = useAnimatedStyle(() => ({
    opacity: pulse.value,
  }));

  const iconColor =
    surface === 'felt'
      ? colors.onBaize
      : colors.ink;
  const activeColor = colors.poster.orange;

  const toggle = useCallback(() => {
    pulse.value = withTiming(0.55, { duration: REDUCED_MOTION_DURATION_MS / 2 }, () => {
      pulse.value = withTiming(1, { duration: REDUCED_MOTION_DURATION_MS / 2 });
    });
  }, [pulse]);

  const handleClick = useCallback(() => {
    if (reduceMotion) {
      toggle();
    }
    handlePress();
  }, [handlePress, reduceMotion, toggle]);

  // 卸载兜底：取消未完成的降级脉冲，避免动画回调落到已卸载组件。
  useEffect(() => {
    return () => {
      cancelAnimation(pulse);
    };
  }, [pulse]);

  return (
    <View style={[styles.host, style]}>
      <Pressable
        onPress={handleClick}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected: active }}
        hitSlop={hitSlop > 0 ? { top: hitSlop, bottom: hitSlop, left: hitSlop, right: hitSlop } : undefined}
        style={styles.pressable}
      >
        {/* 24×24 心形锚点：粒子层挂在锚点内部，使迸发原点与图标几何中心精确重合 */}
        <View style={styles.iconAnchor}>
          {bursting ? (
            <ParticleBurstLayer key={`burst-${burstKey}`} onFinish={finishBurst} />
          ) : null}
          <Animated.View style={iconAnimatedStyle}>
            <Heart
              size={22}
              strokeWidth={1.8}
              color={active ? activeColor : iconColor}
              fill={active ? activeColor : 'transparent'}
            />
          </Animated.View>
        </View>
        {count === undefined ? null : (
          <SansText
            style={[
              styles.count,
              { color: surface === 'felt' ? colors.onBaize2 : colors.ink2 },
            ]}
          >
            {count}
          </SansText>
        )}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: 'relative',
  },
  burstLayer: {
    position: 'absolute',
  },
  iconAnchor: {
    width: ICON_ANCHOR_SIZE,
    height: ICON_ANCHOR_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressable: {
    minWidth: layout.minTouchTarget,
    height: layout.minTouchTarget,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    columnGap: 4,
    paddingHorizontal: 6,
  },
  count: {
    fontSize: 13,
    lineHeight: 16,
  },
});
