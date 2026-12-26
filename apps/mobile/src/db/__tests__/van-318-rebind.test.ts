/**
 * T-VAN-318：归档旧壳迁移回绑 / stale 快照 / 统一路由 / 云摘要（D02 / D05 / D06 / D07 / D09）。
 */
import { describe, expect, it } from 'vitest';

import { dismissDemoPackId, readDismissedDemoPackIds } from '../app-meta';
import { deleteBookFromLibrary } from '../book-delete';
import {
  bindQuestionPackToLocalBook,
  importEpubFromBytes,
  importGlintJsonPack,
  importPastedArticle,
  toImportErrorCode,
} from '../book-importer';
import type { SqliteDriver } from '../driver';
import { listChapterHighlights } from '../highlight-store';
import { runLocalMigrations } from '../migrations';
import { buildEpubBytes } from './import-fixtures';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const PACK_ID = 'van318-migrate-pack';
const OLD_P0 =
  '旧书第一段：风月无边山水人间烟火岁月静好，用来验证题目精确命中与迁移后的对齐缓存。';
const OLD_P1 =
  '旧书第二段：春花秋月何时了往事知多少小楼昨夜又东风，用来验证改版题目的哈希变化。';
const TARGET_P0 =
  '目标正文第一段：风月无边山水人间烟火岁月静好，用来验证活跃本地正文的精确保留。';
const TARGET_P1 =
  '目标正文第二段：春花秋月何时了往事知多少小楼昨夜又东风，用来验证改版题目的精确对齐。';

async function openMigratedDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

function subjectiveQuestion(
  id: string,
  prompt: string,
  evidenceQuote: string,
): Record<string, unknown> {
  return {
    id,
    type: 'subjective',
    prompt,
    referenceAnswer: '参考答案',
    explanation: '解析说明',
    rubric: ['要点'],
    evidenceQuote,
  };
}

function buildPack(opts: {
  readonly title: string;
  readonly packVersion: number;
  readonly questions: readonly Record<string, unknown>[];
}): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    packId: PACK_ID,
    packVersion: opts.packVersion,
    book: { title: opts.title, author: '测试作者', kind: 'literary' },
    knowledgeCards: [
      {
        id: 'mig-card-1',
        title: '迁移卡',
        frontTrigger: '拿起书时',
        backInsight: '先写三个问题。',
        evidenceQuote: TARGET_P0,
      },
    ],
    questions: opts.questions,
    inspirations: [],
    roleplayScenarios: [],
  };
}

function buildV1Pack(): Record<string, unknown> {
  return buildPack({
    title: '旧本地书',
    packVersion: 1,
    questions: [
      subjectiveQuestion('q-same', '不变题', OLD_P0),
      subjectiveQuestion('q-change', '改版题（旧）', OLD_P1),
      subjectiveQuestion('q-drop', '将移除题', OLD_P0),
    ],
  });
}

function buildV2Pack(title = '目标书'): Record<string, unknown> {
  return buildPack({
    title,
    packVersion: 2,
    questions: [
      subjectiveQuestion('q-same', '不变题', OLD_P0),
      subjectiveQuestion('q-change', '改版题（新）', TARGET_P1),
      subjectiveQuestion('q-new', '新增题', TARGET_P0),
    ],
  });
}

async function readCardProgress(
  driver: SqliteDriver,
  bookId: string,
): Promise<{ card_id: string; status: string; updated_at_ms: number }[]> {
  return driver.getAll(
    'SELECT card_id, status, updated_at_ms FROM card_progress WHERE book_id = ? ORDER BY card_id ASC',
    [bookId],
  );
}

async function insertPendingReadingEvent(
  driver: SqliteDriver,
  clientEventId: string,
  payload: { bookId: string; chapterIndex: number; paragraphIndex: number; resetEpoch: number },
  createdAtMs: number,
): Promise<void> {
  await driver.run(
    `INSERT INTO sync_outbox (
       client_event_id, event_type, schema_version, local_date, historical,
       payload_json, created_at_ms
     ) VALUES (?, 'reading_progress_resume', 1, '2026-12-01', 0, ?, ?)`,
    [clientEventId, JSON.stringify(payload), createdAtMs],
  );
}

