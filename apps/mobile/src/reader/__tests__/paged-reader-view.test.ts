/**
 * VAN-320 阶段 3A / 3B：`PagedReaderView` 纯判定函数单测。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  Text: 'Text',
  StyleSheet: {
    create: (styles: Record<string, unknown>) => styles,
    hairlineWidth: 1,
    absoluteFillObject: {},
  },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));

vi.mock('react-native-gesture-handler', () => ({
  GestureDetector: 'GestureDetector',
  Gesture: {
    Pan: () => ({}),
    Tap: () => ({}),
    LongPress: () => ({}),
    Race: () => ({}),
    Exclusive: () => ({}),
  },
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  ReduceMotion: { Never: 'never' },
  runOnJS: (fn: unknown) => fn,
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: unknown) => ({ value }),
  withSpring: (value: unknown) => value,
  withTiming: (value: unknown) => value,
  useReducedMotion: () => false,
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

vi.mock('expo-haptics', () => ({
  impactAsync: async () => undefined,
  ImpactFeedbackStyle: { Light: 'light' },
}));

vi.mock('../ReaderBodyText', () => ({
  ReaderBodyText: 'ReaderBodyText',
}));

vi.mock('@shopify/react-native-skia', () => ({
  makeImageFromView: vi.fn().mockResolvedValue(null),
}));

vi.mock('../CurlPageOverlay', () => ({
  CurlPageOverlay: 'CurlPageOverlay',
}));

import { resolvePageTurnTarget, type MeasuredReaderLine, type ReaderPage } from '../reader-pagination';
import {
  PAGED_ANNOTATION_TOUCH,
  PAGED_BOUNDARY_DAMPING_FACTOR,
  PAGED_HEIGHT_EPSILON,
  PAGED_LONG_PRESS_MS,
  PAGED_PAGE_TRIM_MAX_ATTEMPTS,
  PAGED_PAN_ACTIVE_OFFSET_X,
  PAGED_PAN_FAIL_OFFSET_Y,
  PAGED_SWIPE_VELOCITY_THRESHOLD,
  PAGED_TAP_ZONE_RATIO,
  PAGED_TURN_DURATION_MS,
  PAGED_VERTICAL_MARGIN,
  computeBoundaryDamping,
  findParagraphIndexAtY,
  resolvePageSliceLayouts,
  resolvePagedCurlProgress,
  resolvePagedReachedBookEnd,
  resolvePagedTapZone,
  resolvePagedViewportHeight,
  resolvePagedViewportWidth,
  resolveSwipeCommit,
  shouldTrimPagedBodyHeight,
} from '../PagedReaderView';

describe('PagedReaderView：常量口径', () => {
  it('与契约一致', () => {
    expect(PAGED_VERTICAL_MARGIN).toBe(12);
    expect(PAGED_TAP_ZONE_RATIO).toBe(0.3);
    expect(PAGED_SWIPE_VELOCITY_THRESHOLD).toBe(600);
    expect(PAGED_BOUNDARY_DAMPING_FACTOR).toBe(0.3);
    expect(PAGED_ANNOTATION_TOUCH).toBe(48);
    expect(PAGED_PAGE_TRIM_MAX_ATTEMPTS).toBe(6);
    expect(PAGED_HEIGHT_EPSILON).toBe(0.5);
    expect(PAGED_PAN_ACTIVE_OFFSET_X).toBe(10);
    expect(PAGED_PAN_FAIL_OFFSET_Y).toBe(24);
    expect(PAGED_LONG_PRESS_MS).toBe(350);
    expect(PAGED_TURN_DURATION_MS).toBeGreaterThan(0);
  });
});

describe('resolvePagedTapZone：左 30% / 中 40% / 右 30%', () => {
  const width = 300;

  it('左 30% 上一页', () => {
    expect(resolvePagedTapZone(0, width)).toBe('prev');
    expect(resolvePagedTapZone(89.99, width)).toBe('prev');
  });

  it('中 40% 显隐顶栏（含 30% 与 70% 边界）', () => {
    expect(resolvePagedTapZone(90, width)).toBe('toggle');
    expect(resolvePagedTapZone(150, width)).toBe('toggle');
    expect(resolvePagedTapZone(209.99, width)).toBe('toggle');
  });

  it('右 30% 下一页', () => {
    expect(resolvePagedTapZone(210, width)).toBe('next');
    expect(resolvePagedTapZone(300, width)).toBe('next');
  });

  it('非法值安全回落 toggle', () => {
    expect(resolvePagedTapZone(Number.NaN, width)).toBe('toggle');
    expect(resolvePagedTapZone(150, Number.NaN)).toBe('toggle');
    expect(resolvePagedTapZone(150, 0)).toBe('toggle');
    expect(resolvePagedTapZone(150, -10)).toBe('toggle');
    expect(resolvePagedTapZone(-1, width)).toBe('toggle');
    expect(resolvePagedTapZone(301, width)).toBe('toggle');
    expect(resolvePagedTapZone(Number.POSITIVE_INFINITY, width)).toBe('toggle');
  });
});

describe('findParagraphIndexAtY：切片纵向命中', () => {
  const layouts = [
    { paragraphIndex: 0, top: 0, bottom: 20 },
    { paragraphIndex: 2, top: 20, bottom: 40 },
    { paragraphIndex: 5, top: 58, bottom: 90 },
  ];

  it('命中 top <= y <= bottom 并返回原段落索引', () => {
    expect(findParagraphIndexAtY(layouts, 0)).toBe(0);
    expect(findParagraphIndexAtY(layouts, 10)).toBe(0);
    expect(findParagraphIndexAtY(layouts, 20)).toBe(0);
    expect(findParagraphIndexAtY(layouts, 20.5)).toBe(2);
    expect(findParagraphIndexAtY(layouts, 40)).toBe(2);
    expect(findParagraphIndexAtY(layouts, 58)).toBe(5);
    expect(findParagraphIndexAtY(layouts, 90)).toBe(5);
  });

  it('未命中返回 null', () => {
    expect(findParagraphIndexAtY(layouts, -0.1)).toBeNull();
    expect(findParagraphIndexAtY(layouts, 40.1)).toBeNull();
    expect(findParagraphIndexAtY(layouts, 57.9)).toBeNull();
    expect(findParagraphIndexAtY(layouts, 91)).toBeNull();
    expect(findParagraphIndexAtY(layouts, Number.NaN)).toBeNull();
    expect(findParagraphIndexAtY([], 10)).toBeNull();
  });
});

describe('resolveSwipeCommit：位移 30% / 速度阈值 / 反向 / 零宽', () => {
  it('位移达页宽 30% 提交（左滑下一页 = 1，右滑上一页 = -1）', () => {
    expect(resolveSwipeCommit({ translationX: -90, velocityX: 0, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: 1,
    });
    expect(resolveSwipeCommit({ translationX: 90, velocityX: 0, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: -1,
    });
  });

  it('位移不足且速度不足时取消', () => {
    expect(resolveSwipeCommit({ translationX: -89.9, velocityX: -100, viewportWidth: 300 })).toEqual({
      commit: false,
      direction: 0,
    });
    expect(resolveSwipeCommit({ translationX: 0, velocityX: 0, viewportWidth: 300 })).toEqual({
      commit: false,
      direction: 0,
    });
  });

  it('速度达 600 px/s 阈值提交（位移不足时由速度方向决定）', () => {
    expect(resolveSwipeCommit({ translationX: -10, velocityX: -600, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: 1,
    });
    expect(resolveSwipeCommit({ translationX: 10, velocityX: 600, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: -1,
    });
    expect(resolveSwipeCommit({ translationX: -10, velocityX: -599.9, viewportWidth: 300 })).toEqual({
      commit: false,
      direction: 0,
    });
  });

  it('位移已过阈值时位移方向优先（速度反向不改变已提交方向）', () => {
    expect(resolveSwipeCommit({ translationX: 100, velocityX: -2000, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: -1,
    });
    expect(resolveSwipeCommit({ translationX: -100, velocityX: 2000, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: 1,
    });
  });

  it('反向轻甩：位移低于阈值时由反向速度决定提交方向', () => {
    expect(resolveSwipeCommit({ translationX: 40, velocityX: -800, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: 1,
    });
    expect(resolveSwipeCommit({ translationX: -40, velocityX: 800, viewportWidth: 300 })).toEqual({
      commit: true,
      direction: -1,
    });
  });

  it('零宽 / 非法宽度 / 非有限值取消', () => {
    expect(resolveSwipeCommit({ translationX: -500, velocityX: -5000, viewportWidth: 0 })).toEqual({
      commit: false,
      direction: 0,
    });
    expect(resolveSwipeCommit({ translationX: -500, velocityX: -5000, viewportWidth: -1 })).toEqual({
      commit: false,
      direction: 0,
    });
    expect(
      resolveSwipeCommit({ translationX: -500, velocityX: -5000, viewportWidth: Number.NaN }),
    ).toEqual({ commit: false, direction: 0 });
    expect(
      resolveSwipeCommit({
        translationX: Number.NaN,
        velocityX: Number.NaN,
        viewportWidth: 300,
      }),
    ).toEqual({ commit: false, direction: 0 });
  });
});

describe('resolvePagedCurlProgress：手势在选中方向上的进度', () => {
  it('正反方向使用相同的页宽比例，并在反向拉回时归零', () => {
    expect(resolvePagedCurlProgress(-100, 1, 400)).toBe(0.25);
    expect(resolvePagedCurlProgress(100, -1, 400)).toBe(0.25);
    expect(resolvePagedCurlProgress(100, 1, 400)).toBe(0);
    expect(resolvePagedCurlProgress(-100, -1, 400)).toBe(0);
  });

  it('拖出视口封顶，拒绝非法输入', () => {
    expect(resolvePagedCurlProgress(-600, 1, 400)).toBe(1);
    expect(resolvePagedCurlProgress(400, -1, 400)).toBe(1);
    expect(resolvePagedCurlProgress(10, -1, 0)).toBe(0);
    expect(resolvePagedCurlProgress(10, -1, Number.POSITIVE_INFINITY)).toBe(0);
    expect(resolvePagedCurlProgress(Number.NaN, 1, 400)).toBe(0);
  });
});

describe('computeBoundaryDamping：边界阻尼', () => {
  it('无边界时原样返回（非法值归 0）', () => {
    expect(computeBoundaryDamping(120, null, 300)).toBe(120);
    expect(computeBoundaryDamping(-120, null, 300)).toBe(-120);
    expect(computeBoundaryDamping(Number.NaN, null, 300)).toBe(0);
  });

  it('首页右滑（start + 正向）温和阻尼并封顶', () => {
    expect(computeBoundaryDamping(20, 'start', 300)).toBeCloseTo(6, 5);
    expect(computeBoundaryDamping(100, 'start', 300)).toBeCloseTo(24, 5);
    expect(computeBoundaryDamping(1000, 'start', 300)).toBeCloseTo(24, 5);
  });

  it('末页左滑（end + 负向）温和阻尼并封顶', () => {
    expect(computeBoundaryDamping(-20, 'end', 300)).toBeCloseTo(-6, 5);
    expect(computeBoundaryDamping(-100, 'end', 300)).toBeCloseTo(-24, 5);
    expect(computeBoundaryDamping(-1000, 'end', 300)).toBeCloseTo(-24, 5);
  });

  it('非边界方向原样返回', () => {
    expect(computeBoundaryDamping(-80, 'start', 300)).toBe(-80);
    expect(computeBoundaryDamping(80, 'end', 300)).toBe(80);
  });

  it('零宽时仍给出最小过冲上限 12', () => {
    expect(computeBoundaryDamping(100, 'start', 0)).toBe(12);
    expect(computeBoundaryDamping(-100, 'end', 0)).toBe(-12);
  });
});

describe('跨章目标判定（resolvePageTurnTarget 复用）', () => {
  it('末页后翻进下章首页、首页前翻回上章末页', () => {
    expect(
      resolvePageTurnTarget({ chapterSlot: 1, chapterCount: 3, pageIndex: 2, pageCount: 3, direction: 1 }),
    ).toEqual({ kind: 'cross_chapter', chapterSlot: 2, edge: 'first' });
    expect(
      resolvePageTurnTarget({ chapterSlot: 1, chapterCount: 3, pageIndex: 0, pageCount: 3, direction: -1 }),
    ).toEqual({ kind: 'cross_chapter', chapterSlot: 0, edge: 'last' });
  });

  it('首章首页 / 末章末页为 boundary（调用方走边界反馈）', () => {
    expect(
      resolvePageTurnTarget({ chapterSlot: 0, chapterCount: 3, pageIndex: 0, pageCount: 3, direction: -1 }),
    ).toEqual({ kind: 'boundary' });
    expect(
      resolvePageTurnTarget({ chapterSlot: 2, chapterCount: 3, pageIndex: 2, pageCount: 3, direction: 1 }),
    ).toEqual({ kind: 'boundary' });
  });

  it('同章翻页返回 same_chapter 目标页', () => {
    expect(
      resolvePageTurnTarget({ chapterSlot: 1, chapterCount: 3, pageIndex: 0, pageCount: 2, direction: 1 }),
    ).toEqual({ kind: 'same_chapter', pageIndex: 1 });
  });
});

describe('resolvePagedReachedBookEnd：单页末章完读与多页末章保护', () => {
  const singlePage = { chapterSlot: 0, maxSlot: 0, pageIndex: 0, pageCount: 1, complete: true };
  const finalChapter = { ...singlePage, chapterSlot: 2, maxSlot: 2, pageCount: 3 };

  it('非末章或没有页面时不算完读', () => {
    expect(resolvePagedReachedBookEnd({ ...singlePage, maxSlot: 2 })).toBe(false);
    expect(resolvePagedReachedBookEnd({ ...singlePage, pageCount: 0 })).toBe(false);
  });

  it('直接打开一本完整单页短书或跨入完整单页末章时闭合完读', () => {
    expect(resolvePagedReachedBookEnd(singlePage)).toBe(true);
    expect(resolvePagedReachedBookEnd({ ...singlePage, chapterSlot: 2, maxSlot: 2, crossEdge: 'first' })).toBe(true);
  });

  it('部分测量暂估为一页时不算完读', () => {
    expect(resolvePagedReachedBookEnd({ ...singlePage, complete: false, crossEdge: 'first' })).toBe(false);
  });

  it('主动向后翻到多页末章的末页才算完读', () => {
    expect(resolvePagedReachedBookEnd({ ...finalChapter, pageIndex: 2, turnDirection: 1 })).toBe(true);
    expect(resolvePagedReachedBookEnd({ ...finalChapter, pageIndex: 2, turnDirection: -1 })).toBe(false);
    expect(resolvePagedReachedBookEnd({ ...finalChapter, pageIndex: 2 })).toBe(false);
  });

  it('进入多页末章首页或后翻到跨多页末段的中间页时不算完读', () => {
    expect(resolvePagedReachedBookEnd({ ...finalChapter, crossEdge: 'first' })).toBe(false);
    expect(resolvePagedReachedBookEnd({ ...finalChapter, pageIndex: 1, turnDirection: 1 })).toBe(false);
  });
});

describe('固定安全区视口计算', () => {
  it('resolvePagedViewportWidth 扣除左右安全区', () => {
    expect(resolvePagedViewportWidth(390)).toBe(390);
    expect(resolvePagedViewportWidth(390, 10, 20)).toBe(360);
    expect(resolvePagedViewportWidth(20, 10, 20)).toBe(1);
    expect(resolvePagedViewportWidth(Number.NaN)).toBe(1);
  });

  it('resolvePagedViewportHeight 扣除上下安全区与恒定页边距', () => {
    expect(resolvePagedViewportHeight(844, 47, 34)).toBe(844 - 47 - 34 - 2 * PAGED_VERTICAL_MARGIN);
    expect(resolvePagedViewportHeight(10, 47, 34)).toBe(1);
    expect(resolvePagedViewportHeight(844)).toBe(844 - 2 * PAGED_VERTICAL_MARGIN);
  });

  it('shouldTrimPagedBodyHeight 容差判定', () => {
    expect(shouldTrimPagedBodyHeight(500, 500)).toBe(false);
    expect(shouldTrimPagedBodyHeight(500.4, 500)).toBe(false);
    expect(shouldTrimPagedBodyHeight(500.6, 500)).toBe(true);
    expect(shouldTrimPagedBodyHeight(600, 500)).toBe(true);
    expect(shouldTrimPagedBodyHeight(600, 0)).toBe(false);
    expect(shouldTrimPagedBodyHeight(Number.NaN, 500)).toBe(false);
  });
});

describe('resolvePageSliceLayouts：切片纵向几何', () => {
  function measuredLine(
    paragraphIndex: number,
    charStart: number,
    charEnd: number,
    top: number,
    height = 28,
  ): MeasuredReaderLine {
    return {
      paragraphIndex,
      charStart,
      charEnd,
      top,
      bottom: top + height,
      height,
      width: 300,
    };
  }

  const page: ReaderPage = {
    pageIndex: 0,
    hasHeader: true,
    slices: [
      {
        paragraphIndex: 0,
        charStart: 0,
        charEnd: 4,
        text: 'abcd',
        isParagraphStart: true,
        isParagraphEnd: true,
        isLastInChapter: false,
      },
      {
        paragraphIndex: 1,
        charStart: 0,
        charEnd: 4,
        text: 'efgh',
        isParagraphStart: true,
        isParagraphEnd: true,
        isLastInChapter: true,
      },
    ],
  };

  const lines: MeasuredReaderLine[] = [
    measuredLine(0, 0, 4, 0),
    measuredLine(1, 0, 2, 0),
    measuredLine(1, 2, 4, 28),
  ];

  it('首页标题块偏移 + 段间距 + 实测行高求和', () => {
    const layouts = resolvePageSliceLayouts(page, lines, {
      paragraphGap: 18,
      headerHeight: 65,
      lineHeight: 28,
      contentWidth: 346,
      fontSize: 17,
    });
    expect(layouts).toEqual([
      { paragraphIndex: 0, sliceIndex: 0, top: 65, bottom: 93, height: 28 },
      { paragraphIndex: 1, sliceIndex: 1, top: 111, bottom: 167, height: 56 },
    ]);
  });

  it('无标题块时从 0 开始，同段切片不额外加段间距', () => {
    const sameParagraphPage: ReaderPage = {
      pageIndex: 1,
      hasHeader: false,
      slices: [
        {
          paragraphIndex: 1,
          charStart: 0,
          charEnd: 2,
          text: 'ef',
          isParagraphStart: true,
          isParagraphEnd: false,
          isLastInChapter: false,
        },
        {
          paragraphIndex: 1,
          charStart: 2,
          charEnd: 4,
          text: 'gh',
          isParagraphStart: false,
          isParagraphEnd: true,
          isLastInChapter: true,
        },
      ],
    };
    const layouts = resolvePageSliceLayouts(sameParagraphPage, lines, {
      paragraphGap: 18,
      headerHeight: 65,
      lineHeight: 28,
      contentWidth: 346,
      fontSize: 17,
    });
    expect(layouts).toEqual([
      { paragraphIndex: 1, sliceIndex: 0, top: 0, bottom: 28, height: 28 },
      { paragraphIndex: 1, sliceIndex: 1, top: 28, bottom: 56, height: 28 },
    ]);
  });

  it('未测段落按 contentWidth + 页边距 / fontSize 估算行数（与 paginate 同口径）', () => {
    const unmeasuredPage: ReaderPage = {
      pageIndex: 0,
      hasHeader: false,
      slices: [
        {
          paragraphIndex: 0,
          charStart: 0,
          charEnd: 45,
          text: '字'.repeat(45),
          isParagraphStart: true,
          isParagraphEnd: true,
          isLastInChapter: true,
        },
      ],
    };
    const layouts = resolvePageSliceLayouts(unmeasuredPage, [], {
      paragraphGap: 18,
      headerHeight: 65,
      lineHeight: 28,
      contentWidth: 346,
      fontSize: 17,
    });
    // estimateWidth = 346 + 44 = 390；charsPerLine = floor(390 / 17) = 22；ceil(45 / 22) = 3 行。
    expect(layouts).toEqual([
      { paragraphIndex: 0, sliceIndex: 0, top: 0, bottom: 84, height: 84 },
    ]);
  });

  it('空页 / 空切片返回 []', () => {
    expect(
      resolvePageSliceLayouts(null, [], {
        paragraphGap: 18,
        headerHeight: 65,
        lineHeight: 28,
        contentWidth: 346,
        fontSize: 17,
      }),
    ).toEqual([]);
    expect(
      resolvePageSliceLayouts(
        { pageIndex: 0, hasHeader: true, slices: [] },
        [],
        { paragraphGap: 18, headerHeight: 65, lineHeight: 28, contentWidth: 346, fontSize: 17 },
      ),
    ).toEqual([]);
  });
});
