/**
 * 横向 3D 透视书架（Vinyl 3D Perspective Shelf，Tier 1 动效组件）。
 *
 * 行为约定：
 * - 一本书一张书封，沿横向排开；连续下标 `scrollIndex` 是浮点 SharedValue，
 *   每张挂载书封按 `offset = index - scrollIndex` 算透视位姿：
 *   `perspective: 900` 恒为 transform 第 0 项，随后 translateX、rotateY（钳在正负 44 度）、scale；
 * - 严格窗口化：只在跨整数边界时 `runOnJS` 一次把居中下标同步到 JS，
 *   React 树里只挂载与居中下标相距不超过 2 的书封（同屏最多 5 张 SVG 封面）；
 * - 横向拖动按铁律配置 `activeOffsetX([-12, 12])` 与 `failOffsetY([-18, 18])`，
 *   否则外层纵向滚动会死锁；松手按速度投射整数下标并弹簧吸附；
 * - 轻点居中书封直接打开，轻点侧边书封先平滑居中；左右圆键逐册移动；
 * - 系统「移除动画」或展台「减弱动态」时关闭 perspective 与 rotateY，
 *   退化为平面横向位移，吸附与居中改用 150ms 平稳过渡；
 * - 窗口内挂载的书封一律 100% 不透明（实体纸封，绝不透底）；
 * - 窗口约 220dp 总高（舞台约 153dp + 紧凑信息区 3 行），
 *   信息区控件紧凑居中（28dp 圆键 + 位置标签 + 详情入口）。
 *
 * 工艺红线：不引第三方绘图库、不做模糊、不做渐变、不用图片、不用表情符号图标；
 * 全文件不出现任何投影类样式属性；颜色只取 `../../theme`；中文文案只用常见规范汉字。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import Animated, {
  Easing,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import type { SharedValue } from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import type { PosterHue, PosterMotif } from '@glint/core';

import { colors, SansText, SerifText, spacing } from '../../theme';
import { PosterCover } from '../PosterCover';
import { RoundKey } from '../primitives';
import { REDUCED_MOTION_DURATION_MS, useEffectiveReducedMotion } from './ReducedMotionContext';

/** 书架上一本书的数据。 */
export interface VinylShelfBook {
  readonly bookId: string;
  readonly title: string;
  readonly author: string;
  /** 阅读进度，0..1。 */
  readonly progress: number;
  /** 一句话简介。 */
  readonly intro: string;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
}

