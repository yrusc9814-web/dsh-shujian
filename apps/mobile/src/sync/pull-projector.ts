/**
 * Pull 投影与延迟落表重放（T-M4-B3 / VAN-251 / VAN-252）。
 *
 * 同一套投影函数被两处复用：
 * 1. `SyncEngine` 的 Pull 第 3 层：跨设备新事件落业务表；
 * 2. `book-pack-store.upsertBookPack` 事务末尾：重放 `sync_deferred_book_states`
 *    里暂存的外键依赖事件（本机先前尚未下载对应书包）。
 *
 * 不变量：
 * - 个人同步拉回的 `highlights.member_id` 恒为 `NULL`（本人划线所有权）；
 * - 阅读进度 monotonic 合并（`mergeReadingFurthest` / `mergeReadingResume`），
 *   且本机存在未推 `resume` / `reset` 时保护本地 `resume_*` 与三列本机锚点
 *   （`local_scroll_offset` / `local_char_offset` / `local_anchor_content_hash`）；
 * - 双槽批注三态回放：`string` 更新/复活，`null` 软删对应单槽，`undefined` 保持不动；
 * - 任何外键依赖事件在本机找不到书时写入 `sync_deferred_book_states`，绝不撞外键；
 * - 不修改 `sync_outbox` / `sync_acked_events` 行数（只回填业务表字段）。
 *
 * 平台无关：只依赖 `@glint/core`、数据库驱动抽象与 `highlight-store` 纯判定。
 */
import {
  mergeCardProgress,
  mergeReadingFurthest,
  mergeReadingResume,
  SYNC_SCHEMA_VERSION,
  syncEventSchema,
  type CardProgressStatus,
  type SyncEvent,
} from '@glint/core';

import type { SqliteTransactionExecutor } from '../db/driver';
import { isAnchoredHighlight } from '../db/highlight-store';
import { generateUuidV4 } from '../db/outbox';

/** 投影单条事件时的上下文。 */
export interface ProjectEventContext {
  /** 服务端权威序号（写入业务表 `server_seq`）。 */
  readonly serverSeq: number;
  /** 服务端权威计分日（`YYYY-MM-DD`）。 */
  readonly scoringDate: string;
  /** 服务端收到时间（epoch ms）。 */
  readonly receivedAtMs: number;
  /** 本机投影时钟（测试可注入固定值）。 */
  readonly nowMs: number;
  /** 延迟重放时已确定的本地书 id（跳过按 pack_id 解析）。 */
  readonly forcedLocalBookId?: string;
}

/** 单条事件投影结果。 */
export type ProjectEventOutcome =
  | { readonly status: 'applied' }
  | { readonly status: 'skipped'; readonly reason: string }
  | { readonly status: 'deferred'; readonly packKey: string };

interface BookRow {
  readonly id: string;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
}

interface ProgressRow {
  readonly book_id: string;
  readonly reset_epoch: number;
  readonly furthest_reset_epoch: number;
  readonly furthest_chapter_index: number;
  readonly furthest_paragraph_index: number;
  readonly resume_reset_epoch: number;
  readonly resume_chapter_index: number;
  readonly resume_paragraph_index: number;
  readonly local_scroll_offset: number;
  readonly local_char_offset: number;
  readonly local_anchor_content_hash: string | null;
  readonly updated_at_ms: number;
}

interface HighlightRow {
  readonly id: string;
  readonly book_id: string;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
  readonly is_favorite: number;
  readonly deleted_at_ms: number | null;
  readonly created_at_ms: number;
}

interface NoteSlotRow {
  readonly id: string;
  readonly deleted_at_ms: number | null;
  readonly created_at_ms: number;
}

interface DeferredRow {
  readonly server_seq: number;
  readonly client_event_id: string;
  readonly pack_key: string;
  readonly event_type: string;
  readonly local_date: string;
  readonly historical: number;
  readonly payload_json: string;
  readonly scoring_date: string;
  readonly received_at_ms: number;
}

type DeferrableEventType =
  | 'reading_progress_furthest'
  | 'reading_progress_resume'
  | 'reading_progress_reset'
  | 'highlight_upsert'
  | 'highlight_delete';

const DEFERRABLE_EVENT_TYPES: ReadonlySet<string> = new Set<DeferrableEventType>([
  'reading_progress_furthest',
  'reading_progress_resume',
  'reading_progress_reset',
  'highlight_upsert',
  'highlight_delete',
]);

/* ------------------------------------------------------------------ */
/* 书籍解析与在途事件检查                                               */
/* ------------------------------------------------------------------ */

/** 按 `books.pack_id = bookKey` 优先，其次 `books.id = bookKey` 解析本地书。 */
export async function resolveLocalBookRow(
  executor: SqliteTransactionExecutor,
  bookKey: string,
  forcedLocalBookId?: string,
): Promise<BookRow | null> {
  if (forcedLocalBookId !== undefined) {
    return executor.getFirst<BookRow>(
      'SELECT id, pack_id, pack_version FROM books WHERE id = ?',
      [forcedLocalBookId],
    );
  }
  const byPack = await executor.getFirst<BookRow>(
    'SELECT id, pack_id, pack_version FROM books WHERE pack_id = ? LIMIT 1',
    [bookKey],
  );
  if (byPack !== null) {
    return byPack;
  }
  return executor.getFirst<BookRow>(
    'SELECT id, pack_id, pack_version FROM books WHERE id = ? LIMIT 1',
    [bookKey],
  );
}

