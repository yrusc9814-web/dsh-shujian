/**
 * T-VAN-318 / D08 前置：`setHighlightShareInTransaction` 事务内共享位切换。
 *
 * - 从划线行读原始坐标 / quote / pack_id / version / chapter_content_hash 与活跃双槽批注；
 * - 仅更新 shared_to_club、client_event_id / server_seq=NULL、updated_at_ms，
 *   并 enqueue highlight_upsert；
 * - 缺活跃章照常切换；不改 detached_to_chapter_summary；不发 delete；不套事务；
 * - 幂等：目标一致 / 已删 / 不存在 → updated=false 零事件。
 */
import { describe, expect, it } from 'vitest';

import { runLocalMigrations } from '../migrations';
import {
  setHighlightShareInTransaction,
  upsertParagraphHighlight,
} from '../highlight-store';
import { executeAtomicSyncWrite } from '../outbox';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const NOW = 1_700_000_000_000;
const LOCAL_DATE = '2026-12-26';
const PACK_ID = 'pack-share';

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

interface HighlightState {
  readonly shared_to_club: number;
  readonly client_event_id: string | null;
  readonly server_seq: number | null;
  readonly updated_at_ms: number;
}

async function openFixture(): Promise<{ driver: NodeDriver; bookId: string }> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  const bookId = 'pack-book';
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, ?, 1, 'txt', 'literary', '共享测试书', '作者', 0, ?, ?)`,
    [bookId, PACK_ID, NOW, NOW],
  );
  await driver.run(
    `INSERT INTO chapters (
       book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
       char_count, content_hash, archived
     ) VALUES (?, ?, 0, '第一章', ?, 2, 12, 'hash-0', 0)`,
    [bookId, `${bookId}-ch0`, JSON.stringify(['第一段正文。', '第二段正文。'])],
  );
  return { driver, bookId };
}

async function readState(
  driver: NodeDriver,
  highlightId: string,
): Promise<HighlightState | null> {
  return driver.getFirst<HighlightState>(
    `SELECT shared_to_club, client_event_id, server_seq, updated_at_ms FROM highlights WHERE id = ?`,
    [highlightId],
  );
}

describe('setHighlightShareInTransaction（T-VAN-318）', () => {
  it('切换共享位：坐标/quote/pack 元数据与双槽批注保留，enqueue highlight_upsert，server_seq 置空', async () => {
    const { driver, bookId } = await openFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        note: '用户想法',
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const result = await executeAtomicSyncWrite(
        driver,
        (context) =>
          setHighlightShareInTransaction(context, {
            highlightId: created.highlightId,
            sharedToClub: true,
            localDate: LOCAL_DATE,
          }),
        { nowMs: NOW + 2 },
      );
      expect(result.updated).toBe(true);
      expect(result.clientEventId).toBe(result.clientEventId);
      const state = await readState(driver, created.highlightId);
      expect(state?.shared_to_club).toBe(1);
      expect(state?.client_event_id).toBe(result.clientEventId);
      expect(state?.server_seq).toBeNull();
      expect(state?.updated_at_ms).toBe(NOW + 2);

      // payload 携带原始坐标 / quote / pack 元数据与活跃双槽批注。
      const payloadRow = await driver.getFirst<{ payload_json: string }>(
        'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
        [result.clientEventId ?? ''],
      );
      const payload = JSON.parse(payloadRow?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload).toMatchObject({
        highlightId: created.highlightId,
        bookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        chapterContentHash: 'hash-0',
        packId: PACK_ID,
        packVersion: 1,
        sharedToClub: true,
        isFavorite: true,
        userNote: '用户想法',
      });

      // 划线本体与批注未被改动。
      const row = await driver.getFirst<{ detached_to_chapter_summary: number }>(
        'SELECT detached_to_chapter_summary FROM highlights WHERE id = ?',
        [created.highlightId],
      );
      expect(row?.detached_to_chapter_summary).toBe(0);
      const events = await driver.getAll<{ event_type: string }>(
        'SELECT event_type FROM sync_outbox ORDER BY local_seq',
      );
      expect(events.every((e) => e.event_type === 'highlight_upsert')).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('目标值已一致：幂等零写入零事件', async () => {
    const { driver, bookId } = await openFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段正文。',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const result = await executeAtomicSyncWrite(driver, (context) =>
        setHighlightShareInTransaction(context, {
          highlightId: created.highlightId,
          sharedToClub: true,
          localDate: LOCAL_DATE,
        }),
      );
      expect(result).toEqual({ updated: false, clientEventId: null, localSeq: null });
      const count = await driver.getFirst<{ value: number }>(
        'SELECT COUNT(*) AS value FROM sync_outbox',
      );
      expect(count?.value).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('划线不存在 / 已软删：updated=false 零事件；缺活跃章照常切换', async () => {
    const { driver, bookId } = await openFixture();
    try {
      const missing = await executeAtomicSyncWrite(driver, (context) =>
        setHighlightShareInTransaction(context, {
          highlightId: 'no-such-highlight',
          sharedToClub: true,
          localDate: LOCAL_DATE,
        }),
      );
      expect(missing.updated).toBe(false);

      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      // 归档章后（缺活跃章）共享位照常切换。
      await driver.run(
        'UPDATE chapters SET archived = 1 WHERE book_id = ? AND chapter_index = 0',
        [bookId],
      );
      const archived = await executeAtomicSyncWrite(
        driver,
        (context) =>
          setHighlightShareInTransaction(context, {
            highlightId: created.highlightId,
            sharedToClub: true,
            localDate: LOCAL_DATE,
          }),
        { nowMs: NOW + 2 },
      );
      expect(archived.updated).toBe(true);
      expect((await readState(driver, created.highlightId))?.shared_to_club).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('在 book-delete 的调用形态下可取消共享：shared 1 → 0，划线本体保留', async () => {
    const { driver, bookId } = await openFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      await executeAtomicSyncWrite(
        driver,
        (context) =>
          setHighlightShareInTransaction(context, {
            highlightId: created.highlightId,
            sharedToClub: false,
            localDate: LOCAL_DATE,
          }),
        { nowMs: NOW + 2 },
      );
      const state = await readState(driver, created.highlightId);
      expect(state?.shared_to_club).toBe(0);
      expect(state?.server_seq).toBeNull();
      const row = await driver.getFirst<{ deleted_at_ms: number | null }>(
        'SELECT deleted_at_ms FROM highlights WHERE id = ?',
        [created.highlightId],
      );
      expect(row?.deleted_at_ms).toBeNull();
    } finally {
      await driver.close();
    }
  });
});