/** 默认 20 本经典中文藏书：前 8 本与展台 `BOOKS` 的 bookId / title / hue / motif 逐字对齐。 */
export const DEFAULT_VINYL_SHELF_BOOKS: readonly VinylShelfBook[] = [
  {
    bookId: 'shan-yue-ji',
    title: '山月记',
    author: '中岛敦',
    progress: 0.62,
    intro: '一个书生化虎的自省故事',
    hue: 'orange',
    motif: 'overlapping_discs',
  },
  {
    bookId: 'ren-jian-cao-mu',
    title: '人间草木',
    author: '汪曾祺',
    progress: 1,
    intro: '草木虫鱼里的旧日闲情',
    hue: 'leaf',
    motif: 'leaf_fan',
  },
  {
    bookId: 'bian-cheng',
    title: '边城',
    author: '沈从文',
    progress: 0.28,
    intro: '湘西水边一段清浅初恋',
    hue: 'cobalt',
    motif: 'stacked_bars',
  },
  {
    bookId: 'bei-ying',
    title: '背影',
    author: '朱自清',
    progress: 1,
    intro: '父亲背影里藏着的离别',
    hue: 'plum',
    motif: 'compass_star',
  },
  {
    bookId: 'ya-she-xiao-pin',
    title: '雅舍小品',
    author: '梁实秋',
    progress: 0.44,
    intro: '雅舍之中谈吃谈闲谈人',
    hue: 'yellow',
    motif: 'arch_window',
  },
  {
    bookId: 'wei-cheng',
    title: '围城',
    author: '钱钟书',
    progress: 0.15,
    intro: '围在城里的人想冲出去',
    hue: 'rose',
    motif: 'diagonal_ribbon',
  },
  {
    bookId: 'yue-xia-xiao-jing',
    title: '月下小景',
    author: '沈从文',
    progress: 0.7,
    intro: '月下小景里的人间情事',
    hue: 'pink',
    motif: 'overlapping_discs',
  },
  {
    bookId: 'deng-xia-man-bi',
    title: '灯下漫笔',
    author: '鲁迅',
    progress: 1,
    intro: '灯下提笔写下的旧杂感',
    hue: 'mint',
    motif: 'arch_window',
  },
  {
    bookId: 'zhao-hua-xi-shi',
    title: '朝花夕拾',
    author: '鲁迅',
    progress: 0.36,
    intro: '从百草园到三味书屋的旧事',
    hue: 'yellow',
    motif: 'leaf_fan',
  },
  {
    bookId: 'na-han',
    title: '呐喊',
    author: '鲁迅',
    progress: 0.52,
    intro: '铁屋里先醒者的呼喊',
    hue: 'cobalt',
    motif: 'compass_star',
  },
  {
    bookId: 'luo-tuo-xiang-zi',
    title: '骆驼祥子',
    author: '老舍',
    progress: 0.24,
    intro: '车夫祥子一生的挣扎',
    hue: 'plum',
    motif: 'stacked_bars',
  },
  {
    bookId: 'gu-xiang',
    title: '故乡',
    author: '鲁迅',
    progress: 0.66,
    intro: '回望故土时的人事变迁',
    hue: 'mint',
    motif: 'diagonal_ribbon',
  },
  {
    bookId: 'xiao-ju-deng',
    title: '小桔灯',
    author: '冰心',
    progress: 0.81,
    intro: '一盏小桔灯照见童心',
    hue: 'rose',
    motif: 'arch_window',
  },
  {
    bookId: 'ji-xiao-du-zhe',
    title: '寄小读者',
    author: '冰心',
    progress: 0.43,
    intro: '写给小朋友的温柔书信',
    hue: 'pink',
    motif: 'overlapping_discs',
  },
  {
    bookId: 'xiang-xing-san-ji',
    title: '湘行散记',
    author: '沈从文',
    progress: 0.58,
    intro: '湘西水路沿途的见闻',
    hue: 'orange',
    motif: 'leaf_fan',
  },
  {
    bookId: 'bai-yang-dian-ji-shi',
    title: '白洋淀纪事',
    author: '孙犁',
    progress: 0.34,
    intro: '白洋淀边渔民的抗战',
    hue: 'leaf',
    motif: 'stacked_bars',
  },
  {
    bookId: 'shou-jie',
    title: '受戒',
    author: '汪曾祺',
    progress: 0.72,
    intro: '受戒之后仍守着天真',
    hue: 'cobalt',
    motif: 'compass_star',
  },
  {
    bookId: 'qi-wang',
    title: '棋王',
    author: '阿城',
    progress: 0.47,
    intro: '棋盘之上见人间高手',
    hue: 'plum',
    motif: 'diagonal_ribbon',
  },
  {
    bookId: 'ping-fan-de-shi-jie',
    title: '平凡的世界',
    author: '路遥',
    progress: 0.19,
    intro: '黄土高原上的普通人',
    hue: 'yellow',
    motif: 'overlapping_discs',
  },
  {
    bookId: 'hu-lan-he-chuan',
    title: '呼兰河传',
    author: '萧红',
    progress: 0.88,
    intro: '呼兰河边小城的旧事',
    hue: 'mint',
    motif: 'leaf_fan',
  },
];

/** Vinyl3dPerspectiveShelf 的 props。 */
export interface Vinyl3dPerspectiveShelfProps {
  /** 书目；缺省用内置 20 本中文藏书。 */
  readonly books?: readonly VinylShelfBook[];
  /** 初始居中下标，越界自动夹取。 */
  readonly initialIndex?: number;
  /** 轻点居中书封或「翻看这本书」时回调。 */
  readonly onSelectBook?: (book: VinylShelfBook) => void;
  /** 居中书目跨整数变化时回调一次。 */
  readonly onFocusChange?: (book: VinylShelfBook) => void;
  /** 宿主底面：纸面用 paper（默认），台呢用 felt。 */
  readonly surface?: 'paper' | 'felt';
  readonly style?: StyleProp<ViewStyle>;
}

/** 书封宽度（dp）；高度按 1 : 1.41 推导，约 141。 */
const COVER_WIDTH = 100;
/** 书封高度（dp）。 */
const COVER_HEIGHT = COVER_WIDTH * 1.41;
/** 舞台高度：书封高度加上下各 6 的呼吸位，约 153。 */
const STAGE_HEIGHT = COVER_HEIGHT + 12;
/** 书封在舞台内的顶部偏移（垂直居中）。 */
const STAGE_TOP = (STAGE_HEIGHT - COVER_HEIGHT) / 2;
/** 相邻书封的横向步距（dp）：72 让右侧四字书名完整露出，不被中心书封压住。 */
const CARD_GAP = 72;
/** 透视距离：必须是 transform 数组第 0 项。 */
const PERSPECTIVE = 900;
/** 每偏离一册的 rotateY 角度。 */
const ROTATE_STEP = 18;
/** rotateY 钳制上限（度）。 */
const MAX_ROTATE_Y = 44;
/** 每偏离一册的缩放衰减。 */
const SCALE_STEP = 0.06;
/** 缩放下限。 */
const MIN_SCALE = 0.8;
/**
 * 每偏离一册的透明度衰减：恒为 0。
 *
 * 书封是实体纸封，窗口内一律 100% 不透明：半透明会让底色发白、
 * 白字对比度跌破 WCAG 4.5:1，并与相邻书封互相透底。
 */
