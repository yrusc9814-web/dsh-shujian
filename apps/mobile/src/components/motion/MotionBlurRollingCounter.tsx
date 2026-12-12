/**
 * 顶部总分「滚轮数字」模糊滚动计数器（Motion Blur Rolling Counter，T-236 动效组件）。
 *
 * 行为约定：
 * - 仅服务顶部单一大号总分（如「我的本周总分 128」）：组件内部只有 1 个 Skia `<Canvas>`，
 *   只绘制 0–9 的 ASCII 数字；中文与单位（如「分」）一律由外部 RN `<SansText>` 渲染，
 *   绝不进入 Canvas；
 * - 每位数字是一列滚轮：渲染 3 个完整 0..9 周期共 30 格字形，中间周期 10..19
 *   为基准位（`offset = 10 + d` 恰把字形 `d` 对齐到 baseline）；位值 SharedValue
 *   弹簧滚动到目标位；
 * - 进位安全：每次滚动前先取消在途弹簧，把当前位偏移无缝模 10 归一化回中间周期，
 *   再在 `[d, d + 10, d + 20]` 三个候选目标中取最近者；落定回调把 offset 写回
 *   `10 + d`。因此无论连点加分、中途打断还是弹簧超调，offset 永远落在 [0, 29]
 *   有效字形区间内，绝不滚出数组末尾露空；
 * - 动态模糊只做纯纵向且逐列独立：每列自持 `colSigmaY`，由相邻帧位偏移差分
 *   直接赋值驱动（不每帧新建 timing），弹簧落定后必回 0，数字恢复锐利；
 * - 位数变化（如 99 → 100）时整列直接按新位数重建，不做滚动，保证不越界；
 * - 大号数字使用构建期思源宋体子集 `GlintSerifSC-Regular.ttf`（模块级
 *   typeface 单例缓存，见 `skiaSerifFont.ts`，避免每个实例重复读盘），
 *   字体未就绪或失败时（`font === null`）回退纯 RN 文本分支；
 * - `active` 门控：页签不可见（`active === false`）时走零 Canvas 的
 *   RN 文本分支——不挂 Skia 滚轮、不挂 30 格 SkiaText、不挂 Blur FBO，
 *   隐藏页签持有 0 个 Skia EGL surface，切回时零闪烁；
 * - 系统「移除动画」或展台「减弱动态」时降级：完全不挂载 Canvas 与模糊，
 *   改用 RN `<SerifText>` + `REDUCED_MOTION_DURATION_MS`（150ms）透明度
 *   过渡直接切换（仅在 active 时播放）。
 *
 * 工艺红线：数字字形优先取构建期衬线子集（模块级 typeface 缓存）；
 * 颜色只取 `../../theme`，不硬编码 hex；中文文案只用常见规范汉字。
 */
