/**
 * 收藏金句本纯函数视图模型单测（VAN-247）。
 *
 * 全部直接构造纯对象，不连库、不 mock：
 * 1. buildFavoriteBookFilters：首次出现序、同书合并计数、空数组；
 * 2. filterFavoriteQuotes：null 全量、命中、未命中；
 * 3. favoriteQuoteEyebrow：章号从 0 起展示 +1；
 * 4. truncateQuote：中文 + emoji 混排按码点、超长补省略号、非正数回落 96、空串；
 * 5. splitFavoriteNotes：user / ai 各取首条、顺序无关、全空；
 * 6. favoriteCountLabel：0 / 12 / 负数；
 * 7. canOpenFavoriteSource：正常、负数、非整数；
 * 8. favoriteEmptyCopy：固定首句。
 */
import { describe, expect, it } from 'vitest';

import type {
  FavoriteHighlightRecord,
  HighlightNoteRecord,
  HighlightNoteSource,
} from '../../db/highlight-store';
import {
  buildFavoriteBookFilters,
  canOpenFavoriteSource,
  favoriteCountLabel,
  favoriteDetachedLabel,
  favoriteEmptyCopy,
  favoriteQuoteEyebrow,
  filterFavoriteQuotes,
  splitFavoriteNotes,
  truncateQuote,
} from '../view-model';

/** 构造收藏金句记录：只覆写测试关心的字段，其余给稳定默认值。 */
function buildRecord(
  overrides: Partial<FavoriteHighlightRecord> = {},
): FavoriteHighlightRecord {
  return {
    id: 'hl-1',
    bookId: 'book-1',
    chapterIndex: 0,
    paragraphIndex: 0,
    quote: '默认引文',
    packId: null,
    packVersion: null,
    chapterContentHash: 'hash-1',
    detachedToChapterSummary: false,
    isFavorite: true,
    sharedToClub: false,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    notes: [],
    bookTitle: '默认书名',
    anchored: true,
    ...overrides,
  };
}

/** 构造一条批注。 */
function buildNote(
  body: string,
  source: HighlightNoteSource,
  id: string,
): HighlightNoteRecord {
  return {
    id,
    highlightId: 'hl-1',
    body,
    source,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  };
}

describe('buildFavoriteBookFilters', () => {
  it('按首次出现顺序分组，同书合并并计数', () => {
    const items = [
      buildRecord({ id: 'a', bookId: 'b1', bookTitle: '第一本' }),
      buildRecord({ id: 'b', bookId: 'b2', bookTitle: '第二本' }),
      buildRecord({ id: 'c', bookId: 'b1', bookTitle: '第一本' }),
      buildRecord({ id: 'd', bookId: 'b3', bookTitle: '第三本' }),
      buildRecord({ id: 'e', bookId: 'b1', bookTitle: '第一本' }),
    ];
    expect(buildFavoriteBookFilters(items)).toEqual([
      { bookId: 'b1', title: '第一本', count: 3 },
      { bookId: 'b2', title: '第二本', count: 1 },
      { bookId: 'b3', title: '第三本', count: 1 },
    ]);
  });

  it('空数组返回空数组', () => {
    expect(buildFavoriteBookFilters([])).toEqual([]);
  });
});

describe('filterFavoriteQuotes', () => {
  const items = [
    buildRecord({ id: 'a', bookId: 'b1' }),
    buildRecord({ id: 'b', bookId: 'b2' }),
    buildRecord({ id: 'c', bookId: 'b1' }),
  ];

  it('bookId 为 null 返回全部（同一引用）', () => {
    expect(filterFavoriteQuotes(items, null)).toBe(items);
  });

  it('命中书返回该书全部金句并保持顺序', () => {
    expect(filterFavoriteQuotes(items, 'b1').map((item) => item.id)).toEqual(['a', 'c']);
  });

  it('找不到该书返回空数组', () => {
    expect(filterFavoriteQuotes(items, 'nope')).toEqual([]);
  });
});

describe('favoriteQuoteEyebrow', () => {
  it('chapterIndex 从 0 起，展示 +1', () => {
    expect(favoriteQuoteEyebrow({ bookTitle: '卡片笔记', chapterIndex: 0 })).toBe(
      '《卡片笔记》· 第 1 章',
    );
    expect(favoriteQuoteEyebrow({ bookTitle: '卡片笔记', chapterIndex: 11 })).toBe(
      '《卡片笔记》· 第 12 章',
    );
  });
});

