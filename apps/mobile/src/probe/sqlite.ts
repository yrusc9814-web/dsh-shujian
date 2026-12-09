/**
 * expo-sqlite WAL 探针：真机冷启后验证 SQLite 原生模块可用、
 * journal_mode 能切到 WAL、并能完成一次中文记录的建表 / 写入 / 读回。
 *
 * 只使用 expo-sqlite 的公开异步 API，不触碰业务数据库（探针库名
 * glint_probe.db，后续可随时删除）。
 */
import * as SQLite from 'expo-sqlite';

export const PROBE_DB_NAME = 'glint_probe.db';

const PROBE_TABLE = 'probe_notes';
const PROBE_ID = 'm0-4-wal';
const PROBE_BODY = '白泽书坊 · 墨滴探针：中文写入已通过 WAL 落盘并读回。';

export interface SqliteProbeResult {
  readonly ok: boolean;
  /** PRAGMA journal_mode 读回值（期望 wal）。 */
  readonly journalMode: string;
  /** 读回的中文正文。 */
  readonly readBackBody: string | null;
  /** 写入 → 读回的往返耗时（ms）。 */
  readonly roundTripMs: number;
  /** 探针数据库在设备上的绝对路径。 */
  readonly databasePath: string;
  /** 失败原因（成功时为 null）。 */
  readonly error: string | null;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

/**
 * 打开探针库 → PRAGMA journal_mode = WAL → 建表 → upsert 中文行 →
 * 读回校验 → 返回实测结果。任何一步失败都收敛为 ok:false，不向上抛，
 * 让首页自检卡片可以稳定展示失败原因而不是整页崩溃。
 */
export async function runSqliteWalProbe(): Promise<SqliteProbeResult> {
  const startedAt = Date.now();
  let db: SQLite.SQLiteDatabase | null = null;
  try {
    db = await SQLite.openDatabaseAsync(PROBE_DB_NAME);

    // journal_mode 的返回值来自 PRAGMA 查询本身；execAsync 不返回行，
    // 因此这里用 getFirstAsync 明确取回实际生效的模式。
    const journalRow = await db.getFirstAsync<{ journal_mode: string }>(
      'PRAGMA journal_mode = WAL;',
    );
    const journalMode = (journalRow?.journal_mode ?? '').toLowerCase();

    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (
        id TEXT PRIMARY KEY NOT NULL,
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    await db.runAsync(
      `INSERT INTO ${PROBE_TABLE} (id, body, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at;`,
      PROBE_ID,
      PROBE_BODY,
      Date.now(),
    );

    const row = await db.getFirstAsync<{ body: string }>(
      `SELECT body FROM ${PROBE_TABLE} WHERE id = ?;`,
      PROBE_ID,
    );

    const readBackBody = row?.body ?? null;
    const ok = journalMode === 'wal' && readBackBody === PROBE_BODY;

    return {
      ok,
      journalMode,
      readBackBody,
      roundTripMs: Date.now() - startedAt,
      databasePath: db.databasePath,
      error: ok ? null : 'WAL 模式或中文读回校验未通过',
    };
  } catch (error) {
    return {
      ok: false,
      journalMode: 'unknown',
      readBackBody: null,
      roundTripMs: Date.now() - startedAt,
      databasePath: '',
      error: describeError(error),
    };
  } finally {
    if (db !== null) {
      try {
        await db.closeAsync();
      } catch {
        // 关闭失败不影响探针结论。
      }
    }
  }
}