const OPACITY_STEP = 0;
/** 层级基数。 */
const BASE_Z_INDEX = 100;
/** 每偏离一册的层级衰减。 */
const Z_INDEX_STEP = 15;
/** 渲染窗口半径：只挂载与居中下标相距不超过 2 的书封（同屏最多 5 张 SVG 封面）。 */
const WINDOW_RADIUS = 2;
/** 弹簧吸附配置。 */
const SPRING_CONFIG = { damping: 18, stiffness: 170 } as const;
/** 松手速度投射系数（秒）。 */
const VELOCITY_PROJECTION_SECONDS = 0.06;

/** 把值夹进闭区间（只在 JS 侧调用；worklet 内一律内联 Math.min / Math.max）。 */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 单本书封卡片的 props。 */
interface ShelfBookPosterProps {
  readonly index: number;
  readonly book: VinylShelfBook;
  readonly scrollIndex: SharedValue<number>;
  readonly reduceMotion: boolean;
  readonly onPressCard: (index: number) => void;
}

/**
 * 窗口内的一张书封：按连续下标算 3D 位姿，memo 化后只随 props 变化重渲染。
 *
 * 正常态 transform 依次为 perspective / translateX / rotateY / scale；
 * 降级态去掉 perspective、rotateY 与 scale，只留平面横向位移与轻微透明度。
 */
const ShelfBookPoster = memo(function ShelfBookPoster({
  index,
  book,
  scrollIndex,
  reduceMotion,
  onPressCard,
}: ShelfBookPosterProps): ReactElement {
  const posterStyle = useAnimatedStyle(() => {
    const offset = index - scrollIndex.value;
    const distance = Math.abs(offset);
    const translateX = offset * CARD_GAP;
    const scale = Math.max(MIN_SCALE, 1 - distance * SCALE_STEP);
    const opacity = Math.max(0, 1 - distance * OPACITY_STEP);
    const zIndex = Math.round(BASE_Z_INDEX - distance * Z_INDEX_STEP);

    // 降级：关闭 perspective 与 rotateY，只留平面横向位移（书封仍 100% 不透明）。
    if (reduceMotion) {
      return {
        transform: [{ translateX }],
        opacity,
        zIndex,
      };
    }

    const rotateY = Math.max(-MAX_ROTATE_Y, Math.min(MAX_ROTATE_Y, offset * ROTATE_STEP));
    return {
      transform: [
        { perspective: PERSPECTIVE },
        { translateX },
        { rotateY: `${rotateY}deg` },
        { scale },
      ],
      opacity,
      zIndex,
    };
  });

  const handlePress = useCallback(() => {
    onPressCard(index);
  }, [index, onPressCard]);

  return (
    <Animated.View style={[styles.cardSlot, posterStyle]}>
      <Pressable
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={`${book.title}，${book.author}`}
        style={styles.cardPress}
      >
        <PosterCover
          bookId={book.bookId}
          width={COVER_WIDTH}
          title={book.title}
          hue={book.hue}
          motif={book.motif}
          showCoverTitle
        />
      </Pressable>
    </Animated.View>
  );
});

/**
 * 横向 3D 透视书架：拖动、侧点、圆键三种方式切换居中书目。
 */
