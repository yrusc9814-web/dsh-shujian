/**
 * VAN-240 真 SQLite 集成测试：书房聚合口径。
 *
 * 覆盖：
 * - 活跃章节 / 段落 / 题目计数；
 * - 已掌握题 = 最新作答答对 ∪ 复习重放到 mastered 的活跃题（且不重复）；
 * - 划线只计 `deleted_at_ms IS NULL`；
 * - 阅读进度按「前序章总段数 + 当前章已读段数 / 全书总段数」计算并钳制 0..1；
 * - 纯题包无正文时进度按已掌握题占比兜底；
 * - 封面：合法 `cover_hue/motif` 直接用，非法 / 空值按 `book.id` 确定性映射；
 * - 排序：`updated_at_ms DESC, imported_at_ms DESC`。
 */
import { describe, expect, it } from 'vitest';

import { computeChapterHash, resolvePosterHue, resolvePosterMotif } from '@glint/core';

import type { SqliteDriver } from '../driver';
import { getBookDetail, listLibraryBooks } from '../library-store';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

/** 打开迁移完毕的内存库。 */
async function openMigratedDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

/** 直接插入一本书（绕过导入服务，精确控制统计输入）。 */
async function insertBook(
  driver: SqliteDriver,
  input: {
    readonly id: string;
    readonly sourceType: string;
    readonly kind?: string;
    readonly title?: string;
    readonly coverHue?: string | null;
    readonly coverMotif?: string | null;
    readonly importedAtMs?: number;
    readonly updatedAtMs?: number;
    readonly questionCount?: number;
    readonly cardCount?: number;
    readonly chapterCount?: number;
  },
): Promise<void> {
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, ?, ?, ?, '作者', NULL, '简介', ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      input.id,
      input.sourceType,
      input.kind ?? 'literary',
      input.title ?? '测试书',
      input.coverHue ?? null,
      input.coverMotif ?? null,
      input.chapterCount ?? 0,
      input.questionCount ?? 0,
      input.cardCount ?? 0,
      input.importedAtMs ?? 100,
      input.updatedAtMs ?? 100,
    ],
  );
}

