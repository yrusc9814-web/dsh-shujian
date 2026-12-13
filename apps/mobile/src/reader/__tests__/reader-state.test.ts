/**
 * VAN-241：阅读器落点与进度语义单测（纯函数）。
 */
import { describe, expect, it } from 'vitest';

import type { ReaderProgressState } from '../../db/reader-store';
import {
  READER_FONT_DEFAULT,
  READER_FONT_MAX,
  READER_FONT_MIN,
  clampChapterIndex,
  clampParagraphIndex,
  clampReaderFontSize,
  resolvePersistParagraphIndex,
  resolveReaderEntry,
  resolveReaderMode,
  stepReaderFontSize,
} from '../reader-state';

/** 三章书：段数分别为 5 / 2 / 7。 */
const CHAPTERS = [
  { chapterIndex: 0, paragraphCount: 5 },
  { chapterIndex: 1, paragraphCount: 2 },
  { chapterIndex: 2, paragraphCount: 7 },
] as const;

/** 构造一份进度快照。 */
function progress(patch: Partial<ReaderProgressState> = {}): ReaderProgressState {
  return {
    resetEpoch: 0,
    furthest: { resetEpoch: 0, chapterIndex: 0, paragraphIndex: 0 },
    resume: { resetEpoch: 0, chapterIndex: 0, paragraphIndex: 0 },
    localScrollOffset: 0,
    updatedAtMs: 0,
    ...patch,
  };
}

describe('字号口径（14~28、步进 1、默认 17）', () => {
  it('常量与持久化口径一致', () => {
    expect(READER_FONT_MIN).toBe(14);
    expect(READER_FONT_MAX).toBe(28);
    expect(READER_FONT_DEFAULT).toBe(17);
  });

  it('越界钳制与非有限值回落默认', () => {
    expect(clampReaderFontSize(1)).toBe(READER_FONT_MIN);
    expect(clampReaderFontSize(99)).toBe(READER_FONT_MAX);
    expect(clampReaderFontSize(22.6)).toBe(23);
    expect(clampReaderFontSize(Number.NaN)).toBe(READER_FONT_DEFAULT);
    expect(clampReaderFontSize(Number.POSITIVE_INFINITY)).toBe(READER_FONT_DEFAULT);
    expect(clampReaderFontSize('20')).toBe(READER_FONT_DEFAULT);
  });

  it('步进 1，边界保持不变', () => {
    expect(stepReaderFontSize(17, 1)).toBe(18);
    expect(stepReaderFontSize(17, -1)).toBe(16);
    expect(stepReaderFontSize(14, -1)).toBe(14);
    expect(stepReaderFontSize(28, 1)).toBe(28);
    expect(stepReaderFontSize(Number.NaN, 1)).toBe(18);
  });
});

describe('clampChapterIndex / clampParagraphIndex', () => {  it('章节索引钳到 0..count-1，空书归 0', () => {
    expect(clampChapterIndex(-3, 3)).toBe(0);
    expect(clampChapterIndex(99, 3)).toBe(2);
    expect(clampChapterIndex(1.7, 3)).toBe(1);
    expect(clampChapterIndex(Number.NaN, 3)).toBe(0);
    expect(clampChapterIndex(2, 0)).toBe(0);
  });

  it('段落索引钳到 0..count-1，空章归 0', () => {
    expect(clampParagraphIndex(-1, 4)).toBe(0);
    expect(clampParagraphIndex(9, 4)).toBe(3);
    expect(clampParagraphIndex(2.9, 4)).toBe(2);
    expect(clampParagraphIndex(3, 0)).toBe(0);
  });
});

describe('resolveReaderEntry：继续阅读', () => {
  it('落到 resume 并恢复本机像素偏移', () => {
    const target = resolveReaderEntry(
      { kind: 'continue' },
      progress({
        resume: { resetEpoch: 0, chapterIndex: 1, paragraphIndex: 1 },
        localScrollOffset: 486.5,
      }),
      CHAPTERS,
    );
    expect(target).toEqual({
      chapterIndex: 1,
      paragraphIndex: 1,
      restoreScrollOffset: 486.5,
    });
  });

  it('resume 段号越界时钳到该章最后一段', () => {
    const target = resolveReaderEntry(
      { kind: 'continue' },
      progress({
        resume: { resetEpoch: 0, chapterIndex: 1, paragraphIndex: 99 },
        localScrollOffset: 120,
      }),
      CHAPTERS,
    );
    expect(target.chapterIndex).toBe(1);
    expect(target.paragraphIndex).toBe(1);
  });

  it('resume 章节越界时钳到最后一章且不恢复跨章偏移', () => {
    const target = resolveReaderEntry(
      { kind: 'continue' },
      progress({
        resume: { resetEpoch: 0, chapterIndex: 42, paragraphIndex: 3 },
        localScrollOffset: 900,
      }),
      CHAPTERS,
    );
    expect(target.chapterIndex).toBe(2);
    expect(target.paragraphIndex).toBe(3);
    expect(target.restoreScrollOffset).toBe(0);
  });

  it('空书返回全 0', () => {
    expect(resolveReaderEntry({ kind: 'continue' }, progress(), [])).toEqual({
      chapterIndex: 0,
      paragraphIndex: 0,
      restoreScrollOffset: 0,
    });
  });
});

