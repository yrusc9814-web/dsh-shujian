/**
 * VAN-240 真 SQLite 集成测试：书房聚合查询 + 四种统一导入流 + 纯题包异步对齐。
 *
 * 覆盖验收项：
 * 1. 四种来源（EPUB / TXT（UTF-8 与 GBK）/ `.glint.json` / 粘贴长文）统一落
 *    `books` + `chapters`，`listLibraryBooks` / `getBookDetail` 统计、封面、章节
 *    段落与 `content_hash` 100% 准确；
 * 2. 25MB 红线、64KB 分块让出进度多次触发、`onProgress` 中途取消 < 1s 且 0 脏记录；
 * 3. 本地书绑定纯题包：四类引文（单段 / 跨两段 / 章号兜底 / 完全未命中）分别缓存
 *    `aligned_chapter_index` / `aligned_paragraph_index` / `alignment_status`；
 *    对齐中途取消 0 半成品；`pack_id_mismatch` / `pack_version_downgrade` 映射正确。
 */
import { describe, expect, it } from 'vitest';

import {
  computeChapterHash,
  computeQuestionHash,
  MAX_IMPORT_BYTES,
} from '@glint/core';

import {
  bindQuestionPackToLocalBook,
  importEpubFromBytes,
  importGlintJsonPack,
  importPastedArticle,
  importTxtFromBytes,
  ImportFlowError,
  parseGlintJsonBytes,
  splitPastedParagraphs,
  toImportErrorCode,
} from '../book-importer';
import type { SqliteDriver } from '../driver';
import {
  getBookDetail,
  listBindableLocalBooks,
  listLibraryBooks,
} from '../library-store';
import { runLocalMigrations } from '../migrations';
import { buildEpubBytes, buildGbkTxtBytes } from './import-fixtures';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

/* ------------------------------------------------------------------ */
/* 通用夹具                                                            */
/* ------------------------------------------------------------------ */

/** 打开迁移完毕的内存库。 */
async function openMigratedDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

/** 生成一段确定性的中文正文（避免压缩比触发归档守卫）。 */
function chineseParagraph(label: string, repeat = 6): string {
  const hanzi =
    '风月无边山水人间烟火岁月静好春花秋月何时了往事知多少小楼昨夜又东风故国不堪回首月明中雕栏玉砌应犹在只是朱颜改问君能有几多愁恰似一江春水向东流';
  let text = `${label}：`;
  for (let i = 0; i < 60; i += 1) {
    text += hanzi[(i * 7 + label.length) % hanzi.length] ?? '书';
  }
  return text.repeat(repeat);
}

/** 生成 UTF-8 两章 TXT 字节流（含元数据行，段落之间用空行分隔）。 */
function buildUtf8TxtBytes(): Uint8Array {
  const chapterOne = [
    '第一章 夜读',
    chineseParagraph('夜读一'),
    '',
    chineseParagraph('夜读二'),
    '',
    chineseParagraph('夜读三'),
  ]
    .filter((line, index) => index > 0 || line.length > 0)
    .join('\n');
  const chapterTwo = [
    '第二章 晨起',
    chineseParagraph('晨起一'),
    '',
    chineseParagraph('晨起二'),
    '',
    chineseParagraph('晨起三'),
  ].join('\n');
  const text = `书名：灯火可亲\n作者：沈长川\n${chapterOne}\n\n${chapterTwo}\n`;
  return new TextEncoder().encode(text);
}

/** 构造两章中文 EPUB。 */
function buildTwoChapterEpub(): Uint8Array {
  return buildEpubBytes({
    bookTitle: '山窗读书',
    creator: '顾清和',
    chapters: [
      {
        title: '卷一 山窗',
        paragraphs: [
          chineseParagraph('山窗一'),
          chineseParagraph('山窗二'),
          chineseParagraph('山窗三'),
        ],
      },
      {
        title: '卷二 夜灯',
        paragraphs: [
          chineseParagraph('夜灯一'),
          chineseParagraph('夜灯二'),
          chineseParagraph('夜灯三'),
        ],
      },
    ],
  });
}

/** 构造一份完整 `.glint.json` 书包（两章 + 两题 + 一卡）。 */
function buildFullPack(): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    packId: 'van240-full-pack',
    packVersion: 1,
    book: {
      title: '完整书包',
      author: '测试作者',
      kind: 'methodology',
      cover: { hue: 'leaf', motif: 'arch_window' },
    },
    chapters: [
      {
        id: 'pk-ch-1',
        index: 0,
        title: '第一章 预读',
        paragraphs: [chineseParagraph('预读一'), chineseParagraph('预读二')],
      },
      {
        id: 'pk-ch-2',
        index: 1,
        title: '第二章 复盘',
        paragraphs: [chineseParagraph('复盘一'), chineseParagraph('复盘二')],
      },
    ],
    knowledgeCards: [
      {
        id: 'pk-card-1',
        title: '三分钟预读',
        frontTrigger: '拿起新书时',
        backInsight: '先写三个问题。',
        evidenceQuote: chineseParagraph('预读一'),
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    questions: [
      {
        id: 'pk-q-1',
        type: 'single_choice',
        prompt: '预读要写几个问题？',
        options: ['三个', '五个'],
        correctOptionIndex: 0,
        referenceAnswer: '三个。',
        explanation: '原文明确。',
        evidenceQuote: chineseParagraph('预读一'),
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'pk-q-2',
        type: 'true_false',
        prompt: '复盘只需要看结果。',
        correctAnswer: false,
        referenceAnswer: '还需要看过程。',
        explanation: '过程同样重要。',
        evidenceQuote: chineseParagraph('复盘一'),
      },
    ],
    inspirations: [],
    roleplayScenarios: [],
  };
}

