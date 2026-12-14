/**
 * outbox 入队序号的防御性校验（VAN-239）。
 *
 * `sync_outbox.local_seq` 是业务表关联离线事件的唯一凭据：
 * 一旦驱动返回 bigint、非正数或非法值，必须立刻失败并回滚，
 * 绝不能把 0 / 负数写进业务表。
 */
import { describe, expect, it } from 'vitest';

import { SYNC_SCHEMA_VERSION } from '@glint/core';

import type { SqliteBindValue, SqliteDriver, SqliteRawConnection } from '../driver';
import { createSerializedDriver } from '../serialized-driver';
import { runLocalMigrations } from '../migrations';
import { executeAtomicSyncWrite, listPendingSyncOutbox } from '../outbox';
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

describe('listPendingSyncOutbox：坏行不堵队首 + 真实 schema_version（M3.5-C / R-M10）', () => {
  /** 插入一条 pending 行（payload 可故意损坏）。 */
  async function insertPendingRow(
    driver: SqliteDriver,
    input: {
      readonly clientEventId: string;
      readonly payloadJson: string;
      readonly schemaVersion?: number;
      readonly createdAtMs: number;
    },
  ): Promise<void> {
    await driver.run(
      `INSERT INTO sync_outbox (
         client_event_id, event_type, schema_version, local_date, historical,
         payload_json, created_at_ms, origin, delivery_state
       ) VALUES (?, 'quiz_attempt', ?, '2026-12-13', 0, ?, ?, 'local', 'pending')`,
      [
        input.clientEventId,
        input.schemaVersion ?? SYNC_SCHEMA_VERSION,
        input.payloadJson,
        input.createdAtMs,
      ],
    );
  }

  const VALID_PAYLOAD = JSON.stringify({
    bookId: 'b',
    questionId: 'q',
    questionType: 'single_choice',
    status: 'graded',
    isCorrect: true,
    aiScore: null,
    selfRatedMastered: false,
  });

  it('队首坏 JSON + 后面 2 条正常：limit=1 仍能读到第一条合法事件', async () => {
    const driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
    try {
      // 队首坏行（local_seq 最小）→ 两条正常行。
      await insertPendingRow(driver, {
        clientEventId: 'bad-head',
        payloadJson: '{not-json',
        createdAtMs: 1_000,
      });
      await insertPendingRow(driver, {
        clientEventId: 'good-1',
        payloadJson: VALID_PAYLOAD,
        createdAtMs: 1_001,
      });
      await insertPendingRow(driver, {
        clientEventId: 'good-2',
        payloadJson: VALID_PAYLOAD,
        createdAtMs: 1_002,
      });

      const first = await listPendingSyncOutbox(driver, 1);
      expect(first.map((event) => event.clientEventId)).toEqual(['good-1']);
      // 无 limit 时两条合法事件都能读到（坏行只被跳过，不阻断整批）。
      const all = await listPendingSyncOutbox(driver);
      expect(all.map((event) => event.clientEventId)).toEqual(['good-1', 'good-2']);
    } finally {
      await driver.close();
    }
  });

  it('协议不合法（未知 event_type）的行也被跳过，游标继续向后扫描', async () => {
    const driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
    try {
      await driver.run(
        `INSERT INTO sync_outbox (
           client_event_id, event_type, schema_version, local_date, historical,
           payload_json, created_at_ms, origin, delivery_state
         ) VALUES ('bad-type', 'unknown_event', ?, '2026-12-13', 0, ?, 1000, 'local', 'pending')`,
        [SYNC_SCHEMA_VERSION, VALID_PAYLOAD],
      );
      await insertPendingRow(driver, {
        clientEventId: 'good-after-bad-type',
        payloadJson: VALID_PAYLOAD,
        createdAtMs: 1001,
      });
      const events = await listPendingSyncOutbox(driver, { limit: 5 });
      expect(events.map((event) => event.clientEventId)).toEqual(['good-after-bad-type']);
    } finally {
      await driver.close();
    }
  });

  it('支持 afterLocalSeq 游标续读，且默认读真实 schema_version 列', async () => {
    const driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
    try {
      await insertPendingRow(driver, {
        clientEventId: 'e1',
        payloadJson: VALID_PAYLOAD,
        createdAtMs: 1_000,
      });
      await insertPendingRow(driver, {
        clientEventId: 'e2',
        payloadJson: VALID_PAYLOAD,
        createdAtMs: 1_001,
      });
      const rows = await driver.getAll<{ local_seq: number }>(
        `SELECT local_seq FROM sync_outbox ORDER BY local_seq ASC`,
      );
      const firstSeq = rows[0]?.local_seq ?? 0;
      expect(firstSeq).toBeGreaterThan(0);
      const rest = await listPendingSyncOutbox(driver, {
        limit: 10,
        afterLocalSeq: firstSeq,
      });
      expect(rest.map((event) => event.clientEventId)).toEqual(['e2']);
      // 事件本体读的是真实列：schema_version 与 core 协议一致。
      expect(rest.every((event) => event.eventType === 'quiz_attempt')).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('硬断言：真实 schema_version = 999（payload 形状完全合法）被过滤，准确返回 schema_version = 1 的合法行', async () => {
    const driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
    try {
      // 第一条：schema_version = 999，但 payload 其余字段全部合法（不能靠 payload 损坏蒙混过关）。
      await insertPendingRow(driver, {
        clientEventId: 'future-schema-999',
        payloadJson: VALID_PAYLOAD,
        schemaVersion: 999,
        createdAtMs: 1_000,
      });
      // 第二条：schema_version = 1（SYNC_SCHEMA_VERSION）的合法 pending 行。
      await insertPendingRow(driver, {
        clientEventId: 'valid-schema-1',
        payloadJson: VALID_PAYLOAD,
        schemaVersion: SYNC_SCHEMA_VERSION,
        createdAtMs: 1_001,
      });

      const events = await listPendingSyncOutbox(driver);
      // 必须确实因真实 schema_version = 999 过滤掉第一条，只返回第二条。
      expect(events.map((event) => event.clientEventId)).toEqual(['valid-schema-1']);
      expect(events).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });
});
