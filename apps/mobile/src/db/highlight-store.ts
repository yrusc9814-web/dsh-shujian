/**
 * 阅读器划线 / 批注持久化服务（VAN-242）。
 *
 * 责任边界：
 * - `upsertParagraphHighlight`：单笔事务内「入队 `highlight_upsert` + 写 `highlights`
 *   + 维护 `highlight_notes`」，同段幂等复用同一条划线；
 * - `softDeleteHighlight`：单笔事务内入队 `highlight_delete` 并软删划线及其全部批注，
 *   重复删除直接返回 `{ deleted: false }`，绝不重复发事件；
 * - `listChapterHighlights`：一次读出本章全部活跃划线与批注，按「精确挂载 /
 *   本章批注汇总」两桶纯元数据分桶（零全文搜索、零错位挂段）；
 * - `listBookFavoriteHighlights`：全部活跃收藏金句（供 VAN-247 金句本复用）。
 *
 * 协议红线（`@glint/core` 的 `z.strictObject`）：
 * - `note` 只在非空时出现；只划线不写想法时 payload 中必须完全没有 `note` 键；
 * - `packId` / `packVersion` 只在书籍真实绑定书包时出现，本地导入书一律省略；
 * - 所有写入与事件入队同事务，任一步失败整笔回滚。
 *
 * 平台无关：只面向 `SqliteDriver`，Node `node:sqlite` 与真机 `expo-sqlite`
 * 运行同一套 SQL。本文件不触碰任何原生 API、不做全文字符串搜索。
 */
import { localDateSchema } from '@glint/core';

import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import { executeAtomicSyncWrite, generateUuidV4 } from './outbox';

/** 批注来源：本机用户 / AI 伴读（VAN-243 直接复用 `ai_companion`）。 */
export type HighlightNoteSource = 'user' | 'ai_companion';

