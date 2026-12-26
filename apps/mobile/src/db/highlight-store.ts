/**
 * 阅读器划线 / 批注持久化服务（VAN-242）。
 *
 * 责任边界：
 * - `upsertParagraphHighlight`：单笔事务内「入队 `highlight_upsert` + 写 `highlights`
 *   + 维护 `highlight_notes`」，同段幂等复用同一条划线；`note` / `isFavorite` /
 *   `sharedToClub` 一律是**显式 Patch 语义**（undefined = 保留既有值）；
 * - `setHighlightFavorite`：只翻收藏位（绝不软删划线），并携带无损双槽批注入队；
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
import { executeAtomicSyncWrite, generateUuidV4, type AtomicSyncWriteContext } from './outbox';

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
  /**
   * 批注内容（三态显式 Patch）：
   * - `undefined`（省略）= 完全不触碰任何既有批注槽位；
   * - `null` / 空串 / 纯空白 = 只软删 `noteSource` 指定的单个槽位；
   * - trim 后非空 = 新增或更新 `noteSource` 槽位。
   */
  readonly note?: string | null;
  /** 是否收藏金句；`undefined` 时新建默认 `true`、更新保留既有值。 */
  readonly isFavorite?: boolean;
  /**
   * 是否共享给书友；`undefined` 时新建默认 `false`、更新保留既有值。
   * 纯本地导入书（`pack_id IS NULL`）一律落库为 `false`，传 `true` 也会被归零。
   */
  readonly sharedToClub?: boolean;
  /**
   * 批注来源，默认 `user`。
   *
   * `ai_companion` 时把想法写进 `source = 'ai_companion'` 的批注槽位，
   * 不会覆盖用户自己的主批注；双槽位各自独立、互不误伤。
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
  /**
   * 是否仍可精确跳回原文：`false` 表示章节已被改写 / 归档 / 书包版本不兼容，
   * 该金句只剩「历史收藏」价值，UI 必须禁用精确跳段。
   */
  readonly anchored: boolean;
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

/** 金句本一行 + 当前活跃章节 / 书包上下文（用于计算 `anchored`）。 */
interface FavoriteHighlightLookupRow extends FavoriteHighlightRow {
  readonly book_pack_id: string | null;
  readonly book_pack_version: number | null;
  readonly chapter_content_hash_active: string | null;
  readonly chapter_paragraph_count: number | null;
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
 *
 * **显式安全 Patch 语义（M3.5-A / B-03）**：
 * - `isFavorite` / `sharedToClub` 为 `undefined` 时**保留既有值**；新建时分别
 *   默认 `true` / `false`；
 * - `note` 为 `undefined` 时**完全不触碰任何批注槽位**（user 与 ai_companion 原样保留）；
 * - `note` 为 `null` / 空串 / 纯空白时，只软删 `noteSource` 指定的那**一个**槽位，
 *   绝不误伤另一槽位（`noteSource: 'ai_companion'` + `null` 可单清 AI 笔记）；
 * - `note` trim 后非空时，新增或更新 `noteSource` 槽位。
 *
 * 入队 `highlight_upsert` 时同时携带无损三态字段：`isFavorite`、
 * `userNote` / `aiCompanionNote`（空槽位显式 `null`），以及向后兼容的
 * `note` 摘要（仅非空时出现）。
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
  const noteSource = input.noteSource ?? 'user';
  const explicitId = input.highlightId?.trim() ?? '';
  // 三态：undefined = 未传（不改动槽位）；空串 / 空白 = 显式清空该槽位。
  const noteTouched = input.note !== undefined;
  const trimmedNote = noteTouched ? normalizeNote(input.note) : '';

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
      let existingRow: HighlightRow | null = null;
      if (highlightId.length > 0) {
        const existingById = await tx.getFirst<HighlightRow>(
          `SELECT ${HIGHLIGHT_COLUMNS} FROM highlights WHERE id = ?`,
          [highlightId],
        );
        if (existingById !== null && existingById.book_id !== bookId) {
          // 跨书写入是调用方 bug：宁可整笔回滚，也不把 A 书的划线搬到 B 书。
          throw new Error(`划线 ${highlightId} 属于另一本书，拒绝跨书写入`);
        }
        existingRow = existingById;
        created = existingById === null;
      } else {
        // M3.5-D / C-B03：隐式坐标复用必须同时校验书包版本 / 章节哈希与段位，
        // 绝不误复用旧归档章遗留的同坐标历史行（版本不兼容的旧行应当被隔离）。
        const candidates = await tx.getAll<HighlightRow>(
          `SELECT ${HIGHLIGHT_COLUMNS} FROM highlights
            WHERE book_id = ? AND chapter_index = ? AND paragraph_index = ?
              AND chapter_content_hash = ?
              AND member_id IS NULL AND deleted_at_ms IS NULL
              AND detached_to_chapter_summary = 0
            ORDER BY updated_at_ms DESC, created_at_ms DESC`,
          [bookId, chapterIndex, paragraphIndex, chapter.content_hash],
        );
        const activePackId =
          book.pack_id === null || book.pack_id.trim().length === 0 ? null : book.pack_id;
        const activePackVersion =
          book.pack_version !== null &&
          Number.isInteger(book.pack_version) &&
          book.pack_version > 0
            ? book.pack_version
            : null;
        const bucketContext: HighlightBucketContext = {
          packId: activePackId,
          packVersion: activePackVersion,
          contentHash: chapter.content_hash,
          paragraphCount: Math.max(0, chapter.paragraph_count),
        };
        const existing =
          candidates.find((candidate) =>
            isAnchoredHighlight(
              {
                detachedToChapterSummary: candidate.detached_to_chapter_summary === 1,
                chapterContentHash: candidate.chapter_content_hash,
                paragraphIndex: candidate.paragraph_index,
                packId: candidate.pack_id,
                packVersion: candidate.pack_version,
              },
              bucketContext,
            ),
          ) ?? null;
        highlightId = existing?.id ?? generateUuidV4();
        existingRow = existing;
        created = existing === null;
      }

