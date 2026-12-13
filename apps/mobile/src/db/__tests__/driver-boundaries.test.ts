/**
 * 驱动边界与防御性分支（VAN-239）。
 *
 * 这些分支平时不会被业务走到，但都是「不该发生的事一旦发生」的安全网：
 * - 关闭后再用必须清晰报错，而不是静默丢写；
 * - 事务作用域守卫对 tx 的四个方法都生效；
 * - SQLite 返回 bigint / 非法值时快速失败；
 * - 无 CSPRNG 时 UUID 回退路径仍产出合法 v4；
 * - expo 驱动的 PRAGMA 校验与错误收敛。
 */
import { describe, expect, it, vi } from 'vitest';

import type { SqliteDriver, SqliteRawConnection } from '../driver';
import { SqliteTransactionScopeError } from '../driver';
import { createSerializedDriver } from '../serialized-driver';
import { SqliteMigrationAdapter } from '../migrations';
import { generateUuidV4 } from '../outbox';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('SerializedSqliteDriver 生命周期守卫', () => {
  it('关闭后所有入口都拒绝执行', async () => {
    const driver = await openNodeSqliteTestDriver();
    await driver.close();
    // 重复 close 幂等。
    await driver.close();
    await expect(driver.exec('SELECT 1')).rejects.toThrow(/已关闭/);
    await expect(driver.run('SELECT 1')).rejects.toThrow(/已关闭/);
    await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
    await expect(driver.getAll('SELECT 1')).rejects.toThrow(/已关闭/);
    await expect(driver.withTransaction(async () => 1)).rejects.toThrow(/已关闭/);
  });

  it('关闭时会等待队列中已提交的任务完成', async () => {
    const order: string[] = [];
    const pending = { release: null as (() => void) | null };
    const raw: SqliteRawConnection = {
      exec: async () => undefined,
      run: async () => {
        await new Promise<void>((resolve) => {
          pending.release = resolve;
        });
        order.push('run-finished');
        return { changes: 1, lastInsertRowId: 1 };
      },
      getFirst: async () => null,
      getAll: async () => [],
      close: async () => {
        order.push('closed');
      },
    };
    const driver = createSerializedDriver(raw);
    const pendingRun = driver.run('INSERT INTO t DEFAULT VALUES');
    const closePromise = driver.close();
    // 队列未排空时 close 不应关闭连接。
    await Promise.resolve();
    expect(order).toEqual([]);
    expect(pending.release).not.toBeNull();
    pending.release?.();
    await pendingRun;
    await closePromise;
    expect(order).toEqual(['run-finished', 'closed']);
  });

  it('事务已回滚后，tx 句柄立即失效（防止跨事务续写）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
      let captured: Parameters<Parameters<SqliteDriver['withTransaction']>[0]>[0] | null = null;
      await driver.withTransaction(async (tx) => {
        captured = tx;
        await tx.run('INSERT INTO t (id) VALUES (?)', [1]);
      });
      expect(captured).not.toBeNull();
      const staleTx = captured as unknown as Parameters<
        Parameters<SqliteDriver['withTransaction']>[0]
      >[0];
      await expect(staleTx.exec('SELECT 1')).rejects.toThrow(/事务进行中/);
      await expect(staleTx.run('SELECT 1')).rejects.toThrow(/事务进行中/);
      await expect(staleTx.getFirst('SELECT 1')).rejects.toThrow(/事务进行中/);
      await expect(staleTx.getAll('SELECT 1')).rejects.toThrow(/事务进行中/);
      // 新事务正常。
      const rows = await driver.getAll<{ id: number }>('SELECT id FROM t');
      expect(rows).toEqual([{ id: 1 }]);
    } finally {
      await driver.close();
    }
  });

  it('事务内四个顶层方法都抛 SqliteTransactionScopeError', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
      const methods = ['exec', 'run', 'getFirst', 'getAll'] as const;
      for (const method of methods) {
        const error = await driver
          .withTransaction(async () => {
            await driver[method]('SELECT 1');
            return null;
          })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(SqliteTransactionScopeError);
        expect((error as Error).message).toContain(`driver.${method}()`);
      }
      // 事务结束后驱动可正常使用。
      expect(await driver.getFirst('SELECT 1 AS one')).toEqual({ one: 1 });
    } finally {
      await driver.close();
    }
  });

  it('队列串行：前一个任务失败不阻断后续任务', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
      const failing = driver.run('INSERT INTO t (id) VALUES (?)', [1]).then(
        () => 'ok',
        () => 'failed',
      );
      const duplicate = driver.run('INSERT INTO t (id) VALUES (?)', [1]).then(
        () => 'ok',
        () => 'failed',
      );
      const next = driver.run('INSERT INTO t (id) VALUES (?)', [2]);
      expect(await failing).toBe('ok');
      expect(await duplicate).toBe('failed');
      await next;
      const rows = await driver.getAll<{ id: number }>('SELECT id FROM t ORDER BY id');
      expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    } finally {
      await driver.close();
    }
  });

  it('并发事务按队列串行执行，全部成功且不交错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('CREATE TABLE counter (value INTEGER NOT NULL)');
      await driver.run('INSERT INTO counter (value) VALUES (0)');
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          driver.withTransaction(async (tx) => {
            const row = await tx.getFirst<{ value: number }>('SELECT value FROM counter');
            // 人为让出事件循环：若事务不独占，这里必然读到过期值。
            await Promise.resolve();
            await tx.run('UPDATE counter SET value = ?', [(row?.value ?? 0) + 1]);
            expect(index).toBeLessThan(20);
          }),
        ),
      );
      const row = await driver.getFirst<{ value: number }>('SELECT value FROM counter');
      expect(row?.value).toBe(20);
    } finally {
      await driver.close();
    }
  });

  it('COMMIT 失败时也清空事务状态，后续可恢复', async () => {
    const raw: SqliteRawConnection = {
      exec: async (sql: string) => {
        if (sql === 'COMMIT;') {
          throw new Error('disk I/O error');
        }
      },
      run: async () => ({ changes: 1, lastInsertRowId: 1 }),
      getFirst: async () => null,
      getAll: async () => [],
      close: async () => undefined,
    };
    const driver = createSerializedDriver(raw);
    await expect(driver.withTransaction(async () => 'value')).rejects.toThrow('disk I/O error');
    // active 已清空：顶层调用不再被误判为「事务进行中」。
    expect(await driver.getFirst('SELECT 1')).toBeNull();
  });

  it('ROLLBACK 本身失败时保留原始错误', async () => {
    const raw: SqliteRawConnection = {
      exec: async (sql: string) => {
        if (sql === 'ROLLBACK;') {
          throw new Error('rollback failed');
        }
      },
      run: async () => ({ changes: 1, lastInsertRowId: 1 }),
      getFirst: async () => null,
      getAll: async () => [],
      close: async () => undefined,
    };
    const driver = createSerializedDriver(raw);
    await expect(
      driver.withTransaction(async () => {
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');
  });

  it('SAVEPOINT 回滚失败时保留原始错误', async () => {
    let savepointArmed = false;
    const raw: SqliteRawConnection = {
      exec: async (sql: string) => {
        if (sql.startsWith('SAVEPOINT')) {
          savepointArmed = true;
          return;
        }
        if (savepointArmed && sql.startsWith('ROLLBACK TO')) {
          throw new Error('savepoint rollback failed');
        }
      },
      run: async () => ({ changes: 1, lastInsertRowId: 1 }),
      getFirst: async () => null,
      getAll: async () => [],
      close: async () => undefined,
    };
    const driver = createSerializedDriver(raw);
    await expect(
      driver.withTransaction(async () =>
        driver.withTransaction(async () => {
          throw new Error('inner failure');
        }),
      ),
    ).rejects.toThrow('inner failure');
  });
});

describe('迁移适配器守卫', () => {
  it('run / setSchemaVersion 在事务外调用必须报错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const adapter = new SqliteMigrationAdapter(driver);
      await expect(adapter.run('SELECT 1')).rejects.toThrow(/必须在 transaction\(\) 回调内调用/);
      await expect(adapter.setSchemaVersion(1)).rejects.toThrow(
        /必须在 transaction\(\) 回调内调用/,
      );
    } finally {
      await driver.close();
    }
  });

  it('拒绝写入非法 schema 版本', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const adapter = new SqliteMigrationAdapter(driver);
      await adapter.transaction(async () => {
        await expect(adapter.setSchemaVersion(-1)).rejects.toThrow(/拒绝写入非法 schema 版本/);
        await expect(adapter.setSchemaVersion(1.5)).rejects.toThrow(/拒绝写入非法 schema 版本/);
        await adapter.setSchemaVersion(0);
      });
      expect(await adapter.getSchemaVersion()).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('user_version 非法（负数）时读取即报错', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      // SQLite 接受负数 user_version（按有符号 32 位存储），正好用来验证守卫。
      await driver.exec('PRAGMA user_version = -3;');
      const adapter = new SqliteMigrationAdapter(driver);
      await expect(adapter.getSchemaVersion()).rejects.toThrow(/PRAGMA user_version 读回值非法/);
      await expect(runLocalMigrations(driver)).rejects.toThrow(/PRAGMA user_version 读回值非法/);
    } finally {
      await driver.close();
    }
  });
});

