/**
 * 共享元素书见卡展开（Shared Element Card Expand，T-236 动效组件）。
 *
 * 行为约定：
 * - 常态是一张纸面紧凑卡：小书封 + 眉题 + 两行金句 + 出处，整卡可点；
 * - 点按时先 `measureInWindow` 记录卡片在屏幕上的真实矩形，再用全屏 Modal
 *   把同一张卡从源矩形弹簧形变到垂直居中的匀称阅读目标框（高 300~368，
 *   360×800dp 上为 368），遮罩同步淡入到 0.94；
 * - 收起时反向形变回源矩形，弹簧结束（或被 150ms timing 收尾）后才卸载 Modal；
 * - 系统「移除动画」、展台「减弱动态」，或量到的源矩形无效时，不做几何位移，
 *   直接把四个共享值设为目标框，只做 150ms 透明度淡入淡出；
 * - 物理返回键与右上圆键都走同一条收起路径。
 *
 * 工艺红线：零 Skia、零模糊、零渐变；纸面零阴影零描边；颜色只取 `../../theme`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import {
  BackHandler,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { PosterHue, PosterMotif } from '@glint/core';
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { colors, radii, SansText, SerifText } from '../../theme';
import { Hairline, KeyCapsule, RoundKey } from '../primitives';
import { PosterCover } from '../PosterCover';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';

/** SharedElementCardExpand 的 props。 */
export interface SharedElementCardExpandProps {
  /** 金句原文。 */
  readonly quote: string;
  /** 出处书名。 */
  readonly bookTitle: string;
  /** 书封种子，默认 'shan-yue-ji'。 */
  readonly bookId?: string;
  /** 海报色，默认 'orange'。 */
  readonly hue?: PosterHue;
  /** 海报纹样，默认 'overlapping_discs'。 */
  readonly motif?: PosterMotif;
  /** 眉题，默认 '每日书见'。 */
  readonly insightTitle?: string;
  /** 展开后的原文段落感悟。 */
  readonly insightBody?: string;
  /** 点按「收藏这句灵感」后回调金句原文。 */
  readonly onFavorite?: (quote: string) => void;
  /**
   * 右侧兄弟动作位（如心形收藏）：与展开热区并列，绝不嵌套 Pressable
   * （嵌套按钮会破坏无障碍语义与命中判定）。
   */
  readonly trailingAction?: ReactElement;
  readonly style?: StyleProp<ViewStyle>;
  /** 展开态额外内容：渲染在分隔线之后、主按钮之前（附 16dp 上间距）。 */
  readonly expandedExtra?: ReactNode;
  /** 主按钮默认文案；`favoriteActive` 为 true 时仍显示「已收藏这句灵感」。 */
  readonly favoriteLabel?: string;
  /** 收藏态由宿主持有并回灌：只改按钮文案与无障碍标签，不改收藏逻辑。 */
  readonly favoriteActive?: boolean;
  /** 主按钮点按后是否收起；缺省 true 保持既有行为，传 false 由宿主决定。 */
  readonly collapseOnFavorite?: boolean;
  /** 展开态主按钮之后的附加内容（附 16dp 上间距）。 */
  readonly expandedFooter?: ReactNode;
  /** 真正进入展开态前触发一次（宿主可据此准备草稿等）。 */
  readonly onExpand?: () => void;
}

/** 目标框与屏幕左右缘的距离。 */
const TARGET_SIDE_MARGIN = 16;
/** 目标框与状态栏底部的最小距离。 */
const TARGET_TOP_GAP = 28;
/** 目标框高度扣掉的上下留白合计。 */
const TARGET_VERTICAL_RESERVE = 56;
/** 目标框最大高度：360×800dp 上是 368，展开后不再空出半个屏幕。 */
const TARGET_MAX_HEIGHT = 368;
/** 目标框最小高度：保证内部阅读区始终可用，正文过长时由既有 ScrollView 滚动。 */
const TARGET_MIN_HEIGHT = 300;
/** 遮罩最终不透明度：0.94 让背景底栏与标题彻底退隐。 */
const MASK_OPACITY = 0.94;
/** 展开 / 收起时遮罩淡变时长（ms）。 */
const MASK_DURATION_MS = 220;
/** 几何收起时长（ms）：干脆无回弹，保证 Modal 在 0.25 秒内卸载。 */
const COLLAPSE_DURATION_MS = 220;
/** 收起时细节内容淡出时长（ms）：前半程先让大字与关闭键干净消失。 */
const COLLAPSE_CONTENT_FADE_MS = 110;
/** 展开时细节内容淡入时长（ms）。 */
const EXPAND_CONTENT_FADE_MS = 180;
/** JS 侧卸载兜底计时器相对几何时长的余量（ms）。 */
const CLOSE_FALLBACK_MARGIN_MS = 50;
/** 常态小书封宽度。 */
const THUMBNAIL_WIDTH = 44;

