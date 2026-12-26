/**
 * VAN-320-3A / V4：翻页模式偏好 + `reading_progress` 本机精确锚点（真 SQLite 集成测试）。
 *
 * 覆盖：
 * - `reader_turn_mode` 默认 / 持久化 / 非法回落 / 旧部分更新不覆盖；
 * - `furthestAnchor` 与 resume 分离推进（furthest 只进不退）；
 * - 纯本机列（滚动 / 字符偏移 / 锚点哈希）变化不发任何同步事件；
 * - `resetReaderProgress` 与跳过路径对三列本机锚点的语义；
 * - `loadReaderSession` 返回新两列默认 0 / null。
 */
import { describe, expect, it } from 'vitest';

import {
  APP_META_KEYS,
  DEFAULT_READER_PREFERENCES,
  DEFAULT_READER_TURN_MODE,
  getReaderPreferences,
  isReaderTurnMode,
  READER_TURN_MODES,
  readAppMeta,
  setReaderPreferences,
  writeAppMeta,
  type ReaderTurnMode,
} from '../app-meta';
import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import {
  loadReaderSession,
  resetReaderProgress,
  saveReaderPreferences,
  saveReaderProgress,
} from '../reader-store';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const BOOK_ID = 'reader-v4-book';
const LOCAL_DATE = '2026-12-26';

async function openFixture(options: { insertProgress?: boolean } = {}): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, 'book_pack', 'literary', 'V4 测试书', '测试作者', NULL, NULL,
       'leaf', 'stacked_bars', 3, 0, 0, 0, 100, 100)`,
    [BOOK_ID],
  );
  for (let index = 0; index < 3; index += 1) {
    const paragraphs = Array.from({ length: 6 }, (_unused, p) => `第 ${index + 1} 章第 ${p + 1} 段。`);
    await driver.run(
      `INSERT INTO chapters (
         book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count,
         content_hash, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        BOOK_ID,
        `v4-ch-${index}`,
        index,
        `第 ${index + 1} 章`,
        JSON.stringify(paragraphs),
        paragraphs.length,
        paragraphs.join('').length,
        `hash-${index}`,
      ],
    );
  }
  if (options.insertProgress !== false) {
    await driver.run('INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, 100)', [
      BOOK_ID,
    ]);
  }
  return driver;
}

async function readProgress(driver: SqliteDriver): Promise<{
  reset_epoch: number;
  furthest_reset_epoch: number;
  furthest_chapter_index: number;
  furthest_paragraph_index: number;
  resume_reset_epoch: number;
  resume_chapter_index: number;
  resume_paragraph_index: number;
  local_scroll_offset: number;
  local_char_offset: number;
  local_anchor_content_hash: string | null;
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
    local_char_offset: number;
    local_anchor_content_hash: string | null;
    updated_at_ms: number;
  }>(
    `SELECT reset_epoch, furthest_reset_epoch, furthest_chapter_index, furthest_paragraph_index,
            resume_reset_epoch, resume_chapter_index, resume_paragraph_index,
            local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms
       FROM reading_progress WHERE book_id = ?`,
    [BOOK_ID],
  );
  if (row === null) {
    throw new Error('reading_progress 行缺失');
  }
  return row;
}

async function readOutboxTypes(driver: SqliteDriver): Promise<string[]> {
  const rows = await driver.getAll<{ readonly event_type: string }>(
    'SELECT event_type FROM sync_outbox ORDER BY local_seq ASC',
  );
  return rows.map((row) => row.event_type);
}