describe('generateUuidV4 回退路径', () => {
  it('无 globalThis.crypto.getRandomValues 时仍产出合法 v4 且不重复', () => {
    const original = (globalThis as { crypto?: unknown }).crypto;
    try {
      Object.defineProperty(globalThis, 'crypto', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      const ids = new Set<string>();
      for (let i = 0; i < 100; i += 1) {
        const id = generateUuidV4();
        expect(id).toMatch(UUID_V4);
        ids.add(id);
      }
      expect(ids.size).toBe(100);
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe('expo-driver PRAGMA 校验', () => {
  it('journal_mode 未切到 WAL 时抛错并关闭连接', async () => {
    const closed = { value: false };
    vi.resetModules();
    vi.doMock('expo-sqlite', () => ({
      openDatabaseAsync: async () => ({
        getFirstAsync: async (sql: string) =>
          sql.includes('journal_mode') ? { journal_mode: 'delete' } : null,
        execAsync: async () => undefined,
        runAsync: async () => ({ changes: 0, lastInsertRowId: 0 }),
        getAllAsync: async () => [],
        closeAsync: async () => {
          closed.value = true;
        },
      }),
    }));
    try {
      const { openExpoSqliteDriver } = await import('../expo-driver');
      await expect(openExpoSqliteDriver('glint-test.db')).rejects.toThrow(
        /journal_mode 校验失败：期望 wal/,
      );
      expect(closed.value).toBe(true);
    } finally {
      vi.doUnmock('expo-sqlite');
      vi.resetModules();
    }
  });

  it('foreign_keys 未生效时抛错并关闭连接', async () => {
    const closed = { value: false };
    vi.resetModules();
    vi.doMock('expo-sqlite', () => ({
      openDatabaseAsync: async () => ({
        getFirstAsync: async (sql: string) => {
          if (sql.includes('journal_mode')) {
            return { journal_mode: 'wal' };
          }
          if (sql.includes('foreign_keys')) {
            return { foreign_keys: 0 };
          }
          return null;
        },
        execAsync: async () => undefined,
        runAsync: async () => ({ changes: 0, lastInsertRowId: 0 }),
        getAllAsync: async () => [],
        closeAsync: async () => {
          closed.value = true;
        },
      }),
    }));
    try {
      const { openExpoSqliteDriver } = await import('../expo-driver');
      await expect(openExpoSqliteDriver()).rejects.toThrow(
        /foreign_keys 校验失败：期望 1/,
      );
      expect(closed.value).toBe(true);
    } finally {
      vi.doUnmock('expo-sqlite');
      vi.resetModules();
    }
  });

  it('正常打开：PRAGMA 校验通过，调用转发到 expo 原语并用 closeAsync 关闭', async () => {
    const statements: string[] = [];
    const closed = { value: false };
    vi.resetModules();
    vi.doMock('expo-sqlite', () => ({
      openDatabaseAsync: async (name: string) => {
        expect(name).toBe('glint-test.db');
        return {
          getFirstAsync: async (sql: string) => {
            statements.push(sql);
            if (sql.includes('journal_mode')) {
              return { journal_mode: 'wal' };
            }
            if (sql.includes('foreign_keys')) {
              return { foreign_keys: 1 };
            }
            return null;
          },
          execAsync: async (sql: string) => {
            statements.push(sql);
          },
          runAsync: async (_sql: string, params?: readonly unknown[]) => ({
            changes: params?.length ?? 0,
            lastInsertRowId: 7,
          }),
          getAllAsync: async (_sql: string, params?: readonly unknown[]) => {
            if (params === undefined) {
              return [];
            }
            return [{ value: params.length }];
          },
          closeAsync: async () => {
            closed.value = true;
          },
        };
      },
    }));
    try {
      const { GLINT_DB_NAME, openExpoSqliteDriver } = await import('../expo-driver');
      expect(GLINT_DB_NAME).toBe('glint.db');
      const driver = await openExpoSqliteDriver('glint-test.db');
      expect(statements).toContain('PRAGMA synchronous = NORMAL;');
      expect(statements).toContain('PRAGMA foreign_keys = ON;');
      // 无参数路径（params === undefined）也要走通。
      expect(await driver.run('UPDATE t SET x = 1')).toEqual({
        changes: 0,
        lastInsertRowId: 7,
      });
      expect(await driver.run('UPDATE t SET x = ?', ['v'])).toEqual({
        changes: 1,
        lastInsertRowId: 7,
      });
      expect(await driver.getFirst('SELECT 1')).toBeNull();
      expect(await driver.getAll('SELECT 1')).toEqual([]);
      expect(await driver.getAll('SELECT ?', ['a', 'b'])).toEqual([{ value: 2 }]);
      await driver.close();
      expect(closed.value).toBe(true);
    } finally {
      vi.doUnmock('expo-sqlite');
      vi.resetModules();
    }
  });
});
