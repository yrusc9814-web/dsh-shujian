/**
 * VAN-320-3A / R02 / MAJOR-07：Pull 投影对 `reading_progress` 三列本机锚点的语义。
 *
 * 覆盖：
 * - 远端 `reading_progress_furthest` 只推进 furthest，保留本机三列；
 * - 远端 `reading_progress_resume` 换章 / 同章跳段清零三列，同章同段与旧 epoch 保留；
 * - 本机存在未推 resume / reset 保护时，远端 resume 跳过并保留三列；
 * - 远端 `reading_progress_reset` 生效且未受保护时清零三列，受保护 / 旧 epoch 保留；
 * - 延迟缓冲重放（deferred replay）走同一套语义。
 */
import { describe, expect, it } from 'vitest';
import { SYNC_SCHEMA_VERSION, type SyncEvent } from '@glint/core';

import { generateUuidV4 } from '../../db/outbox';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  projectEventIntoLocal,
  replayDeferredBookStates,
  type ProjectEventContext,
} from '../pull-projector';

const NOW_MS = 1_700_000_000_000;
const LOCAL_DATE = '2026-12-26';
const BOOK_ID = 'book-v4';
const PACK_ID = 'pack-v4';

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

const BASE_CONTEXT: ProjectEventContext = {
  serverSeq: 10,
  scoringDate: LOCAL_DATE,
  receivedAtMs: NOW_MS,
  nowMs: NOW_MS,
};

const DEFAULT_PROGRESS = {
  reset_epoch: 1,
  furthest_reset_epoch: 1,
  furthest_chapter_index: 2,
  furthest_paragraph_index: 3,
  resume_reset_epoch: 1,
  resume_chapter_index: 2,
  resume_paragraph_index: 3,
  local_scroll_offset: 88.5,
  local_char_offset: 1234,
  local_anchor_content_hash: 'local-hash' as string | null,
  updated_at_ms: 1000,
};

type ProgressSnapshot = typeof DEFAULT_PROGRESS;

async function openFixture(progressOverrides: Partial<ProgressSnapshot> = {}): Promise<NodeDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, ?, 1, 'book_pack', 'literary', 'V4 投影书', '测试作者', 0, ?, ?)`,
    [BOOK_ID, PACK_ID, NOW_MS, NOW_MS],
  );
  await driver.run(
    `INSERT INTO chapters (
       book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
       char_count, content_hash, archived
     ) VALUES (?, 'ch-0', 0, '第一章', ?, 2, 12, 'hash-0', 0)`,
    [BOOK_ID, JSON.stringify(['第一段。', '第二段。'])],
  );
  const progress: ProgressSnapshot = { ...DEFAULT_PROGRESS, ...progressOverrides };
  await driver.run(
    `INSERT INTO reading_progress (
       book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
       furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
       resume_paragraph_index, local_scroll_offset, local_char_offset,
       local_anchor_content_hash, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      BOOK_ID,
      progress.reset_epoch,
      progress.furthest_reset_epoch,
      progress.furthest_chapter_index,
      progress.furthest_paragraph_index,
      progress.resume_reset_epoch,
      progress.resume_chapter_index,
      progress.resume_paragraph_index,
      progress.local_scroll_offset,
      progress.local_char_offset,
      progress.local_anchor_content_hash,
      progress.updated_at_ms,
    ],
  );
  return driver;
}

async function apply(
  driver: NodeDriver,
  event: SyncEvent,
  context: ProjectEventContext = BASE_CONTEXT,
): Promise<Awaited<ReturnType<typeof projectEventIntoLocal>>> {
  return driver.withTransaction((tx) => projectEventIntoLocal(tx, event, context));
}

async function readProgress(driver: NodeDriver): Promise<ProgressSnapshot> {
  const row = await driver.getFirst<ProgressSnapshot>(
    `SELECT reset_epoch, furthest_reset_epoch, furthest_chapter_index,
            furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
            resume_paragraph_index, local_scroll_offset, local_char_offset,
            local_anchor_content_hash, updated_at_ms
       FROM reading_progress WHERE book_id = ?`,
    [BOOK_ID],
  );
  if (row === null) {
    throw new Error('reading_progress 行缺失');
  }
  return row;
}

function furthestEvent(
  chapterIndex: number,
  paragraphIndex: number,
  resetEpoch = 1,
): SyncEvent {
  return {
    clientEventId: generateUuidV4(),
    schemaVersion: SYNC_SCHEMA_VERSION,
    localDate: LOCAL_DATE,
    historical: false,
    type: 'reading_progress_furthest',
    payload: { bookId: PACK_ID, chapterIndex, paragraphIndex, resetEpoch },
  };
}

function resumeEvent(
  chapterIndex: number,
  paragraphIndex: number,
  resetEpoch = 1,
): SyncEvent {
  return {
    clientEventId: generateUuidV4(),
    schemaVersion: SYNC_SCHEMA_VERSION,
    localDate: LOCAL_DATE,
    historical: false,
    type: 'reading_progress_resume',
    payload: { bookId: PACK_ID, chapterIndex, paragraphIndex, resetEpoch },
  };
}

