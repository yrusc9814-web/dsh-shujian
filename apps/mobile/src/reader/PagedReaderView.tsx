/**
 * 分页阅读视图（VAN-320 阶段 3A / 3B）。
 *
 * 职责：
 * - 固定安全区视口：内部恒定扣除 `insets.top + insets.bottom` 与 `PAGED_VERTICAL_MARGIN`，
 *   底部极简微信息条（章名 + `第 X / Y 页`）固定预留 `PAGED_FOOTER_HEIGHT`，
 *   绝不随顶栏显隐改变高度或触发重分页；
 * - 独立渲染分页切片：第 1 页（`page.hasHeader`）渲染 `<SerifText>` 章节标题（不传 `fontWeight`），
 *   正文切片统一走 `<ReaderBodyText family={fontFamily} maxFontSizeMultiplier={0}>`；
 * - 页高二次校验：渲染页正文容器 `onLayout` 超过可用内容高时调用
 *   `trimOverflowingPageByOneLine` 退回 1 行并顺推下一页（单页最多重试 6 次防死循环）；
 * - 单一顶层 `GestureDetector`（RNGH v2 + Reanimated 4.5）：横向 Pan 翻页（跟手位移 / 30% 或
 *   速度阈值提交 / 弹性回弹 / 边界阻尼 / 跨章）、350ms 长按（expo-haptics 轻震 + 段落命中 +
 *   回调原完整段落全文）、轻点 30% / 40% / 30% 分区；
 * - 横滑与 `Gesture.Exclusive(longPress, tap)` 互斥，同次触摸只响应一个手势；
 * - 批注角标为独立同级 `Pressable`（`≥ 48×48dp`，不嵌套在任何 `Pressable` / `GestureDetector` 内），
 *   位于覆盖层中不被翻页手势劫持；
 * - `useEffectiveReducedMotion()` 为真时降级为 `REDUCED_MOTION_DURATION_MS` 淡出淡入，不做大幅弹簧位移。
 *
 * 纯判定函数与常量全部导出，便于 Node Vitest 直接覆盖。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import { AppState, Platform, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { makeImageFromView, type SkImage, type SkRuntimeEffect } from '@shopify/react-native-skia';
import Animated, {
  cancelAnimation,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';

import type { ReaderFontFamily } from '../db/app-meta';
import type { ReaderChapterContent } from '../db/reader-store';
import { SansText, SerifText, type ReaderPaperTheme } from '../theme';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from '../components/motion/ReducedMotionContext';
import { ReaderBodyText } from './ReaderBodyText';
import { CurlPageOverlay } from './CurlPageOverlay';
import { compileCurlRuntimeEffect } from './curl-shader';
import { createPageSnapshotPool, resolveSnapshotSlotBudget } from './page-snapshot-pool';
import {
  ChapterPageMeasurer,
  PAGED_FOOTER_HEIGHT,
  READER_BODY_PADDING_H,
  READER_PARAGRAPH_GAP,
  resolvePagedHeaderHeight,
  resolvePagedTitleFontSize,
  resolvePagedTitleLineHeight,
  resolveReaderContentWidth,
  resolveReaderLineHeight,
  type MeasuredChapterPages,
} from './ChapterPageMeasurer';
import {
  buildPaginationCacheKey,
  findPageIndexForParagraphOffset,
  mapAnchorToPageIndex,
  resolvePageTurnTarget,
  trimOverflowingPageByOneLine,
  type MeasuredReaderLine,
  type ReaderPage,
} from './reader-pagination';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 安全区之外的恒定上下页边距（dp）。 */
export const PAGED_VERTICAL_MARGIN = 12;
/** 轻点分区：左 30% 上一页 / 中 40% 显隐顶栏 / 右 30% 下一页。 */
export const PAGED_TAP_ZONE_RATIO = 0.3;
/** 滑页提交位移阈值：页宽 30%。 */
export const PAGED_SWIPE_COMMIT_RATIO = 0.3;
/** 滑页提交速度阈值（px/s）。 */
export const PAGED_SWIPE_VELOCITY_THRESHOLD = 600;
/** 边界阻尼系数。 */
export const PAGED_BOUNDARY_DAMPING_FACTOR = 0.3;
/** 边界最大过冲位移比例。 */
export const PAGED_BOUNDARY_MAX_OVERSCROLL_RATIO = 0.08;
/** 批注角标最小触控热区（dp）。 */
export const PAGED_ANNOTATION_TOUCH = 48;
/** 单页页高溢出最大退回重试次数。 */
export const PAGED_PAGE_TRIM_MAX_ATTEMPTS = 6;
/** 页高判定容差（dp）。 */
export const PAGED_HEIGHT_EPSILON = 0.5;
/** 横向 Pan 激活偏移（dp）。 */
export const PAGED_PAN_ACTIVE_OFFSET_X = 10;
/** 横向 Pan 纵向失败偏移（dp）。 */
export const PAGED_PAN_FAIL_OFFSET_Y = 24;
/** 长按触发时长（ms）。 */
export const PAGED_LONG_PRESS_MS = 350;
/** 常规翻页动画时长（ms）。 */
export const PAGED_TURN_DURATION_MS = 180;
const CURL_TURN_DURATION_MS = 320;
const CURL_RETURN_DURATION_MS = 200;

/* ------------------------------------------------------------------ */
/* 纯判定函数（可被 Node 单测直接覆盖）                                 */
/* ------------------------------------------------------------------ */

/** 完整单页末章整章可见，多页末章由主动后翻抵达末页时闭合。 */
export function resolvePagedReachedBookEnd({
  chapterSlot,
  maxSlot,
  pageIndex,
  pageCount,
  complete,
  turnDirection,
  crossEdge,
}: {
  chapterSlot: number;
  maxSlot: number;
  pageIndex: number;
  pageCount: number;
  complete: boolean;
  turnDirection?: -1 | 1;
  crossEdge?: 'first' | 'last';
}): boolean {
  if (chapterSlot !== maxSlot || pageCount <= 0) {
    return false;
  }
  if (pageCount === 1) {
    return complete;
  }
  return (
    pageCount > 1 && crossEdge === undefined && turnDirection === 1 && pageIndex === pageCount - 1
  );
}

export type PagedTapZone = 'prev' | 'toggle' | 'next';

/**
 * 轻点横向分区判定：左 30% 上一页、中 40% 显隐顶栏、右 30% 下一页。
 * 非法值（非有限数、宽度 <= 0、越界坐标）安全回落 `'toggle'`。
 */
export function resolvePagedTapZone(x: number, width: number): PagedTapZone {
  if (!Number.isFinite(x) || !Number.isFinite(width) || width <= 0) {
    return 'toggle';
  }
  if (x < 0 || x > width) {
    return 'toggle';
  }
  const ratio = x / width;
  if (ratio < PAGED_TAP_ZONE_RATIO) {
    return 'prev';
  }
  if (ratio >= 1 - PAGED_TAP_ZONE_RATIO) {
    return 'next';
  }
  return 'toggle';
}

/** 切片纵向命中测试所需的最小结构。 */
export interface PagedSliceLayoutLike {
  readonly paragraphIndex: number;
  readonly top: number;
  readonly bottom: number;
}

/**
 * 触点纵坐标 → 命中切片对应原段落索引。
 * 命中 `top <= y <= bottom` 的切片返回其 `paragraphIndex`，未命中返回 null。
 */
export function findParagraphIndexAtY(
  layouts: readonly PagedSliceLayoutLike[],
  y: number,
): number | null {
  if (!Number.isFinite(y)) {
    return null;
  }
  for (const layout of layouts) {
    if (
      Number.isFinite(layout.top) &&
      Number.isFinite(layout.bottom) &&
      y >= layout.top &&
      y <= layout.bottom
    ) {
      return layout.paragraphIndex;
    }
  }
  return null;
}

export interface SwipeCommitInput {
  readonly translationX: number;
  readonly velocityX: number;
  readonly viewportWidth: number;
}

export interface SwipeCommitResult {
  readonly commit: boolean;
  /** -1 上一页 / 1 下一页 / 0 取消。 */
  readonly direction: -1 | 0 | 1;
}

/**
 * 滑页提交判定：位移达页宽 30% 或速度达 600 px/s 则提交。
 * 位移方向优先（位移达阈值时由位移符号决定方向，否则跟随速度方向）；
 * 页宽非法 / 零宽、位移与速度均不达阈值时取消（`direction = 0`）。
 */
export function resolveSwipeCommit(input: SwipeCommitInput): SwipeCommitResult {
  'worklet';
  const width = Number.isFinite(input.viewportWidth) ? input.viewportWidth : 0;
  const translationX = Number.isFinite(input.translationX) ? input.translationX : 0;
  const velocityX = Number.isFinite(input.velocityX) ? input.velocityX : 0;
  if (width <= 0) {
    return { commit: false, direction: 0 };
  }
  if (Math.abs(translationX) >= width * PAGED_SWIPE_COMMIT_RATIO && translationX !== 0) {
    return { commit: true, direction: translationX < 0 ? 1 : -1 };
  }
  if (Math.abs(velocityX) >= PAGED_SWIPE_VELOCITY_THRESHOLD && velocityX !== 0) {
    return { commit: true, direction: velocityX < 0 ? 1 : -1 };
  }
  return { commit: false, direction: 0 };
}

/**
 * 边界阻尼位移：首章首页右滑 / 末章末页左滑时给出温和阻尼位移，
 * 其余方向原样返回（非有限数归 0）。
 */
export function computeBoundaryDamping(
  translationX: number,
  edge: 'start' | 'end' | null,
  viewportWidth: number,
): number {
  'worklet';
  const finite = Number.isFinite(translationX) ? translationX : 0;
  if (edge === null) {
    return finite;
  }
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 0;
  const maxOverscroll = Math.max(12, width * PAGED_BOUNDARY_MAX_OVERSCROLL_RATIO);
  if (edge === 'start' && finite > 0) {
    return Math.min(finite * PAGED_BOUNDARY_DAMPING_FACTOR, maxOverscroll);
  }
  if (edge === 'end' && finite < 0) {
    return -Math.min(-finite * PAGED_BOUNDARY_DAMPING_FACTOR, maxOverscroll);
  }
  return finite;
}