interface PendingOutboxLiteRow {
  readonly event_type: string;
  readonly payload_json: string;
  readonly delivery_state: string;
  readonly acked_seq: number | null;
}

/**
 * 保护本机阅读续读进度不被远端旧值回退。
 *
 * 命中任一条件即保护：
 * - 本机存在针对该书的未推送 `reading_progress_resume` / `reading_progress_reset`；
 * - 本机存在针对该书、已被服务端确认但 `acked_seq` 晚于当前远端事件的
 *   `reading_progress_resume` / `reading_progress_reset`（该状态已经生效在本地行里，
 *   而本机自己的 acked 事件在 Pull 第 2 层会被跳过重放，因此不能让更早的远端事件覆盖）。
 *
 * `bookKeys` 可同时包含本地 bookId 与 packId（兼容未归一的历史载荷）。
 */
async function hasProtectedLocalProgress(
  executor: SqliteTransactionExecutor,
  bookKeys: readonly string[],
  incomingServerSeq: number,
): Promise<boolean> {
  const keys = new Set(bookKeys.filter((value) => value.length > 0));
  const rows = await executor.getAll<PendingOutboxLiteRow>(
    `SELECT so.event_type, so.payload_json, so.delivery_state, ack.acked_seq
       FROM sync_outbox so
       LEFT JOIN sync_acked_events ack ON ack.client_event_id = so.client_event_id
      WHERE so.origin = 'local'
        AND so.event_type IN ('reading_progress_resume', 'reading_progress_reset')`,
  );
  for (const row of rows) {
    let matchesBook = false;
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const bookId = (parsed as Record<string, unknown>).bookId;
        if (typeof bookId === 'string' && keys.has(bookId)) {
          matchesBook = true;
        }
      }
    } catch {
      continue;
    }
    if (!matchesBook) {
      continue;
    }
    if (row.delivery_state === 'pending') {
      return true;
    }
    if (
      row.delivery_state === 'acked' &&
      row.acked_seq !== null &&
      incomingServerSeq >= 0 &&
      row.acked_seq > incomingServerSeq
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 划线保护判定（T-VAN-318 / D04）：远端 `highlight_upsert` / `highlight_delete`
 * 是否必须给本机状态让路。命中任一条件即保护：
 * - 本机存在针对该 highlightId 的未推送（pending）`highlight_upsert` / `highlight_delete`；
 * - 本机同 highlightId 的 ACK 事件 `acked_seq` 严格大于远端 `server_seq`（本机
 *   更新的状态已生效，绝不让更早的远端事件覆盖；`acked_seq` 相等视为同一事件，
 *   走幂等重放，不保护）；
 * - 本地划线行已有 `server_seq` 严格大于远端 `server_seq`（该行已被更新的服务端
 *   确认覆盖，旧远端事件不得回退本地行）。
 *
 * 与 `hasProtectedLocalProgress` 同一严谨口径：direct 投影（Pull 第 3 层）与
 * 书包入库后的 deferred replay（`replayDeferredBookStates`）都必须先过这道闸。
 */
export async function hasProtectedLocalHighlight(
  tx: SqliteTransactionExecutor,
  highlightId: string,
  incomingServerSeq: number,
): Promise<boolean> {
  const rows = await tx.getAll<{ readonly payload_json: string }>(
    `SELECT so.payload_json FROM sync_outbox so
       LEFT JOIN sync_acked_events ack ON ack.client_event_id = so.client_event_id
      WHERE so.origin = 'local' AND so.event_type IN ('highlight_upsert', 'highlight_delete')
        AND (so.delivery_state = 'pending'
             OR (so.delivery_state = 'acked' AND ? >= 0 AND ack.acked_seq > ?))`,
    [incomingServerSeq, incomingServerSeq],
  );
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as { highlightId?: unknown } | null;
      if (payload?.highlightId === highlightId) {
        return true;
      }
    } catch {
      // 损坏的历史载荷不阻断拉取。
    }
  }
  const localRow = await tx.getFirst<{ readonly server_seq: number }>(
    'SELECT server_seq FROM highlights WHERE id = ? AND member_id IS NULL AND server_seq > ?',
    [highlightId, incomingServerSeq],
  );
  return incomingServerSeq >= 0 && localRow !== null;
}

/* ------------------------------------------------------------------ */
/* 延迟落表缓冲                                                        */
/* ------------------------------------------------------------------ */