describe('翻页模式偏好（reader_turn_mode）', () => {
  it('默认 scroll，常量与校验函数口径一致', async () => {
    expect(DEFAULT_READER_TURN_MODE).toBe('scroll');
    expect(READER_TURN_MODES).toEqual(['scroll', 'slide', 'curl']);
    expect(isReaderTurnMode('scroll')).toBe(true);
    expect(isReaderTurnMode('slide')).toBe(true);
    expect(isReaderTurnMode('curl')).toBe(true);
    expect(isReaderTurnMode('flip')).toBe(false);
    expect(isReaderTurnMode('')).toBe(false);
    expect(isReaderTurnMode(42)).toBe(false);
    expect(isReaderTurnMode(null)).toBe(false);
    expect(isReaderTurnMode(undefined)).toBe(false);

    const driver = await openFixture();
    try {
      expect(await getReaderPreferences(driver)).toEqual({
        paperTheme: 'white',
        fontSize: 17,
        fontFamily: 'system',
        turnMode: 'scroll',
      });
      expect(await getReaderPreferences(driver)).toEqual(DEFAULT_READER_PREFERENCES);
    } finally {
      await driver.close();
    }
  });

  it('持久化 slide 和 curl，部分更新保留翻页模式，非法值回落 scroll', async () => {
    const driver = await openFixture();
    try {
      const slide = await setReaderPreferences(driver, { turnMode: 'slide' });
      expect(slide.turnMode).toBe('slide');
      expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe('slide');
      expect(await getReaderPreferences(driver)).toEqual({
        paperTheme: 'white',
        fontSize: 17,
        fontFamily: 'system',
        turnMode: 'slide',
      });

      // 旧调用方只改纸色 / 字号 / 字体：不得覆盖已有 turnMode。
      const partial = await setReaderPreferences(driver, {
        paperTheme: 'warm',
        fontSize: 21,
        fontFamily: 'kai',
      });
      expect(partial.turnMode).toBe('slide');
      expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe('slide');

      const curl = await setReaderPreferences(driver, { turnMode: 'curl' });
      expect(curl.turnMode).toBe('curl');
      expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe('curl');
      expect((await getReaderPreferences(driver)).turnMode).toBe('curl');

      // patch 显式传入非法值：回落默认 scroll 并写库。
      const illegal = await setReaderPreferences(driver, {
        turnMode: 'flip' as unknown as ReaderTurnMode,
      });
      expect(illegal.turnMode).toBe('scroll');
      expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe('scroll');

      // 库内已有非法值：读取时安全回落 scroll。
      await writeAppMeta(driver, APP_META_KEYS.readerTurnMode, 'not-a-turn-mode', 999);
      expect((await getReaderPreferences(driver)).turnMode).toBe('scroll');

      // saveReaderPreferences 语义化包装同样持久化 slide。
      const saved = await saveReaderPreferences(driver, { turnMode: 'slide', fontSize: 22 });
      expect(saved).toEqual({
        paperTheme: 'warm',
        fontSize: 22,
        fontFamily: 'kai',
        turnMode: 'slide',
      });
      expect(await getReaderPreferences(driver)).toEqual(saved);
    } finally {
      await driver.close();
    }
  });

  it('未显式传 turnMode 时不写 reader_turn_mode，绝不覆盖已有设置', async () => {
    const driver = await openFixture();
    try {
      await setReaderPreferences(driver, { fontSize: 18 });
      expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBeNull();

      await writeAppMeta(driver, APP_META_KEYS.readerTurnMode, 'slide', 1);
      await setReaderPreferences(driver, { paperTheme: 'night' });
      expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe('slide');
      expect((await getReaderPreferences(driver)).turnMode).toBe('slide');
    } finally {
      await driver.close();
    }
  });
});

describe('loadReaderSession 与本机锚点默认值', () => {
  it('有进度行与缺进度行时新两列默认 0 / null', async () => {
    const withRow = await openFixture();
    try {
      const session = await loadReaderSession(withRow, BOOK_ID);
      expect(session?.progress.localCharOffset).toBe(0);
      expect(session?.progress.localAnchorContentHash).toBeNull();
    } finally {
      await withRow.close();
    }

    const withoutRow = await openFixture({ insertProgress: false });
    try {
      const session = await loadReaderSession(withoutRow, BOOK_ID);
      expect(session?.progress.localCharOffset).toBe(0);
      expect(session?.progress.localAnchorContentHash).toBeNull();
    } finally {
      await withoutRow.close();
    }
  });
});

