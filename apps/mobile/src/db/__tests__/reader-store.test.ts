/**
 * VAN-241 真 SQLite 集成测试：双进度锚点、从头重读、18 0 秒单日唯一积分事件。
 *
 * 全部走 `node:sqlite`（Node 24 内置）与真实迁移，不 mock 任何 SQL。
 */
import { describe, expect, it } from 'vitest';

import { computeChapterHash } from '@glint/core';

import { getBookDetail, listLibraryBooks } from '../library-store';
import { runLocalMigrations } from '../migrations';
import {
  DAILY_READING_REWARD_SECONDS,
  formatDeviceLocalDate,
  loadReaderSession,
  MAX_ACTIVE_SECONDS_PER_FLUSH,
  readDailyReadingSeconds,
  recordActiveReadingTime,
  resetReaderProgress,
  saveReaderProgress,
} from '../reader-store';
import type { SqliteDriver } from '../driver';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';
import { resolveReaderEntry, resolveReaderMode } from '../../reader/reader-state';

const BOOK_ID = 'reader-book';
const LOCAL_DATE = '2026-12-13';
const NEXT_DATE = '2026-12-14';

/** 打开迁移完毕的内存库并插入一本 4 章书。 */
async function openReaderFixture(
  chapterParagraphCounts: readonly number[] = [3, 4, 5, 2],
): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, 'book_pack', 'literary', '阅读器测试书', '测试作者', NULL, NULL,
       'leaf', 'stacked_bars', ?, 0, 0, 0, 100, 100)`,
    [BOOK_ID, chapterParagraphCounts.length],
  );
  for (let index = 0; index < chapterParagraphCounts.length; index += 1) {
    const count = chapterParagraphCounts[index] ?? 0;
    const paragraphs = Array.from({ length: count }, (_unused, i) => `第 ${index + 1} 章第 ${i + 1} 段正文。`);
    await driver.run(
      `INSERT INTO chapters (
         book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count,
         content_hash, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        BOOK_ID,
        `ch-${index}`,
        index,
        `第 ${index + 1} 章`,
        JSON.stringify(paragraphs),
        paragraphs.length,
        paragraphs.join('').length,
        computeChapterHash(`第 ${index + 1} 章`, paragraphs),
      ],
    );
  }
  await driver.run('INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, 100)', [BOOK_ID]);
  return driver;
}

/** 读原始进度行（断言落库字段）。 */
async function readProgressRow(driver: SqliteDriver): Promise<{
  reset_epoch: number;
  furthest_reset_epoch: number;
  furthest_chapter_index: number;
  furthest_paragraph_index: number;
  resume_reset_epoch: number;
  resume_chapter_index: number;
  resume_paragraph_index: number;
  local_scroll_offset: number;
  updated_at_ms: number;
}> {
  const row = await driver.getFirst<{
    reset_epoch: number;
    furthest_reset_epoch: number;
    furthest_chapter_index: number;
    furthest_paragraph_index: number;
    resume_reset_epoch: number;
    resume_chapter_index: number;
    resume_paragraph_index: number;
    local_scroll_offset: number;
    updated_at_ms: number;
  }>(
    `SELECT reset_epoch, furthest_reset_epoch, furthest_chapter_index, furthest_paragraph_index,
            resume_reset_epoch, resume_chapter_index, resume_paragraph_index,
            local_scroll_offset, updated_at_ms
       FROM reading_progress WHERE book_id = ?`,
    [BOOK_ID],
  );
  if (row === null) {
    throw new Error('reading_progress 行缺失');
  }
  return row;
}

/** 读 outbox 事件（按 local_seq 升序）。 */
async function readOutbox(driver: SqliteDriver): Promise<
  {
    event_type: string;
    payload_json: string;
    local_date: string;
    client_event_id: string;
  }[]
> {
  return driver.getAll<{
    event_type: string;
    payload_json: string;
    local_date: string;
    client_event_id: string;
  }>('SELECT event_type, payload_json, local_date, client_event_id FROM sync_outbox ORDER BY local_seq ASC');
}