async function writeDeferredEvent(
  tx: SqliteTransactionExecutor,
  event: SyncEvent,
  packKey: string,
  context: Pick<ProjectEventContext, 'serverSeq' | 'scoringDate' | 'receivedAtMs'>,
): Promise<void> {
  await tx.run(
    `INSERT OR IGNORE INTO sync_deferred_book_states (
       server_seq, client_event_id, pack_key, event_type, local_date, historical,
       payload_json, scoring_date, received_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      context.serverSeq,
      event.clientEventId,
      packKey,
      event.type,
      event.localDate,
      event.historical ? 1 : 0,
      JSON.stringify(event.payload),
      context.scoringDate,
      context.receivedAtMs,
    ],
  );
}

/* ------------------------------------------------------------------ */
/* 业务表回填（Push ACK / Pull 第 1、2 层共用）                          */
/* ------------------------------------------------------------------ */

/**
 * 将服务端权威 `server_seq` / `scoring_date` 回填到业务表。
 *
 * - `quiz_attempts` / `review_controls` / `action_checkins` /
 *   `roleplay_summaries` / `highlights` 按 `client_event_id` 回填；
 * - `daily_reading_logs` 按 `reward_client_event_id` 回填。
 *
 * 幂等且只更新已有行，绝不插入新行或删除任何行。
 */
export async function backfillBusinessFields(
  executor: SqliteTransactionExecutor,
  event: SyncEvent,
  serverSeq: number,
  scoringDate: string,
): Promise<void> {
  switch (event.type) {
    case 'quiz_attempt':
      await executor.run(
        'UPDATE quiz_attempts SET server_seq = ?, scoring_date = ? WHERE client_event_id = ?',
        [serverSeq, scoringDate, event.clientEventId],
      );
      return;
    case 'review_control':
      await executor.run(
        'UPDATE review_controls SET server_seq = ? WHERE client_event_id = ?',
        [serverSeq, event.clientEventId],
      );
      return;
    case 'action_checkin':
      await executor.run(
        'UPDATE action_checkins SET server_seq = ?, scoring_date = ? WHERE client_event_id = ?',
        [serverSeq, scoringDate, event.clientEventId],
      );
      return;
    case 'roleplay_completed':
      await executor.run(
        'UPDATE roleplay_summaries SET server_seq = ?, scoring_date = ? WHERE client_event_id = ?',
        [serverSeq, scoringDate, event.clientEventId],
      );
      return;
    case 'daily_reading':
      await executor.run(
        'UPDATE daily_reading_logs SET server_seq = ?, scoring_date = ? WHERE reward_client_event_id = ?',
        [serverSeq, scoringDate, event.clientEventId],
      );
      return;
    case 'highlight_upsert':
    case 'highlight_delete':
      await executor.run(
        'UPDATE highlights SET server_seq = ? WHERE client_event_id = ?',
        [serverSeq, event.clientEventId],
      );
      return;
    default:
      return;
  }
}

/* ------------------------------------------------------------------ */
/* 投影实现                                                            */
/* ------------------------------------------------------------------ */

async function readProgressRow(
  tx: SqliteTransactionExecutor,
  bookId: string,
): Promise<ProgressRow | null> {
  return tx.getFirst<ProgressRow>(
    `SELECT book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
            furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
            resume_paragraph_index, local_scroll_offset, local_char_offset,
            local_anchor_content_hash, updated_at_ms
       FROM reading_progress WHERE book_id = ?`,
    [bookId],
  );
}

async function ensureProgressRow(
  tx: SqliteTransactionExecutor,
  bookId: string,
  nowMs: number,
): Promise<ProgressRow> {
  const existing = await readProgressRow(tx, bookId);
  if (existing !== null) {
    return existing;
  }
  await tx.run(
    `INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, ?)
       ON CONFLICT(book_id) DO NOTHING`,
    [bookId, nowMs],
  );
  const created = await readProgressRow(tx, bookId);
  if (created === null) {
    throw new Error(`reading_progress 初始化失败：${bookId}`);
  }
  return created;
}

async function writeProgressRow(
  tx: SqliteTransactionExecutor,
  row: ProgressRow,
  next: {
    readonly resetEpoch: number;
    readonly furthestResetEpoch: number;
    readonly furthestChapterIndex: number;
    readonly furthestParagraphIndex: number;
    readonly resumeResetEpoch: number;
    readonly resumeChapterIndex: number;
    readonly resumeParagraphIndex: number;
    readonly localScrollOffset: number;
    readonly localCharOffset: number;
    readonly localAnchorContentHash: string | null;
  },
  nowMs: number,
): Promise<void> {
  await tx.run(
    `UPDATE reading_progress
        SET reset_epoch = ?, furthest_reset_epoch = ?, furthest_chapter_index = ?,
            furthest_paragraph_index = ?, resume_reset_epoch = ?, resume_chapter_index = ?,
            resume_paragraph_index = ?, local_scroll_offset = ?, local_char_offset = ?,
            local_anchor_content_hash = ?, updated_at_ms = ?
      WHERE book_id = ?`,
    [
      next.resetEpoch,
      next.furthestResetEpoch,
      next.furthestChapterIndex,
      next.furthestParagraphIndex,
      next.resumeResetEpoch,
      next.resumeChapterIndex,
      next.resumeParagraphIndex,
      next.localScrollOffset,
      next.localCharOffset,
      next.localAnchorContentHash,
      nowMs,
      row.book_id,
    ],
  );
}

async function projectReadingFurthest(
  tx: SqliteTransactionExecutor,
  payload: {
    readonly bookId: string;
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
    readonly resetEpoch: number;
  },
  localBookId: string,
  context: ProjectEventContext,
): Promise<void> {
  const row = await ensureProgressRow(tx, localBookId, context.nowMs);
  const current = {
    resetEpoch: row.furthest_reset_epoch,
    chapterIndex: row.furthest_chapter_index,
    paragraphIndex: row.furthest_paragraph_index,
  };
  const merged = mergeReadingFurthest(current, {
    resetEpoch: payload.resetEpoch,
    chapterIndex: payload.chapterIndex,
    paragraphIndex: payload.paragraphIndex,
  });
  const resetEpoch = Math.max(row.reset_epoch, merged.resetEpoch);
  await writeProgressRow(
    tx,
    row,
    {
      resetEpoch,
      furthestResetEpoch: merged.resetEpoch,
      furthestChapterIndex: merged.chapterIndex,
      furthestParagraphIndex: merged.paragraphIndex,
      resumeResetEpoch: row.resume_reset_epoch,
      resumeChapterIndex: row.resume_chapter_index,
      resumeParagraphIndex: row.resume_paragraph_index,
      localScrollOffset: row.local_scroll_offset,
      localCharOffset: row.local_char_offset,
      localAnchorContentHash: row.local_anchor_content_hash,
    },
    context.nowMs,
  );
}

async function projectReadingResume(
  tx: SqliteTransactionExecutor,
  payload: {
    readonly bookId: string;
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
    readonly resetEpoch: number;
  },
  localBookId: string,
  context: ProjectEventContext,
): Promise<ProjectEventOutcome> {
  const bookRow = await resolveLocalBookRow(tx, payload.bookId, localBookId);
  const keys = [localBookId, payload.bookId, bookRow?.pack_id ?? ''];
  if (await hasProtectedLocalProgress(tx, keys, context.serverSeq)) {
    return { status: 'skipped', reason: 'local_pending_resume' };
  }
  const row = await ensureProgressRow(tx, localBookId, context.nowMs);
  const currentResume = {
    resetEpoch: row.resume_reset_epoch,
    chapterIndex: row.resume_chapter_index,
    paragraphIndex: row.resume_paragraph_index,
  };
  const merged = mergeReadingResume(currentResume, {
    resetEpoch: payload.resetEpoch,
    chapterIndex: payload.chapterIndex,
    paragraphIndex: payload.paragraphIndex,
  });
  const resetEpoch = Math.max(row.reset_epoch, merged.resetEpoch);
  // 只有 resume 的章号或段号实际发生变化时，本机精确锚点（滚动 / 字符 / 正文哈希）
  // 才失效清零；同位置重放或旧轮次被拒绝时保留原三列。
  const resumeMoved =
    merged.chapterIndex !== row.resume_chapter_index ||
    merged.paragraphIndex !== row.resume_paragraph_index;
  await writeProgressRow(
    tx,
    row,
    {
      resetEpoch,
      furthestResetEpoch: row.furthest_reset_epoch,
      furthestChapterIndex: row.furthest_chapter_index,
      furthestParagraphIndex: row.furthest_paragraph_index,
      resumeResetEpoch: merged.resetEpoch,
      resumeChapterIndex: merged.chapterIndex,
      resumeParagraphIndex: merged.paragraphIndex,
      localScrollOffset: resumeMoved ? 0 : row.local_scroll_offset,
      localCharOffset: resumeMoved ? 0 : row.local_char_offset,
      localAnchorContentHash: resumeMoved ? null : row.local_anchor_content_hash,
    },
    context.nowMs,
  );
  return { status: 'applied' };
}

async function projectReadingReset(
  tx: SqliteTransactionExecutor,
  payload: { readonly bookId: string; readonly resetEpoch: number },
  localBookId: string,
  context: ProjectEventContext,
): Promise<ProjectEventOutcome> {
  const row = await ensureProgressRow(tx, localBookId, context.nowMs);
  if (payload.resetEpoch < row.reset_epoch) {
    return { status: 'skipped', reason: 'old_reset_epoch' };
  }
  const bookRow = await resolveLocalBookRow(tx, payload.bookId, localBookId);
  const keys = [localBookId, payload.bookId, bookRow?.pack_id ?? ''];
  const protectResume = await hasProtectedLocalProgress(tx, keys, context.serverSeq);
  const origin = { resetEpoch: payload.resetEpoch, chapterIndex: 0, paragraphIndex: 0 };
  const mergedFurthest = mergeReadingFurthest(
    {
      resetEpoch: row.furthest_reset_epoch,
      chapterIndex: row.furthest_chapter_index,
      paragraphIndex: row.furthest_paragraph_index,
    },
    origin,
  );
  const mergedResume = protectResume
    ? {
        resetEpoch: row.resume_reset_epoch,
        chapterIndex: row.resume_chapter_index,
        paragraphIndex: row.resume_paragraph_index,
      }
    : mergeReadingResume(
        {
          resetEpoch: row.resume_reset_epoch,
          chapterIndex: row.resume_chapter_index,
          paragraphIndex: row.resume_paragraph_index,
        },
        origin,
      );
  await writeProgressRow(
    tx,
    row,
    {
      resetEpoch: Math.max(row.reset_epoch, payload.resetEpoch),
      furthestResetEpoch: mergedFurthest.resetEpoch,
      furthestChapterIndex: mergedFurthest.chapterIndex,
      furthestParagraphIndex: mergedFurthest.paragraphIndex,
      resumeResetEpoch: mergedResume.resetEpoch,
      resumeChapterIndex: mergedResume.chapterIndex,
      resumeParagraphIndex: mergedResume.paragraphIndex,
      localScrollOffset: protectResume ? row.local_scroll_offset : 0,
      localCharOffset: protectResume ? row.local_char_offset : 0,
      localAnchorContentHash: protectResume ? row.local_anchor_content_hash : null,
    },
    context.nowMs,
  );
  return { status: 'applied' };
}

async function applyNoteSlot(
  tx: SqliteTransactionExecutor,
  highlightId: string,
  source: 'user' | 'ai_companion',
  value: string | null | undefined,
  nowMs: number,
): Promise<void> {
  if (value === undefined) {
    return;
  }
  if (value === null) {
    await tx.run(
      `UPDATE highlight_notes
          SET deleted_at_ms = ?, updated_at_ms = ?
        WHERE highlight_id = ? AND source = ? AND deleted_at_ms IS NULL`,
      [nowMs, nowMs, highlightId, source],
    );
    return;
  }
  const rows = await tx.getAll<NoteSlotRow>(
    `SELECT id, deleted_at_ms, created_at_ms FROM highlight_notes
      WHERE highlight_id = ? AND source = ?
      ORDER BY created_at_ms ASC, id ASC`,
    [highlightId, source],
  );
  const active = rows.find((row) => row.deleted_at_ms === null);
  const slot = active ?? rows[0] ?? null;
  if (slot === null) {
    await tx.run(
      `INSERT INTO highlight_notes (
         id, highlight_id, body, source, deleted_at_ms, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      [generateUuidV4(), highlightId, value, source, nowMs, nowMs],
    );
    return;
  }
  await tx.run(
    `UPDATE highlight_notes
        SET body = ?, deleted_at_ms = NULL, updated_at_ms = ?
      WHERE id = ?`,
    [value, nowMs, slot.id],
  );
}

