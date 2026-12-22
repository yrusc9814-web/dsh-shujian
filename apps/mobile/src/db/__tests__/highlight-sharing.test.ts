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
  listChapterHighlights,
  setHighlightFavorite,
  upsertParagraphHighlight,
} from '../highlight-store';
import {
  applyNoteDraftEdit,
  initialNoteDraftState,
  planParagraphNoteSave,
  planParagraphShareToggle,
  settleNoteDraftAfterSave,
  syncNoteDraftFromUserNote,
} from '../../reader/reader-note-draft';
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

describe('T-M5-UX1-FIX-A 写想法 → 切换共享 → 保存：想法不丢、共享位一致', () => {
  const NOTE = 'RetestSharedNoteFromTester';
  type OutboxPayload = {
    readonly sharedToClub?: boolean;
    readonly isFavorite?: boolean;
    readonly userNote?: string | null;
  };

  async function readOutboxPayloads(driver: NodeDriver): Promise<OutboxPayload[]> {
    const rows = await driver.getAll<{ payload_json: string }>(
      "SELECT payload_json FROM sync_outbox WHERE event_type = 'highlight_upsert' ORDER BY local_seq ASC",
    );
    return rows.map((row) => JSON.parse(row.payload_json) as OutboxPayload);
  }

  async function readChapterNotes(driver: NodeDriver, packBookId: string) {
    const result = await listChapterHighlights(driver, { bookId: packBookId, chapterIndex: 0 });
    const record = result.anchored[0];
    return record?.notes.find((note) => note.source === 'user')?.body ?? '';
  }

  it('输入想法 → 切共享 → 保存：本地行与 outbox payload 的 userNote 都不为 null，共享位一致', async () => {
    const { driver, packBookId } = await openFixture();
    try {
      // 1) 收藏金句（尚未划线 → 新建划线，不写任何想法）。
      const created = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        sharedToClub: false,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      // 2) 段落面板里输入想法（尚未点保存）。
      let draft = applyNoteDraftEdit(initialNoteDraftState(''), NOTE);
      // 3) 点「共享给书友」：未保存的想法必须随共享位一起落库，绝不丢。
      const sharePatch = planParagraphShareToggle({
        currentlyShared: created.sharedToClub,
        draft,
      });
      const shared = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: created.highlightId,
        isFavorite: created.isFavorite,
        sharedToClub: sharePatch.sharedToClub,
        ...(sharePatch.note === undefined ? {} : { note: sharePatch.note }),
        localDate: LOCAL_DATE,
        nowMs: NOW + 2,
      });
      expect(shared.sharedToClub).toBe(true);
      expect(shared.noteSummary).toBe(NOTE);
      // 切共享后的章批注重载：手写草稿绝不被覆盖。
      draft = syncNoteDraftFromUserNote(draft, shared.noteSummary);
      expect(draft.note).toBe(NOTE);

      // 4) 点「保存想法」：想法与共享状态一起落库、一起同步。
      const savePlan = planParagraphNoteSave({ highlight: shared, note: draft.note });
      expect(savePlan.kind).toBe('upsert');
      if (savePlan.kind !== 'upsert') {
        return;
      }
      const saved = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: shared.highlightId,
        ...savePlan.patch,
        localDate: LOCAL_DATE,
        nowMs: NOW + 3,
      });
      draft = settleNoteDraftAfterSave(draft, savePlan.patch.note);
      expect(draft).toEqual({ note: NOTE, edited: false });
      expect(saved.sharedToClub).toBe(true);
      expect(saved.isFavorite).toBe(true);
      expect(saved.noteSummary).toBe(NOTE);

      // 本地库：共享位 + 想法都在同一行。
      expect(await readShared(driver, created.highlightId)).toBe(1);
      expect(await readChapterNotes(driver, packBookId)).toBe(NOTE);
      // 同步 payload：最新一条 highlight_upsert 的 userNote 不为 null，共享位一致。
      const payloads = await readOutboxPayloads(driver);
      expect(payloads.length).toBeGreaterThanOrEqual(3);
      const latest = payloads[payloads.length - 1];
      expect(latest?.sharedToClub).toBe(true);
      expect(latest?.isFavorite).toBe(true);
      expect(latest?.userNote).toBe(NOTE);
      expect(latest?.userNote).not.toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('先开共享、再写想法、再保存：共享位保持 true，想法照常写入', async () => {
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
      const draft = applyNoteDraftEdit(initialNoteDraftState(''), NOTE);
      const savePlan = planParagraphNoteSave({ highlight: shared, note: draft.note });
      expect(savePlan.kind).toBe('upsert');
      if (savePlan.kind !== 'upsert') {
        return;
      }
      expect(savePlan.patch.sharedToClub).toBe(true);
      await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: shared.highlightId,
        ...savePlan.patch,
        localDate: LOCAL_DATE,
        nowMs: NOW + 2,
      });
      expect(await readShared(driver, shared.highlightId)).toBe(1);
      expect(await readChapterNotes(driver, packBookId)).toBe(NOTE);
      const payloads = await readOutboxPayloads(driver);
      const latest = payloads[payloads.length - 1];
      expect(latest?.sharedToClub).toBe(true);
      expect(latest?.userNote).toBe(NOTE);
    } finally {
      await driver.close();
    }
  });

  it('输入想法 → 开共享 → 再取消共享：想法仍保留，取消后共享位归零', async () => {
    const { driver, packBookId } = await openFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        sharedToClub: false,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      const draft = applyNoteDraftEdit(initialNoteDraftState(''), NOTE);
      const on = planParagraphShareToggle({ currentlyShared: false, draft });
      const afterOn = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: created.highlightId,
        isFavorite: true,
        sharedToClub: on.sharedToClub,
        ...(on.note === undefined ? {} : { note: on.note }),
        localDate: LOCAL_DATE,
        nowMs: NOW + 2,
      });
      const off = planParagraphShareToggle({ currentlyShared: afterOn.sharedToClub, draft });
      const afterOff = await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        highlightId: created.highlightId,
        isFavorite: true,
        sharedToClub: off.sharedToClub,
        ...(off.note === undefined ? {} : { note: off.note }),
        localDate: LOCAL_DATE,
        nowMs: NOW + 3,
      });
      expect(afterOn.sharedToClub).toBe(true);
      expect(afterOff.sharedToClub).toBe(false);
      expect(afterOff.noteSummary).toBe(NOTE);
      expect(await readShared(driver, created.highlightId)).toBe(0);
      expect(await readChapterNotes(driver, packBookId)).toBe(NOTE);
    } finally {
      await driver.close();
    }
  });

  it('保存后关闭再打开面板：从已落库想法重新初始化，显示保存的想法', async () => {
    const { driver, packBookId } = await openFixture();
    try {
      await upsertParagraphHighlight(driver, {
        bookId: packBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段正文。',
        isFavorite: true,
        sharedToClub: true,
        note: NOTE,
        localDate: LOCAL_DATE,
        nowMs: NOW + 1,
      });
      // 重开面板：以库里的想法初始化输入框。
      const reopened = initialNoteDraftState(await readChapterNotes(driver, packBookId));
      expect(reopened).toEqual({ note: NOTE, edited: false });
    } finally {
      await driver.close();
    }
  });
});
