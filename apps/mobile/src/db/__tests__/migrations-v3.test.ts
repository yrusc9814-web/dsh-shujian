/**
 * SQLite Schema V3 迁移与延迟落表重放单测（T-M4-B3 / VAN-251 / VAN-252）。
 *
 * 全部跑在 Node 24 内置真实 `node:sqlite`（`DatabaseSync`）上。
 */
import { describe, expect, it } from 'vitest';
import {
  computeChapterHash,
  SYNC_SCHEMA_VERSION,
  type SyncEvent,
} from '@glint/core';

import { upsertBookPack } from '../book-pack-store';
import type { SqliteDriver } from '../driver';
import {
  createSqliteMigrationAdapter,
  LOCAL_SQLITE_MIGRATIONS,
  LOCAL_SQLITE_SCHEMA_VERSION,
  LOCAL_V3_TABLES,
  runLocalMigrations,
} from '../migrations';
import { runSqliteMigrations } from '@glint/core';
import { backfillBusinessFields, projectEventIntoLocal } from '../../sync/pull-projector';
import { buildPackFixture } from './fixtures';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

async function sqliteMasterNames(driver: SqliteDriver): Promise<string[]> {
  const rows = await driver.getAll<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name",
  );
  return rows.map((row) => row.name);
}

async function expectSchemaVersion(driver: SqliteDriver, expected: number): Promise<void> {
  const row = await driver.getFirst<{ user_version: number }>('PRAGMA user_version;');
  expect(row?.user_version).toBe(expected);
}

function quizEvent(
  clientEventId: string,
  bookId: string,
  overrides: Partial<SyncEvent & { type: 'quiz_attempt' }> = {},
): SyncEvent {
  return {
    clientEventId,
    schemaVersion: SYNC_SCHEMA_VERSION,
    localDate: '2026-12-14',
    historical: false,
    type: 'quiz_attempt',
    payload: {
      bookId,
      questionId: 'fx-q-1',
      questionType: 'single_choice',
      status: 'graded',
      isCorrect: true,
      aiScore: null,
      selfRatedMastered: false,
    },
    ...overrides,
  };
}

const packChapterHash = computeChapterHash('第一章 提问', [
  '先写三个问题再开始读。',
  '复述不顺的地方就是理解的缺口。',
]);

function highlightUpsertEvent(
  clientEventId: string,
  highlightId: string,
  bookId: string,
  overrides: Partial<SyncEvent & { type: 'highlight_upsert' }> = {},
): SyncEvent {
  return {
    clientEventId,
    schemaVersion: SYNC_SCHEMA_VERSION,
    localDate: '2026-12-14',
    historical: false,
    type: 'highlight_upsert',
    payload: {
      highlightId,
      bookId,
      chapterIndex: 0,
      paragraphIndex: 0,
      quote: '先写三个问题再开始读。',
      chapterContentHash: packChapterHash,
      sharedToClub: false,
      userNote: '用户感悟',
      aiCompanionNote: 'AI 伴读',
      packVersion: 1,
    },
    ...overrides,
  };
}