describe('truncateQuote', () => {
  it('未超长时原样返回（含中文与英文）', () => {
    expect(truncateQuote('读书破万卷，下笔如有神。', 96)).toBe('读书破万卷，下笔如有神。');
  });

  it('超长时按码点截断并补省略号', () => {
    const quote = '一二三四五六七八九十';
    expect(truncateQuote(quote, 4)).toBe('一二三四…');
  });

  it('增补平面字符不会被截成半个代理对', () => {
    // 用码点动态构造，避免源码出现字面量（字形守卫只扫真实字形文本）。
    const astral = String.fromCodePoint(0x20000);
    const quote = `a${astral}b${astral}c`;
    const truncated = truncateQuote(quote, 2);
    expect(truncated).toBe(`a${astral}…`);
    // 每个字符都是完整码点：没有孤立代理项。
    for (const char of truncated) {
      const code = char.codePointAt(0) ?? 0;
      expect(code >= 0xd800 && code <= 0xdfff).toBe(false);
    }
  });

  it('非正数 / 非有限数回落 96', () => {
    const quote = '甲'.repeat(100);
    expect(truncateQuote(quote, 0)).toBe(`${'甲'.repeat(96)}…`);
    expect(truncateQuote(quote, -5)).toBe(`${'甲'.repeat(96)}…`);
    expect(truncateQuote(quote, Number.NaN)).toBe(`${'甲'.repeat(96)}…`);
    expect(truncateQuote(quote)).toBe(`${'甲'.repeat(96)}…`);
  });

  it('恰好等于上限不加省略号', () => {
    expect(truncateQuote('甲乙丙', 3)).toBe('甲乙丙');
  });

  it('空串返回空串', () => {
    expect(truncateQuote('')).toBe('');
    expect(truncateQuote('', 10)).toBe('');
  });
});

describe('splitFavoriteNotes', () => {
  it('user / ai 各取第一条非空正文', () => {
    const notes = [
      buildNote('我的第一条感悟', 'user', 'n1'),
      buildNote('我的第二条感悟', 'user', 'n2'),
      buildNote('AI 的第一条伴读', 'ai_companion', 'n3'),
      buildNote('AI 的第二条伴读', 'ai_companion', 'n4'),
    ];
    expect(splitFavoriteNotes(notes)).toEqual({
      user: '我的第一条感悟',
      ai: 'AI 的第一条伴读',
    });
  });

  it('顺序无关：AI 在前也能按来源归位', () => {
    const notes = [
      buildNote('AI 先到', 'ai_companion', 'n1'),
      buildNote('用户后到', 'user', 'n2'),
    ];
    expect(splitFavoriteNotes(notes)).toEqual({ user: '用户后到', ai: 'AI 先到' });
  });

  it('空正文被跳过，取第一条非空', () => {
    const notes = [
      buildNote('   ', 'user', 'n1'),
      buildNote('真正感悟', 'user', 'n2'),
      buildNote('', 'ai_companion', 'n3'),
    ];
    expect(splitFavoriteNotes(notes)).toEqual({ user: '真正感悟', ai: null });
  });

  it('全空 / 无批注 → 两个 null', () => {
    expect(splitFavoriteNotes([])).toEqual({ user: null, ai: null });
    expect(splitFavoriteNotes([buildNote('  ', 'user', 'n1')])).toEqual({
      user: null,
      ai: null,
    });
  });
});

describe('favoriteCountLabel', () => {
  it('0 / 12 / 负数', () => {
    expect(favoriteCountLabel(0)).toBe('共 0 条金句');
    expect(favoriteCountLabel(12)).toBe('共 12 条金句');
    expect(favoriteCountLabel(-3)).toBe('共 0 条金句');
  });

  it('非整数按 0', () => {
    expect(favoriteCountLabel(2.5)).toBe('共 0 条金句');
    expect(favoriteCountLabel(Number.NaN)).toBe('共 0 条金句');
  });
});

describe('canOpenFavoriteSource', () => {
  it('正常非负整数 + 仍锚定正文时可跳原文', () => {
    expect(canOpenFavoriteSource({ chapterIndex: 0, paragraphIndex: 0, anchored: true })).toBe(true);
    expect(canOpenFavoriteSource({ chapterIndex: 3, paragraphIndex: 12, anchored: true })).toBe(true);
  });

  it('负数不可跳', () => {
    expect(canOpenFavoriteSource({ chapterIndex: -1, paragraphIndex: 0, anchored: true })).toBe(false);
    expect(canOpenFavoriteSource({ chapterIndex: 0, paragraphIndex: -1, anchored: true })).toBe(false);
  });

  it('非整数不可跳', () => {
    expect(canOpenFavoriteSource({ chapterIndex: 1.5, paragraphIndex: 0, anchored: true })).toBe(
      false,
    );
    expect(
      canOpenFavoriteSource({ chapterIndex: 0, paragraphIndex: Number.NaN, anchored: true }),
    ).toBe(false);
  });

  it('章节已改写 / 归档（anchored = false）时即便坐标合法也不可跳原文', () => {
    expect(canOpenFavoriteSource({ chapterIndex: 0, paragraphIndex: 0, anchored: false })).toBe(
      false,
    );
    expect(canOpenFavoriteSource({ chapterIndex: 2, paragraphIndex: 5, anchored: false })).toBe(
      false,
    );
  });
});

describe('favoriteDetachedLabel', () => {
  it('给出温和的历史收藏标记，绝不含报错口吻', () => {
    const label = favoriteDetachedLabel();
    expect(label).toBe('原文已更新 · 历史收藏');
    expect(label).not.toMatch(/失败|错误|异常/u);
  });
});

describe('favoriteEmptyCopy', () => {
  it('包含固定首句', () => {
    expect(favoriteEmptyCopy()).toContain('还没有收藏的句子');
  });
});
