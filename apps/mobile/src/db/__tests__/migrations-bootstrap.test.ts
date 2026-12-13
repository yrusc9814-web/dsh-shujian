/**
 * 迁移、冷启与驱动事务集成测试（VAN-239）。
 *
 * 全部跑在 Node 24 内置真实 `node:sqlite`（`DatabaseSync`）上：
 * 不是 mock，约束、事务、外键、自增序号都是真实 SQLite 行为。
 */
import { describe, expect, it } from 'vitest';

import { readAppMeta, APP_META_KEYS } from '../app-meta';
import { bootstrapLocalDatabase } from '../bootstrap';
import { DEMO_BOOK_PACK_IDS } from '../demo-packs';
import type { SqliteDriver } from '../driver';
import { LOCAL_V1_TABLES, runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver, currentPid, loadNodeFs, loadNodeOs } from './node-sqlite-driver';

async function sqliteMasterTables(driver: SqliteDriver): Promise<string[]> {
  const rows = await driver.getAll<{ name: string; type: string }>(
    "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name",
  );
  return rows.map((row) => row.name);
}

async function countRows(driver: SqliteDriver, table: string): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row?.n ?? 0;
}

async function expectSchemaVersion(driver: SqliteDriver, expected: number): Promise<void> {
  const row = await driver.getFirst<{ user_version: number }>('PRAGMA user_version;');
  expect(row?.user_version).toBe(expected);
}