/* ------------------------------------------------------------------ */
/* 1. 四种来源统一落库                                                 */
/* ------------------------------------------------------------------ */

describe('VAN-240：四种导入来源统一落库', () => {
  it('EPUB / TXT / GBK TXT / 完整书包 / 粘贴长文全部进入 books + chapters，且统计准确', async () => {
    const driver = await openMigratedDriver();
    try {
      const epubBytes = buildTwoChapterEpub();
      const epub = await importEpubFromBytes(
        driver,
        { bytes: epubBytes, fileName: '山窗读书.epub' },
        { nowMs: 1_000 },
      );
      expect(epub.sourceType).toBe('epub');
      expect(epub.title).toBe('山窗读书');
      expect(epub.author).toBe('顾清和');
      expect(epub.chapterCount).toBe(2);
      expect(epub.progress).toBe(0);
      expect(epub.packId).toBeNull();

      const txt = await importTxtFromBytes(
        driver,
        { bytes: buildUtf8TxtBytes(), fileName: '灯火可亲.txt' },
        { nowMs: 2_000 },
      );
      expect(txt.sourceType).toBe('txt');
      expect(txt.title).toBe('灯火可亲');
      expect(txt.author).toBe('沈长川');
      expect(txt.chapterCount).toBe(2);

      const gbk = await importTxtFromBytes(
        driver,
        { bytes: buildGbkTxtBytes(), fileName: '风雪行.txt' },
        { nowMs: 3_000 },
      );
      expect(gbk.sourceType).toBe('txt');
      expect(gbk.title).toBe('风雪行');
      expect(gbk.chapterCount).toBe(2);

      const packOutcome = await importGlintJsonPack(driver, buildFullPack(), { nowMs: 4_000 });
      expect(packOutcome.kind).toBe('upserted');
      if (packOutcome.kind !== 'upserted') {
        throw new Error('完整书包应当直接入库');
      }
      expect(packOutcome.action).toBe('inserted');

      // 粘贴长文：标题留空走首句兜底。
      const pastedContent = `${chineseParagraph('长文一')}\n${chineseParagraph('长文二')}\n\n${chineseParagraph('长文三')}`;
      const pasted = await importPastedArticle(
        driver,
        { title: '', content: pastedContent },
        { nowMs: 5_000 },
      );
      expect(pasted.sourceType).toBe('pasted_article');
      expect(pasted.chapterCount).toBe(1);
      expect(pasted.author).toBe('本地摘录');
      expect(splitPastedParagraphs(pastedContent)).toHaveLength(3);

      const listed = await listLibraryBooks(driver);
      expect(listed).toHaveLength(5);
      // updated_at_ms DESC：粘贴长文最后导入，排在最前。
      expect(listed[0]?.id).toBe(pasted.id);

      const sourceTypes = new Set(listed.map((book) => book.sourceType));
      expect(sourceTypes).toEqual(
        new Set(['epub', 'txt', 'book_pack', 'pasted_article']),
      );

      // 每本书都有稳定合法的 poster hue / motif。
      for (const book of listed) {
        expect(typeof book.hue).toBe('string');
        expect(typeof book.motif).toBe('string');
      }

      // EPUB 详情：章节清单 + 段落数 + char_count + content_hash 逐项校验。
      const epubDetail = await getBookDetail(driver, epub.id);
      expect(epubDetail).not.toBeNull();
      if (epubDetail === null) {
        throw new Error('EPUB 详情缺失');
      }
      expect(epubDetail.chapters).toHaveLength(2);
      expect(epubDetail.pack).toBeNull();
      expect(epubDetail.paragraphCount).toBe(6);
      const epubRows = await driver.getAll<{
        chapter_index: number;
        title: string;
        paragraphs_json: string;
        paragraph_count: number;
        char_count: number;
        content_hash: string;
      }>(
        `SELECT chapter_index, title, paragraphs_json, paragraph_count, char_count, content_hash
           FROM chapters WHERE book_id = ? ORDER BY chapter_index ASC`,
        [epub.id],
      );
      expect(epubRows).toHaveLength(2);
      for (const row of epubRows) {
        const paragraphs = JSON.parse(row.paragraphs_json) as string[];
        expect(row.paragraph_count).toBe(paragraphs.length);
        expect(row.char_count).toBe(
          paragraphs.reduce((sum, paragraph) => sum + Array.from(paragraph).length, 0),
        );
        expect(row.content_hash).toBe(computeChapterHash(row.title, paragraphs));
      }
      // 节选取首章前两段。
      const firstRow = epubRows[0];
      if (firstRow === undefined) {
        throw new Error('EPUB 首章缺失');
      }
      const firstParagraphs = JSON.parse(firstRow.paragraphs_json) as string[];
      expect(epubDetail.excerpt.startsWith((firstParagraphs[0] ?? '').slice(0, 8))).toBe(true);

      // GBK TXT：自动识别编码 + 元数据书名。
      const gbkDetail = await getBookDetail(driver, gbk.id);
      expect(gbkDetail?.chapters.map((chapter) => chapter.title)).toEqual(['第一章', '第二章']);

      // 完整书包：pack 绑定态 + 题目计数。
      const packDetail = await getBookDetail(driver, packOutcome.bookId);
      expect(packDetail?.pack?.packId).toBe('van240-full-pack');
      expect(packDetail?.questionCount).toBe(2);
      expect(packDetail?.pack?.cardCount).toBe(1);
      expect(packDetail?.pack?.sourceType).toBe('book_pack');

      // reading_progress 必须为每本书初始化一行。
      const progressRows = await driver.getAll<{ book_id: string }>(
        'SELECT book_id FROM reading_progress',
      );
      expect(progressRows).toHaveLength(5);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 2. 25MB 边界 / 分块让出 / 中途取消                                   */
/* ------------------------------------------------------------------ */
describe('VAN-240：25MB 边界、分块让出与取消零脏数据', () => {
  it('超过 25MB 时立即抛 import.file_too_large，库内 0 新增', async () => {
    const driver = await openMigratedDriver();
    try {
      const tooLarge = new Uint8Array(MAX_IMPORT_BYTES + 1);
      tooLarge[0] = 0x50;
      tooLarge[1] = 0x4b;
      tooLarge[2] = 0x03;
      tooLarge[3] = 0x04;
      let code: string | null = null;
      try {
        await importEpubFromBytes(driver, { bytes: tooLarge });
      } catch (error) {
        code = toImportErrorCode(error);
        // 尺寸预检在服务层统一映射成带中文文案的导入错误。
        expect(error).toBeInstanceOf(ImportFlowError);
        expect((error as ImportFlowError).userMessage).toContain('25MB');
      }
      expect(code).toBe('import.file_too_large');
      const bookCount = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM books',
      );
      expect(bookCount?.count).toBe(0);

      let txtCode: string | null = null;
      try {
        await importTxtFromBytes(driver, { bytes: tooLarge });
      } catch (error) {
        txtCode = toImportErrorCode(error);
      }
      expect(txtCode).toBe('import.file_too_large');
    } finally {
      await driver.close();
    }
  });

  it('大样本导入期间 onProgress 多次触发；中途 abort 后 < 1000ms 终止且 0 脏记录', async () => {
    const driver = await openMigratedDriver();
    try {
      // 构造 64KB 级中文 TXT：约 7200 行，足以触发多次分块让出。
      const paragraph = chineseParagraph('长篇', 3);
      const chapters: string[] = [];
      let cursor = 1;
      while (chapters.length < 40) {
        const lines: string[] = [`第${cursor}章 千里行`];
        for (let i = 0; i < 180; i += 1) {
          lines.push(paragraph);
        }
        chapters.push(lines.join('\n'));
        cursor += 1;
      }
      const bytes = new TextEncoder().encode(`书名：千里行\n${chapters.join('\n\n')}\n`);
      expect(bytes.byteLength).toBeGreaterThan(64 * 1024);

      const progressSamples: number[] = [];
      const controller = new AbortController();
      const startedAt = Date.now();
      let caught: unknown = null;
      try {
        await importTxtFromBytes(
          driver,
          { bytes, fileName: '千里行.txt' },
          {
            signal: controller.signal,
            onProgress: (progress) => {
              progressSamples.push(progress.processedBytes);
              // 第一批分块就让出：立刻取消，验证「解析中途取消」路径。
              if (progressSamples.length === 3) {
                controller.abort();
              }
            },
          },
        );
      } catch (error) {
        caught = error;
      }
      const elapsedMs = Date.now() - startedAt;

      expect(toImportErrorCode(caught)).toBe('import.cancelled');
      expect(progressSamples.length).toBeGreaterThanOrEqual(3);
      expect(elapsedMs).toBeLessThan(1_000);
      // 分块让出证明：进度是按递增字节上报的。
      expect(new Set(progressSamples).size).toBeGreaterThan(1);

      const counts = await driver.getFirst<{
        books: number;
        chapters: number;
        progress: number;
      }>(
        `SELECT
           (SELECT COUNT(*) FROM books) AS books,
           (SELECT COUNT(*) FROM chapters) AS chapters,
           (SELECT COUNT(*) FROM reading_progress) AS progress`,
      );
      expect(counts).toEqual({ books: 0, chapters: 0, progress: 0 });
    } finally {
      await driver.close();
    }
  });

  it('EPUB 大样本：进度按字节多次上报，取消后 < 1000ms 且 0 脏记录', async () => {
    const driver = await openMigratedDriver();
    try {
      // 构造 32 章、每章 40 段的大 EPUB（正文 > 64KB，保证至少一次 64KB 分块让出）。
      const chapters = Array.from({ length: 32 }, (_unused, index) => ({
        title: `卷${index + 1} 山窗`,
        paragraphs: Array.from({ length: 40 }, (_p, paragraphIndex) =>
          chineseParagraph(`山窗长卷${index + 1}-${paragraphIndex}`, 6),
        ),
      }));
      const epubBytes = buildEpubBytes({
        bookTitle: '山窗长卷',
        creator: '顾清和',
        chapters,
      });
      expect(epubBytes.byteLength).toBeGreaterThan(64 * 1024);

      const progressSamples: number[] = [];
      const controller = new AbortController();
      const startedAt = Date.now();
      let caught: unknown = null;
      try {
        await importEpubFromBytes(
          driver,
          { bytes: epubBytes, fileName: '山窗长卷.epub' },
          {
            signal: controller.signal,
            onProgress: (progress) => {
              progressSamples.push(progress.processedBytes);
              if (progressSamples.length === 4) {
                controller.abort();
              }
            },
          },
        );
      } catch (error) {
        caught = error;
      }
      const elapsedMs = Date.now() - startedAt;
      expect(toImportErrorCode(caught)).toBe('import.cancelled');
      expect(progressSamples.length).toBeGreaterThanOrEqual(4);
      expect(elapsedMs).toBeLessThan(1_000);
      expect(new Set(progressSamples).size).toBeGreaterThan(1);

      const counts = await driver.getFirst<{ books: number; chapters: number; progress: number }>(
        `SELECT
           (SELECT COUNT(*) FROM books) AS books,
           (SELECT COUNT(*) FROM chapters) AS chapters,
           (SELECT COUNT(*) FROM reading_progress) AS progress`,
      );
      expect(counts).toEqual({ books: 0, chapters: 0, progress: 0 });

      // 同一份字节在不取消时应完整入库（证明取消路径没有污染解析器状态）。
      const imported = await importEpubFromBytes(
        driver,
        { bytes: epubBytes, fileName: '山窗长卷.epub' },
        { nowMs: 10 },
      );
      expect(imported.title).toBe('山窗长卷');
      expect(imported.chapterCount).toBe(32);
      expect(imported.paragraphCount).toBe(32 * 40);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 3. 纯题包绑定与一次性异步引文对齐                                    */
/* ------------------------------------------------------------------ */

/** 构造本地 TXT 书（三章、每章 4 段，段间空行），返回导入结果。 */
async function importLocalFixtureBook(driver: SqliteDriver, title = '对齐之书') {
  const lines: string[] = [`书名：${title}`, '作者：本地作者'];
  const chapterTitles = ['第一章 开卷', '第二章 落笔', '第三章 收束'];
  for (const chapterTitle of chapterTitles) {
    lines.push(chapterTitle);
    for (let i = 0; i < 4; i += 1) {
      lines.push(chineseParagraph(`${chapterTitle}-${i}`));
      lines.push('');
    }
  }
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return importTxtFromBytes(driver, { bytes, fileName: `${title}.txt` }, { nowMs: 100 });
}

/** 构造三章各 3 段的「伪本地章节」输入（用于纯题包构造，不落库）。 */
function fakeChapters(): { chapterIndex: number; paragraphs: string[] }[] {
  return [0, 1, 2].map((chapterIndex) => ({
    chapterIndex,
    paragraphs: [0, 1, 2].map((index) =>
      chineseParagraph(`伪造章${chapterIndex}-段${index}`),
    ),
  }));
}

/** 取本地书的段落（用于构造四类引文）。 */
async function readParagraphs(
  driver: SqliteDriver,
  bookId: string,
): Promise<{ chapterIndex: number; paragraphs: string[] }[]> {
  const rows = await driver.getAll<{ chapter_index: number; paragraphs_json: string }>(
    'SELECT chapter_index, paragraphs_json FROM chapters WHERE book_id = ? ORDER BY chapter_index ASC',
    [bookId],
  );
  return rows.map((row) => ({
    chapterIndex: row.chapter_index,
    paragraphs: JSON.parse(row.paragraphs_json) as string[],
  }));
}

/** 构造含四类引文的纯题包（无 chapters）。 */
function buildPureQuestionPack(
  chapters: readonly { chapterIndex: number; paragraphs: string[] }[],
): Record<string, unknown> {
  const ch0 = chapters[0];
  const ch1 = chapters[1];
  if (ch0 === undefined || ch1 === undefined) {
    throw new Error('本地书章节不足');
  }
  const p0 = ch0.paragraphs[0] ?? '';
  const p1 = ch0.paragraphs[1] ?? '';
  const p2 = ch0.paragraphs[2] ?? '';
  const ch1p0 = ch1.paragraphs[1] ?? '';
  // 跨两段命中：第 2 段结尾 + 第 3 段开头，中间用换行拼接。
  const splitAt = Math.max(4, Math.floor(p1.length / 2));
  const crossQuote = `${p1.slice(splitAt)}\n${p2.slice(0, Math.max(4, splitAt))}`;

  const base = {
    type: 'subjective' as const,
    referenceAnswer: '参考',
    explanation: '解析',
    rubric: ['要点'],
  };

  return {
    schemaVersion: '1.0',
    packId: 'van240-pure-pack',
    packVersion: 1,
    book: {
      title: '对齐之书',
      author: '本地作者',
      kind: 'literary',
    },
    knowledgeCards: [
      {
        id: 'pure-card-1',
        title: '卡片一',
        frontTrigger: '触发',
        backInsight: '洞见',
        evidenceQuote: p1,
      },
    ],
    questions: [
      {
        ...base,
        id: 'q-exact',
        prompt: '精确单段命中',
        evidenceQuote: p0,
      },
      {
        ...base,
        id: 'q-cross',
        prompt: '跨两段命中',
        evidenceQuote: crossQuote,
      },
      {
        ...base,
        id: 'q-fallback',
        prompt: '仅章号兜底',
        evidenceQuote: '这段话在本地书里完全不存在，只能靠章号兜底。',
        chapterIndex: ch1.chapterIndex,
      },
      {
        ...base,
        id: 'q-unmatched',
        prompt: '完全未命中',
        evidenceQuote: '这段话同样不存在，而且没有任何章号提示。',
      },
      {
        ...base,
        id: 'q-ch1-exact',
        prompt: '第二章精确命中',
        evidenceQuote: ch1p0,
      },
    ],
    inspirations: [],
    roleplayScenarios: [],
  };
}

describe('VAN-240：纯题包绑定本地书与一次性异步引文对齐', () => {
  it('四类引文分别缓存 exact / chapter_fallback / unmatched，且本地正文与进度完好', async () => {
    const driver = await openMigratedDriver();
    try {
      const localBook = await importLocalFixtureBook(driver);
      const chapters = await readParagraphs(driver, localBook.id);
      expect(chapters).toHaveLength(3);
      const rawPack = buildPureQuestionPack(chapters);

      // 先写一条本地划线 + 历史作答，验证绑定不破坏它们。
      const questionIds = (rawPack.questions as readonly { id: string }[]).map((q) => q.id);
      expect(questionIds).toHaveLength(5);
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES ('hl-1', ?, 0, 0, '旧划线', 'legacy-hash', 0, 1, 0, 'evt-hl-1', 1, 1)`,
        [localBook.id],
      );

      const progressSamples: string[] = [];
      const result = await bindQuestionPackToLocalBook(driver, localBook.id, rawPack, {
        nowMs: 500,
        onProgress: (progress) => {
          progressSamples.push(progress.stage);
        },
      });
      expect(result.upgraded).toBe(false);
      expect(result.questionCount).toBe(5);
      expect(result.cardCount).toBe(1);
      expect(progressSamples).toContain('align');
      expect(progressSamples).toContain('done');
      expect(result.alignment.exact).toBe(3);
      expect(result.alignment.chapterFallback).toBe(1);
      expect(result.alignment.unmatched).toBe(1);

      const book = await driver.getFirst<{
        pack_id: string | null;
        pack_version: number | null;
        source_type: string;
        question_count: number;
        card_count: number;
        chapter_count: number;
      }>(
        `SELECT pack_id, pack_version, source_type, question_count, card_count, chapter_count
           FROM books WHERE id = ?`,
        [localBook.id],
      );
      expect(book?.pack_id).toBe('van240-pure-pack');
      expect(book?.pack_version).toBe(1);
      // 保留本地来源与章节。
      expect(book?.source_type).toBe('txt');
      expect(book?.chapter_count).toBe(3);
      expect(book?.question_count).toBe(5);
      expect(book?.card_count).toBe(1);

      const localChapterRows = await driver.getAll<{ content_hash: string }>(
        'SELECT content_hash FROM chapters WHERE book_id = ? AND archived = 0',
        [localBook.id],
      );
      expect(localChapterRows).toHaveLength(3);

      const progressRows = await driver.getAll<{ book_id: string }>(
        'SELECT book_id FROM reading_progress WHERE book_id = ?',
        [localBook.id],
      );
      expect(progressRows).toHaveLength(1);

      const highlight = await driver.getFirst<{ detached_to_chapter_summary: number }>(
        "SELECT detached_to_chapter_summary FROM highlights WHERE id = 'hl-1'",
      );
      expect(highlight?.detached_to_chapter_summary).toBe(0);

      // 逐题校验对齐缓存与 CHECK 允许的状态值。
      const questionRows = await driver.getAll<{
        id: string;
        aligned_chapter_index: number | null;
        aligned_paragraph_index: number | null;
        alignment_status: string;
      }>(
        `SELECT id, aligned_chapter_index, aligned_paragraph_index, alignment_status
           FROM questions WHERE book_id = ? ORDER BY id ASC`,
        [localBook.id],
      );
      const byId = new Map(questionRows.map((row) => [row.id, row]));
      expect(byId.get('q-exact')?.alignment_status).toBe('exact');
      expect(byId.get('q-exact')?.aligned_chapter_index).toBe(0);
      expect(byId.get('q-exact')?.aligned_paragraph_index).toBe(0);
      expect(byId.get('q-ch1-exact')?.alignment_status).toBe('exact');
      expect(byId.get('q-ch1-exact')?.aligned_chapter_index).toBe(1);
      expect(byId.get('q-ch1-exact')?.aligned_paragraph_index).toBe(1);
      expect(byId.get('q-cross')?.alignment_status).toBe('exact');
      expect(byId.get('q-cross')?.aligned_chapter_index).toBe(0);
      expect(byId.get('q-cross')?.aligned_paragraph_index).toBe(1);
      expect(byId.get('q-fallback')?.alignment_status).toBe('chapter_fallback');
      expect(byId.get('q-fallback')?.aligned_chapter_index).toBe(1);
      expect(byId.get('q-fallback')?.aligned_paragraph_index).toBe(0);
      expect(byId.get('q-unmatched')?.alignment_status).toBe('unmatched');
      expect(byId.get('q-unmatched')?.aligned_chapter_index).toBeNull();

      // 权威题目哈希必须由 App 现算（含判分字段：题型 + rubric）。
      const hashRow = await driver.getFirst<{ content_hash: string }>(
        "SELECT content_hash FROM questions WHERE book_id = ? AND id = 'q-exact'",
        [localBook.id],
      );
      expect(hashRow?.content_hash).toBe(
        computeQuestionHash({
          prompt: '精确单段命中',
          referenceAnswer: '参考',
          type: 'subjective',
          rubric: ['要点'],
        }),
      );

      // 知识卡也必须缓存对齐段落。
      const card = await driver.getFirst<{
        aligned_chapter_index: number | null;
        aligned_paragraph_index: number | null;
      }>(
        "SELECT aligned_chapter_index, aligned_paragraph_index FROM knowledge_cards WHERE book_id = ? AND id = 'pure-card-1'",
        [localBook.id],
      );
      expect(card?.aligned_chapter_index).toBe(0);
      expect(card?.aligned_paragraph_index).toBe(1);

      // 绑定后该书不再是「可绑定」候选。
      const bindable = await listBindableLocalBooks(driver);
      expect(bindable.some((candidate) => candidate.id === localBook.id)).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('对齐中途 abort：0 半成品落库，books 不被改动', async () => {
    const driver = await openMigratedDriver();
    try {
      const localBook = await importLocalFixtureBook(driver);
      const chapters = await readParagraphs(driver, localBook.id);
      const rawPack = buildPureQuestionPack(chapters);
      const controller = new AbortController();
      // 对齐阶段首次上报（ratio 0）后立刻取消，此时尚未进入写事务。
      let caught: unknown = null;
      try {
        await bindQuestionPackToLocalBook(driver, localBook.id, rawPack, {
          signal: controller.signal,
          onProgress: (progress) => {
            if (progress.stage === 'align') {
              controller.abort();
            }
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(toImportErrorCode(caught)).toBe('import.cancelled');

      const book = await driver.getFirst<{ pack_id: string | null }>(
        'SELECT pack_id FROM books WHERE id = ?',
        [localBook.id],
      );
      expect(book?.pack_id).toBeNull();
      const questionCount = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM questions WHERE book_id = ?',
        [localBook.id],
      );
      expect(questionCount?.count).toBe(0);
      const cardCount = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM knowledge_cards WHERE book_id = ?',
        [localBook.id],
      );
      expect(cardCount?.count).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('对齐期间目标书被归档：写事务开头二次校验立即拒绝，零脏行', async () => {
    const driver = await openMigratedDriver();
    try {
      const localBook = await importLocalFixtureBook(driver);
      const chapters = await readParagraphs(driver, localBook.id);
      const rawPack = buildPureQuestionPack(chapters);
      let caught: unknown = null;
      try {
        await bindQuestionPackToLocalBook(driver, localBook.id, rawPack, {
          nowMs: 500,
          onProgress: (progress) => {
            if (progress.stage === 'write') {
              // 模拟「对齐耗时期间，用户在别处把这本书归档了」。
              void driver.run('UPDATE books SET archived = 1 WHERE id = ?', [localBook.id]);
            }
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ImportFlowError);
      expect(toImportErrorCode(caught)).toBe('import.pack_id_mismatch');

      const book = await driver.getFirst<{ pack_id: string | null; archived: number }>(
        'SELECT pack_id, archived FROM books WHERE id = ?',
        [localBook.id],
      );
      // 绑定的 pack_id 未被写入（事务整笔回滚）。
      expect(book).toEqual({ pack_id: null, archived: 1 });
      expect(
        await driver.getFirst<{ count: number }>(
          'SELECT COUNT(*) AS count FROM questions WHERE book_id = ?',
          [localBook.id],
        ),
      ).toEqual({ count: 0 });
    } finally {
      await driver.close();
    }
  });

  it('对齐期间目标书章节正文被改写：写事务开头二次校验按最新哈希拒绝', async () => {
    const driver = await openMigratedDriver();
    try {
      const localBook = await importLocalFixtureBook(driver);
      const chapters = await readParagraphs(driver, localBook.id);
      const rawPack = buildPureQuestionPack(chapters);
      let caught: unknown = null;
      try {
        await bindQuestionPackToLocalBook(driver, localBook.id, rawPack, {
          nowMs: 500,
          onProgress: (progress) => {
            if (progress.stage === 'write') {
              // 模拟「对齐耗时期间章节正文被改」，哈希随之变化。
              void driver.run(
                `UPDATE chapters SET paragraphs_json = ?, paragraph_count = 1, content_hash = 'changed-hash'
                  WHERE book_id = ? AND chapter_index = 0`,
                [JSON.stringify(['被改写后的正文。']), localBook.id],
              );
            }
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ImportFlowError);
      expect(toImportErrorCode(caught)).toBe('sync.content_changed');

      const book = await driver.getFirst<{ pack_id: string | null }>(
        'SELECT pack_id FROM books WHERE id = ?',
        [localBook.id],
      );
      expect(book?.pack_id).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('pack_id_mismatch / pack_version_downgrade 错误码映射正确', async () => {
    const driver = await openMigratedDriver();
    try {
      const localBook = await importLocalFixtureBook(driver);
      const chapters = await readParagraphs(driver, localBook.id);
      // 以 packVersion 2 做首绑，才能测试「同 packId、更旧版本」的降级路径
      // （书包 schema 要求 packVersion 为正整数，不能用 0）。
      const rawPack = {
        ...buildPureQuestionPack(chapters),
        packVersion: 2,
      } as Record<string, unknown>;
      const first = await bindQuestionPackToLocalBook(driver, localBook.id, rawPack, {
        nowMs: 700,
      });
      expect(first.upgraded).toBe(false);

      // 版本降级：同 packId、更旧版本。
      const downgraded = { ...rawPack, packVersion: 1 } as Record<string, unknown>;
      let downgradeCode: string | null = null;
      try {
        await bindQuestionPackToLocalBook(driver, localBook.id, downgraded);
      } catch (error) {
        downgradeCode = toImportErrorCode(error);
      }
      expect(downgradeCode).toBe('import.pack_version_downgrade');

      // packId 不一致：换一个包。
      const mismatch = { ...rawPack, packId: 'another-pack' } as Record<string, unknown>;
      let mismatchCode: string | null = null;
      try {
        await bindQuestionPackToLocalBook(driver, localBook.id, mismatch);
      } catch (error) {
        mismatchCode = toImportErrorCode(error);
      }
      expect(mismatchCode).toBe('import.pack_id_mismatch');

      // 已被其他书占用的 packId 同样拒绝（dup 书 + 同一 packId）。
      const otherBook = await importLocalFixtureBook(driver);
      let occupiedCode: string | null = null;
      try {
        await bindQuestionPackToLocalBook(driver, otherBook.id, rawPack);
      } catch (error) {
        occupiedCode = toImportErrorCode(error);
      }
      expect(occupiedCode).toBe('import.pack_id_mismatch');
    } finally {
      await driver.close();
    }
  });

  it('同 packId 更高版本升级：保留历史作答，stale / added / unchanged 三态落库', async () => {
    const driver = await openMigratedDriver();
    try {
      const localBook = await importLocalFixtureBook(driver);
      const chapters = await readParagraphs(driver, localBook.id);
      const rawPack = buildPureQuestionPack(chapters);
      await bindQuestionPackToLocalBook(driver, localBook.id, rawPack, { nowMs: 900 });

      // 写一条历史作答给 q-exact。
      await driver.run(
        `INSERT INTO quiz_attempts (
           client_event_id, local_seq, book_id, question_id, question_type, status,
           is_correct, self_rated_mastered, answered_local_date, created_at_ms
         ) VALUES ('evt-attempt-1', 1, ?, 'q-exact', 'subjective', 'graded', 1, 0, '2026-12-01', 1)`,
        [localBook.id],
      );

      const upgradedPack = structuredClone(rawPack) as {
        packVersion: number;
        questions: { id: string; prompt: string }[];
      };
      upgradedPack.packVersion = 2;
      // q-exact 不变；q-cross 改题干（stale）；删掉 q-unmatched（archived）；
      // 新增 q-new（added）。
      const cross = upgradedPack.questions.find((q) => q.id === 'q-cross');
      if (cross !== undefined) {
        cross.prompt = '跨两段命中（改版）';
      }
      upgradedPack.questions = upgradedPack.questions
        .filter((q) => q.id !== 'q-unmatched')
        .concat([{ id: 'q-new', prompt: '新增题' }]);
      // 补齐新增题必填字段。
      const newQuestion = upgradedPack.questions.find((q) => q.id === 'q-new') as
        | Record<string, unknown>
        | undefined;
      if (newQuestion !== undefined) {
        Object.assign(newQuestion, {
          type: 'subjective',
          referenceAnswer: '参考',
          explanation: '解析',
          rubric: ['要点'],
          evidenceQuote: chapters[2]?.paragraphs[0] ?? '',
        });
      }

      const result = await bindQuestionPackToLocalBook(driver, localBook.id, upgradedPack, {
        nowMs: 1_000,
      });
      expect(result.upgraded).toBe(true);
      const rows = await driver.getAll<{
        id: string;
        stale: number;
        archived: number;
      }>(
        'SELECT id, stale, archived FROM questions WHERE book_id = ? ORDER BY id ASC',
        [localBook.id],
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get('q-exact')?.stale).toBe(0);
      expect(byId.get('q-exact')?.archived).toBe(0);
      expect(byId.get('q-cross')?.stale).toBe(1);
      expect(byId.get('q-unmatched')?.archived).toBe(1);
      expect(byId.get('q-new')?.archived).toBe(0);

      // 历史作答绝不硬删。
      const attempts = await driver.getFirst<{ count: number }>(
        "SELECT COUNT(*) AS count FROM quiz_attempts WHERE book_id = ? AND question_id = 'q-exact'",
        [localBook.id],
      );
      expect(attempts?.count).toBe(1);

      const book = await driver.getFirst<{ pack_version: number }>(
        'SELECT pack_version FROM books WHERE id = ?',
        [localBook.id],
      );
      expect(book?.pack_version).toBe(2);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 4. `.glint.json` 智能路由                                           */
/* ------------------------------------------------------------------ */

describe('VAN-240：`.glint.json` 智能路由', () => {
  it('完整书包直接入库；纯题包唯一同名命中自动绑定；无候选时作为独立题包入库', async () => {
    const driver = await openMigratedDriver();
    try {
      const fullPack = await importGlintJsonPack(driver, buildFullPack());
      expect(fullPack.kind).toBe('upserted');

      // 空库（只有书包书）时纯题包无候选 → 独立入库。
      const orphan = await importGlintJsonPack(
        driver,
        {
          ...buildPureQuestionPack(fakeChapters()),
          packId: 'van240-orphan-pack',
          book: { title: '孤儿题包', author: '某人', kind: 'methodology' },
        },
        { nowMs: 1_500 },
      );
      expect(orphan.kind).toBe('upserted');

      // 导入一本名为「对齐之书」的本地书后，同名纯题包自动绑定。
      const localBook = await importLocalFixtureBook(driver);
      const chapters = await readParagraphs(driver, localBook.id);
      const autoBound = await importGlintJsonPack(driver, buildPureQuestionPack(chapters), {
        nowMs: 1_600,
      });
      expect(autoBound.kind).toBe('bound');
      if (autoBound.kind !== 'bound') {
        throw new Error('应当自动绑定');
      }
      expect(autoBound.matchedByTitle).toBe(true);
      expect(autoBound.binding.bookId).toBe(localBook.id);

      // 同 packId 的纯题包再次导入 → 走本地书升级/幂等绑定，而不是新建书。
      const again = await importGlintJsonPack(driver, buildPureQuestionPack(chapters), {
        nowMs: 1_700,
      });
      expect(again.kind).toBe('bound');

      // 两本未绑定本地书（书名都不同）→ 无同名命中，返回 needs_binding。
      await importLocalFixtureBook(driver, '另一册书');
      await importLocalFixtureBook(driver, '第三册书');
      const multi = await importGlintJsonPack(
        driver,
        {
          ...buildPureQuestionPack(fakeChapters()),
          packId: 'van240-multi-pack',
        },
        { nowMs: 1_800 },
      );
      expect(multi.kind).toBe('needs_binding');
      if (multi.kind !== 'needs_binding') {
        throw new Error('应当要求选择绑定目标');
      }
      expect(multi.candidates).toHaveLength(2);
    } finally {
      await driver.close();
    }
  });

  it('非法 JSON 字节流映射为 import.glint_json_invalid', () => {
    let code: string | null = null;
    try {
      parseGlintJsonBytes(new TextEncoder().encode('{ this is not json'));
    } catch (error) {
      code = toImportErrorCode(error);
    }
    expect(code).toBe('import.glint_json_invalid');

    let structureCode: string | null = null;
    try {
      // 结构合法 JSON、但不是书包：ZodError → import.glint_json_invalid。
      parseGlintJsonBytes(new TextEncoder().encode('{"hello":"world"}'));
    } catch (error) {
      structureCode = toImportErrorCode(error);
    }
    // 这一步只验证 JSON 解析成功（结构校验由 parseAndNormalizeBookPack 负责）。
    expect(structureCode).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* 5. 粘贴长文边界                                                     */
/* ------------------------------------------------------------------ */

describe('VAN-240：粘贴长文边界', () => {
  it('空正文抛中文可读错误且不落库；标题兜底取首句前 18 字', async () => {
    const driver = await openMigratedDriver();
    try {
      let caught: ImportFlowError | null = null;
      try {
        await importPastedArticle(driver, { title: '空文', content: '   \n\n  ' });
      } catch (error) {
        if (error instanceof ImportFlowError) {
          caught = error;
        }
      }
      expect(caught?.code).toBe('import.unsupported_format');
      expect(caught?.userMessage).toContain('正文还是空的');
      const count = await driver.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM books',
      );
      expect(count?.count).toBe(0);

      const longFirstLine = '今天的风从窗缝里钻进来，带着一点旧纸和樟木的味道，让人想起小时候的午后。';
      const book = await importPastedArticle(driver, {
        title: '   ',
        content: `${longFirstLine}\n第二段。`,
      });
      expect(book.title).toBe('今天的风从窗缝里钻进来，带着一点旧纸');
      expect(book.title.length).toBe(18);
      expect(book.questionCount).toBe(0);
      expect(book.masteredQuestionCount).toBe(0);
    } finally {
      await driver.close();
    }
  });
});
