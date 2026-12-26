/**
 * VAN-320-3A / V4：归档旧壳重绑迁移时 `reading_progress` 三列本机锚点的清零 / 保留语义。
 *
 * 规则：
 * - 目标书原有有效进度：本机三列（local_scroll_offset / local_char_offset /
 *   local_anchor_content_hash）照常保留，绝不被旧壳覆盖；
 * - 目标书无自有进度（空初始行或进度行缺失）：同步清零三列，旧壳锚点不迁移；
 * - 旧壳的 reset_epoch 仍按既有规则取两书最大并统一对齐三个 epoch 字段。
 */
import { describe, expect, it } from 'vitest';

import { deleteBookFromLibrary } from '../book-delete';
import { bindQuestionPackToLocalBook, importPastedArticle } from '../book-importer';
import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const PACK_ID = 'van320-v4-rebind-pack';
const OLD_P0 = '旧书第一段：风月无边山水人间烟火岁月静好，用于验证 V4 重绑迁移的本机锚点清零。';
const OLD_P1 = '旧书第二段：春花秋月何时了往事知多少小楼昨夜又东风，用于验证 V4 重绑迁移。';
const TARGET_P0 = '目标正文第一段：风月无边山水人间烟火岁月静好，用于验证 V4 目标书本机锚点保留。';
const TARGET_P1 = '目标正文第二段：春花秋月何时了往事知多少小楼昨夜又东风，用于验证 V4 目标书。';

interface ProgressRow {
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

function buildPack(title: string, packVersion: number, quote: string): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    packId: PACK_ID,
    packVersion,
    book: { title, author: '测试作者', kind: 'literary' },
    knowledgeCards: [
      {
        id: 'v4-card-1',
        title: 'V4 迁移卡',
        frontTrigger: '拿起书时',
        backInsight: '先写三个问题。',
        evidenceQuote: quote,
      },
    ],
    questions: [
      {
        id: 'v4-q-1',
        type: 'subjective',
        prompt: 'V4 迁移测试题',
        referenceAnswer: '参考答案',
        explanation: '解析说明',
        rubric: ['要点'],
        evidenceQuote: quote,
      },
    ],
    inspirations: [],
    roleplayScenarios: [],
  };
}

async function openDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

async function readProgress(
  driver: SqliteDriver,
  bookId: string,
): Promise<ProgressRow | null> {
  return driver.getFirst<ProgressRow>(
    `SELECT reset_epoch, furthest_reset_epoch, furthest_chapter_index, furthest_paragraph_index,
            resume_reset_epoch, resume_chapter_index, resume_paragraph_index,
            local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms
       FROM reading_progress WHERE book_id = ?`,
    [bookId],
  );
}

async function updateProgress(
  driver: SqliteDriver,
  bookId: string,
  row: ProgressRow,
): Promise<void> {
  await driver.run(
    `UPDATE reading_progress
        SET reset_epoch = ?, furthest_reset_epoch = ?, furthest_chapter_index = ?,
            furthest_paragraph_index = ?, resume_reset_epoch = ?, resume_chapter_index = ?,
            resume_paragraph_index = ?, local_scroll_offset = ?, local_char_offset = ?,
            local_anchor_content_hash = ?, updated_at_ms = ?
      WHERE book_id = ?`,
    [
      row.reset_epoch,
      row.furthest_reset_epoch,
      row.furthest_chapter_index,
      row.furthest_paragraph_index,
      row.resume_reset_epoch,
      row.resume_chapter_index,
      row.resume_paragraph_index,
      row.local_scroll_offset,
      row.local_char_offset,
      row.local_anchor_content_hash,
      row.updated_at_ms,
      bookId,
    ],
  );
}

const SHELL_PROGRESS: ProgressRow = {
  reset_epoch: 3,
  furthest_reset_epoch: 3,
  furthest_chapter_index: 5,
  furthest_paragraph_index: 6,
  resume_reset_epoch: 3,
  resume_chapter_index: 5,
  resume_paragraph_index: 1,
  local_scroll_offset: 88,
  local_char_offset: 777,
  local_anchor_content_hash: 'shell-hash',
  updated_at_ms: 300,
};