import { useEffect, useMemo, useRef } from 'react';
import type { ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import {
  Blur,
  Canvas,
  Group,
  Paint,
  Text as SkiaText,
} from '@shopify/react-native-skia';
import type { SkFont } from '@shopify/react-native-skia';

import { colors, SansText, SerifText } from '../../theme';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';
import { useCachedSkiaSerifFont } from './skiaSerifFont';

/** 滚轮一列的 10 个 ASCII 数字（用于测量字宽与无障碍说明）。 */
const DIGIT_TEXTS: readonly string[] = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/**
 * 滚轮列实际渲染的 30 格字形：3 个完整 0..9 周期。
 *
 * 中间基准周期为下标 10..19：`offset = 10 + d` 恰好把字形 `d` 对齐到 baseline。
 * 首尾各留一个完整周期（0..9 与 20..29），让任意一位数字最多只需滚一格就能
 * 到目标位；配合滚前归一化，offset 永远落在 [0, 29] 的有效区间内，绝不越界。
 */
const ROLL_TEXTS: readonly string[] = Array.from({ length: 30 }, (_, i) => String(i % 10));

/** 中间基准周期起点：`ROLL_TEXTS[BASE_PERIOD + d] === String(d)`。 */
const BASE_PERIOD = 10;

/** 弹簧归一化模数：一个完整数字周期。 */
const PERIOD = 10;

/** 纵向动态模糊上限（sigma），防止高速滚动时糊成一团。 */
const MAX_BLUR = 12;

/** 位偏移每帧差分到 sigma 的放大系数（有限差分近似速度）。 */
const BLUR_VELOCITY_FACTOR = 9;

/** MotionBlurRollingCounter 的 props。 */
export interface MotionBlurRollingCounterProps {
  /** 非负整数总分。 */
  readonly value: number;
  /** 数字字号，默认 28。 */
  readonly fontSize?: number;
  /** 宿主底面：纸面 paper（默认）或台呢 felt。 */
  readonly surface?: 'paper' | 'felt';
  /**
   * 页签可见性门控，默认 true。页签可见时才挂 Skia 滚轮；
   * tab 隐藏时走零 Canvas 的 RN 文本分支（不占 Skia surface）。
   */
  readonly active?: boolean;
  /** 单位标签（如「分」），由外部 RN SansText 渲染，绝不进 Skia。 */
  readonly unitLabel?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 单个数字位滚轮：一列 3 个完整 0..9 周期纵向排列，位值弹簧滚动，
 * 并由本列自持的 `colSigmaY` 驱动该列纵向模糊。
 */
function DigitColumn({
  index,
  digit,
  font,
  glyphWidth,
  digitXOffsets,
  lineStep,
  baselineY,
  digitColor,
}: {
  readonly index: number;
  readonly digit: number;
  readonly font: SkFont;
  readonly glyphWidth: number;
  readonly digitXOffsets: readonly number[];
  readonly lineStep: number;
  readonly baselineY: number;
  readonly digitColor: string;
}): ReactElement {
  // 位值（浮点，可滚动）：`BASE_PERIOD + d` 恰好把中间周期的字形 d 对齐到 baseline。
  // 初次挂载即为目标位，不做入场动画。
  const offset = useSharedValue(BASE_PERIOD + digit);
  // 每列独立的纵向模糊强度：各列各写各的，绝不互相抢写。
  const colSigmaY = useSharedValue(0);
  // 纯纵向模糊：x 恒 0，y 由本列 colSigmaY 驱动。
  const colBlurVec = useDerivedValue(() => ({ x: 0, y: colSigmaY.value }));
  // 首次挂载不播弹簧：初始值已等于目标位。
  const mountedRef = useRef(false);

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      offset.value = BASE_PERIOD + digit;
      return;
    }
    // 滚前无缝归一化：先收住在途弹簧，再把位值按周期折回中间周期。
    // 20.4 与 10.4 渲染的是同一字形、同一位置，因此这次平移在视觉上不可见，
    // 但保证 offset 始终落在 [0, 29] 的有效字形区间内，绝不滚出数组末尾露空。
    cancelAnimation(offset);
    const current = BASE_PERIOD + (((offset.value % PERIOD) + PERIOD) % PERIOD);
    offset.value = current;
    // 最短路径：在 [d, d + 10, d + 20] 三个候选目标中取离当前最近者。
    // 例如 9 → 0 走正向一格（19 → 20），0 → 9 走反向一格（10 → 9）。
    let target = digit;
    let bestDistance = Math.abs(target - current);
    for (const candidate of [digit + BASE_PERIOD, digit + BASE_PERIOD * 2]) {
      const distance = Math.abs(candidate - current);
      if (distance < bestDistance) {
        bestDistance = distance;
        target = candidate;
      }
    }
    offset.value = withSpring(
      target,
      { damping: 24, stiffness: 300 },
      (finished) => {
        'worklet';
        if (finished) {
          // 落定兜底：位值回到中间周期基准位，模糊强度直接归零，数字恢复锐利。
          offset.value = BASE_PERIOD + digit;
          colSigmaY.value = 0;
        }
      },
    );
  }, [colSigmaY, digit, offset]);

  // 卸载兜底：取消在途弹簧，避免回调落到已卸载帧。
  useEffect(() => {
    return () => {
      cancelAnimation(offset);
    };
  }, [offset]);

  // 有限差分：位偏移每帧变化量近似滚动速度，映射为纵向模糊强度，直接写共享值。
  // 归一化 / 落定兜底会把 offset 整体平移整数个周期（同字形、同位置），这不是真实
  // 滚动速度：先把差分按周期折到 ±半周期内，彻底滤掉浮点误差残留的「整周期跳变」。
  useAnimatedReaction(
    () => offset.value,
    (current, previous) => {
      const rawDelta = previous === null ? 0 : Math.abs(current - previous);
      const folded = rawDelta % PERIOD;
      const delta = folded > PERIOD / 2 ? PERIOD - folded : folded;
      colSigmaY.value =
        delta > 0.0005 ? Math.min(MAX_BLUR, delta * BLUR_VELOCITY_FACTOR) : 0;
    },
    [colSigmaY, offset],
  );

  // 列整体位移：横向按位排布，纵向按位值滚动；`offset = 10 + d` 对齐 baseline。
  // 归一化保证 current ∈ [10, 20)，三候选最近者 target ≤ 20，弹簧超调也远小于 29，
  // 因此位值始终落在 0..29 的有效字形区间，绝不露空。
  const transform = useDerivedValue(() => [
    { translateX: index * glyphWidth },
    { translateY: -offset.value * lineStep },
  ]);

  return (
    <Group
      layer={<Paint><Blur blur={colBlurVec} /></Paint>}
      transform={transform}
    >
      {ROLL_TEXTS.map((text, digitIndex) => (
        <SkiaText
          key={`${digitIndex}-${text}`}
          x={digitXOffsets[digitIndex % PERIOD] ?? 0}
          y={baselineY + digitIndex * lineStep}
          text={text}
          font={font}
          color={digitColor}
        />
      ))}
    </Group>
  );
}