/** 分页视口宽：扣除左右安全区，至少 1。 */
export function resolvePagedViewportWidth(
  windowWidth: number,
  insetLeft = 0,
  insetRight = 0,
): number {
  const width = Number.isFinite(windowWidth) ? windowWidth : 0;
  const left = Number.isFinite(insetLeft) ? insetLeft : 0;
  const right = Number.isFinite(insetRight) ? insetRight : 0;
  return Math.max(1, width - left - right);
}

/** 分页视口高：扣除上下安全区与恒定上下页边距，至少 1。 */
export function resolvePagedViewportHeight(
  windowHeight: number,
  insetTop = 0,
  insetBottom = 0,
): number {
  const height = Number.isFinite(windowHeight) ? windowHeight : 0;
  const top = Number.isFinite(insetTop) ? insetTop : 0;
  const bottom = Number.isFinite(insetBottom) ? insetBottom : 0;
  return Math.max(1, height - top - bottom - 2 * PAGED_VERTICAL_MARGIN);
}

/** 页高是否超出可用内容高（留 `PAGED_HEIGHT_EPSILON` 容差）。 */
export function shouldTrimPagedBodyHeight(measuredHeight: number, availableHeight: number): boolean {
  if (!Number.isFinite(measuredHeight) || !Number.isFinite(availableHeight)) {
    return false;
  }
  if (availableHeight <= 0) {
    return false;
  }
  return measuredHeight > availableHeight + PAGED_HEIGHT_EPSILON;
}

/** 页内一个切片的纵向几何（相对页区域顶部，含首页标题块偏移）。 */
export interface PagedSliceLayout extends PagedSliceLayoutLike {
  readonly sliceIndex: number;
  readonly height: number;
}

export interface PageSliceLayoutOptions {
  readonly paragraphGap: number;
  readonly headerHeight: number;
  readonly lineHeight: number;
  readonly contentWidth: number;
  readonly fontSize: number;
}

/**
 * 计算一页内各切片的纵向几何（相对页区域顶部，与手势触点 y 坐标一致）。
 *
 * 优先用 `normalizedLines` 中实测行高度求和；未测段落（部分测量阶段）按
 * `contentWidth / fontSize` 估算每行字数，与 `paginateMeasuredLines` 的保守估算口径一致。
 */
export function resolvePageSliceLayouts(
  page: ReaderPage | null | undefined,
  normalizedLines: readonly MeasuredReaderLine[],
  options: PageSliceLayoutOptions,
): PagedSliceLayout[] {
  if (page === null || page === undefined || page.slices.length === 0) {
    return [];
  }
  const gap =
    Number.isFinite(options.paragraphGap) && options.paragraphGap > 0 ? options.paragraphGap : 0;
  const header =
    Number.isFinite(options.headerHeight) && options.headerHeight > 0
      ? options.headerHeight
      : 0;
  const lineHeight =
    Number.isFinite(options.lineHeight) && options.lineHeight > 0 ? options.lineHeight : 0;
  const fontSize =
    Number.isFinite(options.fontSize) && options.fontSize > 0 ? options.fontSize : 1;
  const contentWidth =
    Number.isFinite(options.contentWidth) && options.contentWidth > 0 ? options.contentWidth : 0;
  // 与 paginateMeasuredLines 的 estimateParagraphLines 同口径：按其入参 viewportWidth 估算每行字数
  //（正文宽 = viewportWidth - 2 * READER_BODY_PADDING_H）。
  const estimateWidth = contentWidth + 2 * READER_BODY_PADDING_H;
  const charsPerLine = Math.max(1, Math.floor(estimateWidth / Math.max(1, fontSize)));

  let y = page.hasHeader ? header : 0;
  let prevParagraph: number | null = null;
  const layouts: PagedSliceLayout[] = [];
  page.slices.forEach((slice, sliceIndex) => {
    if (prevParagraph !== null && prevParagraph !== slice.paragraphIndex) {
      y += gap;
    }
    let measuredHeight = 0;
    let foundLine = false;
    for (const line of normalizedLines) {
      if (
        line.paragraphIndex === slice.paragraphIndex &&
        line.charStart >= slice.charStart &&
        line.charEnd <= slice.charEnd
      ) {
        measuredHeight += Number.isFinite(line.height) && line.height > 0 ? line.height : lineHeight;
        foundLine = true;
      }
    }
    let sliceHeight = measuredHeight;
    if (!foundLine) {
      const estimatedLines = Math.max(1, Math.ceil(slice.text.length / charsPerLine));
      sliceHeight = estimatedLines * lineHeight;
    }
    if (!(sliceHeight > 0)) {
      sliceHeight = Math.max(0, lineHeight);
    }
    const top = y;
    const bottom = top + sliceHeight;
    layouts.push({ paragraphIndex: slice.paragraphIndex, sliceIndex, top, bottom, height: sliceHeight });
    y = bottom;
    prevParagraph = slice.paragraphIndex;
  });
  return layouts;
}

/* ------------------------------------------------------------------ */
/* 对外契约类型                                                        */
/* ------------------------------------------------------------------ */

export interface PagedReaderNavigation {
  readonly token: number;
  readonly chapterSlot: number;
  readonly paragraphIndex: number;
  readonly localCharOffset?: number;
  readonly anchorContentHash?: string | null;
}

export interface PagedReaderPageInfo {
  readonly chapterSlot: number;
  readonly chapterIndex: number;
  readonly pageIndex: number;
  readonly pageCount: number;
  readonly paragraphIndex: number;
  readonly charStart: number;
  readonly paragraphTextLength: number;
  readonly localCharOffset: number;
  readonly anchorContentHash: string;
  readonly reachedBookEnd: boolean;
}

export interface PagedReaderViewProps {
  readonly bookId: string;
  readonly chapters: readonly ReaderChapterContent[];
  readonly chapterSlot: number;
  readonly onChapterSlotChange: (slot: number) => void;
  readonly navigation: PagedReaderNavigation;
  readonly fontSize: number;
  readonly fontFamily: ReaderFontFamily;
  readonly paperTheme: ReaderPaperTheme;
  readonly turnMode?: 'slide' | 'curl';
  readonly gesturesEnabled: boolean;
  readonly annotatedParagraphs: ReadonlySet<number>;
  readonly onOpenParagraph: (
    chapterSlot: number,
    paragraphIndex: number,
    fullParagraphText: string,
  ) => void;
  readonly onPageChanged: (info: PagedReaderPageInfo) => void;
  readonly onToggleChrome: () => void;
  readonly onBoundaryFeedback?: (edge: 'start' | 'end') => void;
}

/* ------------------------------------------------------------------ */
/* 内部类型与纯工具                                                    */
/* ------------------------------------------------------------------ */

interface EngineSnapshot {
  readonly slot: number;
  readonly chapterId: string;
  readonly contentHash: string;
  readonly cacheKey: string;
  readonly pages: readonly ReaderPage[];
  readonly normalizedLines: readonly MeasuredReaderLine[];
  readonly complete: boolean;
  readonly pageIndex: number;
}

interface ReaderAnchorPoint {
  readonly slot: number;
  readonly paragraphIndex: number;
  readonly localCharOffset: number;
  readonly anchorContentHash: string;
}

interface PendingAnchorRequest {
  readonly kind: 'anchor';
  readonly slot: number;
  readonly paragraphIndex: number;
  readonly localCharOffset: number;
  readonly anchorContentHash: string | null;
  readonly fromNavigationToken?: number;
}

interface PendingEdgeRequest {
  readonly kind: 'edge';
  readonly slot: number;
  readonly edge: 'first' | 'last';
}

type PendingRequest = PendingAnchorRequest | PendingEdgeRequest;
type TurnDirection = -1 | 1;
type TurnTransition = 'slide' | 'fade' | 'curl';
type SnapshotSlot = 'prev' | 'current';

interface ActiveCurl {
  readonly id: number;
  readonly direction: TurnDirection;
  readonly image: SkImage;
  readonly effect: SkRuntimeEffect;
  readonly snapshot: EngineSnapshot;
  readonly identity: string;
  readonly automatic: boolean;
}

interface LiveValues {
  readonly bookId: string;
  readonly chapters: readonly ReaderChapterContent[];
  readonly chapterCount: number;
  readonly maxSlot: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly contentWidth: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly paragraphGap: number;
  readonly fontFamily: ReaderFontFamily;
  readonly fontScale: number;
  readonly pixelRatio: number;
  readonly headerHeight: number;
  readonly footerHeight: number;
  readonly reduceMotion: boolean;
  readonly propSlot: number;
  readonly navigation: PagedReaderNavigation;
  readonly onPageChanged: (info: PagedReaderPageInfo) => void;
  readonly onChapterSlotChange: (slot: number) => void;
  readonly onToggleChrome: () => void;
  readonly onOpenParagraph: (
    chapterSlot: number,
    paragraphIndex: number,
    fullParagraphText: string,
  ) => void;
  readonly onBoundaryFeedback?: (edge: 'start' | 'end') => void;
}

const EMPTY_MEASURED_LINES: readonly MeasuredReaderLine[] = [];
const RETURN_SPRING = { damping: 20, stiffness: 220, mass: 0.6 };
const PAGE_FADE_TIMING = { duration: REDUCED_MOTION_DURATION_MS, reduceMotion: ReduceMotion.Never };

function buildChapterCacheKey(input: {
  readonly bookId: string;
  readonly chapter: ReaderChapterContent;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly paragraphGap: number;
  readonly fontFamily: ReaderFontFamily;
  readonly fontScale: number;
  readonly pixelRatio: number;
}): string {
  return buildPaginationCacheKey({
    bookId: input.bookId,
    chapterContentHash: input.chapter.contentHash,
    viewportWidth: input.viewportWidth,
    viewportHeight: input.viewportHeight,
    fontSize: input.fontSize,
    lineHeight: input.lineHeight,
    paragraphGap: input.paragraphGap,
    fontFamily: input.fontFamily,
    fontScale: input.fontScale,
    pixelRatio: input.pixelRatio,
  });
}

