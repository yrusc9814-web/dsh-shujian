/**
 * VAN-242 真 SQLite 集成测试：划线 / 想法增删改、章节分桶与重启持久化。
 *
 * 全部走 Node 24 内置 `node:sqlite` 与真实迁移，不 mock 任何 SQL。
 */
import { describe, expect, it } from 'vitest';

import { computeChapterHash, syncEventSchema } from '@glint/core';

import { getBookDetail } from '../library-store';
import { upsertBookPack } from '../book-pack-store';
import {
  composeHighlightNoteSummary,
  isAnchoredHighlight,
  listBookFavoriteHighlights,
  listChapterHighlights,
  softDeleteHighlight,
  setHighlightFavorite,
  upsertParagraphHighlight,
} from '../highlight-store';
import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import {
  currentPid,
  loadNodeFs,
  loadNodeOs,
  openNodeSqliteDriver,
  openNodeSqliteTestDriver,
} from './node-sqlite-driver';

const LOCAL_DATE = '2026-12-13';
const PACK_ID = 'hl-pack';
const LOCAL_BOOK_ID = 'hl-local-book';

interface ChapterSpec {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
}

const V1_CHAPTERS: readonly ChapterSpec[] = [
  {
    id: 'hl-ch-1',
    index: 0,
    title: '第一章 预读',
    paragraphs: ['第一段：先看目录。', '第二段：写下三个问题。', '第三段：带着问题读。'],
  },
  {
    id: 'hl-ch-2',
    index: 1,
    title: '第二章 卡片',
    paragraphs: ['第一段：一张卡一个想法。', '第二段：卡片写三层。', '第三段：配一条证据。'],
  },
  {
    id: 'hl-ch-3',
    index: 2,
    title: '第三章 复习',
    paragraphs: ['第一段：间隔复习。', '第二段：先回忆再核对。', '第三段：主动输出。'],
  },
];

/** 构造可升级的合法书包（章节可选变更）。 */
function buildPack(options: {
  readonly packVersion: number;
  readonly chapters: readonly ChapterSpec[];
}): unknown {
  return {
    schemaVersion: '1.0',
    packId: PACK_ID,
    packVersion: options.packVersion,
    book: {
      title: '划线测试书',
      author: '测试作者',
      kind: 'methodology',
      cover: { hue: 'leaf', motif: 'stacked_bars' },
    },
    chapters: options.chapters.map((chapter) => ({
      id: chapter.id,
      index: chapter.index,
      title: chapter.title,
      paragraphs: [...chapter.paragraphs],
    })),
    questions: [
      {
        id: 'hl-q-1',
        type: 'single_choice',
        prompt: '预读写几个问题？',
        options: ['一个', '三个'],
        correctOptionIndex: 1,
        referenceAnswer: '三个。',
        explanation: '原文写三个问题。',
        evidenceQuote: '写下三个问题',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 1 },
      },
    ],
  };
}

/** 打开内存库并导入 v1 书包。 */
async function openPackFixture(): Promise<{ driver: SqliteDriver; bookId: string }> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  const result = await upsertBookPack(driver, buildPack({ packVersion: 1, chapters: V1_CHAPTERS }), {
    sourceType: 'book_pack',
    nowMs: 1_000,
  });
  return { driver, bookId: result.bookId };
}