/**
 * 数字滚轮画布高度：留出上下各约 0.175 字号的呼吸位。
 *
 * 与单位底部补偿共用同一份几何，保证 Canvas 盒底边与数字真实基线关系稳定。
 */
function getCanvasHeight(fontSize: number): number {
  return Math.ceil(fontSize * 1.35);
}

/** 数字真实基线：画布垂直中点下移 0.36 字号，与 RN 单位文本基线视觉一致。 */
function getBaselineY(fontSize: number): number {
  return getCanvasHeight(fontSize) / 2 + fontSize * 0.36;
}

/**
 * 数字滚轮画布：整个组件唯一的一个 `<Canvas>`。
 * 每列自持模糊强度，位数变化时由外层 key 重建。
 */
function RollingDigits({
  digits,
  font,
  fontSize,
  glyphWidth,
  digitXOffsets,
  digitColor,
}: {
  readonly digits: string;
  readonly font: SkFont;
  readonly fontSize: number;
  readonly glyphWidth: number;
  readonly digitXOffsets: readonly number[];
  readonly digitColor: string;
}): ReactElement {
  const canvasHeight = getCanvasHeight(fontSize);
  const lineStep = canvasHeight;
  const baselineY = getBaselineY(fontSize);
  const canvasWidth = glyphWidth * digits.length;

  return (
    <Canvas
      style={{ width: canvasWidth, height: canvasHeight }}
      accessible={false}
    >
      {/* Canvas viewport clips the half-glyph slices while scrolling */}
      {digits.split('').map((digitChar, index) => (
        <DigitColumn
          key={index}
          index={index}
          digit={Number(digitChar)}
          font={font}
          glyphWidth={glyphWidth}
          digitXOffsets={digitXOffsets}
          lineStep={lineStep}
          baselineY={baselineY}
          digitColor={digitColor}
        />
      ))}
    </Canvas>
  );
}

/**
 * 滚轮数字模糊滚动计数器：顶部单一大号总分的展示件，
 * 中文与单位由外部 SansText 渲染，数字全部由 Skia 滚轮绘制。
 */