      // Patch 语义：未传的位保留既有值；新建时才用默认值。
      const isFavorite = input.isFavorite ?? (existingRow === null ? true : existingRow.is_favorite === 1);
      const packId = book.pack_id === null || book.pack_id.trim().length === 0 ? null : book.pack_id;
      const packVersion =
        book.pack_version !== null &&
        Number.isInteger(book.pack_version) &&
        book.pack_version > 0
          ? book.pack_version
          : null;
      /**
       * 共享位（T-M5-UX1 / 高频-1 源头防线）：
       * - 纯本地导入书（`pack_id IS NULL`）无法上行到书院，一律不得落库为共享：
       *   传入 `true` 归零，`undefined` 同样归零（顺带修正历史残留的 1）；
       * - 书包书：`undefined` 保留既有值，`true` / `false` 才是显式切换。
       *   保存想法 / 收藏等「不传共享位」的路径因此绝不会改动共享状态。
       */
      const sharedToClub =
        packId === null ? false : (input.sharedToClub ?? (existingRow === null ? false : existingRow.shared_to_club === 1));

      // 先在内存里推演写入后的批注状态，保证同步事件里的双槽位与落库内容一致。
      const allNotes = highlightId.length > 0 ? await readAllNoteRows(tx, highlightId) : [];
      const activeNotes = allNotes.filter((row) => row.deleted_at_ms === null);
      const activeUserNote = activeNotes.find((row) => row.source === 'user');
      const activeAiNote = activeNotes.find((row) => row.source === 'ai_companion');
      let plannedUserNote = activeUserNote?.body ?? '';
      let plannedAiNote = activeAiNote?.body ?? '';
      if (noteTouched && trimmedNote.length > 0) {
        if (noteSource === 'user') {
          plannedUserNote = trimmedNote;
        } else {
          plannedAiNote = trimmedNote;
        }
      } else if (noteTouched) {
        // 显式清空：只清目标槽位，另一槽位原样保留。
        if (noteSource === 'user') {
          plannedUserNote = '';
        } else {
          plannedAiNote = '';
        }
      }
      const noteSummary = composeHighlightNoteSummary(
        plannedUserNote,
        plannedAiNote.length > 0 ? [plannedAiNote] : [],
      );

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
          isFavorite,
          // 三态无损：空槽位显式 null（明确表达「已清空」），绝不省略成 undefined。
          userNote: plannedUserNote.length > 0 ? plannedUserNote : null,
          aiCompanionNote: plannedAiNote.length > 0 ? plannedAiNote : null,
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