describe('saveReaderProgress：furthestAnchor 分离推进', () => {
  it('resume 可回翻且不拉低 furthest；furthest 严格前进才入队 furthest 事件', async () => {
    const driver = await openFixture();
    try {
      const first = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 2,
        paragraphIndex: 1,
        localScrollOffset: 10,
        localCharOffset: 120,
        localAnchorContentHash: 'hash-a',
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      expect(first.applied).toBe(true);
      expect(first.resume).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 1 });
      expect(first.furthest).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 1 });
      expect(first.localCharOffset).toBe(120);
      expect(first.localAnchorContentHash).toBe('hash-a');
      expect(first.queuedResume).toBe(true);
      expect(first.queuedFurthest).toBe(true);
      expect(await readOutboxTypes(driver)).toEqual([
        'reading_progress_resume',
        'reading_progress_furthest',
      ]);

      // 回翻 resume 到 (1,0)，同时用 furthestAnchor 把 furthest 推进到 (2,4)。
      const separated = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 0,
        furthestAnchor: { chapterIndex: 2, paragraphIndex: 4 },
        localScrollOffset: 33,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect(separated.resume).toEqual({ resetEpoch: 0, chapterIndex: 1, paragraphIndex: 0 });
      expect(separated.furthest).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 4 });
      expect(separated.queuedResume).toBe(true);
      expect(separated.queuedFurthest).toBe(true);
      // 未传本机锚点 -> 沿用当前值。
      expect(separated.localCharOffset).toBe(120);
      expect(separated.localAnchorContentHash).toBe('hash-a');
      expect(separated.localScrollOffset).toBe(33);
      expect(await readOutboxTypes(driver)).toEqual([
        'reading_progress_resume',
        'reading_progress_furthest',
        'reading_progress_resume',
        'reading_progress_furthest',
      ]);

      // 再次回翻 resume，furthestAnchor 等于当前 furthest：只入队 resume，不拉低也不重发 furthest。
      const rewind = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 2,
        furthestAnchor: { chapterIndex: 2, paragraphIndex: 4 },
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });
      expect(rewind.resume).toEqual({ resetEpoch: 0, chapterIndex: 0, paragraphIndex: 2 });
      expect(rewind.furthest).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 4 });
      expect(rewind.queuedResume).toBe(true);
      expect(rewind.queuedFurthest).toBe(false);
      expect(await readOutboxTypes(driver)).toHaveLength(5);

      // resume 不变、furthestAnchor 严格前进：只入队 furthest 事件。
      const furthestOnly = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 2,
        furthestAnchor: { chapterIndex: 2, paragraphIndex: 6 },
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      expect(furthestOnly.resume).toEqual({ resetEpoch: 0, chapterIndex: 0, paragraphIndex: 2 });
      expect(furthestOnly.furthest).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 6 });
      expect(furthestOnly.queuedResume).toBe(false);
      expect(furthestOnly.queuedFurthest).toBe(true);
      expect(await readOutboxTypes(driver)).toEqual([
        'reading_progress_resume',
        'reading_progress_furthest',
        'reading_progress_resume',
        'reading_progress_furthest',
        'reading_progress_resume',
        'reading_progress_furthest',
      ]);

      // furthestAnchor 落后于当前 furthest：只进不退，不入队。
      const lowerFurthest = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 2,
        furthestAnchor: { chapterIndex: 1, paragraphIndex: 0 },
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: 4_500,
      });
      expect(lowerFurthest.furthest).toEqual({ resetEpoch: 0, chapterIndex: 2, paragraphIndex: 6 });
      expect(lowerFurthest.queuedFurthest).toBe(false);
      expect(await readOutboxTypes(driver)).toHaveLength(6);

      const row = await readProgress(driver);
      expect(row).toMatchObject({
        resume_chapter_index: 0,
        resume_paragraph_index: 2,
        furthest_chapter_index: 2,
        furthest_paragraph_index: 6,
        local_char_offset: 120,
        local_anchor_content_hash: 'hash-a',
      });
    } finally {
      await driver.close();
    }
  });
});

