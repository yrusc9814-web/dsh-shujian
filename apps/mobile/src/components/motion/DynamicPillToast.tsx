/**
 * 灵动胶囊提示（Dynamic Pill Toast，T-236 动效组件）。
 *
 * 顶部悬浮的深色胶囊，用于积分、打卡、戳一下等轻量反馈：
 * - 模块级 `showPillToast()` 任意页面可触发，经订阅表分发到挂载的 Toast；
 * - 入场用弹簧（translateY -64 → 0 + 0.92 → 1 缩放），出场用 180ms timing；
 * - 连续触发不重复入场，只更新文案并重置停留计时；
 * - 系统「移除动画」或展台「减弱动态」时降级：150ms 纯透明度过渡，无位移与缩放；
 * - 胶囊本体可点按立即收起；隐藏动画结束后整体不渲染，不拦截下方页面触摸。
 *
 * 工艺红线：零 Skia、零模糊、零渐变、零阴影；颜色只取 `../../theme`，图标只用 lucide。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { CalendarCheck, Hand, Sparkles } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import Animated, {
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors, radii, SansText, SerifText } from '../../theme';
import { REDUCED_MOTION_DURATION_MS, useEffectiveReducedMotion } from './ReducedMotionContext';

/** 提示类型：积分 / 打卡 / 戳一下。 */
export type PillToastKind = 'score' | 'checkin' | 'poke';

/** 一次弹出提示的载荷。 */
export interface PillToastPayload {
  readonly message: string;
  readonly kind?: PillToastKind;
  /** 例如 '+2' / '+5'，缺省不显示右侧衬线标签。 */
  readonly points?: string;
}

/** 模块级订阅表：`showPillToast` 逐一分发给已挂载的 Toast 实例。 */
const listeners = new Set<(payload: PillToastPayload) => void>();

/** 模块级触发器：任意页面调用即可弹出一条灵动胶囊。 */
export function showPillToast(payload: PillToastPayload): void {
  for (const listener of listeners) {
    listener(payload);
  }
}

/** kind 对应的左侧图标。 */
const KIND_ICONS: Readonly<Record<PillToastKind, LucideIcon>> = {
  score: Sparkles,
  checkin: CalendarCheck,
  poke: Hand,
};

/** 自动停留默认时长（ms）。 */
const DEFAULT_STAY_MS = 2400;

/** 默认出场时长（ms）；降级时改用 REDUCED_MOTION_DURATION_MS。 */
const HIDE_DURATION_MS = 180;

/** DynamicPillToast 的 props。 */
export interface DynamicPillToastProps {
  /** 自动停留时长（ms），默认 2400。 */
  readonly stayDurationMs?: number;
  readonly style?: StyleProp<ViewStyle>;
}

/** 灵动胶囊提示：挂在页面根部即可，内容由 `showPillToast` 驱动。 */
export function DynamicPillToast({
  stayDurationMs,
  style,
}: DynamicPillToastProps): ReactElement | null {
  const reduceMotion = useEffectiveReducedMotion();
  const insets = useSafeAreaInsets();
  const [visible, setVisible] = useState(false);
  const [payload, setPayload] = useState<PillToastPayload | null>(null);
  const progress = useSharedValue(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const visibleRef = useRef(false);
  const reduceMotionRef = useRef(reduceMotion);
  const stayRef = useRef(stayDurationMs ?? DEFAULT_STAY_MS);

  useEffect(() => {
    reduceMotionRef.current = reduceMotion;
  }, [reduceMotion]);

  useEffect(() => {
    stayRef.current = stayDurationMs ?? DEFAULT_STAY_MS;
  }, [stayDurationMs]);

  /** 隐藏动画结束后真正卸载胶囊（卸载后不再 setState）。 */
  const finishHide = useCallback(() => {
    if (!mountedRef.current) {
      return;
    }
    setVisible(false);
  }, []);

  /** 立即收起：清掉停留计时并播放隐藏动画。 */
  const dismiss = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!visibleRef.current) {
      return;
    }
    visibleRef.current = false;
    progress.value = withTiming(
      0,
      { duration: reduceMotionRef.current ? REDUCED_MOTION_DURATION_MS : HIDE_DURATION_MS },
      (finished) => {
        if (finished) {
          runOnJS(finishHide)();
        }
      },
    );
  }, [finishHide, progress]);

  /** 订阅分发：已可见时只更新文案并重计时；已隐藏时重新入场。 */
  const handlePayload = useCallback(
    (next: PillToastPayload) => {
      if (!mountedRef.current) {
        return;
      }
      setPayload(next);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (!visibleRef.current) {
        visibleRef.current = true;
        setVisible(true);
        progress.value = reduceMotionRef.current
          ? withTiming(1, { duration: REDUCED_MOTION_DURATION_MS })
          : withSpring(1, { damping: 20, stiffness: 180 });
      }
      // 已可见时不重新入场，只重置停留计时。
      timerRef.current = setTimeout(dismiss, stayRef.current);
    },
    [dismiss, progress],
  );

  // 订阅放在组件顶层，不受可见性影响；handlePayload 经 useCallback 保持稳定引用。
  useEffect(() => {
    listeners.add(handlePayload);
    return () => {
      listeners.delete(handlePayload);
    };
  }, [handlePayload]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      cancelAnimation(progress);
    };
  }, [progress]);

  // reduceMotion 直接捕获进 useAnimatedStyle：降级时固定 translateY 0 / scale 1，只剩 opacity。
  const pillAnimatedStyle = useAnimatedStyle(() => {
    const p = progress.value;
    if (reduceMotion) {
      return { opacity: p, transform: [{ translateY: 0 }, { scale: 1 }] };
    }
    return {
      opacity: p,
      transform: [{ translateY: (1 - p) * -64 }, { scale: 0.92 + 0.08 * p }],
    };
  });

  if (!visible || payload === null) {
    return null;
  }

  const kind: PillToastKind = payload.kind ?? 'score';
  const IconGlyph = KIND_ICONS[kind];

  return (
    <View
      collapsable={false}
      pointerEvents="box-none"
      style={[
        {
          position: 'absolute',
          top: insets.top + 8,
          left: 0,
          right: 0,
          alignItems: 'center',
        },
        style,
      ]}
    >
      <Animated.View accessibilityLiveRegion="polite" style={pillAnimatedStyle}>
        <Pressable
          onPress={dismiss}
          accessibilityRole="button"
          accessibilityLabel="收起提示"
          style={{
            minHeight: 48,
            flexDirection: 'row',
            alignItems: 'center',
            columnGap: 10,
            paddingLeft: 16,
            paddingRight: 16,
            paddingVertical: 10,
            borderRadius: radii.full,
            backgroundColor: colors.key,
            maxWidth: '92%',
          }}
        >
          <IconGlyph size={18} strokeWidth={1.8} color={colors.sheet} />
          <SansText
            numberOfLines={2}
            style={{
              flexShrink: 1,
              fontSize: 13,
              lineHeight: 18,
              fontWeight: '500',
              color: colors.sheet,
            }}
          >
            {payload.message}
          </SansText>
          {payload.points === undefined ? null : (
            <SerifText style={{ fontSize: 14, lineHeight: 18, color: colors.onBaize2 }}>
              {payload.points}
            </SerifText>
          )}
        </Pressable>
      </Animated.View>
    </View>
  );
}