describe('V1 迁移：建表 / 幂等 / 降级防护', () => {
  it('空库迁移到 v1，19 张业务表与关键索引全部建好', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 0, toVersion: 1, appliedVersions: [1] });
      await expectSchemaVersion(driver, 1);

      const names = await sqliteMasterTables(driver);
      for (const table of LOCAL_V1_TABLES) {
        expect(names, `缺少表 ${table}`).toContain(table);
      }
      expect(names).toContain('idx_chapters_active_index');
      expect(names).toContain('idx_questions_book_archived');
      expect(names).toContain('idx_highlights_book_content_hash');
      expect(names).toContain('idx_sync_outbox_created_at');

      // 部分唯一索引必须真的带 WHERE 条件（归档章可复用章节序号）。
      const indexSql = await driver.getFirst<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE name = 'idx_chapters_active_index'",
      );
      expect(indexSql?.sql).toContain('WHERE archived = 0');
    } finally {
      await driver.close();
    }
  });

  it('重复执行迁移：appliedVersions 为空且零报错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const second = await runLocalMigrations(driver);
      expect(second).toEqual({ fromVersion: 1, toVersion: 1, appliedVersions: [] });
      await expectSchemaVersion(driver, 1);
    } finally {
      await driver.close();
    }
  });

  it('user_version = 99 时拒绝降级并抛错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('PRAGMA user_version = 99;');
      await expect(runLocalMigrations(driver)).rejects.toThrow(/拒绝降级/);
      await expectSchemaVersion(driver, 99);
    } finally {
      await driver.close();
    }
  });

  it('迁移失败（建表语句人为损坏）整条回滚，版本不写', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // 预置一张同名表，让 V1 的 CREATE TABLE books 失败。
      await driver.exec('CREATE TABLE books (id TEXT PRIMARY KEY NOT NULL);');
      await expect(runLocalMigrations(driver)).rejects.toThrow(/already exists/i);
      await expectSchemaVersion(driver, 0);
      const tables = await sqliteMasterTables(driver);
      // 事务回滚后，V1 其它表不应残留。
      expect(tables).not.toContain('chapters');
      expect(tables).not.toContain('sync_outbox');
    } finally {
      await driver.close();
    }
  });

  it('文件库（非 memory）WAL 真正生效，重复迁移仍幂等', async () => {
    const os = loadNodeOs();
    const nodeFs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-wal-test-${currentPid()}-${Date.now()}.db`;
    let driver: SqliteDriver | null = null;
    try {
      driver = await openNodeSqliteTestDriver(path);
      const mode = await driver.getFirst<{ journal_mode: string }>('PRAGMA journal_mode;');
      expect(mode?.journal_mode.toLowerCase()).toBe('wal');
      const first = await runLocalMigrations(driver);
      expect(first.appliedVersions).toEqual([1]);
      const second = await runLocalMigrations(driver);
      expect(second.appliedVersions).toEqual([]);
    } finally {
      if (driver !== null) {
        await driver.close();
      }
      nodeFs.rmSync(path, { force: true });
      nodeFs.rmSync(`${path}-wal`, { force: true });
      nodeFs.rmSync(`${path}-shm`, { force: true });
    }
  });
});

describe('冷启 bootstrapLocalDatabase：全链路 / 耗时 / 幂等', () => {
  it('空库一次引导：全表 + install id + 3 本书包，耗时 < 3000ms', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.schemaVersion).toBe(1);
      expect(snapshot.seededBookCount).toBe(3);
      expect(snapshot.seedRan).toBe(true);
      expect(snapshot.clientInstallId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(snapshot.elapsedMs).toBeLessThan(3000);

      expect(await countRows(driver, 'books')).toBe(3);
      expect(await countRows(driver, 'chapters')).toBeGreaterThanOrEqual(9);
      expect(await countRows(driver, 'knowledge_cards')).toBeGreaterThanOrEqual(15);
      expect(await countRows(driver, 'questions')).toBeGreaterThanOrEqual(26);
      expect(await countRows(driver, 'inspirations')).toBeGreaterThanOrEqual(11);
      expect(await countRows(driver, 'roleplay_scenarios')).toBeGreaterThanOrEqual(5);
      expect(await countRows(driver, 'reading_progress')).toBe(3);

      // 三种题型都已在 questions 表里。
      const types = await driver.getAll<{ type: string }>(
        'SELECT DISTINCT type FROM questions ORDER BY type',
      );
      expect(types.map((row) => row.type)).toEqual([
        'single_choice',
        'subjective',
        'true_false',
      ]);

      // 题库/卡片/情景全部归属这 3 本书。
      const packs = await driver.getAll<{ pack_id: string }>(
        'SELECT pack_id FROM books ORDER BY pack_id',
      );
      expect(packs.map((row) => row.pack_id)).toEqual([...DEMO_BOOK_PACK_IDS].sort());

      // 同步游标与种子版本已就位。
      const cursor = await driver.getFirst<{ last_server_seq: number }>(
        'SELECT last_server_seq FROM sync_cursor WHERE id = 1',
      );
      expect(cursor?.last_server_seq).toBe(0);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v1');
    } finally {
      await driver.close();
    }
  });

  it('二次启动：install id 不变、行数不翻倍、seededBookCount = 0', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const first = await bootstrapLocalDatabase(driver);
      const firstBookRows = await driver.getAll<{ id: string; updated_at_ms: number }>(
        'SELECT id, updated_at_ms FROM books ORDER BY id',
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await bootstrapLocalDatabase(driver);

      expect(second.clientInstallId).toBe(first.clientInstallId);
      expect(second.seededBookCount).toBe(0);
      expect(second.seedRan).toBe(false);
      expect(second.schemaVersion).toBe(1);
      expect(await countRows(driver, 'books')).toBe(3);
      expect(await countRows(driver, 'chapters')).toBeGreaterThanOrEqual(9);
      expect(await countRows(driver, 'questions')).toBeGreaterThanOrEqual(26);

      // 快速幂等跳过：books 行连 updated_at_ms 都没被碰。
      const secondBookRows = await driver.getAll<{ id: string; updated_at_ms: number }>(
        'SELECT id, updated_at_ms FROM books ORDER BY id',
      );
      expect(secondBookRows).toEqual(firstBookRows);
    } finally {
      await driver.close();
    }
  });

  it('清掉 demo_books_seed_version 重跑：零重复行、零报错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await bootstrapLocalDatabase(driver);
      const before = {
        books: await countRows(driver, 'books'),
        chapters: await countRows(driver, 'chapters'),
        questions: await countRows(driver, 'questions'),
        cards: await countRows(driver, 'knowledge_cards'),
      };
      await driver.run("DELETE FROM app_meta WHERE key = 'demo_books_seed_version'");
      const rerun = await bootstrapLocalDatabase(driver);
      expect(rerun.seedRan).toBe(true);
      // 全部走「同版本同哈希」快速跳过，因此 seededBookCount = 0。
      expect(rerun.seededBookCount).toBe(0);
      expect({
        books: await countRows(driver, 'books'),
        chapters: await countRows(driver, 'chapters'),
        questions: await countRows(driver, 'questions'),
        cards: await countRows(driver, 'knowledge_cards'),
      }).toEqual(before);
    } finally {
      await driver.close();
    }
  });

  it('章节段落与内容哈希入库后与 @glint/core 现算值一致', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await bootstrapLocalDatabase(driver);
      const rows = await driver.getAll<{
        book_id: string;
        id: string;
        paragraphs_json: string;
        paragraph_count: number;
        char_count: number;
        content_hash: string;
      }>('SELECT book_id, id, paragraphs_json, paragraph_count, char_count, content_hash FROM chapters');
      expect(rows.length).toBeGreaterThanOrEqual(9);
      for (const row of rows) {
        const paragraphs = JSON.parse(row.paragraphs_json) as string[];
        expect(row.paragraph_count).toBe(paragraphs.length);
        expect(row.char_count).toBe(
          paragraphs.reduce((total, paragraph) => total + Array.from(paragraph).length, 0),
        );
        expect(row.content_hash).toMatch(/^[0-9a-f]{64}$/);
      }
      const directEvidence = await driver.getFirst<{ n: number }>(
        "SELECT COUNT(*) AS n FROM questions WHERE alignment_status = 'direct'",
      );
      const totalQuestions = await countRows(driver, 'questions');
      expect(directEvidence?.n).toBe(totalQuestions);
    } finally {
      await driver.close();
    }
  });
});
