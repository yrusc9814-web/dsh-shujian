import { dismissDemoPackId } from './app-meta';
import type { SqliteDriver } from './driver';
import { setHighlightShareInTransaction } from './highlight-store';
import { isLocalContentSourceType, type LibraryBookSourceType } from './library-store';
import { executeAtomicSyncWrite } from './outbox';
import { normalizePendingOutboxEventsForBook } from './pending-book-events';
import { clearDrillSessionForBook, clearPracticeStateForBookInTransaction } from './practice-store';

export interface BookRemovalPreview {
  readonly bookId: string;
  readonly title: string;
  readonly sourceType: LibraryBookSourceType;
  readonly packId: string | null;
  readonly mode: 'permanent' | 'remove_local';
  readonly highlightCount: number;
  readonly sharedHighlightCount: number;
}

interface RemovableBookRow {
  readonly id: string;
  readonly title: string;
  readonly source_type: LibraryBookSourceType;
  readonly pack_id: string | null;
}

function isPermanentRemoval(book: RemovableBookRow): boolean {
  return book.pack_id === null && isLocalContentSourceType(book.source_type);
}

export async function previewBookRemoval(
  driver: SqliteDriver,
  bookId: string,
): Promise<BookRemovalPreview | null> {
  const row = await driver.getFirst<RemovableBookRow & {
    highlight_count: number;
    shared_highlight_count: number;
  }>(
    `SELECT b.id, b.title, b.source_type, b.pack_id,
            COUNT(h.id) AS highlight_count,
            COUNT(CASE WHEN h.shared_to_club = 1 THEN 1 END) AS shared_highlight_count
       FROM books b
       LEFT JOIN highlights h ON h.book_id = b.id AND h.member_id IS NULL AND h.deleted_at_ms IS NULL
      WHERE b.id = ? AND b.archived = 0
      GROUP BY b.id`,
    [bookId],
  );
  return row === null ? null : {
    bookId: row.id,
    title: row.title,
    sourceType: row.source_type,
    packId: row.pack_id,
    mode: isPermanentRemoval(row) ? 'permanent' : 'remove_local',
    highlightCount: row.highlight_count,
    sharedHighlightCount: row.shared_highlight_count,
  };
}

export interface DeleteBookFromLibraryInput {
  readonly bookId: string;
  readonly unshareClubHighlights?: boolean;
  readonly localDate: string;
  readonly nowMs?: number;
}

/** 移除本机书籍内容，历史记录按书籍来源保留。 */
export async function deleteBookFromLibrary(
  driver: SqliteDriver,
  input: DeleteBookFromLibraryInput,
): Promise<{ deleted: boolean }> {
  const { bookId } = input;
  const deleted = await executeAtomicSyncWrite(driver, async (context) => {
    const { tx, nowMs } = context;
    const book = await tx.getFirst<RemovableBookRow>(
      'SELECT id, title, source_type, pack_id FROM books WHERE id = ? AND archived = 0',
      [bookId],
    );
    if (book === null) {
      return false;
    }

    if (isPermanentRemoval(book)) {
      await tx.run('DELETE FROM books WHERE id = ?', [bookId]);
    } else {
      if (input.unshareClubHighlights === true) {
        const sharedHighlights = await tx.getAll<{ id: string }>(
          `SELECT id FROM highlights
            WHERE book_id = ? AND member_id IS NULL AND deleted_at_ms IS NULL AND shared_to_club = 1
            ORDER BY id`,
          [bookId],
        );
        for (const highlight of sharedHighlights) {
          await setHighlightShareInTransaction(context, {
            highlightId: highlight.id,
            sharedToClub: false,
            localDate: input.localDate,
          });
        }
      }
      if (book.pack_id !== null) {
        if (isLocalContentSourceType(book.source_type)) {
          await normalizePendingOutboxEventsForBook(tx, { bookId, packId: book.pack_id });
        }
        await tx.run('DELETE FROM club_peer_highlights_cache WHERE pack_id = ?', [book.pack_id]);
        if (book.source_type === 'demo_pack') {
          await dismissDemoPackId(tx, book.pack_id, nowMs);
        }
      }
      await tx.run("UPDATE chapters SET paragraphs_json = '[]' WHERE book_id = ?", [bookId]);
      await tx.run('UPDATE books SET archived = 1, updated_at_ms = ? WHERE id = ?', [nowMs, bookId]);
    }
    await clearPracticeStateForBookInTransaction(tx, bookId, nowMs);
    return true;
  }, input.nowMs === undefined ? {} : { nowMs: input.nowMs });

  if (deleted) {
    clearDrillSessionForBook(driver, bookId);
  }
  return { deleted };
}
