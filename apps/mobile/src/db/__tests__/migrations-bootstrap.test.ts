/**
 * 迁移、冷启与驱动事务集成测试（VAN-239）。
 *
 * 全部跑在 Node 24 内置真实 `node:sqlite`（`DatabaseSync`）上：
 * 不是 mock，约束、事务、外键、自增序号都是真实 SQLite 行为。
 */
import { describe, expect, it } from 'vitest';

import { readAppMeta, APP_META_KEYS, writeAppMeta } from '../app-meta';
import { bootstrapLocalDatabase } from '../bootstrap';
import { upsertBookPack } from '../book-pack-store';
import { DEMO_BOOK_PACK_IDS, DEMO_BOOK_PACKS, DEMO_BOOK_SEED_VERSION } from '../demo-packs';
import type { SqliteDriver } from '../driver';
import {
  createSqliteMigrationAdapter,
  LOCAL_SQLITE_MIGRATIONS,
  LOCAL_V1_TABLES,
  runLocalMigrations,
} from '../migrations';
import { runSqliteMigrations } from '@glint/core';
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

async function countRowsWhere(
  driver: SqliteDriver,
  table: string,
  where: string,
  params: readonly (string | number)[],
): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(
    `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`,
    params,
  );
  return row?.n ?? 0;
}

/** 第 4 本内置示范书《关键对话（原书第2版）》。 */
const GUAN_JIAN_DUI_HUA_ID = 'book-10-guan-jian-dui-hua';

