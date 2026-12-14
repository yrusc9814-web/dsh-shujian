/**
 * 书包 packVersion 三态升级落库（VAN-239）。
 *
 * 场景：先导入 v1，写入历史作答 + 章节划线；再导入 v2：
 * - 1 题未变（unchanged：stale=0 archived=0）；
 * - 1 题改题干（stale：stale=1，旧作答仍在）；
 * - 1 题被删（archived：archived=1，旧作答仍在）；
 * - 1 章改段落（changed：该章划线 detached_to_chapter_summary=1）；
 * - 1 章被删（archived：archived=1，划线与作答零丢失）。
 */
import { describe, expect, it } from 'vitest';

import { computeChapterHash } from '@glint/core';

import type { SqliteDriver } from '../driver';
import { readInstalledPackVersion, upsertBookPack } from '../book-pack-store';
import { upsertParagraphHighlight } from '../highlight-store';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const PACK_ID = 'test-pack-upgrade';

interface QuestionSpec {
  readonly id: string;
  readonly prompt: string;
  readonly type?: 'single_choice' | 'true_false' | 'subjective';
}

interface ChapterSpec {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
}

function buildPack(options: {
  readonly packVersion: number;
  readonly chapters: readonly ChapterSpec[];
  readonly questions: readonly QuestionSpec[];
}): unknown {
  return {
    schemaVersion: '1.0',
    packId: PACK_ID,
    packVersion: options.packVersion,
    book: {
      title: '测试书包',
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
    knowledgeCards: [
      {
        id: 'card-1',
        title: '卡片一',
        frontTrigger: '触发',
        backInsight: '洞见',
        commonPitfall: '误区',
        actionStep: '行动',
        chapterIndex: 0,
        evidenceQuote: options.chapters[0]?.paragraphs[0] ?? '',
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        relatedQuestionIds: options.questions.map((question) => question.id),
      },
    ],
    questions: options.questions.map((question) => {
      const type = question.type ?? 'single_choice';
      const base = {
        id: question.id,
        prompt: question.prompt,
        referenceAnswer: '参考答案',
        explanation: '解析',
        evidenceQuote: options.chapters[0]?.paragraphs[0] ?? '',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      };
      if (type === 'single_choice') {
        return { ...base, type, options: ['甲', '乙'], correctOptionIndex: 0 };
      }
      if (type === 'true_false') {
        return { ...base, type, correctAnswer: true };
      }
      return { ...base, type, rubric: ['要点一'] };
    }),
    inspirations: [
      {
        id: 'insp-1',
        quote: options.chapters[0]?.paragraphs[0] ?? '',
        note: '批注',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    roleplayScenarios: [
      {
        id: 'rp-1',
        title: '情景一',
        context: '背景',
        opponentOpening: '开场',
        goal: '目标',
        rubric: ['要点'],
        relatedCardId: 'card-1',
      },
    ],
  };
}

const V1_CHAPTERS: readonly ChapterSpec[] = [
  {
    id: 'ch-1',
    index: 0,
    title: '第一章 稳定章',
    paragraphs: ['第一段保持原样。', '第二段保持原样。', '第三段保持原样。'],
  },
  {
    id: 'ch-2',
    index: 1,
    title: '第二章 将被改写',
    paragraphs: ['旧版本的第一段。', '旧版本的第二段。', '旧版本的第三段。'],
  },
  {
    id: 'ch-3',
    index: 2,
    title: '第三章 将被移除',
    paragraphs: ['第三章正文一。', '第三章正文二。', '第三章正文三。'],
  },
  {
    id: 'ch-4',
    index: 3,
    title: '第四章 保持不动',
    paragraphs: ['第四章正文一。', '第四章正文二。', '第四章正文三。'],
  },
];

const V1_QUESTIONS: readonly QuestionSpec[] = [
  { id: 'q-unchanged', prompt: '这道题一字不改' },
  { id: 'q-stale', prompt: '这道题第二版会改题干' },
  { id: 'q-archived', prompt: '这道题第二版会被删除' },
  { id: 'q-tf', prompt: '判断题保持不动', type: 'true_false' },
  { id: 'q-sub', prompt: '主观题保持不动', type: 'subjective' },
];

const V2_CHAPTERS: readonly ChapterSpec[] = [
  V1_CHAPTERS[0]!,
  {
    id: 'ch-2',
    index: 1,
    title: '第二章 已被改写',
    paragraphs: ['新版本的第一段。', '新版本的第二段。', '新版本的第三段。'],
  },
  V1_CHAPTERS[3]!,
  {
    id: 'ch-5',
    index: 4,
    title: '第五章 全新加入',
    paragraphs: ['新章节正文一。', '新章节正文二。', '新章节正文三。'],
  },
];

const V2_QUESTIONS: readonly QuestionSpec[] = [
  { id: 'q-unchanged', prompt: '这道题一字不改' },
  { id: 'q-stale', prompt: '这道题第二版改了题干' },
  { id: 'q-tf', prompt: '判断题保持不动', type: 'true_false' },
  { id: 'q-sub', prompt: '主观题保持不动', type: 'subjective' },
  { id: 'q-new', prompt: '这一版新增的题' },
];

async function seedProgressAndAnswers(driver: SqliteDriver, nowMs: number): Promise<void> {
  // 历史作答：三条来自 v1，指向后来会 stale / archived 的题。
  const inserts: readonly [string, number, string][] = [
    ['attempt-1', 1, 'q-stale'],
    ['attempt-2', 2, 'q-archived'],
    ['attempt-3', 3, 'q-unchanged'],
  ];
  for (const [id, seq, questionId] of inserts) {
    await driver.run(
      `INSERT INTO quiz_attempts (
         client_event_id, local_seq, book_id, question_id, question_type, status,
         is_correct, self_rated_mastered, answered_local_date, created_at_ms
       ) VALUES (?, ?, ?, ?, 'single_choice', 'graded', 0, 0, '2026-12-01', ?)`,
      [id, seq, PACK_ID, questionId, nowMs],
    );
  }
  // 划线：一章在被改写章（ch-2 -> chapter_index 1），一章在被移除章（ch-3 -> 2）。
  const changedChapterHash = computeChapterHash(
    V1_CHAPTERS[1]?.title ?? '',
    V1_CHAPTERS[1]?.paragraphs ?? [],
  );
  const archivedChapterHash = computeChapterHash(
    V1_CHAPTERS[2]?.title ?? '',
    V1_CHAPTERS[2]?.paragraphs ?? [],
  );
  const unchangedChapterHash = computeChapterHash(
    V1_CHAPTERS[0]?.title ?? '',
    V1_CHAPTERS[0]?.paragraphs ?? [],
  );
  const highlights: readonly [string, number, string, string][] = [
    ['hl-changed', 1, '旧版本的第一段。', changedChapterHash],
    ['hl-archived', 2, '第三章正文一。', archivedChapterHash],
    ['hl-unchanged', 0, '第一段保持原样。', unchangedChapterHash],
    // 同序号但属于别的章内容哈希：绝不能被误摘挂。
    ['hl-foreign-hash', 1, '别的章留下的旧划线。', 'f'.repeat(64)],
  ];
  for (const [id, chapterIndex, quote, chapterHash] of highlights) {
    await driver.run(
      `INSERT INTO highlights (
         id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
         client_event_id, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      [id, PACK_ID, chapterIndex, quote, chapterHash, `${id}-event`, nowMs, nowMs],
    );
  }
  await driver.run(
    `INSERT INTO highlight_notes (id, highlight_id, body, created_at_ms, updated_at_ms)
     VALUES ('note-1', 'hl-changed', '旧版批注', ?, ?)`,
    [nowMs, nowMs],
  );
  await driver.run(
    `INSERT INTO reading_progress (
       book_id, furthest_chapter_index, furthest_paragraph_index,
       resume_chapter_index, resume_paragraph_index, updated_at_ms
     ) VALUES (?, 2, 1, 1, 2, ?)
     ON CONFLICT(book_id) DO UPDATE SET
       furthest_chapter_index = 2,
       furthest_paragraph_index = 1,
       resume_chapter_index = 1,
       resume_paragraph_index = 2,
       updated_at_ms = excluded.updated_at_ms`,
    [PACK_ID, nowMs],
  );
}

async function prepareUpgradedBook(
  driver: SqliteDriver,
): Promise<{ firstAction: string; upgradeAction: string }> {
  const first = await upsertBookPack(driver, buildPack({
    packVersion: 1,
    chapters: V1_CHAPTERS,
    questions: V1_QUESTIONS,
  }), { sourceType: 'book_pack', nowMs: 1_000 });
  await seedProgressAndAnswers(driver, 2_000);
  const upgrade = await upsertBookPack(driver, buildPack({
    packVersion: 2,
    chapters: V2_CHAPTERS,
    questions: V2_QUESTIONS,
  }), { sourceType: 'book_pack', nowMs: 3_000 });
  return { firstAction: first.action, upgradeAction: upgrade.action };
}

describe('M3.5-A：判分字段哈希 / 快路径完整性 / 归档复活 / 划线版本推进', () => {
  /** 只含一道题的极简包（便于精确控制判分字段）。 */
  function buildSingleQuestionPack(options: {
    readonly packVersion: number;
    readonly question: Record<string, unknown>;
    readonly chapters?: readonly ChapterSpec[];
    readonly knowledgeCards?: readonly unknown[];
  }): unknown {
    const chapters = options.chapters ?? V1_CHAPTERS;
    return {
      schemaVersion: '1.0',
      packId: PACK_ID,
      packVersion: options.packVersion,
      book: {
        title: '测试书包',
        author: '测试作者',
        kind: 'methodology',
        cover: { hue: 'leaf', motif: 'stacked_bars' },
      },
      chapters: chapters.map((chapter) => ({
        id: chapter.id,
        index: chapter.index,
        title: chapter.title,
        paragraphs: [...chapter.paragraphs],
      })),
      knowledgeCards: options.knowledgeCards ?? [],
      questions: [
        {
          evidenceQuote: chapters[0]?.paragraphs[0] ?? '',
          chapterIndex: 0,
          evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
          referenceAnswer: '参考答案',
          explanation: '解析',
          ...options.question,
        },
      ],
      inspirations: [],
      roleplayScenarios: [],
    };
  }

  it('仅改解析 / 原书引文（判分哈希不变）：升级成功落库且 stale 仍为 0', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const base = {
        id: 'q-explain',
        type: 'true_false',
        prompt: '判断题',
        correctAnswer: true,
      } as const;
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 1,
          question: { ...base, explanation: '旧解析', evidenceQuote: '旧引文' },
        }),
        { nowMs: 1_000 },
      );
      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 2,
          question: {
            ...base,
            // 只改「非判分展示字段」：哈希不变 → unchanged 分支，
            // 但新解析与新引文必须立即落库，且 stale 保持 0（保留 SRS 掌握度）。
            explanation: '新解析：这一句更准确。',
            evidenceQuote: '新引文：原文第 1 章第 1 段。',
          },
        }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      expect(result.summary.staleQuestions).toBe(0);
      const row = await driver.getFirst<{
        stale: number;
        explanation: string;
        evidence_quote: string;
      }>('SELECT stale, explanation, evidence_quote FROM questions WHERE book_id = ? AND id = ?', [
        PACK_ID,
        'q-explain',
      ]);
      expect(row).toEqual({
        stale: 0,
        explanation: '新解析：这一句更准确。',
        evidence_quote: '新引文：原文第 1 章第 1 段。',
      });
    } finally {
      await driver.close();
    }
  });

  it('仅改判断题真值：哈希变化 → 识别 stale 且新真值生效', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 1,
          question: { id: 'q-tf', type: 'true_false', prompt: '判断题', correctAnswer: true },
        }),
        { nowMs: 1_000 },
      );
      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 2,
          question: { id: 'q-tf', type: 'true_false', prompt: '判断题', correctAnswer: false },
        }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      expect(result.summary.staleQuestions).toBe(1);
      const row = await driver.getFirst<{ stale: number; correct_boolean: number }>(
        'SELECT stale, correct_boolean FROM questions WHERE book_id = ? AND id = ?',
        [PACK_ID, 'q-tf'],
      );
      expect(row).toEqual({ stale: 1, correct_boolean: 0 });
    } finally {
      await driver.close();
    }
  });

  it('仅改单选正确项：哈希变化 → 识别 stale 且新正确项生效', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const base = {
        id: 'q-sc',
        type: 'single_choice',
        prompt: '单选题',
        options: ['甲', '乙'],
      } as const;
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 1,
          question: { ...base, correctOptionIndex: 0 },
        }),
        { nowMs: 1_000 },
      );
      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 2,
          question: { ...base, correctOptionIndex: 1 },
        }),
        { nowMs: 2_000 },
      );
      expect(result.summary.staleQuestions).toBe(1);
      const row = await driver.getFirst<{ stale: number; correct_option_index: number }>(
        'SELECT stale, correct_option_index FROM questions WHERE book_id = ? AND id = ?',
        [PACK_ID, 'q-sc'],
      );
      expect(row).toEqual({ stale: 1, correct_option_index: 1 });
    } finally {
      await driver.close();
    }
  });

  it('仅改主观题 rubric：哈希变化 → 识别 stale 且新 rubric 落库', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 1,
          question: { id: 'q-sub', type: 'subjective', prompt: '主观题', rubric: ['要点一'] },
        }),
        { nowMs: 1_000 },
      );
      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 2,
          question: {
            id: 'q-sub',
            type: 'subjective',
            prompt: '主观题',
            rubric: ['要点一', '要点二'],
          },
        }),
        { nowMs: 2_000 },
      );
      expect(result.summary.staleQuestions).toBe(1);
      const row = await driver.getFirst<{ stale: number; rubric_json: string }>(
        'SELECT stale, rubric_json FROM questions WHERE book_id = ? AND id = ?',
        [PACK_ID, 'q-sub'],
      );
      expect(row?.stale).toBe(1);
      expect(JSON.parse(row?.rubric_json ?? '[]')).toEqual(['要点一', '要点二']);
    } finally {
      await driver.close();
    }
  });

  it('stale 题目变更题型时同步写 type，不留下半新半旧脏行', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 1,
          question: {
            id: 'q-shift',
            type: 'single_choice',
            prompt: '题干不变但题型改了',
            options: ['甲', '乙'],
            correctOptionIndex: 1,
          },
        }),
        { nowMs: 1_000 },
      );
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({
          packVersion: 2,
          question: {
            id: 'q-shift',
            type: 'true_false',
            prompt: '题干不变但题型改了',
            correctAnswer: true,
          },
        }),
        { nowMs: 2_000 },
      );
      const row = await driver.getFirst<{
        type: string;
        options_json: string | null;
        correct_option_index: number | null;
        correct_boolean: number | null;
        stale: number;
      }>(
        `SELECT type, options_json, correct_option_index, correct_boolean, stale
           FROM questions WHERE book_id = ? AND id = ?`,
        [PACK_ID, 'q-shift'],
      );
      expect(row).toEqual({
        type: 'true_false',
        options_json: null,
        correct_option_index: null,
        correct_boolean: 1,
        stale: 1,
      });
    } finally {
      await driver.close();
    }
  });

  it('同版本只改知识卡内容：不走错误快路径，正常落库', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const chapters = V1_CHAPTERS;
      const question = {
        id: 'q-1',
        type: 'single_choice',
        prompt: '题目',
        options: ['甲', '乙'],
        correctOptionIndex: 0,
      } as const;
      const cardV1 = {
        id: 'card-1',
        title: '卡片一',
        frontTrigger: '触发',
        backInsight: '洞见旧',
        evidenceQuote: chapters[0]?.paragraphs[0] ?? '',
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      };
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question, chapters, knowledgeCards: [cardV1] }),
        { nowMs: 1_000 },
      );
      const replay = await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question, chapters, knowledgeCards: [cardV1] }),
        { nowMs: 1_500 },
      );
      expect(replay.action).toBe('unchanged');

      const cardV2 = { ...cardV1, backInsight: '洞见新' };
      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question, chapters, knowledgeCards: [cardV2] }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      const row = await driver.getFirst<{ back_insight: string }>(
        'SELECT back_insight FROM knowledge_cards WHERE book_id = ? AND id = ?',
        [PACK_ID, 'card-1'],
      );
      expect(row?.back_insight).toBe('洞见新');
    } finally {
      await driver.close();
    }
  });

  it('同版本只调换章节顺序：不走错误快路径，chapter_index 正确重排', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const question = {
        id: 'q-1',
        type: 'true_false',
        prompt: '题目',
        correctAnswer: true,
      } as const;
      const orderA: readonly ChapterSpec[] = [
        { id: 'ch-a', index: 0, title: 'A', paragraphs: ['A 正文。'] },
        { id: 'ch-b', index: 1, title: 'B', paragraphs: ['B 正文。'] },
      ];
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question, chapters: orderA }),
        { nowMs: 1_000 },
      );
      const orderB: readonly ChapterSpec[] = [
        { id: 'ch-a', index: 1, title: 'A', paragraphs: ['A 正文。'] },
        { id: 'ch-b', index: 0, title: 'B', paragraphs: ['B 正文。'] },
      ];
      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question, chapters: orderB }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      const rows = await driver.getAll<{ id: string; chapter_index: number }>(
        'SELECT id, chapter_index FROM chapters WHERE book_id = ? AND archived = 0 ORDER BY id',
        [PACK_ID],
      );
      expect(rows).toEqual([
        { id: 'ch-a', chapter_index: 1 },
        { id: 'ch-b', chapter_index: 0 },
      ]);
    } finally {
      await driver.close();
    }
  });

  it('归档章改内容后复活：旧序号已被新章占用也不撞唯一索引', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const question = {
        id: 'q-1',
        type: 'true_false',
        prompt: '题目',
        correctAnswer: true,
      } as const;
      const v1: readonly ChapterSpec[] = [
        { id: 'ch-old', index: 0, title: '旧章', paragraphs: ['旧章正文。'] },
      ];
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question, chapters: v1 }),
        { nowMs: 1_000 },
      );
      // v2 移除 ch-old，新增 ch-new 占用 index 0。
      const v2: readonly ChapterSpec[] = [
        { id: 'ch-new', index: 0, title: '新章', paragraphs: ['新章正文。'] },
      ];
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 2, question, chapters: v2 }),
        { nowMs: 2_000 },
      );
      expect(
        await driver.getFirst<{ archived: number }>(
          'SELECT archived FROM chapters WHERE book_id = ? AND id = ?',
          [PACK_ID, 'ch-old'],
        ),
      ).toEqual({ archived: 1 });

      // v3 把 ch-old 改内容后放回 index 0，同时 ch-new 移到 index 1。
      const v3: readonly ChapterSpec[] = [
        { id: 'ch-old', index: 0, title: '旧章（改写）', paragraphs: ['改写后的正文。'] },
        { id: 'ch-new', index: 1, title: '新章', paragraphs: ['新章正文。'] },
      ];
      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 3, question, chapters: v3 }),
        { nowMs: 3_000 },
      );
      expect(result.action).toBe('upgraded');
      const rows = await driver.getAll<{
        id: string;
        chapter_index: number;
        archived: number;
        title: string;
      }>(
        'SELECT id, chapter_index, archived, title FROM chapters WHERE book_id = ? ORDER BY chapter_index',
        [PACK_ID],
      );
      expect(rows).toEqual([
        { id: 'ch-old', chapter_index: 0, archived: 0, title: '旧章（改写）' },
        { id: 'ch-new', chapter_index: 1, archived: 0, title: '新章' },
      ]);
    } finally {
      await driver.close();
    }
  });

  it('同版本重放但题目对齐缓存被写脏：快速路径拒绝，正式路径把 aligned_* 写正', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const question = {
        id: 'q-align',
        type: 'true_false',
        prompt: '题目',
        correctAnswer: true,
      } as const;
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question }),
        { nowMs: 1_000 },
      );
      // 人为写脏对齐缓存（模拟历史脏数据）。
      await driver.run(
        `UPDATE questions
            SET aligned_chapter_index = 3, aligned_paragraph_index = 9,
                alignment_status = 'unmatched'
          WHERE book_id = ? AND id = ?`,
        [PACK_ID, 'q-align'],
      );

      const replay = await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question }),
        { nowMs: 1_500 },
      );
      // 绝不能因为「哈希没变」就报 unchanged 而把脏落点留在库里。
      expect(replay.action).toBe('upgraded');
      const row = await driver.getFirst<{
        aligned_chapter_index: number | null;
        aligned_paragraph_index: number | null;
        alignment_status: string;
      }>(
        `SELECT aligned_chapter_index, aligned_paragraph_index, alignment_status
           FROM questions WHERE book_id = ? AND id = ?`,
        [PACK_ID, 'q-align'],
      );
      expect(row).toEqual({
        aligned_chapter_index: 0,
        aligned_paragraph_index: 0,
        alignment_status: 'direct',
      });
    } finally {
      await driver.close();
    }
  });

  it('同版本重放但 books 计数列被写错：快速路径拒绝，正式路径修正计数', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const question = {
        id: 'q-count',
        type: 'true_false',
        prompt: '题目',
        correctAnswer: true,
      } as const;
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question }),
        { nowMs: 1_000 },
      );
      await driver.run('UPDATE books SET question_count = 99, card_count = 99 WHERE id = ?', [
        PACK_ID,
      ]);

      const replay = await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question }),
        { nowMs: 1_500 },
      );
      expect(replay.action).toBe('upgraded');
      const row = await driver.getFirst<{ question_count: number; card_count: number }>(
        'SELECT question_count, card_count FROM books WHERE id = ?',
        [PACK_ID],
      );
      expect(row).toEqual({ question_count: 1, card_count: 0 });
    } finally {
      await driver.close();
    }
  });

  it('两章正文完全相同且互换顺序：各章划线按原归属章节 id 迁移，绝不串章', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      // 两章正文（含标题）逐字节相同 → content_hash 相同，是串章最容易发生的场景。
      const duplicateChapter = {
        title: '重复正文',
        paragraphs: ['同一段正文。', '第二段。'],
      };
      const v1Chapters: readonly ChapterSpec[] = [
        { id: 'ch-a', index: 0, ...duplicateChapter },
        { id: 'ch-b', index: 1, ...duplicateChapter },
      ];
      const v2Chapters: readonly ChapterSpec[] = [
        { id: 'ch-a', index: 1, ...duplicateChapter },
        { id: 'ch-b', index: 0, ...duplicateChapter },
      ];
      await upsertBookPack(
        driver,
        buildPack({
          packVersion: 1,
          chapters: v1Chapters,
          questions: [{ id: 'q-1', prompt: '题干' }],
        }),
        { nowMs: 1_000 },
      );
      const sharedHash = computeChapterHash(duplicateChapter.title, duplicateChapter.paragraphs);
      const insertHighlight = async (id: string, chapterIndex: number): Promise<void> => {
        await driver.run(
          `INSERT INTO highlights (
             id, book_id, chapter_index, paragraph_index, quote, pack_id, pack_version,
             chapter_content_hash, detached_to_chapter_summary, is_favorite, shared_to_club,
             client_event_id, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, 0, ?, ?, 1, ?, 0, 1, 0, ?, 1500, 1500)`,
          [id, PACK_ID, chapterIndex, `划线 ${id}`, PACK_ID, sharedHash, `evt-${id}`],
        );
      };
      await insertHighlight('hl-ch-a', 0);
      await insertHighlight('hl-ch-b', 1);

      const result = await upsertBookPack(
        driver,
        buildPack({
          packVersion: 2,
          chapters: v2Chapters,
          questions: [{ id: 'q-1', prompt: '题干' }],
        }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      const rows = await driver.getAll<{ id: string; chapter_index: number; pack_version: number }>(
        'SELECT id, chapter_index, pack_version FROM highlights ORDER BY id',
      );
      // 按原章节归属迁移：A 的划线跟着 A 到新章号 1，B 的跟着 B 到 0。
      expect(rows).toEqual([
        { id: 'hl-ch-a', chapter_index: 1, pack_version: 2 },
        { id: 'hl-ch-b', chapter_index: 0, pack_version: 2 },
      ]);
    } finally {
      await driver.close();
    }
  });

  it('仅升级题包版本（章节正文未变）：既有正文划线保持 anchored 不降级', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const questionV1 = {
        id: 'q-1',
        type: 'true_false',
        prompt: '旧题干',
        correctAnswer: true,
      } as const;
      const questionV2 = {
        id: 'q-1',
        type: 'true_false',
        prompt: '新题干',
        correctAnswer: true,
      } as const;
      const chapters = V1_CHAPTERS;
      await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 1, question: questionV1, chapters }),
        { nowMs: 1_000 },
      );
      const chapterHash = computeChapterHash(
        chapters[0]?.title ?? '',
        chapters[0]?.paragraphs ?? [],
      );
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, chapter_index, paragraph_index, quote, pack_id, pack_version,
           chapter_content_hash, detached_to_chapter_summary, is_favorite, shared_to_club,
           client_event_id, created_at_ms, updated_at_ms
         ) VALUES ('hl-keep', ?, 0, 1, ?, ?, 1, ?, 0, 1, 0, 'evt-hl', 1500, 1500)`,
        [PACK_ID, chapters[0]?.paragraphs[1] ?? '', PACK_ID, chapterHash],
      );

      const result = await upsertBookPack(
        driver,
        buildSingleQuestionPack({ packVersion: 2, question: questionV2, chapters }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      expect(result.summary.detachedHighlights).toBe(0);

      const row = await driver.getFirst<{
        detached_to_chapter_summary: number;
        pack_version: number;
        pack_id: string;
      }>(
        'SELECT detached_to_chapter_summary, pack_version, pack_id FROM highlights WHERE id = ?',
        ['hl-keep'],
      );
      // 划线未被摘挂，且版本已推进到新版（继续锚定）。
      expect(row).toEqual({
        detached_to_chapter_summary: 0,
        pack_version: 2,
        pack_id: PACK_ID,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('packVersion 三态升级：不丢数据、标志位准确', () => {
  it('v1 → v2：题目 unchanged / stale / archived / added 四态落库正确', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const { firstAction, upgradeAction } = await prepareUpgradedBook(driver);
      expect(firstAction).toBe('inserted');
      expect(upgradeAction).toBe('upgraded');

      const rows = await driver.getAll<{
        id: string;
        stale: number;
        archived: number;
        prompt: string;
        content_hash: string;
        sort_order: number;
      }>('SELECT id, stale, archived, prompt, content_hash, sort_order FROM questions ORDER BY id');
      const byId = new Map(rows.map((row) => [row.id, row]));

      expect(byId.get('q-unchanged')).toMatchObject({
        stale: 0,
        archived: 0,
        prompt: '这道题一字不改',
      });
      expect(byId.get('q-stale')).toMatchObject({
        stale: 1,
        archived: 0,
        prompt: '这道题第二版改了题干',
      });
      expect(byId.get('q-archived')).toMatchObject({ archived: 1 });
      expect(byId.get('q-new')).toMatchObject({ stale: 0, archived: 0 });
      expect(byId.get('q-tf')).toMatchObject({ stale: 0, archived: 0 });
      expect(byId.get('q-sub')).toMatchObject({ stale: 0, archived: 0 });

      // stale 题目的 content_hash 已更新为新版现算值。
      expect(byId.get('q-stale')?.content_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(byId.get('q-stale')?.content_hash).not.toBe(byId.get('q-unchanged')?.content_hash);
      // archived 行永远不物理删除。
      expect(rows.map((row) => row.id)).toEqual(
        ['q-archived', 'q-new', 'q-stale', 'q-sub', 'q-tf', 'q-unchanged'],
      );
    } finally {
      await driver.close();
    }
  });

  it('v1 → v2：章节 unchanged / changed / archived / added 四态落库正确', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await prepareUpgradedBook(driver);

      const rows = await driver.getAll<{
        id: string;
        chapter_index: number;
        archived: number;
        title: string;
        paragraphs_json: string;
      }>('SELECT id, chapter_index, archived, title, paragraphs_json FROM chapters ORDER BY id');

      // archived 章保留原 chapter_index 2；新章占用 4，与部分唯一索引不冲突。
      expect(rows.map((row) => [row.id, row.chapter_index, row.archived])).toEqual([
        ['ch-1', 0, 0],
        ['ch-2', 1, 0],
        ['ch-3', 2, 1],
        ['ch-4', 3, 0],
        ['ch-5', 4, 0],
      ]);
      const changed = rows.find((row) => row.id === 'ch-2');
      expect(changed?.title).toBe('第二章 已被改写');
      expect(JSON.parse(changed?.paragraphs_json ?? '[]')).toEqual([
        '新版本的第一段。',
        '新版本的第二段。',
        '新版本的第三段。',
      ]);
      // 未变章正文一字未动。
      const unchanged = rows.find((row) => row.id === 'ch-1');
      expect(JSON.parse(unchanged?.paragraphs_json ?? '[]')).toEqual([
        '第一段保持原样。',
        '第二段保持原样。',
        '第三段保持原样。',
      ]);
    } finally {
      await driver.close();
    }
  });

  it('v1 → v2：历史 quiz_attempts 零丢失（含 stale / archived 题）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await prepareUpgradedBook(driver);
      const attempts = await driver.getAll<{
        client_event_id: string;
        question_id: string;
        status: string;
      }>('SELECT client_event_id, question_id, status FROM quiz_attempts ORDER BY local_seq');
      expect(attempts.map((row) => [row.client_event_id, row.question_id])).toEqual([
        ['attempt-1', 'q-stale'],
        ['attempt-2', 'q-archived'],
        ['attempt-3', 'q-unchanged'],
      ]);
      expect(attempts.every((row) => row.status === 'graded')).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('v1 → v2：改写章的划线转「本章批注汇总」，其余划线不动', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await prepareUpgradedBook(driver);
      const rows = await driver.getAll<{
        id: string;
        detached_to_chapter_summary: number;
        chapter_index: number;
        quote: string;
      }>(
        'SELECT id, detached_to_chapter_summary, chapter_index, quote FROM highlights ORDER BY id',
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(rows).toHaveLength(4);
      // ch-2（chapter_index = 1）被改写：旧内容哈希的划线转汇总。
      expect(byId.get('hl-changed')?.detached_to_chapter_summary).toBe(1);
      // 被移除章的划线：内容未变，仍原样保留（不误伤）。
      expect(byId.get('hl-archived')?.detached_to_chapter_summary).toBe(0);
      // 未变章：不动。
      expect(byId.get('hl-unchanged')?.detached_to_chapter_summary).toBe(0);
      // 同序号但不同内容哈希的划线：绝不能被误摘挂。
      expect(byId.get('hl-foreign-hash')?.detached_to_chapter_summary).toBe(0);
      // 划线原文与所属章索引保持不变，绝不硬挂错位段落。
      expect(byId.get('hl-changed')?.quote).toBe('旧版本的第一段。');
      expect(byId.get('hl-changed')?.chapter_index).toBe(1);

      // 批注行不丢。
      const notes = await driver.getAll<{ id: string; body: string }>(
        'SELECT id, body FROM highlight_notes ORDER BY id',
      );
      expect(notes).toEqual([{ id: 'note-1', body: '旧版批注' }]);
    } finally {
      await driver.close();
    }
  });

  it('v1 → v2：阅读进度双锚点原样保留', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await prepareUpgradedBook(driver);
      const progress = await driver.getFirst<{
        furthest_chapter_index: number;
        furthest_paragraph_index: number;
        resume_chapter_index: number;
        resume_paragraph_index: number;
        reset_epoch: number;
      }>(
        `SELECT furthest_chapter_index, furthest_paragraph_index, resume_chapter_index,
                resume_paragraph_index, reset_epoch
           FROM reading_progress WHERE book_id = ?`,
        [PACK_ID],
      );
      expect(progress).toMatchObject({
        furthest_chapter_index: 2,
        furthest_paragraph_index: 1,
        resume_chapter_index: 1,
        resume_paragraph_index: 2,
        reset_epoch: 0,
      });
    } finally {
      await driver.close();
    }
  });

  it('同版本同哈希重放：action = unchanged，书籍时间戳都不变', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const pack = buildPack({
        packVersion: 1,
        chapters: V1_CHAPTERS,
        questions: V1_QUESTIONS,
      });
      const first = await upsertBookPack(driver, pack, { nowMs: 1_000 });
      expect(first.action).toBe('inserted');
      const before = await driver.getFirst<{ updated_at_ms: number; pack_version: number }>(
        'SELECT updated_at_ms, pack_version FROM books WHERE id = ?',
        [PACK_ID],
      );
      const second = await upsertBookPack(driver, pack, { nowMs: 9_000 });
      expect(second.action).toBe('unchanged');
      const after = await driver.getFirst<{ updated_at_ms: number; pack_version: number }>(
        'SELECT updated_at_ms, pack_version FROM books WHERE id = ?',
        [PACK_ID],
      );
      expect(after).toEqual(before);
      expect(await readInstalledPackVersion(driver, PACK_ID)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('同版本但内容漂移：走升级规划并标 stale', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      const drifted = await upsertBookPack(
        driver,
        buildPack({
          packVersion: 1,
          chapters: V1_CHAPTERS,
          questions: V1_QUESTIONS.map((question) =>
            question.id === 'q-stale' ? { ...question, prompt: '同版本内偷改题干' } : question,
          ),
        }),
        { nowMs: 2_000 },
      );
      expect(drifted.action).toBe('upgraded');
      expect(drifted.summary.staleQuestions).toBe(1);
      const row = await driver.getFirst<{ stale: number; prompt: string; archived: number }>(
        'SELECT stale, prompt, archived FROM questions WHERE book_id = ? AND id = ?',
        [PACK_ID, 'q-stale'],
      );
      expect(row).toEqual({ stale: 1, prompt: '同版本内偷改题干', archived: 0 });
    } finally {
      await driver.close();
    }
  });

  it('版本降级被 planBookPackUpgrade 拒绝且整笔回滚', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 2, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      const bookBefore = await driver.getFirst<{ pack_version: number; updated_at_ms: number }>(
        'SELECT pack_version, updated_at_ms FROM books WHERE id = ?',
        [PACK_ID],
      );
      await expect(
        upsertBookPack(
          driver,
          buildPack({ packVersion: 1, chapters: V2_CHAPTERS, questions: V2_QUESTIONS }),
          { nowMs: 2_000 },
        ),
      ).rejects.toThrow(/拒绝版本降级/);
      const bookAfter = await driver.getFirst<{ pack_version: number; updated_at_ms: number }>(
        'SELECT pack_version, updated_at_ms FROM books WHERE id = ?',
        [PACK_ID],
      );
      expect(bookAfter).toEqual(bookBefore);
      const chapters = await driver.getAll<{ id: string; archived: number }>(
        'SELECT id, archived FROM chapters ORDER BY id',
      );
      expect(chapters.map((row) => row.id)).toEqual(['ch-1', 'ch-2', 'ch-3', 'ch-4']);
    } finally {
      await driver.close();
    }
  });

  it('非法书包（缺 packVersion）在写库前就被 Zod 拒绝', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const broken = buildPack({
        packVersion: 1,
        chapters: V1_CHAPTERS,
        questions: V1_QUESTIONS,
      }) as Record<string, unknown>;
      delete broken.packVersion;
      await expect(upsertBookPack(driver, broken)).rejects.toThrow();
      const books = await driver.getAll<{ id: string }>('SELECT id FROM books');
      expect(books).toEqual([]);
    } finally {
      await driver.close();
    }
  });

  it('知识卡 / 灵感 / 对练情景：新版删除项只归档， histórico 行保留', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      const v2 = buildPack({
        packVersion: 2,
        chapters: V1_CHAPTERS,
        questions: V1_QUESTIONS,
      }) as {
        knowledgeCards: unknown[];
        inspirations: unknown[];
        roleplayScenarios: unknown[];
      };
      v2.knowledgeCards = [
        {
          id: 'card-1',
          title: '卡片一（第二版）',
          frontTrigger: '触发',
          backInsight: '洞见',
          chapterIndex: 0,
          evidenceQuote: '第一段保持原样。',
          evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        },
        {
          id: 'card-2',
          title: '卡片二（新增）',
          frontTrigger: '触发',
          backInsight: '洞见',
          chapterIndex: 0,
          evidenceQuote: '第一段保持原样。',
          evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        },
      ];
      v2.inspirations = [
        {
          id: 'insp-1',
          quote: '第一段保持原样。',
          chapterIndex: 0,
          evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        },
      ];
      v2.roleplayScenarios = [];
      const result = await upsertBookPack(driver, v2, { nowMs: 2_000 });
      expect(result.action).toBe('upgraded');

      const cards = await driver.getAll<{ id: string; archived: number; title: string }>(
        'SELECT id, archived, title FROM knowledge_cards ORDER BY id',
      );
      expect(cards.map((row) => [row.id, row.archived])).toEqual([
        ['card-1', 0],
        ['card-2', 0],
      ]);
      const scenarios = await driver.getAll<{ id: string; archived: number }>(
        'SELECT id, archived FROM roleplay_scenarios',
      );
      expect(scenarios).toEqual([{ id: 'rp-1', archived: 1 }]);
      const inspirations = await driver.getAll<{ id: string; archived: number }>(
        'SELECT id, archived FROM inspirations',
      );
      expect(inspirations).toEqual([{ id: 'insp-1', archived: 0 }]);
    } finally {
      await driver.close();
    }
  });

  it('新版交换两章序号：仍能落库且内容与序号一一对应', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      // ch-1 → index 1，ch-2 → index 0（互换）。
      const swapped: readonly ChapterSpec[] = [
        { ...V1_CHAPTERS[1]!, index: 0 },
        { ...V1_CHAPTERS[0]!, index: 1 },
        V1_CHAPTERS[2]!,
        V1_CHAPTERS[3]!,
      ];
      const result = await upsertBookPack(
        driver,
        buildPack({ packVersion: 2, chapters: swapped, questions: V1_QUESTIONS }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      const rows = await driver.getAll<{
        id: string;
        chapter_index: number;
        archived: number;
        title: string;
      }>('SELECT id, chapter_index, archived, title FROM chapters ORDER BY chapter_index');
      expect(rows.map((row) => [row.id, row.chapter_index])).toEqual([
        ['ch-2', 0],
        ['ch-1', 1],
        ['ch-3', 2],
        ['ch-4', 3],
      ]);
      // 内容跟着 id 走，没有错配。
      expect(rows[0]?.title).toBe('第二章 将被改写');
      expect(rows[1]?.title).toBe('第一章 稳定章');
    } finally {
      await driver.close();
    }
  });

  it('删旧章 + 新增章复用同一 chapter_index 不撞部分唯一索引', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      // 删掉 ch-4（index 3），新章 ch-6 占用 index 3。
      const v2Chapters: readonly ChapterSpec[] = [
        V1_CHAPTERS[0]!,
        V1_CHAPTERS[1]!,
        V1_CHAPTERS[2]!,
        {
          id: 'ch-6',
          index: 3,
          title: '第六章 接替第四章',
          paragraphs: ['接替章正文一。', '接替章正文二。', '接替章正文三。'],
        },
      ];
      const result = await upsertBookPack(
        driver,
        buildPack({ packVersion: 2, chapters: v2Chapters, questions: V1_QUESTIONS }),
        { nowMs: 2_000 },
      );
      expect(result.action).toBe('upgraded');
      const rows = await driver.getAll<{ id: string; chapter_index: number; archived: number }>(
        'SELECT id, chapter_index, archived FROM chapters ORDER BY id',
      );
      expect(rows).toEqual([
        { id: 'ch-1', chapter_index: 0, archived: 0 },
        { id: 'ch-2', chapter_index: 1, archived: 0 },
        { id: 'ch-3', chapter_index: 2, archived: 0 },
        { id: 'ch-4', chapter_index: 3, archived: 1 },
        { id: 'ch-6', chapter_index: 3, archived: 0 },
      ]);
    } finally {
      await driver.close();
    }
  });

  it('归档章在新版重新出现：原地复活，历史数据不受影响', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      // v2 移除 ch-3。
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 2, chapters: V2_CHAPTERS, questions: V2_QUESTIONS }),
        { nowMs: 2_000 },
      );
      const archivedRow = await driver.getFirst<{ archived: number }>(
        'SELECT archived FROM chapters WHERE book_id = ? AND id = ?',
        [PACK_ID, 'ch-3'],
      );
      expect(archivedRow?.archived).toBe(1);

      // v3 重新带回 ch-3（内容不变）。
      const v3Chapters: readonly ChapterSpec[] = [...V2_CHAPTERS, V1_CHAPTERS[2]!].map(
        (chapter, index) => ({ ...chapter, index }),
      );
      const result = await upsertBookPack(
        driver,
        buildPack({ packVersion: 3, chapters: v3Chapters, questions: V2_QUESTIONS }),
        { nowMs: 3_000 },
      );
      expect(result.action).toBe('upgraded');
      const revived = await driver.getFirst<{
        archived: number;
        chapter_index: number;
        title: string;
      }>('SELECT archived, chapter_index, title FROM chapters WHERE book_id = ? AND id = ?', [
        PACK_ID,
        'ch-3',
      ]);
      expect(revived).toEqual({
        archived: 0,
        chapter_index: 4,
        title: '第三章 将被移除',
      });
      // 行数不变（复活而非重复插入）。
      const count = await driver.getFirst<{ n: number }>(
        'SELECT COUNT(*) AS n FROM chapters WHERE book_id = ? AND id = ?',
        [PACK_ID, 'ch-3'],
      );
      expect(count?.n).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('同 id 的归档题重新出现：复活并清掉 stale', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 2, chapters: V1_CHAPTERS, questions: V2_QUESTIONS }),
        { nowMs: 2_000 },
      );
      const archived = await driver.getFirst<{ archived: number }>(
        'SELECT archived FROM questions WHERE book_id = ? AND id = ?',
        [PACK_ID, 'q-archived'],
      );
      expect(archived?.archived).toBe(1);

      // v3 带回 q-archived（题干与 v1 相同）。
      const v3 = buildPack({
        packVersion: 3,
        chapters: V1_CHAPTERS,
        questions: [...V2_QUESTIONS, V1_QUESTIONS[2]!],
      });
      const result = await upsertBookPack(driver, v3, { nowMs: 3_000 });
      expect(result.action).toBe('upgraded');
      const revived = await driver.getFirst<{ archived: number; stale: number; prompt: string }>(
        'SELECT archived, stale, prompt FROM questions WHERE book_id = ? AND id = ?',
        [PACK_ID, 'q-archived'],
      );
      expect(revived).toEqual({ archived: 0, stale: 0, prompt: '这道题第二版会被删除' });
    } finally {
      await driver.close();
    }
  });

  it('空集合场景：新版没有卡片 / 灵感 / 情景时全部归档而不报错', async () => {    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: V1_CHAPTERS, questions: V1_QUESTIONS }),
        { nowMs: 1_000 },
      );
      const v2 = buildPack({
        packVersion: 2,
        chapters: V1_CHAPTERS,
        questions: V1_QUESTIONS,
      }) as {
        knowledgeCards: unknown[];
        inspirations: unknown[];
        roleplayScenarios: unknown[];
      };
      v2.knowledgeCards = [];
      v2.inspirations = [];
      v2.roleplayScenarios = [];
      const result = await upsertBookPack(driver, v2, { nowMs: 2_000 });
      expect(result.action).toBe('upgraded');
      expect(result.summary.knowledgeCards).toBe(0);
      for (const table of ['knowledge_cards', 'inspirations', 'roleplay_scenarios'] as const) {
        const active = await driver.getFirst<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${table} WHERE archived = 0`,
        );
        const total = await driver.getFirst<{ n: number }>(
          `SELECT COUNT(*) AS n FROM ${table}`,
        );
        expect(active?.n).toBe(0);
        expect(total?.n).toBe(1);
      }
    } finally {
      await driver.close();
    }
  });
});

describe('M3.5-D / C-B03：归档章复用章号时的跨版本同哈希历史划线隔离', () => {
  it('V1(A@0,B@1 同哈希) → V2(删 A,B→0) → V3(升 B@0)：只推进 HB，HA 保持旧版本不复活；同段写笔记不误复用 HA', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const sharedBody = {
        title: '同正文',
        paragraphs: ['同一段正文。', '第二段。'],
      };
      const v1Chapters: readonly ChapterSpec[] = [
        { id: 'ch-a', index: 0, ...sharedBody },
        { id: 'ch-b', index: 1, ...sharedBody },
      ];
      const v2Chapters: readonly ChapterSpec[] = [
        { id: 'ch-b', index: 0, ...sharedBody },
      ];
      const v3Chapters: readonly ChapterSpec[] = [
        { id: 'ch-b', index: 0, ...sharedBody },
      ];
      const question = { id: 'q-1', prompt: '题干' };
      const sharedHash = computeChapterHash(sharedBody.title, sharedBody.paragraphs);

      // V1：A@0、B@1 内容完全相同（同哈希 H），各自有划线 HA / HB（pack_version = 1）。
      await upsertBookPack(
        driver,
        buildPack({ packVersion: 1, chapters: v1Chapters, questions: [question] }),
        { nowMs: 1_000 },
      );
      const insertHighlight = async (
        id: string,
        chapterIndex: number,
        updatedAtMs: number,
      ): Promise<void> => {
        await driver.run(
          `INSERT INTO highlights (
             id, book_id, chapter_index, paragraph_index, quote, pack_id, pack_version,
             chapter_content_hash, detached_to_chapter_summary, is_favorite, shared_to_club,
             client_event_id, created_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, 0, ?, ?, 1, ?, 0, 1, 0, ?, ?, ?)`,
          [
            id,
            PACK_ID,
            chapterIndex,
            sharedBody.paragraphs[0] ?? '',
            PACK_ID,
            sharedHash,
            `evt-${id}`,
            updatedAtMs,
            updatedAtMs,
          ],
        );
      };
      // 让 HA 的 updated_at 更晚，旧的无版本过滤 LIMIT 1 实现会优先误选 HA。
      await insertHighlight('hl-a', 0, 1_600);
      await insertHighlight('hl-b', 1, 1_500);

      // V2：移除 A，B 从 1 移到 0（B 正文不变）。HB 推进到 pack_version = 2，HA 留在 1。
      const v2Result = await upsertBookPack(
        driver,
        buildPack({ packVersion: 2, chapters: v2Chapters, questions: [question] }),
        { nowMs: 2_000 },
      );
      expect(v2Result.action).toBe('upgraded');
      const afterV2 = await driver.getAll<{
        readonly id: string;
        readonly chapter_index: number;
        readonly pack_version: number;
      }>('SELECT id, chapter_index, pack_version FROM highlights WHERE book_id = ? ORDER BY id', [
        PACK_ID,
      ]);
      expect(afterV2).toEqual([
        { id: 'hl-a', chapter_index: 0, pack_version: 1 },
        { id: 'hl-b', chapter_index: 0, pack_version: 2 },
      ]);

      // 在 V2 的 B@0 同段写新笔记：绝不误复用旧归档章残留的 HA（pack_version = 1）。
      const upserted = await upsertParagraphHighlight(driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: sharedBody.paragraphs[0] ?? '',
        note: '第二章新想法',
        localDate: '2026-12-13',
        nowMs: 2_500,
      });
      expect(upserted.created).toBe(false);
      expect(upserted.highlightId).toBe('hl-b');
      const notesOnA = await driver.getAll<{ readonly id: string }>(
        'SELECT id FROM highlight_notes WHERE highlight_id = ?',
        ['hl-a'],
      );
      expect(notesOnA).toEqual([]);
      const notesOnB = await driver.getAll<{ readonly body: string }>(
        'SELECT body FROM highlight_notes WHERE highlight_id = ?',
        ['hl-b'],
      );
      expect(notesOnB.map((row) => row.body)).toEqual(['第二章新想法']);

      // V3：B@0 正文不变、仅升级题目（pack_version = 3）。
      // 只认领属于上一活跃版本（pack_version = 2）的 HB；HA 保持 pack_version = 1 不复活。
      const v3Result = await upsertBookPack(
        driver,
        buildPack({
          packVersion: 3,
          chapters: v3Chapters,
          questions: [{ id: 'q-1', prompt: '升级后的题干' }],
        }),
        { nowMs: 3_000 },
      );
      expect(v3Result.action).toBe('upgraded');
      const afterV3 = await driver.getAll<{
        readonly id: string;
        readonly chapter_index: number;
        readonly pack_id: string | null;
        readonly pack_version: number | null;
      }>(
        'SELECT id, chapter_index, pack_id, pack_version FROM highlights WHERE book_id = ? ORDER BY id',
        [PACK_ID],
      );
      expect(afterV3).toEqual([
        { id: 'hl-a', chapter_index: 0, pack_id: PACK_ID, pack_version: 1 },
        { id: 'hl-b', chapter_index: 0, pack_id: PACK_ID, pack_version: 3 },
      ]);
      // HB 上的批注完好保留。
      const finalNotesOnB = await driver.getAll<{ readonly body: string }>(
        'SELECT body FROM highlight_notes WHERE highlight_id = ?',
        ['hl-b'],
      );
      expect(finalNotesOnB.map((row) => row.body)).toEqual(['第二章新想法']);
    } finally {
      await driver.close();
    }
  });
});
