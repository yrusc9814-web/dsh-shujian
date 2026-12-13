/**
 * 本机元数据与阅读器偏好（VAN-239）。
 *
 * 重点：install id 持久且只生成一次；偏好默认值、钳制区间、幂等 upsert。
 */
import { describe, expect, it } from 'vitest';

import {
  APP_META_KEYS,
  clampReaderFontSize,
  DEFAULT_READER_PREFERENCES,
  ensureClientInstallId,
  ensureSyncCursorInitialized,
  getReaderPreferences,
  readAppMeta,
  readSyncCursor,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
  setReaderPreferences,
} from '../app-meta';
import { buildPackFixture } from './fixtures';
import { runLocalMigrations } from '../migrations';
import { upsertBookPack } from '../book-pack-store';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('ensureClientInstallId', () => {
  it('首次生成 v4 UUID，后续多次调用返回同一值', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const first = await ensureClientInstallId(driver);
      expect(first).toMatch(UUID_V4);
      expect(await ensureClientInstallId(driver)).toBe(first);
      expect(await ensureClientInstallId(driver)).toBe(first);
      expect(await readAppMeta(driver, APP_META_KEYS.clientInstallId)).toBe(first);
    } finally {
      await driver.close();
    }
  });

  it('已有合法值时绝不覆盖', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, 'preexisting-install-id', 1)`,
        [APP_META_KEYS.clientInstallId],
      );
      expect(await ensureClientInstallId(driver)).toBe('preexisting-install-id');
    } finally {
      await driver.close();
    }
  });

  it('空字符串值时视为缺失并重新生成', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, '   ', 1)`,
        [APP_META_KEYS.clientInstallId],
      );
      const generated = await ensureClientInstallId(driver);
      expect(generated).toMatch(UUID_V4);
      expect(await ensureClientInstallId(driver)).toBe(generated);
    } finally {
      await driver.close();
    }
  });
});

describe('ensureSyncCursorInitialized', () => {
  it('幂等初始化 sync_cursor (id = 1, last_server_seq = 0)', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await ensureSyncCursorInitialized(driver);
      expect(await readSyncCursor(driver)).toBe(0);
      // 已有进度时重复调用不能把游标清零。
      await driver.run('UPDATE sync_cursor SET last_server_seq = 42 WHERE id = 1');
      await ensureSyncCursorInitialized(driver);
      expect(await readSyncCursor(driver)).toBe(42);
      const rows = await driver.getAll<{ id: number }>('SELECT id FROM sync_cursor');
      expect(rows).toEqual([{ id: 1 }]);
    } finally {
      await driver.close();
    }
  });

  it('未初始化时读取游标安全返回 0', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await readSyncCursor(driver)).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('阅读器偏好', () => {
  it('默认 white / 17，非法或缺省值回落默认', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await getReaderPreferences(driver)).toEqual(DEFAULT_READER_PREFERENCES);
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, 'neon', 1)`,
        [APP_META_KEYS.readerPaperTheme],
      );
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, 'not-a-number', 1)`,
        [APP_META_KEYS.readerFontSize],
      );
      expect(await getReaderPreferences(driver)).toEqual(DEFAULT_READER_PREFERENCES);
    } finally {
      await driver.close();
    }
  });

  it('字号钳制为 14..28 的整数', async () => {
    expect(clampReaderFontSize(1)).toBe(READER_FONT_SIZE_MIN);
    expect(clampReaderFontSize(99)).toBe(READER_FONT_SIZE_MAX);
    expect(clampReaderFontSize(17.6)).toBe(18);
    expect(clampReaderFontSize(Number.NaN)).toBe(DEFAULT_READER_PREFERENCES.fontSize);
    expect(clampReaderFontSize(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_READER_PREFERENCES.fontSize,
    );
    expect(clampReaderFontSize('20')).toBe(DEFAULT_READER_PREFERENCES.fontSize);
  });

  it('setReaderPreferences 部分更新：只改字号不动纸色', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const first = await setReaderPreferences(driver, { paperTheme: 'night', fontSize: 21 });
      expect(first).toEqual({ paperTheme: 'night', fontSize: 21 });
      const second = await setReaderPreferences(driver, { fontSize: 99 });
      expect(second).toEqual({ paperTheme: 'night', fontSize: READER_FONT_SIZE_MAX });
      const third = await setReaderPreferences(driver, { paperTheme: 'warm' });
      expect(third).toEqual({ paperTheme: 'warm', fontSize: READER_FONT_SIZE_MAX });
      expect(await getReaderPreferences(driver)).toEqual(third);
      // 落库为文本整数。
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontSize)).toBe('28');
    } finally {
      await driver.close();
    }
  });

  it('非法纸色写入时回落到默认 white', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await setReaderPreferences(driver, { paperTheme: 'warm', fontSize: 20 });
      // @ts-expect-error 故意传入非法纸色验证运行时兜底。
      const next = await setReaderPreferences(driver, { paperTheme: 'neon' });
      expect(next.paperTheme).toBe('white');
      expect(next.fontSize).toBe(20);
    } finally {
      await driver.close();
    }
  });
});

describe('upsertBookPack 来源与计数', () => {
  it('首次导入写入 source_type / 章节 / 题 / 卡计数', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const result = await upsertBookPack(driver, buildPackFixture(), {
        sourceType: 'demo_pack',
        nowMs: 5_000,
      });
      expect(result.action).toBe('inserted');
      const book = await driver.getFirst<{
        source_type: string;
        chapter_count: number;
        question_count: number;
        card_count: number;
        imported_at_ms: number;
        updated_at_ms: number;
        kind: string;
        cover_hue: string;
        cover_motif: string;
      }>(
        `SELECT source_type, chapter_count, question_count, card_count,
                imported_at_ms, updated_at_ms, kind, cover_hue, cover_motif
           FROM books WHERE id = ?`,
        [result.bookId],
      );
      expect(book).toEqual({
        source_type: 'demo_pack',
        chapter_count: 2,
        question_count: 3,
        card_count: 1,
        imported_at_ms: 5_000,
        updated_at_ms: 5_000,
        kind: 'methodology',
        cover_hue: 'leaf',
        cover_motif: 'stacked_bars',
      });
      // 三题型分别落库到对应列。
      const rows = await driver.getAll<{
        type: string;
        options_json: string | null;
        correct_option_index: number | null;
        correct_boolean: number | null;
        rubric_json: string | null;
      }>(
        'SELECT type, options_json, correct_option_index, correct_boolean, rubric_json FROM questions ORDER BY sort_order',
      );
      expect(rows[0]).toMatchObject({
        type: 'single_choice',
        options_json: '["甲","乙"]',
        correct_option_index: 0,
        correct_boolean: null,
        rubric_json: null,
      });
      expect(rows[1]).toMatchObject({
        type: 'true_false',
        options_json: null,
        correct_option_index: null,
        correct_boolean: 0,
      });
      expect(rows[2]).toMatchObject({
        type: 'subjective',
        options_json: null,
        rubric_json: '["要点"]',
      });
      // 初始阅读进度幂等创建。
      const progress = await driver.getAll<{ book_id: string }>(
        'SELECT book_id FROM reading_progress',
      );
      expect(progress).toEqual([{ book_id: result.bookId }]);
    } finally {
      await driver.close();
    }
  });
});