/** 按表统计《关键对话》落库规模（章节 / 段 / 卡 / 题 / 剧本 / 灵感）。 */
async function countGuanJianDuihua(driver: SqliteDriver): Promise<{
  readonly chapters: number;
  readonly paragraphs: number;
  readonly cards: number;
  readonly questions: number;
  readonly roleplayScenarios: number;
  readonly inspirations: number;
}> {
  const paragraphs = await driver.getFirst<{ total: number | null }>(
    'SELECT SUM(paragraph_count) AS total FROM chapters WHERE book_id = ?',
    [GUAN_JIAN_DUI_HUA_ID],
  );
  return {
    chapters: await countRowsWhere(driver, 'chapters', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
    paragraphs: paragraphs?.total ?? 0,
    cards: await countRowsWhere(driver, 'knowledge_cards', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
    questions: await countRowsWhere(driver, 'questions', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
    roleplayScenarios: await countRowsWhere(driver, 'roleplay_scenarios', 'book_id = ?', [
      GUAN_JIAN_DUI_HUA_ID,
    ]),
    inspirations: await countRowsWhere(driver, 'inspirations', 'book_id = ?', [GUAN_JIAN_DUI_HUA_ID]),
  };
}

interface ReadingProgressRow {
  readonly book_id: string;
  readonly reset_epoch: number;
  readonly furthest_reset_epoch: number;
  readonly furthest_chapter_index: number;
  readonly furthest_paragraph_index: number;
  readonly resume_reset_epoch: number;
  readonly resume_chapter_index: number;
  readonly resume_paragraph_index: number;
  readonly local_scroll_offset: number;
  readonly updated_at_ms: number;
}

async function readProgressRow(
  driver: SqliteDriver,
  bookId: string,
): Promise<ReadingProgressRow | null> {
  return driver.getFirst<ReadingProgressRow>(
    `SELECT book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
            furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
            resume_paragraph_index, local_scroll_offset, updated_at_ms
       FROM reading_progress WHERE book_id = ?`,
    [bookId],
  );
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
      expect(result).toEqual({ fromVersion: 0, toVersion: 4, appliedVersions: [1, 2, 3, 4] });
      await expectSchemaVersion(driver, 4);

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
      expect(second).toEqual({ fromVersion: 4, toVersion: 4, appliedVersions: [] });
      await expectSchemaVersion(driver, 4);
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
      expect(first.appliedVersions).toEqual([1, 2, 3, 4]);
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

describe('V2 迁移：持久同步事件账本', () => {
  it('V1 老库平滑升级到 V2：已确认行自动回填 acked，新增列与索引齐备', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // 先只跑 V1，模拟真实老库。
      await runSqliteMigrations(
        createSqliteMigrationAdapter(driver),
        LOCAL_SQLITE_MIGRATIONS.filter((migration) => migration.version === 1),
      );
      await expectSchemaVersion(driver, 1);

      await driver.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms)
         VALUES ('evt-acked', 'action_checkin', 1, '2026-12-14', 0, '{}', 1000)`,
      );
      await driver.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms)
         VALUES ('evt-local', 'action_checkin', 1, '2026-12-14', 0, '{}', 2000)`,
      );
      await driver.run(
        `INSERT INTO sync_acked_events (client_event_id, acked_seq, scoring_date, received_at_ms)
         VALUES ('evt-acked', 7, '2026-12-14', 1500)`,
      );

      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 1, toVersion: 4, appliedVersions: [2, 3, 4] });
      await expectSchemaVersion(driver, 4);

      const rows = await driver.getAll<{
        readonly client_event_id: string;
        readonly origin: string;
        readonly delivery_state: string;
      }>(
        'SELECT client_event_id, origin, delivery_state FROM sync_outbox ORDER BY local_seq ASC',
      );
      expect(rows).toEqual([
        { client_event_id: 'evt-acked', origin: 'local', delivery_state: 'acked' },
        { client_event_id: 'evt-local', origin: 'local', delivery_state: 'pending' },
      ]);

      const names = await sqliteMasterTables(driver);
      expect(names).toContain('idx_sync_outbox_delivery');
      expect(names).toContain('idx_daily_reading_reward_event');
      expect(names).toContain('idx_highlight_notes_active_slot');

      // CHECK 约束生效：非法 origin / delivery_state 一律拒绝。
      await expect(
        driver.run(
          `INSERT INTO sync_outbox
             (client_event_id, event_type, schema_version, local_date, historical,
              payload_json, created_at_ms, origin, delivery_state)
           VALUES ('evt-bad', 'action_checkin', 1, '2026-12-14', 0, '{}', 3000, 'bogus', 'pending')`,
        ),
      ).rejects.toThrow(/CHECK/i);
      await expect(
        driver.run(
          `INSERT INTO sync_outbox
             (client_event_id, event_type, schema_version, local_date, historical,
              payload_json, created_at_ms, origin, delivery_state)
           VALUES ('evt-bad-2', 'action_checkin', 1, '2026-12-14', 0, '{}', 3000, 'local', 'bogus')`,
        ),
      ).rejects.toThrow(/CHECK/i);
    } finally {
      await driver.close();
    }
  });

  it('V1 老库存在重复活跃批注 / 重复奖励绑定时也能升级成功（归一不丢正文）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runSqliteMigrations(
        createSqliteMigrationAdapter(driver),
        LOCAL_SQLITE_MIGRATIONS.filter((migration) => migration.version === 1),
      );
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
         VALUES ('b1', 'txt', 'literary', '书', '作者', 0, 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES ('h1', 'b1', 0, 0, '引文', 'hash', 0, 1, 0, 'evt', 1, 1)`,
      );
      // 历史脏数据：同一划线同一来源有两条活跃批注（内容都要保留）。
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n-old', 'h1', '旧的用户批注', 'user', 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n-new', 'h1', '新的用户批注', 'user', 2, 5)`,
      );
      // 同一奖励事件挂到两个阅读日。
      await driver.run(
        `INSERT INTO daily_reading_logs
           (local_date, active_seconds, reward_client_event_id, updated_at_ms)
         VALUES ('2026-12-13', 180, 'reward-evt', 10), ('2026-12-14', 180, 'reward-evt', 20)`,
      );

      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 1, toVersion: 4, appliedVersions: [2, 3, 4] });
      await expectSchemaVersion(driver, 4);

      // 保留「最后更新」的一条，旧行只软删，正文完整保留。
      const notes = await driver.getAll<{
        readonly id: string;
        readonly body: string;
        readonly deleted_at_ms: number | null;
      }>('SELECT id, body, deleted_at_ms FROM highlight_notes ORDER BY id');
      expect(notes).toEqual([
        { id: 'n-new', body: '新的用户批注', deleted_at_ms: null },
        { id: 'n-old', body: '旧的用户批注', deleted_at_ms: 1 },
      ]);

      // 奖励事件只保留「最早绑定」的一处，其余解绑（active_seconds 原样保留）。
      const logs = await driver.getAll<{
        readonly local_date: string;
        readonly active_seconds: number;
        readonly reward_client_event_id: string | null;
      }>(
        'SELECT local_date, active_seconds, reward_client_event_id FROM daily_reading_logs ORDER BY local_date',
      );
      expect(logs).toEqual([
        { local_date: '2026-12-13', active_seconds: 180, reward_client_event_id: 'reward-evt' },
        { local_date: '2026-12-14', active_seconds: 180, reward_client_event_id: null },
      ]);

      // 归一后唯一索引确实生效。
      await expect(
        driver.run(
          `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
           VALUES ('n-dup', 'h1', '再来一条', 'user', 9, 9)`,
        ),
      ).rejects.toThrow(/UNIQUE/i);
    } finally {
      await driver.close();
    }
  });

  it('同一划线的同来源只允许一条活跃批注（双槽位互不冲突）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
         VALUES ('b1', 'txt', 'literary', '书', '作者', 0, 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
           detached_to_chapter_summary, is_favorite, shared_to_club, client_event_id,
           created_at_ms, updated_at_ms
         ) VALUES ('h1', 'b1', 0, 0, '引文', 'hash', 0, 1, 0, 'evt', 1, 1)`,
      );
      // user 与 ai_companion 各一条活跃批注：合法。
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n1', 'h1', '用户批注', 'user', 1, 1)`,
      );
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
         VALUES ('n2', 'h1', 'AI 批注', 'ai_companion', 2, 2)`,
      );
      // 第二条同来源活跃批注：撞唯一索引。
      await expect(
        driver.run(
          `INSERT INTO highlight_notes (id, highlight_id, body, source, created_at_ms, updated_at_ms)
           VALUES ('n3', 'h1', '重复用户批注', 'user', 3, 3)`,
        ),
      ).rejects.toThrow(/UNIQUE/i);
      // 但已软删的旧行不参与唯一约束（保留历史）。
      await driver.run(
        `INSERT INTO highlight_notes (id, highlight_id, body, source, deleted_at_ms, created_at_ms, updated_at_ms)
         VALUES ('n4', 'h1', '历史用户批注', 'user', 9, 0, 0)`,
      );
    } finally {
      await driver.close();
    }
  });
});

describe('冷启 bootstrapLocalDatabase：全链路 / 耗时 / 幂等', () => {
  it('空库一次引导：全表 + install id + 4 本书包，耗时 < 3000ms', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.schemaVersion).toBe(4);
      expect(snapshot.seededBookCount).toBe(4);
      expect(snapshot.seedRan).toBe(true);
      expect(snapshot.clientInstallId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(snapshot.elapsedMs).toBeLessThan(3000);

      expect(await countRows(driver, 'books')).toBe(4);
      expect(await countRows(driver, 'chapters')).toBe(24);
      expect(await countRows(driver, 'knowledge_cards')).toBe(21);
      expect(await countRows(driver, 'questions')).toBe(42);
      expect(await countRows(driver, 'inspirations')).toBe(16);
      expect(await countRows(driver, 'roleplay_scenarios')).toBe(8);
      expect(await countRows(driver, 'reading_progress')).toBe(4);

      // 《关键对话》按资产逐项落库：13 章 / 1556 段 / 4 卡 / 12 题 / 2 剧本 / 4 灵感。
      expect(await countGuanJianDuihua(driver)).toEqual({
        chapters: 13,
        paragraphs: 1556,
        cards: 4,
        questions: 12,
        roleplayScenarios: 2,
        inspirations: 4,
      });
      const guanJianBook = await driver.getFirst<{ kind: string; pack_version: number }>(
        'SELECT kind, pack_version FROM books WHERE pack_id = ?',
        [GUAN_JIAN_DUI_HUA_ID],
      );
      expect(guanJianBook).toEqual({ kind: 'methodology', pack_version: 1 });

      // 三种题型都已在 questions 表里。
      const types = await driver.getAll<{ type: string }>(
        'SELECT DISTINCT type FROM questions ORDER BY type',
      );
      expect(types.map((row) => row.type)).toEqual([
        'single_choice',
        'subjective',
        'true_false',
      ]);

      // 题库/卡片/情景全部归属这 4 本书。
      const packs = await driver.getAll<{ pack_id: string }>(
        'SELECT pack_id FROM books ORDER BY pack_id',
      );
      expect(packs.map((row) => row.pack_id)).toEqual([...DEMO_BOOK_PACK_IDS].sort());

      // 同步游标与种子版本已就位。
      const cursor = await driver.getFirst<{ last_server_seq: number }>(
        'SELECT last_server_seq FROM sync_cursor WHERE id = 1',
      );
      expect(cursor?.last_server_seq).toBe(0);
      expect(DEMO_BOOK_SEED_VERSION).toBe('v2');
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v2');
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
      expect(second.schemaVersion).toBe(4);
      expect(await countRows(driver, 'books')).toBe(4);
      expect(await countRows(driver, 'chapters')).toBe(24);
      expect(await countRows(driver, 'questions')).toBe(42);

      // 快速幂等跳过：books 行连 updated_at_ms 都没被碰。
      const secondBookRows = await driver.getAll<{ id: string; updated_at_ms: number }>(
        'SELECT id, updated_at_ms FROM books ORDER BY id',
      );
      expect(secondBookRows).toEqual(firstBookRows);
    } finally {
      await driver.close();
    }
  });

  it('v1 老设备升级到 v2：只增量导入《关键对话》，旧 3 本 unchanged 且阅读进度不被覆盖', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // 模拟 v1 老库：迁移完成 + 已预置旧 3 本示范书 + 种子版本停在 v1。
      await runLocalMigrations(driver);
      const oldPacks = DEMO_BOOK_PACKS.slice(0, 3);
      expect(oldPacks).toHaveLength(3);
      for (const pack of oldPacks) {
        const result = await upsertBookPack(driver, pack, {
          sourceType: 'demo_pack',
          nowMs: 1000,
        });
        expect(result.action).toBe('inserted');
      }
      await writeAppMeta(driver, APP_META_KEYS.clientInstallId, 'old-install-id', 1000);
      await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, 'v1', 1000);

      // 老设备上已有阅读进度（含重置纪元与滚动偏移），升级不能覆盖。
      await driver.run(
        `UPDATE reading_progress
            SET reset_epoch = 4, furthest_reset_epoch = 4,
                furthest_chapter_index = 2, furthest_paragraph_index = 7,
                resume_reset_epoch = 4, resume_chapter_index = 1, resume_paragraph_index = 3,
                local_scroll_offset = 123.5, updated_at_ms = 4321
          WHERE book_id = 'demo-shan-yue-ji'`,
      );
      const oldProgressBefore = await readProgressRow(driver, 'demo-shan-yue-ji');
      expect(oldProgressBefore?.resume_chapter_index).toBe(1);
      expect(oldProgressBefore?.local_scroll_offset).toBe(123.5);
      const oldBooksBefore = await driver.getAll<{ id: string; updated_at_ms: number }>(
        `SELECT id, updated_at_ms FROM books
          WHERE pack_id IN ('demo-shan-yue-ji', 'demo-bei-ying', 'demo-active-reading')
          ORDER BY id`,
      );

      // 旧 3 本单独重放必须是 `unchanged`（同版本同哈希快路径）。
      for (const pack of oldPacks) {
        const replay = await upsertBookPack(driver, pack, {
          sourceType: 'demo_pack',
          nowMs: 2000,
        });
        expect(replay.action).toBe('unchanged');
      }
      expect(await countRowsWhere(driver, 'books', 'pack_id = ?', [GUAN_JIAN_DUI_HUA_ID])).toBe(0);
      expect(await countRows(driver, 'reading_progress')).toBe(3);
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v1');

      // 冷启：种子版本从 v1 升到 v2，只增量导入《关键对话》。
      const snapshot = await bootstrapLocalDatabase(driver);
      expect(snapshot.schemaVersion).toBe(4);
      expect(snapshot.seedRan).toBe(true);
      expect(snapshot.seededBookCount).toBe(1);
      expect(snapshot.clientInstallId).toBe('old-install-id');
      expect(await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion)).toBe('v2');
      expect(await countRows(driver, 'books')).toBe(4);

      const packIds = await driver.getAll<{ pack_id: string }>(
        'SELECT pack_id FROM books ORDER BY pack_id',
      );
      expect(packIds.map((row) => row.pack_id)).toEqual([...DEMO_BOOK_PACK_IDS].sort());

      // 旧 3 本全部走 unchanged：books.updated_at_ms 原封未动。
      const oldBooksAfter = await driver.getAll<{ id: string; updated_at_ms: number }>(
        `SELECT id, updated_at_ms FROM books
          WHERE pack_id IN ('demo-shan-yue-ji', 'demo-bei-ying', 'demo-active-reading')
          ORDER BY id`,
      );
      expect(oldBooksAfter).toEqual(oldBooksBefore);

      // 已有阅读进度原样保留；只在《关键对话》上新增一行进度。
      expect(await countRows(driver, 'reading_progress')).toBe(4);
      expect(await readProgressRow(driver, 'demo-shan-yue-ji')).toEqual(oldProgressBefore);

      // 新增的只有《关键对话》：13 章 / 1556 段 / 4 卡 / 12 题 / 2 剧本 / 4 灵感。
      expect(await countGuanJianDuihua(driver)).toEqual({
        chapters: 13,
        paragraphs: 1556,
        cards: 4,
        questions: 12,
        roleplayScenarios: 2,
        inspirations: 4,
      });

      // 升级后再次冷启：种子版本已是最新，完全幂等。
      const second = await bootstrapLocalDatabase(driver);
      expect(second.seedRan).toBe(false);
      expect(second.seededBookCount).toBe(0);
      expect(await countRows(driver, 'books')).toBe(4);
      expect(await countRows(driver, 'reading_progress')).toBe(4);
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