/** 插入一章（自动算权威哈希）。 */
async function insertChapter(
  driver: SqliteDriver,
  bookId: string,
  index: number,
  title: string,
  paragraphs: readonly string[],
): Promise<void> {
  await driver.run(
    `INSERT INTO chapters (
       book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count,
       content_hash, archived
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      bookId,
      `ch-${index}`,
      index,
      title,
      JSON.stringify(paragraphs),
      paragraphs.length,
      paragraphs.reduce((sum, paragraph) => sum + Array.from(paragraph).length, 0),
      computeChapterHash(title, paragraphs),
    ],
  );
}

/** 插入一道简答题。 */
async function insertQuestion(driver: SqliteDriver, bookId: string, id: string): Promise<void> {
  await driver.run(
    `INSERT INTO questions (
       book_id, id, sort_order, type, prompt, reference_answer, explanation, evidence_quote,
       content_hash, stale, archived, alignment_status
     ) VALUES (?, ?, 0, 'subjective', '题干', '参考', '解析', '引文', 'hash', 0, 0, 'unaligned')`,
    [bookId, id],
  );
}

/** 插入一次主观题作答。 */
async function insertAttempt(
  driver: SqliteDriver,
  input: {
    readonly eventId: string;
    readonly localSeq: number;
    readonly serverSeq?: number | null;
    readonly bookId: string;
    readonly questionId: string;
    readonly mastered: boolean;
    readonly date?: string;
  },
): Promise<void> {
  await driver.run(
    `INSERT INTO quiz_attempts (
       client_event_id, local_seq, server_seq, book_id, question_id, question_type, status,
       is_correct, self_rated_mastered, answered_local_date, created_at_ms
     ) VALUES (?, ?, ?, ?, ?, 'subjective', 'graded', NULL, ?, ?, 1)`,
    [
      input.eventId,
      input.localSeq,
      input.serverSeq ?? null,
      input.bookId,
      input.questionId,
      input.mastered ? 1 : 0,
      input.date ?? '2026-12-01',
    ],
  );
}

describe('VAN-240：书房聚合口径', () => {
  it('章节 / 段落 / 题目 / 划线与排序全部来自真实数据', async () => {
    const driver = await openMigratedDriver();
    try {
      await insertBook(driver, {
        id: 'book-a',
        sourceType: 'txt',
        title: '甲书',
        importedAtMs: 100,
        updatedAtMs: 300,
        chapterCount: 2,
        questionCount: 2,
      });
      await insertBook(driver, {
        id: 'book-b',
        sourceType: 'epub',
        title: '乙书',
        importedAtMs: 200,
        updatedAtMs: 300,
        chapterCount: 1,
      });
      await insertChapter(driver, 'book-a', 0, '第一章', ['一', '二', '三']);
      await insertChapter(driver, 'book-a', 1, '第二章', ['四', '五']);
      await insertChapter(driver, 'book-b', 0, '首章', ['甲']);
      await insertQuestion(driver, 'book-a', 'q-1');
      await insertQuestion(driver, 'book-a', 'q-2');
      // 归档题不计入活跃题目数。
      await driver.run(
        `INSERT INTO questions (
           book_id, id, sort_order, type, prompt, reference_answer, explanation, evidence_quote,
           content_hash, stale, archived, alignment_status
         ) VALUES ('book-a', 'q-old', 9, 'subjective', '旧', '旧', '旧', '旧', 'h', 0, 1, 'unaligned')`,
      );
      // 划线与已删除划线。
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES
           ('hl-1', 'book-a', 0, 0, '一', 'h', 0, 1, 0, 'e1', 1, 1),
           ('hl-2', 'book-a', 0, 1, '二', 'h', 0, 1, 0, 'e2', 1, 1),
           ('hl-3', 'book-a', 0, 2, '三', 'h', 0, 1, 0, 'e3', 1, 1)`,
      );
      await driver.run('UPDATE highlights SET deleted_at_ms = 5 WHERE id = ?', ['hl-3']);
      await driver.run(
        `INSERT INTO reading_progress (
           book_id, furthest_chapter_index, furthest_paragraph_index, updated_at_ms
         ) VALUES ('book-a', 1, 0, 1)`,
      );

      const books = await listLibraryBooks(driver);
      // updated_at_ms 相同（300）→ 次键 imported_at_ms DESC：乙书后导入排前。
      expect(books.map((book) => book.id)).toEqual(['book-b', 'book-a']);
      expect(books.filter((book) => book.id === 'book-a')[0]?.id).toBe('book-a');
      const first = books[1];
      if (first === undefined) {
        throw new Error('缺书');
      }
      expect(first.chapterCount).toBe(2);
      expect(first.paragraphCount).toBe(5);
      expect(first.questionCount).toBe(2);
      expect(first.highlightCount).toBe(2);
      expect(first.readChapterCount).toBe(1);
      // 进度 =（第一章 3 段全部 + 第二章当前落在第 1 段，计入 1 段）/ 全书 5 段 = 0.8。
      expect(first.progress).toBeCloseTo(0.8, 6);

      const detail = await getBookDetail(driver, 'book-a');
      expect(detail?.chapters.map((chapter) => chapter.title)).toEqual(['第一章', '第二章']);
      expect(detail?.chapters.map((chapter) => chapter.paragraphCount)).toEqual([3, 2]);
      expect(detail?.chapters.map((chapter) => chapter.charCount)).toEqual([3, 2]);
      expect(detail?.excerpt).toBe('一 二');
      expect(detail?.pack).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('已掌握题 = 最新答对 ∪ 复习 mastered，去重且排除归档题', async () => {
    const driver = await openMigratedDriver();
    try {
      await insertBook(driver, { id: 'book-m', sourceType: 'book_pack', questionCount: 3 });
      await insertQuestion(driver, 'book-m', 'q-1');
      await insertQuestion(driver, 'book-m', 'q-2');
      await insertQuestion(driver, 'book-m', 'q-3');
      // q-1：首次答错，之后自评已掌握 → 计入。
      await insertAttempt(driver, {
        eventId: 'e-1',
        localSeq: 1,
        bookId: 'book-m',
        questionId: 'q-1',
        mastered: false,
      });
      await insertAttempt(driver, {
        eventId: 'e-2',
        localSeq: 2,
        bookId: 'book-m',
        questionId: 'q-1',
        mastered: true,
      });
      // q-2：只答错，不计入。
      await insertAttempt(driver, {
        eventId: 'e-3',
        localSeq: 3,
        bookId: 'book-m',
        questionId: 'q-2',
        mastered: false,
      });
      // q-3：连续答对 4 次推进到 mastered（复习状态机和最新作答都会命中，只算 1 题）。
      for (let i = 0; i < 5; i += 1) {
        await insertAttempt(driver, {
          eventId: `e-q3-${i}`,
          localSeq: 10 + i,
          bookId: 'book-m',
          questionId: 'q-3',
          mastered: true,
        });
      }
      // 归档题不参与掌握统计。
      await insertQuestion(driver, 'book-m', 'q-archived');
      await driver.run("UPDATE questions SET archived = 1 WHERE id = 'q-archived'", []);
      await insertAttempt(driver, {
        eventId: 'e-archived',
        localSeq: 99,
        bookId: 'book-m',
        questionId: 'q-archived',
        mastered: true,
      });

      const books = await listLibraryBooks(driver);
      const book = books[0];
      expect(book?.questionCount).toBe(3);
      expect(book?.masteredQuestionCount).toBe(2);
      // 纯题包无正文：进度按已掌握题占比兜底 = 2 / 3。
      expect(book?.progress).toBeCloseTo(2 / 3, 6);
      expect(book?.chapterCount).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('封面：合法 hue/motif 直接采用；非法值按 book.id 确定性兜底', async () => {
    const driver = await openMigratedDriver();
    try {
      await insertBook(driver, {
        id: 'book-custom',
        sourceType: 'book_pack',
        coverHue: 'night',
        coverMotif: 'compass_star',
      });
      await insertBook(driver, {
        id: 'book-invalid',
        sourceType: 'txt',
        coverHue: 'not-a-hue',
        coverMotif: 'not-a-motif',
      });
      await insertBook(driver, { id: 'book-empty', sourceType: 'pasted_article' });

      const books = await listLibraryBooks(driver);
      const byId = new Map(books.map((book) => [book.id, book]));
      expect(byId.get('book-custom')?.hue).toBe('night');
      expect(byId.get('book-custom')?.motif).toBe('compass_star');
      expect(byId.get('book-invalid')?.hue).toBe(resolvePosterHue('book-invalid'));
      expect(byId.get('book-invalid')?.motif).toBe(resolvePosterMotif('book-invalid'));
      expect(byId.get('book-empty')?.hue).toBe(resolvePosterHue('book-empty'));
      expect(byId.get('book-empty')?.motif).toBe(resolvePosterMotif('book-empty'));
      // 兜底映射必须稳定（两次查询同值）。
      const again = await listLibraryBooks(driver);
      const againById = new Map(again.map((book) => [book.id, book]));
      expect(againById.get('book-empty')?.hue).toBe(byId.get('book-empty')?.hue);
    } finally {
      await driver.close();
    }
  });
});