async function projectHighlightUpsert(
  tx: SqliteTransactionExecutor,
  event: SyncEvent & { readonly type: 'highlight_upsert' },
  book: BookRow,
  context: ProjectEventContext,
): Promise<ProjectEventOutcome> {
  const payload = event.payload;
  const existing = await tx.getFirst<HighlightRow>(
    `SELECT id, book_id, pack_id, pack_version, is_favorite, deleted_at_ms, created_at_ms
       FROM highlights WHERE id = ?`,
    [payload.highlightId],
  );
  const packId = payload.packId ?? book.pack_id ?? existing?.pack_id ?? null;
  const packVersion = payload.packVersion ?? book.pack_version ?? existing?.pack_version ?? null;
  const chapter = await tx.getFirst<{ readonly content_hash: string; readonly paragraph_count: number }>(
    `SELECT content_hash, paragraph_count FROM chapters
      WHERE book_id = ? AND chapter_index = ? AND archived = 0`,
    [book.id, payload.chapterIndex],
  );
  let detached = 1;
  if (chapter !== null) {
    const anchored = isAnchoredHighlight(
      {
        detachedToChapterSummary: false,
        chapterContentHash: payload.chapterContentHash,
        paragraphIndex: payload.paragraphIndex,
        packId,
        packVersion,
      },
      {
        packId: book.pack_id,
        packVersion: book.pack_version,
        contentHash: chapter.content_hash,
        paragraphCount: chapter.paragraph_count,
      },
    );
    detached = anchored ? 0 : 1;
  }
  const isFavorite = payload.isFavorite ?? (existing === null ? true : existing.is_favorite === 1);
  const sharedToClub = payload.sharedToClub ? 1 : 0;
  if (existing === null) {
    await tx.run(
      `INSERT INTO highlights (
         id, book_id, member_id, chapter_index, paragraph_index, quote,
         pack_id, pack_version, chapter_content_hash, detached_to_chapter_summary,
         is_favorite, shared_to_club, client_event_id, server_seq,
         deleted_at_ms, created_at_ms, updated_at_ms
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        payload.highlightId,
        book.id,
        payload.chapterIndex,
        payload.paragraphIndex,
        payload.quote,
        packId,
        packVersion,
        payload.chapterContentHash,
        detached,
        isFavorite ? 1 : 0,
        sharedToClub,
        event.clientEventId,
        context.serverSeq,
        context.nowMs,
        context.nowMs,
      ],
    );
  } else {
    await tx.run(
      `UPDATE highlights
          SET book_id = ?, chapter_index = ?, paragraph_index = ?, quote = ?,
              pack_id = ?, pack_version = ?, chapter_content_hash = ?,
              detached_to_chapter_summary = ?, is_favorite = ?, shared_to_club = ?,
              client_event_id = ?, server_seq = ?, deleted_at_ms = NULL, updated_at_ms = ?
        WHERE id = ? AND member_id IS NULL`,
      [
        book.id,
        payload.chapterIndex,
        payload.paragraphIndex,
        payload.quote,
        packId,
        packVersion,
        payload.chapterContentHash,
        detached,
        isFavorite ? 1 : 0,
        sharedToClub,
        event.clientEventId,
        context.serverSeq,
        context.nowMs,
        payload.highlightId,
      ],
    );
  }
  await applyNoteSlot(tx, payload.highlightId, 'user', payload.userNote, context.nowMs);
  await applyNoteSlot(tx, payload.highlightId, 'ai_companion', payload.aiCompanionNote, context.nowMs);
  return { status: 'applied' };
}

async function projectHighlightDelete(
  tx: SqliteTransactionExecutor,
  event: SyncEvent & { readonly type: 'highlight_delete' },
  context: ProjectEventContext,
): Promise<ProjectEventOutcome> {
  const highlightId = event.payload.highlightId;
  const existing = await tx.getFirst<{ readonly id: string; readonly deleted_at_ms: number | null }>(
    'SELECT id, deleted_at_ms FROM highlights WHERE id = ? AND member_id IS NULL',
    [highlightId],
  );
  if (existing !== null) {
    await tx.run(
      `UPDATE highlights
          SET deleted_at_ms = ?, updated_at_ms = ?, server_seq = ?
        WHERE id = ? AND member_id IS NULL AND deleted_at_ms IS NULL`,
      [context.nowMs, context.nowMs, context.serverSeq, highlightId],
    );
    await tx.run(
      `UPDATE highlight_notes
          SET deleted_at_ms = ?, updated_at_ms = ?
        WHERE highlight_id = ? AND deleted_at_ms IS NULL`,
      [context.nowMs, context.nowMs, highlightId],
    );
    return { status: 'applied' };
  }
  // 本地还没有这条划线：若延迟缓冲里已有同 highlightId 的 upsert，把删除也按同一 pack_key 暂存。
  const deferredUpserts = await tx.getAll<DeferredRow>(
    `SELECT server_seq, client_event_id, pack_key, event_type, local_date, historical,
            payload_json, scoring_date, received_at_ms
       FROM sync_deferred_book_states
      WHERE event_type = 'highlight_upsert'
      ORDER BY server_seq ASC`,
  );
  for (const row of deferredUpserts) {
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as { highlightId?: unknown }).highlightId === highlightId
      ) {
        await writeDeferredEvent(tx, event, row.pack_key, context);
        return { status: 'deferred', packKey: row.pack_key };
      }
    } catch {
      // 坏行跳过
    }
  }
  return { status: 'skipped', reason: 'highlight_not_found' };
}

async function readOutboxLocalSeqByEventId(
  tx: SqliteTransactionExecutor,
  clientEventId: string,
): Promise<number | null> {
  const row = await tx.getFirst<{ readonly local_seq: number }>(
    'SELECT local_seq FROM sync_outbox WHERE client_event_id = ?',
    [clientEventId],
  );
  return row?.local_seq ?? null;
}

/**
 * 将一条已通过协议校验的远端事件投影到本地业务表（第 3 层）。
 *
 * `recordPulledSyncEvents` 须已在同一事务内完成，确保映射表已含该事件。
 */
export async function projectEventIntoLocal(
  tx: SqliteTransactionExecutor,
  event: SyncEvent,
  context: ProjectEventContext,
): Promise<ProjectEventOutcome> {
  switch (event.type) {
    case 'reading_progress_furthest': {
      const book = await resolveLocalBookRow(tx, event.payload.bookId, context.forcedLocalBookId);
      if (book === null) {
        await writeDeferredEvent(tx, event, event.payload.bookId, context);
        return { status: 'deferred', packKey: event.payload.bookId };
      }
      await projectReadingFurthest(tx, event.payload, book.id, context);
      return { status: 'applied' };
    }
    case 'reading_progress_resume': {
      const book = await resolveLocalBookRow(tx, event.payload.bookId, context.forcedLocalBookId);
      if (book === null) {
        await writeDeferredEvent(tx, event, event.payload.bookId, context);
        return { status: 'deferred', packKey: event.payload.bookId };
      }
      return projectReadingResume(tx, event.payload, book.id, context);
    }
    case 'reading_progress_reset': {
      const book = await resolveLocalBookRow(tx, event.payload.bookId, context.forcedLocalBookId);
      if (book === null) {
        await writeDeferredEvent(tx, event, event.payload.bookId, context);
        return { status: 'deferred', packKey: event.payload.bookId };
      }
      return projectReadingReset(tx, event.payload, book.id, context);
    }
    case 'highlight_upsert': {
      const payload = event.payload;
      if (await hasProtectedLocalHighlight(tx, payload.highlightId, context.serverSeq)) {
        return { status: 'skipped', reason: 'local_pending_highlight' };
      }
      const book = await resolveLocalBookRow(tx, payload.bookId, context.forcedLocalBookId);
      if (book === null) {
        await writeDeferredEvent(tx, event, payload.bookId, context);
        return { status: 'deferred', packKey: payload.bookId };
      }
      return projectHighlightUpsert(tx, event, book, context);
    }
    case 'highlight_delete':
      if (await hasProtectedLocalHighlight(tx, event.payload.highlightId, context.serverSeq)) {
        return { status: 'skipped', reason: 'local_pending_highlight' };
      }
      return projectHighlightDelete(tx, event, context);
    case 'quiz_attempt': {
      const payload = event.payload;
      const book = payload.bookId === undefined
        ? null
        : await resolveLocalBookRow(tx, payload.bookId, context.forcedLocalBookId);
      const bookId = book?.id ?? payload.bookId ?? '';
      const localSeq = (await readOutboxLocalSeqByEventId(tx, event.clientEventId)) ?? context.serverSeq;
      await tx.run(
        `INSERT OR IGNORE INTO quiz_attempts (
           client_event_id, local_seq, server_seq, book_id, question_id, question_type,
           status, is_correct, selected_option_index, selected_boolean, user_answer_text,
           ai_score, ai_feedback, self_rated_mastered, answered_local_date, scoring_date,
           historical, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?)`,
        [
          event.clientEventId,
          localSeq,
          context.serverSeq,
          bookId,
          payload.questionId,
          payload.questionType,
          payload.status,
          payload.isCorrect === null ? null : payload.isCorrect ? 1 : 0,
          payload.aiScore,
          payload.selfRatedMastered ? 1 : 0,
          event.localDate,
          context.scoringDate,
          event.historical ? 1 : 0,
          context.receivedAtMs,
        ],
      );
      return { status: 'applied' };
    }
    case 'review_control': {
      const payload = event.payload;
      const book = payload.bookId === undefined
        ? null
        : await resolveLocalBookRow(tx, payload.bookId, context.forcedLocalBookId);
      const bookId = book?.id ?? payload.bookId ?? '';
      const localSeq = (await readOutboxLocalSeqByEventId(tx, event.clientEventId)) ?? context.serverSeq;
      await tx.run(
        `INSERT OR IGNORE INTO review_controls (
           client_event_id, local_seq, server_seq, book_id, question_id, action,
           local_date, historical, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.clientEventId,
          localSeq,
          context.serverSeq,
          bookId,
          payload.questionId,
          payload.action,
          event.localDate,
          event.historical ? 1 : 0,
          context.receivedAtMs,
        ],
      );
      return { status: 'applied' };
    }
    case 'card_progress': {
      const payload = event.payload;
      const book = payload.bookId === undefined
        ? null
        : await resolveLocalBookRow(tx, payload.bookId, context.forcedLocalBookId);
      const bookId = book?.id ?? payload.bookId ?? '';
      const existing = await tx.getFirst<{ readonly status: string }>(
        'SELECT status FROM card_progress WHERE book_id = ? AND card_id = ?',
        [bookId, payload.cardId],
      );
      const current: CardProgressStatus =
        existing?.status === 'viewed' || existing?.status === 'understood' || existing?.status === 'unseen'
          ? existing.status
          : 'unseen';
      const merged = mergeCardProgress(
        { cardId: payload.cardId, status: current },
        { cardId: payload.cardId, status: payload.status },
      );
      await tx.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(book_id, card_id) DO UPDATE SET
           status = excluded.status,
           updated_at_ms = excluded.updated_at_ms`,
        [bookId, payload.cardId, merged.status, context.nowMs],
      );
      return { status: 'applied' };
    }
    case 'action_checkin': {
      const payload = event.payload;
      const book = payload.bookId === undefined
        ? null
        : await resolveLocalBookRow(tx, payload.bookId, context.forcedLocalBookId);
      const bookId = book?.id ?? payload.bookId ?? null;
      const localSeq = (await readOutboxLocalSeqByEventId(tx, event.clientEventId)) ?? context.serverSeq;
      await tx.run(
        `INSERT OR IGNORE INTO action_checkins (
           client_event_id, local_seq, server_seq, action_id, book_id, title, note,
           shared_to_club, local_date, scoring_date, historical, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.clientEventId,
          localSeq,
          context.serverSeq,
          payload.actionId,
          bookId,
          payload.title ?? null,
          payload.note ?? null,
          payload.sharedToClub ? 1 : 0,
          event.localDate,
          context.scoringDate,
          event.historical ? 1 : 0,
          context.receivedAtMs,
        ],
      );
      return { status: 'applied' };
    }
    case 'roleplay_completed': {
      const payload = event.payload;
      const book = payload.bookId === undefined
        ? null
        : await resolveLocalBookRow(tx, payload.bookId, context.forcedLocalBookId);
      const bookId = book?.id ?? payload.bookId ?? null;
      const localSeq = (await readOutboxLocalSeqByEventId(tx, event.clientEventId)) ?? context.serverSeq;
      await tx.run(
        `INSERT OR IGNORE INTO roleplay_summaries (
           client_event_id, local_seq, server_seq, book_id, scenario_id, turns, score,
           highlight_feedback, improvement_tip, transcript_json, local_date, scoring_date,
           historical, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, ?, ?, ?)`,
        [
          event.clientEventId,
          localSeq,
          context.serverSeq,
          bookId,
          payload.scenarioId,
          payload.turns,
          payload.score ?? null,
          event.localDate,
          context.scoringDate,
          event.historical ? 1 : 0,
          context.receivedAtMs,
        ],
      );
      return { status: 'applied' };
    }
    case 'daily_reading': {
      const payload = event.payload;
      const localDate = event.localDate;
      const existing = await tx.getFirst<{
        readonly active_seconds: number;
        readonly reward_client_event_id: string | null;
        readonly scoring_date: string | null;
        readonly server_seq: number | null;
      }>(
        `SELECT active_seconds, reward_client_event_id, scoring_date, server_seq
           FROM daily_reading_logs WHERE local_date = ?`,
        [localDate],
      );
      const activeSeconds = Math.max(existing?.active_seconds ?? 0, payload.activeSeconds);
      let rewardClientEventId = existing?.reward_client_event_id ?? null;
      if (rewardClientEventId === null) {
        const boundElsewhere = await tx.getFirst<{ readonly local_date: string }>(
          `SELECT local_date FROM daily_reading_logs
            WHERE reward_client_event_id = ? AND local_date != ?`,
          [event.clientEventId, localDate],
        );
        if (boundElsewhere === null) {
          rewardClientEventId = event.clientEventId;
        }
      }
      const scoringDate = existing?.scoring_date ?? context.scoringDate;
      const serverSeq = existing?.server_seq ?? context.serverSeq;
      await tx.run(
        `INSERT INTO daily_reading_logs (
           local_date, active_seconds, reward_client_event_id, scoring_date, server_seq, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(local_date) DO UPDATE SET
           active_seconds = excluded.active_seconds,
           reward_client_event_id = excluded.reward_client_event_id,
           scoring_date = excluded.scoring_date,
           server_seq = excluded.server_seq,
           updated_at_ms = excluded.updated_at_ms`,
        [localDate, activeSeconds, rewardClientEventId, scoringDate, serverSeq, context.nowMs],
      );
      return { status: 'applied' };
    }
    case 'club_poke':
      return { status: 'skipped', reason: 'club_poke_not_local' };
    default:
      return { status: 'skipped', reason: 'unknown_event_type' };
  }
}

