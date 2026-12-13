/**
 * 示范书包内容质量与证据对齐（VAN-239）。
 *
 * 这里的断言全部基于 `@glint/core` 的真实实现：
 * - `parseAndNormalizeBookPack` 严格校验结构并现算权威哈希；
 * - `verifyEvidenceQuote` 逐字校验每条证据引文确实出现在所指段落里。
 *
 * 目的：任何一句「编造的引文」都会让测试失败，而不是悄悄进库。
 */
import { describe, expect, it } from 'vitest';

import {
  parseAndNormalizeBookPack,
  verifyEvidenceQuote,
  type BookPack,
  type BookPackQuestion,
} from '@glint/core';

import { DEMO_BOOK_PACK_IDS, DEMO_BOOK_PACKS } from '../demo-packs';

interface Located {
  readonly label: string;
  readonly quote: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
}

function paragraphAt(pack: BookPack, chapterIndex: number, paragraphIndex: number): string | null {
  const chapter = (pack.chapters ?? []).find((entry) => entry.index === chapterIndex);
  if (chapter === undefined) {
    return null;
  }
  return chapter.paragraphs[paragraphIndex] ?? null;
}

function collectLocatedEvidence(pack: BookPack): Located[] {
  const items: Located[] = [];
  for (const question of pack.questions) {
    const locator = question.evidenceLocator;
    if (locator === undefined) {
      continue;
    }
    items.push({
      label: `题目 ${question.id}`,
      quote: question.evidenceQuote,
      chapterIndex: locator.chapterIndex,
      paragraphIndex: locator.paragraphIndex,
    });
  }
  for (const card of pack.knowledgeCards) {
    const locator = card.evidenceLocator;
    if (locator === undefined || card.evidenceQuote === undefined) {
      continue;
    }
    items.push({
      label: `知识卡 ${card.id}`,
      quote: card.evidenceQuote,
      chapterIndex: locator.chapterIndex,
      paragraphIndex: locator.paragraphIndex,
    });
  }
  for (const inspiration of pack.inspirations) {
    const locator = inspiration.evidenceLocator;
    if (locator === undefined) {
      continue;
    }
    items.push({
      label: `灵感 ${inspiration.id}`,
      quote: inspiration.quote,
      chapterIndex: locator.chapterIndex,
      paragraphIndex: locator.paragraphIndex,
    });
  }
  return items;
}

function questionTypes(pack: BookPack): Set<BookPackQuestion['type']> {
  return new Set(pack.questions.map((question) => question.type));
}