describe('Schema V3 迁移', () => {
  it('空库直达 V3：三张新表与索引齐备', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const result = await runLocalMigrations(driver);
      expect(result).toEqual({ fromVersion: 0, toVersion: 4, appliedVersions: [1, 2, 3, 4] });
      await expectSchemaVersion(driver, 4);
      expect(LOCAL_SQLITE_SCHEMA_VERSION).toBe(4);

      const names = await sqliteMasterNames(driver);
      for (const table of LOCAL_V3_TABLES) {
        expect(names, `缺少表 ${table}`).toContain(table);
      }
      expect(names).toContain('idx_sync_deferred_pack_seq');
      expect(names).toContain('idx_club_peer_highlights_pack_chapter');

      // CHECK 约束：historical / is_frozen 只允许 0/1。
      await expect(
        driver.run(
          `INSERT INTO sync_deferred_book_states
             (server_seq, client_event_id, pack_key, event_type, local_date, historical,
              payload_json, scoring_date, received_at_ms)
           VALUES (1, 'e1', 'p1', 'reading_progress_furthest', '2026-12-14', 2, '{}', '2026-12-14', 1)`,
        ),
      ).rejects.toThrow(/CHECK/i);
      await expect(
        driver.run(
          `INSERT INTO club_overview_cache
             (week_start, club_name, is_frozen, server_now_ms, shanghai_date, updated_at_ms)
           VALUES ('2026-12-14', '书院', 2, 1, '2026-12-14', 1)`,
        ),
      ).rejects.toThrow(/CHECK/i);
    } finally {
      await driver.close();
    }
  });

  it('V2 → V3 平滑升级：保留既有行，幂等重跑 appliedVersions 为空', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runSqliteMigrations(
        createSqliteMigrationAdapter(driver),
        LOCAL_SQLITE_MIGRATIONS.filter((migration) => migration.version <= 2),
      );
      await expectSchemaVersion(driver, 2);
      await driver.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms, origin, delivery_state)
         VALUES ('keep-me', 'action_checkin', 1, '2026-12-14', 0, '{}', 1000, 'local', 'acked')`,
      );

      const upgraded = await runLocalMigrations(driver);
      expect(upgraded).toEqual({ fromVersion: 2, toVersion: 4, appliedVersions: [3, 4] });
      await expectSchemaVersion(driver, 4);

      const kept = await driver.getFirst<{ client_event_id: string }>(
        "SELECT client_event_id FROM sync_outbox WHERE client_event_id = 'keep-me'",
      );
      expect(kept?.client_event_id).toBe('keep-me');
      const names = await sqliteMasterNames(driver);
      expect(names).toContain('sync_deferred_book_states');
      expect(names).toContain('club_overview_cache');
      expect(names).toContain('club_peer_highlights_cache');

      const again = await runLocalMigrations(driver);
      expect(again).toEqual({ fromVersion: 4, toVersion: 4, appliedVersions: [] });
    } finally {
      await driver.close();
    }
  });

  it('高版本库拒绝降级仍生效（user_version = 99）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await driver.exec('PRAGMA user_version = 99;');
      await expect(runLocalMigrations(driver)).rejects.toThrow(/拒绝降级/);
      await expectSchemaVersion(driver, 99);
    } finally {
      await driver.close();
    }
  });
});

describe('延迟落表缓冲与 upsertBookPack 自动重放', () => {
  it('远端进度 / 划线 / 双槽批注在本机未装书包时暂存；安装书包后同事务重放', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const packId = 'fixture-pack';
      const nowMs = 1_700_000_000_000;
      const events: Array<{ seq: number; event: SyncEvent }> = [
        {
          seq: 1,
          event: {
            clientEventId: 'evt-furthest',
            schemaVersion: 1,
            localDate: '2026-12-14',
            historical: false,
            type: 'reading_progress_furthest',
            payload: { bookId: packId, chapterIndex: 1, paragraphIndex: 1, resetEpoch: 0 },
          },
        },
        {
          seq: 2,
          event: {
            clientEventId: 'evt-resume',
            schemaVersion: 1,
            localDate: '2026-12-14',
            historical: false,
            type: 'reading_progress_resume',
            payload: { bookId: packId, chapterIndex: 1, paragraphIndex: 0, resetEpoch: 0 },
          },
        },
        {
          seq: 3,
          event: highlightUpsertEvent('evt-hl', 'hl-remote-1', packId, {
            payload: {
              highlightId: 'hl-remote-1',
              bookId: packId,
              chapterIndex: 0,
              paragraphIndex: 0,
              quote: '先写三个问题再开始读。',
              chapterContentHash: packChapterHash,
              sharedToClub: false,
              isFavorite: true,
              userNote: '用户感悟',
              aiCompanionNote: 'AI 伴读',
              packVersion: 1,
            },
          }),
        },
      ];
      for (const { seq, event } of events) {
        const outcome = await projectEventIntoLocal(driver, event, {
          serverSeq: seq,
          scoringDate: '2026-12-14',
          receivedAtMs: nowMs,
          nowMs,
        });
        expect(outcome).toEqual({ status: 'deferred', packKey: packId });
      }
      const deferred = await driver.getAll<{ server_seq: number; event_type: string }>(
        'SELECT server_seq, event_type FROM sync_deferred_book_states ORDER BY server_seq ASC',
      );
      expect(deferred.map((row) => row.event_type)).toEqual([
        'reading_progress_furthest',
        'reading_progress_resume',
        'highlight_upsert',
      ]);

      const result = await upsertBookPack(driver, buildPackFixture(packId), {
        sourceType: 'book_pack',
        nowMs,
      });
      expect(result.action).toBe('inserted');
      const left = await driver.getAll<{ server_seq: number }>(
        'SELECT server_seq FROM sync_deferred_book_states',
      );
      expect(left).toHaveLength(0);

      const progress = await driver.getFirst<{
        furthest_chapter_index: number;
        furthest_paragraph_index: number;
        resume_chapter_index: number;
        resume_paragraph_index: number;
      }>(
        'SELECT furthest_chapter_index, furthest_paragraph_index, resume_chapter_index, resume_paragraph_index FROM reading_progress WHERE book_id = ?',
        [packId],
      );
      expect(progress).toEqual({
        furthest_chapter_index: 1,
        furthest_paragraph_index: 1,
        resume_chapter_index: 1,
        resume_paragraph_index: 0,
      });

      const highlight = await driver.getFirst<{
        id: string;
        book_id: string;
        member_id: string | null;
        server_seq: number;
        pack_id: string | null;
        detached_to_chapter_summary: number;
      }>(
        'SELECT id, book_id, member_id, server_seq, pack_id, detached_to_chapter_summary FROM highlights WHERE id = ?',
        ['hl-remote-1'],
      );
      expect(highlight).toEqual({
        id: 'hl-remote-1',
        book_id: packId,
        member_id: null,
        server_seq: 3,
        pack_id: packId,
        detached_to_chapter_summary: 0,
      });
      const notes = await driver.getAll<{ source: string; body: string }>(
        'SELECT source, body FROM highlight_notes WHERE highlight_id = ? ORDER BY source ASC',
        ['hl-remote-1'],
      );
      expect(notes).toEqual([
        { source: 'ai_companion', body: 'AI 伴读' },
        { source: 'user', body: '用户感悟' },
      ]);
    } finally {
      await driver.close();
    }
  });

  it('bookId !== packId 时，upgrade 路径把五表里以 packId 落库的 book_id 归一为本地 bookId', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const packId = 'fixture-pack';
      const localBookId = 'local-epub-book';
      const nowMs = 1_700_000_000_000;
      // 模拟历史遗留：books.id 与 pack_id 不同（本地书绑定题包后的外键归一场景）。
      await driver.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO books (id, pack_id, pack_version, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
           VALUES (?, ?, 1, 'book_pack', 'methodology', '旧版测试书包', '测试作者', 0, ?, ?)`,
          [localBookId, packId, nowMs - 1000, nowMs - 1000],
        );
      });
      await driver.run(
        `INSERT INTO quiz_attempts (client_event_id, local_seq, server_seq, book_id, question_id, question_type, status, is_correct, answered_local_date, created_at_ms)
         VALUES ('q-old', 99, 5, ?, 'fx-q-1', 'single_choice', 'graded', 1, '2026-12-14', 1)`,
        [packId],
      );
      await driver.run(
        `INSERT INTO review_controls (client_event_id, local_seq, server_seq, book_id, question_id, action, local_date, created_at_ms)
         VALUES ('rc-old', 98, 6, ?, 'fx-q-1', 'pause', '2026-12-14', 1)`,
        [packId],
      );
      await driver.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms) VALUES (?, 'fx-card-1', 'viewed', 1)`,
        [packId],
      );
      await driver.run(
        `INSERT INTO action_checkins (client_event_id, local_seq, server_seq, action_id, book_id, local_date, created_at_ms)
         VALUES ('ac-old', 97, 7, 'a1', ?, '2026-12-14', 1)`,
        [packId],
      );
      await driver.run(
        `INSERT INTO roleplay_summaries (client_event_id, local_seq, server_seq, book_id, scenario_id, turns, local_date, created_at_ms)
         VALUES ('rp-old', 96, 8, ?, 'fx-rp-1', 3, '2026-12-14', 1)`,
        [packId],
      );
      // 暂存一条远端阅读进度事件（pack_key = packId）。
      await projectEventIntoLocal(
        driver,
        {
          clientEventId: 'evt-deferred-progress',
          schemaVersion: 1,
          localDate: '2026-12-14',
          historical: false,
          type: 'reading_progress_furthest',
          payload: { bookId: packId, chapterIndex: 1, paragraphIndex: 0, resetEpoch: 0 },
        },
        { serverSeq: 9, scoringDate: '2026-12-14', receivedAtMs: nowMs, nowMs },
      );

      const upgraded = await upsertBookPack(driver, buildPackFixture(packId), { nowMs });
      expect(upgraded.action).toBe('upgraded');
      expect(upgraded.bookId).toBe(localBookId);

      const quizBook = await driver.getFirst<{ book_id: string }>(
        "SELECT book_id FROM quiz_attempts WHERE client_event_id = 'q-old'",
      );
      expect(quizBook?.book_id).toBe(localBookId);
      const controlBook = await driver.getFirst<{ book_id: string }>(
        "SELECT book_id FROM review_controls WHERE client_event_id = 'rc-old'",
      );
      expect(controlBook?.book_id).toBe(localBookId);
      const cardBook = await driver.getFirst<{ book_id: string }>(
        "SELECT book_id FROM card_progress WHERE card_id = 'fx-card-1'",
      );
      expect(cardBook?.book_id).toBe(localBookId);
      const checkinBook = await driver.getFirst<{ book_id: string }>(
        "SELECT book_id FROM action_checkins WHERE client_event_id = 'ac-old'",
      );
      expect(checkinBook?.book_id).toBe(localBookId);
      const roleplayBook = await driver.getFirst<{ book_id: string }>(
        "SELECT book_id FROM roleplay_summaries WHERE client_event_id = 'rp-old'",
      );
      expect(roleplayBook?.book_id).toBe(localBookId);

      const progress = await driver.getFirst<{ furthest_chapter_index: number }>(
        'SELECT furthest_chapter_index FROM reading_progress WHERE book_id = ?',
        [localBookId],
      );
      expect(progress?.furthest_chapter_index).toBe(1);
      const deferredLeft = await driver.getAll<{ server_seq: number }>(
        'SELECT server_seq FROM sync_deferred_book_states',
      );
      expect(deferredLeft).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('card_progress 归一遇已有本地行时按单调取大合并，不撞 (book_id, card_id) 主键', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const packId = 'fixture-pack';
      const localBookId = 'local-epub-book';
      const nowMs = 1_700_000_000_000;
      await driver.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO books (id, pack_id, pack_version, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
           VALUES (?, ?, 1, 'book_pack', 'methodology', '旧版测试书包', '测试作者', 0, ?, ?)`,
          [localBookId, packId, nowMs - 1000, nowMs - 1000],
        );
      });
      // packId 侧：同一张卡（较低进度 viewed）+ 另一张本地还没有的卡；
      // localBookId 侧：同一张卡已有更高进度 understood。
      await driver.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms) VALUES (?, 'fx-card-1', 'viewed', 10)`,
        [packId],
      );
      await driver.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms) VALUES (?, 'fx-card-1', 'understood', 20)`,
        [localBookId],
      );
      await driver.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms) VALUES (?, 'fx-card-2', 'viewed', 30)`,
        [packId],
      );

      const upgraded = await upsertBookPack(driver, buildPackFixture(packId), { nowMs });
      expect(upgraded.action).toBe('upgraded');
      expect(upgraded.bookId).toBe(localBookId);

      const rows = await driver.getAll<{
        readonly book_id: string;
        readonly card_id: string;
        readonly status: string;
      }>('SELECT book_id, card_id, status FROM card_progress ORDER BY card_id ASC');
      expect(rows).toEqual([
        { book_id: localBookId, card_id: 'fx-card-1', status: 'understood' },
        { book_id: localBookId, card_id: 'fx-card-2', status: 'viewed' },
      ]);
    } finally {
      await driver.close();
    }
  });

  it('backfillBusinessFields 按 client_event_id / reward_client_event_id 精确回填且可幂等重跑', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const packId = 'fixture-pack';
      await upsertBookPack(driver, buildPackFixture(packId), { nowMs: 1000 });
      await driver.run(
        `INSERT INTO quiz_attempts (client_event_id, local_seq, server_seq, book_id, question_id, question_type, status, is_correct, answered_local_date, created_at_ms)
         VALUES ('q-1', 1, NULL, ?, 'fx-q-1', 'single_choice', 'graded', 1, '2026-12-14', 1)`,
        [packId],
      );
      await driver.run(
        `INSERT INTO daily_reading_logs (local_date, active_seconds, reward_client_event_id, updated_at_ms)
         VALUES ('2026-12-14', 180, 'dr-1', 1)`,
      );
      await backfillBusinessFields(
        driver,
        quizEvent('q-1', packId),
        42,
        '2026-12-15',
      );
      await backfillBusinessFields(
        driver,
        {
          clientEventId: 'dr-1',
          schemaVersion: 1,
          localDate: '2026-12-14',
          historical: false,
          type: 'daily_reading',
          payload: { bookId: packId, activeSeconds: 180 },
        },
        43,
        '2026-12-14',
      );
      const quiz = await driver.getFirst<{ server_seq: number | null; scoring_date: string | null }>(
        "SELECT server_seq, scoring_date FROM quiz_attempts WHERE client_event_id = 'q-1'",
      );
      expect(quiz).toEqual({ server_seq: 42, scoring_date: '2026-12-15' });
      const daily = await driver.getFirst<{ server_seq: number | null; scoring_date: string | null }>(
        "SELECT server_seq, scoring_date FROM daily_reading_logs WHERE local_date = '2026-12-14'",
      );
      expect(daily).toEqual({ server_seq: 43, scoring_date: '2026-12-14' });
    } finally {
      await driver.close();
    }
  });
});
