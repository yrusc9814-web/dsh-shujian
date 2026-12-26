/**
 * T-VAN-318 / AC3 / D03：`normalizePendingOutboxEventsForBook` 单书归一。
 *
 * - pending 行 bookId→packId 归一，`highlight_upsert` 补齐 packId；
 * - 事件元数据（client_event_id / local_date / historical / created_at_ms）原样保留；
 * - ACK 行与非 pending 行绝不被改动；
 * - 协议非法的行跳过不阻塞；bookId===packId 时零操作。
 */
import { describe, expect, it } from 'vitest';

import { runLocalMigrations } from '../migrations';
import { executeAtomicSyncWrite, generateUuidV4 } from '../outbox';
import { normalizePendingOutboxEventsForBook } from '../pending-book-events';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const NOW = 1_700_000_000_000;
const LOCAL_DATE = '2026-12-26';

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

interface OutboxRow {
  readonly local_seq: number;
  readonly client_event_id: string;
  readonly event_type: string;
  readonly local_date: string;
  readonly historical: number;
  readonly payload_json: string;
  readonly created_at_ms: number;
  readonly delivery_state: string;
}

async function openFixture(): Promise<NodeDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  return driver;
}

async function insertOutbox(
  driver: NodeDriver,
  input: {
    readonly payload: Record<string, unknown>;
    readonly eventType?: string;
    readonly historical?: boolean;
    readonly deliveryState?: string;
    readonly localDate?: string;
  },
): Promise<string> {
  const clientEventId = generateUuidV4();
  await driver.run(
    `INSERT INTO sync_outbox
       (client_event_id, event_type, schema_version, local_date, historical,
        payload_json, created_at_ms, origin, delivery_state)
     VALUES (?, ?, 2, ?, ?, ?, ?, 'local', ?)`,
    [
      clientEventId,
      input.eventType ?? 'highlight_upsert',
      input.localDate ?? LOCAL_DATE,
      input.historical === true ? 1 : 0,
      JSON.stringify(input.payload),
      NOW,
      input.deliveryState ?? 'pending',
    ],
  );
  return clientEventId;
}

describe('normalizePendingOutboxEventsForBook（AC3 / D03）', () => {
  it('pending 行 bookId→packId 归一，highlight_upsert 补齐 packId，元数据保留', async () => {
    const driver = await openFixture();
    try {
      const clientEventId = await insertOutbox(driver, {
        eventType: 'highlight_upsert',
        payload: {
          highlightId: 'hl-1',
          bookId: 'local-book',
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '引文',
          chapterContentHash: 'hash-0',
          sharedToClub: true,
        },
        historical: true,
      });

      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result).toEqual({ normalized: 1, skipped: 0 });

      const row = await driver.getFirst<OutboxRow>(
        'SELECT * FROM sync_outbox WHERE client_event_id = ?',
        [clientEventId],
      );
      const payload = JSON.parse(row?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload.bookId).toBe('pack-a');
      expect(payload.packId).toBe('pack-a');
      // 元数据原样保留。
      expect(row?.client_event_id).toBe(clientEventId);
      expect(row?.local_date).toBe(LOCAL_DATE);
      expect(row?.historical).toBe(1);
      expect(row?.created_at_ms).toBe(NOW);
      expect(row?.delivery_state).toBe('pending');
    } finally {
      await driver.close();
    }
  });

  it('其他事件类型（action_checkin）同样归一 bookId，不触碰 sharedToClub', async () => {
    const driver = await openFixture();
    try {
      const clientEventId = await insertOutbox(driver, {
        eventType: 'action_checkin',
        payload: { bookId: 'local-book', actionId: 'act-1', sharedToClub: true },
      });
      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result.normalized).toBe(1);
      const payload = JSON.parse(
        (await driver.getFirst<OutboxRow>(
          'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
          [clientEventId],
        ))?.payload_json ?? '{}',
      ) as Record<string, unknown>;
      expect(payload.bookId).toBe('pack-a');
      expect(payload.sharedToClub).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('ACK 行与已归一的行绝不被改动；bookId===packId 时零操作', async () => {
    const driver = await openFixture();
    try {
      const ackedId = await insertOutbox(driver, {
        payload: { bookId: 'local-book', actionId: 'act-1' },
        eventType: 'action_checkin',
        deliveryState: 'acked',
      });
      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result.normalized).toBe(0);
      const row = await driver.getFirst<OutboxRow>(
        'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
        [ackedId],
      );
      expect(JSON.parse(row?.payload_json ?? '{}')).toMatchObject({ bookId: 'local-book' });

      const same = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'pack-a', packId: 'pack-a' }),
      );
      expect(same).toEqual({ normalized: 0, skipped: 0 });
    } finally {
      await driver.close();
    }
  });

  it('协议非法的行跳过不阻塞后续行；LIKE 粗筛不误伤其他书', async () => {
    const driver = await openFixture();
    try {
      await insertOutbox(driver, {
        // chapterContentHash 缺失 → highlight_upsert 协议非法。
        payload: { highlightId: 'hl-bad', bookId: 'local-book', chapterIndex: 0, paragraphIndex: 0, quote: 'x' },
      });
      const goodId = await insertOutbox(driver, {
        payload: { bookId: 'local-book', actionId: 'act-2' },
        eventType: 'action_checkin',
      });
      await insertOutbox(driver, {
        payload: { bookId: 'other-book', actionId: 'act-3' },
        eventType: 'action_checkin',
      });
      const result = await driver.withTransaction((tx) =>
        normalizePendingOutboxEventsForBook(tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result).toEqual({ normalized: 1, skipped: 1 });
      const good = await driver.getFirst<OutboxRow>(
        'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
        [goodId],
      );
      expect(JSON.parse(good?.payload_json ?? '{}')).toMatchObject({ bookId: 'pack-a' });
    } finally {
      await driver.close();
    }
  });

  it('在 executeAtomicSyncWrite 事务上下文内可用（book-delete 的调用形态）', async () => {
    const driver = await openFixture();
    try {
      await insertOutbox(driver, {
        payload: { bookId: 'local-book', actionId: 'act-4' },
        eventType: 'action_checkin',
      });
      const result = await executeAtomicSyncWrite(driver, (context) =>
        normalizePendingOutboxEventsForBook(context.tx, { bookId: 'local-book', packId: 'pack-a' }),
      );
      expect(result.normalized).toBe(1);
    } finally {
      await driver.close();
    }
  });
});