/** 在既有驱动上插入一本未绑定题包的本地导入书（`pack_id IS NULL`）。 */
async function insertLocalBook(driver: SqliteDriver): Promise<string> {
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, 'txt', 'literary', '本地导入书', '本地作者', NULL, NULL,
       'leaf', 'stacked_bars', 1, 0, 0, 0, 100, 100)`,
    [LOCAL_BOOK_ID],
  );
  const paragraphs = ['本地第一段。', '本地第二段。'];
  await driver.run(
    `INSERT INTO chapters (
       book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count,
       content_hash, archived
     ) VALUES (?, 'local-ch', 0, '本地第一章', ?, ?, ?, ?, 0)`,
    [
      LOCAL_BOOK_ID,
      JSON.stringify(paragraphs),
      paragraphs.length,
      paragraphs.join('').length,
      computeChapterHash('本地第一章', paragraphs),
    ],
  );
  return LOCAL_BOOK_ID;
}

/** 打开内存库并插入一本未绑定题包的本地导入书（`pack_id IS NULL`）。 */
async function openLocalBookFixture(): Promise<{ driver: SqliteDriver; bookId: string }> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  const bookId = await insertLocalBook(driver);
  return { driver, bookId };
}

interface OutboxEventShape {
  readonly event_type: string;
  readonly payload_json: string;
  readonly client_event_id: string;
}

async function readOutbox(driver: SqliteDriver): Promise<OutboxEventShape[]> {
  return driver.getAll<OutboxEventShape>(
    'SELECT event_type, payload_json, client_event_id FROM sync_outbox ORDER BY local_seq ASC',
  );
}

describe('upsertParagraphHighlight：新建 / 编辑 / 清空 / 软删除 / 重启持久化', () => {
  it('新建纯划线：入队 highlight_upsert 且 payload 无空 note，划线数变 1', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const result = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect(result.created).toBe(true);
      expect(result.isFavorite).toBe(true);
      expect(result.noteSummary).toBe('');
      expect(result.notes).toEqual([]);

      const events = await readOutbox(driver);
      expect(events).toHaveLength(1);
      expect(events[0]?.event_type).toBe('highlight_upsert');
      const payload = JSON.parse(events[0]?.payload_json ?? '{}') as Record<string, unknown>;
      // 协议红线：没有想法时 payload 必须完全没有 note 键（不能是 '' / null）。
      expect(Object.hasOwn(payload, 'note')).toBe(false);
      expect(payload).toMatchObject({
        highlightId: result.highlightId,
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        packId: PACK_ID,
        packVersion: 1,
        sharedToClub: false,
      });
      // 事件必须能通过严格协议校验。
      expect(() =>
        syncEventSchema.parse({
          clientEventId: events[0]?.client_event_id,
          schemaVersion: 1,
          localDate: LOCAL_DATE,
          historical: false,
          type: 'highlight_upsert',
          payload,
        }),
      ).not.toThrow();

      const detail = await getBookDetail(driver, bookId);
      expect(detail?.highlightCount).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('同段编辑想法 + 共享：复用同一 highlightId，划线数不翻倍，批注落盘', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const updated = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        note: '  我的想法：问题要具体。  ',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });
      expect(updated.created).toBe(false);
      expect(updated.highlightId).toBe(created.highlightId);
      expect(updated.noteSummary).toBe('我的想法：问题要具体。');
      expect(updated.notes).toHaveLength(1);
      expect(updated.notes[0]).toMatchObject({
        body: '我的想法：问题要具体。',
        source: 'user',
      });
      expect(updated.sharedToClub).toBe(true);

      expect((await getBookDetail(driver, bookId))?.highlightCount).toBe(1);

      const events = await readOutbox(driver);
      expect(events).toHaveLength(2);
      const secondPayload = JSON.parse(events[1]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(secondPayload.note).toBe('我的想法：问题要具体。');
      expect(secondPayload.sharedToClub).toBe(true);
      // 同上一条 highlightId：是更新而不是新行。
      expect(secondPayload.highlightId).toBe(created.highlightId);

      const chapter = await listChapterHighlights(driver, { bookId, chapterIndex: 0 });
      expect(chapter.anchored).toHaveLength(1);
      expect(chapter.anchored[0]?.notes.map((note) => note.body)).toEqual([
        '我的想法：问题要具体。',
      ]);
      expect(chapter.summary).toEqual([]);

      const favorites = await listBookFavoriteHighlights(driver);
      expect(favorites).toHaveLength(1);
      expect(favorites[0]?.bookTitle).toBe('划线测试书');
      expect(favorites[0]?.notes[0]?.body).toBe('我的想法：问题要具体。');
    } finally {
      await driver.close();
    }
  });

  it('清空想法：note 键消失、用户批注软删、划线保留', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 1,
        paragraphIndex: 2,
        quote: '第三段：配一条证据。',
        note: '证据能指回原处。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const cleared = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 1,
        paragraphIndex: 2,
        quote: '第三段：配一条证据。',
        note: '   ',
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });
      expect(cleared.highlightId).toBe(created.highlightId);
      expect(cleared.noteSummary).toBe('');
      expect(cleared.notes).toEqual([]);

      const events = await readOutbox(driver);
      const payload = JSON.parse(events[1]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(Object.hasOwn(payload, 'note')).toBe(false);

      const rows = await driver.getAll<{ body: string; deleted_at_ms: number | null }>(
        'SELECT body, deleted_at_ms FROM highlight_notes WHERE highlight_id = ?',
        [created.highlightId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.body).toBe('证据能指回原处。');
      expect(rows[0]?.deleted_at_ms).toBe(3_000);
      expect((await getBookDetail(driver, bookId))?.highlightCount).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('本地导入书（pack_id 为 null）：payload 省略 packId / packVersion', async () => {
    const { driver, bookId } = await openLocalBookFixture();
    try {
      const result = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '本地第一段。',
        note: '本地书也要能划线。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect(result.highlightId).toHaveLength(36);

      const events = await readOutbox(driver);
      const payload = JSON.parse(events[0]?.payload_json ?? '{}') as Record<string, unknown>;
      // 协议红线：本地书必须完全省略 packId / packVersion，不能传 null。
      expect(Object.hasOwn(payload, 'packId')).toBe(false);
      expect(Object.hasOwn(payload, 'packVersion')).toBe(false);
      expect(() =>
        syncEventSchema.parse({
          clientEventId: events[0]?.client_event_id,
          schemaVersion: 1,
          localDate: LOCAL_DATE,
          historical: false,
          type: 'highlight_upsert',
          payload,
        }),
      ).not.toThrow();

      const chapter = await listChapterHighlights(driver, { bookId, chapterIndex: 0 });
      expect(chapter.anchored).toHaveLength(1);
      expect(chapter.anchored[0]?.packId).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('软删除：入队 highlight_delete、划线与批注均标删、重删幂等且不重发事件', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 2,
        quote: '第三段：带着问题读。',
        note: '眼睛会自己筛选。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect((await getBookDetail(driver, bookId))?.highlightCount).toBe(1);

      const deleted = await softDeleteHighlight(driver, {
        highlightId: created.highlightId,
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      expect(deleted.deleted).toBe(true);
      expect(deleted.clientEventId).not.toBeNull();

      const events = await readOutbox(driver);
      expect(events.map((event) => event.event_type)).toEqual([
        'highlight_upsert',
        'highlight_delete',
      ]);
      const deletePayload = JSON.parse(events[1]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(deletePayload).toEqual({ highlightId: created.highlightId });

      const highlightRow = await driver.getFirst<{ deleted_at_ms: number | null }>(
        'SELECT deleted_at_ms FROM highlights WHERE id = ?',
        [created.highlightId],
      );
      expect(highlightRow?.deleted_at_ms).toBe(4_000);
      const noteRow = await driver.getFirst<{ deleted_at_ms: number | null }>(
        'SELECT deleted_at_ms FROM highlight_notes WHERE highlight_id = ?',
        [created.highlightId],
      );
      expect(noteRow?.deleted_at_ms).toBe(4_000);

      expect((await getBookDetail(driver, bookId))?.highlightCount).toBe(0);

      const again = await softDeleteHighlight(driver, {
        highlightId: created.highlightId,
        localDate: LOCAL_DATE,
        nowMs: 5_000,
      });
      expect(again).toEqual({ deleted: false, clientEventId: null, localSeq: null });
      expect(await readOutbox(driver)).toHaveLength(2);
    } finally {
      await driver.close();
    }
  });

  it('基于同一 SQLite 文件重开驱动：划线与想法 100% 完整读回', async () => {
    const os = loadNodeOs();
    const fs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-highlight-${currentPid()}-${Date.now()}.db`;
    const cleanup = (): void => {
      fs.rmSync(path, { force: true });
      fs.rmSync(`${path}-wal`, { force: true });
      fs.rmSync(`${path}-shm`, { force: true });
    };

    let first = openNodeSqliteDriver(path);
    let highlightId = '';
    try {
      await runLocalMigrations(first);
      const book = await upsertBookPack(first, buildPack({ packVersion: 1, chapters: V1_CHAPTERS }), {
        sourceType: 'book_pack',
        nowMs: 1_000,
      });
      const created = await upsertParagraphHighlight(first, {
        bookId: book.bookId,
        chapterIndex: 1,
        paragraphIndex: 1,
        quote: '第二段：卡片写三层。',
        note: '正面、背面、行动。',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      highlightId = created.highlightId;
    } finally {
      await first.close();
    }

    const reopened = openNodeSqliteDriver(path);
    try {
      const chapter = await listChapterHighlights(reopened, { bookId: PACK_ID, chapterIndex: 1 });
      expect(chapter.anchored).toHaveLength(1);
      const record = chapter.anchored[0];
      expect(record?.id).toBe(highlightId);
      expect(record?.quote).toBe('第二段：卡片写三层。');
      expect(record?.sharedToClub).toBe(true);
      expect(record?.notes).toHaveLength(1);
      expect(record?.notes[0]?.body).toBe('正面、背面、行动。');
      expect(record?.notes[0]?.source).toBe('user');

      const favorites = await listBookFavoriteHighlights(reopened, PACK_ID);
      expect(favorites).toHaveLength(1);
      expect(favorites[0]?.notes[0]?.body).toBe('正面、背面、行动。');
    } finally {
      await reopened.close();
      cleanup();
    }
  });
  it('显式 highlightId 不得跨书写入：整笔回滚，不产出脏行与事件', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const localBookId = await insertLocalBook(driver);
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '第一段：先看目录。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const outboxBefore = await readOutbox(driver);
      await expect(
        upsertParagraphHighlight(driver, {
          bookId: localBookId,
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '本地第一段。',
          highlightId: created.highlightId,
          localDate: LOCAL_DATE,
          nowMs: 3_000,
        }),
      ).rejects.toThrow('属于另一本书');
      expect(await readOutbox(driver)).toHaveLength(outboxBefore.length);
      const row = await driver.getFirst<{ book_id: string; quote: string }>(
        'SELECT book_id, quote FROM highlights WHERE id = ?',
        [created.highlightId],
      );
      expect(row).toEqual({ book_id: PACK_ID, quote: '第一段：先看目录。' });
    } finally {
      await driver.close();
    }
  });

  it('段落越界 / 书籍不存在 / 空引文都在事务内清晰报错且零写入', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      await expect(
        upsertParagraphHighlight(driver, {
          bookId,
          chapterIndex: 0,
          paragraphIndex: 99,
          quote: '不存在的段落。',
          localDate: LOCAL_DATE,
          nowMs: 2_000,
        }),
      ).rejects.toThrow('段落索引越界');
      await expect(
        upsertParagraphHighlight(driver, {
          bookId: 'missing-book',
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '书不存在。',
          localDate: LOCAL_DATE,
          nowMs: 2_000,
        }),
      ).rejects.toThrow('书籍不存在或已归档');
      await expect(
        upsertParagraphHighlight(driver, {
          bookId,
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '   ',
          localDate: LOCAL_DATE,
          nowMs: 2_000,
        }),
      ).rejects.toThrow('划线引文不能为空');
      await expect(
        upsertParagraphHighlight(driver, {
          bookId,
          chapterIndex: 99,
          paragraphIndex: 0,
          quote: '章不存在。',
          localDate: LOCAL_DATE,
          nowMs: 2_000,
        }),
      ).rejects.toThrow('不存在或已归档');
      expect(await readOutbox(driver)).toHaveLength(0);
      expect((await getBookDetail(driver, bookId))?.highlightCount).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('软删除不存在的划线：直接返回 deleted false 且不发事件', async () => {
    const { driver } = await openPackFixture();
    try {
      expect(
        await softDeleteHighlight(driver, {
          highlightId: 'missing-highlight',
          localDate: LOCAL_DATE,
          nowMs: 2_000,
        }),
      ).toEqual({ deleted: false, clientEventId: null, localSeq: null });
      expect(await readOutbox(driver)).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('严格协议红线：非法 localDate 与空 highlightId 立即抛错', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      await expect(
        upsertParagraphHighlight(driver, {
          bookId,
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '第一段：先看目录。',
          localDate: '2026-02-30',
          nowMs: 2_000,
        }),
      ).rejects.toThrow();
      await expect(
        softDeleteHighlight(driver, {
          highlightId: '  ',
          localDate: LOCAL_DATE,
          nowMs: 2_000,
        }),
      ).rejects.toThrow('缺少 highlightId');
      expect(await readOutbox(driver)).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });
});

describe('listChapterHighlights：精确挂载 vs 章节哈希变更自动转汇总', () => {
  it('v1 第 1 章第 2 段划线挂在 anchored；v2 改正文后自动进 summary 且引文想法不丢', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        note: '问题要能回答。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });

      const before = await listChapterHighlights(driver, { bookId, chapterIndex: 0 });
      expect(before.anchored).toHaveLength(1);
      expect(before.anchored[0]?.paragraphIndex).toBe(1);
      expect(before.anchored[0]?.notes[0]?.body).toBe('问题要能回答。');
      expect(before.summary).toEqual([]);

      // v2：改掉第 1 章正文（章节 contentHash 变化）。
      const v2Chapters: readonly ChapterSpec[] = [
        V1_CHAPTERS[0]!,
        ...V1_CHAPTERS.slice(1),
      ].map((chapter) =>
        chapter.index === 0
          ? {
              ...chapter,
              paragraphs: ['第一段：改写后先看目录。', '第二段：改写后写下四个问题。', '第三段：改写后带着问题读。'],
            }
          : chapter,
      );
      const upgrade = await upsertBookPack(driver, buildPack({ packVersion: 2, chapters: v2Chapters }), {
        sourceType: 'book_pack',
        nowMs: 3_000,
      });
      expect(upgrade.action).toBe('upgraded');

      const after = await listChapterHighlights(driver, { bookId, chapterIndex: 0 });
      expect(after.anchored).toEqual([]);
      expect(after.summary).toHaveLength(1);
      expect(after.summary[0]?.id).toBe(created.highlightId);
      expect(after.summary[0]?.quote).toBe('第二段：写下三个问题。');
      expect(after.summary[0]?.notes[0]?.body).toBe('问题要能回答。');
      expect(after.summary[0]?.detachedToChapterSummary).toBe(true);
      expect(after.summary[0]?.packVersion).toBe(1);
      expect(after.bookPackVersion).toBe(2);

      // 其它章不受影响：第 2 章仍是空的两桶。
      const other = await listChapterHighlights(driver, { bookId, chapterIndex: 1 });
      expect(other.anchored).toEqual([]);
      expect(other.summary).toEqual([]);
    } finally {
      await driver.close();
    }
  });

  it('段落索引越界 / 书包版本标记异常也归入 summary，绝不丢行', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 2,
        paragraphIndex: 2,
        quote: '第三段：主动输出。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      // 模拟历史脏行：同章哈希但段落下标越界（老版本段落数更多）。
      await driver.run(
        'UPDATE highlights SET paragraph_index = 99 WHERE id = ?',
        [created.highlightId],
      );
      const result = await listChapterHighlights(driver, { bookId, chapterIndex: 2 });
      expect(result.anchored).toEqual([]);
      expect(result.summary).toHaveLength(1);
      expect(result.summary[0]?.quote).toBe('第三段：主动输出。');
    } finally {
      await driver.close();
    }
  });

  it('章节已归档：本章划线全部进 summary，章节元数据为 null', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 2,
        paragraphIndex: 0,
        quote: '第一段：间隔复习。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      await driver.run('UPDATE chapters SET archived = 1 WHERE book_id = ? AND chapter_index = 2', [
        bookId,
      ]);
      const result = await listChapterHighlights(driver, { bookId, chapterIndex: 2 });
      expect(result.chapter).toBeNull();
      expect(result.anchored).toEqual([]);
      expect(result.summary).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });
});