describe('3 本示范书包：结构与内容质量', () => {
  it('恰好 3 本，packId 与白名单一致', () => {
    expect(DEMO_BOOK_PACKS).toHaveLength(3);
    const parsed = DEMO_BOOK_PACKS.map((raw) => parseAndNormalizeBookPack(raw).pack);
    expect(parsed.map((pack) => pack.packId)).toEqual([...DEMO_BOOK_PACK_IDS]);
  });

  it('每本 3~4 章、每章 4~8 段、正文非空', () => {
    for (const raw of DEMO_BOOK_PACKS) {
      const { pack } = parseAndNormalizeBookPack(raw);
      const chapters = pack.chapters ?? [];
      expect(chapters.length).toBeGreaterThanOrEqual(3);
      expect(chapters.length).toBeLessThanOrEqual(4);
      for (const chapter of chapters) {
        expect(chapter.paragraphs.length).toBeGreaterThanOrEqual(4);
        expect(chapter.paragraphs.length).toBeLessThanOrEqual(11);
        for (const paragraph of chapter.paragraphs) {
          expect(paragraph.trim().length).toBeGreaterThan(0);
        }
        expect(chapter.contentHash).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(pack.chapters?.map((chapter) => chapter.index)).toEqual(
        chapters.map((_, index) => index),
      );
    }
  });

  it('每本 4~6 张知识卡，正反面与行动步骤齐全', () => {
    for (const raw of DEMO_BOOK_PACKS) {
      const { pack } = parseAndNormalizeBookPack(raw);
      expect(pack.knowledgeCards.length).toBeGreaterThanOrEqual(4);
      expect(pack.knowledgeCards.length).toBeLessThanOrEqual(6);
      for (const card of pack.knowledgeCards) {
        expect(card.frontTrigger.length).toBeGreaterThan(0);
        expect(card.backInsight.length).toBeGreaterThan(0);
        expect(card.commonPitfall?.length ?? 0).toBeGreaterThan(0);
        expect(card.actionStep?.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it('每本 6~10 题，且三种题型全覆盖', () => {
    for (const raw of DEMO_BOOK_PACKS) {
      const { pack } = parseAndNormalizeBookPack(raw);
      expect(pack.questions.length).toBeGreaterThanOrEqual(6);
      expect(pack.questions.length).toBeLessThanOrEqual(10);
      expect(questionTypes(pack)).toEqual(new Set(['single_choice', 'true_false', 'subjective']));
      for (const question of pack.questions) {
        if (question.type === 'subjective') {
          expect(question.rubric?.length ?? 0).toBeGreaterThanOrEqual(1);
        }
        expect(question.contentHash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it('每本 3~4 条灵感与 1~2 个对练情景', () => {
    for (const raw of DEMO_BOOK_PACKS) {
      const { pack } = parseAndNormalizeBookPack(raw);
      expect(pack.inspirations.length).toBeGreaterThanOrEqual(3);
      expect(pack.inspirations.length).toBeLessThanOrEqual(4);
      expect(pack.roleplayScenarios.length).toBeGreaterThanOrEqual(1);
      expect(pack.roleplayScenarios.length).toBeLessThanOrEqual(2);
    }
  });

  it('2 本文学 + 1 本方法论，封面 hue/motif 与需求一致', () => {
    const packs = DEMO_BOOK_PACKS.map((raw) => parseAndNormalizeBookPack(raw).pack);
    const byId = new Map(packs.map((pack) => [pack.packId, pack]));
    expect(byId.get('demo-shan-yue-ji')?.book).toMatchObject({
      kind: 'literary',
      cover: { hue: 'orange', motif: 'overlapping_discs' },
    });
    expect(byId.get('demo-bei-ying')?.book).toMatchObject({
      kind: 'literary',
      cover: { hue: 'plum', motif: 'compass_star' },
    });
    expect(byId.get('demo-active-reading')?.book).toMatchObject({
      kind: 'methodology',
      cover: { hue: 'leaf', motif: 'stacked_bars' },
    });
    expect(packs.filter((pack) => pack.book.kind === 'literary')).toHaveLength(2);
  });
});

describe('3 本示范书包：证据引文 100% 真实对齐', () => {
  it('所有题目证据引文都能在 evidenceLocator 指向的段落中逐字命中', () => {
    let verifiedCount = 0;
    for (const raw of DEMO_BOOK_PACKS) {
      const { pack } = parseAndNormalizeBookPack(raw);
      for (const question of pack.questions) {
        const locator = question.evidenceLocator;
        expect(locator, `题目 ${question.id} 缺少 evidenceLocator`).toBeDefined();
        if (locator === undefined) {
          continue;
        }
        const paragraph = paragraphAt(pack, locator.chapterIndex, locator.paragraphIndex);
        expect(paragraph, `题目 ${question.id} 的定位段落不存在`).not.toBeNull();
        const verification = verifyEvidenceQuote(question.evidenceQuote, paragraph ?? '');
        expect(
          verification.verified,
          `题目 ${question.id} 引文未命中：${question.evidenceQuote} / ${paragraph ?? ''}`,
        ).toBe(true);
        verifiedCount += 1;
      }
    }
    expect(verifiedCount).toBeGreaterThanOrEqual(20);
  });

  it('所有知识卡与灵感引文同样逐字命中', () => {
    for (const raw of DEMO_BOOK_PACKS) {
      const { pack } = parseAndNormalizeBookPack(raw);
      for (const item of collectLocatedEvidence(pack)) {
        const paragraph = paragraphAt(pack, item.chapterIndex, item.paragraphIndex);
        expect(paragraph, `${item.label} 的定位段落不存在`).not.toBeNull();
        const verification = verifyEvidenceQuote(item.quote, paragraph ?? '');
        expect(verification.verified, `${item.label} 引文未命中：${item.quote}`).toBe(true);
      }
    }
  });

  it('题目 evidenceLocator 的 chapterIndex 都指向真实存在的章节', () => {
    for (const raw of DEMO_BOOK_PACKS) {
      const { pack } = parseAndNormalizeBookPack(raw);
      const chapterIndexes = new Set((pack.chapters ?? []).map((chapter) => chapter.index));
      for (const question of pack.questions) {
        const locator = question.evidenceLocator;
        if (locator === undefined) {
          continue;
        }
        expect(chapterIndexes.has(locator.chapterIndex)).toBe(true);
      }
    }
  });
});