describe('resolveReaderEntry：目录点击指定章', () => {
  it('直接落到章首且不恢复偏移', () => {
    expect(
      resolveReaderEntry(
        { kind: 'chapter', chapterIndex: 2 },
        progress({ resume: { resetEpoch: 0, chapterIndex: 1, paragraphIndex: 1 }, localScrollOffset: 700 }),
        CHAPTERS,
      ),
    ).toEqual({ chapterIndex: 2, paragraphIndex: 0, restoreScrollOffset: 0 });
  });

  it('越界章节钳到有效范围', () => {
    expect(
      resolveReaderEntry({ kind: 'chapter', chapterIndex: 17 }, progress(), CHAPTERS).chapterIndex,
    ).toBe(2);
    expect(
      resolveReaderEntry({ kind: 'chapter', chapterIndex: -4 }, progress(), CHAPTERS).chapterIndex,
    ).toBe(0);
  });
});

describe('resolveReaderEntry / resolveReaderMode：原书依据只读查阅', () => {
  it('evidence 落到目标章节目标段落，永不恢复像素偏移', () => {
    const target = resolveReaderEntry(
      { kind: 'evidence', chapterIndex: 2, paragraphIndex: 5 },
      progress({
        resume: { resetEpoch: 0, chapterIndex: 1, paragraphIndex: 1 },
        localScrollOffset: 260,
      }),
      CHAPTERS,
    );
    expect(target).toEqual({ chapterIndex: 2, paragraphIndex: 5, restoreScrollOffset: 0 });
  });

  it('省略段落时落章首；越界段落与章节都被钳制', () => {
    expect(
      resolveReaderEntry({ kind: 'evidence', chapterIndex: 1 }, progress(), CHAPTERS),
    ).toEqual({ chapterIndex: 1, paragraphIndex: 0, restoreScrollOffset: 0 });
    expect(
      resolveReaderEntry(
        { kind: 'evidence', chapterIndex: 99, paragraphIndex: 99 },
        progress(),
        CHAPTERS,
      ),
    ).toEqual({ chapterIndex: 2, paragraphIndex: 6, restoreScrollOffset: 0 });
    expect(
      resolveReaderEntry({ kind: 'evidence', chapterIndex: -3, paragraphIndex: -1 }, progress(), CHAPTERS),
    ).toEqual({ chapterIndex: 0, paragraphIndex: 0, restoreScrollOffset: 0 });
  });

  it('evidence 请求与前序续读进度完全解耦：进度快照不变', () => {
    const before = progress({
      resume: { resetEpoch: 0, chapterIndex: 1, paragraphIndex: 1 },
      furthest: { resetEpoch: 0, chapterIndex: 1, paragraphIndex: 1 },
      localScrollOffset: 260,
    });
    const snapshot = JSON.stringify(before);
    resolveReaderEntry({ kind: 'evidence', chapterIndex: 3, paragraphIndex: 2 }, before, CHAPTERS);
    expect(JSON.stringify(before)).toBe(snapshot);
    // 退出查阅后再续读，仍 100% 回到原章节与原像素偏移。
    expect(resolveReaderEntry({ kind: 'continue' }, before, CHAPTERS)).toEqual({
      chapterIndex: 1,
      paragraphIndex: 1,
      restoreScrollOffset: 260,
    });
  });

  it('只有 evidence 请求进只读查阅模式', () => {
    expect(resolveReaderMode({ kind: 'evidence', chapterIndex: 0 })).toBe('evidence_preview');
    expect(resolveReaderMode({ kind: 'continue' })).toBe('reading');
    expect(resolveReaderMode({ kind: 'chapter', chapterIndex: 1 })).toBe('reading');
  });
});

describe('resolvePersistParagraphIndex：末段落库口径', () => {
  it('普通段落原样返回', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 0,
        chapterCount: 3,
        paragraphIndex: 2,
        paragraphCount: 5,
      }),
    ).toBe(2);
  });

  it('末章最后一段（未声明到底）仍保存段落索引', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 2,
        chapterCount: 3,
        paragraphIndex: 6,
        paragraphCount: 7,
      }),
    ).toBe(6);
  });

  it('末章最后一段越界钳到末段索引', () => {
    expect(
      resolvePersistParagraphIndex({
        chapterIndex: 2,
        chapterCount: 3,
        paragraphIndex: 99,
        paragraphCount: 7,
      }),
    ).toBe(6);
  });

  it('滚动到全书底部（末章）→ 末段索引，聚合口径得 100%', () => {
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

  it('1 章 1 段：未到底 0，到底 1（表达完读）', () => {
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