export function Vinyl3dPerspectiveShelf({
  books = DEFAULT_VINYL_SHELF_BOOKS,
  initialIndex,
  onSelectBook,
  onFocusChange,
  surface = 'paper',
  style,
}: Vinyl3dPerspectiveShelfProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const felt = surface === 'felt';
  const bookCount = books.length;
  const maxIndex = Math.max(0, bookCount - 1);
  const startIndex = clamp(Math.round(initialIndex ?? 0), 0, maxIndex);

  // 连续下标：拖动期间每帧更新，松手后弹簧（或降级 timing）吸附到整数。
  const scrollIndex = useSharedValue(startIndex);
  // 拖拽起点下标快照。
  const panStartIndex = useSharedValue(startIndex);
  // 最近一次跨整数落定的居中下标，供去重与窗口化判断使用。
  const lastWindowCenter = useSharedValue(startIndex);

  const [windowCenterIndex, setWindowCenterIndex] = useState(startIndex);

  // 窗口化铁律：只在跨整数边界时 runOnJS 一次，绝不每帧回传。
  useAnimatedReaction(
    () => Math.round(scrollIndex.value),
    (rounded, previous) => {
      if (previous !== null && rounded !== previous) {
        lastWindowCenter.value = rounded;
        runOnJS(setWindowCenterIndex)(rounded);
      }
    },
  );

  // 回调存进 ref，避免父级每次渲染换了函数引用就把手势重建一遍。
  const onFocusChangeRef = useRef(onFocusChange);
  const onSelectBookRef = useRef(onSelectBook);
  useEffect(() => {
    onFocusChangeRef.current = onFocusChange;
    onSelectBookRef.current = onSelectBook;
  }, [onFocusChange, onSelectBook]);

  // 焦点回调：居中下标跨整数变化时触发一次（挂载时不重复通知初始书目）。
  // windowCenterIndex 只在跨整数边界更新，因此这里天然不会每帧触发。
  const reportedIndexRef = useRef(startIndex);
  useEffect(() => {
    if (reportedIndexRef.current === windowCenterIndex) {
      return;
    }
    reportedIndexRef.current = windowCenterIndex;
    const book = books[windowCenterIndex];
    if (book !== undefined) {
      onFocusChangeRef.current?.(book);
    }
  }, [books, windowCenterIndex]);

  /**
   * 藏书动态增删：保持焦点书不变，并把连续下标重新对齐到它的新位置；
   * 原焦点书被删除时夹到 0..maxIndex，绝不越界。首次挂载不调整。
   */
  const bookIdsRef = useRef<readonly string[]>(books.map((book) => book.bookId));
  useEffect(() => {
    const previousIds = bookIdsRef.current;
    const nextIds = books.map((book) => book.bookId);
    if (
      previousIds.length === nextIds.length &&
      previousIds.every((bookId, index) => bookId === nextIds[index])
    ) {
      return;
    }
    bookIdsRef.current = nextIds;
    if (previousIds.length === 0) {
      return;
    }
    const focusedId = previousIds[windowCenterIndex];
    const foundIndex =
      focusedId === undefined ? -1 : nextIds.findIndex((bookId) => bookId === focusedId);
    const target = foundIndex < 0 ? 0 : foundIndex;
    const clamped = clamp(target, 0, maxIndex);
    if (clamped !== windowCenterIndex) {
      setWindowCenterIndex(clamped);
    }
    // 焦点书未变（只是位置变化）时不触发 onFocusChange，避免书架自己「报点」。
    reportedIndexRef.current = clamped;
    scrollIndex.value = reduceMotion
      ? withTiming(clamped, {
          duration: REDUCED_MOTION_DURATION_MS,
          easing: Easing.out(Easing.quad),
        })
      : withSpring(clamped, SPRING_CONFIG);
    lastWindowCenter.value = clamped;
  }, [books, lastWindowCenter, maxIndex, reduceMotion, scrollIndex, windowCenterIndex]);

  /** 落定到指定下标：同步窗口中心（重复值由 React 自行去重）。 */
  const commitFocus = useCallback((target: number) => {
    setWindowCenterIndex(target);
  }, []);

  /** 平滑居中到指定下标：常态弹簧，降级 150ms timing。 */
  const settleToIndex = useCallback(
    (target: number) => {
      const next = clamp(target, 0, maxIndex);
      scrollIndex.value = reduceMotion
        ? withTiming(next, {
            duration: REDUCED_MOTION_DURATION_MS,
            easing: Easing.out(Easing.quad),
          })
        : withSpring(next, SPRING_CONFIG);
      return next;
    },
    [maxIndex, reduceMotion, scrollIndex],
  );

  /** 轻点书封：已在中心则打开，否则先平滑居中。 */
  const handlePressCard = useCallback(
    (index: number) => {
      if (index === Math.round(scrollIndex.value)) {
        const book = books[index];
        if (book !== undefined) {
          onSelectBookRef.current?.(book);
        }
        return;
      }
      settleToIndex(index);
    },
    [books, scrollIndex, settleToIndex],
  );

  /** 圆键逐册移动：边界自然钳制。 */
  const stepBy = useCallback(
    (delta: number) => {
      const current = Math.round(scrollIndex.value);
      settleToIndex(clamp(current + delta, 0, maxIndex));
    },
    [maxIndex, scrollIndex, settleToIndex],
  );

  const goPrev = useCallback(() => {
    stepBy(-1);
  }, [stepBy]);
  const goNext = useCallback(() => {
    stepBy(1);
  }, [stepBy]);

  // 横向拖拽：铁律配置 activeOffsetX([-12, 12]) 与 failOffsetY([-18, 18])。
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-12, 12])
        .failOffsetY([-18, 18])
        .onBegin(() => {
          panStartIndex.value = scrollIndex.value;
        })
        .onUpdate((event) => {
          scrollIndex.value = Math.max(
            0,
            Math.min(maxIndex, panStartIndex.value - event.translationX / CARD_GAP),
          );
        })
        .onEnd((event) => {
          const projected =
            scrollIndex.value - (event.velocityX * VELOCITY_PROJECTION_SECONDS) / CARD_GAP;
          const target = Math.round(Math.max(0, Math.min(maxIndex, projected)));
          scrollIndex.value = reduceMotion
            ? withTiming(target, {
                duration: REDUCED_MOTION_DURATION_MS,
                easing: Easing.out(Easing.quad),
              })
            : withSpring(target, SPRING_CONFIG);
          runOnJS(commitFocus)(target);
        }),
    [commitFocus, maxIndex, panStartIndex, reduceMotion, scrollIndex],
  );

  const focusedIndex = clamp(windowCenterIndex, 0, maxIndex);
  const focusedBook = books[focusedIndex];
  const percent = Math.round((focusedBook?.progress ?? 0) * 100);
  const positionLabel =
    bookCount === 0 ? '暂无藏书' : `第 ${focusedIndex + 1} / ${bookCount} 册`;
  const titleColor = felt ? colors.onBaize : colors.ink;
  const metaColor = felt ? colors.onBaize2 : colors.ink2;
  const captionColor = felt ? colors.onBaize3 : colors.ink3;

  const handleOpenBook = useCallback(() => {
    if (focusedBook !== undefined) {
      onSelectBookRef.current?.(focusedBook);
    }
  }, [focusedBook]);

  // 严格窗口化：先过滤出窗口数组，再 map；窗口外书封完全不挂载。
  const visibleBooks = useMemo(
    () =>
      books
        .map((book, index) => ({ book, index }))
        .filter(({ index }) => Math.abs(index - windowCenterIndex) <= WINDOW_RADIUS),
    [books, windowCenterIndex],
  );

  return (
    <View style={style}>
      <View style={styles.stage}>
        <GestureDetector gesture={panGesture}>
          <View style={styles.stageInner}>
            {visibleBooks.map(({ book, index }) => (
              <ShelfBookPoster
                key={book.bookId}
                index={index}
                book={book}
                scrollIndex={scrollIndex}
                reduceMotion={reduceMotion}
                onPressCard={handlePressCard}
              />
            ))}
          </View>
        </GestureDetector>
      </View>

      <View style={styles.info}>
        <SerifText variant="name" numberOfLines={1} style={{ color: titleColor }}>
          {focusedBook?.title ?? ''}
        </SerifText>
        <SansText variant="caption" numberOfLines={1} style={{ color: metaColor }}>
          {`${focusedBook?.author ?? ''} · 读了 ${percent}%`}
        </SansText>
        <View style={styles.controlsRow}>
          <RoundKey
            icon={ChevronLeft}
            size={28}
            compactLayout
            onPress={goPrev}
            accessibilityLabel="上一册"
            surface={surface}
          />
          <View style={styles.controlsMeta}>
            <SansText variant="caption" style={{ color: captionColor }}>
              {positionLabel}
            </SansText>
            <Pressable
              onPress={handleOpenBook}
              hitSlop={{ top: 16, bottom: 16, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="翻看这本书"
            >
              <SansText variant="link" style={{ color: felt ? colors.onBaize2 : colors.link }}>
                详情
              </SansText>
            </Pressable>
          </View>
          <RoundKey
            icon={ChevronRight}
            size={28}
            compactLayout
            onPress={goNext}
            accessibilityLabel="下一册"
            surface={surface}
          />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  stage: {
    height: STAGE_HEIGHT,
    overflow: 'visible',
  },
  stageInner: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardSlot: {
    position: 'absolute',
    top: STAGE_TOP,
    left: '50%',
    width: COVER_WIDTH,
    marginLeft: -COVER_WIDTH / 2,
  },
  cardPress: {
    width: COVER_WIDTH,
  },
  info: {
    alignItems: 'center',
    marginTop: spacing.s4,
    rowGap: spacing.s2,
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    columnGap: spacing.s12,
    marginTop: spacing.s6,
  },
  controlsMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: spacing.s16,
  },
});
