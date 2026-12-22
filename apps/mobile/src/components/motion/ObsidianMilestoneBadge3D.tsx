/**
 * 深森绿烫金 3D 里程碑结算徽章（Obsidian Milestone Badge 3D）。
 *
 * 行为约定：
 * - 全部徽章几何由 1 枚 Skia <Canvas> 绘制：外层八边形（poster.night 深底）→
 *   中层八边形（baizeDeep）→ 8 片交替明暗的梯形折面（baize / baizeLift）→
 *   内芯台面（baizeLift）；台面上是烫金双细环（poster.yellow 描边）、八芒星
 *   与 V 形桂冠（yellow 主体、cream 高光果）；Canvas 内零中文字形，仅纯几何；
 * - 高光扫掠：斜向高光带（poster.cream 的 LinearGradient，透明 → 半透明 →
 *   透明，positions 均匀）用 <Group clip> 裁切在八边形内，SharedValue sweep
 *   （0..1）驱动带子 translateX 从左扫到右，单次 700ms；
 * - 轻微 3D 视差：Pan 手势把位移映射到 tiltX / tiltY（钳制 ±1），经
 *   perspective 480 + rotateX / rotateY（Skia 变换单位为弧度，此处 ±0.14）
 *   驱动整枚徽章 Group；松手弹簧回正并触发一次高光扫掠；轻点（Tap）同样
 *   触发扫掠，Pan 与 Tap 经 Gesture.Exclusive 互斥；
 * - 手势只接管横向：`activeOffsetX(±10)` + `failOffsetY(±18)`，纵向滑屏直接
 *   放行给外层 ScrollView，绝不拦截页面滚动；
 * - 系统「移除动画」或展台「减弱动态」时：tilt 恒 0、无透视变换、sweep 不
 *   自动播放，点按仅给出 150ms 的透明度脉冲反馈，徽章保持静态端庄折面；
 * - 中文（标题 / 副标题）一律由外部 <SerifText> / <SansText> 渲染，颜色按
 *   surface：paper 用墨色（ink / ink2），felt 用台呢反白（onBaize / onBaize2）。
 *
 * 工艺红线：颜色只取 `../../theme`（poster 海报色仅作纯几何色块，不作界面色）；
 * 无 emoji；无 expo 渐变 / 模糊库；不写 fontFamily 字面量；Canvas 内无中文。
 */