/** 一条未删除的批注。 */
export interface HighlightNoteRecord {
  readonly id: string;
  readonly highlightId: string;
  readonly body: string;
  readonly source: HighlightNoteSource;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** 新建 / 更新段落划线的入参。 */
export interface UpsertParagraphHighlightInput {
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  /** 划线引文（段落原文）：trim 后必须非空。 */
  readonly quote: string;
  /** 用户想法；`null` / 空串 / 纯空白都视为「没有想法」。 */
  readonly note?: string | null;  /** 是否收藏金句；新建时默认 `true`。 */
  readonly isFavorite?: boolean;
  /** 是否共享到书院亲友圈；默认 `false`。 */
  readonly sharedToClub?: boolean;
  /**
   * 批注来源，默认 `user`。
   *
   * `ai_companion` 时把想法写进一条 `source = 'ai_companion'` 的批注槽位，
   * 不会覆盖用户自己的主批注；下一单 VAN-243 直接传入即可。
   */
  readonly noteSource?: HighlightNoteSource;
  /** 显式指定划线 id（更新既有划线时传）；省略则按「同段活跃划线」幂等复用。 */
  readonly highlightId?: string;
  readonly localDate: string;
  readonly nowMs?: number;
}

/** 新建 / 更新结果。 */
export interface UpsertParagraphHighlightResult {
  readonly highlightId: string;
  /** 本次是否新建了划线（复用既有划线 / 显式 id 命中既有行时为 false）。 */
  readonly created: boolean;
  readonly isFavorite: boolean;
  readonly sharedToClub: boolean;
  /** 合并后的想法摘要（用户批注在前、AI 批注在后，`\n\n` 分隔）；为空串表示没有想法。 */
  readonly noteSummary: string;
  /** 写入后的全部活跃批注（按创建时间升序）。 */
  readonly notes: readonly HighlightNoteRecord[];
  readonly clientEventId: string;
  readonly localSeq: number;
}

/** 软删除结果。 */
export interface SoftDeleteHighlightResult {
  readonly deleted: boolean;
  /** 真正删除时才有事件 id / 序号；幂等重删为 null。 */
  readonly clientEventId: string | null;
  readonly localSeq: number | null;
}

/** 本章一条活跃划线（含批注）。 */
export interface ChapterHighlightRecord {
  readonly id: string;
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quote: string;
  readonly packId: string | null;
  readonly packVersion: number | null;
  readonly chapterContentHash: string;
  readonly detachedToChapterSummary: boolean;
  readonly isFavorite: boolean;
  readonly sharedToClub: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly notes: readonly HighlightNoteRecord[];
}

/** 本章划线与批注的分桶结果。 */
export interface ChapterHighlightsResult {
  readonly bookId: string;
  readonly bookPackId: string | null;
  readonly bookPackVersion: number | null;
  readonly chapterIndex: number;
  /** 当前活跃章节元数据；章节已归档 / 被删除时为 null（本章划线全部进 summary 桶）。 */
  readonly chapter: { readonly contentHash: string; readonly paragraphCount: number } | null;
  /** 精确挂载：同章节内容哈希 + 版本兼容 + 段落下标有效。 */
  readonly anchored: readonly ChapterHighlightRecord[];
  /** 本章批注汇总：其余一切未软删的本章划线（版本升级 / 哈希变化 / 段落越界）。 */
  readonly summary: readonly ChapterHighlightRecord[];
}

/** 全书收藏金句（供金句本复用）。 */
export interface FavoriteHighlightRecord extends ChapterHighlightRecord {
  readonly bookTitle: string;
}

/* ------------------------------------------------------------------ */
/* SQLite 行类型                                                       */
/* ------------------------------------------------------------------ */

interface BookPackRow {
  readonly id: string;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
}

interface ChapterHashRow {
  readonly content_hash: string;
  readonly paragraph_count: number;
}

interface HighlightRow {
  readonly id: string;
  readonly book_id: string;
  readonly chapter_index: number;
  readonly paragraph_index: number;
  readonly quote: string;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
  readonly chapter_content_hash: string;
  readonly detached_to_chapter_summary: number;
  readonly is_favorite: number;
  readonly shared_to_club: number;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

interface FavoriteHighlightRow extends HighlightRow {
  readonly book_title: string;
}

interface NoteRow {
  readonly id: string;
  readonly highlight_id: string;
  readonly body: string;
  readonly source: string;
  readonly deleted_at_ms: number | null;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

const HIGHLIGHT_COLUMNS = `id, book_id, chapter_index, paragraph_index, quote,
  pack_id, pack_version, chapter_content_hash, detached_to_chapter_summary,
  is_favorite, shared_to_club, created_at_ms, updated_at_ms`;

const NOTE_COLUMNS = `id, highlight_id, body, source, deleted_at_ms, created_at_ms, updated_at_ms`;

/* ------------------------------------------------------------------ */
/* 纯工具                                                             */
/* ------------------------------------------------------------------ */

function requireNonNegativeInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负整数，收到：${String(value)}`);
  }
  return value;
}

function normalizeNote(value: string | null | undefined): string {
  return (value ?? '').trim();
}

function isNoteSource(value: string): value is HighlightNoteSource {
  return value === 'user' || value === 'ai_companion';
}

/** `HighlightRow` → 对外记录（批注由调用方补齐）。 */
function toHighlightRecord(row: HighlightRow): Omit<ChapterHighlightRecord, 'notes'> {
  return {
    id: row.id,
    bookId: row.book_id,
    chapterIndex: row.chapter_index,
    paragraphIndex: row.paragraph_index,
    quote: row.quote,
    packId: row.pack_id,
    packVersion: row.pack_version,
    chapterContentHash: row.chapter_content_hash,
    detachedToChapterSummary: row.detached_to_chapter_summary === 1,
    isFavorite: row.is_favorite === 1,
    sharedToClub: row.shared_to_club === 1,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function toNoteRecord(row: NoteRow): HighlightNoteRecord {
  return {
    id: row.id,
    highlightId: row.highlight_id,
    body: row.body,
    source: isNoteSource(row.source) ? row.source : 'user',
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

/** 合并用户批注与 AI 批注：用户在前，AI 按时间顺序，`\n\n` 分隔。 */
export function composeHighlightNoteSummary(
  userNote: string,
  aiNotes: readonly string[],
): string {
  const parts: string[] = [];
  const trimmedUser = userNote.trim();
  if (trimmedUser.length > 0) {
    parts.push(trimmedUser);
  }
  for (const ai of aiNotes) {
    const trimmed = ai.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
  }
  return parts.join('\n\n');
}

/** 分桶用的划线元数据。 */
export interface HighlightBucketMetadata {
  readonly detachedToChapterSummary: boolean;
  readonly chapterContentHash: string;
  readonly paragraphIndex: number;
  readonly packId: string | null;
  readonly packVersion: number | null;
}

/** 分桶用的书籍 / 章节上下文。 */
export interface HighlightBucketContext {
  readonly packId: string | null;
  readonly packVersion: number | null;
  readonly contentHash: string;
  readonly paragraphCount: number;
}

/**
 * 纯元数据判定：这条划线能否精确挂到当前章当前段。
 *
 * 任一条件不满足都进「本章批注汇总」：已标脱离、章节哈希不同、书包 id / 版本
 * 不兼容（仅当双方都绑定了 pack_id 时才要求）、段落索引越界。
 * 绝不比较正文文本，绝不跑全文搜索。
 */
export function isAnchoredHighlight(
  row: HighlightBucketMetadata,
  context: HighlightBucketContext,
): boolean {
  if (row.detachedToChapterSummary) {
    return false;
  }
  if (row.chapterContentHash !== context.contentHash) {
    return false;
  }
  if (
    row.packId !== null &&
    context.packId !== null &&
    (row.packId !== context.packId || row.packVersion !== context.packVersion)
  ) {
    return false;
  }
  return row.paragraphIndex >= 0 && row.paragraphIndex < context.paragraphCount;
}

/* ------------------------------------------------------------------ */
/* 批注读写                                                           */
/* ------------------------------------------------------------------ */

/** 读某条划线的全部批注行（含软删，供槽位决策）。 */
async function readAllNoteRows(
  executor: SqliteTransactionExecutor,
  highlightId: string,
): Promise<NoteRow[]> {
  return executor.getAll<NoteRow>(
    `SELECT ${NOTE_COLUMNS} FROM highlight_notes
      WHERE highlight_id = ?
      ORDER BY created_at_ms ASC, id ASC`,
    [highlightId],
  );
}

/** 读某条划线的全部未删除批注。 */
async function readActiveNotes(
  executor: SqliteTransactionExecutor,
  highlightId: string,
): Promise<HighlightNoteRecord[]> {
  const rows = await executor.getAll<NoteRow>(
    `SELECT ${NOTE_COLUMNS} FROM highlight_notes
      WHERE highlight_id = ? AND deleted_at_ms IS NULL
      ORDER BY created_at_ms ASC, id ASC`,
    [highlightId],
  );
  return rows.map(toNoteRecord);
}

/** 取某来源的批注槽位：优先未删的最早一行，其次已删的最早一行。 */
function pickNoteSlot(rows: readonly NoteRow[], source: HighlightNoteSource): NoteRow | null {
  const sameSource = rows.filter((row) => row.source === source);
  const active = sameSource.find((row) => row.deleted_at_ms === null);
  if (active !== undefined) {
    return active;
  }
  return sameSource[0] ?? null;
}

/** 写一条批注槽位（有则复活更新，无则插入）。 */
async function upsertNoteSlot(
  executor: SqliteTransactionExecutor,
  input: {
    readonly slot: NoteRow | null;
    readonly highlightId: string;
    readonly source: HighlightNoteSource;
    readonly body: string;
    readonly nowMs: number;
  },
): Promise<void> {
  if (input.slot === null) {
    await executor.run(
      `INSERT INTO highlight_notes (
         id, highlight_id, body, source, deleted_at_ms, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      [generateUuidV4(), input.highlightId, input.body, input.source, input.nowMs, input.nowMs],
    );
    return;
  }
  await executor.run(
    `UPDATE highlight_notes
        SET body = ?, deleted_at_ms = NULL, updated_at_ms = ?
      WHERE id = ?`,
    [input.body, input.nowMs, input.slot.id],
  );
}

/* ------------------------------------------------------------------ */
/* 新建 / 更新                                                        */
/* ------------------------------------------------------------------ */

/**
 * 新建或更新一条段落划线与想法（单笔原子事务）。
 *
 * 幂等规则：未显式传 `highlightId` 时，先按
 * `(book_id, chapter_index, paragraph_index, chapter_content_hash)` 找当前本机用户
 * 的活跃划线并复用其 id，同一段反复点按永远不会产生重复行。
 */
export async function upsertParagraphHighlight(
  driver: SqliteDriver,
  input: UpsertParagraphHighlightInput,
): Promise<UpsertParagraphHighlightResult> {
  const localDate = localDateSchema.parse(input.localDate);
  const bookId = input.bookId.trim();
  if (bookId.length === 0) {
    throw new Error('划线写入缺少 bookId');
  }
  const chapterIndex = requireNonNegativeInt(input.chapterIndex, 'chapterIndex');
  const paragraphIndex = requireNonNegativeInt(input.paragraphIndex, 'paragraphIndex');
  const quote = input.quote.trim();
  if (quote.length === 0) {
    throw new Error('划线引文不能为空');
  }
  const trimmedNote = normalizeNote(input.note);
  const noteSource = input.noteSource ?? 'user';
  const isFavorite = input.isFavorite ?? true;
  const sharedToClub = input.sharedToClub ?? false;
  const explicitId = input.highlightId?.trim() ?? '';

  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const book = await tx.getFirst<BookPackRow>(
        'SELECT id, pack_id, pack_version FROM books WHERE id = ? AND archived = 0',
        [bookId],
      );
      if (book === null) {
        throw new Error(`书籍不存在或已归档，无法写划线：${bookId}`);
      }
      const chapter = await tx.getFirst<ChapterHashRow>(
        `SELECT content_hash, paragraph_count FROM chapters
          WHERE book_id = ? AND chapter_index = ? AND archived = 0`,
        [bookId, chapterIndex],
      );
      if (chapter === null) {
        throw new Error(`第 ${chapterIndex + 1} 章不存在或已归档，无法写划线`);
      }
      if (paragraphIndex >= Math.max(0, chapter.paragraph_count)) {
        throw new Error(
          `段落索引越界：第 ${chapterIndex + 1} 章只有 ${chapter.paragraph_count} 段，收到 ${paragraphIndex}`,
        );
      }

      let highlightId = explicitId;
      let created = true;
      if (highlightId.length > 0) {
        const existingById = await tx.getFirst<HighlightRow>(
          `SELECT ${HIGHLIGHT_COLUMNS} FROM highlights WHERE id = ?`,
          [highlightId],
        );
        if (existingById !== null && existingById.book_id !== bookId) {
          // 跨书写入是调用方 bug：宁可整笔回滚，也不把 A 书的划线搬到 B 书。
          throw new Error(`划线 ${highlightId} 属于另一本书，拒绝跨书写入`);
        }
        created = existingById === null;
      } else {
        const existing = await tx.getFirst<HighlightRow>(
          `SELECT ${HIGHLIGHT_COLUMNS} FROM highlights
            WHERE book_id = ? AND chapter_index = ? AND paragraph_index = ?
              AND chapter_content_hash = ?
              AND member_id IS NULL AND deleted_at_ms IS NULL
              AND detached_to_chapter_summary = 0
            ORDER BY updated_at_ms DESC, created_at_ms DESC
            LIMIT 1`,
          [bookId, chapterIndex, paragraphIndex, chapter.content_hash],
        );
        highlightId = existing?.id ?? generateUuidV4();
        created = existing === null;
      }

      // 先在内存里推演写入后的批注状态，保证同步事件里的 note 与落库内容一致。
      const allNotes = highlightId.length > 0 ? await readAllNoteRows(tx, highlightId) : [];
      const activeNotes = allNotes.filter((row) => row.deleted_at_ms === null);
      const activeUserNote = activeNotes.find((row) => row.source === 'user');
      const activeAiNotes = activeNotes
        .filter((row) => row.source === 'ai_companion')
        .map((row) => row.body);
      const plannedUserNote =
        noteSource === 'user' ? trimmedNote : (activeUserNote?.body ?? '');
      let plannedAiNotes = activeAiNotes;
      if (noteSource === 'ai_companion' && trimmedNote.length > 0) {
        plannedAiNotes =
          activeAiNotes.length === 0 ? [trimmedNote] : [trimmedNote, ...activeAiNotes.slice(1)];
      }
      const noteSummary = composeHighlightNoteSummary(plannedUserNote, plannedAiNotes);

      const packId = book.pack_id === null || book.pack_id.trim().length === 0 ? null : book.pack_id;
      const packVersion =
        book.pack_version !== null &&
        Number.isInteger(book.pack_version) &&
        book.pack_version > 0
          ? book.pack_version
          : null;

      const { event, localSeq } = await enqueueSyncEvent({
        type: 'highlight_upsert',
        localDate,
        payload: {
          highlightId,
          bookId,
          chapterIndex,
          paragraphIndex,
          quote,
          chapterContentHash: chapter.content_hash,
          sharedToClub,
          ...(noteSummary.length > 0 ? { note: noteSummary } : {}),
          ...(packId !== null ? { packId } : {}),
          ...(packVersion !== null ? { packVersion } : {}),
        },
      });

      await tx.run(
        `INSERT INTO highlights (
           id, book_id, member_id, chapter_index, paragraph_index, quote,
           pack_id, pack_version, chapter_content_hash, detached_to_chapter_summary,
           is_favorite, shared_to_club, client_event_id, server_seq,
           deleted_at_ms, created_at_ms, updated_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           chapter_index = excluded.chapter_index,
           paragraph_index = excluded.paragraph_index,
           quote = excluded.quote,
           pack_id = excluded.pack_id,
           pack_version = excluded.pack_version,
           chapter_content_hash = excluded.chapter_content_hash,
           detached_to_chapter_summary = 0,
           is_favorite = excluded.is_favorite,
           shared_to_club = excluded.shared_to_club,
           client_event_id = excluded.client_event_id,
           server_seq = NULL,
           deleted_at_ms = NULL,
           updated_at_ms = excluded.updated_at_ms`,
        [
          highlightId,
          bookId,
          chapterIndex,
          paragraphIndex,
          quote,
          packId,
          packVersion,
          chapter.content_hash,
          isFavorite ? 1 : 0,
          sharedToClub ? 1 : 0,
          event.clientEventId,
          nowMs,
          nowMs,
        ],
      );

      if (noteSource === 'user') {
        if (trimmedNote.length === 0) {
          await tx.run(
            `UPDATE highlight_notes
                SET deleted_at_ms = ?, updated_at_ms = ?
              WHERE highlight_id = ? AND source = 'user' AND deleted_at_ms IS NULL`,
            [nowMs, nowMs, highlightId],
          );
        } else {
          await upsertNoteSlot(tx, {
            slot: pickNoteSlot(allNotes, 'user'),
            highlightId,
            source: 'user',
            body: trimmedNote,
            nowMs,
          });
        }
      } else if (trimmedNote.length > 0) {
        await upsertNoteSlot(tx, {
          slot: pickNoteSlot(allNotes, 'ai_companion'),
          highlightId,
          source: 'ai_companion',
          body: trimmedNote,
          nowMs,
        });
      }

      return {
        highlightId,
        created,
        isFavorite,
        sharedToClub,
        noteSummary,
        notes: await readActiveNotes(tx, highlightId),
        clientEventId: event.clientEventId,
        localSeq,
      };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 软删除                                                             */
/* ------------------------------------------------------------------ */

/**
 * 软删除一条划线与它的全部批注（单笔原子事务）。
 *
 * 已删除或不存在时直接返回 `{ deleted: false }`，不发任何重复同步事件；
 * 删除时同一事务内入队唯一一条 `highlight_delete`。
 */
export async function softDeleteHighlight(
  driver: SqliteDriver,
  input: {
    readonly highlightId: string;
    readonly localDate: string;
    readonly nowMs?: number;
  },
): Promise<SoftDeleteHighlightResult> {
  const localDate = localDateSchema.parse(input.localDate);
  const highlightId = input.highlightId.trim();
  if (highlightId.length === 0) {
    throw new Error('删除划线缺少 highlightId');
  }
  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const row = await tx.getFirst<{ readonly id: string }>(
        'SELECT id FROM highlights WHERE id = ? AND deleted_at_ms IS NULL',
        [highlightId],
      );
      if (row === null) {
        return { deleted: false, clientEventId: null, localSeq: null };
      }
      const { event, localSeq } = await enqueueSyncEvent({
        type: 'highlight_delete',
        localDate,
        payload: { highlightId },
      });
      await tx.run(
        `UPDATE highlights
            SET deleted_at_ms = ?, updated_at_ms = ?
          WHERE id = ? AND deleted_at_ms IS NULL`,
        [nowMs, nowMs, highlightId],
      );
      await tx.run(
        `UPDATE highlight_notes
            SET deleted_at_ms = ?, updated_at_ms = ?
          WHERE highlight_id = ? AND deleted_at_ms IS NULL`,
        [nowMs, nowMs, highlightId],
      );
      return { deleted: true, clientEventId: event.clientEventId, localSeq };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 章节分桶查询                                                       */
/* ------------------------------------------------------------------ */

/** 读出某本书当前书包元信息（不存在返回 null）。 */
async function readBookPack(
  driver: SqliteDriver,
  bookId: string,
): Promise<BookPackRow | null> {
  return driver.getFirst<BookPackRow>(
    'SELECT id, pack_id, pack_version FROM books WHERE id = ? AND archived = 0',
    [bookId],
  );
}

/** 给一批划线补上未删除批注（分批查询，按 highlight_id 分组）。 */
async function attachNotes(
  driver: SqliteDriver,
  rows: readonly HighlightRow[],
): Promise<Map<string, HighlightNoteRecord[]>> {
  const buckets = new Map<string, HighlightNoteRecord[]>();
  // 分批绑定参数：老版本 Android SQLite 的变量上限是 999，绝不一次塞满。
  const CHUNK_SIZE = 200;
  for (let offset = 0; offset < rows.length; offset += CHUNK_SIZE) {
    const chunk = rows.slice(offset, offset + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const notes = await driver.getAll<NoteRow>(
      `SELECT ${NOTE_COLUMNS} FROM highlight_notes
        WHERE deleted_at_ms IS NULL AND highlight_id IN (${placeholders})
        ORDER BY created_at_ms ASC, id ASC`,
      chunk.map((row) => row.id),
    );
    for (const note of notes) {
      const record = toNoteRecord(note);
      const bucket = buckets.get(note.highlight_id);
      if (bucket === undefined) {
        buckets.set(note.highlight_id, [record]);
      } else {
        bucket.push(record);
      }
    }
  }
  return buckets;
}

function withNotes(
  row: HighlightRow,
  notesByHighlight: ReadonlyMap<string, readonly HighlightNoteRecord[]>,
): ChapterHighlightRecord {
  return { ...toHighlightRecord(row), notes: notesByHighlight.get(row.id) ?? [] };
}

/**
 * 读出本章全部活跃划线，并按纯元数据分桶。
 *
 * - `anchored`：`detached_to_chapter_summary = 0` + 章节哈希一致 + 书包版本兼容
 *   + 段落索引在 `[0, paragraphCount)`；
 * - `summary`：其余一切（书包升级 / 章节哈希变化 / 段落越界 / 已标脱离）。
 *
 * 全程只按 `book_id + chapter_index` 走索引取本章行，绝不扫描正文全文。
 */
export async function listChapterHighlights(
  driver: SqliteDriver,
  input: { readonly bookId: string; readonly chapterIndex: number },
): Promise<ChapterHighlightsResult> {
  const bookId = input.bookId.trim();
  const chapterIndex = requireNonNegativeInt(input.chapterIndex, 'chapterIndex');
  const book = bookId.length === 0 ? null : await readBookPack(driver, bookId);
  const chapterRow =
    book === null
      ? null
      : await driver.getFirst<ChapterHashRow>(
          `SELECT content_hash, paragraph_count FROM chapters
            WHERE book_id = ? AND chapter_index = ? AND archived = 0`,
          [bookId, chapterIndex],
        );
  const rows =
    book === null
      ? []
      : await driver.getAll<HighlightRow>(
          `SELECT ${HIGHLIGHT_COLUMNS} FROM highlights
            WHERE book_id = ? AND chapter_index = ? AND deleted_at_ms IS NULL
            ORDER BY paragraph_index ASC, created_at_ms ASC`,
          [bookId, chapterIndex],
        );
  const notesByHighlight = await attachNotes(driver, rows);

  const context: HighlightBucketContext | null =
    chapterRow === null
      ? null
      : {
          packId: book?.pack_id ?? null,
          packVersion: book?.pack_version ?? null,
          contentHash: chapterRow.content_hash,
          paragraphCount: chapterRow.paragraph_count,
        };

  const anchored: ChapterHighlightRecord[] = [];
  const summary: ChapterHighlightRecord[] = [];
  for (const row of rows) {
    const record = withNotes(row, notesByHighlight);
    const anchoredRow =
      context !== null &&
      isAnchoredHighlight(
        {
          detachedToChapterSummary: record.detachedToChapterSummary,
          chapterContentHash: record.chapterContentHash,
          paragraphIndex: record.paragraphIndex,
          packId: record.packId,
          packVersion: record.packVersion,
        },
        context,
      );
    if (anchoredRow) {
      anchored.push(record);
    } else {
      summary.push(record);
    }
  }

  return {
    bookId,
    bookPackId: book?.pack_id ?? null,
    bookPackVersion: book?.pack_version ?? null,
    chapterIndex,
    chapter:
      chapterRow === null
        ? null
        : {
            contentHash: chapterRow.content_hash,
            paragraphCount: chapterRow.paragraph_count,
          },
    anchored,
    summary,
  };
}

/**
 * 列出全部活跃收藏金句与想法（按创建时间倒序）。
 *
 * @param bookId 省略时返回全库收藏；供 VAN-247 金句本直接复用。
 */
export async function listBookFavoriteHighlights(
  driver: SqliteDriver,
  bookId?: string,
): Promise<FavoriteHighlightRecord[]> {
  const scoped = bookId === undefined ? null : bookId.trim();
  if (scoped !== null && scoped.length === 0) {
    return [];
  }
  const rows = await driver.getAll<FavoriteHighlightRow>(
    `SELECT h.id, h.book_id, h.chapter_index, h.paragraph_index, h.quote,
            h.pack_id, h.pack_version, h.chapter_content_hash,
            h.detached_to_chapter_summary, h.is_favorite, h.shared_to_club,
            h.created_at_ms, h.updated_at_ms, b.title AS book_title
       FROM highlights h
       JOIN books b ON b.id = h.book_id
      WHERE h.deleted_at_ms IS NULL AND h.is_favorite = 1 AND b.archived = 0
        ${scoped === null ? '' : 'AND h.book_id = ?'}
      ORDER BY h.created_at_ms DESC, h.id ASC`,
    scoped === null ? [] : [scoped],
  );
  const notesByHighlight = await attachNotes(driver, rows);
  return rows.map((row) => ({
    ...withNotes(row, notesByHighlight),
    bookTitle: row.book_title,
  }));
}