describe('saveReaderProgress：纯本机列变化不发事件', () => {
  it('仅 localScrollOffset / localCharOffset / localAnchorContentHash 变化时只更新本机列与 updated_at_ms', async () => {
    const driver = await openFixture();
    try {
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 5,
        localCharOffset: 10,
        localAnchorContentHash: 'h1',
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      expect(await readOutboxTypes(driver)).toHaveLength(2);

      // 仅字符偏移 + 锚点哈希变化（滚动与锚点均未变）。
      const localOnly = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 5,
        localCharOffset: 200.9,
        localAnchorContentHash: 'h2',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect(localOnly.applied).toBe(true);
      expect(localOnly.queuedResume).toBe(false);
      expect(localOnly.queuedFurthest).toBe(false);
      expect(localOnly.localCharOffset).toBe(200);
      expect(localOnly.localAnchorContentHash).toBe('h2');
      expect(await readOutboxTypes(driver)).toHaveLength(2);
      expect(await readProgress(driver)).toMatchObject({
        resume_chapter_index: 1,
        resume_paragraph_index: 1,
        furthest_chapter_index: 1,
        furthest_paragraph_index: 1,
        local_scroll_offset: 5,
        local_char_offset: 200,
        local_anchor_content_hash: 'h2',
        updated_at_ms: 2_000,
      });

      // 仅滚动偏移变化，未传本机锚点 -> 沿用当前字符偏移与哈希。
      const scrollOnly = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 60,
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });
      expect(scrollOnly.applied).toBe(true);
      expect(scrollOnly.queuedResume).toBe(false);
      expect(scrollOnly.queuedFurthest).toBe(false);
      expect(scrollOnly.localCharOffset).toBe(200);
      expect(scrollOnly.localAnchorContentHash).toBe('h2');
      expect(await readOutboxTypes(driver)).toHaveLength(2);
      expect(await readProgress(driver)).toMatchObject({
        local_scroll_offset: 60,
        local_char_offset: 200,
        local_anchor_content_hash: 'h2',
        updated_at_ms: 3_000,
      });

      // 非法 / 负数 / NaN 安全归 0；空串 / null 清零哈希。
      const negative = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 60,
        localCharOffset: -9,
        localAnchorContentHash: '',
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      expect(negative.localCharOffset).toBe(0);
      expect(negative.localAnchorContentHash).toBeNull();
      expect(negative.queuedResume).toBe(false);
      expect(negative.queuedFurthest).toBe(false);

      const nan = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 60,
        localCharOffset: Number.NaN,
        localAnchorContentHash: 'keep-me',
        localDate: LOCAL_DATE,
        nowMs: 5_000,
      });
      expect(nan.localCharOffset).toBe(0);
      expect(nan.localAnchorContentHash).toBe('keep-me');

      const cleared = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 60,
        localCharOffset: 12.9,
        localAnchorContentHash: null,
        localDate: LOCAL_DATE,
        nowMs: 6_000,
      });
      expect(cleared.localCharOffset).toBe(12);
      expect(cleared.localAnchorContentHash).toBeNull();
      expect(await readOutboxTypes(driver)).toHaveLength(2);
      expect(await readProgress(driver)).toMatchObject({
        local_scroll_offset: 60,
        local_char_offset: 12,
        local_anchor_content_hash: null,
        updated_at_ms: 6_000,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('resetReaderProgress 与跳过路径', () => {
  it('resetReaderProgress 同步清零 local_scroll_offset / local_char_offset / local_anchor_content_hash', async () => {
    const driver = await openFixture();
    try {
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 2,
        paragraphIndex: 3,
        localScrollOffset: 640,
        localCharOffset: 321,
        localAnchorContentHash: 'hash-reset',
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      const reset = await resetReaderProgress(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        nowMs: 5_000,
      });
      expect(reset.resetEpoch).toBe(1);
      expect(await readProgress(driver)).toMatchObject({
        reset_epoch: 1,
        furthest_chapter_index: 0,
        furthest_paragraph_index: 0,
        resume_chapter_index: 0,
        resume_paragraph_index: 0,
        local_scroll_offset: 0,
        local_char_offset: 0,
        local_anchor_content_hash: null,
        updated_at_ms: 5_000,
      });
      const types = await readOutboxTypes(driver);
      expect(types[types.length - 2]).toBe('reading_progress_reset');
      expect(types[types.length - 1]).toBe('reading_progress_resume');
    } finally {
      await driver.close();
    }
  });

  it('evidence_preview 与旧 resetEpoch 跳过：返回当前完整状态（含新字段）且不写库、不发事件', async () => {
    const driver = await openFixture();
    try {
      await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 1,
        paragraphIndex: 2,
        localScrollOffset: 99,
        localCharOffset: 321,
        localAnchorContentHash: 'current-hash',
        localDate: LOCAL_DATE,
        nowMs: 1_000,
      });
      const beforeRow = await readProgress(driver);
      const outboxBefore = await readOutboxTypes(driver);

      const preview = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 2,
        paragraphIndex: 5,
        localScrollOffset: 500,
        localCharOffset: 999,
        localAnchorContentHash: 'preview-hash',
        localDate: LOCAL_DATE,
        mode: 'evidence_preview',
        nowMs: 2_000,
      });
      expect(preview.applied).toBe(false);
      expect(preview.localScrollOffset).toBe(99);
      expect(preview.localCharOffset).toBe(321);
      expect(preview.localAnchorContentHash).toBe('current-hash');
      expect(preview.queuedResume).toBe(false);
      expect(preview.queuedFurthest).toBe(false);
      expect(await readProgress(driver)).toEqual(beforeRow);
      expect(await readOutboxTypes(driver)).toEqual(outboxBefore);

      // reset 之后用旧 epoch 写入：整笔跳过并返回新轮次默认本机锚点。
      await resetReaderProgress(driver, {
        bookId: BOOK_ID,
        localDate: LOCAL_DATE,
        nowMs: 5_000,
      });
      const afterReset = await readProgress(driver);
      const outboxAfterReset = await readOutboxTypes(driver);

      const stale = await saveReaderProgress(driver, {
        bookId: BOOK_ID,
        chapterIndex: 2,
        paragraphIndex: 1,
        localScrollOffset: 777,
        localCharOffset: 666,
        localAnchorContentHash: 'stale-hash',
        localDate: LOCAL_DATE,
        resetEpoch: 0,
        nowMs: 6_000,
      });
      expect(stale.applied).toBe(false);
      expect(stale.resetEpoch).toBe(1);
      expect(stale.localScrollOffset).toBe(0);
      expect(stale.localCharOffset).toBe(0);
      expect(stale.localAnchorContentHash).toBeNull();
      expect(stale.queuedResume).toBe(false);
      expect(stale.queuedFurthest).toBe(false);
      expect(await readProgress(driver)).toEqual(afterReset);
      expect(await readOutboxTypes(driver)).toEqual(outboxAfterReset);
    } finally {
      await driver.close();
    }
  });
});