export function MotionBlurRollingCounter({
  value,
  fontSize = 28,
  surface = 'paper',
  unitLabel,
  active = true,
  style,
}: MotionBlurRollingCounterProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();

  // 数字字形来源：模块级 typeface 单例缓存（skiaSerifFont.ts），按字号派生
  // SkFont；字体尚未加载完成 / 加载失败时为 null，回退纯 RN 文本分支。
  const font = useCachedSkiaSerifFont(fontSize);

  // 降级 / 隐藏分支：减弱动态、页签隐藏或字体未就绪时，零 Canvas、
  // 零 30 格 SkiaText、零 Blur FBO，改用 RN 文本直接渲染。
  const fallbackMode = reduceMotion || !active || font === null;

  // 字形宽度取 0..9 的最大测量宽，作为每个数字位的统一槽位宽；font 为 null 时取 0。
  const glyphWidth = useMemo(() => {
    if (font === null) {
      return 0;
    }
    let maxWidth = 0;
    for (const text of DIGIT_TEXTS) {
      maxWidth = Math.max(maxWidth, font.measureText(text).width);
    }
    return maxWidth;
  }, [font]);

  // 槽位内水平居中：窄数字（如 `'1'`）按实测字宽补齐左偏移，避免整体偏左；
  // font 为 null 时返回全 0 数组（此时不渲染滚轮）。
  const digitXOffsets = useMemo(
    () =>
      font === null
        ? DIGIT_TEXTS.map(() => 0)
        : DIGIT_TEXTS.map((text) => (glyphWidth - font.measureText(text).width) / 2),
    [font, glyphWidth],
  );

  const digitText = String(Math.max(0, Math.floor(value)));
  const digitColor = surface === 'felt' ? colors.onBaize : colors.ink;
  const unitColor = surface === 'felt' ? colors.onBaize2 : colors.ink2;
  // 降级路径：150ms 透明度过渡直接切换目标数字文本，不挂 Canvas、无模糊。
  // 起始透明度取 0.55 而非 0：同帧连续赋值时避免出现一帧"数字消失"；
  // 首次挂载不播淡入；仅「减弱动态且页签可见」时播放，其余情况（含
  // active 切换、active=false、normal）直接把透明度置 1，切 tab 零闪烁。
  const fade = useSharedValue(1);
  const isFirstFadeRef = useRef(true);
  useEffect(() => {
    if (!(reduceMotion && active)) {
      fade.value = 1;
      return;
    }
    if (isFirstFadeRef.current) {
      isFirstFadeRef.current = false;
      fade.value = 1;
      return;
    }
    fade.value = 0.55;
    fade.value = withTiming(1, { duration: REDUCED_MOTION_DURATION_MS });
  }, [active, fade, reduceMotion, value]);

  const fallbackStyle = useAnimatedStyle(() => ({
    opacity: fallbackMode ? fade.value : 1,
  }));

  // Skia 分支的单位底部补偿：Canvas 盒底边对齐会随字内部留白下沉单位，
  // 按画布高与数字真实基线之差算出应回补的距离（fontSize = 28 时约 5dp）。
  const canvasHeight = getCanvasHeight(fontSize);
  const baselineY = getBaselineY(fontSize);
  const unitBottomOffset = Math.max(0, Math.round(canvasHeight - baselineY - 3.5));

  return (
    <View
      style={[styles.host, style]}
      accessibilityRole="text"
      accessibilityLabel={`${digitText}${unitLabel ?? ''}`}
    >
      {fallbackMode ? (
        <Animated.View style={[styles.row, fallbackStyle]}>
          <SerifText
            style={{
              fontSize,
              lineHeight: Math.round(fontSize * 1.2),
              color: digitColor,
              includeFontPadding: false,
            }}
          >
            {digitText}
          </SerifText>
          {unitLabel === undefined ? null : (
            <SansText
              style={[styles.unitBase, { color: unitColor, includeFontPadding: false }]}
            >
              {unitLabel}
            </SansText>
          )}
        </Animated.View>
      ) : font !== null ? (
        <View style={styles.skiaRow}>
          {/* 位数变化时 key 变化 → 整列重建为新位数，不做滚动、不越界 */}
          <RollingDigits
            key={digitText.length}
            digits={digitText}
            font={font}
            fontSize={fontSize}
            glyphWidth={glyphWidth}
            digitXOffsets={digitXOffsets}
            digitColor={digitColor}
          />
          {unitLabel === undefined ? null : (
            <SansText
              style={[
                styles.unitBase,
                {
                  color: unitColor,
                  includeFontPadding: false,
                  marginBottom: unitBottomOffset,
                },
              ]}
            >
              {unitLabel}
            </SansText>
          )}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    // 无障碍容器：对读屏暴露整段「数字 + 单位」文本。
  },
  row: {
    flexDirection: 'row',
    alignItems: 'baseline',
    columnGap: 6,
  },
  // Skia 分支：Canvas 没有文本基线，只能按盒底对齐；单位另用 marginBottom 回补。
  skiaRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    columnGap: 6,
  },
  unitBase: {
    fontSize: 13.5,
    lineHeight: 18,
  },
  scoreHost: {
    minWidth: 40,
    alignItems: 'flex-end',
  },
  scoreText: {
    // 数字列右对齐：个位与十位宽度变化时右侧不留抖动。
    fontVariant: ['tabular-nums'],
  },
});

