/**
 * VAN-242：训练页「查看原书依据」落点守卫。
 *
 * 目的：入口常量必须逐字指向内置示范书的真实段落。
 * 一旦示范书改版而落点没跟上，这里会立刻失败，而不是让用户点进错误的段落。
 */
import { describe, expect, it } from 'vitest';

import { parseAndNormalizeBookPack, type BookPack } from '@glint/core';

import { DEMO_BOOK_PACK_IDS, DEMO_BOOK_PACKS } from '../../db/demo-packs';
import {
  PRACTICE_BOOK_ID,
  PRACTICE_BOOK_TITLE,
  PRACTICE_EVIDENCE_TARGETS,
} from '../practice-evidence';

/** 从内置书包里按 packId 取一本。 */
function demoPackById(packId: string): BookPack {
  const raw = DEMO_BOOK_PACKS.find(
    (pack) =>
      typeof pack === 'object' &&
      pack !== null &&
      (pack as { packId?: unknown }).packId === packId,
  );
  expect(raw).toBeDefined();
  return parseAndNormalizeBookPack(raw).pack;
}

describe('训练页原书依据落点', () => {
  it('指向内置示范书包，且书名一致', () => {
    expect(DEMO_BOOK_PACK_IDS).toContain(PRACTICE_BOOK_ID);
    expect(PRACTICE_BOOK_TITLE).toBe('主动阅读与卡片笔记精要');
    expect(demoPackById(PRACTICE_BOOK_ID).book.title).toBe(PRACTICE_BOOK_TITLE);
  });

  it('每条落点的章号 / 段号真实存在，且引文就是该段正文', () => {
    const pack = demoPackById(PRACTICE_BOOK_ID);
    expect(PRACTICE_EVIDENCE_TARGETS.length).toBeGreaterThanOrEqual(2);
    for (const target of PRACTICE_EVIDENCE_TARGETS) {
      expect(target.bookId).toBe(PRACTICE_BOOK_ID);
      expect(target.bookTitle).toBe(PRACTICE_BOOK_TITLE);
      const chapter = (pack.chapters ?? []).find((entry) => entry.index === target.chapterIndex);
      expect(chapter).toBeDefined();
      const paragraph = chapter?.paragraphs[target.paragraphIndex];
      expect(paragraph).toBeDefined();
      expect(paragraph).toBe(target.quote);
      expect(target.returnLabel.trim().length).toBeGreaterThan(0);
    }
  });

  it('章号落在范围之内（章节索引与数组下标一致）', () => {
    const pack = demoPackById(PRACTICE_BOOK_ID);
    const chapterIndexes = new Set((pack.chapters ?? []).map((entry) => entry.index));
    for (const target of PRACTICE_EVIDENCE_TARGETS) {
      expect(chapterIndexes.has(target.chapterIndex)).toBe(true);
    }
  });
});
