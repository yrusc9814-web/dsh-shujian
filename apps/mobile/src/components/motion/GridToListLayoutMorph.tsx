/**
 * 书架「海报架 / 详单」布局形变（Grid to List Layout Morph，T-236 动效组件）。
 *
 * 行为约定：
 * - 顶行两枚 Chip 切换「海报架」（四列书架）与「详单」（通栏清单），右侧文案显示册数；
 * - 海报架直接复用 `resolveShelfLayout` 的四列度量与 `ShelfItem`，负外边距抵消外层
 *   `FolioSheet` 的 feed 内边距，保证封面列与 sheet 左右缘对齐；
 * - 详单每行是「小书封 + 书名 + 进度说明 + 细进度条」，整行可点，行间只隔 `Hairline`；
 * - 切换时只做单容器过渡：内容容器在 `useLayoutEffect` 里于新模式提交同一帧从 0 淡入到 1，
 *   条目本身不再挂 `entering` / `exiting`，旧分支绝不作为退场幽灵视图多驻留；
 * - 系统「移除动画」或展台「减弱动态」时，`layout` 置空，淡入仍保留。
 *
 * 工艺红线：零 Skia、零模糊、零渐变；纸面零阴影零描边（只有 `Hairline`）；
 * 颜色只取 `../../theme`，中文文案只用常见规范汉字。
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import type { PosterHue, PosterMotif } from '@glint/core';
import Animated, {
  cancelAnimation,
  Easing,
  LinearTransition,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { colors, resolveShelfLayout, SansText, SerifText } from '../../theme';
import { Chip, Hairline, ProgressLine } from '../primitives';
import { PosterCover } from '../PosterCover';
import { ShelfItem } from '../ShelfItem';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';

/** 布局模式：海报架 / 详单。 */
export type ShelfMorphMode = 'grid' | 'list';

/** 书架条目数据。 */
export interface ShelfMorphBook {
  readonly bookId: string;
  readonly title: string;
  /** 阅读进度，0..1。 */
  readonly progress: number;
  /** 说明文案（作者 / 最近阅读等）；详单缺省时按进度自动生成。 */
  readonly caption?: string;
  /** 四列海报架窄列专用的缩短文案；缺省时回落 `caption`（详单始终用完整 `caption`）。 */
  readonly compactCaption?: string;
  readonly hue?: PosterHue;
  readonly motif?: PosterMotif;
}

