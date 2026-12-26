/**
 * SQLite Schema V4 迁移单测（VAN-320-3A）。
 *
 * 覆盖：V3 老库无损升级 / 新列默认值 / 空库直达 V4 / 幂等重跑 / 降级拒绝。
 * 全部跑在 Node 24 内置真实 `node:sqlite`（`DatabaseSync`）上。
 */
import { describe, expect, it } from 'vitest';
import { runSqliteMigrations } from '@glint/core';

import type { SqliteDriver } from '../driver';
import {
  createSqliteMigrationAdapter,
  LOCAL_SQLITE_MIGRATIONS,
  LOCAL_SQLITE_SCHEMA_VERSION,
  runLocalMigrations,
} from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

async function expectSchemaVersion(driver: SqliteDriver, expected: number): Promise<void> {
  const row = await driver.getFirst<{ user_version: number }>('PRAGMA user_version;');
  expect(row?.user_version).toBe(expected);
}

async function tableColumns(
  driver: SqliteDriver,
  table: string,
): Promise<Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>> {
  return driver.getAll<{
    readonly name: string;
    readonly type: string;
    readonly notnull: number;
    readonly dflt_value: string | null;
  }>(`PRAGMA table_info(${table});`);
}

describe('Schema V4 迁移（reader local char anchor）', () => {
  it('V3 老库无损升级到 V4：user_version=4，老进度数据保留，新列默认 0 / NULL', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // 模拟真实 V3 老库。
      await runSqliteMigrations(
        createSqliteMigrationAdapter(driver),
        LOCAL_SQLITE_MIGRATIONS.filter((migration) => migration.version <= 3),
      );
      await expectSchemaVersion(driver, 3);
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
         VALUES ('legacy-book', 'txt', 'literary', '老库书', '作者', 0, 1, 1)`,
      );
      await driver.run(
        `INSERT INTO reading_progress (
           book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
           furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
           resume_paragraph_index, local_scroll_offset, updated_at_ms
         ) VALUES ('legacy-book', 2, 2, 4, 9, 2, 3, 5, 321.5, 1000)`,
      );

      const upgraded = await runLocalMigrations(driver);
      expect(upgraded).toEqual({ fromVersion: 3, toVersion: 4, appliedVersions: [4] });
      await expectSchemaVersion(driver, 4);
      expect(LOCAL_SQLITE_SCHEMA_VERSION).toBe(4);

      const columns = await tableColumns(driver, 'reading_progress');
      const charOffset = columns.find((column) => column.name === 'local_char_offset');
      const contentHash = columns.find((column) => column.name === 'local_anchor_content_hash');
      expect(charOffset).toMatchObject({ type: 'INTEGER', notnull: 1 });
      expect(charOffset?.dflt_value).toBe('0');
      expect(contentHash).toMatchObject({ type: 'TEXT', notnull: 0 });
      expect(contentHash?.dflt_value ?? null).toBeNull();

      const row = await driver.getFirst<{
        readonly reset_epoch: number;
        readonly furthest_chapter_index: number;
        readonly furthest_paragraph_index: number;
        readonly resume_chapter_index: number;
        readonly resume_paragraph_index: number;
        readonly local_scroll_offset: number;
        readonly local_char_offset: number;
        readonly local_anchor_content_hash: string | null;
        readonly updated_at_ms: number;
      }>(
        `SELECT reset_epoch, furthest_chapter_index, furthest_paragraph_index,
                resume_chapter_index, resume_paragraph_index, local_scroll_offset,
                local_char_offset, local_anchor_content_hash, updated_at_ms
           FROM reading_progress WHERE book_id = 'legacy-book'`,
      );
      expect(row).toEqual({
        reset_epoch: 2,
        furthest_chapter_index: 4,
        furthest_paragraph_index: 9,
        resume_chapter_index: 3,
        resume_paragraph_index: 5,
        local_scroll_offset: 321.5,
        local_char_offset: 0,
        local_anchor_content_hash: null,
        updated_at_ms: 1000,
      });

      // 新列可正常读写（升级后不是只读兜底列）。
      await driver.run(
        `UPDATE reading_progress
            SET local_char_offset = 456, local_anchor_content_hash = 'legacy-hash'
          WHERE book_id = 'legacy-book'`,
      );
      const updated = await driver.getFirst<{
        readonly local_char_offset: number;
        readonly local_anchor_content_hash: string | null;
      }>(
        `SELECT local_char_offset, local_anchor_content_hash
           FROM reading_progress WHERE book_id = 'legacy-book'`,
      );
      expect(updated).toEqual({ local_char_offset: 456, local_anchor_content_hash: 'legacy-hash' });
    } finally {
      await driver.close();
    }
  });

  it('空库直接迁移到 V4：依次应用 [1, 2, 3, 4]，新行默认 0 / NULL', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 0, toVersion: 4, appliedVersions: [1, 2, 3, 4] });
      await expectSchemaVersion(driver, 4);

      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
         VALUES ('fresh-book', 'txt', 'literary', '新书', '作者', 0, 1, 1)`,
      );
      await driver.run(
        `INSERT INTO reading_progress (book_id, updated_at_ms) VALUES ('fresh-book', 50)`,
      );
      const row = await driver.getFirst<{
        readonly local_scroll_offset: number;
        readonly local_char_offset: number;
        readonly local_anchor_content_hash: string | null;
        readonly updated_at_ms: number;
      }>(
        `SELECT local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms
           FROM reading_progress WHERE book_id = 'fresh-book'`,
      );
      expect(row).toEqual({
        local_scroll_offset: 0,
        local_char_offset: 0,
        local_anchor_content_hash: null,
        updated_at_ms: 50,
      });
    } finally {
      await driver.close();
    }
  });

  it('重复执行迁移幂等：appliedVersions 为空且版本保持 4', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const second = await runLocalMigrations(driver);
      expect(second).toEqual({ fromVersion: 4, toVersion: 4, appliedVersions: [] });
      await expectSchemaVersion(driver, 4);
    } finally {
      await driver.close();
    }
  });

  it('高版本库拒绝降级：user_version = 5 时抛错且不降版本', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('PRAGMA user_version = 5;');
      await expect(runLocalMigrations(driver)).rejects.toThrow(/拒绝降级/);
      await expectSchemaVersion(driver, 5);
    } finally {
      await driver.close();
    }
  });
});