/** 今日每日阅读行。 */
async function readDailyRow(driver: SqliteDriver, localDate: string): Promise<{
  active_seconds: number;
  reward_client_event_id: string | null;
} | null> {
  return driver.getFirst<{ active_seconds: number; reward_client_event_id: string | null }>(
    'SELECT active_seconds, reward_client_event_id FROM daily_reading_logs WHERE local_date = ?',
    [localDate],
  );
}

describe('loadReaderSession', () => {
  it('章节按索引升序、段落完整解析、未开卷时双锚点为 (0,0,0)', async () => {
    const driver = await openReaderFixture();
    try {
      const session = await loadReaderSession(driver, BOOK_ID);
      expect(session).not.toBeNull();
      expect(session?.title).toBe('阅读器测试书');
      expect(session?.chapters.map((chapter) => chapter.chapterIndex)).toEqual([0, 1, 2, 3]);
      expect(session?.chapters.map((chapter) => chapter.paragraphCount)).toEqual([3, 4, 5, 2]);
      expect(session?.chapters[0]?.paragraphs[0]).toBe('第 1 章第 1 段正文。');
      expect(session?.chapters[0]?.contentHash).toHaveLength(64);
      expect(session?.progress.resetEpoch).toBe(0);
      expect(session?.progress.furthest).toEqual({ resetEpoch: 0, chapterIndex: 0, paragraphIndex: 0 });
      expect(session?.progress.resume).toEqual({ resetEpoch: 0, chapterIndex: 0, paragraphIndex: 0 });
      expect(session?.progress.localScrollOffset).toBe(0);
      expect(session?.preferences).toEqual({
        paperTheme: 'white',
        fontSize: 17,
        fontFamily: 'system',
        turnMode: 'scroll',
      });
    } finally {
      await driver.close();
    }
  });

  it('不存在的书返回 null', async () => {
    const driver = await openReaderFixture();
    try {
      expect(await loadReaderSession(driver, 'missing-book')).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('20,000+ 中文字符长章节：完整读出、无截断、进度可保存', async () => {
    const driver = await openNodeSqliteTestDriver(':memory:');
    try {
      await runLocalMigrations(driver);
      await driver.run(
        `INSERT INTO books (
           id, source_type, kind, title, author, chapter_count, question_count, card_count,
           archived, imported_at_ms, updated_at_ms
         ) VALUES (?, 'txt', 'literary', '长章测试书', '测试作者', 1, 0, 0, 0, 1, 1)`,
        [BOOK_ID],
      );
      // 每段 500+ 字 × 45 段 ≈ 22,500 字。
      const paragraphs = Array.from({ length: 45 }, (_unused, index) =>
        `第${index + 1}段：` + '山月照在荒原上，风声穿过旧城墙，行人各自赶路，谁也不曾回头。'.repeat(17),
      );
      const totalChars = paragraphs.reduce((sum, text) => sum + Array.from(text).length, 0);
      expect(totalChars).toBeGreaterThan(20_000);
      await driver.run(
        `INSERT INTO chapters (
           book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count,
           content_hash, archived
         ) VALUES (?, 'long-ch', 0, '长章', ?, ?, ?, ?, 0)`,
        [BOOK_ID, JSON.stringify(paragraphs), paragraphs.length, totalChars, 'f'.repeat(64)],
      );

      const startedAt = Date.now();
      const session = await loadReaderSession(driver, BOOK_ID);
      const elapsedMs = Date.now() - startedAt;
      expect(session?.chapters[0]?.paragraphs.length).toBe(45);
      expect(session?.chapters[0]?.paragraphs[44]).toBe(paragraphs[44]);
      expect(
        session?.chapters[0]?.paragraphs.reduce((sum, text) => sum + Array.from(text).length, 0),
      ).toBe(totalChars);
      expect(elapsedMs).toBeLessThan(2000);

      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 44,
        localScrollOffset: 1234.5678,
        localDate: LOCAL_DATE,
        nowMs: 500,
      });
      const row = await readProgressRow(driver);
      expect(row.furthest_paragraph_index).toBe(44);
      expect(row.local_scroll_offset).toBeCloseTo(1234.568, 3);
      const books = await listLibraryBooks(driver);
      // 单章单段落体系：读到末段即 100%。
      expect(books[0]?.progress).toBe(1);
      expect(books[0]?.readChapterCount).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

describe('双进度锚点：resume 可回翻，furthest 只进不退', () => {
  it('读到第 3 章第 5 段后回翻第 1 章：resume 与偏移更新，furthest 与进度百分比不倒退', async () => {
    const driver = await openReaderFixture();
    try {
      const forward = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 2,
        paragraphIndex: 4,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      expect(forward.applied).toBe(true);
      expect(forward.resetEpoch).toBe(0);
      expect(forward.furthest).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 4 });
      expect(forward.resume).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 4 });
      expect(forward.queuedResume).toBe(true);
      expect(forward.queuedFurthest).toBe(true);

      let row = await readProgressRow(driver);
      expect(row.reset_epoch).toBe(0);
      expect(row.furthest_chapter_index).toBe(2);
      expect(row.furthest_paragraph_index).toBe(4);
      expect(row.resume_chapter_index).toBe(2);
      expect(row.resume_paragraph_index).toBe(4);

      let outbox = await readOutbox(driver);
      expect(outbox.map((event) => event.event_type)).toEqual([
        'reading_progress_resume',
        'reading_progress_furthest',
      ]);
      expect(JSON.parse(outbox[0]?.payload_json ?? '{}')).toEqual({
        bookId: BOOK_ID,
        chapterIndex: 2,
        paragraphIndex: 4,
        resetEpoch: 0,
      });

      const progressBefore = (await listLibraryBooks(driver))[0]?.progress ?? 0;
      expect(progressBefore).toBeGreaterThan(0);

      const backward = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 1,
        localScrollOffset: 320,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect(backward.resume).toEqual({ resetEpoch: 0, chapterIndex: 0, paragraphIndex: 1 });
      expect(backward.furthest).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 4 });
      expect(backward.queuedResume).toBe(true);
      expect(backward.queuedFurthest).toBe(false);

      row = await readProgressRow(driver);
      expect(row.resume_chapter_index).toBe(0);
      expect(row.resume_paragraph_index).toBe(1);
      expect(row.local_scroll_offset).toBe(320);
      expect(row.furthest_chapter_index).toBe(2);
      expect(row.furthest_paragraph_index).toBe(4);

      const progressAfter = (await listLibraryBooks(driver))[0]?.progress ?? 0;
      expect(progressAfter).toBe(progressBefore);

      outbox = await readOutbox(driver);
      expect(outbox.map((event) => event.event_type)).toEqual([
        'reading_progress_resume',
        'reading_progress_furthest',
        'reading_progress_resume',
      ]);
      expect(JSON.parse(outbox[2]?.payload_json ?? '{}')).toEqual({
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 1,
        resetEpoch: 0,
      });
    } finally {
      await driver.close();
    }
  });

  it('仅像素滚动（章段未变）只更新偏移，sync_outbox 零新增', async () => {
    const driver = await openReaderFixture();
    try {
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 2,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      const before = await readOutbox(driver);
      expect(before).toHaveLength(2);
      const scrollOnly = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 2,
        localScrollOffset: 888.25,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect(scrollOnly.queuedResume).toBe(false);
      expect(scrollOnly.queuedFurthest).toBe(false);
      expect(await readOutbox(driver)).toHaveLength(before.length);
      const row = await readProgressRow(driver);
      expect(row.local_scroll_offset).toBe(888.25);
      expect(row.updated_at_ms).toBe(2_000);
      expect(row.resume_chapter_index).toBe(1);
      expect(row.resume_paragraph_index).toBe(2);
    } finally {
      await driver.close();
    }
  });

  it('M-01：锚点真实变化时无条件入队事件（已彻底移除 emitSyncEvents 旁路）', async () => {
    const driver = await openReaderFixture();
    try {
      const result = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 44,
        localDate: LOCAL_DATE,
        nowMs: 1_200,
      });
      expect(result.applied).toBe(true);
      // 首次落库：resume 与 furthest 都是从 (0,0,0) 前进，两条事件都必须入队。
      expect(result.queuedResume).toBe(true);
      expect(result.queuedFurthest).toBe(true);
      const outbox = await readOutbox(driver);
      expect(outbox.map((row) => row.event_type)).toEqual([
        'reading_progress_resume',
        'reading_progress_furthest',
      ]);
      const row = await readProgressRow(driver);
      expect(row.resume_chapter_index).toBe(1);
      expect(row.local_scroll_offset).toBe(44);

      // 纯滚动：只写本地偏移，不发任何事件（像素变化不是进度锚点变化）。
      const scrollOnly = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 128.5,
        localDate: LOCAL_DATE,
        nowMs: 1_300,
      });
      expect(scrollOnly.queuedResume).toBe(false);
      expect(scrollOnly.queuedFurthest).toBe(false);
      expect(await readOutbox(driver)).toHaveLength(2);
      expect((await readProgressRow(driver)).local_scroll_offset).toBe(128.5);

      // 回翻到更靠前的段落：resume 变化必入队，furthest 只进不退故不入队。
      const rewind = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 2,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 1_400,
      });
      expect(rewind.queuedResume).toBe(true);
      expect(rewind.queuedFurthest).toBe(false);
      expect((await readOutbox(driver)).map((row) => row.event_type)).toEqual([
        'reading_progress_resume',
        'reading_progress_furthest',
        'reading_progress_resume',
      ]);
    } finally {
      await driver.close();
    }
  });

  it('evidence_preview 模式：reading_progress 与 sync_outbox 均纹丝不动', async () => {
    const driver = await openReaderFixture();
    try {
      const result = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 3,
        paragraphIndex: 1,
        localScrollOffset: 500,
        localDate: LOCAL_DATE,
        mode: 'evidence_preview',
        nowMs: 9_000,
      });
      expect(result.applied).toBe(false);
      expect(result.resetEpoch).toBe(0);
      expect(result.localScrollOffset).toBe(0);
      const row = await readProgressRow(driver);
      expect(row).toMatchObject({
        reset_epoch: 0,
        furthest_chapter_index: 0,
        furthest_paragraph_index: 0,
        resume_chapter_index: 0,
        resume_paragraph_index: 0,
        local_scroll_offset: 0,
        updated_at_ms: 100,
      });
      expect(await readOutbox(driver)).toHaveLength(0);
      expect((await listLibraryBooks(driver))[0]?.progress).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('证据查阅闭环：跨章 evidence 不污染，退出后 continue 精准回到第 2 章第 3 段', async () => {
    const driver = await openReaderFixture();
    try {
      // 1) 正常阅读到第 2 章（chapterIndex = 1）第 3 段，滚动偏移 260。
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 3,
        localScrollOffset: 260,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const pctBefore = (await getBookDetail(driver, BOOK_ID))?.progress ?? -1;
      const countBefore = (await readOutbox(driver)).length;
      const rowBefore = await readProgressRow(driver);

      // 2) 用 evidence 请求跨到第 3 章第 2 段查阅，并在只读模式下尝试写进度。
      const request = {
        kind: 'evidence' as const,
        chapterIndex: 3,
        paragraphIndex: 2,
      };
      const session = await loadReaderSession(driver, BOOK_ID);
      expect(session).not.toBeNull();
      const entry = resolveReaderEntry(
        request,
        session!.progress,
        session!.chapters.map((chapter) => ({
          chapterIndex: chapter.chapterIndex,
          paragraphCount: chapter.paragraphCount,
        })),
      );
      expect(entry).toEqual({
        slotIndex: 3,
        chapterIndex: 3,
        paragraphIndex: 1,
        restoreScrollOffset: 0,
      });
      expect(resolveReaderMode(request)).toBe('evidence_preview');

      const previewed = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: entry.chapterIndex,
        paragraphIndex: entry.paragraphIndex,
        localScrollOffset: 480,
        localDate: LOCAL_DATE,
        mode: resolveReaderMode(request),
        nowMs: 3_000,
      });
      expect(previewed.applied).toBe(false);

      // 3) 退出查阅后再 continue：仍然 100% 落在第 2 章第 3 段 + 260 像素。
      const afterSession = await loadReaderSession(driver, BOOK_ID);
      expect(afterSession).not.toBeNull();
      const resumed = resolveReaderEntry(
        { kind: 'continue' },
        afterSession!.progress,
        afterSession!.chapters.map((chapter) => ({
          chapterIndex: chapter.chapterIndex,
          paragraphCount: chapter.paragraphCount,
        })),
      );
      expect(resumed).toEqual({
        slotIndex: 1,
        chapterIndex: 1,
        paragraphIndex: 3,
        restoreScrollOffset: 260,
      });

      const rowAfter = await readProgressRow(driver);
      expect(rowAfter).toEqual(rowBefore);
      expect((await getBookDetail(driver, BOOK_ID))?.progress).toBe(pctBefore);
      expect((await readOutbox(driver)).length).toBe(countBefore);
    } finally {
      await driver.close();
    }
  });

  it('读到末章末段：进度与已读章数准确达到 1 / chapterCount', async () => {
    const driver = await openReaderFixture();
    try {
      // 末章 2 段，落到最后一段索引 1。
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 3,
        paragraphIndex: 1,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      const books = await listLibraryBooks(driver);
      expect(books[0]?.progress).toBe(1);
      expect(books[0]?.readChapterCount).toBe(4);
      expect(books[0]?.chapterCount).toBe(4);
      const detail = await getBookDetail(driver, BOOK_ID);
      expect(detail?.progress).toBe(1);
      expect(detail?.readChapterCount).toBe(4);
    } finally {
      await driver.close();
    }
  });

  it('极短 1 章 1 段：furthest 推进到 1 时仍为 100%', async () => {
    const driver = await openReaderFixture([1]);
    try {
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 1,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      const books = await listLibraryBooks(driver);
      expect(books[0]?.progress).toBe(1);
      expect(books[0]?.readChapterCount).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

describe('从头重读（reset_epoch 递增）', () => {
  it('epoch 0 → 1，双锚点归 (1,0,0)，偏移归零，进度归 0%，入队 reset + resume', async () => {
    const driver = await openReaderFixture();
    try {
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 2,
        paragraphIndex: 3,
        localScrollOffset: 640,
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      expect((await listLibraryBooks(driver))[0]?.progress ?? 0).toBeGreaterThan(0);

      const before = (await readOutbox(driver)).length;
      const reset = await resetReaderProgress(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        nowMs: 5_000,
      });
      expect(reset.resetEpoch).toBe(1);
      expect(reset.updatedAtMs).toBe(5_000);

      const row = await readProgressRow(driver);
      expect(row).toMatchObject({
        reset_epoch: 1,
        furthest_reset_epoch: 1,
        furthest_chapter_index: 0,
        furthest_paragraph_index: 0,
        resume_reset_epoch: 1,
        resume_chapter_index: 0,
        resume_paragraph_index: 0,
        local_scroll_offset: 0,
      });

      const outbox = await readOutbox(driver);
      expect(outbox.length).toBe(before + 2);
      expect(outbox[before]?.event_type).toBe('reading_progress_reset');
      expect(JSON.parse(outbox[before]?.payload_json ?? '{}')).toEqual({
        bookId: BOOK_ID,
        resetEpoch: 1,
      });
      expect(outbox[before + 1]?.event_type).toBe('reading_progress_resume');
      expect(JSON.parse(outbox[before + 1]?.payload_json ?? '{}')).toEqual({
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        resetEpoch: 1,
      });

      expect((await listLibraryBooks(driver))[0]?.progress).toBe(0);
      expect((await listLibraryBooks(driver))[0]?.readChapterCount).toBe(0);

      // 旧轮次（resetEpoch = 0）带旧快照写入：必须被拒绝，不能覆盖新轮次。
      const stale = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 3,
        paragraphIndex: 1,
        localScrollOffset: 900,
        localDate: LOCAL_DATE,
        resetEpoch: 0,
        nowMs: 6_000,
      });
      expect(stale.applied).toBe(false);
      expect(stale.resetEpoch).toBe(1);
      // 双锚点仍是 reset 后的 (1,0,0)，偏移也没被旧写入改回 900。
      expect(stale.furthest).toEqual({ resetEpoch: 1, chapterIndex: 0, paragraphIndex: 0 });
      expect(stale.resume).toEqual({ resetEpoch: 1, chapterIndex: 0, paragraphIndex: 0 });
      expect(stale.localScrollOffset).toBe(0);
      const afterStale = await readProgressRow(driver);
      expect(afterStale.furthest_chapter_index).toBe(0);
      expect(afterStale.resume_chapter_index).toBe(0);
      expect(afterStale.local_scroll_offset).toBe(0);
      expect((await listLibraryBooks(driver))[0]?.progress).toBe(0);

      // 同一新轮次（resetEpoch = 1）继续阅读：正常向前推进。
      const forward = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 3,
        paragraphIndex: 1,
        localScrollOffset: 900,
        localDate: LOCAL_DATE,
        resetEpoch: 1,
        nowMs: 6_500,
      });
      expect(forward.applied).toBe(true);
      expect(forward.resetEpoch).toBe(1);
      expect(forward.furthest).toEqual({ resetEpoch: 1, chapterIndex: 3, paragraphIndex: 1 });

      // 再 reset 一次 → epoch 2，双锚点全部为新轮次起点。
      const second = await resetReaderProgress(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        nowMs: 7_000,
      });
      expect(second.resetEpoch).toBe(2);
      const fresh = await readProgressRow(driver);
      expect(fresh.furthest_reset_epoch).toBe(2);
      expect(fresh.resume_reset_epoch).toBe(2);
      expect(fresh.furthest_chapter_index).toBe(0);
      expect(fresh.resume_chapter_index).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('前台有效阅读计时与每日 180 秒唯一积分事件', () => {
  it('60 → 179 秒不发分；184 秒触发 1 条；同日续读不重复；次日可再触发', async () => {
    const driver = await openReaderFixture();
    try {
      const first = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: 60,
        nowMs: 1_000,
      });
      expect(first).toEqual({
        localDate: LOCAL_DATE,
        activeSeconds: 60,
        newlyRewarded: false,
        clientEventId: null,
      });

      // 再累加 119 秒（模拟切后台 60 + 前台 59 两段 flush）。
      await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: 60,
        nowMs: 2_000,
      });
      const beforeThreshold = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: 59,
        nowMs: 3_000,
      });
      expect(beforeThreshold.activeSeconds).toBe(179);
      expect(beforeThreshold.newlyRewarded).toBe(false);
      expect(
        (await readOutbox(driver)).filter((event) => event.event_type === 'daily_reading'),
      ).toHaveLength(0);

      const crossing = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: 5,
        nowMs: 4_000,
      });
      expect(crossing.activeSeconds).toBe(184);
      expect(crossing.newlyRewarded).toBe(true);
      expect(crossing.clientEventId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      let dailyEvents = (await readOutbox(driver)).filter(
        (event) => event.event_type === 'daily_reading',
      );
      expect(dailyEvents).toHaveLength(1);
      expect(JSON.parse(dailyEvents[0]?.payload_json ?? '{}')).toEqual({
        bookId: BOOK_ID,
        activeSeconds: 184,
      });
      expect(dailyEvents[0]?.local_date).toBe(LOCAL_DATE);
      const dailyRow = await readDailyRow(driver, LOCAL_DATE);
      expect(dailyRow?.active_seconds).toBe(184);
      expect(dailyRow?.reward_client_event_id).toBe(crossing.clientEventId);

      // 同日再读 300 秒：秒数继续累加，但绝不重复发第 2 条。
      const continued = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: 300,
        nowMs: 5_000,
      });
      expect(continued.activeSeconds).toBe(484);
      expect(continued.newlyRewarded).toBe(false);
      expect(continued.clientEventId).toBe(crossing.clientEventId);
      dailyEvents = (await readOutbox(driver)).filter(
        (event) => event.event_type === 'daily_reading',
      );
      expect(dailyEvents).toHaveLength(1);

      // 次日满 180 秒可正常触发新一天积分。
      const nextDay = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: NEXT_DATE,
        deltaSeconds: DAILY_READING_REWARD_SECONDS,
        nowMs: 6_000,
      });
      expect(nextDay.activeSeconds).toBe(180);
      expect(nextDay.newlyRewarded).toBe(true);
      const allEvents = (await readOutbox(driver)).filter(
        (event) => event.event_type === 'daily_reading',
      );
      expect(allEvents).toHaveLength(2);
      expect(allEvents[1]?.local_date).toBe(NEXT_DATE);
      expect(JSON.parse(allEvents[1]?.payload_json ?? '{}')).toEqual({
        bookId: BOOK_ID,
        activeSeconds: 180,
      });
      expect(await readDailyReadingSeconds(driver, LOCAL_DATE)).toBe(484);
    } finally {
      await driver.close();
    }
  });

  it('零 / 负增量与超大批量：不写库 / 钳制增量', async () => {
    const driver = await openReaderFixture();
    try {
      const zero = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: 0,
      });
      expect(zero.activeSeconds).toBe(0);
      expect(await readDailyRow(driver, LOCAL_DATE)).toBeNull();

      const negative = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: -12,
      });
      expect(negative.newlyRewarded).toBe(false);
      expect(await readDailyRow(driver, LOCAL_DATE)).toBeNull();

      const huge = await recordActiveReadingTime(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        deltaSeconds: 5_000,
        nowMs: 1_000,
      });
      expect(huge.activeSeconds).toBe(MAX_ACTIVE_SECONDS_PER_FLUSH);
      expect(huge.newlyRewarded).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('formatDeviceLocalDate 输出本地 YYYY-MM-DD', () => {
    const date = new Date(2026, 0, 5, 23, 30, 0);
    expect(formatDeviceLocalDate(date)).toBe('2026-01-05');
    expect(formatDeviceLocalDate(new Date(2026, 11, 31))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('M-06：稀疏章号（真实章号 0 / 2 / 5）—— 落点与落库都不拿下标当章号', () => {
  /** 打开一本「章号为 0 / 2 / 5」的稀疏书（数组只有 3 章）。 */
  async function openSparseReaderFixture(): Promise<SqliteDriver> {
    const driver = await openNodeSqliteTestDriver(':memory:');
    await runLocalMigrations(driver);
    await driver.run(
      `INSERT INTO books (
         id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
         cover_hue, cover_motif, chapter_count, question_count, card_count,
         archived, imported_at_ms, updated_at_ms
       ) VALUES (?, NULL, NULL, 'book_pack', 'literary', '稀疏章号书', '测试作者', NULL, NULL,
         'leaf', 'stacked_bars', 3, 0, 0, 0, 100, 100)`,
      [BOOK_ID],
    );
    const sparseIndexes = [0, 2, 5] as const;
    for (const chapterIndex of sparseIndexes) {
      const paragraphs = [`第 ${chapterIndex + 1} 章第 1 段正文。`, `第 ${chapterIndex + 1} 章第 2 段正文。`];
      await driver.run(
        `INSERT INTO chapters (
           book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count,
           content_hash, archived
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          BOOK_ID,
          `ch-${chapterIndex}`,
          chapterIndex,
          `第 ${chapterIndex + 1} 章`,
          JSON.stringify(paragraphs),
          paragraphs.length,
          paragraphs.join('').length,
          computeChapterHash(`第 ${chapterIndex + 1} 章`, paragraphs),
        ],
      );
    }
    await driver.run('INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, 100)', [BOOK_ID]);
    return driver;
  }

  it('落库用真实章号；续读经槽位换算后 100% 回到同一真实章号', async () => {
    const driver = await openSparseReaderFixture();
    try {
      // 用户在真实第 5 章（数组槽位 2）阅读并落库。
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 5,
        paragraphIndex: 1,
        localScrollOffset: 320,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const sessions = await loadReaderSession(driver, BOOK_ID);
      expect(sessions?.chapters.map((chapter) => chapter.chapterIndex)).toEqual([0, 2, 5]);
      expect(sessions?.progress.resume).toEqual({
        resetEpoch: 0,
        chapterIndex: 5,
        paragraphIndex: 1,
      });
      if (sessions === null) {
        throw new Error('会话读取失败');
      }
      const entry = resolveReaderEntry(
        { kind: 'continue' },
        sessions.progress,
        sessions.chapters.map((chapter) => ({
          chapterIndex: chapter.chapterIndex,
          paragraphCount: chapter.paragraphCount,
        })),
      );
      // 真实章号 5 映射到数组槽位 2，落库目标章号仍是 5。
      expect(entry.slotIndex).toBe(2);
      expect(entry.chapterIndex).toBe(5);
      expect(entry.paragraphIndex).toBe(1);
      expect(entry.restoreScrollOffset).toBe(320);

      // 目录点击真实章号 2 → 槽位 1，落库章号 2（不是下标 1 以外的任何值）。
      const tocEntry = resolveReaderEntry(
        { kind: 'chapter', chapterIndex: 2 },
        sessions.progress,
        sessions.chapters.map((chapter) => ({
          chapterIndex: chapter.chapterIndex,
          paragraphCount: chapter.paragraphCount,
        })),
      );
      expect(tocEntry).toMatchObject({ slotIndex: 1, chapterIndex: 2, paragraphIndex: 0 });
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: tocEntry.chapterIndex,
        paragraphIndex: 0,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });
      expect((await readProgressRow(driver)).resume_chapter_index).toBe(2);

      // 旧进度指向已归档的真实章号 3：回退到最近的合法章（2），偏移归零。
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 3,
        paragraphIndex: 1,
        localScrollOffset: 480,
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      const stale = await loadReaderSession(driver, BOOK_ID);
      if (stale === null) {
        throw new Error('会话读取失败');
      }
      const staleEntry = resolveReaderEntry(
        { kind: 'continue' },
        stale.progress,
        stale.chapters.map((chapter) => ({
          chapterIndex: chapter.chapterIndex,
          paragraphCount: chapter.paragraphCount,
        })),
      );
      expect(staleEntry.slotIndex).toBe(1);
      expect(staleEntry.chapterIndex).toBe(2);
      expect(staleEntry.restoreScrollOffset).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('稀疏章号下划线查询按真实章号分桶（不串到相邻槽位）', async () => {
    const driver = await openSparseReaderFixture();
    try {
      const { listChapterHighlights, upsertParagraphHighlight } = await import('../highlight-store');
      await upsertParagraphHighlight(driver, {
        bookId: BOOK_ID,
        chapterIndex: 5,
        paragraphIndex: 0,
        quote: '第 6 章第 1 段正文。',
        isFavorite: true,
        sharedToClub: false,
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      const chapterFive = await listChapterHighlights(driver, {
        bookId: BOOK_ID,
        chapterIndex: 5,
      });
      expect(chapterFive.anchored).toHaveLength(1);
      // 槽位 2 → 若误用数组下标当章号查询（chapterIndex: 2），会在这里读到别的章的划线。
      const chapterTwo = await listChapterHighlights(driver, {
        bookId: BOOK_ID,
        chapterIndex: 2,
      });
      expect(chapterTwo.anchored).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });
});

describe('阅读器偏好持久化（字号 14~28 与三档纸色）', () => {
  it('调字号 / 换纸色后重开会话 100% 恢复', async () => {
    const driver = await openReaderFixture();
    try {
      const { setReaderPreferences } = await import('../app-meta');
      await setReaderPreferences(driver, { fontSize: 22, paperTheme: 'warm' });
      const session = await loadReaderSession(driver, BOOK_ID);
      expect(session?.preferences).toEqual({
        paperTheme: 'warm',
        fontSize: 22,
        fontFamily: 'system',
        turnMode: 'scroll',
      });

      await setReaderPreferences(driver, { fontSize: 13 });
      expect((await loadReaderSession(driver, BOOK_ID))?.preferences.fontSize).toBe(14);
      await setReaderPreferences(driver, { fontSize: 40 });
      expect((await loadReaderSession(driver, BOOK_ID))?.preferences.fontSize).toBe(28);
      await setReaderPreferences(driver, { paperTheme: 'night' });
      expect((await loadReaderSession(driver, BOOK_ID))?.preferences).toEqual({
        paperTheme: 'night',
        fontSize: 28,
        fontFamily: 'system',
        turnMode: 'scroll',
      });
      await setReaderPreferences(driver, { fontSize: 17, paperTheme: 'white' });
      expect((await loadReaderSession(driver, BOOK_ID))?.preferences).toEqual({
        paperTheme: 'white',
        fontSize: 17,
        fontFamily: 'system',
        turnMode: 'scroll',
      });
    } finally {
      await driver.close();
    }
  });
});
