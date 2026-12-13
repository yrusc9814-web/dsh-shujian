/**
 * 真机 `expo-sqlite` 驱动（VAN-239）。
 *
 * 职责：
 * - 以异步 API 打开 `glint.db`（默认）；
 * - 打开后立即校验并固定三条 PRAGMA：
 *   `journal_mode = WAL` / `synchronous = NORMAL` / `foreign_keys = ON`；
 * - 把每次调用包装成 `SqliteRawConnection`，交给 `createSerializedDriver`
 *   合成串行事务（`BEGIN IMMEDIATE` + 嵌套 `SAVEPOINT`）。
 *
 * 不使用 `withExclusiveTransactionAsync`：它在部分版本下嵌套调用会死锁，
 * 自建单连接串行队列 + 手工事务语句在真机与 Node 测试中行为 100% 同构。
 */
import * as SQLite from 'expo-sqlite';

import type { SqliteBindValue, SqliteDriver } from './driver';
import { createSerializedDriver } from './serialized-driver';

/** 默认业务库文件名（探针库为 glint_probe.db，二者互不影响）。 */
export const GLINT_DB_NAME = 'glint.db';

function assertJournalMode(value: unknown): void {
  const mode = typeof value === 'string' ? value.toLowerCase() : '';
  if (mode !== 'wal') {
    throw new Error(`PRAGMA journal_mode 校验失败：期望 wal，实际 ${JSON.stringify(value)}`);
  }
}

/** 读取 PRAGMA 标量：expo-sqlite 返回首列键名为 PRAGMA 名。 */
async function readPragmaValue(db: SQLite.SQLiteDatabase, pragma: string): Promise<unknown> {
  const row = await db.getFirstAsync<Record<string, unknown>>(pragma);
  if (row === null) {
    return undefined;
  }
  const keys = Object.keys(row);
  return keys.length > 0 ? row[keys[0] as string] : undefined;
}

/**
 * 打开（或创建）业务库并返回串行化驱动。
 *
 * 失败时关闭已打开的连接，避免句柄泄漏把错误留到下一次启动。
 */
export async function openExpoSqliteDriver(dbName: string = GLINT_DB_NAME): Promise<SqliteDriver> {
  const db = await SQLite.openDatabaseAsync(dbName);
  try {
    // journal_mode 必须读取回值校验；其余两条设置型 PRAGMA 顺序执行即可。
    const journalRow = await db.getFirstAsync<{ journal_mode?: string }>('PRAGMA journal_mode = WAL;');
    assertJournalMode(journalRow?.journal_mode);
    await db.execAsync('PRAGMA synchronous = NORMAL;');
    await db.execAsync('PRAGMA foreign_keys = ON;');
    const foreignKeys = await readPragmaValue(db, 'PRAGMA foreign_keys;');
    if (Number(foreignKeys) !== 1) {
      throw new Error(`PRAGMA foreign_keys 校验失败：期望 1，实际 ${JSON.stringify(foreignKeys)}`);
    }

    return createSerializedDriver({
      async exec(sql: string): Promise<void> {
        await db.execAsync(sql);
      },
      async run(sql: string, params?: readonly SqliteBindValue[]) {
        const result =
          params === undefined
            ? await db.runAsync(sql)
            : await db.runAsync(sql, params as SqliteBindValue[]);
        return { changes: result.changes, lastInsertRowId: result.lastInsertRowId };
      },
      async getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null> {
        const row =
          params === undefined
            ? await db.getFirstAsync<T>(sql)
            : await db.getFirstAsync<T>(sql, params as SqliteBindValue[]);
        return row ?? null;
      },
      async getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]> {
        const rows =
          params === undefined
            ? await db.getAllAsync<T>(sql)
            : await db.getAllAsync<T>(sql, params as SqliteBindValue[]);
        return rows;
      },
      async close(): Promise<void> {
        await db.closeAsync();
      },
    });
  } catch (error) {
    try {
      await db.closeAsync();
    } catch {
      // 关闭失败不覆盖原始错误。
    }
    throw error;
  }
}