function resetEvent(resetEpoch: number): SyncEvent {
  return {
    clientEventId: generateUuidV4(),
    schemaVersion: SYNC_SCHEMA_VERSION,
    localDate: LOCAL_DATE,
    historical: false,
    type: 'reading_progress_reset',
    payload: { bookId: PACK_ID, resetEpoch },
  };
}

async function insertPendingOutbox(
  driver: NodeDriver,
  eventType: 'reading_progress_resume' | 'reading_progress_reset',
  payload: Record<string, unknown>,
): Promise<void> {
  await driver.run(
    `INSERT INTO sync_outbox (
       client_event_id, event_type, schema_version, local_date, historical,
       payload_json, created_at_ms, origin, delivery_state
     ) VALUES (?, ?, 1, ?, 0, ?, ?, 'local', 'pending')`,
    [generateUuidV4(), eventType, LOCAL_DATE, JSON.stringify(payload), NOW_MS],
  );
}

async function insertDeferred(
  driver: NodeDriver,
  input: {
    readonly serverSeq: number;
    readonly eventType: 'reading_progress_furthest' | 'reading_progress_resume';
    readonly payload: Record<string, unknown>;
  },
): Promise<void> {
  await driver.run(
    `INSERT INTO sync_deferred_book_states (
       server_seq, client_event_id, pack_key, event_type, local_date, historical,
       payload_json, scoring_date, received_at_ms
     ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    [
      input.serverSeq,
      generateUuidV4(),
      PACK_ID,
      input.eventType,
      LOCAL_DATE,
      JSON.stringify(input.payload),
      LOCAL_DATE,
      NOW_MS,
    ],
  );
}

describe('pull-projector V4：远端 furthest 保留本机三列', () => {
  it('reading_progress_furthest 仅推进 furthest，保留 local_scroll_offset / local_char_offset / local_anchor_content_hash', async () => {
    const driver = await openFixture();
    try {
      const outcome = await apply(driver, furthestEvent(3, 0, 1));
      expect(outcome).toEqual({ status: 'applied' });
      expect(await readProgress(driver)).toEqual({
        reset_epoch: 1,
        furthest_reset_epoch: 1,
        furthest_chapter_index: 3,
        furthest_paragraph_index: 0,
        resume_reset_epoch: 1,
        resume_chapter_index: 2,
        resume_paragraph_index: 3,
        local_scroll_offset: 88.5,
        local_char_offset: 1234,
        local_anchor_content_hash: 'local-hash',
        updated_at_ms: NOW_MS,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('pull-projector V4：远端 resume 的章段变化与三列清零', () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
    readonly resetEpoch: number;
    readonly cleared: boolean;
  }> = [
    { name: '同章跳段（段号变化）清零三列', chapterIndex: 2, paragraphIndex: 5, resetEpoch: 1, cleared: true },
    { name: '换章（章号变化）清零三列', chapterIndex: 3, paragraphIndex: 3, resetEpoch: 1, cleared: true },
    { name: '同章同段保留三列', chapterIndex: 2, paragraphIndex: 3, resetEpoch: 1, cleared: false },
    { name: '旧 epoch 被拒保留三列', chapterIndex: 1, paragraphIndex: 1, resetEpoch: 0, cleared: false },
  ];

  for (const testCase of cases) {
    it(`reading_progress_resume：${testCase.name}`, async () => {
      const driver = await openFixture();
      try {
        const outcome = await apply(
          driver,
          resumeEvent(testCase.chapterIndex, testCase.paragraphIndex, testCase.resetEpoch),
        );
        expect(outcome).toEqual({ status: 'applied' });
        const row = await readProgress(driver);

        if (testCase.cleared) {
          expect(row.resume_chapter_index).toBe(testCase.chapterIndex);
          expect(row.resume_paragraph_index).toBe(testCase.paragraphIndex);
          expect(row.local_scroll_offset).toBe(0);
          expect(row.local_char_offset).toBe(0);
          expect(row.local_anchor_content_hash).toBeNull();
        } else {
          expect(row.resume_chapter_index).toBe(2);
          expect(row.resume_paragraph_index).toBe(3);
          expect(row.local_scroll_offset).toBe(88.5);
          expect(row.local_char_offset).toBe(1234);
          expect(row.local_anchor_content_hash).toBe('local-hash');
        }
        expect(row.updated_at_ms).toBe(NOW_MS);
      } finally {
        await driver.close();
      }
    });
  }
});

describe('pull-projector V4：本机待推保护时远端 resume 跳过并保留三列', () => {
  it('本机存在 pending resume 时跳过远端 resume 且保留三列', async () => {
    const driver = await openFixture();
    try {
      await insertPendingOutbox(driver, 'reading_progress_resume', {
        bookId: PACK_ID,
        chapterIndex: 2,
        paragraphIndex: 0,
        resetEpoch: 1,
      });
      const before = await readProgress(driver);

      const outcome = await apply(driver, resumeEvent(0, 0, 1));
      expect(outcome).toEqual({ status: 'skipped', reason: 'local_pending_resume' });
      expect(await readProgress(driver)).toEqual(before);
    } finally {
      await driver.close();
    }
  });

  it('本机存在 pending reset 时跳过远端 resume 且保留三列', async () => {
    const driver = await openFixture();
    try {
      await insertPendingOutbox(driver, 'reading_progress_reset', {
        bookId: PACK_ID,
        resetEpoch: 2,
      });
      const before = await readProgress(driver);

      const outcome = await apply(driver, resumeEvent(0, 0, 1));
      expect(outcome).toEqual({ status: 'skipped', reason: 'local_pending_resume' });
      expect(await readProgress(driver)).toEqual(before);
    } finally {
      await driver.close();
    }
  });
});

describe('pull-projector V4：远端 reset 清零 / 保护 / 旧 epoch', () => {
  it('实际生效且未受保护：清零三列并把双锚点归到新轮次起点', async () => {
    const driver = await openFixture();
    try {
      const outcome = await apply(driver, resetEvent(2));
      expect(outcome).toEqual({ status: 'applied' });
      expect(await readProgress(driver)).toEqual({
        reset_epoch: 2,
        furthest_reset_epoch: 2,
        furthest_chapter_index: 0,
        furthest_paragraph_index: 0,
        resume_reset_epoch: 2,
        resume_chapter_index: 0,
        resume_paragraph_index: 0,
        local_scroll_offset: 0,
        local_char_offset: 0,
        local_anchor_content_hash: null,
        updated_at_ms: NOW_MS,
      });
    } finally {
      await driver.close();
    }
  });

  it('受本机待推 resume 保护：保留本机三列与 resume，不覆盖本机精确锚点', async () => {
    const driver = await openFixture();
    try {
      await insertPendingOutbox(driver, 'reading_progress_resume', {
        bookId: PACK_ID,
        chapterIndex: 2,
        paragraphIndex: 0,
        resetEpoch: 1,
      });
      const outcome = await apply(driver, resetEvent(2));
      expect(outcome).toEqual({ status: 'applied' });
      expect(await readProgress(driver)).toEqual({
        reset_epoch: 2,
        furthest_reset_epoch: 2,
        furthest_chapter_index: 0,
        furthest_paragraph_index: 0,
        resume_reset_epoch: 1,
        resume_chapter_index: 2,
        resume_paragraph_index: 3,
        local_scroll_offset: 88.5,
        local_char_offset: 1234,
        local_anchor_content_hash: 'local-hash',
        updated_at_ms: NOW_MS,
      });
    } finally {
      await driver.close();
    }
  });

  it('旧 resetEpoch 跳过：行内三列与所有字段原样保留', async () => {
    const driver = await openFixture();
    try {
      const before = await readProgress(driver);
      const outcome = await apply(driver, resetEvent(0));
      expect(outcome).toEqual({ status: 'skipped', reason: 'old_reset_epoch' });
      expect(await readProgress(driver)).toEqual(before);
    } finally {
      await driver.close();
    }
  });
});

describe('pull-projector V4：deferred replay 走同一套三列语义', () => {
  it('延迟缓冲的 resume 换段后重放清零三列', async () => {
    const driver = await openFixture();
    try {
      await insertDeferred(driver, {
        serverSeq: 20,
        eventType: 'reading_progress_resume',
        payload: { bookId: PACK_ID, chapterIndex: 2, paragraphIndex: 5, resetEpoch: 1 },
      });
      const replayed = await driver.withTransaction((tx) =>
        replayDeferredBookStates(tx, BOOK_ID, PACK_ID, NOW_MS),
      );
      expect(replayed).toBe(1);
      expect(await readProgress(driver)).toMatchObject({
        resume_chapter_index: 2,
        resume_paragraph_index: 5,
        local_scroll_offset: 0,
        local_char_offset: 0,
        local_anchor_content_hash: null,
        updated_at_ms: NOW_MS,
      });
    } finally {
      await driver.close();
    }
  });

  it('延迟缓冲的 furthest 重放保留三列', async () => {
    const driver = await openFixture();
    try {
      await insertDeferred(driver, {
        serverSeq: 21,
        eventType: 'reading_progress_furthest',
        payload: { bookId: PACK_ID, chapterIndex: 3, paragraphIndex: 1, resetEpoch: 1 },
      });
      const replayed = await driver.withTransaction((tx) =>
        replayDeferredBookStates(tx, BOOK_ID, PACK_ID, NOW_MS),
      );
      expect(replayed).toBe(1);
      expect(await readProgress(driver)).toMatchObject({
        furthest_chapter_index: 3,
        furthest_paragraph_index: 1,
        local_scroll_offset: 88.5,
        local_char_offset: 1234,
        local_anchor_content_hash: 'local-hash',
        updated_at_ms: NOW_MS,
      });
    } finally {
      await driver.close();
    }
  });
});