/** 与排版结果同批失效，翻到相邻页时仍能复用原页的纹理。 */
function snapshotPageKey(snapshot: EngineSnapshot, pageIndex: number): string {
  return `${snapshot.cacheKey}:${pageIndex}`;
}

/** 跟手距离始终以当前翻页方向投影，反向拉回时卷角归位。 */
export function resolvePagedCurlProgress(translationX: number, direction: TurnDirection, width: number): number {
  'worklet';
  if (!Number.isFinite(translationX) || !Number.isFinite(width) || width <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(1, -direction * translationX / width));
}

function normalizePendingParagraphIndex(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

function normalizePendingCharOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

function resolveAnchorPageIndex(
  chapter: ReaderChapterContent,
  pages: readonly ReaderPage[],
  paragraphIndex: number,
  localCharOffset: number,
  anchorContentHash: string | null,
): number {
  if (pages.length === 0) {
    return 0;
  }
  if (
    !Number.isInteger(paragraphIndex) ||
    paragraphIndex < 0 ||
    paragraphIndex >= chapter.paragraphs.length
  ) {
    return 0;
  }
  const text = chapter.paragraphs[paragraphIndex] ?? '';
  const mapped = mapAnchorToPageIndex(pages, {
    anchorChapterContentHash: anchorContentHash,
    currentChapterContentHash: chapter.contentHash,
    paragraphIndex,
    localCharOffset,
    paragraphTextLength: text.length,
  });
  if (!Number.isFinite(mapped)) {
    return 0;
  }
  return Math.min(pages.length - 1, Math.max(0, Math.floor(mapped)));
}

function anchorFromSnapshotPage(
  snapshot: EngineSnapshot,
  chapter: ReaderChapterContent,
): ReaderAnchorPoint | null {
  const page = snapshot.pages[snapshot.pageIndex];
  const first = page?.slices[0];
  if (first === undefined) {
    return null;
  }
  return {
    slot: snapshot.slot,
    paragraphIndex: first.paragraphIndex,
    localCharOffset: first.charStart,
    anchorContentHash: chapter.contentHash,
  };
}

function renderPageCard({
  page,
  pageCount,
  chapter,
  left,
  viewportWidth,
  viewportHeight,
  footerHeight,
  fontSize,
  lineHeight,
  fontFamily,
  paragraphGap,
  paperTheme,
  onBodyLayout,
  captureRef,
}: {
  page: ReaderPage | null;
  pageCount: number;
  chapter: ReaderChapterContent | undefined;
  left: number;
  viewportWidth: number;
  viewportHeight: number;
  footerHeight: number;
  fontSize: number;
  lineHeight: number;
  fontFamily: ReaderFontFamily;
  paragraphGap: number;
  paperTheme: ReaderPaperTheme;
  onBodyLayout?: (pageIndex: number, hasHeader: boolean, measuredHeight: number) => void;
  captureRef?: RefObject<View | null>;
}): ReactElement {
  const isPreview = left !== 0;
  const pageNumber = page === null ? 0 : page.pageIndex + 1;
  return (
    <View
      ref={captureRef}
      collapsable={captureRef === undefined ? undefined : false}
      style={[
        isPreview ? styles.adjacentPage : null,
        { left, width: viewportWidth, height: viewportHeight, backgroundColor: paperTheme.paper },
        captureRef === undefined ? null : styles.captureCard,
      ]}
      pointerEvents={isPreview ? 'none' : 'auto'}
      accessibilityElementsHidden={isPreview}
      importantForAccessibility={isPreview ? 'no-hide-descendants' : 'auto'}
    >
      <View
        style={[
          styles.pageBody,
          { height: Math.max(1, viewportHeight - footerHeight), paddingHorizontal: READER_BODY_PADDING_H },
        ]}
      >
        {page === null ? (
          <View style={styles.placeholder}>
            <SansText variant="body" style={{ color: paperTheme.ink2 }}>
              正在排版…
            </SansText>
          </View>
        ) : (
          <>
            {page.hasHeader ? (
              <View>
                <View style={styles.eyebrowRow}>
                  <SansText variant="eyebrow" style={{ color: paperTheme.ink2 }}>
                    {`第 ${(chapter?.chapterIndex ?? 0) + 1} 章`}
                  </SansText>
                </View>
                <SerifText
                  numberOfLines={1}
                  style={{
                    marginTop: 10,
                    fontSize: resolvePagedTitleFontSize(fontSize),
                    lineHeight: resolvePagedTitleLineHeight(fontSize),
                    color: paperTheme.ink,
                  }}
                >
                  {chapter?.title ?? ''}
                </SerifText>
                <View style={{ height: 12 }} />
                <View style={{ height: 1, backgroundColor: paperTheme.hairline }} />
              </View>
            ) : null}
            <View
              style={styles.bodyColumn}
              onLayout={onBodyLayout === undefined ? undefined : (event) => {
                onBodyLayout(page.pageIndex, page.hasHeader, event.nativeEvent.layout.height);
              }}
            >
              {page.slices.map((slice, sliceIndex) => {
                const prevSlice = page.slices[sliceIndex - 1];
                const marginTop =
                  prevSlice !== undefined && prevSlice.paragraphIndex !== slice.paragraphIndex
                    ? paragraphGap
                    : 0;
                return (
                  <ReaderBodyText
                    key={`${slice.paragraphIndex}:${slice.charStart}:${slice.charEnd}`}
                    family={fontFamily}
                    maxFontSizeMultiplier={0}
                    style={{ fontSize, lineHeight, color: paperTheme.ink, marginTop }}
                  >
                    {slice.text}
                  </ReaderBodyText>
                );
              })}
            </View>
          </>
        )}
      </View>
      <View
        style={[styles.footer, { height: footerHeight, paddingHorizontal: READER_BODY_PADDING_H }]}
        pointerEvents="none"
      >
        <View style={[styles.footerHairline, { backgroundColor: paperTheme.hairline }]} />
        <SansText
          variant="caption"
          numberOfLines={1}
          style={[styles.footerTitle, { color: paperTheme.ink2 }]}
        >
          {chapter?.title ?? ''}
        </SansText>
        <SansText variant="caption" style={{ color: paperTheme.ink2 }}>
          {`第 ${pageNumber} / ${pageCount} 页`}
        </SansText>
      </View>
    </View>
  );
}

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

export function PagedReaderView({
  bookId,
  chapters,
  chapterSlot,
  onChapterSlotChange,
  navigation,
  fontSize,
  fontFamily,
  paperTheme,
  turnMode = 'slide',
  gesturesEnabled,
  annotatedParagraphs,
  onOpenParagraph,
  onPageChanged,
  onToggleChrome,
  onBoundaryFeedback,
}: PagedReaderViewProps): ReactElement {
  const window = useWindowDimensions();
  const fontScale = Number.isFinite(window.fontScale) && window.fontScale > 0 ? window.fontScale : 1;
  const pixelRatio = Number.isFinite(window.scale) && window.scale > 0 ? window.scale : 1;
  const insets = useSafeAreaInsets();
  const reduceMotion = useEffectiveReducedMotion();

  const chapterCount = chapters.length;
  const maxSlot = Math.max(0, chapterCount - 1);
  const propSlot = Number.isFinite(chapterSlot)
    ? Math.min(maxSlot, Math.max(0, Math.floor(chapterSlot)))
    : 0;

  const viewportWidth = resolvePagedViewportWidth(window.width, insets.left, insets.right);
  const viewportHeight = resolvePagedViewportHeight(window.height, insets.top, insets.bottom);
  const contentWidth = resolveReaderContentWidth(viewportWidth);
  const lineHeight = resolveReaderLineHeight(fontSize);
  const headerHeight = resolvePagedHeaderHeight(fontSize);
  const footerHeight = PAGED_FOOTER_HEIGHT;
  const paragraphGap = READER_PARAGRAPH_GAP;

  const [activeSlot, setActiveSlot] = useState(propSlot);
  const [snapshot, setSnapshot] = useState<EngineSnapshot | null>(null);
  const [turning, setTurning] = useState(false);
  const [activeCurl, setActiveCurl] = useState<ActiveCurl | null>(null);
  const [appState, setAppState] = useState(AppState.currentState);
  const pendingTurnResetRef = useRef<TurnTransition | null>(null);
  const mountedRef = useRef(true);
  const turningRef = useRef(false);
  const activeCurlRef = useRef<ActiveCurl | null>(null);
  const curlIdRef = useRef(0);
  const uiEpochRef = useRef(0);
  const backgroundRef = useRef(appState === 'background');
  const captureToken = useRef(0);
  const captureQueueRef = useRef<Promise<void> | null>(null);
  const prevCaptureRef = useRef<View>(null);
  const currentCaptureRef = useRef<View>(null);
  const nextCaptureRef = useRef<View>(null);

  const activeSlotRef = useRef(activeSlot);
  const snapshotRef = useRef<EngineSnapshot | null>(null);
  const anchorRef = useRef<ReaderAnchorPoint | null>(null);
  const pendingRequestRef = useRef<PendingRequest | null>(
    (() => {
      const initialNavSlot =
        chapterCount === 0
          ? 0
          : Math.min(
              maxSlot,
              Math.max(
                0,
                Number.isFinite(navigation.chapterSlot) ? Math.floor(navigation.chapterSlot) : 0,
              ),
            );
      if (initialNavSlot !== propSlot) {
        return null;
      }
      return {
        kind: 'anchor',
        slot: propSlot,
        paragraphIndex: normalizePendingParagraphIndex(navigation.paragraphIndex),
        localCharOffset: normalizePendingCharOffset(navigation.localCharOffset),
        anchorContentHash: navigation.anchorContentHash ?? null,
        fromNavigationToken: navigation.token,
      };
    })(),
  );
  const navAppliedTokenRef = useRef<number | null>(null);
  const lastPropSlotRef = useRef(propSlot);
  const trimAttemptsRef = useRef<Map<string, number>>(new Map());
  const layoutsRef = useRef<readonly PagedSliceLayout[]>([]);
  const liveRef = useRef<LiveValues>({
    bookId,
    chapters,
    chapterCount,
    maxSlot,
    viewportWidth,
    viewportHeight,
    contentWidth,
    fontSize,
    lineHeight,
    paragraphGap,
    fontFamily,
    fontScale,
    pixelRatio,
    headerHeight,
    footerHeight,
    reduceMotion,
    propSlot,
    navigation,
    onPageChanged,
    onChapterSlotChange,
    onToggleChrome,
    onOpenParagraph,
    onBoundaryFeedback,
  });
  liveRef.current = {
    bookId,
    chapters,
    chapterCount,
    maxSlot,
    viewportWidth,
    viewportHeight,
    contentWidth,
    fontSize,
    lineHeight,
    paragraphGap,
    fontFamily,
    fontScale,
    pixelRatio,
    headerHeight,
    footerHeight,
    reduceMotion,
    propSlot,
    navigation,
    onPageChanged,
    onChapterSlotChange,
    onToggleChrome,
    onOpenParagraph,
    onBoundaryFeedback,
  };

  const translationX = useSharedValue(0);
  const pageOpacity = useSharedValue(1);
  const curlProgress = useSharedValue(0);
  const curlOriginX = useSharedValue(0);
  const curlOriginY = useSharedValue(0);
  const curlTouchX = useSharedValue(0);
  const curlTouchY = useSharedValue(0);
  const dragDirection = useSharedValue<TurnDirection | 0>(0);
  const dragStarted = useSharedValue(false);
  const curlGestureAvailable = useSharedValue(0);
  const curlUiEpoch = useSharedValue(0);
  const dragEpoch = useSharedValue(0);
  const turnLocked = useSharedValue(false);
  const cancelCurlWork = useCallback((): void => {
    captureToken.current += 1;
    curlGestureAvailable.value = 0;
  }, [curlGestureAvailable]);
  const pageAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: translationX.value }],
    opacity: pageOpacity.value,
  }));

  /* ---------------- 当前章节与派生状态 ---------------- */

  const activeChapter = chapterCount === 0 ? undefined : chapters[activeSlot];
  const activeCacheKey =
    activeChapter === undefined
      ? ''
      : buildChapterCacheKey({
          bookId,
          chapter: activeChapter,
          viewportWidth,
          viewportHeight,
          fontSize,
          lineHeight,
          paragraphGap,
          fontFamily,
          fontScale,
          pixelRatio,
        });
  const visibleSnapshot =
    snapshot !== null &&
    activeChapter !== undefined &&
    snapshot.slot === activeSlot &&
    snapshot.chapterId === activeChapter.id &&
    snapshot.contentHash === activeChapter.contentHash &&
    snapshot.cacheKey === activeCacheKey
      ? snapshot
      : null;
  const currentPage =
    visibleSnapshot === null ? null : (visibleSnapshot.pages[visibleSnapshot.pageIndex] ?? null);
  const currentNormalizedLines = visibleSnapshot?.normalizedLines ?? EMPTY_MEASURED_LINES;
  const currentPageIndex = visibleSnapshot?.pageIndex;
  const hasNoVisibleSnapshot = visibleSnapshot === null;
  const isBusy = visibleSnapshot === null || turning || appState === 'background';

  const atBookStart = activeSlot === 0 && currentPageIndex === 0;
  const atBookEnd =
    visibleSnapshot !== null && activeSlot === maxSlot &&
    visibleSnapshot.pageIndex === visibleSnapshot.pages.length - 1;
  const previousPage = visibleSnapshot !== null && visibleSnapshot.pageIndex > 0
    ? visibleSnapshot.pages[visibleSnapshot.pageIndex - 1]
    : undefined;
  const nextPage = visibleSnapshot !== null && visibleSnapshot.pageIndex < visibleSnapshot.pages.length - 1
    ? visibleSnapshot.pages[visibleSnapshot.pageIndex + 1]
    : undefined;
  const hasPreviousPage = previousPage !== undefined;
  const hasNextPage = nextPage !== undefined;
  const curlRequested = turnMode === 'curl' && !reduceMotion;
  const canCapture = curlRequested && Platform.OS !== 'web' &&
    Number.isFinite(window.width) && window.width > 0 && Number.isFinite(window.height) && window.height > 0;
  const slotBudget = canCapture ? resolveSnapshotSlotBudget(viewportWidth, viewportHeight, pixelRatio) : 0;
  const curlEffect = useMemo(() => slotBudget > 0 ? compileCurlRuntimeEffect() : null, [slotBudget]);
  const snapshotPool = useMemo(() => createPageSnapshotPool<SkImage>(slotBudget), [slotBudget]);
  const curlIdentity = `${activeSlot}:${activeChapter?.id ?? ''}:${activeCacheKey}:${paperTheme.key}`;
  const curlPages = visibleSnapshot?.pages;
  const visibleCurl = canCapture && appState !== 'background' && activeCurl?.identity === curlIdentity &&
    activeCurl.snapshot.pages === curlPages ? activeCurl : null;
  const curlReady = useSharedValue(false);
  const displayedCurlProgress = useDerivedValue(() => curlReady.value ? curlProgress.value : 0);
  const [backdropReadyId, setBackdropReadyId] = useState(0);
  const showCurlNext = visibleCurl !== null && visibleCurl.direction === 1 &&
    backdropReadyId === visibleCurl.id && visibleSnapshot?.pageIndex === visibleCurl.snapshot.pageIndex;

  const curlOwnerRef = useRef({ identity: curlIdentity, effect: curlEffect, pool: snapshotPool });
  const committedSnapshotRef = useRef<EngineSnapshot | null>(visibleSnapshot);
  useLayoutEffect(() => {
    curlOwnerRef.current = { identity: curlIdentity, effect: curlEffect, pool: snapshotPool };
    committedSnapshotRef.current = visibleSnapshot;
  }, [curlIdentity, curlEffect, snapshotPool, visibleSnapshot]);

  /* ---------------- 状态写入与回调 ---------------- */

  const applySnapshot = useCallback((next: EngineSnapshot | null): void => {
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);

  const emitPageInfo = useCallback(
    (snap: EngineSnapshot, chapter: ReaderChapterContent, reachedBookEnd: boolean): void => {
      const page = snap.pages[snap.pageIndex];
      const firstSlice = page?.slices[0];
      const paragraphIndex = firstSlice?.paragraphIndex ?? 0;
      const charStart = firstSlice?.charStart ?? 0;
      const paragraphTextLength = chapter.paragraphs[paragraphIndex]?.length ?? 0;
      liveRef.current.onPageChanged({
        chapterSlot: snap.slot,
        chapterIndex: chapter.chapterIndex,
        pageIndex: snap.pageIndex,
        pageCount: snap.pages.length,
        paragraphIndex,
        charStart,
        paragraphTextLength,
        localCharOffset: charStart,
        anchorContentHash: chapter.contentHash,
        reachedBookEnd,
      });
    },
    [],
  );

  const performTurn = useCallback(
    (direction: -1 | 1): boolean => {
      const live = liveRef.current;
      const snap = snapshotRef.current;
      const slot = activeSlotRef.current;
      if (snap === null || snap.slot !== slot) {
        return false;
      }
      const chapter = live.chapters[slot];
      if (chapter === undefined) {
        return false;
      }
      const target = resolvePageTurnTarget({
        chapterSlot: slot,
        chapterCount: live.chapterCount,
        pageIndex: snap.pageIndex,
        pageCount: snap.pages.length,
        direction,
      });
      if (target.kind === 'boundary') {
        live.onBoundaryFeedback?.(direction === -1 ? 'start' : 'end');
        return false;
      }
      if (target.kind === 'same_chapter') {
        const next: EngineSnapshot = { ...snap, pageIndex: target.pageIndex };
        applySnapshot(next);
        anchorRef.current = anchorFromSnapshotPage(next, chapter);
        const reachedBookEnd = resolvePagedReachedBookEnd({
          chapterSlot: slot,
          maxSlot: live.maxSlot,
          pageIndex: next.pageIndex,
          pageCount: next.pages.length,
          complete: next.complete,
          turnDirection: direction,
        });
        emitPageInfo(next, chapter, reachedBookEnd);
        return true;
      }
      // 跨章：清空当前快照，显示“正在排版…”占位，测完落到目标章 first / last 页。
      const nextSlot = Math.min(live.maxSlot, Math.max(0, target.chapterSlot));
      pendingRequestRef.current = { kind: 'edge', slot: nextSlot, edge: target.edge };
      trimAttemptsRef.current.clear();
      anchorRef.current = null;
      activeSlotRef.current = nextSlot;
      applySnapshot(null);
      setActiveSlot(nextSlot);
      live.onChapterSlotChange(nextSlot);
      return true;
    },
    [applySnapshot, emitPageInfo],
  );

  const handleMeasured = useCallback(
    (result: MeasuredChapterPages): void => {
      const live = liveRef.current;
      const slot = activeSlotRef.current;
      const chapter = live.chapters[slot];
      if (chapter === undefined) {
        return;
      }
      if (result.chapterId !== chapter.id || result.contentHash !== chapter.contentHash) {
        return;
      }
      const expectedCacheKey = buildChapterCacheKey({
        bookId: live.bookId,
        chapter,
        viewportWidth: live.viewportWidth,
        viewportHeight: live.viewportHeight,
        fontSize: live.fontSize,
        lineHeight: live.lineHeight,
        paragraphGap: live.paragraphGap,
        fontFamily: live.fontFamily,
        fontScale: live.fontScale,
        pixelRatio: live.pixelRatio,
      });
      if (result.cacheKey !== expectedCacheKey) {
        return;
      }
      const pages = result.pages;
      if (pages.length === 0) {
        return;
      }
      const lastPageIndex = pages.length - 1;
      const pending = pendingRequestRef.current;
      if (
        pending !== null &&
        pending.slot === slot &&
        pending.kind === 'edge' &&
        pending.edge === 'last' &&
        !result.complete
      ) {
        // 目标为上一章末页时必须等整章测完，避免估算页数漂移落到错误末页。
        return;
      }
      const prev = snapshotRef.current;
      const hadPending = pending !== null && pending.slot === slot;
      let nextPageIndex = 0;
      let requestedAnchor: ReaderAnchorPoint | null = null;

      if (pending !== null && pending.slot === slot) {
        pendingRequestRef.current = null;
        if (pending.kind === 'edge') {
          nextPageIndex = pending.edge === 'last' ? lastPageIndex : 0;
        } else {
          nextPageIndex = resolveAnchorPageIndex(
            chapter,
            pages,
            pending.paragraphIndex,
            pending.localCharOffset,
            pending.anchorContentHash,
          );
          if (pending.fromNavigationToken !== undefined) {
            navAppliedTokenRef.current = pending.fromNavigationToken;
          }
          if (pending.paragraphIndex >= 0 && pending.paragraphIndex < chapter.paragraphs.length) {
            requestedAnchor = {
              slot,
              paragraphIndex: pending.paragraphIndex,
              localCharOffset: pending.localCharOffset,
              anchorContentHash: pending.anchorContentHash ?? chapter.contentHash,
            };
          }
        }
      } else if (
        prev !== null &&
        prev.slot === slot &&
        prev.chapterId === chapter.id &&
        prev.contentHash === chapter.contentHash
      ) {
        // 字号 / 字体 / 视口变化（缓存键变化）冻结旧页首切片；部分→完整测量沿用当前锚点。
        const reflowed = prev.cacheKey !== result.cacheKey;
        const anchor = reflowed
          ? anchorFromSnapshotPage(prev, chapter)
          : anchorRef.current !== null && anchorRef.current.slot === slot
            ? anchorRef.current
            : anchorFromSnapshotPage(prev, chapter);
        if (anchor !== null) {
          nextPageIndex = resolveAnchorPageIndex(
            chapter,
            pages,
            anchor.paragraphIndex,
            anchor.localCharOffset,
            reflowed ? chapter.contentHash : anchor.anchorContentHash,
          );
        } else {
          nextPageIndex = Math.min(prev.pageIndex, lastPageIndex);
        }
      } else {
        nextPageIndex = 0;
      }

      nextPageIndex = Math.min(lastPageIndex, Math.max(0, nextPageIndex));
      if (
        !hadPending &&
        prev !== null &&
        prev.slot === slot &&
        prev.chapterId === chapter.id &&
        prev.contentHash === chapter.contentHash &&
        prev.cacheKey === result.cacheKey &&
        prev.complete === result.complete &&
        prev.pages === pages &&
        prev.pageIndex === nextPageIndex
      ) {
        // 同一测量结果重复回调（如锚点变化触发缓存命中）：不是新的落页，不重复上报。
        return;
      }
      trimAttemptsRef.current.clear();
      const next: EngineSnapshot = {
        slot,
        chapterId: chapter.id,
        contentHash: chapter.contentHash,
        cacheKey: result.cacheKey,
        pages,
        normalizedLines: result.normalizedLines,
        complete: result.complete,
        pageIndex: nextPageIndex,
      };
      applySnapshot(next);
      anchorRef.current = requestedAnchor ?? anchorFromSnapshotPage(next, chapter);
      const reachedBookEnd = resolvePagedReachedBookEnd({
        chapterSlot: slot,
        maxSlot: live.maxSlot,
        pageIndex: next.pageIndex,
        pageCount: next.pages.length,
        complete: next.complete,
        crossEdge: pending?.slot === slot && pending.kind === 'edge' ? pending.edge : undefined,
      });
      emitPageInfo(next, chapter, reachedBookEnd);
    },
    [applySnapshot, emitPageInfo],
  );

  const handleBodyLayout = useCallback(
    (pageIndex: number, hasHeader: boolean, measuredHeight: number): void => {
      const live = liveRef.current;
      const snap = snapshotRef.current;
      const slot = activeSlotRef.current;
      if (snap === null || snap.slot !== slot || snap.pageIndex !== pageIndex) {
        return;
      }
      const chapter = live.chapters[slot];
      if (chapter === undefined) {
        return;
      }
      const availableHeight = Math.max(
        1,
        live.viewportHeight - live.footerHeight - (hasHeader ? live.headerHeight : 0),
      );
      if (!shouldTrimPagedBodyHeight(measuredHeight, availableHeight)) {
        return;
      }
      const attemptKey = `${slot}:${snap.chapterId}:${snap.cacheKey}:${pageIndex}`;
      const attempts = trimAttemptsRef.current.get(attemptKey) ?? 0;
      if (attempts >= PAGED_PAGE_TRIM_MAX_ATTEMPTS) {
        return;
      }
      trimAttemptsRef.current.set(attemptKey, attempts + 1);
      const nextPages = trimOverflowingPageByOneLine(
        snap.pages,
        pageIndex,
        availableHeight,
        snap.normalizedLines,
      );
      if (nextPages === snap.pages) {
        return;
      }
      const lastPageIndex = Math.max(0, nextPages.length - 1);
      let nextIndex = Math.min(lastPageIndex, Math.max(0, snap.pageIndex));
      const anchor = anchorFromSnapshotPage(snap, chapter);
      if (anchor !== null) {
        const textLength = chapter.paragraphs[anchor.paragraphIndex]?.length ?? 0;
        const mapped = findPageIndexForParagraphOffset(
          nextPages,
          anchor.paragraphIndex,
          anchor.localCharOffset,
          textLength,
        );
        if (Number.isFinite(mapped)) {
          nextIndex = Math.min(lastPageIndex, Math.max(0, mapped));
        }
      }
      const next: EngineSnapshot = { ...snap, pages: nextPages, pageIndex: nextIndex };
      applySnapshot(next);
      anchorRef.current = anchorFromSnapshotPage(next, chapter);
      emitPageInfo(next, chapter, false);
    },
    [applySnapshot, emitPageInfo],
  );

  const handleLongPressAt = useCallback((y: number): void => {
    const live = liveRef.current;
    const snap = snapshotRef.current;
    const slot = activeSlotRef.current;
    if (snap === null || snap.slot !== slot) {
      return;
    }
    const chapter = live.chapters[slot];
    if (chapter === undefined) {
      return;
    }
    try {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    } catch {
      // 触感反馈失败不影响长按命中。
    }
    const paragraphIndex = findParagraphIndexAtY(layoutsRef.current, y);
    if (paragraphIndex === null) {
      return;
    }
    const fullParagraphText = chapter.paragraphs[paragraphIndex] ?? '';
    live.onOpenParagraph(slot, paragraphIndex, fullParagraphText);
  }, []);

  const notifyBoundaryEdge = useCallback((edge: 'start' | 'end'): void => {
    liveRef.current.onBoundaryFeedback?.(edge);
  }, []);

  const beginTurn = useCallback((epoch: number): void => {
    if (epoch === uiEpochRef.current && mountedRef.current && !backgroundRef.current) {
      turningRef.current = true;
      setTurning(true);
    }
  }, []);

  const endTurn = useCallback((epoch: number): void => {
    if (epoch !== uiEpochRef.current || !mountedRef.current) {
      return;
    }
    activeCurlRef.current = null;
    turningRef.current = false;
    turnLocked.value = false;
    setActiveCurl(null);
    setTurning(false);
  }, [turnLocked]);

  const syncCurlAvailability = useCallback((): void => {
    const snap = snapshotRef.current;
    const { pool, effect } = curlOwnerRef.current;
    let available = 0;
    if (effect !== null && snap !== null && !backgroundRef.current) {
      if (snap.pages[snap.pageIndex + 1] !== undefined && pool.getCurrent(snapshotPageKey(snap, snap.pageIndex)) !== null) {
        available |= 1;
      }
      if (snap.pages[snap.pageIndex - 1] !== undefined && pool.getPrev(snapshotPageKey(snap, snap.pageIndex - 1)) !== null) {
        available |= 2;
      }
    }
    curlGestureAvailable.value = available;
  }, [curlGestureAvailable]);

  const completeTurn = useCallback(
    (direction: TurnDirection, transition: TurnTransition, epoch: number): void => {
      if (epoch !== uiEpochRef.current || !mountedRef.current || backgroundRef.current) {
        return;
      }
      const snap = snapshotRef.current;
      if (snap === null || snap !== committedSnapshotRef.current) {
        translationX.value = 0;
        pageOpacity.value = 1;
        endTurn(epoch);
        return;
      }
      cancelCurlWork();
      pendingTurnResetRef.current = transition;
      if (!performTurn(direction)) {
        pendingTurnResetRef.current = null;
        translationX.value = 0;
        pageOpacity.value = 1;
        endTurn(epoch);
        syncCurlAvailability();
        return;
      }
      const next = snapshotRef.current;
      if (next !== null && next.pages === snap.pages) {
        const { pool } = curlOwnerRef.current;
        if (direction === 1) {
          pool.promoteCurrentToPrev(snapshotPageKey(snap, snap.pageIndex));
        } else {
          pool.promotePrevToCurrent(snapshotPageKey(snap, next.pageIndex));
        }
      }
    },
    [cancelCurlWork, endTurn, pageOpacity, performTurn, syncCurlAvailability, translationX],
  );

  const resetTurn = useCallback((): void => {
    const epoch = ++uiEpochRef.current;
    curlUiEpoch.value = epoch;
    dragDirection.value = 0;
    curlReady.value = false;
    cancelAnimation(curlProgress);
    cancelAnimation(translationX);
    cancelAnimation(pageOpacity);
    translationX.value = 0;
    pageOpacity.value = 1;
    pendingTurnResetRef.current = null;
    endTurn(epoch);
  }, [curlProgress, curlReady, curlUiEpoch, dragDirection, endTurn, pageOpacity, translationX]);

  useLayoutEffect(() => {
    const transition = pendingTurnResetRef.current;
    if (transition === null) {
      return;
    }
    // 保持最后一帧，直到 React 提交新页才摘除 Canvas 或复位滑页带。
    pendingTurnResetRef.current = null;
    translationX.value = 0;
    const epoch = uiEpochRef.current;
    if (transition === 'fade') {
      pageOpacity.value = withTiming(1, PAGE_FADE_TIMING, (finished) => {
        'worklet';
        if (epoch !== curlUiEpoch.value) {
          return;
        }
        if (!finished) {
          pageOpacity.value = 1;
        }
        runOnJS(endTurn)(epoch);
      });
      return;
    }
    endTurn(epoch);
  }, [currentPageIndex, activeSlot, hasNoVisibleSnapshot, translationX, pageOpacity, curlUiEpoch, endTurn]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    const subscription = AppState.addEventListener('change', (state) => {
      backgroundRef.current = state === 'background';
      if (backgroundRef.current) {
        cancelCurlWork();
        resetTurn();
        curlOwnerRef.current.pool.invalidateAll();
      }
      setAppState(state);
    });
    return () => {
      mountedRef.current = false;
      subscription.remove();
      cancelCurlWork();
      resetTurn();
      activeCurlRef.current = null;
      turningRef.current = false;
      turnLocked.value = false;
      curlOwnerRef.current.pool.invalidateAll();
    };
  }, [cancelCurlWork, resetTurn, turnLocked]);

  useLayoutEffect(() => {
    const pool = snapshotPool;
    return () => {
      cancelCurlWork();
      if (activeCurlRef.current !== null) {
        resetTurn();
      }
      pool.invalidateAll();
    };
  }, [cancelCurlWork, curlEffect, curlIdentity, curlPages, resetTurn, snapshotPool]);

  useEffect(() => {
    if (curlEffect === null || visibleSnapshot === null || appState === 'background' || turning) {
      return;
    }
    const snap = visibleSnapshot;
    const token = ++captureToken.current;
    const isCurrent = () => token === captureToken.current && mountedRef.current &&
      !backgroundRef.current && snapshotRef.current === snap;
    const capture = async (slot: SnapshotSlot, key: string, ref: RefObject<View | null>): Promise<void> => {
      if (!isCurrent() || ref.current === null) {
        return;
      }
      try {
        const image = await makeImageFromView(ref);
        if (image === null) {
          return;
        }
        if (!isCurrent()) {
          // 此结果从未提交给 Skia，可立即释放，避免跨页回写。
          snapshotPool.disposeDetached(image, { immediate: true });
          return;
        }
        if (slot === 'current') {
          snapshotPool.setCurrent(key, image);
        } else {
          snapshotPool.setPrev(key, image);
        }
        syncCurlAvailability();
      } catch {
        // 抓图失败时当前页面继续用原生滑页。
      }
    };
    let captureFrame: number | undefined;
    const settleFrame = requestAnimationFrame(() => {
      captureFrame = requestAnimationFrame(() => {
        // 等前页纹理完成延迟释放；串行抓图，全程最多一张在途纹理。
        const capturePages = async (): Promise<void> => {
          const key = snapshotPageKey(snap, snap.pageIndex);
          if (snap.pages[snap.pageIndex + 1] !== undefined && snapshotPool.getCurrent(key) === null) {
            await capture('current', key, currentCaptureRef);
          }
          if (slotBudget === 2 && snap.pageIndex > 0) {
            const prevKey = snapshotPageKey(snap, snap.pageIndex - 1);
            if (snapshotPool.getPrev(prevKey) === null) {
              await capture('prev', prevKey, prevCaptureRef);
            }
          }
        };
        const queue = (captureQueueRef.current ?? Promise.resolve()).then(capturePages);
        captureQueueRef.current = queue;
        void queue.finally(() => {
          if (captureQueueRef.current === queue) {
            captureQueueRef.current = null;
          }
        });
      });
    });
    syncCurlAvailability();
    return () => {
      captureToken.current += 1;
      cancelAnimationFrame(settleFrame);
      if (captureFrame !== undefined) {
        cancelAnimationFrame(captureFrame);
      }
    };
  }, [appState, curlEffect, curlIdentity, slotBudget, snapshotPool, syncCurlAvailability, turning, visibleSnapshot]);

  const animateNativeTurn = useCallback((direction: TurnDirection, hasAdjacentPage: boolean, epoch: number): void => {
    'worklet';
    if (epoch !== curlUiEpoch.value) {
      return;
    }
    turnLocked.value = true;
    runOnJS(beginTurn)(epoch);
    const transition = reduceMotion || !hasAdjacentPage ? 'fade' : 'slide';
    const onFinished = (finished?: boolean): void => {
      'worklet';
      if (epoch !== curlUiEpoch.value) {
        return;
      }
      if (!finished) {
        translationX.value = 0;
        pageOpacity.value = 1;
        runOnJS(endTurn)(epoch);
        return;
      }
      runOnJS(completeTurn)(direction, transition, epoch);
    };
    // 跨章时相邻页尚未排版，先淡出，避免把空白滑入视口。
    if (reduceMotion || !hasAdjacentPage) {
      translationX.value = reduceMotion ? 0 : withTiming(0, { duration: REDUCED_MOTION_DURATION_MS });
      pageOpacity.value = withTiming(0, PAGE_FADE_TIMING, onFinished);
      return;
    }
    translationX.value = withTiming(-direction * viewportWidth, { duration: PAGED_TURN_DURATION_MS }, onFinished);
  }, [beginTurn, completeTurn, curlUiEpoch, endTurn, pageOpacity, reduceMotion, translationX, turnLocked, viewportWidth]);

  const startCurl = useCallback((direction: TurnDirection, epoch: number, automatic: boolean): boolean => {
    const { identity, effect, pool } = curlOwnerRef.current;
    const snap = snapshotRef.current;
    if (epoch !== uiEpochRef.current || !mountedRef.current || backgroundRef.current ||
      turningRef.current || activeCurlRef.current !== null || effect === null || snap === null ||
      snap !== committedSnapshotRef.current || snap.pages[snap.pageIndex + direction] === undefined) {
      return false;
    }
    const image = direction === 1
      ? pool.getCurrent(snapshotPageKey(snap, snap.pageIndex))
      : pool.getPrev(snapshotPageKey(snap, snap.pageIndex - 1));
    if (image === null) {
      return false;
    }
    const curl: ActiveCurl = { id: ++curlIdRef.current, direction, effect, image, snapshot: snap, identity, automatic };
    curlReady.value = false;
    activeCurlRef.current = curl;
    setActiveCurl(curl);
    return true;
  }, [curlReady]);

  const animateCurlTurn = useCallback((curl: ActiveCurl, commit: boolean, epoch: number): void => {
    beginTurn(epoch);
    const direction = curl.direction;
    curlProgress.value = withTiming(commit ? 1 : 0, {
      duration: commit ? CURL_TURN_DURATION_MS : CURL_RETURN_DURATION_MS,
    }, (finished) => {
      'worklet';
      if (epoch !== curlUiEpoch.value) {
        return;
      }
      if (finished && commit) {
        runOnJS(completeTurn)(direction, 'curl', epoch);
      } else {
        runOnJS(endTurn)(epoch);
      }
    });
  }, [beginTurn, completeTurn, curlProgress, curlUiEpoch, endTurn]);

  const startDragCurl = useCallback((direction: TurnDirection, epoch: number): void => {
    if (!startCurl(direction, epoch, false) && epoch === uiEpochRef.current) {
      dragDirection.value = 0;
    }
  }, [dragDirection, startCurl]);

  const finishDragCurl = useCallback((direction: TurnDirection | 0, hasAdjacentPage: boolean, epoch: number): void => {
    if (epoch !== uiEpochRef.current || !mountedRef.current || backgroundRef.current) {
      return;
    }
    const curl = activeCurlRef.current;
    if (curl !== null && (direction === 0 || direction === curl.direction)) {
      animateCurlTurn(curl, direction !== 0, epoch);
      return;
    }
    // 反向甩动仍服从提交速度的方向，直接切到该方向的原生翻页。
    activeCurlRef.current = null;
    setActiveCurl(null);
    if (direction !== 0) {
      animateNativeTurn(direction, hasAdjacentPage, epoch);
    } else {
      endTurn(epoch);
    }
  }, [animateCurlTurn, animateNativeTurn, endTurn]);

  useLayoutEffect(() => {
    if (visibleCurl === null) {
      return;
    }
    const epoch = uiEpochRef.current;
    // Canvas 先提交完整正面，底页就位后再放开卷角进度。
    let backdropFrame: number | undefined;
    const canvasFrame = requestAnimationFrame(() => {
      backdropFrame = requestAnimationFrame(() => {
        if (activeCurlRef.current === visibleCurl && epoch === uiEpochRef.current) {
          setBackdropReadyId(visibleCurl.id);
        }
      });
    });
    return () => {
      cancelAnimationFrame(canvasFrame);
      if (backdropFrame !== undefined) {
        cancelAnimationFrame(backdropFrame);
      }
    };
  }, [visibleCurl]);

  useLayoutEffect(() => {
    if (visibleCurl === null || backdropReadyId !== visibleCurl.id) {
      return;
    }
    translationX.value = 0;
    curlReady.value = true;
    if (visibleCurl.automatic) {
      animateCurlTurn(visibleCurl, true, uiEpochRef.current);
    }
  }, [animateCurlTurn, backdropReadyId, curlReady, translationX, visibleCurl]);

  const handleTapAt = useCallback((x: number, width: number): void => {
    if (!mountedRef.current || turningRef.current || activeCurlRef.current !== null || backgroundRef.current ||
      snapshotRef.current !== committedSnapshotRef.current) {
      return;
    }
    const zone = resolvePagedTapZone(x, width);
    if (zone === 'toggle') {
      liveRef.current.onToggleChrome();
      return;
    }
    const direction = zone === 'prev' ? -1 : 1;
    if (direction === -1 ? atBookStart : atBookEnd) {
      notifyBoundaryEdge(direction === -1 ? 'start' : 'end');
      return;
    }
    const epoch = uiEpochRef.current;
    curlOriginX.value = direction === 1 ? width : 0;
    curlOriginY.value = viewportHeight * 0.88;
    curlTouchX.value = curlOriginX.value;
    curlTouchY.value = viewportHeight * 0.68;
    curlProgress.value = 0;
    if (startCurl(direction, epoch, true)) {
      turnLocked.value = true;
      beginTurn(epoch);
    } else if (curlRequested || reduceMotion) {
      animateNativeTurn(direction, direction === -1 ? hasPreviousPage : hasNextPage, epoch);
    } else {
      completeTurn(direction, 'slide', epoch);
    }
  }, [animateNativeTurn, atBookEnd, atBookStart, beginTurn, completeTurn, curlOriginX, curlRequested,
    curlOriginY, curlProgress, curlTouchX, curlTouchY, hasNextPage, hasPreviousPage, notifyBoundaryEdge,
    reduceMotion, startCurl, turnLocked, viewportHeight]);

  /* ---------------- 外部导航 / 外部切章 ---------------- */

  const navigationToken = navigation.token;
  const navigationChapterSlot = navigation.chapterSlot;
  const navigationParagraphIndex = navigation.paragraphIndex;
  const navigationLocalCharOffset = navigation.localCharOffset;
  const navigationAnchorContentHash = navigation.anchorContentHash;

  useEffect(() => {
    const live = liveRef.current;
    const navSlot =
      live.chapterCount === 0
        ? 0
        : Math.min(
            live.maxSlot,
            Math.max(
              0,
              Number.isFinite(navigationChapterSlot) ? Math.floor(navigationChapterSlot) : 0,
            ),
          );
    const paragraphIndex = normalizePendingParagraphIndex(navigationParagraphIndex);
    const localCharOffset = normalizePendingCharOffset(navigationLocalCharOffset);
    const anchorContentHash = navigationAnchorContentHash ?? null;
    const existing = snapshotRef.current;
    if (
      navAppliedTokenRef.current === navigationToken &&
      activeSlotRef.current === navSlot &&
      existing !== null &&
      existing.slot === navSlot
    ) {
      return;
    }
    if (activeCurlRef.current !== null || turningRef.current) {
      resetTurn();
    }
    cancelCurlWork();
    curlOwnerRef.current.pool.invalidateAll();
    navAppliedTokenRef.current = null;
    pendingRequestRef.current = {
      kind: 'anchor',
      slot: navSlot,
      paragraphIndex,
      localCharOffset,
      anchorContentHash,
      fromNavigationToken: navigationToken,
    };
    trimAttemptsRef.current.clear();
    if (navSlot !== activeSlotRef.current) {
      activeSlotRef.current = navSlot;
      anchorRef.current = null;
      applySnapshot(null);
      setActiveSlot(navSlot);
      if (liveRef.current.propSlot !== navSlot) {
        liveRef.current.onChapterSlotChange(navSlot);
      }
      return;
    }
    const snap = snapshotRef.current;
    const chapter = live.chapters[navSlot];
    if (snap === null || chapter === undefined) {
      return;
    }
    const expectedKey = buildChapterCacheKey({
      bookId: live.bookId,
      chapter,
      viewportWidth: live.viewportWidth,
      viewportHeight: live.viewportHeight,
      fontSize: live.fontSize,
      lineHeight: live.lineHeight,
      paragraphGap: live.paragraphGap,
      fontFamily: live.fontFamily,
      fontScale: live.fontScale,
      pixelRatio: live.pixelRatio,
    });
    if (
      snap.chapterId !== chapter.id ||
      snap.contentHash !== chapter.contentHash ||
      snap.cacheKey !== expectedKey
    ) {
      return;
    }
    const target = resolveAnchorPageIndex(
      chapter,
      snap.pages,
      paragraphIndex,
      localCharOffset,
      anchorContentHash,
    );
    pendingRequestRef.current = null;
    navAppliedTokenRef.current = navigationToken;
    const next: EngineSnapshot = { ...snap, pageIndex: target };
    applySnapshot(next);
    if (paragraphIndex >= 0 && paragraphIndex < chapter.paragraphs.length) {
      anchorRef.current = {
        slot: navSlot,
        paragraphIndex,
        localCharOffset,
        anchorContentHash: anchorContentHash ?? chapter.contentHash,
      };
    } else {
      anchorRef.current = anchorFromSnapshotPage(next, chapter);
    }
    const reachedBookEnd = resolvePagedReachedBookEnd({
      chapterSlot: navSlot,
      maxSlot: live.maxSlot,
      pageIndex: next.pageIndex,
      pageCount: next.pages.length,
      complete: next.complete,
    });
    emitPageInfo(next, chapter, reachedBookEnd);
  }, [
    navigationToken,
    navigationChapterSlot,
    navigationParagraphIndex,
    navigationLocalCharOffset,
    navigationAnchorContentHash,
    applySnapshot,
    cancelCurlWork,
    emitPageInfo,
    resetTurn,
  ]);

  useEffect(() => {
    if (propSlot === lastPropSlotRef.current) {
      return;
    }
    lastPropSlotRef.current = propSlot;
    if (propSlot === activeSlotRef.current) {
      // 本组件通知后外层同步回来的回声：内部已在目标章，不重置落点。
      return;
    }
    // 外部切章：按当前 navigation（仅当 navigation 指向同一章）或段首定位。
    const nav = liveRef.current.navigation;
    const navMatchesSlot = nav.chapterSlot === propSlot;
    activeSlotRef.current = propSlot;
    anchorRef.current = null;
    navAppliedTokenRef.current = null;
    trimAttemptsRef.current.clear();
    pendingRequestRef.current = {
      kind: 'anchor',
      slot: propSlot,
      paragraphIndex: navMatchesSlot ? normalizePendingParagraphIndex(nav.paragraphIndex) : 0,
      localCharOffset: navMatchesSlot ? normalizePendingCharOffset(nav.localCharOffset) : 0,
      anchorContentHash: navMatchesSlot ? (nav.anchorContentHash ?? null) : null,
    };
    applySnapshot(null);
    setActiveSlot(propSlot);
  }, [propSlot, applySnapshot]);

  /* ---------------- 手势（单一顶层 GestureDetector） ---------------- */

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(gesturesEnabled && !isBusy)
        .activeOffsetX([-PAGED_PAN_ACTIVE_OFFSET_X, PAGED_PAN_ACTIVE_OFFSET_X])
        .failOffsetY([-PAGED_PAN_FAIL_OFFSET_Y, PAGED_PAN_FAIL_OFFSET_Y])
        .onBegin((event) => {
          'worklet';
          dragStarted.value = false;
          if (turnLocked.value) {
            return;
          }
          dragEpoch.value = curlUiEpoch.value;
          dragDirection.value = 0;
          translationX.value = 0;
          curlProgress.value = 0;
          curlOriginX.value = event.x;
          curlOriginY.value = event.y;
          curlTouchX.value = event.x;
          curlTouchY.value = event.y;
        })
        .onUpdate((event) => {
          'worklet';
          if (turnLocked.value || dragEpoch.value !== curlUiEpoch.value || reduceMotion) {
            // 减弱动态时松手后走 150ms 淡出淡入。
            return;
          }
          if (!dragStarted.value) {
            dragStarted.value = true;
            const direction = event.translationX < 0 ? 1 : -1;
            if ((curlGestureAvailable.value & (direction === 1 ? 1 : 2)) !== 0) {
              dragDirection.value = direction;
              runOnJS(startDragCurl)(direction, dragEpoch.value);
            }
          }
          const curlDirection = dragDirection.value;
          if (curlDirection !== 0) {
            curlTouchX.value = curlOriginX.value + event.translationX;
            curlTouchY.value = curlOriginY.value + event.translationY;
            curlProgress.value = resolvePagedCurlProgress(event.translationX, curlDirection, viewportWidth);
            if (curlReady.value) {
              translationX.value = 0;
              return;
            }
          }
          const previewEdge = event.translationX > 0 && !hasPreviousPage
            ? 'start'
            : event.translationX < 0 && !hasNextPage
              ? 'end'
              : null;
          translationX.value = computeBoundaryDamping(event.translationX, previewEdge, viewportWidth);
        })
        .onEnd((event, success) => {
          'worklet';
          const epoch = dragEpoch.value;
          if (!success || turnLocked.value || epoch !== curlUiEpoch.value) {
            return;
          }
          const decision = resolveSwipeCommit({
            translationX: event.translationX,
            velocityX: event.velocityX,
            viewportWidth,
          });
          const blockedAtStart =
            atBookStart && (decision.commit ? decision.direction === -1 : event.translationX > 0);
          const blockedAtEnd =
            atBookEnd && (decision.commit ? decision.direction === 1 : event.translationX < 0);
          if (blockedAtStart || blockedAtEnd) {
            runOnJS(notifyBoundaryEdge)(blockedAtStart ? 'start' : 'end');
          }
          const direction = blockedAtStart || blockedAtEnd || !decision.commit ? 0 : decision.direction;
          const hasAdjacentPage = direction === -1 ? hasPreviousPage : hasNextPage;
          if (dragDirection.value !== 0) {
            turnLocked.value = true;
            if (!curlReady.value && direction === 0) {
              translationX.value = withSpring(0, RETURN_SPRING);
            }
            runOnJS(finishDragCurl)(direction, hasAdjacentPage, epoch);
          } else if (direction !== 0) {
            animateNativeTurn(direction, hasAdjacentPage, epoch);
          } else {
            translationX.value = reduceMotion ? 0 : withSpring(0, RETURN_SPRING);
          }
        })
        .onFinalize((_event, success) => {
          'worklet';
          const epoch = dragEpoch.value;
          if (!success && !turnLocked.value && epoch === curlUiEpoch.value) {
            translationX.value = reduceMotion ? 0 : withTiming(0, { duration: 120 });
            if (dragDirection.value !== 0) {
              turnLocked.value = true;
              runOnJS(finishDragCurl)(0, false, epoch);
            }
          }
        }),
    [animateNativeTurn, atBookEnd, atBookStart, curlGestureAvailable, curlOriginX, curlOriginY,
      curlProgress, curlReady, curlTouchX, curlTouchY, curlUiEpoch, dragDirection, dragEpoch,
      dragStarted, finishDragCurl, gesturesEnabled, hasNextPage, hasPreviousPage, isBusy,
      notifyBoundaryEdge, reduceMotion, startDragCurl, translationX, turnLocked, viewportWidth],
  );

  const longPressGesture = useMemo(
    () =>
      Gesture.LongPress()
        .enabled(gesturesEnabled && !isBusy)
        .minDuration(PAGED_LONG_PRESS_MS)
        .onStart((event) => {
          'worklet';
          runOnJS(handleLongPressAt)(event.y);
        }),
    [gesturesEnabled, isBusy, handleLongPressAt],
  );

  const tapGesture = useMemo(
    () =>
      Gesture.Tap()
        .enabled(gesturesEnabled && !isBusy)
        .maxDistance(12)
        .onEnd((event, success) => {
          'worklet';
          if (success && !turnLocked.value) {
            runOnJS(handleTapAt)(event.x, viewportWidth);
          }
        }),
    [gesturesEnabled, isBusy, handleTapAt, turnLocked, viewportWidth],
  );

  const composedGesture = useMemo(
    () => Gesture.Race(panGesture, Gesture.Exclusive(longPressGesture, tapGesture)),
    [panGesture, longPressGesture, tapGesture],
  );

  /* ---------------- 切片几何与批注角标 ---------------- */

  const sliceLayouts = useMemo(
    () =>
      resolvePageSliceLayouts(currentPage, currentNormalizedLines, {
        paragraphGap,
        headerHeight,
        lineHeight,
        contentWidth,
        fontSize,
      }),
    [
      currentPage,
      currentNormalizedLines,
      paragraphGap,
      headerHeight,
      lineHeight,
      contentWidth,
      fontSize,
    ],
  );
  layoutsRef.current = sliceLayouts;

  const annotationMarkers = useMemo(() => {
    if (currentPage === null || visibleSnapshot === null) {
      return [];
    }
    const footerTop = Math.max(0, viewportHeight - footerHeight);
    const markers: { readonly key: string; readonly paragraphIndex: number; readonly top: number }[] =
      [];
    for (const layout of sliceLayouts) {
      if (!annotatedParagraphs.has(layout.paragraphIndex)) {
        continue;
      }
      const rawTop = layout.top + layout.height / 2 - PAGED_ANNOTATION_TOUCH / 2;
      const maxTop = Math.max(0, footerTop - PAGED_ANNOTATION_TOUCH);
      markers.push({
        key: `${layout.paragraphIndex}:${layout.sliceIndex}`,
        paragraphIndex: layout.paragraphIndex,
        top: Math.max(0, Math.min(maxTop, rawTop)),
      });
    }
    return markers;
  }, [currentPage, visibleSnapshot, sliceLayouts, annotatedParagraphs, viewportHeight, footerHeight]);

  /* ---------------- 测量锚点 ---------------- */

  // 仅在换章 / 换布局（测量会话重建）时决定优先测量窗口；翻页不改变测量锚点，
  // 避免缓存命中重复回调冲掉已做的页高退回结果。
  const measureAnchorIdentity = `${activeSlot}:${activeChapter?.id ?? ''}:${activeChapter?.contentHash ?? ''}:${activeCacheKey}`;
  const measurerAnchorParagraphIndex = useMemo(() => {
    const pendingForMeasurer = pendingRequestRef.current;
    if (pendingForMeasurer !== null && pendingForMeasurer.slot === activeSlot) {
      if (pendingForMeasurer.kind === 'anchor') {
        return pendingForMeasurer.paragraphIndex;
      }
      return pendingForMeasurer.edge === 'last'
        ? Math.max(0, (activeChapter?.paragraphs.length ?? 1) - 1)
        : 0;
    }
    if (anchorRef.current !== null && anchorRef.current.slot === activeSlot) {
      return anchorRef.current.paragraphIndex;
    }
    if (
      navigation.chapterSlot === activeSlot &&
      Number.isFinite(navigation.paragraphIndex)
    ) {
      return Math.max(0, Math.floor(navigation.paragraphIndex));
    }
    return 0;
    // 故意只跟随测量会话身份（换章 / 换布局），不跟随翻页或 navigation token。
  }, [measureAnchorIdentity]);

  /* ---------------- 渲染 ---------------- */

  const pageCardLayout = {
    pageCount: visibleSnapshot?.pages.length ?? 0,
    chapter: activeChapter,
    viewportWidth,
    viewportHeight,
    footerHeight,
    fontSize,
    lineHeight,
    fontFamily,
    paragraphGap,
    paperTheme,
  };

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: paperTheme.paper,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        },
      ]}
    >
      <View style={styles.verticalMargin} />
      <View style={[styles.viewport, { width: viewportWidth, height: viewportHeight }]}>
        <GestureDetector gesture={composedGesture}>
          <Animated.View
            style={[
              styles.pageSurface,
              { width: viewportWidth, height: viewportHeight },
              pageAnimatedStyle,
            ]}
          >
            {previousPage !== undefined ? renderPageCard({
              ...pageCardLayout,
              page: previousPage,
              left: -viewportWidth,
            }) : null}
            {renderPageCard({
              ...pageCardLayout,
              page: showCurlNext ? (nextPage ?? currentPage) : currentPage,
              left: 0,
              onBodyLayout: showCurlNext ? undefined : handleBodyLayout,
            })}
            {nextPage !== undefined ? renderPageCard({
              ...pageCardLayout,
              page: nextPage,
              left: viewportWidth,
            }) : null}
          </Animated.View>
        </GestureDetector>
        {visibleCurl !== null ? (
          <CurlPageOverlay
            effect={visibleCurl.effect}
            image={visibleCurl.image}
            width={viewportWidth}
            height={viewportHeight}
            paperMode={paperTheme.key}
            direction={visibleCurl.direction}
            progress={displayedCurlProgress}
            originX={curlOriginX}
            originY={curlOriginY}
            touchX={curlTouchX}
            touchY={curlTouchY}
          />
        ) : null}
        {!turning && visibleCurl === null ? (
          <View pointerEvents="box-none" style={styles.markerLayer}>
            {annotationMarkers.map((marker) => (
              <Pressable
                key={marker.key}
                accessibilityRole="button"
                accessibilityLabel={`打开第 ${marker.paragraphIndex + 1} 段批注`}
                onPress={() => {
                  if (activeChapter === undefined) {
                    return;
                  }
                  const fullParagraphText = activeChapter.paragraphs[marker.paragraphIndex] ?? '';
                  onOpenParagraph(activeSlot, marker.paragraphIndex, fullParagraphText);
                }}
                style={[styles.annotationPressable, { top: marker.top }]}
              >
                <View style={[styles.annotationRing, { backgroundColor: paperTheme.hairline }]}>
                  <View style={[styles.annotationCore, { backgroundColor: paperTheme.paper }]}>
                    <View style={[styles.annotationDot, { backgroundColor: paperTheme.ink }]} />
                  </View>
                </View>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
      <View style={styles.verticalMargin} />
      {curlEffect !== null && appState !== 'background' && currentPage !== null ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.captureHost, { left: -viewportWidth - 1 }]}
        >
          {slotBudget === 2 && previousPage !== undefined ? renderPageCard({
            ...pageCardLayout, page: previousPage, left: 0, captureRef: prevCaptureRef,
          }) : null}
          {renderPageCard({ ...pageCardLayout, page: currentPage, left: 0, captureRef: currentCaptureRef })}
          {slotBudget === 2 && nextPage !== undefined ? renderPageCard({
            ...pageCardLayout, page: nextPage, left: 0, captureRef: nextCaptureRef,
          }) : null}
        </View>
      ) : null}
      {activeChapter !== undefined ? (
        <ChapterPageMeasurer
          key={`${bookId}:${activeChapter.id}:${activeCacheKey}`}
          bookId={bookId}
          chapter={activeChapter}
          viewportWidth={viewportWidth}
          viewportHeight={viewportHeight}
          fontSize={fontSize}
          fontFamily={fontFamily}
          paragraphGap={paragraphGap}
          headerHeight={headerHeight}
          footerHeight={footerHeight}
          anchorParagraphIndex={measurerAnchorParagraphIndex}
          fontScale={fontScale}
          pixelRatio={pixelRatio}
          onMeasured={handleMeasured}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  verticalMargin: {
    height: PAGED_VERTICAL_MARGIN,
  },
  viewport: {
    position: 'relative',
    overflow: 'hidden',
  },
  pageSurface: {
    position: 'relative',
  },
  adjacentPage: {
    position: 'absolute',
    top: 0,
  },
  captureHost: {
    position: 'absolute',
    top: 0,
  },
  captureCard: {
    opacity: 1,
  },
  pageBody: {
    overflow: 'hidden',
  },
  bodyColumn: {
    width: '100%',
  },
  eyebrowRow: {
    height: 15,
    justifyContent: 'center',
  },
  placeholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  footerHairline: {
    position: 'absolute',
    top: 0,
    left: READER_BODY_PADDING_H,
    right: READER_BODY_PADDING_H,
    height: StyleSheet.hairlineWidth,
  },
  footerTitle: {
    flexShrink: 1,
    marginRight: 12,
  },
  markerLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  annotationPressable: {
    position: 'absolute',
    right: 0,
    width: PAGED_ANNOTATION_TOUCH,
    height: PAGED_ANNOTATION_TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  annotationRing: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  annotationCore: {
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  annotationDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
});