function importEpubFixture(driver: SqliteDriver, title: string, chapterCount: number, nowMs: number) {
  const chapters = Array.from({ length: chapterCount }, (_, index) => ({
    title: `第 ${index + 1} 章`,
    paragraphs: [`第 ${index + 1} 章原文。${TARGET_P0.repeat(7)}`, TARGET_P1],
  }));
  return importEpubFromBytes(driver, {
    fileName: 'rebind-fixture.epub',
    bytes: buildEpubBytes({ bookTitle: title, chapters }),
  }, { nowMs });
}

describe('T-VAN-318 / D02 / D06 / D07 / D09：归档旧壳历史迁移到新 EPUB', () => {
  it('迁移五类历史 / 合并阅读进度与卡片进度 / 划线含 notes 改挂并兜底 / 归一 outbox / stale 快照', async () => {
    const driver = await openMigratedDriver();
    try {
      const oldBook = await importEpubFixture(driver, '旧本地书', 20, 100);
      expect(oldBook.chapterCount).toBe(20);
      const v1 = buildV1Pack();
      const oldBind = await bindQuestionPackToLocalBook(driver, oldBook.id, v1, { nowMs: 200 });
      expect(oldBind.upgraded).toBe(false);

      // 旧壳上先有一条 stale=1 的同 hash 题（迁移后必须保留 stale=1）。
      await driver.run(
        "UPDATE questions SET stale = 1 WHERE book_id = ? AND id = 'q-same'",
        [oldBook.id],
      );

      // 模拟用户移除旧书：归档 + 清空正文（questions / 历史 / 划线保留）。
      const removed = await deleteBookFromLibrary(driver, {
        bookId: oldBook.id,
        localDate: '2026-12-01',
        nowMs: 300,
      });
      expect(removed.deleted).toBe(true);
      const oldShell = await driver.getFirst<{ archived: number; pack_id: string | null }>(
        'SELECT archived, pack_id FROM books WHERE id = ?',
        [oldBook.id],
      );
      expect(oldShell).toEqual({ archived: 1, pack_id: PACK_ID });

      // 旧壳历史：四张历史表 + card_progress + 阅读进度 + 划线 / 批注 + 待推事件。
      await driver.run(
        `INSERT INTO quiz_attempts (
           client_event_id, local_seq, book_id, question_id, question_type, status,
           is_correct, self_rated_mastered, answered_local_date, created_at_ms
         ) VALUES ('seed-attempt-old', 11, ?, 'q-same', 'subjective', 'graded', 1, 0, '2026-12-01', 10)`,
        [oldBook.id],
      );
      await driver.run(
        `INSERT INTO review_controls (
           client_event_id, local_seq, book_id, question_id, action, local_date, created_at_ms
         ) VALUES ('seed-review-old', 12, ?, 'q-same', 'pause', '2026-12-01', 10)`,
        [oldBook.id],
      );
      await driver.run(
        `INSERT INTO action_checkins (
           client_event_id, local_seq, action_id, book_id, local_date, created_at_ms
         ) VALUES ('seed-action-old', 13, 'act-1', ?, '2026-12-01', 10)`,
        [oldBook.id],
      );
      await driver.run(
        `INSERT INTO roleplay_summaries (
           client_event_id, local_seq, book_id, scenario_id, turns, transcript_json, local_date, created_at_ms
         ) VALUES ('seed-roleplay-old', 14, ?, 'scenario-1', 3, '[]', '2026-12-01', 10)`,
        [oldBook.id],
      );
      await driver.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms)
         VALUES (?, 'card-a', 'understood', 50), (?, 'card-b', 'viewed', 200)`,
        [oldBook.id, oldBook.id],
      );
      await driver.run(
        `UPDATE reading_progress
            SET reset_epoch = 3, furthest_reset_epoch = 3,
                furthest_chapter_index = 5, furthest_paragraph_index = 6,
                resume_reset_epoch = 3, resume_chapter_index = 5, resume_paragraph_index = 1,
                local_scroll_offset = 88, updated_at_ms = 300
          WHERE book_id = ?`,
        [oldBook.id],
      );
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES ('seed-hl-old', ?, 19, 2, '旧划线', 'old-hash', 0, 1, 0, 'seed-hl-evt', 10, 10)`,
        [oldBook.id],
      );
      await driver.run(
        `INSERT INTO highlight_notes (
           id, highlight_id, body, source, created_at_ms, updated_at_ms
         ) VALUES ('seed-note-old', 'seed-hl-old', '旧批注', 'user', 10, 10)`,
      );

      // 活跃本地正文目标书（用户重新导入的正文）。
      const targetBook = await importEpubFixture(driver, '目标书', 10, 400);
      expect(targetBook.chapterCount).toBe(10);
      await driver.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms)
         VALUES (?, 'card-a', 'viewed', 100), (?, 'card-b', 'viewed', 100), (?, 'card-c', 'unseen', 100)`,
        [targetBook.id, targetBook.id, targetBook.id],
      );
      await driver.run(
        `UPDATE reading_progress
            SET reset_epoch = 1, furthest_reset_epoch = 1,
                furthest_chapter_index = 1, furthest_paragraph_index = 1,
                resume_reset_epoch = 1, resume_chapter_index = 1, resume_paragraph_index = 0,
                local_scroll_offset = 55, updated_at_ms = 150
          WHERE book_id = ?`,
        [targetBook.id],
      );
      await insertPendingReadingEvent(
        driver,
        'seed-evt-target',
        { bookId: targetBook.id, chapterIndex: 1, paragraphIndex: 0, resetEpoch: 1 },
        20,
      );
      await insertPendingReadingEvent(
        driver,
        'seed-evt-old-shell',
        { bookId: oldBook.id, chapterIndex: 5, paragraphIndex: 1, resetEpoch: 1 },
        21,
      );
      await dismissDemoPackId(driver, PACK_ID, 50);

      // 纯题包 v2 按书名自动命中目标书（归档旧壳被彻底跳过）。
      const outcome = await importGlintJsonPack(driver, buildV2Pack(), { nowMs: 1_000 });
      expect(outcome.kind).toBe('bound');
      if (outcome.kind !== 'bound') {
        throw new Error('纯题包应绑定到活跃本地正文目标');
      }
      expect(outcome.matchedByTitle).toBe(true);
      expect(outcome.binding.bookId).toBe(targetBook.id);
      expect(outcome.binding.upgraded).toBe(false);
      expect(outcome.binding.chapterCount).toBe(10);
      expect(outcome.binding.questionCount).toBe(3);
      expect(outcome.binding.cardCount).toBe(1);

      // 旧 books 行已删除释放唯一约束；目标书写入新绑定且仍活跃、保留本地来源。
      expect(
        await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM books WHERE id = ?', [
          oldBook.id,
        ]),
      ).toEqual({ n: 0 });
      expect(
        await driver.getFirst<{
          pack_id: string | null;
          pack_version: number | null;
          archived: number;
          source_type: string;
          question_count: number;
          card_count: number;
        }>(
          `SELECT pack_id, pack_version, archived, source_type, question_count, card_count
             FROM books WHERE id = ?`,
          [targetBook.id],
        ),
      ).toEqual({
        pack_id: PACK_ID,
        pack_version: 2,
        archived: 0,
        source_type: 'epub',
        question_count: 3,
        card_count: 1,
      });

      // 四张历史表全部改挂目标书。
      expect(
        await driver.getFirst<{ book_id: string }>(
          "SELECT book_id FROM quiz_attempts WHERE client_event_id = 'seed-attempt-old'",
        ),
      ).toEqual({ book_id: targetBook.id });
      expect(
        await driver.getFirst<{ book_id: string }>(
          "SELECT book_id FROM review_controls WHERE client_event_id = 'seed-review-old'",
        ),
      ).toEqual({ book_id: targetBook.id });
      expect(
        await driver.getFirst<{ book_id: string }>(
          "SELECT book_id FROM action_checkins WHERE client_event_id = 'seed-action-old'",
        ),
      ).toEqual({ book_id: targetBook.id });
      expect(
        await driver.getFirst<{ book_id: string }>(
          "SELECT book_id FROM roleplay_summaries WHERE client_event_id = 'seed-roleplay-old'",
        ),
      ).toEqual({ book_id: targetBook.id });

      // card_progress：状态优先级 + 同状态较新时间，旧行最终删除。
      expect(await readCardProgress(driver, targetBook.id)).toEqual([
        { card_id: 'card-a', status: 'understood', updated_at_ms: 50 },
        { card_id: 'card-b', status: 'viewed', updated_at_ms: 200 },
        { card_id: 'card-c', status: 'unseen', updated_at_ms: 100 },
      ]);
      expect(await readCardProgress(driver, oldBook.id)).toEqual([]);

      // 阅读进度：取两书 max epoch 并对齐三个 epoch 字段；目标有效位置 / 偏移原样保留。
      expect(
        await driver.getFirst(
          `SELECT reset_epoch, furthest_reset_epoch, furthest_chapter_index,
                  furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
                  resume_paragraph_index, local_scroll_offset, updated_at_ms
             FROM reading_progress WHERE book_id = ?`,
          [targetBook.id],
        ),
      ).toEqual({
        reset_epoch: 3,
        furthest_reset_epoch: 3,
        furthest_chapter_index: 1,
        furthest_paragraph_index: 1,
        resume_reset_epoch: 3,
        resume_chapter_index: 1,
        resume_paragraph_index: 0,
        local_scroll_offset: 55,
        updated_at_ms: 1_000,
      });

      // 目标书 pending reading_progress_* 的低 resetEpoch 抬到 max epoch；
      // 旧壳 pending 事件的 bookId 在删旧书前归一为 packId（epoch 不被抬升）。
      const targetEvent = await driver.getFirst<{ payload_json: string }>(
        "SELECT payload_json FROM sync_outbox WHERE client_event_id = 'seed-evt-target'",
      );
      expect(JSON.parse(targetEvent?.payload_json ?? '{}')).toEqual({
        bookId: targetBook.id,
        chapterIndex: 1,
        paragraphIndex: 0,
        resetEpoch: 3,
      });
      const oldEvent = await driver.getFirst<{ payload_json: string }>(
        "SELECT payload_json FROM sync_outbox WHERE client_event_id = 'seed-evt-old-shell'",
      );
      expect(JSON.parse(oldEvent?.payload_json ?? '{}')).toEqual({
        bookId: PACK_ID,
        chapterIndex: 5,
        paragraphIndex: 1,
        resetEpoch: 1,
      });

      // 旧划线超出新书范围，迁到第十章的批注汇总。
      expect(
        await driver.getFirst(
          `SELECT book_id, detached_to_chapter_summary, chapter_index
             FROM highlights WHERE id = 'seed-hl-old'`,
        ),
      ).toEqual({ book_id: targetBook.id, detached_to_chapter_summary: 1, chapter_index: 9 });
      const lastChapter = await listChapterHighlights(driver, { bookId: targetBook.id, chapterIndex: 9 });
      expect(lastChapter.anchored).toEqual([]);
      expect(lastChapter.summary).toEqual([expect.objectContaining({
        quote: '旧划线', notes: [expect.objectContaining({ body: '旧批注' })],
      })]);
      expect(
        await driver.getFirst<{ n: number }>(
          "SELECT COUNT(*) AS n FROM highlight_notes WHERE id = 'seed-note-old' AND highlight_id = 'seed-hl-old'",
        ),
      ).toEqual({ n: 1 });
      expect(
        await driver.getFirst<{ n: number }>(
          "SELECT COUNT(*) AS n FROM highlight_notes WHERE id = 'seed-note-old' AND deleted_at_ms IS NULL",
        ),
      ).toEqual({ n: 1 });

      // 旧 questions 快照 stale：同 hash 保留 stale=1，hash 变化置 1，新题 0。
      const questionRows = await driver.getAll<{ id: string; stale: number; archived: number }>(
        'SELECT id, stale, archived FROM questions WHERE book_id = ? ORDER BY id ASC',
        [targetBook.id],
      );
      expect(questionRows).toEqual([
        { id: 'q-change', stale: 1, archived: 0 },
        { id: 'q-new', stale: 0, archived: 0 },
        { id: 'q-same', stale: 1, archived: 0 },
      ]);

      // 主动绑定在同一事务内清除「不再预置」标记。
      expect((await readDismissedDemoPackIds(driver)).has(PACK_ID)).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('对齐期间旧壳 questions 快照变化：整笔拒绝 sync.content_changed，目标零改写', async () => {
    const driver = await openMigratedDriver();
    try {
      const oldBook = await importPastedArticle(
        driver,
        { title: '旧本地书', content: `${OLD_P0}\n\n${OLD_P1}` },
        { nowMs: 100 },
      );
      await bindQuestionPackToLocalBook(driver, oldBook.id, buildV1Pack(), { nowMs: 200 });
      await driver.run(
        "UPDATE questions SET stale = 1 WHERE book_id = ? AND id = 'q-same'",
        [oldBook.id],
      );
      await deleteBookFromLibrary(driver, {
        bookId: oldBook.id,
        localDate: '2026-12-01',
        nowMs: 300,
      });
      const targetBook = await importPastedArticle(
        driver,
        { title: '目标书', content: `${TARGET_P0}\n\n${TARGET_P1}` },
        { nowMs: 400 },
      );

      let caught: unknown = null;
      try {
        await importGlintJsonPack(driver, buildV2Pack(), {
          nowMs: 1_000,
          onProgress: (progress) => {
            if (progress.stage === 'write') {
              // 对齐结束、事务开始前：旧壳 questions 快照被改动。
              void driver.run(
                "UPDATE questions SET stale = 0 WHERE book_id = ? AND id = 'q-same'",
                [oldBook.id],
              );
            }
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(toImportErrorCode(caught)).toBe('sync.content_changed');

      expect(
        await driver.getFirst<{ pack_id: string | null }>(
          'SELECT pack_id FROM books WHERE id = ?',
          [targetBook.id],
        ),
      ).toEqual({ pack_id: null });
      expect(
        await driver.getFirst<{ archived: number }>('SELECT archived FROM books WHERE id = ?', [
          oldBook.id,
        ]),
      ).toEqual({ archived: 1 });
    } finally {
      await driver.close();
    }
  });
});

it('D06 未读目标只继承旧壳轮次，不继承旧正文坐标或滚动量', async () => {
  const driver = await openMigratedDriver();
  try {
    const oldBook = await importPastedArticle(driver, { title: '旧书', content: OLD_P0 });
    await bindQuestionPackToLocalBook(driver, oldBook.id, buildV1Pack());
    await driver.run(`UPDATE reading_progress
      SET reset_epoch = 4, resume_reset_epoch = 4, furthest_reset_epoch = 4,
          resume_chapter_index = 8, furthest_chapter_index = 9, local_scroll_offset = 500
      WHERE book_id = ?`, [oldBook.id]);
    await deleteBookFromLibrary(driver, { bookId: oldBook.id, localDate: '2026-12-01' });
    const target = await importPastedArticle(driver, { title: '重导入未读书', content: TARGET_P0 });
    await bindQuestionPackToLocalBook(driver, target.id, buildV2Pack());
    expect(await driver.getFirst('SELECT * FROM reading_progress WHERE book_id = ?', [target.id]))
      .toMatchObject({
        reset_epoch: 4, resume_reset_epoch: 4, furthest_reset_epoch: 4,
        resume_chapter_index: 0, resume_paragraph_index: 0,
        furthest_chapter_index: 0, furthest_paragraph_index: 0, local_scroll_offset: 0,
      });
  } finally {
    await driver.close();
  }
});

describe('T-VAN-318 / D06 / D09：同书升级 stale 保留与拒绝归档 / 空正文目标', () => {
  it('同书升级三态计数准确；再次升级同一版本 unchanged 不再把 stale 清回 0', async () => {
    const driver = await openMigratedDriver();
    try {
      const localBook = await importPastedArticle(
        driver,
        { title: '同书升级', content: `${TARGET_P0}\n\n${TARGET_P1}` },
        { nowMs: 100 },
      );
      const v1 = buildV1Pack();
      const v2 = buildPack({
        title: '同书升级',
        packVersion: 2,
        questions: [
          subjectiveQuestion('q-same', '不变题', TARGET_P0),
          subjectiveQuestion('q-change', '改版题（新）', TARGET_P1),
          subjectiveQuestion('q-new', '新增题', TARGET_P0),
        ],
      });
      await bindQuestionPackToLocalBook(driver, localBook.id, v1, { nowMs: 200 });

      const upgraded = await bindQuestionPackToLocalBook(driver, localBook.id, v2, {
        nowMs: 300,
      });
      expect(upgraded.upgraded).toBe(true);
      expect(upgraded.upgrade).toEqual({ unchanged: 1, stale: 1, archived: 1, added: 1 });
      expect(
        await driver.getFirst<{ stale: number; archived: number }>(
          "SELECT stale, archived FROM questions WHERE book_id = ? AND id = 'q-change'",
          [localBook.id],
        ),
      ).toEqual({ stale: 1, archived: 0 });

      // 同版本再次绑定：q-change 题面未变（unchanged），stale=1 必须保留。
      const replayed = await bindQuestionPackToLocalBook(driver, localBook.id, v2, {
        nowMs: 400,
      });
      expect(replayed.upgraded).toBe(true);
      expect(replayed.upgrade).toEqual({ unchanged: 3, stale: 0, archived: 1, added: 0 });
      expect(
        await driver.getFirst<{ stale: number; archived: number }>(
          "SELECT stale, archived FROM questions WHERE book_id = ? AND id = 'q-change'",
          [localBook.id],
        ),
      ).toEqual({ stale: 1, archived: 0 });
    } finally {
      await driver.close();
    }
  });

  it('严禁绑定到空正文活跃书或归档书，失败零改写', async () => {
    const driver = await openMigratedDriver();
    try {
      await driver.run(
        `INSERT INTO books (
           id, pack_id, pack_version, source_type, kind, title, author, chapter_count,
           question_count, card_count, archived, imported_at_ms, updated_at_ms
         ) VALUES ('empty-target', NULL, NULL, 'txt', 'literary', '空正文目标', '作者', 1, 0, 0, 0, 1, 1)`,
      );
      await driver.run(
        `INSERT INTO chapters (
           book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
           char_count, content_hash, archived
         ) VALUES ('empty-target', 'empty-ch', 0, '壳章', '[]', 0, 0, 'empty-hash', 0)`,
      );
      await driver.run(
        `INSERT INTO books (
           id, pack_id, pack_version, source_type, kind, title, author, chapter_count,
           question_count, card_count, archived, imported_at_ms, updated_at_ms
         ) VALUES ('archived-target', NULL, NULL, 'txt', 'literary', '已归档目标', '作者', 1, 0, 0, 1, 1, 1)`,
      );

      for (const bookId of ['empty-target', 'archived-target']) {
        let caught: unknown = null;
        try {
          await bindQuestionPackToLocalBook(driver, bookId, buildV1Pack(), { nowMs: 500 });
        } catch (error) {
          caught = error;
        }
        expect(toImportErrorCode(caught)).toBe('import.pack_id_mismatch');
        expect(
          await driver.getFirst<{ pack_id: string | null; archived: number }>(
            'SELECT pack_id, archived FROM books WHERE id = ?',
            [bookId],
          ),
        ).toEqual({ pack_id: null, archived: bookId === 'archived-target' ? 1 : 0 });
        expect(
          await driver.getFirst<{ n: number }>(
            'SELECT COUNT(*) AS n FROM questions WHERE book_id = ?',
            [bookId],
          ),
        ).toEqual({ n: 0 });
      }
    } finally {
      await driver.close();
    }
  });

  it('活跃既有书有正文时纯题包沿旧 bind 绑定既有书；多候选无同名命中走 needs_binding', async () => {
    const driver = await openMigratedDriver();
    try {
      // 既有活跃书包书（有正文且已绑定 PACK_ID）。
      const existing = await importPastedArticle(
        driver,
        { title: '目标书', content: `${TARGET_P0}\n\n${TARGET_P1}` },
        { nowMs: 100 },
      );
      await bindQuestionPackToLocalBook(driver, existing.id, buildV1Pack(), { nowMs: 200 });
      // 另一本同名未绑定候选：纯题包升级仍应落既有活跃书，不被候选抢走。
      const decoy = await importPastedArticle(
        driver,
        { title: '目标书', content: `${OLD_P0}\n\n${OLD_P1}` },
        { nowMs: 300 },
      );
      const upgraded = await importGlintJsonPack(driver, buildV2Pack(), { nowMs: 400 });
      expect(upgraded.kind).toBe('bound');
      if (upgraded.kind !== 'bound') {
        throw new Error('应沿既有活跃书 bind 升级');
      }
      expect(upgraded.binding.bookId).toBe(existing.id);
      expect(upgraded.binding.upgraded).toBe(true);
      expect(upgraded.binding.chapterCount).toBe(1);
      expect(
        await driver.getFirst<{ pack_id: string | null }>(
          'SELECT pack_id FROM books WHERE id = ?',
          [decoy.id],
        ),
      ).toEqual({ pack_id: null });

      // 新 packId 有两个候选且无同名匹配 → needs_binding。
      const otherPack = {
        ...buildPack({
          title: '没有同名的题包',
          packVersion: 1,
          questions: [subjectiveQuestion('q-x', '题', OLD_P0)],
        }),
        packId: 'van318-needs-binding-pack',
      };
      const needs = await importGlintJsonPack(driver, otherPack, { nowMs: 500 });
      expect(needs.kind).toBe('needs_binding');
      if (needs.kind !== 'needs_binding') {
        throw new Error('多候选无同名命中应返回 needs_binding');
      }
      expect(needs.candidates.length).toBe(1);
      expect(needs.candidates[0]?.id).toBe(decoy.id);
    } finally {
      await driver.close();
    }
  });
});