async function prepareShellAndTarget(
  driver: SqliteDriver,
  targetMode: 'initial' | 'missing' | ProgressRow,
): Promise<{ readonly shellBookId: string; readonly targetBookId: string }> {
  const shell = await importPastedArticle(
    driver,
    { title: '旧本地书', content: `${OLD_P0}\n\n${OLD_P1}` },
    { nowMs: 100 },
  );
  await bindQuestionPackToLocalBook(driver, shell.id, buildPack('旧本地书', 1, OLD_P0), {
    nowMs: 200,
  });
  const removed = await deleteBookFromLibrary(driver, {
    bookId: shell.id,
    localDate: '2026-12-01',
    nowMs: 300,
  });
  expect(removed.deleted).toBe(true);
  await updateProgress(driver, shell.id, SHELL_PROGRESS);

  const target = await importPastedArticle(
    driver,
    { title: '目标书', content: `${TARGET_P0}\n\n${TARGET_P1}` },
    { nowMs: 400 },
  );
  if (targetMode === 'missing') {
    await driver.run('DELETE FROM reading_progress WHERE book_id = ?', [target.id]);
  } else if (targetMode !== 'initial') {
    await updateProgress(driver, target.id, targetMode);
  }
  return { shellBookId: shell.id, targetBookId: target.id };
}

describe('V4 重绑旧壳迁移：reading_progress 本机锚点清零 / 保留', () => {
  it('目标书原有有效进度与本机锚点照常保留，旧壳锚点不覆盖', async () => {
    const driver = await openDriver();
    try {
      const targetProgress: ProgressRow = {
        reset_epoch: 1,
        furthest_reset_epoch: 1,
        furthest_chapter_index: 1,
        furthest_paragraph_index: 1,
        resume_reset_epoch: 1,
        resume_chapter_index: 1,
        resume_paragraph_index: 0,
        local_scroll_offset: 55,
        local_char_offset: 321,
        local_anchor_content_hash: 'target-hash',
        updated_at_ms: 150,
      };
      const { targetBookId } = await prepareShellAndTarget(driver, targetProgress);

      await bindQuestionPackToLocalBook(driver, targetBookId, buildPack('目标书', 2, TARGET_P0), {
        nowMs: 1_000,
      });

      expect(await readProgress(driver, targetBookId)).toEqual({
        reset_epoch: 3,
        furthest_reset_epoch: 3,
        furthest_chapter_index: 1,
        furthest_paragraph_index: 1,
        resume_reset_epoch: 3,
        resume_chapter_index: 1,
        resume_paragraph_index: 0,
        local_scroll_offset: 55,
        local_char_offset: 321,
        local_anchor_content_hash: 'target-hash',
        updated_at_ms: 1_000,
      });
    } finally {
      await driver.close();
    }
  });

  it('目标书为空初始行且正文变更：三列本机锚点清零，旧壳坐标不继承', async () => {
    const driver = await openDriver();
    try {
      const { targetBookId } = await prepareShellAndTarget(driver, 'initial');

      await bindQuestionPackToLocalBook(driver, targetBookId, buildPack('目标书', 2, TARGET_P0), {
        nowMs: 1_000,
      });

      expect(await readProgress(driver, targetBookId)).toEqual({
        reset_epoch: 3,
        furthest_reset_epoch: 3,
        furthest_chapter_index: 0,
        furthest_paragraph_index: 0,
        resume_reset_epoch: 3,
        resume_chapter_index: 0,
        resume_paragraph_index: 0,
        local_scroll_offset: 0,
        local_char_offset: 0,
        local_anchor_content_hash: null,
        updated_at_ms: 1_000,
      });
    } finally {
      await driver.close();
    }
  });

  it('目标书无进度行（target 为 null）：插入新行时三列全部清零为 0 / null', async () => {
    const driver = await openDriver();
    try {
      const { targetBookId } = await prepareShellAndTarget(driver, 'missing');
      expect(await readProgress(driver, targetBookId)).toBeNull();

      await bindQuestionPackToLocalBook(driver, targetBookId, buildPack('目标书', 2, TARGET_P0), {
        nowMs: 1_000,
      });

      expect(await readProgress(driver, targetBookId)).toEqual({
        reset_epoch: 3,
        furthest_reset_epoch: 3,
        furthest_chapter_index: 0,
        furthest_paragraph_index: 0,
        resume_reset_epoch: 3,
        resume_chapter_index: 0,
        resume_paragraph_index: 0,
        local_scroll_offset: 0,
        local_char_offset: 0,
        local_anchor_content_hash: null,
        updated_at_ms: 1_000,
      });
    } finally {
      await driver.close();
    }
  });
});
