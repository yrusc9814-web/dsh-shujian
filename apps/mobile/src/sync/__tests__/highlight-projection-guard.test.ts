/**
 * T-VAN-318 / D04：`hasProtectedLocalHighlight` 划线投影保护闸。
 *
 * 覆盖 direct（Pull 第 3 层）与 deferred（书包入库重放前暂存）两条路径上的
 * upsert / delete 四种组合：
 * - pending 本机 upsert/delete → 跳过远端事件；
 * - 本机同 highlight ACK `acked_seq` 严格大于远端 serverSeq → 保护；
 * - 本地行 `server_seq` 严格大于远端 serverSeq → 保护；
 * - `acked_seq` / `server_seq` 相等或更小 → 不保护（幂等重放）。
 */
import { describe, expect, it } from 'vitest';

import { SYNC_SCHEMA_VERSION } from '@glint/core';

import { generateUuidV4 } from '../../db/outbox';
import { runLocalMigrations } from '../../db/migrations';
import { projectEventIntoLocal, replayDeferredBookStates, type ProjectEventContext } from '../pull-projector';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';

const NOW_MS = 1_700_000_000_000;
const LOCAL_DATE = '2026-12-26';

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

const CONTEXT: ProjectEventContext = {
  serverSeq: 100,
  scoringDate: LOCAL_DATE,
  receivedAtMs: NOW_MS,
  nowMs: NOW_MS,
};

async function openFixture(): Promise<NodeDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  return driver;
}

async function insertBook(driver: NodeDriver, bookId: string, packId: string | null): Promise<void> {
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, 'txt', 'literary', '测试书', '作者', 0, ?, ?)`,
    [bookId, packId, packId === null ? null : 1, NOW_MS, NOW_MS],
  );
  await driver.run(
    `INSERT INTO chapters (
       book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
       char_count, content_hash, archived
     ) VALUES (?, ?, 0, '第一章', ?, 2, 12, 'hash-0', 0)`,
    [bookId, `${bookId}-ch0`, JSON.stringify(['第一段。', '第二段。'])],
  );
}

async function insertHighlight(
  driver: NodeDriver,
  input: {
    readonly id: string;
    readonly bookId: string;
    readonly serverSeq?: number | null;
    readonly clientEventId?: string | null;
    readonly deletedAtMs?: number | null;
  },
): Promise<void> {
  await driver.run(
    `INSERT INTO highlights (
       id, book_id, member_id, chapter_index, paragraph_index, quote,
       pack_id, pack_version, chapter_content_hash, detached_to_chapter_summary,
       is_favorite, shared_to_club, client_event_id, server_seq,
       deleted_at_ms, created_at_ms, updated_at_ms
     ) VALUES (?, ?, NULL, 0, 0, '引文', NULL, NULL, 'hash-0', 0, 1, 0, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.bookId,
    input.clientEventId ?? generateUuidV4(),
      input.serverSeq ?? null,
      input.deletedAtMs ?? null,
      NOW_MS,
      NOW_MS,
    ],
  );
}

/** 插入一条本机 outbox 事件（可指定投递状态）。 */
async function insertLocalEvent(
  driver: NodeDriver,
  input: {
    readonly eventType: 'highlight_upsert' | 'highlight_delete';
    readonly payload: Record<string, unknown>;
    readonly deliveryState?: 'pending' | 'acked';
    readonly ackedSeq?: number;
  },
): Promise<void> {
  const clientEventId = generateUuidV4();
  await driver.run(
    `INSERT INTO sync_outbox
       (client_event_id, event_type, schema_version, local_date, historical,
        payload_json, created_at_ms, origin, delivery_state)
     VALUES (?, ?, 2, ?, 0, ?, ?, 'local', ?)`,
    [
      clientEventId,
      input.eventType,
      LOCAL_DATE,
      JSON.stringify(input.payload),
      NOW_MS,
      input.deliveryState ?? 'pending',
    ],
  );
  if (input.ackedSeq !== undefined) {
    await driver.run(
      `INSERT INTO sync_acked_events (client_event_id, acked_seq, scoring_date, received_at_ms)
       VALUES (?, ?, ?, ?)`,
      [clientEventId, input.ackedSeq, LOCAL_DATE, NOW_MS],
    );
  }
}