/** AnimatedLeaderboardScoreText 的 props。 */
export interface AnimatedLeaderboardScoreTextProps {
  /** 非负整数分值。 */
  readonly value: number;
  /** 字号，默认 15.5。 */
  readonly fontSize?: number;
  /** 宿主底面：纸面 paper（默认）或台呢 felt。 */
  readonly surface?: 'paper' | 'felt';
  readonly style?: StyleProp<ViewStyle>;
}

/** 排行榜行加分时的上浮距离（dp）。 */
const LEADERBOARD_RISE = 6;

/** 排行榜行常态刷新时长（ms）。 */
const LEADERBOARD_DURATION_MS = 180;

/**
 * 排行榜列表行专用轻量数字文本（**零 Skia**）。
 *
 * 铁律：组件内绝不挂载 `<Canvas>`。纯 RN `<SerifText>` + `Animated.View`：
 * 分值变化时常态走 180ms 微上浮 + 透明度刷新（上浮 6dp，落回原位）；
 * 降级态只做 150ms 透明度过渡，不做位移。
 *
 * 亲友榜 6~20 行滚动与加分因此保持 0 个列表行 Skia Surface。
 */
export function AnimatedLeaderboardScoreText({
  value,
  fontSize = 15.5,
  surface = 'paper',
  style,
}: AnimatedLeaderboardScoreTextProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const score = Math.max(0, Math.floor(value));
  const refresh = useSharedValue(1);
  // 记录首次渲染：挂载时不做加分动画，只在分值真正变化时播放。
  const previousValueRef = useRef<number | null>(null);

  useEffect(() => {
    if (previousValueRef.current === null) {
      previousValueRef.current = score;
      return;
    }
    if (previousValueRef.current === score) {
      return;
    }
    previousValueRef.current = score;
    cancelAnimation(refresh);
    refresh.value = 0;
    refresh.value = withTiming(1, {
      duration: reduceMotion ? REDUCED_MOTION_DURATION_MS : LEADERBOARD_DURATION_MS,
      easing: Easing.out(Easing.quad),
    });
  }, [reduceMotion, refresh, score]);

  // 卸载时取消未完成的刷新动画，避免回调落到已卸载组件。
  useEffect(() => {
    return () => {
      cancelAnimation(refresh);
    };
  }, [refresh]);

  const animatedStyle = useAnimatedStyle(() => {
    const progress = refresh.value;
    if (reduceMotion) {
      // 降级：只保留透明度，无位移。
      return { opacity: 0.45 + 0.55 * progress, transform: [] };
    }
    return {
      opacity: 0.45 + 0.55 * progress,
      transform: [{ translateY: (1 - progress) * LEADERBOARD_RISE }],
    };
  });

  const scoreColor = surface === 'felt' ? colors.onBaize : colors.ink;

  return (
    <Animated.View style={[styles.scoreHost, style, animatedStyle]}>
      <SerifText
        numberOfLines={1}
        style={[styles.scoreText, { fontSize, lineHeight: Math.round(fontSize * 1.25), color: scoreColor }]}
        accessibilityLabel={`${score} 分`}
      >
        {score}
      </SerifText>
    </Animated.View>
  );
}