describe('ai_companion 批注槽位（VAN-243 扩展口）', () => {
  it('AI 想法与用户想法并存，摘要按「用户 + AI」合并并写进事件 note', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 1,
        paragraphIndex: 0,
        quote: '第一段：一张卡一个想法。',
        note: '我先写下了自己的理解。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const withAi = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 1,
        paragraphIndex: 0,
        quote: '第一段：一张卡一个想法。',
        note: 'AI 伴读：一张卡承担一件事，组合才灵活。',
        noteSource: 'ai_companion',
        highlightId: created.highlightId,
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });
      expect(withAi.highlightId).toBe(created.highlightId);
      expect(withAi.notes.map((note) => note.source)).toEqual(['user', 'ai_companion']);
      expect(withAi.noteSummary).toBe(
        '我先写下了自己的理解。\n\nAI 伴读：一张卡承担一件事，组合才灵活。',
      );

      const events = await readOutbox(driver);
      const payload = JSON.parse(events[1]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload.note).toBe(withAi.noteSummary);

      const chapter = await listChapterHighlights(driver, { bookId, chapterIndex: 1 });
      expect(chapter.anchored[0]?.notes).toHaveLength(2);

      // 用户继续编辑自己的批注，不会覆盖 AI 批注。
      const edited = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 1,
        paragraphIndex: 0,
        quote: '第一段：一张卡一个想法。',
        note: '改过的用户想法。',
        highlightId: created.highlightId,
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      expect(edited.notes.map((note) => note.source)).toEqual(['user', 'ai_companion']);
      expect(edited.noteSummary).toBe(
        '改过的用户想法。\n\nAI 伴读：一张卡承担一件事，组合才灵活。',
      );
    } finally {
      await driver.close();
    }
  });
});