function upsertEvent(highlightId: string, serverSeq: number) {
  return {
    clientEventId: generateUuidV4(),
    schemaVersion: SYNC_SCHEMA_VERSION as typeof SYNC_SCHEMA_VERSION & (1 | 2),
    localDate: LOCAL_DATE,
    historical: false,
    type: 'highlight_upsert' as const,
    payload: {
      highlightId,
      bookId: 'book-a',
      chapterIndex: 0,
      paragraphIndex: 0,
      quote: '远端引文',
      chapterContentHash: 'hash-0',
      sharedToClub: true,
    },
    serverSeq,
  };
}

function deleteEvent(highlightId: string, serverSeq: number) {
  return {
    clientEventId: generateUuidV4(),
    schemaVersion: SYNC_SCHEMA_VERSION as typeof SYNC_SCHEMA_VERSION & (1 | 2),
    localDate: LOCAL_DATE,
    historical: false,
    type: 'highlight_delete' as const,
    payload: { highlightId },
    serverSeq,
  };
}

async function readHighlight(
  driver: NodeDriver,
  id: string,
): Promise<{ quote: string; shared_to_club: number; deleted_at_ms: number | null; server_seq: number | null } | null> {
  return driver.getFirst(
    'SELECT quote, shared_to_club, deleted_at_ms, server_seq FROM highlights WHERE id = ?',
    [id],
  );
}

describe('hasProtectedLocalHighlight（D04）：direct upsert', () => {
  it('本机 pending upsert 保护本地引文，远端 upsert 被跳过', async () => {
    const driver = await openFixture();
    try {
      await insertBook(driver, 'book-a', 'pack-a');
      await insertHighlight(driver, { id: 'hl-1', bookId: 'book-a' });
      await insertLocalEvent(driver, {
        eventType: 'highlight_upsert',
        payload: { highlightId: 'hl-1', bookId: 'book-a' },
      });
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent('hl-1', CONTEXT.serverSeq), CONTEXT),
      );
      expect(outcome.status).toBe('skipped');
      expect((await readHighlight(driver, 'hl-1'))?.quote).toBe('引文');
    } finally {
      await driver.close();
    }
  });

  it('D04 本机撤销共享已确认后，较早远端 upsert 保持私人状态', async () => {
    const driver = await openFixture();
    try {
      await insertBook(driver, 'book-a', 'pack-a');
      await insertHighlight(driver, { id: 'hl-2', bookId: 'book-a', serverSeq: 100, clientEventId: 'ce-2' });
      await insertLocalEvent(driver, {
        eventType: 'highlight_upsert',
        payload: { highlightId: 'hl-2', bookId: 'book-a' },
        deliveryState: 'acked',
        ackedSeq: 101,
      });
      // acked_seq=101 > incoming 100 → 保护。
      const older = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent('hl-2', 100), CONTEXT),
      );
      expect(older.status).toBe('skipped');
      expect(await readHighlight(driver, 'hl-2')).toMatchObject({ quote: '引文', shared_to_club: 0 });
      // acked_seq=101 == incoming 101 → 不保护，正常重放。
      const same = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent('hl-2', 101), { ...CONTEXT, serverSeq: 101 }),
      );
      expect(same.status).toBe('applied');
    } finally {
      await driver.close();
    }
  });

  it('D03 本机删除已确认后，较早远端 upsert 不复活划线', async () => {
    const driver = await openFixture();
    try {
      await insertBook(driver, 'book-a', 'pack-a');
      await insertHighlight(driver, { id: 'acked-deletion', bookId: 'book-a', deletedAtMs: NOW_MS });
      await insertLocalEvent(driver, {
        eventType: 'highlight_delete',
        payload: { highlightId: 'acked-deletion' },
        deliveryState: 'acked',
        ackedSeq: 105,
      });
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent('acked-deletion', CONTEXT.serverSeq), CONTEXT),
      );
      expect(outcome.status).toBe('skipped');
      expect(await readHighlight(driver, 'acked-deletion')).toMatchObject({
        deleted_at_ms: NOW_MS, shared_to_club: 0,
      });
    } finally {
      await driver.close();
    }
  });

  it('本地行 server_seq 严格大于远端 serverSeq：保护', async () => {
    const driver = await openFixture();
    try {
      await insertBook(driver, 'book-a', 'pack-a');
      await insertHighlight(driver, { id: 'hl-3', bookId: 'book-a', serverSeq: 200, clientEventId: 'ce-3' });
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent('hl-3', 150), CONTEXT),
      );
      expect(outcome.status).toBe('skipped');
      expect((await readHighlight(driver, 'hl-3'))?.quote).toBe('引文');
    } finally {
      await driver.close();
    }
  });
});