/* ------------------------------------------------------------------ */
/* 书包入库后的延迟缓冲重放                                             */
/* ------------------------------------------------------------------ */

/**
 * 在 `upsertBookPack` 同一事务内重放该书包的延迟缓冲事件。
 *
 * - 逐条按 `server_seq ASC` 投影到当前 `bookId`；
 * - 全部处理完后删除该 `pack_key` 的暂存行；
 * - 若 `bookId !== packId`，把五张表里暂以 `packId` 落库的 `book_id` 归一为 `bookId`。
 *
 * 返回重放的事件条数。
 */
export async function replayDeferredBookStates(
  tx: SqliteTransactionExecutor,
  bookId: string,
  packId: string,
  nowMs: number,
): Promise<number> {
  const rows = await tx.getAll<DeferredRow>(
    `SELECT server_seq, client_event_id, pack_key, event_type, local_date, historical,
            payload_json, scoring_date, received_at_ms
       FROM sync_deferred_book_states
      WHERE pack_key = ?
      ORDER BY server_seq ASC`,
    [packId],
  );
  let replayed = 0;
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    const parsed = syncEventSchema.safeParse({
      clientEventId: row.client_event_id,
      schemaVersion: SYNC_SCHEMA_VERSION,
      localDate: row.local_date,
      historical: row.historical === 1,
      type: row.event_type,
      payload,
    });
    if (!parsed.success) {
      continue;
    }
    const outcome = await projectEventIntoLocal(tx, parsed.data, {
      serverSeq: row.server_seq,
      scoringDate: row.scoring_date,
      receivedAtMs: row.received_at_ms,
      nowMs: Math.max(nowMs, row.received_at_ms),
      forcedLocalBookId: bookId,
    });
    if (outcome.status === 'applied') {
      replayed += 1;
    }
  }
  await tx.run('DELETE FROM sync_deferred_book_states WHERE pack_key = ?', [packId]);
  if (bookId !== packId) {
    await tx.run('UPDATE quiz_attempts SET book_id = ? WHERE book_id = ?', [bookId, packId]);
    await tx.run('UPDATE review_controls SET book_id = ? WHERE book_id = ?', [bookId, packId]);
    // card_progress 主键是 (book_id, card_id)：绑定题包前本机可能已用本地 bookId
    // 写过同卡进度，直接 UPDATE 会撞唯一约束。逐卡按单调取大合并后再删旧行。
    const packCardRows = await tx.getAll<{
      readonly card_id: string;
      readonly status: CardProgressStatus;
      readonly updated_at_ms: number;
    }>(
      'SELECT card_id, status, updated_at_ms FROM card_progress WHERE book_id = ?',
      [packId],
    );
    for (const row of packCardRows) {
      const existing = await tx.getFirst<{ readonly status: CardProgressStatus }>(
        'SELECT status FROM card_progress WHERE book_id = ? AND card_id = ?',
        [bookId, row.card_id],
      );
      const merged =
        existing === null
          ? { cardId: row.card_id, status: row.status }
          : mergeCardProgress(
              { cardId: row.card_id, status: existing.status },
              { cardId: row.card_id, status: row.status },
            );
      await tx.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(book_id, card_id) DO UPDATE SET
           status = excluded.status,
           updated_at_ms = MAX(card_progress.updated_at_ms, excluded.updated_at_ms)`,
        [bookId, row.card_id, merged.status, row.updated_at_ms],
      );
    }
    await tx.run('DELETE FROM card_progress WHERE book_id = ?', [packId]);
    await tx.run('UPDATE action_checkins SET book_id = ? WHERE book_id = ?', [bookId, packId]);
    await tx.run('UPDATE roleplay_summaries SET book_id = ? WHERE book_id = ?', [bookId, packId]);
  }
  return replayed;
}

/** 延迟缓冲事件是否属于可延迟类型（导出给引擎诊断用）。 */
export function isDeferrableEventType(eventType: string): boolean {
  return DEFERRABLE_EVENT_TYPES.has(eventType);
}
