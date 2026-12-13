/**
 * outbox 入队序号的防御性校验（VAN-239）。
 *
 * `sync_outbox.local_seq` 是业务表关联离线事件的唯一凭据：
 * 一旦驱动返回 bigint、非正数或非法值，必须立刻失败并回滚，
 * 绝不能把 0 / 负数写进业务表。
 */
import { describe, expect, it } from 'vitest';

import type { SqliteBindValue, SqliteDriver, SqliteRawConnection } from '../driver';
import { createSerializedDriver } from '../serialized-driver';
import { runLocalMigrations } from '../migrations';
import { executeAtomicSyncWrite } from '../outbox';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

/** 打开 v1 schema，然后替换成返回自定义序号的驱动。 */
async function driverWithInsertRowId(
  lastInsertRowId: number | bigint,
): Promise<SqliteDriver> {
  const real = await openNodeSqliteTestDriver();
  await runLocalMigrations(real);
  const raw: SqliteRawConnection = {
    exec: async (sql: string) => real.exec(sql),
    run: async (sql: string, params?: readonly SqliteBindValue[]) => {
      if (sql.includes('INSERT INTO sync_outbox')) {
        return { changes: 1, lastInsertRowId: lastInsertRowId as number };
      }
      return real.run(sql, params);
    },
    getFirst: async <T>(sql: string, params?: readonly SqliteBindValue[]) =>
      real.getFirst<T>(sql, params),
    getAll: async <T>(sql: string, params?: readonly SqliteBindValue[]) => real.getAll<T>(sql, params),
    close: async () => real.close(),
  };
  return createSerializedDriver(raw);
}

const DRAFT = {
  type: 'quiz_attempt',
  localDate: '2026-12-13',
  payload: {
    bookId: 'b',
    questionId: 'q',
    questionType: 'single_choice',
    status: 'graded',
    isCorrect: true,
    aiScore: null,
    selfRatedMastered: false,
  },
} as const;

describe('sync_outbox.local_seq 防御性校验', () => {
  it('驱动返回 bigint 时安全转换为 number', async () => {
    const driver = await driverWithInsertRowId(7n);
    try {
      const seq = await executeAtomicSyncWrite(driver, async ({ enqueueSyncEvent }) => {
        const { localSeq } = await enqueueSyncEvent(DRAFT);
        return localSeq;
      });
      expect(seq).toBe(7);
    } finally {
      await driver.close();
    }
  });

  it('序号为 0 时抛错（绝不能把 0 写进业务表）', async () => {
    const driver = await driverWithInsertRowId(0);
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ enqueueSyncEvent }) => {
          await enqueueSyncEvent(DRAFT);
        }),
      ).rejects.toThrow(/sync_outbox\.local_seq 非正数/);
    } finally {
      await driver.close();
    }
  });

  it('序号为负数时抛错', async () => {
    const driver = await driverWithInsertRowId(-1);
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ enqueueSyncEvent }) => {
          await enqueueSyncEvent(DRAFT);
        }),
      ).rejects.toThrow(/非正数/);
    } finally {
      await driver.close();
    }
  });

  it('序号不是安全整数（溢出）时抛错', async () => {
    const driver = await driverWithInsertRowId(Number.MAX_SAFE_INTEGER + 1);
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ enqueueSyncEvent }) => {
          await enqueueSyncEvent(DRAFT);
        }),
      ).rejects.toThrow(/不是安全整数/);
    } finally {
      await driver.close();
    }
  });
});