import { useEffect, useMemo } from 'react';
import type { ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import {
  Canvas,
  Circle,
  Group,
  LinearGradient,
  Path,
  Rect,
  Skia,
  vec,
} from '@shopify/react-native-skia';
import type { SkPath, Transforms3d } from '@shopify/react-native-skia';

import { colors, SansText, SerifText } from '../../theme';
import { Hairline } from '../primitives';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';

/** ObsidianMilestoneBadge3D 的 props。 */
export interface ObsidianMilestoneBadge3DProps {
  /** 徽章边长（dp），默认 116。 */
  readonly size?: number;
  /** 标题（衬线，外部渲染），默认「白泽共读 · 十二日连读」。 */
  readonly title?: string;
  /** 副标题（无衬线，外部渲染），默认「十二月一日至十二月十二日 · 每日共读」。 */
  readonly subtitle?: string;
  /** 宿主底面：纸面用 paper（默认），台呢用 felt。 */
  readonly surface?: 'paper' | 'felt';
  /** 标题颜色覆盖（默认按 surface：paper→ink / felt→onBaize）；深底宿主传浅色。 */
  readonly titleColor?: string;
  /** 副标题颜色覆盖（默认按 surface：paper→ink2 / felt→onBaize2）。 */
  readonly subtitleColor?: string;
  /**
   * 页签可见性门控，默认 true。隐藏时卸下手势与 Canvas，
   * 只渲染 size×size 轻量占位，隐藏页签持有 0 个 Skia surface。
   */
  readonly active?: boolean;
  readonly style?: StyleProp<ViewStyle>;
}

/** 高光带斜角（弧度，约 -24°）。 */
const SWEEP_TILT_RAD = -0.42;
/** 高光扫掠时长（毫秒）。 */
const SWEEP_DURATION_MS = 700;
/** 视差最大倾角（弧度，约 8°）：Skia rotateX / rotateY 以弧度为单位。 */
const TILT_MAX_RAD = 0.14;
/** 视差透视距离。 */
const TILT_PERSPECTIVE = 480;
/** 拖动位移映射半径（dp）：tilt = 位移 / 半径，钳制 ±1。 */
const TILT_PAN_RANGE = 72;
/** 横向激活阈值（dp）与纵向放行阈值（dp）：纵向滑动直接交还外层 ScrollView。 */
const PAN_ACTIVE_OFFSET_X = 10;
const PAN_FAIL_OFFSET_Y = 18;
/** tilt 回正弹簧配置。 */
const TILT_SPRING = { damping: 16, stiffness: 140 } as const;
/** 八边形起始角（弧度）：22.5°，平边朝正上，形成宝石切面环带。 */
const OCTAGON_START_RAD = Math.PI / 8;
/** 徽章外围触控区：徽章本体 116 已大于 48，无需 hitSlop。 */
const BADGE_MIN_TOUCH_TARGET = 48;

/**
 * 从主题 cream 派生三档透明度的 RGBA 数组色（Color 联合类型允许 number[]），
 * 全程不手写十六进制色值。
 */
function buildSweepGradientColors(): number[][] {
  const cream = Array.from(Skia.Color(colors.poster.cream));
  const [r = 0, g = 0, b = 0] = cream;
  return [
    [r, g, b, 0],
    [r, g, b, 0.55],
    [r, g, b, 0],
  ];
}

/** 平边朝上的八边形轮廓。 */
function polygonPath(cx: number, cy: number, radius: number, startRad: number): SkPath {
  const path = Skia.Path.Make();
  for (let i = 0; i < 8; i += 1) {
    const angle = startRad + (i * Math.PI) / 4;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    if (i === 0) {
      path.moveTo(x, y);
    } else {
      path.lineTo(x, y);
    }
  }
  path.close();
  return path;
}

/** 折线 / 多边形：按点序连线，close 决定是否闭合。 */
function polylinePath(
  points: readonly (readonly [number, number])[],
  close: boolean,
): SkPath {
  const path = Skia.Path.Make();
  points.forEach(([x, y], index) => {
    if (index === 0) {
      path.moveTo(x, y);
    } else {
      path.lineTo(x, y);
    }
  });
  if (close) {
    path.close();
  }
  return path;
}

/** 星芒：spikes 个尖，内外半径交替。 */
function starPath(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  spikes: number,
  startRad: number,
): SkPath {
  const path = Skia.Path.Make();
  for (let i = 0; i < spikes * 2; i += 1) {
    const radius = i % 2 === 0 ? outerR : innerR;
    const angle = startRad + (i * Math.PI) / spikes;
    const x = cx + radius * Math.cos(angle);
    const y = cy + radius * Math.sin(angle);
    if (i === 0) {
      path.moveTo(x, y);
    } else {
      path.lineTo(x, y);
    }
  }
  path.close();
  return path;
}

/** 轴对齐菱形（桂冠叶片）。 */
function diamondPath(cx: number, cy: number, rx: number, ry: number): SkPath {
  const path = Skia.Path.Make();
  path.moveTo(cx, cy - ry);
  path.lineTo(cx + rx, cy);
  path.lineTo(cx, cy + ry);
  path.lineTo(cx - rx, cy);
  path.close();
  return path;
}

/** 徽章全部静态几何：随 size 变化重建，绘制期间零分配。 */
function buildBadgeGeometry(size: number) {
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size * 0.46;
  const rMid = size * 0.4;
  const rInner = size * 0.285;

  const octagonOuter = polygonPath(cx, cy, rOuter, OCTAGON_START_RAD);
  const octagonMid = polygonPath(cx, cy, rMid, OCTAGON_START_RAD);
  const octagonInner = polygonPath(cx, cy, rInner, OCTAGON_START_RAD);

  // 外环带 8 片梯形折面：中层边 ↔ 内芯边，相邻切面交替明暗，模拟宝石折面。
  const facets: SkPath[] = [];
  for (let i = 0; i < 8; i += 1) {
    const a0 = OCTAGON_START_RAD + (i * Math.PI) / 4;
    const a1 = OCTAGON_START_RAD + ((i + 1) * Math.PI) / 4;
    facets.push(
      polylinePath(
        [
          [cx + rMid * Math.cos(a0), cy + rMid * Math.sin(a0)],
          [cx + rMid * Math.cos(a1), cy + rMid * Math.sin(a1)],
          [cx + rInner * Math.cos(a1), cy + rInner * Math.sin(a1)],
          [cx + rInner * Math.cos(a0), cy + rInner * Math.sin(a0)],
        ],
        true,
      ),
    );
  }

  // 中心星芒（八芒）与桂冠：星芒略上移，桂冠 V 形居下，两支对称。
  const star = starPath(
    cx,
    cy - size * 0.03,
    size * 0.095,
    size * 0.038,
    8,
    OCTAGON_START_RAD,
  );
  const stemLeft = polylinePath(
    [
      [cx + size * 0.012, cy + size * 0.2],
      [cx - size * 0.05, cy + size * 0.175],
      [cx - size * 0.135, cy + size * 0.095],
    ],
    false,
  );
  const stemRight = polylinePath(
    [
      [cx - size * 0.012, cy + size * 0.2],
      [cx + size * 0.05, cy + size * 0.175],
      [cx + size * 0.135, cy + size * 0.095],
    ],
    false,
  );
  const leafLeftA = diamondPath(cx - size * 0.075, cy + size * 0.155, size * 0.032, size * 0.017);
  const leafLeftB = diamondPath(cx - size * 0.125, cy + size * 0.115, size * 0.03, size * 0.016);
  const leafRightA = diamondPath(cx + size * 0.075, cy + size * 0.155, size * 0.032, size * 0.017);
  const leafRightB = diamondPath(cx + size * 0.125, cy + size * 0.115, size * 0.03, size * 0.016);

  return {
    cx,
    cy,
    octagonOuter,
    octagonMid,
    octagonInner,
    facets,
    star,
    stemLeft,
    stemRight,
    leafLeftA,
    leafLeftB,
    leafRightA,
    leafRightB,
  };
}

/** 徽章标题 / 副标题颜色决策输入。 */
export interface MilestoneTextColorsInput {
  /** 宿主底面：paper（默认）或 felt。 */
  readonly surface?: 'paper' | 'felt';
  /** 显式标题色覆盖；提供时优先于 surface 默认值。 */
  readonly titleColor?: string;
  /** 显式副标题色覆盖；提供时优先于 surface 默认值。 */
  readonly subtitleColor?: string;
}

/** 徽章标题 / 副标题颜色决策结果。 */
export interface MilestoneTextColors {
  readonly titleColor: string;
  readonly subtitleColor: string;
}

/**
 * 徽章文字颜色决策纯函数（小问题 可读性修复）。
 *
 * 默认沿用既有口径：paper 用墨色（ink / ink2），felt 用台呢反白
 * （onBaize / onBaize2）；显式传入 `titleColor` / `subtitleColor` 时优先，
 * 供深色徽章底上的宿主（如冲榜赛成绩页的台呢地面）传浅色。
 */
export function resolveMilestoneTextColors(
  input: MilestoneTextColorsInput,
): MilestoneTextColors {
  const felt = input.surface === 'felt';
  return {
    titleColor: input.titleColor ?? (felt ? colors.onBaize : colors.ink),
    subtitleColor: input.subtitleColor ?? (felt ? colors.onBaize2 : colors.ink2),
  };
}

/**
 * 深森绿烫金 3D 里程碑结算徽章：八边形宝石折面 + 烫金纹章 + 高光扫掠与轻视差。
 */
export function ObsidianMilestoneBadge3D({
  size = 116,
  title = '白泽共读 · 十二日连读',
  subtitle = '十二月一日至十二月十二日 · 每日共读',
  surface = 'paper',
  titleColor,
  subtitleColor,
  active = true,
  style,
}: ObsidianMilestoneBadge3DProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();

  // 视差倾斜（-1..1）与高光扫掠进度（0..1）。
  const tiltX = useSharedValue(0);
  const tiltY = useSharedValue(0);
  const sweep = useSharedValue(0);
  // 降级态点按反馈：透明度脉冲，仅 reduceMotion 下使用。
  const pressPulse = useSharedValue(1);
  // reduceMotion 也要进 SharedValue：派生值 / 手势 worklet 只读共享值才能感知降级切换。
  const reducedMotionSV = useSharedValue(reduceMotion ? 1 : 0);

  useEffect(() => {
    reducedMotionSV.value = reduceMotion ? 1 : 0;
    if (!reduceMotion) {
      return;
    }
    // 切进降级：立刻收住所有在途动效，回到静态端庄姿态。
    cancelAnimation(tiltX);
    cancelAnimation(tiltY);
    cancelAnimation(sweep);
    tiltX.value = 0;
    tiltY.value = 0;
    sweep.value = 1;
  }, [reduceMotion, reducedMotionSV, sweep, tiltX, tiltY]);

  // 页签隐藏时收住全部在途动效：tilt 归零（sweep 不必归零），避免
  // 隐藏页签残留动画回调；返回时从静态姿态重新开始。
  useEffect(() => {
    if (active) {
      return;
    }
    cancelAnimation(tiltX);
    cancelAnimation(tiltY);
    cancelAnimation(sweep);
    tiltX.value = 0;
    tiltY.value = 0;
  }, [active, sweep, tiltX, tiltY]);

  const { geo, sweepColors } = useMemo(
    () => ({ geo: buildBadgeGeometry(size), sweepColors: buildSweepGradientColors() }),
    [size],
  );

  // 3D 视差：整体 transform 是一个 SharedValue（Recorder 只追踪顶层 prop）。
  // 降级时返回空变换，徽章完全静止。
  const tiltTransform = useDerivedValue<Transforms3d>(() => {
    if (reducedMotionSV.value === 1) {
      return [];
    }
    return [
      { perspective: TILT_PERSPECTIVE },
      { rotateX: -tiltY.value * TILT_MAX_RAD },
      { rotateY: tiltX.value * TILT_MAX_RAD },
    ];
  });

  // 高光带位移：sweep 0 → 1 单向扫过，1 对应带子已完全移出右侧（无跳变帧）。
  const sweepTransform = useDerivedValue<Transforms3d>(() => [
    { translateX: (sweep.value * 2 - 1) * size * 1.4 },
  ]);

  const badgeOpacityStyle = useAnimatedStyle(() => ({ opacity: pressPulse.value }));

  // 触发一次扫掠：先复位到 0 再起 700ms timing，同帧赋值不产生可见跳变。
  const playSweepWorklet = () => {
    'worklet';
    sweep.value = 0;
    sweep.value = withTiming(1, {
      duration: SWEEP_DURATION_MS,
      easing: Easing.inOut(Easing.quad),
    });
  };

  // 只接管横向轻拂：纵向移动超过阈值就让手势失败，滚动交还外层 ScrollView，
  // 横向位移映射到 tilt；松手弹簧回正并触发一次扫掠；降级态回调内不动任何动画值。
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-PAN_ACTIVE_OFFSET_X, PAN_ACTIVE_OFFSET_X])
        .failOffsetY([-PAN_FAIL_OFFSET_Y, PAN_FAIL_OFFSET_Y])
        .onUpdate((event) => {
          'worklet';
          if (reducedMotionSV.value === 1) {
            return;
          }
          tiltX.value = Math.max(-1, Math.min(1, event.translationX / TILT_PAN_RANGE));
          tiltY.value = Math.max(-1, Math.min(1, event.translationY / TILT_PAN_RANGE));
        })
        .onEnd(() => {
          'worklet';
          if (reducedMotionSV.value === 1) {
            return;
          }
          tiltX.value = withSpring(0, TILT_SPRING);
          tiltY.value = withSpring(0, TILT_SPRING);
          playSweepWorklet();
        }),
    [reducedMotionSV, sweep, tiltX, tiltY],
  );

  // 轻点：常态触发扫掠；降级态只给 150ms 透明度脉冲反馈。
  const tapGesture = useMemo(
    () =>
      Gesture.Tap().onEnd(() => {
        'worklet';
        if (reducedMotionSV.value === 1) {
          pressPulse.value = 0.82;
          pressPulse.value = withTiming(1, { duration: REDUCED_MOTION_DURATION_MS });
          return;
        }
        playSweepWorklet();
      }),
    [pressPulse, reducedMotionSV, sweep],
  );

  // Pan 优先：激活则 Tap 失败；Pan 未达阈值（点按）则由 Tap 接管。
  const combinedGesture = useMemo(
    () => Gesture.Exclusive(panGesture, tapGesture),
    [panGesture, tapGesture],
  );

  const textColors = resolveMilestoneTextColors({ surface, titleColor, subtitleColor });

  return (
    <View
      style={[styles.wrap, style]}
      accessibilityRole="image"
      accessibilityLabel={`${title}，${subtitle}`}
    >
      {active ? (
        <GestureDetector gesture={combinedGesture}>
          <Animated.View style={[styles.badgeSlot, badgeOpacityStyle]}>
            <Canvas
              style={{ width: size, height: size }}
              accessibilityElementsHidden
              importantForAccessibility="no"
            >
            <Group transform={tiltTransform} origin={vec(geo.cx, geo.cy)}>
              {/* Layer 1: gem tiers - deep base, mid tier, alternating facets, table */}
              <Path
                path={geo.octagonOuter}
                style="fill"
                color={colors.poster.night}
                start={0}
                end={1}
              />
              <Path
                path={geo.octagonMid}
                style="fill"
                color={colors.baizeDeep}
                start={0}
                end={1}
              />
              {geo.facets.map((path, index) => (
                <Path
                  key={`facet-${index}`}
                  path={path}
                  style="fill"
                  color={index % 2 === 0 ? colors.baize : colors.baizeLift}
                  start={0}
                  end={1}
                />
              ))}
              <Path
                path={geo.octagonInner}
                style="fill"
                color={colors.baizeLift}
                start={0}
                end={1}
              />

              {/* Layer 2: gilt double rings */}
              <Circle
                cx={geo.cx}
                cy={geo.cy}
                r={size * 0.235}
                style="stroke"
                strokeWidth={1.2}
                color={colors.poster.yellow}
              />
              <Circle
                cx={geo.cx}
                cy={geo.cy}
                r={size * 0.2}
                style="stroke"
                strokeWidth={1}
                color={colors.poster.yellow}
              />

              {/* Layer 3: eight-ray star + cream core */}
              <Path
                path={geo.star}
                style="fill"
                color={colors.poster.yellow}
                start={0}
                end={1}
              />
              <Circle
                cx={geo.cx}
                cy={geo.cy - size * 0.03}
                r={size * 0.014}
                style="fill"
                color={colors.poster.cream}
              />

              {/* Layer 4: laurel - V stems, gilt leaves, cream berries */}
              <Path
                path={geo.stemLeft}
                style="stroke"
                strokeWidth={1.5}
                color={colors.poster.yellow}
                start={0}
                end={1}
              />
              <Path
                path={geo.stemRight}
                style="stroke"
                strokeWidth={1.5}
                color={colors.poster.yellow}
                start={0}
                end={1}
              />
              <Path
                path={geo.leafLeftA}
                style="fill"
                color={colors.poster.yellow}
                start={0}
                end={1}
              />
              <Path
                path={geo.leafLeftB}
                style="fill"
                color={colors.poster.yellow}
                start={0}
                end={1}
              />
              <Path
                path={geo.leafRightA}
                style="fill"
                color={colors.poster.yellow}
                start={0}
                end={1}
              />
              <Path
                path={geo.leafRightB}
                style="fill"
                color={colors.poster.yellow}
                start={0}
                end={1}
              />
              <Circle
                cx={geo.cx - size * 0.135}
                cy={geo.cy + size * 0.095}
                r={size * 0.012}
                style="fill"
                color={colors.poster.cream}
              />
              <Circle
                cx={geo.cx + size * 0.135}
                cy={geo.cy + size * 0.095}
                r={size * 0.012}
                style="fill"
                color={colors.poster.cream}
              />

              {/* Layer 5: sheen sweep clipped to the octagon */}
              <Group clip={geo.octagonOuter}>
                <Group transform={sweepTransform} origin={vec(geo.cx, geo.cy)}>
                  <Group
                    transform={[{ rotate: SWEEP_TILT_RAD }]}
                    origin={vec(geo.cx, geo.cy)}
                  >
                    <Rect
                      x={geo.cx - size * 0.3}
                      y={geo.cy - size * 1.1}
                      width={size * 0.6}
                      height={size * 2.2}
                    >
                      <LinearGradient
                        start={vec(geo.cx - size * 0.3, geo.cy)}
                        end={vec(geo.cx + size * 0.3, geo.cy)}
                        colors={sweepColors}
                        positions={[0, 0.5, 1]}
                      />
                    </Rect>
                  </Group>
                </Group>
              </Group>
            </Group>
            </Canvas>
          </Animated.View>
        </GestureDetector>
      ) : (
        /* 页签隐藏：轻量占位，不挂 GestureDetector 与 Canvas，
         * 隐藏页签持有 0 个 Skia EGL surface；保持 size×size 高度，
         * 返回时布局零滚动跳动。 */
        <Animated.View style={styles.badgeSlot}>
          <View style={{ width: size, height: size }} />
        </Animated.View>
      )}

      {/* 全部中文由外部 RN 文字渲染，Canvas 内零字形 */}
      <SerifText numberOfLines={2} style={[styles.title, { color: textColors.titleColor }]}>
        {title}
      </SerifText>
      <SansText
        variant="caption"
        numberOfLines={2}
        style={[styles.subtitle, { color: textColors.subtitleColor }]}
      >
        {subtitle}
      </SansText>
      <Hairline surface={surface} style={styles.divider} />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    alignItems: 'center',
    // 徽章本体 116 见方，远超最小触控热区。
    minHeight: BADGE_MIN_TOUCH_TARGET,
  },
  badgeSlot: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 14.5,
    lineHeight: 20,
    textAlign: 'center',
    marginTop: 10,
  },
  subtitle: {
    textAlign: 'center',
    marginTop: 4,
  },
  divider: {
    width: 56,
    marginTop: 10,
  },
});