/** GridToListLayoutMorph 的 props。 */
export interface GridToListLayoutMorphProps {
  readonly books: readonly ShelfMorphBook[];
  /** 初始模式，默认海报架。 */
  readonly initialMode?: ShelfMorphMode;
  readonly onSelectBook?: (bookId: string) => void;
  readonly onModeChange?: (mode: ShelfMorphMode) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** 外层 `FolioSheet` 的 feed 内边距（与主题不变式一致，只作注释常量）。 */
const SHEET_FEED_PADDING = 20;
/** 海报架每行 4 本。 */
const GRID_COLUMNS = 4;
/** 海报架行间距。 */
const GRID_ROW_GAP = 16;
/** 详单行间距。 */
const LIST_ROW_GAP = 14;
/** 详单小书封宽度。 */
const LIST_COVER_WIDTH = 40;
/** 顶行 Chip 与内容之间的呼吸间距（dp）。 */
const CONTENT_TOP_GAP = 16;
/** 板上热区：32dp 的 Chip 视觉高度补到 48。 */
const HIT_SLOP_8 = { top: 8, bottom: 8, left: 8, right: 8 } as const;

/** 按 4 本切行，空数组返回空行表。 */
function chunkBooks(books: readonly ShelfMorphBook[]): readonly (readonly ShelfMorphBook[])[] {
  const rows: ShelfMorphBook[][] = [];
  for (let start = 0; start < books.length; start += GRID_COLUMNS) {
    rows.push(books.slice(start, start + GRID_COLUMNS));
  }
  return rows;
}

/** 详单说明：优先调用方 caption，否则按进度生成自然文案。 */
function listCaption(book: ShelfMorphBook): string {
  if (typeof book.caption === 'string' && book.caption.trim().length > 0) {
    return book.caption;
  }
  const percent = Math.round(
    Math.min(1, Math.max(0, Number.isFinite(book.progress) ? book.progress : 0)) * 100,
  );
  return percent >= 100 ? '已读完' : `读了 ${percent}%`;
}

/**
 * 书架海报架 / 详单形变：同一份书目在两种排布间弹簧重排。
 */
export function GridToListLayoutMorph({
  books,
  initialMode = 'grid',
  onSelectBook,
  onModeChange,
  style,
}: GridToListLayoutMorphProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const { width } = useWindowDimensions();
  const [mode, setMode] = useState<ShelfMorphMode>(initialMode);
  // 是否发生过真正的模式切换：首次挂载不注册任何未使用的 layout transition。
  const [hasSwitched, setHasSwitched] = useState(false);

  const shelf = resolveShelfLayout(width);
  const rows = useMemo(() => chunkBooks(books), [books]);

  // 内容容器整体透明度：切换模式后在新视图树提交的同一帧从 0 淡入到 1。
  const fade = useSharedValue(1);
  const contentStyle = useAnimatedStyle(() => ({ opacity: fade.value }));

  // 弹簧重排实例只构造一次，避免每次 render 新建。
  const springLayout = useMemo(
    () =>
      reduceMotion
        ? undefined
        : LinearTransition.springify().damping(20).stiffness(180),
    [reduceMotion],
  );

  // 首次挂载不淡入：只有真正的模式切换才重置透明度。
  const isFirstModeRef = useRef(true);
  useLayoutEffect(() => {
    if (isFirstModeRef.current) {
      isFirstModeRef.current = false;
      return;
    }
    // 在 React 提交新模式视图树的同一帧重置为 0 并淡入，
    // 旧分支此时已随提交被替换，不会再作为残留视图与新布局重叠。
    cancelAnimation(fade);
    fade.value = 0;
    fade.value = withTiming(1, {
      duration: REDUCED_MOTION_DURATION_MS,
      easing: Easing.out(Easing.quad),
    });
  }, [fade, mode]);

  /** 切换模式：只改 state，淡入统一交给 mode 的 layout effect。 */
  const switchMode = useCallback(
    (next: ShelfMorphMode) => {
      if (next === mode) {
        return;
      }
      setHasSwitched(true);
      setMode(next);
      onModeChange?.(next);
    },
    [mode, onModeChange],
  );

  const isGrid = mode === 'grid';
  const modeCaption = isGrid ? '四列海报' : '通栏详单';

  /**
   * 每个条目统一外包的布局动画壳：只在发生过真正的模式切换后
   * （`hasSwitched`）注册 layout 弹簧重排；初始挂载传 undefined，
   * 不注册任何未使用的 Reanimated layout transition。
   *
   * 绝不挂 `exiting`：被卸载的旧分支子视图一旦进入退场，就会在屏幕上多驻留
   * 上百毫秒，与新模式布局重叠成残影。单容器淡入已经把切换处理干净。
   */
  const itemMotionProps = {
    layout: hasSwitched ? springLayout : undefined,
  } as const;

  return (
    <View style={style}>
      {/* 顶行：模式 Chip + 右侧册数 / 模式说明 */}
      <View style={styles.headerRow}>
        <View style={styles.chipRow}>
          <ChipButton
            label="海报架"
            selected={isGrid}
            onPress={() => switchMode('grid')}
          />
          <ChipButton
            label="详单"
            selected={!isGrid}
            onPress={() => switchMode('list')}
          />
        </View>
        <SansText variant="caption" style={styles.headerCaption}>
          {`${books.length} 册 · ${modeCaption}`}
        </SansText>
      </View>

      <Animated.View style={[styles.contentWrap, contentStyle]}>
        {isGrid ? (
          <View
            style={[
              styles.grid,
              { marginHorizontal: shelf.edgeInset - SHEET_FEED_PADDING },
            ]}
          >
            {rows.map((row, rowIndex) => (
              <View
                key={`row-${rowIndex}`}
                style={[styles.gridRow, { columnGap: shelf.columnGap }]}
              >
                {row.map((book) => (
                  <Animated.View key={book.bookId} {...itemMotionProps}>
                    <ShelfItem
                      bookId={book.bookId}
                      title={book.title}
                      coverWidth={shelf.coverWidth}
                      progress={book.progress}
                      caption={book.compactCaption ?? book.caption}
                      hue={book.hue}
                      motif={book.motif}
                      onPress={
                        onSelectBook === undefined
                          ? undefined
                          : () => onSelectBook(book.bookId)
                      }
                    />
                  </Animated.View>
                ))}
              </View>
            ))}
          </View>
        ) : (
          <View>
            {books.map((book, index) => (
              <Animated.View key={book.bookId} {...itemMotionProps}>
                {index === 0 ? null : <Hairline />}
                <Pressable
                  onPress={
                    onSelectBook === undefined
                      ? undefined
                      : () => onSelectBook(book.bookId)
                  }
                  // 只有真的能点时才声明按钮角色，避免读屏给出假动作。
                  accessibilityRole={
                    onSelectBook === undefined ? undefined : 'button'
                  }
                  accessibilityLabel={book.title}
                  style={({ pressed }) => [
                    styles.listRow,
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <PosterCover
                    bookId={book.bookId}
                    width={LIST_COVER_WIDTH}
                    title={book.title}
                    hue={book.hue}
                    motif={book.motif}
                    showCoverTitle={false}
                  />
                  <View style={styles.listBody}>
                    <SerifText
                      variant="name"
                      numberOfLines={1}
                      style={styles.listTitle}
                    >
                      {book.title}
                    </SerifText>
                    <SansText
                      variant="meta"
                      numberOfLines={1}
                      style={styles.listCaption}
                    >
                      {listCaption(book)}
                    </SansText>
                    <ProgressLine
                      progress={book.progress}
                      style={styles.listProgress}
                    />
                  </View>
                </Pressable>
              </Animated.View>
            ))}
          </View>
        )}
      </Animated.View>
    </View>
  );
}

/** 模式 Chip：外置一层 Pressable 以补明确的无障碍动作标签与 48dp 热区。 */
interface ChipButtonProps {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}

/** 单个模式切换键。 */
function ChipButton({ label, selected, onPress }: ChipButtonProps): ReactElement {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={selected ? label : `切换为${label}`}
      accessibilityState={{ selected }}
      hitSlop={HIT_SLOP_8}
      style={({ pressed }) => (pressed ? styles.pressed : null)}
    >
      <Chip label={label} selected={selected} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
  },
  chipRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
  },
  headerCaption: {
    flexShrink: 1,
    marginLeft: 'auto',
    color: colors.ink3,
  },
  contentWrap: {
    marginTop: CONTENT_TOP_GAP,
  },
  grid: {
    rowGap: GRID_ROW_GAP,
  },
  gridRow: {
    flexDirection: 'row',
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 14,
    minHeight: 66,
    // 上下各 7，合 14 的行间距（Hairline 居中分隔）。
    paddingVertical: LIST_ROW_GAP / 2,
  },
  pressed: {
    opacity: 0.85,
  },
  listBody: {
    flex: 1,
    justifyContent: 'center',
  },
  listTitle: {
    color: colors.ink,
  },
  listCaption: {
    marginTop: 3,
    color: colors.ink2,
  },
  listProgress: {
    marginTop: 6,
  },
});