describe('hasProtectedLocalHighlight（D04）：direct delete', () => {
  it('本机 pending delete 保护，远端 delete 不回退本地行', async () => {
    const driver = await openFixture();
    try {
      await insertBook(driver, 'book-a', 'pack-a');
      await insertHighlight(driver, { id: 'hl-4', bookId: 'book-a', serverSeq: 100, clientEventId: 'ce-4' });
      await insertLocalEvent(driver, {
        eventType: 'highlight_delete',
        payload: { highlightId: 'hl-4' },
      });
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, deleteEvent('hl-4', 90), CONTEXT),
      );
      expect(outcome.status).toBe('skipped');
      expect((await readHighlight(driver, 'hl-4'))?.deleted_at_ms).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('本地行 server_seq 更新时，远端旧 delete 不软删本地行', async () => {
    const driver = await openFixture();
    try {
      await insertBook(driver, 'book-a', 'pack-a');
      await insertHighlight(driver, { id: 'hl-5', bookId: 'book-a', serverSeq: 120, clientEventId: 'ce-5' });
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, deleteEvent('hl-5', 110), CONTEXT),
      );
      expect(outcome.status).toBe('skipped');
      expect((await readHighlight(driver, 'hl-5'))?.deleted_at_ms).toBeNull();
    } finally {
      await driver.close();
    }
  });
});

describe('hasProtectedLocalHighlight（D04）：deferred 暂存路径', () => {
  it('书未下载时 pending 保护让远端 upsert 不进延迟缓冲', async () => {
    const driver = await openFixture();
    try {
      await insertLocalEvent(driver, {
        eventType: 'highlight_upsert',
        payload: { highlightId: 'hl-6', bookId: 'missing-book' },
      });
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent('hl-6', CONTEXT.serverSeq), CONTEXT),
      );
      expect(outcome.status).toBe('skipped');
      const deferredRows = await driver.getAll(
        "SELECT * FROM sync_deferred_book_states WHERE event_type = 'highlight_upsert'",
      );
      expect(deferredRows).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('书未下载且 ACK 更新时，远端 delete 不进延迟缓冲', async () => {
    const driver = await openFixture();
    try {
      await insertLocalEvent(driver, {
        eventType: 'highlight_upsert',
        payload: { highlightId: 'hl-7', bookId: 'missing-book' },
        deliveryState: 'acked',
        ackedSeq: 105,
      });
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, deleteEvent('hl-7', 100), CONTEXT),
      );
      expect(outcome.status).toBe('skipped');
      const deferredRows = await driver.getAll('SELECT * FROM sync_deferred_book_states');
      expect(deferredRows).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('重放已有缓冲时重新检查新收到的本机删除 ACK', async () => {
    const driver = await openFixture();
    try {
      const highlightId = 'deferred-then-deleted';
      const first = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent(highlightId, CONTEXT.serverSeq), CONTEXT),
      );
      expect(first.status).toBe('deferred');
      await insertLocalEvent(driver, {
        eventType: 'highlight_delete', payload: { highlightId }, deliveryState: 'acked', ackedSeq: 104,
      });
      await insertBook(driver, 'book-a', 'pack-a');
      await driver.withTransaction((tx) => replayDeferredBookStates(tx, 'book-a', 'book-a', NOW_MS));
      expect(await readHighlight(driver, highlightId)).toBeNull();
      expect(await driver.getAll('SELECT * FROM sync_deferred_book_states')).toEqual([]);
    } finally {
      await driver.close();
    }
  });

  it('无保护凭据时照常进延迟缓冲（deferred 语义不回归）', async () => {
    const driver = await openFixture();
    try {
      const outcome = await driver.withTransaction((tx) =>
        projectEventIntoLocal(tx, upsertEvent('hl-8', CONTEXT.serverSeq), CONTEXT),
      );
      expect(outcome.status).toBe('deferred');
      const deferredRows = await driver.getAll(
        "SELECT * FROM sync_deferred_book_states WHERE event_type = 'highlight_upsert'",
      );
      expect(deferredRows).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });
});