/** 源卡片矩形（屏幕坐标，dp）。 */
interface SourceRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** 无效源矩形：宽高任一非正时降级为纯淡入淡出。 */
function isValidRect(rect: SourceRect): boolean {
  return rect.width > 0 && rect.height > 0;
}

/**
 * 书见灵感卡：从紧凑卡共享元素展开到全屏阅读层，再形变收回。
 */
export function SharedElementCardExpand({
  quote,
  bookTitle,
  bookId = 'shan-yue-ji',
  hue = 'orange',
  motif = 'overlapping_discs',
  insightTitle = '每日书见',
  insightBody,
  onFavorite,
  trailingAction,
  style,
  expandedExtra,
  favoriteLabel,
  favoriteActive = false,
  collapseOnFavorite = true,
  expandedFooter,
  onExpand,
}: SharedElementCardExpandProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  // insets / 窗口尺寸在 Modal 外取，避免 Modal 内拿不到 SafeAreaProvider。
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();

  const cardRef = useRef<View>(null);
  const sourceRectRef = useRef<SourceRect | null>(null);
  const visibleRef = useRef(false);
  const closingRef = useRef(false);
  const [visible, setVisible] = useState(false);

  // 展开前回调放进 ref：避免宿主传入内联函数时让 expand 的依赖抖动、重建动画闭包。
  const onExpandRef = useRef(onExpand);
  useEffect(() => {
    onExpandRef.current = onExpand;
  }, [onExpand]);

  // 目标框：左右各留 16，高度钳在 300~368 并垂直居中——展开后是匀称阅读卡，
  // 「收藏这句灵感」下方只留恰到好处的纸面呼吸留白，不再空出半个屏幕。
  const target = useMemo<SourceRect>(() => {
    const usableHeight = windowHeight - insets.top - insets.bottom - TARGET_VERTICAL_RESERVE;
    const height = Math.max(
      TARGET_MIN_HEIGHT,
      Math.min(TARGET_MAX_HEIGHT, usableHeight),
    );
    return {
      x: TARGET_SIDE_MARGIN,
      y:
        insets.top +
        Math.max(
          TARGET_TOP_GAP,
          Math.round((windowHeight - insets.top - insets.bottom - height) / 2),
        ),
      width: windowWidth - TARGET_SIDE_MARGIN * 2,
      height,
    };
  }, [insets.bottom, insets.top, windowHeight, windowWidth]);

  // 几何共享值：收起时回到源矩形，展开时补间到目标框。
  const top = useSharedValue(0);
  const left = useSharedValue(0);
  const cardWidth = useSharedValue(0);
  const cardHeight = useSharedValue(0);
  // 遮罩与卡片透明度：几何形变路径只动遮罩，降级路径两者都动。
  const maskOpacity = useSharedValue(0);
  const cardOpacity = useSharedValue(1);
  // 展开态内部详情内容的透明度：收起前 110ms 先淡出大字与关闭键，避免被小框硬裁。
  const contentOpacity = useSharedValue(0);
  // JS 侧卸载兜底计时器：即使动画回调意外丢失，也在 duration + 50ms 卸载 Modal。
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 圆角常量：位置随共享值变化，圆角在两端保持一致。
  const targetRadius = radii.card;

  const cardStyle = useAnimatedStyle(() => ({
    position: 'absolute',
    top: top.value,
    left: left.value,
    width: cardWidth.value,
    height: cardHeight.value,
    borderRadius: targetRadius,
  }));

  const maskStyle = useAnimatedStyle(() => ({ opacity: maskOpacity.value }));
  const fadeStyle = useAnimatedStyle(() => ({ opacity: cardOpacity.value }));
  const contentStyle = useAnimatedStyle(() => ({ opacity: contentOpacity.value }));

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  /** 动画结束后的真正卸载（必须回主线程执行）；同时清掉兜底计时器。 */
  const finishClose = useCallback(() => {
    clearCloseTimer();
    closingRef.current = false;
    visibleRef.current = false;
    setVisible(false);
  }, [clearCloseTimer]);

  // 组件卸载时清掉兜底计时器，避免卸载后仍触发 setState。
  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  /** 收起：细节内容先淡出，几何尺寸用无回弹 timing 缩回源框，带双重卸载保障。 */
  const collapse = useCallback(() => {
    // 收起中或根本没展开时直接忽略，防止连点把回调叠加两次。
    if (!visibleRef.current || closingRef.current) {
      return;
    }
    closingRef.current = true;
    const source = sourceRectRef.current;
    cancelAnimation(top);
    cancelAnimation(left);
    cancelAnimation(cardWidth);
    cancelAnimation(cardHeight);
    cancelAnimation(maskOpacity);
    cancelAnimation(cardOpacity);
    cancelAnimation(contentOpacity);

    const duration = reduceMotion ? REDUCED_MOTION_DURATION_MS : COLLAPSE_DURATION_MS;
    // 兜底：不依赖动画回调，duration + 50ms 后强制执行真正的卸载。
    clearCloseTimer();
    closeTimerRef.current = setTimeout(finishClose, duration + CLOSE_FALLBACK_MARGIN_MS);

    // 展开态的大号文字与右上关闭键在缩回前半程立刻干净淡出。
    contentOpacity.value = withTiming(0, {
      duration: Math.min(COLLAPSE_CONTENT_FADE_MS, duration),
      easing: Easing.out(Easing.quad),
    });
    maskOpacity.value = withTiming(0, { duration });

    if (reduceMotion || source === null || !isValidRect(source)) {
      cardOpacity.value = withTiming(0, { duration }, (finished) => {
        'worklet';
        if (finished) {
          runOnJS(finishClose)();
        }
      });
      return;
    }

    // 收起只用无回弹 timing：绝不 withSpring 拖尾，否则会亚像素微颤卡住全屏触摸。
    const slideConfig = { duration, easing: Easing.out(Easing.cubic) };
    top.value = withTiming(source.y, slideConfig);
    left.value = withTiming(source.x, slideConfig);
    cardWidth.value = withTiming(source.width, slideConfig);
    // 卡片本体在收起后半程淡出，衔接到 Modal 之下真实的源卡片上。
    cardOpacity.value = withDelay(
      duration / 2,
      withTiming(0, { duration: duration / 2, easing: Easing.in(Easing.quad) }),
    );
    // 只让最后一个共享值挂回调，避免重复卸载。
    cardHeight.value = withTiming(source.height, slideConfig, (finished) => {
      'worklet';
      if (finished) {
        runOnJS(finishClose)();
      }
    });
  }, [
    cardHeight,
    cardOpacity,
    cardWidth,
    clearCloseTimer,
    contentOpacity,
    finishClose,
    left,
    maskOpacity,
    reduceMotion,
    top,
  ]);

  /**
   * 展开：先量卡片在屏幕上的真实位置，写入共享值后挂载 Modal；
   * 量不到有效矩形时直接落到目标框，只做透明度淡入。
   */
  const expand = useCallback(() => {
    // 已展开或正在收起时忽略重复触发。
    if (visibleRef.current) {
      return;
    }
    // 清掉上一轮可能仍在等待的卸载兜底计时器，避免旧回调把新一轮 Modal 关掉。
    clearCloseTimer();
    // 展开前通知宿主一次（走 ref，因此不必进入依赖数组）。
    onExpandRef.current?.();
    const measuredCard = cardRef.current;
    const goTarget = (nextSource: SourceRect | null) => {
      sourceRectRef.current = nextSource;
      const degraded =
        reduceMotion || nextSource === null || !isValidRect(nextSource);
      if (degraded) {
        top.value = target.y;
        left.value = target.x;
        cardWidth.value = target.width;
        cardHeight.value = target.height;
        cardOpacity.value = 0;
        // 降级态没有几何放大过程，内容直接可见，只做整卡淡入。
        contentOpacity.value = 1;
      } else {
        top.value = nextSource.y;
        left.value = nextSource.x;
        cardWidth.value = nextSource.width;
        cardHeight.value = nextSource.height;
        cardOpacity.value = 1;
        // 展开态内容从透明开始，卡片到位过程中再平滑显露。
        contentOpacity.value = 0;
      }
      maskOpacity.value = 0;
      visibleRef.current = true;
      closingRef.current = false;
      setVisible(true);
    };

    if (measuredCard === null) {
      goTarget(null);
      return;
    }
    measuredCard.measureInWindow((x, y, width, height) => {
      goTarget({ x, y, width, height });
    });
  }, [
    cardHeight,
    cardOpacity,
    cardWidth,
    clearCloseTimer,
    contentOpacity,
    left,
    maskOpacity,
    reduceMotion,
    target,
    top,
  ]);

  // Modal 挂载后下一帧再补间到目标框（先让源矩形完成首帧布局）。
  useEffect(() => {
    if (!visible) {
      return undefined;
    }
    const degraded =
      reduceMotion ||
      sourceRectRef.current === null ||
      !isValidRect(sourceRectRef.current);

    const handle = requestAnimationFrame(() => {
      // 若 rAF 回调赶到时已开始收起，就不再起任何动画，避免把卡通层盖住。
      if (closingRef.current) {
        return;
      }
      maskOpacity.value = withTiming(MASK_OPACITY, {
        duration: reduceMotion ? REDUCED_MOTION_DURATION_MS : MASK_DURATION_MS,
      });
      if (degraded) {
        cardOpacity.value = withTiming(1, {
          duration: REDUCED_MOTION_DURATION_MS,
        });
        contentOpacity.value = withTiming(1, {
          duration: REDUCED_MOTION_DURATION_MS,
        });
        return;
      }
      const springConfig = { damping: 20, stiffness: 180 };
      top.value = withSpring(target.y, springConfig);
      left.value = withSpring(target.x, springConfig);
      cardWidth.value = withSpring(target.width, springConfig);
      cardHeight.value = withSpring(target.height, springConfig);
      // 详情内容在卡片放大过程中平滑显露，不再一开始就挤在源矩形里。
      contentOpacity.value = withTiming(1, {
        duration: EXPAND_CONTENT_FADE_MS,
        easing: Easing.out(Easing.quad),
      });
    });

    return () => {
      cancelAnimationFrame(handle);
    };
  }, [
    cardHeight,
    cardOpacity,
    cardWidth,
    contentOpacity,
    left,
    maskOpacity,
    reduceMotion,
    target,
    top,
    visible,
  ]);

  // 物理返回键：展开时拦截并收起。
  useEffect(() => {
    if (!visible) {
      return undefined;
    }
    const subscription = BackHandler.addEventListener(
      'hardwareBackPress',
      () => {
        collapse();
        return true;
      },
    );
    return () => subscription.remove();
  }, [collapse, visible]);

  /** 收藏金句回调；默认收藏后立即收起，宿主可传 `collapseOnFavorite={false}` 自行决定。 */
  const handleFavorite = useCallback(() => {
    onFavorite?.(quote);
    if (collapseOnFavorite) {
      collapse();
    }
  }, [collapse, collapseOnFavorite, onFavorite, quote]);

  const favoriteText = favoriteActive ? '已收藏这句灵感' : (favoriteLabel ?? '收藏这句灵感');

  return (
    <View style={style}>
      {/* 常态紧凑卡：展开热区为左侧兄弟 Pressable，右侧 trailingAction 并列，绝不嵌套按钮 */}
      <View
        ref={cardRef}
        collapsable={false}
        style={[styles.card, { paddingRight: trailingAction === undefined ? 14 : 8 }]}
      >
        <Pressable
          onPress={expand}
          accessibilityRole="button"
          accessibilityLabel={`展开灵感卡：${quote}`}
          style={({ pressed }) => [styles.expandPressArea, pressed ? styles.pressed : null]}
        >
          <PosterCover
            bookId={bookId}
            width={THUMBNAIL_WIDTH}
            hue={hue}
            motif={motif}
            showCoverTitle={false}
            accessibilityLabel={`书封：${bookTitle}`}
          />
          <View style={styles.cardBody}>
            <SansText variant="eyebrow" numberOfLines={1} style={styles.eyebrow}>
              {insightTitle}
            </SansText>
            <SerifText numberOfLines={2} style={styles.quote}>
              {quote}
            </SerifText>
            <SansText variant="caption" numberOfLines={1} style={styles.source}>
              {`摘自《${bookTitle}》`}
            </SansText>
          </View>
        </Pressable>
        {trailingAction === undefined ? null : (
          <View style={styles.trailingSlot}>{trailingAction}</View>
        )}
      </View>

      <Modal
        transparent
        visible={visible}
        animationType="none"
        statusBarTranslucent
        onRequestClose={collapse}
      >
        <View style={styles.modalRoot}>
          {/* 遮罩：点按空白处收起 */}
          <Animated.View
            pointerEvents="box-none"
            style={[StyleSheet.absoluteFill, styles.mask, maskStyle]}
          >
            <Pressable
              onPress={collapse}
              accessibilityRole="button"
              accessibilityLabel="收起灵感卡"
              style={StyleSheet.absoluteFill}
            />
          </Animated.View>

          {/* 共享元素卡片：从源矩形形变到目标框 */}
          <Animated.View
            style={[styles.expandedCard, cardStyle, fadeStyle]}
            accessibilityViewIsModal
          >
            <Animated.View style={[styles.expandedDetail, contentStyle]}>
              <ScrollView
                showsVerticalScrollIndicator={false}
                contentContainerStyle={[
                  styles.expandedContent,
                ]}
              >
                <View style={styles.expandedHeader}>
                  <SansText
                    variant="eyebrow"
                    numberOfLines={1}
                    style={styles.expandedEyebrow}
                  >
                    {insightTitle}
                  </SansText>
                  <RoundKey
                    icon={X}
                    accessibilityLabel="收起灵感卡"
                    onPress={collapse}
                  />
                </View>

                <SerifText style={styles.expandedQuote}>{quote}</SerifText>

                <Hairline style={styles.expandedHairline} />

                <SansText variant="meta" style={styles.expandedSource}>
                  {`摘自《${bookTitle}》`}
                </SansText>

                {insightBody === undefined || insightBody.trim().length === 0 ? null : (
                  <SansText variant="body" style={styles.expandedBody}>
                    {insightBody}
                  </SansText>
                )}

                {expandedExtra === undefined ? null : (
                  <View style={styles.expandedSlot}>{expandedExtra}</View>
                )}

                <KeyCapsule
                  label={favoriteText}
                  accessibilityLabel={favoriteText}
                  onPress={handleFavorite}
                  style={styles.expandedKey}
                />

                {expandedFooter === undefined ? null : (
                  <View style={styles.expandedSlot}>{expandedFooter}</View>
                )}
              </ScrollView>
            </Animated.View>
          </Animated.View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    // 常态卡自然高度已超过 82dp，远超 48dp 最小热区。
    // 绝不加 overflow:'hidden'：HeartParticleSprayBurst 的 120×120 粒子层
    // 需要溢出卡外扩散，裁切会切掉粒子。
    minHeight: 82,
    paddingVertical: 12,
    paddingLeft: 14,
    borderRadius: radii.card,
    backgroundColor: colors.sheet,
  },
  expandPressArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 14,
    minHeight: 48,
  },
  trailingSlot: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingLeft: 8,
  },
  pressed: {
    opacity: 0.85,
  },
  cardBody: {
    flex: 1,
    justifyContent: 'center',
  },
  eyebrow: {
    color: colors.ink3,
  },
  quote: {
    marginTop: 4,
    fontSize: 16,
    lineHeight: 22,
    color: colors.ink,
  },
  source: {
    marginTop: 6,
    color: colors.ink2,
  },
  modalRoot: {
    flex: 1,
  },
  mask: {
    backgroundColor: colors.baizeDeep,
  },
  expandedCard: {
    backgroundColor: colors.sheet,
    overflow: 'hidden',
  },
  expandedDetail: {
    flex: 1,
  },
  expandedContent: {
    paddingHorizontal: 22,
    paddingTop: 10,
    paddingBottom: 22,
  },
  expandedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  expandedEyebrow: {
    flexShrink: 1,
    color: colors.ink3,
  },
  expandedQuote: {
    marginTop: 10,
    fontSize: 21,
    lineHeight: 29,
    color: colors.ink,
  },
  expandedHairline: {
    marginVertical: 18,
  },
  expandedSource: {
    color: colors.ink2,
  },
  expandedBody: {
    marginTop: 14,
    color: colors.ink2,
  },
  expandedSlot: {
    marginTop: 16,
  },
  expandedKey: {
    marginTop: 24,
  },
});