describe('M3.5-A：无损双槽批注 / 收藏隔离 / 单槽清空', () => {
  /** 造一条「双槽 + 共享」的划线，返回其 id。 */
  async function seedDualSlotHighlight(driver: SqliteDriver, bookId: string): Promise<string> {
    const created = await upsertParagraphHighlight(driver, {
      bookId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '第二段：写下三个问题。',
      note: '我的感悟：先问再读。',
      sharedToClub: true,
      localDate: LOCAL_DATE,
      nowMs: 2_000,
    });
    await upsertParagraphHighlight(driver, {
      bookId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '第二段：写下三个问题。',
      note: 'AI 伴读：问题要具体。',
      noteSource: 'ai_companion',
      highlightId: created.highlightId,
      localDate: LOCAL_DATE,
      nowMs: 3_000,
    });
    return created.highlightId;
  }

  it('取消收藏只翻收藏位：划线 + user / ai_companion 双槽 + 共享标记 100% 保留', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const highlightId = await seedDualSlotHighlight(driver, bookId);
      expect(await listBookFavoriteHighlights(driver, bookId)).toHaveLength(1);

      const result = await setHighlightFavorite(driver, {
        highlightId,
        isFavorite: false,
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      expect(result.updated).toBe(true);

      // 金句本不再显示。
      expect(await listBookFavoriteHighlights(driver, bookId)).toHaveLength(0);

      // 阅读器章节里划线、双槽批注、共享标记全部完好。
      const chapter = await listChapterHighlights(driver, { bookId, chapterIndex: 0 });
      const record = chapter.anchored.find((item) => item.id === highlightId);
      expect(record).toBeDefined();
      expect(record?.isFavorite).toBe(false);
      expect(record?.sharedToClub).toBe(true);
      expect(record?.detachedToChapterSummary).toBe(false);
      expect(record?.notes.map((note) => note.source).sort()).toEqual([
        'ai_companion',
        'user',
      ]);
      expect(record?.notes.find((note) => note.source === 'user')?.body).toBe(
        '我的感悟：先问再读。',
      );
      expect(record?.notes.find((note) => note.source === 'ai_companion')?.body).toBe(
        'AI 伴读：问题要具体。',
      );

      // 最新事件准确携带 isFavorite: false 与双槽非空批注。
      const events = await readOutbox(driver);
      const payload = JSON.parse(events[events.length - 1]?.payload_json ?? '{}') as Record<
        string,
        unknown
      >;
      expect(payload['isFavorite']).toBe(false);
      expect(payload['userNote']).toBe('我的感悟：先问再读。');
      expect(payload['aiCompanionNote']).toBe('AI 伴读：问题要具体。');
      expect(payload['sharedToClub']).toBe(true);
      expect(payload['note']).toBe('我的感悟：先问再读。\n\nAI 伴读：问题要具体。');
    } finally {
      await driver.close();
    }
  });

  it('setHighlightFavorite 幂等：目标值已一致 / 不存在 / 已软删都 0 事件', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        isFavorite: false,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const before = await readOutbox(driver);
      expect(
        await setHighlightFavorite(driver, {
          highlightId: created.highlightId,
          isFavorite: false,
          localDate: LOCAL_DATE,
          nowMs: 3_000,
        }),
      ).toEqual({ updated: false, clientEventId: null, localSeq: null });
      expect(
        await setHighlightFavorite(driver, {
          highlightId: 'missing-id',
          isFavorite: false,
          localDate: LOCAL_DATE,
          nowMs: 3_500,
        }),
      ).toEqual({ updated: false, clientEventId: null, localSeq: null });

      await softDeleteHighlight(driver, {
        highlightId: created.highlightId,
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      const afterDelete = await readOutbox(driver);
      expect(
        await setHighlightFavorite(driver, {
          highlightId: created.highlightId,
          isFavorite: true,
          localDate: LOCAL_DATE,
          nowMs: 5_000,
        }),
      ).toEqual({ updated: false, clientEventId: null, localSeq: null });
      expect(await readOutbox(driver)).toHaveLength(afterDelete.length);
      expect(afterDelete.length).toBe(before.length + 1);
    } finally {
      await driver.close();
    }
  });

  it('未传 note 时完全不动任何槽位；单槽清空绝不误伤另一槽', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const highlightId = await seedDualSlotHighlight(driver, bookId);

      // 不传 note 只改收藏位：双槽原样保留。
      await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        isFavorite: true,
        highlightId,
        localDate: LOCAL_DATE,
        nowMs: 4_000,
      });
      let record = (
        await listChapterHighlights(driver, { bookId, chapterIndex: 0 })
      ).anchored.find((item) => item.id === highlightId);
      expect(record?.notes).toHaveLength(2);

      // 单清 user：ai_companion 保留。
      await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        note: '   ',
        noteSource: 'user',
        highlightId,
        localDate: LOCAL_DATE,
        nowMs: 5_000,
      });
      record = (await listChapterHighlights(driver, { bookId, chapterIndex: 0 })).anchored.find(
        (item) => item.id === highlightId,
      );
      expect(record?.notes.map((note) => note.source)).toEqual(['ai_companion']);
      expect(record?.notes[0]?.body).toBe('AI 伴读：问题要具体。');

      // 单清 ai_companion：user 不受影响。
      await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        note: '我又写回来了。',
        highlightId,
        localDate: LOCAL_DATE,
        nowMs: 6_000,
      });
      await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        note: null,
        noteSource: 'ai_companion',
        highlightId,
        localDate: LOCAL_DATE,
        nowMs: 7_000,
      });
      record = (await listChapterHighlights(driver, { bookId, chapterIndex: 0 })).anchored.find(
        (item) => item.id === highlightId,
      );
      expect(record?.notes.map((note) => note.source)).toEqual(['user']);
      expect(record?.notes[0]?.body).toBe('我又写回来了。');
    } finally {
      await driver.close();
    }
  });

  it('批注正文含多空行时 userNote 与 aiCompanionNote 仍无损独立保留', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const userBody = '第一段感悟。\n\n第二段感悟。\n\n\n第三段感悟。';
      const aiBody = 'AI 上句。\n\nAI 下句。';
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 2,
        paragraphIndex: 0,
        quote: '第一段：间隔复习。',
        note: userBody,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 2,
        paragraphIndex: 0,
        quote: '第一段：间隔复习。',
        note: aiBody,
        noteSource: 'ai_companion',
        highlightId: created.highlightId,
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });

      const events = await readOutbox(driver);
      const payload = JSON.parse(events[events.length - 1]?.payload_json ?? '{}') as Record<
        string,
        unknown
      >;
      // trim 只去掉首尾空白，内部空行原样保留。
      expect(payload['userNote']).toBe(userBody);
      expect(payload['aiCompanionNote']).toBe(aiBody);
      expect(payload['note']).toBe(`${userBody}\n\n${aiBody}`);

      const record = (await listChapterHighlights(driver, { bookId, chapterIndex: 2 })).anchored[0];
      expect(record?.notes.find((note) => note.source === 'user')?.body).toBe(userBody);
      expect(record?.notes.find((note) => note.source === 'ai_companion')?.body).toBe(aiBody);
    } finally {
      await driver.close();
    }
  });

  it('Patch 语义：未传 isFavorite / sharedToClub 时保留既有值', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const created = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 1,
        paragraphIndex: 1,
        quote: '第二段：卡片写三层。',
        isFavorite: false,
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const updated = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 1,
        paragraphIndex: 1,
        quote: '第二段：卡片写三层。',
        note: '只改想法。',
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });
      expect(updated.highlightId).toBe(created.highlightId);
      expect(updated.isFavorite).toBe(false);
      expect(updated.sharedToClub).toBe(true);
      const row = await driver.getFirst<{ is_favorite: number; shared_to_club: number }>(
        'SELECT is_favorite, shared_to_club FROM highlights WHERE id = ?',
        [created.highlightId],
      );
      expect(row).toEqual({ is_favorite: 0, shared_to_club: 1 });
    } finally {
      await driver.close();
    }
  });

  it('章节改写转历史后：金句本标记 anchored false，阅读器归入 summary', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        note: '旧版感悟。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      const before = await listBookFavoriteHighlights(driver, bookId);
      expect(before[0]?.anchored).toBe(true);

      // 升级书包并改掉第 1 章正文 → 旧划线转「本章批注汇总」。
      const changed = V1_CHAPTERS.map((chapter) =>
        chapter.id === 'hl-ch-1'
          ? { ...chapter, paragraphs: ['全新第一段。', '全新第二段。', '全新第三段。'] }
          : chapter,
      );
      await upsertBookPack(driver, buildPack({ packVersion: 2, chapters: changed }), {
        sourceType: 'book_pack',
        nowMs: 3_000,
      });

      const after = await listBookFavoriteHighlights(driver, bookId);
      expect(after).toHaveLength(1);
      expect(after[0]?.anchored).toBe(false);
      expect(after[0]?.detachedToChapterSummary).toBe(true);
      // 本体与批注绝不因为「脱离正文」而丢失。
      expect(after[0]?.notes[0]?.body).toBe('旧版感悟。');

      const chapter = await listChapterHighlights(driver, { bookId, chapterIndex: 0 });
      expect(chapter.anchored).toHaveLength(0);
      expect(chapter.summary).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });

  it('成员 / 归档过滤：他人划线与已归档书的划线都不进金句本', async () => {
    const { driver, bookId } = await openPackFixture();
    try {
      const own = await upsertParagraphHighlight(driver, {
        bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: '第二段：写下三个问题。',
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      // 伪造一条他人划线（member_id 非空）。
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, member_id, chapter_index, paragraph_index, quote,
           pack_id, pack_version, chapter_content_hash, detached_to_chapter_summary,
           is_favorite, shared_to_club, client_event_id, server_seq,
           deleted_at_ms, created_at_ms, updated_at_ms
         ) VALUES ('other-member-hl', ?, 'member-x', 0, 1, '别人的划线',
           NULL, NULL, 'hash', 0, 1, 0, 'evt-x', NULL, NULL, 100, 100)`,
        [bookId],
      );
      const favorites = await listBookFavoriteHighlights(driver, bookId);
      expect(favorites.map((item) => item.id)).toEqual([own.highlightId]);

      // 书籍归档后整本划线都不再出现在金句本。
      await driver.run('UPDATE books SET archived = 1 WHERE id = ?', [bookId]);
      expect(await listBookFavoriteHighlights(driver, bookId)).toHaveLength(0);
      const chapter = await listChapterHighlights(driver, { bookId, chapterIndex: 0 });
      expect(chapter).toMatchObject({
        anchored: [],
        summary: [],
        bookPackId: null,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('纯函数：分桶判定与摘要合并', () => {
  const context = {
    packId: 'p1',
    packVersion: 2,
    contentHash: 'hash-2',
    paragraphCount: 3,
  } as const;

  it('只有元数据完全对齐才锚定', () => {
    expect(
      isAnchoredHighlight(
        {
          detachedToChapterSummary: false,
          chapterContentHash: 'hash-2',
          paragraphIndex: 2,
          packId: 'p1',
          packVersion: 2,
        },
        context,
      ),
    ).toBe(true);
  });

  it('哈希 / 版本 / 越界 / 已脱离任一不符都进汇总', () => {
    const base = {
      detachedToChapterSummary: false,
      chapterContentHash: 'hash-2',
      paragraphIndex: 1,
      packId: 'p1',
      packVersion: 2,
    } as const;
    expect(isAnchoredHighlight({ ...base, chapterContentHash: 'hash-1' }, context)).toBe(false);
    expect(isAnchoredHighlight({ ...base, packVersion: 1 }, context)).toBe(false);
    expect(isAnchoredHighlight({ ...base, packId: 'p2' }, context)).toBe(false);
    expect(isAnchoredHighlight({ ...base, paragraphIndex: 3 }, context)).toBe(false);
    expect(isAnchoredHighlight({ ...base, detachedToChapterSummary: true }, context)).toBe(false);
  });

  it('本地书（双侧 packId 为 null）不做版本判定，只看哈希与段号', () => {
    const localContext = {
      packId: null,
      packVersion: null,
      contentHash: 'h',
      paragraphCount: 2,
    } as const;
    expect(
      isAnchoredHighlight(
        {
          detachedToChapterSummary: false,
          chapterContentHash: 'h',
          paragraphIndex: 1,
          packId: null,
          packVersion: null,
        },
        localContext,
      ),
    ).toBe(true);
    expect(
      isAnchoredHighlight(
        {
          detachedToChapterSummary: false,
          chapterContentHash: 'h',
          paragraphIndex: 0,
          packId: null,
          packVersion: null,
        },
        { ...localContext, contentHash: 'h2' },
      ),
    ).toBe(false);
  });

  it('摘要合并：空白用户批注与 AI 批注都按顺序拼接', () => {
    expect(composeHighlightNoteSummary('  ', [])).toBe('');
    expect(composeHighlightNoteSummary('甲', [])).toBe('甲');
    expect(composeHighlightNoteSummary('', ['乙'])).toBe('乙');
    expect(composeHighlightNoteSummary(' 甲 ', [' 乙 ', ''])).toBe('甲\n\n乙');
  });
});
