/**
 * 「保存想法 / 收藏切换不改动共享位」（T-M5-UX1 / 高频-1）。
 *
 * 复现路径：只点收藏、只写想法，从未碰共享开关——这两条路径绝不能把
 * `shared_to_club` 写成 1；反过来，已经共享的划线在保存想法 / 切换收藏后也必须保持共享。
 * 另外钉死源头防线：纯本地导入书（`pack_id IS NULL`）上 `sharedToClub: true` 不得落库为 1。
 */
import { describe, expect, it } from 'vitest';

import { runLocalMigrations } from '../migrations';
import {
  listBookFavoriteHighlights,
  setHighlightFavorite,
  upsertParagraphHighlight,
} from '../highlight-store';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const LOCAL_DATE = '2026-12-22';
const NOW = 1_000;
const PACK_ID = 'share-pack';

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

/** 打开内存库并插入：一本绑定书包的书 + 一本纯本地导入书。 */
async function openFixture(): Promise<{ driver: NodeDriver; packBookId: string; localBookId: string }> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  for (const [bookId, packId] of [
    ['pack-book', PACK_ID],
    ['local-book', null],
  ] as const) {
    await driver.run(
      `INSERT INTO books (
         id, pack_id, pack_version, source_type, kind, title, author,
         archived, imported_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, 'txt', 'literary', ?, '作者', 0, ?, ?)`,
      [bookId, packId, packId === null ? null : 1, bookId === 'pack-book' ? '书包书' : '本地书', NOW, NOW],
    );
    await driver.run(
      `INSERT INTO chapters (
         book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
         char_count, content_hash, archived
       ) VALUES (?, ?, 0, '第一章', ?, 2, 12, ?, 0)`,
      [
        bookId,
        `${bookId}-ch0`,
        JSON.stringify(['第一段正文。', '第二段正文。']),
        `${bookId}-hash-0`,
      ],
    );
  }
  return { driver, packBookId: 'pack-book', localBookId: 'local-book' };
}

async function readShared(driver: NodeDriver, highlightId: string): Promise<number> {
  const row = await driver.getFirst<{ shared_to_club: number }>(
    'SELECT shared_to_club FROM highlights WHERE id = ?',
    [highlightId],
  );
  return row?.shared_to_club ?? -1;
}

describe('保存想法不改动共享位', () => {
  it('未共享的划线：保存想法后 shared 仍为 false', async () => {
    const { driver, packBookId } = await openFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const saved = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: created.highlightId,
        isFavorite: true,
        note: '只写给自己看的想法',
        localDate: LOCAL_DATE,
        nowMs: NOW + 2,
      });
      expect(saved.sharedToClub).toBe(false);
      expect(await readShared(driver, created.highlightId)).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('已共享的划线：保存想法后 shared 仍为 true', async () => {
    const { driver, packBookId } = await openFixture();
    try {
      const shared = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const saved = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: shared.highlightId,
        isFavorite: true,
        note: '改一下想法',
        localDate: LOCAL_DATE,
        nowMs: NOW + 2,
      });
      expect(saved.sharedToClub).toBe(true);
      expect(await readShared(driver, shared.highlightId)).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

describe('收藏切换不改动共享位', () => {
  it('共享位 true / false 在取消收藏、再收藏前后保持不变', async () => {
    const { driver, packBookId } = await openFixture();
    try {
      const plain = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const shared = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段正文。',
        isFavorite: true,
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 2,
      });

      await setHighlightFavorite(driver, {
        highlightId: plain.highlightId,
        isFavorite: false,
        localDate: LOCAL_DATE,
        nowMs: NOW + 3,
      });
      await setHighlightFavorite(driver, {
        highlightId: shared.highlightId,
        isFavorite: false,
        localDate: LOCAL_DATE,
        nowMs: NOW + 4,
      });
      await setHighlightFavorite(driver, {
        highlightId: plain.highlightId,
        isFavorite: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 5,
      });

      expect(await readShared(driver, plain.highlightId)).toBe(0);
      expect(await readShared(driver, shared.highlightId)).toBe(1);

      const events = await driver.getAll<{ payload_json: string }>(
        "SELECT payload_json FROM sync_outbox WHERE event_type = 'highlight_upsert' ORDER BY local_seq ASC",
      );
      // 收藏切换发出的 3 条事件：共享位必须与各自划线的本地行一致。
      const favoriteToggles = events.slice(-3).map((row) => JSON.parse(row.payload_json) as { sharedToClub: boolean });
      expect(favoriteToggles.map((event) => event.sharedToClub)).toEqual([false, true, false]);
    } finally {
      await driver.close();
    }
  });

  it('金句本读出的 sharedToClub 与本地行一致', async () => {
    const { driver, packBookId } = await openFixture();
    try {
      await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const favorites = await listBookFavoriteHighlights(driver);
      expect(favorites).toHaveLength(1);
      expect(favorites[0]?.sharedToClub).toBe(true);
    } finally {
      await driver.close();
    }
  });
});

describe('纯本地导入书禁止共享（源头防线）', () => {
  it('sharedToClub: true 落到本地书时被归零，返回值与事件都是 false', async () => {
    const { driver, localBookId } = await openFixture();
    try {
      const saved = await upsertParagraphHighlight(driver, {
        bookId: localBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      expect(saved.sharedToClub).toBe(false);
      expect(await readShared(driver, saved.highlightId)).toBe(0);

      const events = await driver.getAll<{ payload_json: string }>(
        "SELECT payload_json FROM sync_outbox WHERE event_type = 'highlight_upsert'",
      );
      expect(JSON.parse(events[0]?.payload_json ?? '{}')).toMatchObject({ sharedToClub: false });
    } finally {
      await driver.close();
    }
  });

  it('本地书上已有划线被要求改共享时，共享位保持 0，想法照常保存', async () => {
    const { driver, localBookId } = await openFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId: localBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const updated = await upsertParagraphHighlight(driver, {
        bookId: localBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: created.highlightId,
        isFavorite: true,
        sharedToClub: true,
        note: '本地书的想法',
        localDate: LOCAL_DATE,
        nowMs: NOW + 2,
      });
      expect(updated.sharedToClub).toBe(false);
      expect(updated.noteSummary).toBe('本地书的想法');
      expect(await readShared(driver, created.highlightId)).toBe(0);
    } finally {
      await driver.close();
    }
  });
});
