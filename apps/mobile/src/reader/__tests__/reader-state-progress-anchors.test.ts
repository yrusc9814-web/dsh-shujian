/**
 * VAN-320：阅读器双进度锚点与完读保护单测（纯函数）。
 *
 * 覆盖 R01：
 * - 末章末段未真正到达全书底部时 furthest 严禁推进至末段；
 * - `reachedBookEnd === true` 才表达完读（含单章单段 `paragraphIndex: 1` 口径）；
 * - 末章仅 1 段且有上一章时 furthest 停在上一章末段（含稀疏章号）；
 * - 非末章正常推进；空书安全；
 * - `resolvePersistParagraphIndex` 兼容既有语义。
 */
import { describe, expect, it } from 'vitest';

import {
  resolvePersistParagraphIndex,
  resolveReaderProgressAnchors,
} from '../reader-state';

/** 两章书（章号连续）：首章 3 段，末章 2 段。 */
const TWO_CHAPTERS = [
  { chapterIndex: 0, paragraphCount: 3 },
  { chapterIndex: 1, paragraphCount: 2 },
] as const;

/** 稀疏章号书：真实章号 0 / 2 / 5，末章 1 段。 */
const SPARSE_LAST_SINGLE = [
  { chapterIndex: 0, paragraphCount: 4 },
  { chapterIndex: 2, paragraphCount: 3 },
  { chapterIndex: 5, paragraphCount: 1 },
] as const;

describe('resolveReaderProgressAnchors：R01 完读保护', () => {
  it('两章书末章 2 段：进末段但未到底 → furthest 停倒数第二段，resume 记录末段', () => {
    // 模拟跨 5 屏末段刚进第 1 屏：resume 落点在末段（段 1），但没到底。
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 1,
      chapters: TWO_CHAPTERS,
      resumeParagraphIndex: 1,
      reachedBookEnd: false,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 0 });
  });

  it('两章书末章 2 段：真正 reachedBookEnd → 双锚点都推进至末段', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 1,
      chapters: TWO_CHAPTERS,
      resumeParagraphIndex: 1,
      reachedBookEnd: true,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
  });

  it('单章单段：未到底 furthest 停段首；到底 paragraphIndex 提升为 1 表达完读', () => {
    const single = [{ chapterIndex: 0, paragraphCount: 1 }] as const;
    const notEnd = resolveReaderProgressAnchors({
      chapterSlot: 0,
      chapters: single,
      resumeParagraphIndex: 0,
      reachedBookEnd: false,
    });
    expect(notEnd.resumeAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 0 });
    expect(notEnd.furthestAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 0 });

    const end = resolveReaderProgressAnchors({
      chapterSlot: 0,
      chapters: single,
      resumeParagraphIndex: 0,
      reachedBookEnd: true,
    });
    expect(end.resumeAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 1 });
    expect(end.furthestAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 1 });
  });

  it('多章多段末章到底：双锚点推进至末段（paragraphCount - 1 口径）', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 1,
      chapters: TWO_CHAPTERS,
      resumeParagraphIndex: 0,
      reachedBookEnd: true,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
  });

  it('末章仅 1 段但有上一章：未到底 furthest 停上一章末段，resume 仍在末章段首', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 1,
      chapters: [
        { chapterIndex: 0, paragraphCount: 4 },
        { chapterIndex: 1, paragraphCount: 1 },
      ],
      resumeParagraphIndex: 0,
      reachedBookEnd: false,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 0 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 3 });
  });

  it('稀疏章号：末章真实章号 5（1 段）未到底 → furthest 停上一章真实章号 2 末段', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 2,
      chapters: SPARSE_LAST_SINGLE,
      resumeParagraphIndex: 0,
      reachedBookEnd: false,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 5, paragraphIndex: 0 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 2, paragraphIndex: 2 });
  });

  it('稀疏章号：末章真实章号 5 到底 → 双锚点用真实章号 5', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 2,
      chapters: SPARSE_LAST_SINGLE,
      resumeParagraphIndex: 0,
      reachedBookEnd: true,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 5, paragraphIndex: 0 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 5, paragraphIndex: 0 });
  });

  it('非末章正常推进：furthest 与 resume 都记录当前段', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 0,
      chapters: TWO_CHAPTERS,
      resumeParagraphIndex: 2,
      reachedBookEnd: false,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 2 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 2 });
  });

  it('非末章声明 reachedBookEnd 也不推进完读口径', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 0,
      chapters: TWO_CHAPTERS,
      resumeParagraphIndex: 2,
      reachedBookEnd: true,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 2 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 2 });
  });

  it('chapterSlot 越界钳到合法槽位；resume 段号越界钳到末段', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 99,
      chapters: TWO_CHAPTERS,
      resumeParagraphIndex: 99,
      reachedBookEnd: false,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
    // 已进末段但未到底：furthest 保护在倒数第二段。
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 0 });
  });

  it('空书安全返回全 0', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 0,
      chapters: [],
      resumeParagraphIndex: 3,
      reachedBookEnd: true,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 0 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 0, paragraphIndex: 0 });
  });

  it('多段末章 resume 越界钳到末段：未到底 furthest 仍保护在倒数第二段', () => {
    const anchors = resolveReaderProgressAnchors({
      chapterSlot: 1,
      chapters: TWO_CHAPTERS,
      resumeParagraphIndex: 42,
      reachedBookEnd: false,
    });
    expect(anchors.resumeAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
    expect(anchors.furthestAnchor).toEqual({ chapterIndex: 1, paragraphIndex: 0 });
  });
});

describe('resolvePersistParagraphIndex：兼容既有语义（共享内核）', () => {
  it('非末章返回 clamped', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 0,
        chapterCount: 3,
        paragraphIndex: 2,
        paragraphCount: 5,
      }),
    ).toBe(2);
  });

  it('末章未声明到底返回 clamped', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 2,
        chapterCount: 3,
        paragraphIndex: 6,
        paragraphCount: 7,
      }),
    ).toBe(6);
  });

  it('末章越界段号钳到末段索引', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 2,
        chapterCount: 3,
        paragraphIndex: 99,
        paragraphCount: 7,
      }),
    ).toBe(6);
  });

  it('末章到底返回 paragraphCount - 1', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 2,
        chapterCount: 3,
        paragraphIndex: 3,
        paragraphCount: 7,
        reachedBookEnd: true,
      }),
    ).toBe(6);
  });

  it('非末章到底也不推进', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 0,
        chapterCount: 3,
        paragraphIndex: 4,
        paragraphCount: 5,
        reachedBookEnd: true,
      }),
    ).toBe(4);
  });

  it('1 章 1 段：未到底 0，到底 1', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 0,
        chapterCount: 1,
        paragraphIndex: 0,
        paragraphCount: 1,
      }),
    ).toBe(0);
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 0,
        chapterCount: 1,
        paragraphIndex: 0,
        paragraphCount: 1,
        reachedBookEnd: true,
      }),
    ).toBe(1);
  });

  it('空章归 0', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 0,
        chapterCount: 1,
        paragraphIndex: 3,
        paragraphCount: 0,
      }),
    ).toBe(0);
  });
});