      if (noteTouched) {
        if (trimmedNote.length === 0) {
          // 单槽清空：只软删目标来源的那一行，另一槽位与历史行原样保留。
          await tx.run(
            `UPDATE highlight_notes
                SET deleted_at_ms = ?, updated_at_ms = ?
              WHERE highlight_id = ? AND source = ? AND deleted_at_ms IS NULL`,
            [nowMs, nowMs, highlightId, noteSource],
          );
        } else {
          await upsertNoteSlot(tx, {
            slot: pickNoteSlot(allNotes, noteSource),
            highlightId,
            source: noteSource,
            body: trimmedNote,
            nowMs,
          });
        }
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
 * 只应由「阅读器内用户主动点删除划线」调用；**取消收藏绝不能用它**
 * （请用 `setHighlightFavorite(isFavorite: false)`，只翻收藏位）。
 *
 * 已删除或不存在时直接返回 `{ deleted: false }`，不发任何重复同步事件；
 * 删除时同一事务内入队唯一一条 `highlight_delete`，并把划线行的
 * `client_event_id` 指向该删除事件、`server_seq` 置空（等待云端确认）。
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
            SET deleted_at_ms = ?, updated_at_ms = ?,
                client_event_id = ?, server_seq = NULL
          WHERE id = ? AND deleted_at_ms IS NULL`,
        [nowMs, nowMs, event.clientEventId, highlightId],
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
/* 收藏态切换（只翻收藏位，绝不删划线）                                 */
/* ------------------------------------------------------------------ */

/** `setHighlightFavorite` 入参。 */
export interface SetHighlightFavoriteInput {
  readonly highlightId: string;
  readonly isFavorite: boolean;
  readonly localDate: string;
  readonly nowMs?: number;
}

/** `setHighlightFavorite` 结果（幂等无变化时 `updated: false` 且 0 事件）。 */
export interface SetHighlightFavoriteResult {
  readonly updated: boolean;
  readonly clientEventId: string | null;
  readonly localSeq: number | null;
}

/**
 * 切换一条划线的收藏态（单笔原子事务）。
 *
 * **红线（M3.5-A / B-02）**：取消收藏绝不软删划线。本函数只更新
 * `is_favorite` / `client_event_id` / `server_seq = NULL` / `updated_at_ms`，
 * 划线本体、`user` 批注、`ai_companion` 批注与 `shared_to_club` 100% 保留；
 * 同一事务内入队一条携带最新全量状态的 `highlight_upsert` 事件。
 *
 * 不存在（含非本机 / 已软删）或目标值已一致时幂等返回
 * `{ updated: false, clientEventId: null, localSeq: null }`，绝不发 0 事件。
 */
export async function setHighlightFavorite(
  driver: SqliteDriver,
  input: SetHighlightFavoriteInput,
): Promise<SetHighlightFavoriteResult> {
  const localDate = localDateSchema.parse(input.localDate);
  const highlightId = input.highlightId.trim();
  if (highlightId.length === 0) {
    throw new Error('切换收藏缺少 highlightId');
  }
  const target = input.isFavorite;
  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const row = await tx.getFirst<HighlightRow>(
        `SELECT ${HIGHLIGHT_COLUMNS} FROM highlights
          WHERE id = ? AND member_id IS NULL AND deleted_at_ms IS NULL`,
        [highlightId],
      );
      if (row === null) {
        return { updated: false, clientEventId: null, localSeq: null };
      }
      if ((row.is_favorite === 1) === target) {
        return { updated: false, clientEventId: null, localSeq: null };
      }
      const notes = await readActiveNotes(tx, highlightId);
      const userNote = notes.find((note) => note.source === 'user')?.body.trim() ?? '';
      const aiNote =
        notes.find((note) => note.source === 'ai_companion')?.body.trim() ?? '';
      const noteSummary = composeHighlightNoteSummary(
        userNote,
        aiNote.length > 0 ? [aiNote] : [],
      );
      const { event, localSeq } = await enqueueSyncEvent({
        type: 'highlight_upsert',
        localDate,
        payload: {
          highlightId,
          bookId: row.book_id,
          chapterIndex: row.chapter_index,
          paragraphIndex: row.paragraph_index,
          quote: row.quote,
          chapterContentHash: row.chapter_content_hash,
          sharedToClub: row.shared_to_club === 1,
          isFavorite: target,
          userNote: userNote.length > 0 ? userNote : null,
          aiCompanionNote: aiNote.length > 0 ? aiNote : null,
          ...(noteSummary.length > 0 ? { note: noteSummary } : {}),
          ...(row.pack_id === null ? {} : { packId: row.pack_id }),
          ...(row.pack_version === null ? {} : { packVersion: row.pack_version }),
        },
      });
      // 只动收藏位与同步凭据：批注、共享标记、划线本体一律原样保留。
      await tx.run(
        `UPDATE highlights
            SET is_favorite = ?, client_event_id = ?, server_seq = NULL, updated_at_ms = ?
          WHERE id = ? AND member_id IS NULL AND deleted_at_ms IS NULL`,
        [target ? 1 : 0, event.clientEventId, nowMs, highlightId],
      );
      return { updated: true, clientEventId: event.clientEventId, localSeq };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 共享位切换（事务内版本，供删除书籍等调用方复用）                       */
/* ------------------------------------------------------------------ */

/** `setHighlightShareInTransaction` 入参。 */
export interface SetHighlightShareInTransactionInput {
  readonly highlightId: string;
  readonly sharedToClub: boolean;
  readonly localDate: string;
}

/** `setHighlightShareInTransaction` 结果。 */
export interface SetHighlightShareInTransactionResult {
  /** 目标值与本地行一致时为 false（幂等零写入、零事件）。 */
  readonly updated: boolean;
  /** 真正切换时才有事件 id / 序号；幂等无变化为 null。 */
  readonly clientEventId: string | null;
  readonly localSeq: number | null;
}

/**
 * 在**调用方已有的事务上下文**里切换一条划线的共享位（T-VAN-318 / D08 前置）。
 *
 * 与 `setHighlightFavorite` 同一克制口径，本函数自身绝不再套事务
 * （`AtomicSyncWriteContext.tx` 已是唯一合法 SQL 入口）：
 * - 从划线行读取原始坐标 / 引文 / `pack_id` / `pack_version` / `chapter_content_hash`
 *   与活跃双槽批注（`user` + `ai_companion`），拼出无损 `highlight_upsert`；
 * - 只更新共享位、同步凭据（`client_event_id` / `server_seq = NULL`）与
 *   `updated_at_ms`，划线本体、坐标、批注、收藏位一律原样保留；
 * - 缺活跃章节（`chapters` 无未归档行）时照常切换共享位：坐标是纯元数据，
 *   章节缺失只影响分桶展示，绝不阻断共享位收敛；
 * - 不改 `detached_to_chapter_summary`，绝不发 `highlight_delete`；
 * - 划线不存在 / 非本机（`member_id IS NOT NULL`）/ 已软删，或目标值已一致时
 *   幂等返回 `{ updated: false, clientEventId: null, localSeq: null }`，零事件。
 */
export async function setHighlightShareInTransaction(
  context: AtomicSyncWriteContext,
  input: SetHighlightShareInTransactionInput,
): Promise<SetHighlightShareInTransactionResult> {
  const localDate = localDateSchema.parse(input.localDate);
  const highlightId = input.highlightId.trim();
  if (highlightId.length === 0) {
    throw new Error('切换共享缺少 highlightId');
  }
  const { tx, enqueueSyncEvent, nowMs } = context;
  const row = await tx.getFirst<HighlightRow>(
    `SELECT ${HIGHLIGHT_COLUMNS} FROM highlights
      WHERE id = ? AND member_id IS NULL AND deleted_at_ms IS NULL`,
    [highlightId],
  );
  if (row === null) {
    return { updated: false, clientEventId: null, localSeq: null };
  }
  if ((row.shared_to_club === 1) === input.sharedToClub) {
    return { updated: false, clientEventId: null, localSeq: null };
  }
  const notes = await readActiveNotes(tx, highlightId);
  const userNote = notes.find((note) => note.source === 'user')?.body.trim() ?? '';
  const aiNote = notes.find((note) => note.source === 'ai_companion')?.body.trim() ?? '';
  const noteSummary = composeHighlightNoteSummary(userNote, aiNote.length > 0 ? [aiNote] : []);
  const { event, localSeq } = await enqueueSyncEvent({
    type: 'highlight_upsert',
    localDate,
    payload: {
      highlightId,
      bookId: row.book_id,
      chapterIndex: row.chapter_index,
      paragraphIndex: row.paragraph_index,
      quote: row.quote,
      chapterContentHash: row.chapter_content_hash,
      sharedToClub: input.sharedToClub,
      isFavorite: row.is_favorite === 1,
      userNote: userNote.length > 0 ? userNote : null,
      aiCompanionNote: aiNote.length > 0 ? aiNote : null,
      ...(noteSummary.length > 0 ? { note: noteSummary } : {}),
      ...(row.pack_id === null ? {} : { packId: row.pack_id }),
      ...(row.pack_version === null ? {} : { packVersion: row.pack_version }),
    },
  });
  // 只动共享位与同步凭据：划线本体、坐标、双槽批注、收藏位一律原样保留。
  await tx.run(
    `UPDATE highlights
        SET shared_to_club = ?, client_event_id = ?, server_seq = NULL, updated_at_ms = ?
      WHERE id = ? AND member_id IS NULL AND deleted_at_ms IS NULL`,
    [input.sharedToClub ? 1 : 0, event.clientEventId, nowMs, highlightId],
  );
  return { updated: true, clientEventId: event.clientEventId, localSeq };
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
              AND member_id IS NULL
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
 * 安全红线（M3.5-A / M-05）：
 * - 只返回本机所有权（`member_id IS NULL`）与未归档书籍的收藏：
 *   与今日页 `favoriteHighlightCount` 完全同口径，消除两处条数不一致；
 * - 每条附带 `anchored`：结合当前活跃章节 `content_hash` / 段落数 /
 *   书包版本用 `isAnchoredHighlight` 重新判定。章节改写后转入历史汇总的
 *   收藏金句 `anchored === false`，UI 据此禁用「跳原文查阅」并显示温和标记，
 *   绝不跳到错位的新正文。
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
  const rows = await driver.getAll<FavoriteHighlightLookupRow>(
    `SELECT h.id, h.book_id, h.chapter_index, h.paragraph_index, h.quote,
            h.pack_id, h.pack_version, h.chapter_content_hash,
            h.detached_to_chapter_summary, h.is_favorite, h.shared_to_club,
            h.created_at_ms, h.updated_at_ms, b.title AS book_title,
            b.pack_id AS book_pack_id, b.pack_version AS book_pack_version,
            c.content_hash AS chapter_content_hash_active,
            c.paragraph_count AS chapter_paragraph_count
       FROM highlights h
       JOIN books b ON b.id = h.book_id AND b.archived = 0
       LEFT JOIN chapters c
         ON c.book_id = h.book_id AND c.chapter_index = h.chapter_index AND c.archived = 0
      WHERE h.deleted_at_ms IS NULL AND h.is_favorite = 1 AND h.member_id IS NULL
        ${scoped === null ? '' : 'AND h.book_id = ?'}
      ORDER BY h.created_at_ms DESC, h.id ASC`,
    scoped === null ? [] : [scoped],
  );
  const notesByHighlight = await attachNotes(driver, rows);
  return rows.map((row) => {
    const record = withNotes(row, notesByHighlight);
    const anchored =
      row.chapter_content_hash_active !== null &&
      row.chapter_paragraph_count !== null &&
      isAnchoredHighlight(
        {
          detachedToChapterSummary: record.detachedToChapterSummary,
          chapterContentHash: record.chapterContentHash,
          paragraphIndex: record.paragraphIndex,
          packId: record.packId,
          packVersion: record.packVersion,
        },
        {
          packId: row.book_pack_id,
          packVersion: row.book_pack_version,
          contentHash: row.chapter_content_hash_active,
          paragraphCount: row.chapter_paragraph_count,
        },
      );
    return {
      ...record,
      bookTitle: row.book_title,
      anchored,
    };
  });
}
