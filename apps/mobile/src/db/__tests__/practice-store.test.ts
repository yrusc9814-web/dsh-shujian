/**
 * 训练场持久化服务层验收测试（VAN-244，真 SQLite 集成）。
 *
 * 覆盖 AC：
 * - A. 知识卡单调状态机（unseen < viewed < understood）+ 幂等防重
 *      + card_progress 事件 payload 协议严格校验 + 非法 localDate 拒绝；
 * - B. 客观 / 判断题原子判分：quiz_attempts 与 sync_outbox 单事务同时落盘、
 *      幂等防重（同题重复提交不再判分）、payload 七键严格校验、
 *      masteredQuestionCount 实时递增、非法会话 / 越权题目提交拒绝；
 * - C. SRS 到期错题优先混入：stage 0 → D+2 到期；D+1 未到期错题绝不抢占
 *      新题；D+2 到期错题排最前且 source='due'；首答即对绝不进错题队列；
 *      同到期日按复合键 `bookId\u0000questionId` 升序；
 * - D. 跨书同名 questionId 隔离：scope-a / scope-b 各有一道 'dup-q1'，
 *      只认答错那本书的，另一本只能是 new / extra；
 * - E. 刷到第 3 题强杀重启无缝续练（WAL 文件库）：题序 / 游标 / 已答记录
 *      100% 原样恢复，重启不重复判分；
 * - F. 知识卡关联题 seed 直达 + 原书依据落点（evidence 与 pack 逐字段一致）
 *      + 纯题包无正文 evidence=null + 归档卡 / 归档书不出现；
 * - G. 组卷补位（有多少出多少 / 8 题答对 3 题仍组满 5 题）与空库 null。
 *
 * 全部用例真实落盘 / 真实事务，不 mock `node:sqlite`。
 */
import { describe, expect, it } from 'vitest';

import {
  cardProgressPayloadSchema,
  parseAndNormalizeBookPack,
  quizAttemptPayloadSchema,
  reviewControlPayloadSchema,
  type BookPack,
} from '@glint/core';

import { DEMO_BOOK_PACKS } from '../demo-packs';
import { getBookDetail } from '../library-store';
import { runLocalMigrations } from '../migrations';
import {
  advanceCardProgress,
  advancePracticeSessionCursor,
  formatSubjectiveFeedback,
  listReviewQueue,
  listPracticeCards,
  listPracticeScopeBooks,
  loadOrStartPracticeSession,
  normalizeRubric,
  savePracticeDraft,
  setReviewControl,
  submitObjectiveAttempt,
  submitSubjectiveAttempt,
} from '../practice-store';
import { upsertBookPack } from '../book-pack-store';
import type { SqliteDriver } from '../driver';
import { readAppMeta, APP_META_KEYS } from '../app-meta';
import {
  practiceAnswerKey,
  type PracticeQuestionItem,
  type PracticeReviewQueue,
  type PracticeSession,
} from '../../practice/types';
import {
  currentPid,
  loadNodeFs,
  loadNodeOs,
  openNodeSqliteTestDriver,
} from './node-sqlite-driver';

/* ------------------------------------------------------------------ */
/* 通用 helper                                                          */
/* ------------------------------------------------------------------ */

/** 打开迁移完毕的内存库并导入 4 本示范书（固定时钟 1000ms）。 */
async function openDemoDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  for (const pack of DEMO_BOOK_PACKS) {
    await upsertBookPack(driver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
  }
  return driver;
}

/** 打开空库（只跑迁移，不导入书包）。 */
async function openEmptyDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  return driver;
}

/** 解析后的示范书（按 packId 索引）。 */
const DEMO_PACKS_BY_ID = new Map<string, BookPack>(
  DEMO_BOOK_PACKS.map((raw) => {
    const { pack } = parseAndNormalizeBookPack(raw);
    return [pack.packId, pack];
  }),
);

interface OutboxRow {
  readonly local_seq: number;
  readonly client_event_id: string;
  readonly event_type: string;
  readonly payload_json: string;
}

function outboxRows(driver: SqliteDriver): Promise<OutboxRow[]> {
  return driver.getAll<OutboxRow>(
    'SELECT local_seq, client_event_id, event_type, payload_json FROM sync_outbox ORDER BY local_seq',
  );
}

async function countRows(driver: SqliteDriver, table: string): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row?.n ?? 0;
}

interface QuizAttemptRow {
  readonly client_event_id: string;
  readonly local_seq: number;
  readonly book_id: string;
  readonly question_id: string;
  readonly question_type: string;
  readonly status: string;
  readonly is_correct: number | null;
  readonly selected_option_index: number | null;
  readonly selected_boolean: number | null;
  readonly answered_local_date: string;
}

function quizAttemptRows(driver: SqliteDriver): Promise<QuizAttemptRow[]> {
  return driver.getAll<QuizAttemptRow>(
    `SELECT client_event_id, local_seq, book_id, question_id, question_type, status,
            is_correct, selected_option_index, selected_boolean, answered_local_date
       FROM quiz_attempts ORDER BY local_seq`,
  );
}

/** 在 items 里按复合键找题视图；找不到直接失败。 */
function itemOf(
  session: PracticeSession,
  bookId: string,
  questionId: string,
): PracticeQuestionItem {
  const found = session.questions.find(
    (item) => item.bookId === bookId && item.questionId === questionId,
  );
  expect(found, `题目 ${bookId}/${questionId} 不在本轮 items 里`).toBeDefined();
  return found as PracticeQuestionItem;
}

interface RawQuestionSpec {
  readonly id: string;
  readonly type: 'single_choice' | 'true_false' | 'subjective';
  readonly correctOptionIndex?: number;
  readonly correctAnswer?: boolean;
  /** 主观题评分细则；省略时写 NULL（模拟外部导入未带 rubric）。 */
  readonly rubric?: readonly string[];
  /** 主观题参考答案；省略时用固定非空占位。 */
  readonly referenceAnswer?: string;
  /** 主观题题干覆盖；省略时用 `自造题干 <id>`。 */
  readonly promptText?: string;
}

/**
 * 直插一本自造书（books + 可选 chapters + questions）。
 *
 * 全部字段满足外键与 CHECK 约束：alignment_status='direct'、aligned_* 指向
 * 真实段、evidence_quote 逐字取自该段、explanation 非空、stale/archived=0。
 */
async function insertCustomBook(
  driver: SqliteDriver,
  input: {
    readonly bookId: string;
    readonly title: string;
    readonly chapters?: readonly { readonly id: string; readonly paragraphs: readonly string[] }[];
    readonly questions: readonly RawQuestionSpec[];
    readonly importedAtMs?: number;
  },
): Promise<void> {
  const chapters = input.chapters ?? [];
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, 'demo_pack', 'methodology', ?, '自造作者', NULL, '自造简介',
               NULL, NULL, ?, ?, 0, 0, ?, ?)`,
    [
      input.bookId,
      input.title,
      chapters.length,
      input.questions.length,
      input.importedAtMs ?? 2000,
      input.importedAtMs ?? 2000,
    ],
  );
  const paragraphs =
    chapters.length > 0
      ? (chapters[0] as { readonly paragraphs: readonly string[] }).paragraphs
      : ['自造书共享证据段：这一段真实存在，供引文逐字引用。'];
  if (chapters.length > 0) {
    const chapter = chapters[0] as {
      readonly id: string;
      readonly paragraphs: readonly string[];
    };
    await driver.run(
      `INSERT INTO chapters (
         book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
         char_count, content_hash, archived
       ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, 0)`,
      [
        input.bookId,
        chapter.id,
        `${input.title} 第一章`,
        JSON.stringify(chapter.paragraphs),
        chapter.paragraphs.length,
        chapter.paragraphs.reduce((sum, p) => sum + Array.from(p).length, 0),
        'b'.repeat(64),
      ],
    );
  }
  let sortOrder = 0;
  for (const spec of input.questions) {
    const quote = paragraphs[0] ?? '';
    const isSingle = spec.type === 'single_choice';
    const isTrueFalse = spec.type === 'true_false';
    const isSubjective = spec.type === 'subjective';
    await driver.run(
      `INSERT INTO questions (
         book_id, id, sort_order, type, prompt, options_json, correct_option_index,
         correct_boolean, rubric_json, reference_answer, explanation, evidence_quote,
         chapter_index, evidence_chapter_index, evidence_paragraph_index,
         aligned_chapter_index, aligned_paragraph_index, alignment_status,
         content_hash, stale, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '自造解析：本题解析非空。',
                 ?, 0, 0, 0, 0, 0, 'direct', ?, 0, 0)`,
      [
        input.bookId,
        spec.id,
        sortOrder,
        spec.type,
        spec.promptText ?? `自造题干 ${spec.id}`,
        isSingle ? JSON.stringify(['选项甲', '选项乙', '选项丙', '选项丁']) : null,
        isSingle ? (spec.correctOptionIndex ?? 0) : null,
        isTrueFalse ? (spec.correctAnswer === false ? 0 : 1) : null,
        isSubjective && spec.rubric !== undefined ? JSON.stringify(spec.rubric) : null,
        spec.referenceAnswer ?? '参考答案',
        quote,
        'a'.repeat(64),
      ],
    );
    sortOrder += 1;
  }
}

/* ------------------------------------------------------------------ */
/* A. 知识卡单调状态机与幂等防重                                          */
/* ------------------------------------------------------------------ */

describe('A. 知识卡单调状态机与幂等防重', () => {
  it('A1 初始 21 张卡全部 unseen，覆盖 4 本书，card-active-layer 关联两道可练题', async () => {
    const driver = await openDemoDriver();
    try {
      const cards = await listPracticeCards(driver);
      expect(cards).toHaveLength(21);
      const nonUnseen = cards.filter((card) => card.status !== 'unseen');
      expect(nonUnseen).toHaveLength(0);

      const bookIds = new Set(cards.map((card) => card.bookId));
      expect([...bookIds].sort()).toEqual([
        'book-10-guan-jian-dui-hua',
        'demo-active-reading',
        'demo-bei-ying',
        'demo-shan-yue-ji',
      ]);

      const layerCard = cards.find((card) => card.cardId === 'card-active-layer');
      expect(layerCard).toBeDefined();
      expect((layerCard as { readonly relatedObjectiveQuestionIds: readonly string[] })
        .relatedObjectiveQuestionIds).toEqual(['q-active-04', 'q-active-06']);
    } finally {
      await driver.close();
    }
  });

  it('A2 viewed 推进产生恰好 1 条 card_progress 事件，payload 严格三键', async () => {
    const driver = await openDemoDriver();
    try {
      const result = await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'viewed',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(result.updated).toBe(true);
      expect(result.status).toBe('viewed');
      expect(result.clientEventId).not.toBeNull();

      const rows = await outboxRows(driver);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_type).toBe('card_progress');
      expect(rows[0]?.client_event_id).toBe(result.clientEventId);
      const payload = JSON.parse(rows[0]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(['bookId', 'cardId', 'status']);
      const parsed = cardProgressPayloadSchema.parse(payload);
      expect(parsed).toEqual({
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'viewed',
      });
    } finally {
      await driver.close();
    }
  });

  it('A3 重复传 viewed 幂等：不产生新事件、card_progress 仍 1 行', async () => {
    const driver = await openDemoDriver();
    try {
      const first = await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'viewed',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(first.updated).toBe(true);

      const repeat = await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'viewed',
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(repeat.updated).toBe(false);
      expect(repeat.clientEventId).toBeNull();
      expect(repeat.status).toBe('viewed');

      expect(await outboxRows(driver)).toHaveLength(1);
      expect(await countRows(driver, 'card_progress')).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('A4 viewed → understood 严格提升：第 2 条事件 payload status 为 understood', async () => {
    const driver = await openDemoDriver();
    try {
      await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'viewed',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      const second = await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'understood',
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(second.updated).toBe(true);
      expect(second.status).toBe('understood');

      const rows = await outboxRows(driver);
      expect(rows).toHaveLength(2);
      const secondPayload = JSON.parse(rows[1]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(secondPayload.status).toBe('understood');
      expect(secondPayload.cardId).toBe('card-active-layer');
    } finally {
      await driver.close();
    }
  });

  it('A5 回退请求不降级：understood 恒定，outbox 恒为 2 条', async () => {
    const driver = await openDemoDriver();
    try {
      await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'viewed',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'understood',
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      const backToViewed = await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'viewed',
        localDate: '2026-12-13',
        nowMs: 3000,
      });
      const backToUnderstood = await advanceCardProgress(driver, {
        bookId: 'demo-active-reading',
        cardId: 'card-active-layer',
        status: 'understood',
        localDate: '2026-12-13',
        nowMs: 4000,
      });
      expect(backToViewed.updated).toBe(false);
      expect(backToViewed.clientEventId).toBeNull();
      expect(backToUnderstood.updated).toBe(false);
      expect(backToUnderstood.clientEventId).toBeNull();

      const cards = await listPracticeCards(driver, { bookId: 'demo-active-reading' });
      const layer = cards.find((card) => card.cardId === 'card-active-layer');
      expect(layer?.status).toBe('understood');
      expect(await outboxRows(driver)).toHaveLength(2);
    } finally {
      await driver.close();
    }
  });

  it.each(['2026-2-30', '2026-02-30'])(
    'A6 非法 localDate %s 必须 throw',
    async (badDate) => {
      const driver = await openDemoDriver();
      try {
        await expect(
          advanceCardProgress(driver, {
            bookId: 'demo-active-reading',
            cardId: 'card-active-layer',
            status: 'viewed',
            localDate: badDate,
            nowMs: 1000,
          }),
        ).rejects.toThrow();
        expect(await countRows(driver, 'card_progress')).toBe(0);
        expect(await countRows(driver, 'sync_outbox')).toBe(0);
      } finally {
        await driver.close();
      }
    },
  );
});

/* ------------------------------------------------------------------ */
/* B. 客观题 + 判断题原子判分                                            */
/* ------------------------------------------------------------------ */

describe('B. 客观题 + 判断题原子判分', () => {
  /**
   * 开一轮并保证同时含单选与判断题：
   * demo-bei-ying 题池前 5 道（q-beiying-01..05）恰好含
   * 单选 q-beiying-01（correct=1）与判断 q-beiying-04（correctAnswer=true）。
   */
  async function startMixedSession(): Promise<{
    readonly driver: SqliteDriver;
    readonly session: PracticeSession;
  }> {
    const driver = await openDemoDriver();
    const session = await loadOrStartPracticeSession(driver, {
      scopeBookId: 'demo-bei-ying',
      localDate: '2026-12-13',
      nowMs: 1000,
    });
    expect(session).not.toBeNull();
    const nonNull = session as PracticeSession;
    expect(nonNull.resumed).toBe(false);
    expect(nonNull.questions.length).toBeGreaterThan(0);
    expect(nonNull.questions.length).toBeLessThanOrEqual(5);
    expect(nonNull.questions.some((item) => item.type === 'single_choice')).toBe(true);
    expect(nonNull.questions.some((item) => item.type === 'true_false')).toBe(true);
    return { driver, session: nonNull };
  }

  it('B1 开轮返回 1..5 题、resumed=false', async () => {
    const { driver, session } = await startMixedSession();
    try {
      expect(session.snapshot.items.length).toBeGreaterThanOrEqual(1);
      expect(session.snapshot.items.length).toBeLessThanOrEqual(5);
    } finally {
      await driver.close();
    }
  });

  it('B3 单选答错：quiz_attempts 与 outbox 各 1 条、行字段与 payload 七键全对', async () => {
    const { driver, session } = await startMixedSession();
    try {
      const single = session.questions.find((item) => item.type === 'single_choice');
      expect(single).toBeDefined();
      const wrongIndex =
        single?.correctOptionIndex === 0
          ? 1
          : ((single?.correctOptionIndex ?? 1) === 0 ? 1 : 0);
      expect(wrongIndex).not.toBe(single?.correctOptionIndex);

      const result = await submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: (single as PracticeQuestionItem).bookId,
        questionId: (single as PracticeQuestionItem).questionId,
        selectedOptionIndex: wrongIndex,
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(result.alreadyAnswered).toBe(false);
      expect(result.answer.isCorrect).toBe(false);
      expect(result.answer.selectedOptionIndex).toBe(wrongIndex);
      expect(result.answer.selectedBoolean).toBeNull();

      const attempts = await quizAttemptRows(driver);
      expect(attempts).toHaveLength(1);
      const attempt = attempts[0] as QuizAttemptRow;
      expect(attempt.selected_option_index).toBe(wrongIndex);
      expect(attempt.selected_boolean).toBeNull();
      expect(attempt.is_correct).toBe(0);
      expect(attempt.question_type).toBe('single_choice');
      expect(attempt.status).toBe('graded');
      expect(attempt.answered_local_date).toBe('2026-12-13');
      expect(attempt.client_event_id).toBe(result.answer.clientEventId);

      const rows = await outboxRows(driver);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.event_type).toBe('quiz_attempt');
      expect(rows[0]?.client_event_id).toBe(attempt.client_event_id);
      const payload = JSON.parse(rows[0]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual([
        'aiScore',
        'bookId',
        'isCorrect',
        'questionId',
        'questionType',
        'selfRatedMastered',
        'status',
      ]);
      const parsed = quizAttemptPayloadSchema.parse(payload);
      expect(parsed).toEqual({
        bookId: (single as PracticeQuestionItem).bookId,
        questionId: (single as PracticeQuestionItem).questionId,
        questionType: 'single_choice',
        status: 'graded',
        isCorrect: false,
        aiScore: null,
        selfRatedMastered: false,
      });
    } finally {
      await driver.close();
    }
  });

  it('B4 同题换正确选项重复提交：幂等命中，不再产生新行', async () => {
    const { driver, session } = await startMixedSession();
    try {
      const single = session.questions.find((item) => item.type === 'single_choice') as
        | PracticeQuestionItem
        | undefined;
      expect(single).toBeDefined();
      const singleItem = single as PracticeQuestionItem;
      const wrongIndex = singleItem.correctOptionIndex === 0 ? 1 : 0;
      const first = await submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: singleItem.bookId,
        questionId: singleItem.questionId,
        selectedOptionIndex: wrongIndex,
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(first.alreadyAnswered).toBe(false);

      const second = await submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: singleItem.bookId,
        questionId: singleItem.questionId,
        selectedOptionIndex: singleItem.correctOptionIndex,
        localDate: '2026-12-13',
        nowMs: 3000,
      });
      expect(second.alreadyAnswered).toBe(true);
      expect(second.answer.clientEventId).toBe(first.answer.clientEventId);
      expect(second.answer.isCorrect).toBe(false);
      expect(await countRows(driver, 'quiz_attempts')).toBe(1);
      expect(await countRows(driver, 'sync_outbox')).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('B8 并发同时提交同一题：串行队列保证只落一笔，两边拿到同一 clientEventId', async () => {
    const { driver, session } = await startMixedSession();
    try {
      const single = session.questions.find((item) => item.type === 'single_choice') as
        | PracticeQuestionItem
        | undefined;
      expect(single).toBeDefined();
      const singleItem = single as PracticeQuestionItem;
      const correctIndex = singleItem.correctOptionIndex as number;
      const wrongIndex = correctIndex === 0 ? 1 : 0;

      // 同一 tick 同时发起两笔提交（真并发，不 await 第一笔）。
      const [first, second] = await Promise.all([
        submitObjectiveAttempt(driver, {
          sessionId: session.snapshot.sessionId,
          bookId: singleItem.bookId,
          questionId: singleItem.questionId,
          selectedOptionIndex: wrongIndex,
          localDate: '2026-12-13',
          nowMs: 2000,
        }),
        submitObjectiveAttempt(driver, {
          sessionId: session.snapshot.sessionId,
          bookId: singleItem.bookId,
          questionId: singleItem.questionId,
          selectedOptionIndex: correctIndex,
          localDate: '2026-12-13',
          nowMs: 3000,
        }),
      ]);

      // 一笔真正落库、一笔幂等命中：两表各 1 行，clientEventId 完全一致。
      expect([first.alreadyAnswered, second.alreadyAnswered].sort()).toEqual([false, true]);
      expect(first.answer.clientEventId).toBe(second.answer.clientEventId);
      expect(await countRows(driver, 'quiz_attempts')).toBe(1);
      expect(await countRows(driver, 'sync_outbox')).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('B5 判断题写库列与 outbox：答错写 selected_boolean=0，答对写 1，option 列恒为 NULL', async () => {
    const { driver, session } = await startMixedSession();
    try {
      const single = session.questions.find((item) => item.type === 'single_choice') as
        | PracticeQuestionItem
        | undefined;
      expect(single).toBeDefined();
      const singleItem = single as PracticeQuestionItem;
      const wrongIndex = singleItem.correctOptionIndex === 0 ? 1 : 0;
      const singleResult = await submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: singleItem.bookId,
        questionId: singleItem.questionId,
        selectedOptionIndex: wrongIndex,
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(singleResult.alreadyAnswered).toBe(false);

      // 第一道判断题（q-beiying-03，correctAnswer=false）：答 false 即答对
      // → selected_boolean=0、is_correct=1。
      const tf = session.questions.find((item) => item.type === 'true_false') as
        | PracticeQuestionItem
        | undefined;
      expect(tf).toBeDefined();
      expect(tf?.correctOptionIndex).toBe(1);
      const tfResult = await submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: (tf as PracticeQuestionItem).bookId,
        questionId: (tf as PracticeQuestionItem).questionId,
        selectedBoolean: false,
        localDate: '2026-12-13',
        nowMs: 3000,
      });
      expect(tfResult.alreadyAnswered).toBe(false);
      expect(tfResult.answer.isCorrect).toBe(true);
      expect(tfResult.answer.selectedBoolean).toBe(false);
      expect(tfResult.answer.selectedOptionIndex).toBeNull();

      // 第二道判断题（q-beiying-04，correctAnswer=true）：答 true 即答对
      // → selected_boolean=1、is_correct=1。
      const firstTfIndex = session.questions.findIndex(
        (item) => item.type === 'true_false',
      );
      const tfRight = session.questions.find(
        (item, index) => item.type === 'true_false' && index > firstTfIndex,
      ) as PracticeQuestionItem | undefined;
      expect(tfRight).toBeDefined();
      const tfRightResult = await submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: (tfRight as PracticeQuestionItem).bookId,
        questionId: (tfRight as PracticeQuestionItem).questionId,
        selectedBoolean: true,
        localDate: '2026-12-13',
        nowMs: 4000,
      });
      expect(tfRightResult.alreadyAnswered).toBe(false);
      expect(tfRightResult.answer.isCorrect).toBe(true);

      const attempts = await quizAttemptRows(driver);
      expect(attempts).toHaveLength(3);
      const tfRow = attempts[1] as QuizAttemptRow;
      expect(tfRow.question_type).toBe('true_false');
      expect(tfRow.selected_boolean).toBe(0);
      expect(tfRow.selected_option_index).toBeNull();
      expect(tfRow.is_correct).toBe(1);
      const tfRightRow = attempts[2] as QuizAttemptRow;
      expect(tfRightRow.question_type).toBe('true_false');
      expect(tfRightRow.selected_boolean).toBe(1);
      expect(tfRightRow.selected_option_index).toBeNull();
      expect(tfRightRow.is_correct).toBe(1);

      const rows = await outboxRows(driver);
      expect(rows).toHaveLength(3);
      expect(rows[1]?.event_type).toBe('quiz_attempt');
      expect(rows[1]?.client_event_id).toBe(tfRow.client_event_id);
    } finally {
      await driver.close();
    }
  });

  it('B6 答对一题后 getBookDetail 的 masteredQuestionCount 从 0 变 1', async () => {
    const driver = await openDemoDriver();
    try {
      const before = await getBookDetail(driver, 'demo-bei-ying');
      expect(before?.masteredQuestionCount).toBe(0);

      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-bei-ying',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      const tf = (session as PracticeSession).questions.find(
        (item) => item.type === 'true_false',
      );
      expect(tf).toBeDefined();
      const result = await submitObjectiveAttempt(driver, {
        sessionId: (session as PracticeSession).snapshot.sessionId,
        bookId: (tf as PracticeQuestionItem).bookId,
        questionId: (tf as PracticeQuestionItem).questionId,
        selectedBoolean: (tf as PracticeQuestionItem).correctOptionIndex === 0,
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(result.answer.isCorrect).toBe(true);

      const after = await getBookDetail(driver, 'demo-bei-ying');
      expect(after?.masteredQuestionCount).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('B7 不存在的会话 id / 不属于会话的题提交必须 throw', async () => {
    const driver = await openDemoDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-bei-ying',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      const active = session as PracticeSession;

      await expect(
        submitObjectiveAttempt(driver, {
          sessionId: 'no-such-session',
          bookId: 'demo-bei-ying',
          questionId: 'q-beiying-01',
          selectedOptionIndex: 0,
          localDate: '2026-12-13',
          nowMs: 2000,
        }),
      ).rejects.toThrow();

      // scope 是 demo-bei-ying，另一本书的题必然不在本轮 items 里。
      await expect(
        submitObjectiveAttempt(driver, {
          sessionId: active.snapshot.sessionId,
          bookId: 'demo-shan-yue-ji',
          questionId: 'q-shanyue-01',
          selectedOptionIndex: 1,
          localDate: '2026-12-13',
          nowMs: 2000,
        }),
      ).rejects.toThrow('该题不属于当前会话');
      expect(await countRows(driver, 'quiz_attempts')).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* C. SRS 到期错题优先混入                                                */
/* ------------------------------------------------------------------ */

describe('C. SRS 到期错题优先混入（D / D+1 / D+2）', () => {
  /** 自造书：7 道客观题（3 单选 + 4 判断），确保「未到期错题不抢占新题」可判定。 */
  async function openSrsDriver(): Promise<SqliteDriver> {
    const driver = await openEmptyDriver();
    await insertCustomBook(driver, {
      bookId: 'srs-book',
      title: 'SRS 自造书',
      chapters: [
        {
          id: 'ch-srs-0',
          paragraphs: [
            '自造书共享证据段：这一段真实存在，供引文逐字引用。',
            '第二段：间隔复习的关键是尝试回忆，而不是重复阅读。',
            '第三段：答错的卡片提前回来，答对的卡片往后放。',
            '第四段：输出是把想法变成自己的最短路径。',
            '第五段：每周挑一张卡片写两百字。',
            '第六段：别把系统当成目的。',
          ],
        },
      ],
      questions: [
        { id: 'srs-sc-0', type: 'single_choice', correctOptionIndex: 0 },
        { id: 'srs-sc-1', type: 'single_choice', correctOptionIndex: 1 },
        { id: 'srs-sc-2', type: 'single_choice', correctOptionIndex: 2 },
        { id: 'srs-tf-0', type: 'true_false', correctAnswer: true },
        { id: 'srs-tf-1', type: 'true_false', correctAnswer: true },
        { id: 'srs-tf-2', type: 'true_false', correctAnswer: false },
        { id: 'srs-tf-3', type: 'true_false', correctAnswer: true },
      ],
    });
    return driver;
  }

  async function answerWrong(
    driver: SqliteDriver,
    session: PracticeSession,
    bookId: string,
    questionId: string,
    nowMs: number,
    localDate: string,
  ): Promise<void> {
    const item = itemOf(session, bookId, questionId);
    let wrongIndex: number;
    let selectedBoolean: boolean | null = null;
    let selectedOptionIndex: number | null;
    if (item.type === 'single_choice') {
      selectedOptionIndex = item.correctOptionIndex === 0 ? 1 : 0;
      wrongIndex = selectedOptionIndex;
    } else {
      selectedBoolean = item.correctOptionIndex === 0 ? false : true;
      selectedOptionIndex = null;
      wrongIndex = selectedBoolean ? 0 : 1;
    }
    const result = await submitObjectiveAttempt(driver, {
      sessionId: session.snapshot.sessionId,
      bookId,
      questionId,
      selectedOptionIndex,
      selectedBoolean,
      localDate,
      nowMs,
    });
    expect(result.alreadyAnswered).toBe(false);
    expect(result.answer.isCorrect).toBe(false);
    // 直接断言落库字段：单选题写下标且真值为 null；判断题写真值且下标为 null。
    if (item.type === 'single_choice') {
      expect(result.answer.selectedOptionIndex).toBe(selectedOptionIndex);
      expect(result.answer.selectedBoolean).toBeNull();
      expect(selectedOptionIndex).not.toBe(item.correctOptionIndex);
    } else {
      expect(result.answer.selectedOptionIndex).toBeNull();
      expect(result.answer.selectedBoolean).toBe(selectedBoolean);
      // 判断题的正确真值由 `correctOptionIndex === 0`（正确）编码。
      expect(selectedBoolean).not.toBe(item.correctOptionIndex === 0);
    }
    expect(wrongIndex).toBeGreaterThanOrEqual(0);
  }

  it('C1+C2+C4+C5 D 轮答错 2 道 → D+1 不排前排 → D+2 排最前且 source=due；首答即对不入队', async () => {
    const driver = await openSrsDriver();
    try {
      // D 日开轮：题池 7 题，组卷取前 5（全部 new 来源）。
      const dayD = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs-book',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(dayD).not.toBeNull();
      const sessionD = dayD as PracticeSession;
      expect(sessionD.snapshot.items).toHaveLength(5);
      const dueSetD = new Set(
        sessionD.snapshot.items.map((key) => practiceAnswerKey(key.bookId, key.questionId)),
      );

      // 答 3 道：srs-sc-1 / srs-tf-0 答错（新错题），srs-sc-2 首答即对。
      await answerWrong(driver, sessionD, 'srs-book', 'srs-sc-1', 2000, '2026-12-13');
      await answerWrong(driver, sessionD, 'srs-book', 'srs-tf-0', 3000, '2026-12-13');
      const correctItem = itemOf(sessionD, 'srs-book', 'srs-sc-2');
      const correctResult = await submitObjectiveAttempt(driver, {
        sessionId: sessionD.snapshot.sessionId,
        bookId: correctItem.bookId,
        questionId: correctItem.questionId,
        selectedOptionIndex: correctItem.correctOptionIndex,
        localDate: '2026-12-13',
        nowMs: 4000,
      });
      expect(correctResult.answer.isCorrect).toBe(true);

      // C1：两道错题已写入 quiz_attempts（is_correct=0）。
      const wrongRows = await driver.getAll<{ question_id: string; is_correct: number | null }>(
        "SELECT question_id, is_correct FROM quiz_attempts WHERE is_correct = 0 AND question_id LIKE 'srs-%' ORDER BY question_id",
      );
      expect(wrongRows.map((row) => row.question_id)).toEqual(['srs-sc-1', 'srs-tf-0']);
      expect(wrongRows.map((row) => row.is_correct)).toEqual([0, 0]);

      // C2：D+1 forceNew —— 两道未到期错题（nextReviewDate = D+2）不得排在新题之前。
      const dayD1 = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs-book',
        localDate: '2026-12-14',
        forceNew: true,
        nowMs: 5000,
      });
      expect(dayD1).not.toBeNull();
      const sessionD1 = dayD1 as PracticeSession;
      const keysD1 = sessionD1.snapshot.items.map((key) =>
        practiceAnswerKey(key.bookId, key.questionId),
      );
      const mistakeKeys = [
        practiceAnswerKey('srs-book', 'srs-sc-1'),
        practiceAnswerKey('srs-book', 'srs-tf-0'),
      ];
      const firstNewIndex = sessionD1.questions.findIndex((item) => item.source === 'new');
      expect(firstNewIndex).toBeGreaterThanOrEqual(0);
      for (const composite of mistakeKeys) {
        const index = keysD1.indexOf(composite);
        if (index >= 0) {
          expect(index, `未到期错题 ${composite} 不得排在新题之前`).toBeGreaterThan(
            firstNewIndex,
          );
        }
      }

      // C3：D+2 forceNew —— 两道到期错题恰好占据 items[0..1]，source='due'。
      const dayD2 = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs-book',
        localDate: '2026-12-15',
        forceNew: true,
        nowMs: 6000,
      });
      expect(dayD2).not.toBeNull();
      const sessionD2 = dayD2 as PracticeSession;
      const firstTwo = sessionD2.snapshot.items.slice(0, 2);
      // 直接按实际题序断言（不排序）：到期日相同 → 复合键升序 → sc-1 在前、tf-0 次之。
      expect(
        firstTwo.map((key) => practiceAnswerKey(key.bookId, key.questionId)),
      ).toEqual([
        practiceAnswerKey('srs-book', 'srs-sc-1'),
        practiceAnswerKey('srs-book', 'srs-tf-0'),
      ]);
      const firstTwoKeys = firstTwo.map((key) =>
        practiceAnswerKey(key.bookId, key.questionId),
      );
      for (const key of firstTwoKeys) {
        expect(sessionD2.snapshot.sources[key]).toBe('due');
      }
      // 其余排位必须都是「从未作答的新题」——不能把已答过的题混进来充数。
      for (const key of sessionD2.snapshot.items.slice(2)) {
        const composite = practiceAnswerKey(key.bookId, key.questionId);
        expect(sessionD2.snapshot.sources[composite]).toBe('new');
      }

      // C4：首答即对的 srs-sc-2 绝不占到期位；若出现只能是非 due 来源。
      const sc2Key = practiceAnswerKey('srs-book', 'srs-sc-2');
      expect(firstTwoKeys).not.toContain(sc2Key);
      const sc2Position = sessionD2.snapshot.items.findIndex(
        (key) => practiceAnswerKey(key.bookId, key.questionId) === sc2Key,
      );
      if (sc2Position >= 0) {
        expect(
          sessionD2.snapshot.sources[sc2Key],
          `首答即对的题若混入只能是非 due（位置 ${sc2Position}）`,
        ).not.toBe('due');
      }

      // C5：同一到期日按复合键升序（'srs-sc-1' < 'srs-tf-0' 码点序）。
      expect(firstTwoKeys[0]).toBe(practiceAnswerKey('srs-book', 'srs-sc-1'));
      expect(firstTwoKeys[1]).toBe(practiceAnswerKey('srs-book', 'srs-tf-0'));
      expect(dueSetD.size).toBe(5);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* D. 跨书同名 questionId 隔离                                           */
/* ------------------------------------------------------------------ */

describe('D. 跨书同名 questionId 隔离', () => {
  /** 两本自造书各 4 道客观题，且都含 'dup-q1'（不同正误设置）。 */
  async function openDupDriver(): Promise<SqliteDriver> {
    const driver = await openEmptyDriver();
    await insertCustomBook(driver, {
      bookId: 'scope-a',
      title: '作用域甲',
      questions: [
        { id: 'dup-q1', type: 'single_choice', correctOptionIndex: 0 },
        { id: 'a-q2', type: 'single_choice', correctOptionIndex: 0 },
        { id: 'a-q3', type: 'true_false', correctAnswer: true },
        { id: 'a-q4', type: 'true_false', correctAnswer: true },
      ],
    });
    await insertCustomBook(driver, {
      bookId: 'scope-b',
      title: '作用域乙',
      importedAtMs: 3000,
      questions: [
        { id: 'dup-q1', type: 'single_choice', correctOptionIndex: 1 },
        { id: 'b-q2', type: 'single_choice', correctOptionIndex: 0 },
        { id: 'b-q3', type: 'true_false', correctAnswer: true },
        { id: 'b-q4', type: 'true_false', correctAnswer: true },
      ],
    });
    return driver;
  }

  it('D1 只有 scope-a 的 dup-q1 进入 due；scope-b 的 dup-q1 绝不标 due', async () => {
    const driver = await openDupDriver();
    try {
      // D 日（全部藏书，forceNew 保证拿新轮）：答错 scope-a 的 dup-q1，
      // 同时把 scope-b 的 dup-q1 答对，确保它也进过题池却不在错题队列。
      const dayD = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 1000,
      });
      expect(dayD).not.toBeNull();
      const sessionD = dayD as PracticeSession;
      // 8 道题的题池只取 5 道；不保证 dup-q1 双双入轮 → 改用两条定向小轮处理。
      void sessionD;

      const roundA = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'scope-a',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      });
      expect(roundA).not.toBeNull();
      const aItem = itemOf(roundA as PracticeSession, 'scope-a', 'dup-q1');
      await submitObjectiveAttempt(driver, {
        sessionId: (roundA as PracticeSession).snapshot.sessionId,
        bookId: 'scope-a',
        questionId: 'dup-q1',
        selectedOptionIndex: aItem.correctOptionIndex === 0 ? 1 : 0,
        localDate: '2026-12-13',
        nowMs: 3000,
      });

      const roundB = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'scope-b',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 4000,
      });
      expect(roundB).not.toBeNull();
      const bItem = itemOf(roundB as PracticeSession, 'scope-b', 'dup-q1');
      // scope-b 的 dup-q1 是单选题：直接提交正确项（首答即对，不入错题队列）。
      const bResult = await submitObjectiveAttempt(driver, {
        sessionId: (roundB as PracticeSession).snapshot.sessionId,
        bookId: 'scope-b',
        questionId: 'dup-q1',
        selectedOptionIndex: bItem.correctOptionIndex,
        localDate: '2026-12-13',
        nowMs: 5000,
      });
      expect(bResult.answer.isCorrect).toBe(true);

      // D+2（全部藏书）：到期位只能出现 scope-a 的 dup-q1。
      const dayD2 = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-15',
        forceNew: true,
        nowMs: 6000,
      });
      expect(dayD2).not.toBeNull();
      const sessionD2 = dayD2 as PracticeSession;
      const dueKeys: string[] = [];
      for (const [key, source] of Object.entries(sessionD2.snapshot.sources)) {
        if (source === 'due') {
          dueKeys.push(key);
        }
      }
      expect(dueKeys).toEqual([practiceAnswerKey('scope-a', 'dup-q1')]);

      const bDupKey = practiceAnswerKey('scope-b', 'dup-q1');
      const bSource = sessionD2.snapshot.sources[bDupKey];
      if (bSource !== undefined) {
        expect(['new', 'extra']).toContain(bSource);
        expect(bSource).not.toBe('due');
      }
    } finally {
      await driver.close();
    }
  });

  it('D2 scope-b 的 dup-q1 在全库轮里只能是 new / extra，绝不 due', async () => {
    const driver = await openDupDriver();
    try {
      const roundA = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'scope-a',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 1000,
      });
      expect(roundA).not.toBeNull();
      const aItem = itemOf(roundA as PracticeSession, 'scope-a', 'dup-q1');
      await submitObjectiveAttempt(driver, {
        sessionId: (roundA as PracticeSession).snapshot.sessionId,
        bookId: 'scope-a',
        questionId: 'dup-q1',
        selectedOptionIndex: aItem.correctOptionIndex === 0 ? 1 : 0,
        localDate: '2026-12-13',
        nowMs: 2000,
      });

      const dayD2 = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-15',
        forceNew: true,
        nowMs: 3000,
      });
      expect(dayD2).not.toBeNull();
      const sessionD2 = dayD2 as PracticeSession;
      const aKey = practiceAnswerKey('scope-a', 'dup-q1');
      const bKey = practiceAnswerKey('scope-b', 'dup-q1');
      expect(sessionD2.snapshot.sources[aKey]).toBe('due');
      // 两本书各 4 题、本轮上限 5 题：到期题（甲）+ 新题必然把乙书 dup-q1 带进本轮，
      // 因此这里可以无条件断言它的来源确实存在且绝不是 due。
      const bSource = sessionD2.snapshot.sources[bKey];
      expect(bSource, 'scope-b 的 dup-q1 必须在全库轮内').toBeDefined();
      expect(bSource).not.toBe('due');
      expect(['new', 'extra']).toContain(bSource);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* E. 强杀重启无缝续练                                                   */
/* ------------------------------------------------------------------ */

describe('E. 刷到第 3 题强杀重启无缝续练（核心 AC）', () => {
  it('E1 WAL 文件库重启后题序 / 游标 / 已答记录 100% 恢复，不重复判分', async () => {
    const os = loadNodeOs();
    const fs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-practice-${currentPid()}-${Date.now()}.db`;

    let killedDriver: SqliteDriver | null = null;
    try {
      // 第 1 段：开库 → 迁移 → 导入示范书 → 开 5 题轮 → 作答 2 题 → 停在第 3 题。
      killedDriver = await openNodeSqliteTestDriver(path);
      await runLocalMigrations(killedDriver);
      for (const pack of DEMO_BOOK_PACKS) {
        await upsertBookPack(killedDriver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
      }
      const started = await loadOrStartPracticeSession(killedDriver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(started).not.toBeNull();
      const firstSession = started as PracticeSession;
      expect(firstSession.snapshot.items).toHaveLength(5);
      expect(firstSession.snapshot.currentIndex).toBe(0);

      const firstItem = firstSession.questions[0] as PracticeQuestionItem;
      const secondItem = firstSession.questions[1] as PracticeQuestionItem;
      const firstResult = await submitObjectiveAttempt(killedDriver, {
        sessionId: firstSession.snapshot.sessionId,
        bookId: firstItem.bookId,
        questionId: firstItem.questionId,
        selectedOptionIndex:
          firstItem.type === 'single_choice'
            ? firstItem.correctOptionIndex
            : undefined,
        selectedBoolean:
          firstItem.type === 'true_false'
            ? firstItem.correctOptionIndex === 0
            : undefined,
        localDate: '2026-12-13',
        nowMs: 3000,
      });
      expect(firstResult.answer.isCorrect).toBe(true);
      const secondResult = await submitObjectiveAttempt(killedDriver, {
        sessionId: firstSession.snapshot.sessionId,
        bookId: secondItem.bookId,
        questionId: secondItem.questionId,
        selectedOptionIndex:
          secondItem.type === 'single_choice'
            ? (secondItem.correctOptionIndex === 0 ? 1 : 0)
            : undefined,
        selectedBoolean:
          secondItem.type === 'true_false'
            ? secondItem.correctOptionIndex !== 0
            : undefined,
        localDate: '2026-12-13',
        nowMs: 4000,
      });
      expect(secondResult.answer.isCorrect).toBe(false);

      const cursorResult = await advancePracticeSessionCursor(killedDriver, {
        sessionId: firstSession.snapshot.sessionId,
        nextIndex: 2,
        nowMs: 5000,
      });
      expect(cursorResult.currentIndex).toBe(2);

      // 记录关闭前两条作答的 clientEventId（以提交结果的最新快照为准）。
      const firstClientEventIds: Record<string, string> = {
        [practiceAnswerKey(firstItem.bookId, firstItem.questionId)]:
          firstResult.answer.clientEventId,
        [practiceAnswerKey(secondItem.bookId, secondItem.questionId)]:
          secondResult.answer.clientEventId,
      };

      // 模拟强杀：直接关连接（不写 completed）。
      await killedDriver.close();
      killedDriver = null;

      // 第 2 段：重新打开（不重导书包 —— 文件库已持久化），直接续练。
      const revived = await openNodeSqliteTestDriver(path);
      try {
        await runLocalMigrations(revived);
        const resumedSession = await loadOrStartPracticeSession(revived, {
          scopeBookId: null,
          localDate: '2026-12-13',
        });
        expect(resumedSession).not.toBeNull();
        const session2 = resumedSession as PracticeSession;
        expect(session2.resumed).toBe(true);
        expect(session2.snapshot.sessionId).toBe(firstSession.snapshot.sessionId);

        const keysBefore = firstSession.snapshot.items.map((key) =>
          practiceAnswerKey(key.bookId, key.questionId),
        );
        const keysAfter = session2.snapshot.items.map((key) =>
          practiceAnswerKey(key.bookId, key.questionId),
        );
        expect(keysAfter).toEqual(keysBefore);
        expect(session2.snapshot.currentIndex).toBe(2);
        expect(session2.snapshot.completed).toBe(false);

        const answers = Object.entries(session2.snapshot.answers);
        expect(answers).toHaveLength(2);
        for (const [key, value] of answers) {
          expect(value.clientEventId).toBe(firstClientEventIds[key]);
        }
        const firstKey = keysAfter[0] as string;
        const secondKey = keysAfter[1] as string;
        expect(session2.snapshot.answers[firstKey]?.isCorrect).toBe(true);
        expect(session2.snapshot.answers[secondKey]?.isCorrect).toBe(false);

        // 重启绝不重复判分：quiz_attempts 与 outbox 仍各 2 条。
        expect(await countRows(revived, 'quiz_attempts')).toBe(2);
        const outboxTypes = await revived.getAll<{ event_type: string }>(
          "SELECT event_type FROM sync_outbox WHERE event_type = 'quiz_attempt'",
        );
        expect(outboxTypes).toHaveLength(2);
      } finally {
        await revived.close();
      }
    } finally {
      if (killedDriver !== null) {
        await killedDriver.close();
      }
      fs.rmSync(path, { force: true });
      fs.rmSync(`${path}-wal`, { force: true });
      fs.rmSync(`${path}-shm`, { force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* F. 知识卡关联题直达 + 原书依据落点                                     */
/* ------------------------------------------------------------------ */

describe('F. 知识卡关联题直达 + 原书依据落点', () => {
  it('F1 seedQuestions 直达：items[0..1] 与 relatedQuestions 完全一致且 source=seed', async () => {
    const driver = await openDemoDriver();
    try {
      const cards = await listPracticeCards(driver, { bookId: 'demo-active-reading' });
      const layer = cards.find((card) => card.cardId === 'card-active-layer');
      expect(layer).toBeDefined();
      const related = (layer as { readonly relatedQuestions: readonly { readonly bookId: string; readonly questionId: string }[] })
        .relatedQuestions;
      expect(related.map((key) => key.questionId)).toEqual(['q-active-04', 'q-active-06']);

      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-active-reading',
        localDate: '2026-12-13',
        seedQuestions: related,
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      const nonNull = session as PracticeSession;
      const related0 = related[0] as { readonly bookId: string; readonly questionId: string };
      const related1 = related[1] as { readonly bookId: string; readonly questionId: string };
      expect(nonNull.snapshot.items[0]).toEqual(related0);
      expect(nonNull.snapshot.items[1]).toEqual(related1);
      const key0 = practiceAnswerKey(related0.bookId, related0.questionId);
      const key1 = practiceAnswerKey(related1.bookId, related1.questionId);
      expect(nonNull.snapshot.sources[key0]).toBe('seed');
      expect(nonNull.snapshot.sources[key1]).toBe('seed');
    } finally {
      await driver.close();
    }
  });

  it('F2 每张卡的 evidence 与 pack 的 evidenceLocator + evidenceQuote 逐字段一致', async () => {
    const driver = await openDemoDriver();
    try {
      for (const bookId of ['demo-shan-yue-ji', 'demo-bei-ying', 'demo-active-reading']) {
        const pack = DEMO_PACKS_BY_ID.get(bookId);
        expect(pack).toBeDefined();
        const cards = await listPracticeCards(driver, { bookId });
        expect(cards.length).toBeGreaterThan(0);
        for (const card of cards) {
          const packCard = (pack as BookPack).knowledgeCards.find(
            (entry) => entry.id === card.cardId,
          );
          expect(packCard, `卡 ${card.cardId} 不在 pack 里`).toBeDefined();
          expect(card.evidence).not.toBeNull();
          const evidence = card.evidence as {
            readonly bookId: string;
            readonly bookTitle: string;
            readonly chapterIndex: number;
            readonly paragraphIndex: number;
            readonly quote: string;
          };
          expect(evidence.chapterIndex).toBe(packCard?.evidenceLocator?.chapterIndex);
          expect(evidence.paragraphIndex).toBe(packCard?.evidenceLocator?.paragraphIndex);
          expect(evidence.quote).toBe(packCard?.evidenceQuote);
          expect(evidence.quote.length).toBeGreaterThan(0);
          expect(evidence.bookId).toBe(bookId);
          // 段落必须真实存在且引文逐字出现在该段里。
          const chapter = (pack as BookPack).chapters?.find(
            (entry) => entry.index === evidence.chapterIndex,
          );
          expect(chapter).toBeDefined();
          const paragraph = chapter?.paragraphs[evidence.paragraphIndex] ?? '';
          expect(paragraph.includes(evidence.quote)).toBe(true);
        }
      }
    } finally {
      await driver.close();
    }
  });

  it('F3 无正文章节的纯题包：listPracticeCards 为空、组卷仍可出题且 evidence=null', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertCustomBook(driver, {
        bookId: 'pure-quiz-book',
        title: '纯题包自造书',
        questions: [
          { id: 'pq-1', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'pq-2', type: 'true_false', correctAnswer: true },
          { id: 'pq-3', type: 'single_choice', correctOptionIndex: 2 },
        ],
      });
      const cards = await listPracticeCards(driver, { bookId: 'pure-quiz-book' });
      expect(cards).toEqual([]);

      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'pure-quiz-book',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      const nonNull = session as PracticeSession;
      expect(nonNull.questions.length).toBe(3);
      for (const item of nonNull.questions) {
        expect(item.evidence).toBeNull();
      }
    } finally {
      await driver.close();
    }
  });

  it('F4 已归档卡 / 已归档书不再出现在 listPracticeCards', async () => {
    const driver = await openDemoDriver();
    try {
      const before = await listPracticeCards(driver);
      expect(before).toHaveLength(21);

      await driver.run(
        "UPDATE knowledge_cards SET archived = 1 WHERE book_id = 'demo-active-reading' AND id = 'card-active-layer'",
      );
      const afterCardArchive = await listPracticeCards(driver);
      expect(afterCardArchive).toHaveLength(20);
      expect(
        afterCardArchive.find((card) => card.cardId === 'card-active-layer'),
      ).toBeUndefined();

      await driver.run("UPDATE books SET archived = 1 WHERE id = 'demo-bei-ying'");
      const afterBookArchive = await listPracticeCards(driver);
      const remainingBooks = new Set(afterBookArchive.map((card) => card.bookId));
      expect(remainingBooks.has('demo-bei-ying')).toBe(false);
      expect(afterBookArchive).toHaveLength(15);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* G. 组卷补位与空状态                                                   */
/* ------------------------------------------------------------------ */

describe('G. 组卷补位与空状态', () => {
  it('G1 空库（无书无题）时 loadOrStartPracticeSession 返回 null', async () => {
    const driver = await openEmptyDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(session).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('G2 只有 3 道题时组卷有多少出多少（items.length === 3）', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertCustomBook(driver, {
        bookId: 'tiny-book',
        title: '三题自造书',
        questions: [
          { id: 't-1', type: 'single_choice', correctOptionIndex: 0 },
          { id: 't-2', type: 'true_false', correctAnswer: false },
          { id: 't-3', type: 'single_choice', correctOptionIndex: 1 },
        ],
      });
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'tiny-book',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      expect((session as PracticeSession).snapshot.items).toHaveLength(3);
    } finally {
      await driver.close();
    }
  });

  it('G3 8 题书答对 3 题后再开轮：仍组满 5 题且新题来源占多数', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertCustomBook(driver, {
        bookId: 'eight-book',
        title: '八题自造书',
        questions: [
          { id: 'e-1', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'e-2', type: 'single_choice', correctOptionIndex: 1 },
          { id: 'e-3', type: 'single_choice', correctOptionIndex: 2 },
          { id: 'e-4', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'e-5', type: 'true_false', correctAnswer: true },
          { id: 'e-6', type: 'true_false', correctAnswer: false },
          { id: 'e-7', type: 'true_false', correctAnswer: true },
          { id: 'e-8', type: 'true_false', correctAnswer: false },
        ],
      });
      const first = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'eight-book',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(first).not.toBeNull();
      const session1 = first as PracticeSession;
      expect(session1.snapshot.items).toHaveLength(5);

      // 前 3 题首答即对（绝不入错题队列）。
      const answeredKeys: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const item = session1.questions[index] as PracticeQuestionItem;
        const result = await submitObjectiveAttempt(driver, {
          sessionId: session1.snapshot.sessionId,
          bookId: item.bookId,
          questionId: item.questionId,
          selectedOptionIndex:
            item.type === 'single_choice' ? item.correctOptionIndex : undefined,
          selectedBoolean:
            item.type === 'true_false' ? item.correctOptionIndex === 0 : undefined,
          localDate: '2026-12-13',
          nowMs: 2000 + index,
        });
        expect(result.answer.isCorrect).toBe(true);
        answeredKeys.push(practiceAnswerKey(item.bookId, item.questionId));
      }
      expect(answeredKeys).toHaveLength(3);

      const second = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'eight-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 5000,
      });
      expect(second).not.toBeNull();
      const session2 = second as PracticeSession;
      expect(session2.snapshot.items).toHaveLength(5);
      const newCount = session2.questions.filter((item) => item.source === 'new').length;
      expect(newCount).toBeGreaterThanOrEqual(2);
      expect(await countRows(driver, 'quiz_attempts')).toBe(3);
    } finally {
      await driver.close();
    }
  });

  it('G5 数据不足以判分的题不进题池：只出可判分的题，绝不写空快照', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertCustomBook(driver, {
        bookId: 'broken-book',
        title: '含脏题的书',
        questions: [
          { id: 'ok-1', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'ok-2', type: 'true_false', correctAnswer: true },
        ],
      });
      // 第 3 题单选正确项越界，第 4 题判断缺真值：两题均不可判分。
      await driver.run(
        `INSERT INTO questions (
           book_id, id, sort_order, type, prompt, options_json, correct_option_index,
           correct_boolean, rubric_json, reference_answer, explanation, evidence_quote,
           chapter_index, evidence_chapter_index, evidence_paragraph_index,
           aligned_chapter_index, aligned_paragraph_index, alignment_status,
           content_hash, stale, archived
         ) VALUES ('broken-book', 'bad-1', 2, 'single_choice', '缺正确项',
                   '["甲","乙"]', 9, NULL, NULL, '参考答案', '解析', '引文',
                   NULL, NULL, NULL, NULL, NULL, 'unaligned',
                   ?, 0, 0)`,
        ['c'.repeat(64)],
      );
      await driver.run(
        `INSERT INTO questions (
           book_id, id, sort_order, type, prompt, options_json, correct_option_index,
           correct_boolean, rubric_json, reference_answer, explanation, evidence_quote,
           chapter_index, evidence_chapter_index, evidence_paragraph_index,
           aligned_chapter_index, aligned_paragraph_index, alignment_status,
           content_hash, stale, archived
         ) VALUES ('broken-book', 'bad-2', 3, 'true_false', '缺真值',
                   NULL, NULL, NULL, NULL, '参考答案', '解析', '引文',
                   NULL, NULL, NULL, NULL, NULL, 'unaligned',
                   ?, 0, 0)`,
        ['d'.repeat(64)],
      );

      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'broken-book',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      const nonNull = session as PracticeSession;
      expect(nonNull.snapshot.items).toHaveLength(2);
      expect(
        nonNull.snapshot.items.map((key) => practiceAnswerKey(key.bookId, key.questionId)),
      ).toEqual([
        practiceAnswerKey('broken-book', 'ok-1'),
        practiceAnswerKey('broken-book', 'ok-2'),
      ]);
      // 出的题必须真能判分（不是「建了轮却答不了」）。
      const first = nonNull.questions[0] as PracticeQuestionItem;
      const submitted = await submitObjectiveAttempt(driver, {
        sessionId: nonNull.snapshot.sessionId,
        bookId: first.bookId,
        questionId: first.questionId,
        selectedOptionIndex: first.correctOptionIndex,
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(submitted.answer.isCorrect).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('G4 手动暂停（review_control pause）的题既不拿到期位，也不进温习补位', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertCustomBook(driver, {
        bookId: 'pause-book',
        title: '暂停自造书',
        questions: [
          { id: 'p-1', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'p-2', type: 'single_choice', correctOptionIndex: 1 },
          { id: 'p-3', type: 'true_false', correctAnswer: true },
          { id: 'p-4', type: 'true_false', correctAnswer: false },
          { id: 'p-5', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'p-6', type: 'single_choice', correctOptionIndex: 1 },
        ],
      });
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'pause-book',
        localDate: '2026-12-13',
        nowMs: 1000,
      })) as PracticeSession;
      const paused = dayD.questions[0] as PracticeQuestionItem;
      const wrong = await submitObjectiveAttempt(driver, {
        sessionId: dayD.snapshot.sessionId,
        bookId: paused.bookId,
        questionId: paused.questionId,
        selectedOptionIndex: paused.type === 'single_choice' ? (paused.correctOptionIndex === 0 ? 1 : 0) : null,
        selectedBoolean: paused.type === 'true_false' ? paused.correctOptionIndex !== 0 : null,
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(wrong.answer.isCorrect).toBe(false);

      // 写入一条真实的 review_control 暂停事件（走同一张业务表口径）。
      await driver.run(
        `INSERT INTO review_controls (
           client_event_id, local_seq, server_seq, book_id, question_id, action,
           local_date, historical, created_at_ms
         ) VALUES ('pause-event-1', 900, NULL, ?, ?, 'pause', '2026-12-13', 0, 3000)`,
        [paused.bookId, paused.questionId],
      );

      const nextDay = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'pause-book',
        localDate: '2026-12-15',
        forceNew: true,
        nowMs: 4000,
      })) as PracticeSession;
      const keys = nextDay.snapshot.items.map((key) =>
        practiceAnswerKey(key.bookId, key.questionId),
      );
      const pausedKey = practiceAnswerKey(paused.bookId, paused.questionId);
      expect(keys).not.toContain(pausedKey);
      expect(nextDay.snapshot.sources[pausedKey]).toBeUndefined();
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* 快照持久化冒烟：app_meta 里的会话快照形状（B/E 的支撑断言）             */
/* ------------------------------------------------------------------ */

describe('支撑断言：会话快照与 app_meta', () => {
  it('开轮后 app_meta.practice_active_session 存在且快照形状完整', async () => {
    const driver = await openDemoDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-bei-ying',
        localDate: '2026-12-13',
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(raw as string) as {
        sessionId: string;
        scopeBookId: string | null;
        items: { bookId: string; questionId: string }[];
        currentIndex: number;
        completed: boolean;
      };
      expect(parsed.sessionId).toBe((session as PracticeSession).snapshot.sessionId);
      expect(parsed.scopeBookId).toBe('demo-bei-ying');
      expect(parsed.completed).toBe(false);
      expect(parsed.items.length).toBeGreaterThan(0);

      // 作用域书目（训练页 Chip 行数据源）：只列有卡或有客观题的书，
      // 计数与真实活跃行一致，并按最近更新倒序。
      const books = await listPracticeScopeBooks(driver);
      expect(books.length).toBeGreaterThanOrEqual(3);
      const byId = new Map(books.map((book) => [book.bookId, book]));
      for (const bookId of ['demo-shan-yue-ji', 'demo-bei-ying', 'demo-active-reading']) {
        const entry = byId.get(bookId);
        expect(entry, `作用域书目缺少 ${bookId}`).toBeDefined();
        const cardRow = await driver.getFirst<{ n: number }>(
          'SELECT COUNT(*) AS n FROM knowledge_cards WHERE book_id = ? AND archived = 0',
          [bookId],
        );
        const questionRow = await driver.getFirst<{ n: number }>(
          `SELECT COUNT(*) AS n FROM questions
            WHERE book_id = ? AND archived = 0
              AND type IN ('single_choice', 'true_false', 'subjective')
              AND alignment_status != 'unmatched'`,
          [bookId],
        );
        expect(entry?.cardCount).toBe(cardRow?.n ?? 0);
        expect(entry?.questionCount).toBe(questionRow?.n ?? 0);
      }
      // 排序稳定：同一 nowMs 导入时回落到 `imported_at_ms` 与 id 码点序。
      const sortedIds = [...books.map((book) => book.bookId)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      expect(books.map((book) => book.bookId)).toEqual(sortedIds);
    } finally {
      await driver.close();
    }
  });

  it('作用域书目跳过既无卡又无题的书，且计数忽略归档行', async () => {
    const driver = await openDemoDriver();
    try {
      await insertCustomBook(driver, {
        bookId: 'empty-book',
        title: '空书',
        questions: [],
      });
      const before = await listPracticeScopeBooks(driver);
      expect(before.some((book) => book.bookId === 'empty-book')).toBe(false);

      // 归档示范书的一张卡后，作用域计数应随之减少（不返回归档行）。
      const activeBefore = (await listPracticeScopeBooks(driver)).find(
        (book) => book.bookId === 'demo-active-reading',
      );
      await driver.run(
        "UPDATE knowledge_cards SET archived = 1 WHERE book_id = 'demo-active-reading' AND id = 'card-active-layer'",
      );
      const activeAfter = (await listPracticeScopeBooks(driver)).find(
        (book) => book.bookId === 'demo-active-reading',
      );
      expect(activeAfter?.cardCount).toBe((activeBefore?.cardCount ?? 0) - 1);
    } finally {
      await driver.close();
    }
  });
});
/* ------------------------------------------------------------------ */
/* H. 主观简答题：无 Key 自评全闭环（含强杀续练）                        */
/* ------------------------------------------------------------------ */

/** 造一本「3 道主观题 + 2 道客观题」的自造书：覆盖有 rubric / rubric=NULL / rubric=[] 三态。 */
async function insertSubjectiveBook(
  driver: SqliteDriver,
  bookId = 'subj-book',
): Promise<void> {
  await insertCustomBook(driver, {
    bookId,
    title: '主观题自造书',
    questions: [
      {
        id: 'sub-ref',
        type: 'subjective',
        rubric: ['点出比喻', '结合原文'],
        referenceAnswer: '作者用围城比喻婚姻与职业的困境。',
        promptText: '请用自己的话解释文中的比喻。',
      },
      {
        id: 'sub-norubric',
        type: 'subjective',
        referenceAnswer: '先回忆再核对，能暴露真实掌握程度。',
        promptText: '为什么先回忆比反复重读更有效？',
      },
      {
        id: 'sub-empty-rubric',
        type: 'subjective',
        rubric: [],
        referenceAnswer: '把卡片当检索练习，而不是重读材料。',
        promptText: '合上卡片后先做什么？',
      },
      { id: 'subj-sc', type: 'single_choice', correctOptionIndex: 0 },
      { id: 'subj-tf', type: 'true_false', correctAnswer: true },
    ],
  });
}

function reviewItemOf(
  queue: PracticeReviewQueue,
  bookId: string,
  questionId: string,
): PracticeReviewQueue['items'][number] {
  const found = queue.items.find(
    (item) => item.bookId === bookId && item.questionId === questionId,
  );
  expect(found, `复习队列里缺少 ${bookId}/${questionId}`).toBeDefined();
  return found as PracticeReviewQueue['items'][number];
}

function reviewItemOrNull(
  queue: PracticeReviewQueue,
  bookId: string,
  questionId: string,
): PracticeReviewQueue['items'][number] | null {
  return (
    queue.items.find(
      (item) => item.bookId === bookId && item.questionId === questionId,
    ) ?? null
  );
}

describe('H. 主观简答题：无 Key 自评全闭环（含强杀续练）', () => {
  it('H1 主观题进入 5 题微练池：选项为空、参考答非空、空 rubric 自动兜底', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      expect(session).not.toBeNull();
      expect(session.questions).toHaveLength(5);
      expect(session.questions.some((item) => item.type === 'subjective')).toBe(true);

      const ref = itemOf(session, 'subj-book', 'sub-ref');
      expect(ref.type).toBe('subjective');
      expect(ref.options).toEqual([]);
      expect(ref.correctOptionIndex).toBeNull();
      expect(ref.referenceAnswer).toBe('作者用围城比喻婚姻与职业的困境。');
      expect(ref.rubric).toEqual(['点出比喻', '结合原文']);

      // rubric_json 为 NULL / '[]' 时，都必须兜底为「参考答案」唯一一条，绝不空数组。
      const noRubric = itemOf(session, 'subj-book', 'sub-norubric');
      expect(noRubric.rubric).toEqual(['先回忆再核对，能暴露真实掌握程度。']);
      const emptyRubric = itemOf(session, 'subj-book', 'sub-empty-rubric');
      expect(emptyRubric.rubric).toEqual(['把卡片当检索练习，而不是重读材料。']);

      // 纯函数口径（不连库）：去空白、去重、保序、三级兜底。
      expect(normalizeRubric(null, ' 参考 ', '题干')).toEqual(['参考']);
      expect(normalizeRubric('[" a ", "b", "a", ""]', 'x', 'y')).toEqual(['a', 'b']);
      expect(normalizeRubric(null, '  ', '  ')).toEqual(['对照原书引文讲清楚自己的理解']);
    } finally {
      await driver.close();
    }
  });

  it('H2 自评「已掌握」：quiz_attempts + outbox 原子落库、payload 七键、掌握数递增、不入错题本', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      const question = itemOf(session, 'subj-book', 'sub-ref');
      const userAnswerText = '  我的理解：围城把困境说成一个想进想出的圈。  ';

      const result = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: question.bookId,
        questionId: question.questionId,
        userAnswerText,
        localDate: '2026-12-12',
        nowMs: 2000,
        grade: { mode: 'self', selfRatedMastered: true },
      });

      expect(result.alreadyAnswered).toBe(false);
      expect(result.answer.isCorrect).toBe(true);
      expect(result.answer.userAnswerText).toBe(
        '我的理解：围城把困境说成一个想进想出的圈。',
      );
      expect(result.answer.aiScore).toBeNull();
      expect(result.answer.aiFeedback).toBeNull();
      expect(result.answer.selfRatedMastered).toBe(true);
      expect(result.answer.selectedOptionIndex).toBeNull();
      expect(result.answer.selectedBoolean).toBeNull();

      const rows = await driver.getAll<{
        question_type: string;
        status: string;
        is_correct: number | null;
        ai_score: number | null;
        ai_feedback: string | null;
        self_rated_mastered: number;
        user_answer_text: string | null;
        selected_option_index: number | null;
        selected_boolean: number | null;
      }>(
        `SELECT question_type, status, is_correct, ai_score, ai_feedback,
                self_rated_mastered, user_answer_text, selected_option_index, selected_boolean
           FROM quiz_attempts`,
      );
      expect(rows).toHaveLength(1);
      const row = rows[0] as (typeof rows)[number];
      expect(row.question_type).toBe('subjective');
      expect(row.status).toBe('graded');
      expect(row.is_correct).toBe(1);
      expect(row.ai_score).toBeNull();
      expect(row.ai_feedback).toBeNull();
      expect(row.self_rated_mastered).toBe(1);
      expect(row.user_answer_text).toBe('我的理解：围城把困境说成一个想进想出的圈。');
      expect(row.selected_option_index).toBeNull();
      expect(row.selected_boolean).toBeNull();

      const outbox = await outboxRows(driver);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.event_type).toBe('quiz_attempt');
      const payload = JSON.parse(outbox[0]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual([
        'aiScore',
        'bookId',
        'isCorrect',
        'questionId',
        'questionType',
        'selfRatedMastered',
        'status',
      ]);
      expect(quizAttemptPayloadSchema.parse(payload)).toEqual({
        bookId: 'subj-book',
        questionId: 'sub-ref',
        questionType: 'subjective',
        status: 'graded',
        isCorrect: true,
        aiScore: null,
        selfRatedMastered: true,
      });

      const detail = await getBookDetail(driver, 'subj-book');
      expect(detail?.masteredQuestionCount).toBe(1);

      const queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(reviewItemOrNull(queue, 'subj-book', 'sub-ref')).toBeNull();
      expect(queue.items).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('H3 自评「需复习」：掌握数不计、自动入错题队列 stage 0 + D+2', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;

      // 先让另一道题自评已掌握，作为掌握数基线。
      await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '已掌握的那道题作答。',
        localDate: '2026-12-12',
        nowMs: 2000,
        grade: { mode: 'self', selfRatedMastered: true },
      });
      const result = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-norubric',
        userAnswerText: '我想不太起来这个机制。',
        localDate: '2026-12-12',
        nowMs: 3000,
        grade: { mode: 'self', selfRatedMastered: false },
      });
      expect(result.answer.isCorrect).toBe(false);
      expect(result.answer.selfRatedMastered).toBe(false);
      expect(result.answer.aiScore).toBeNull();

      const row = await driver.getFirst<{
        is_correct: number | null;
        self_rated_mastered: number;
        ai_score: number | null;
      }>(
        `SELECT is_correct, self_rated_mastered, ai_score FROM quiz_attempts
          WHERE book_id = 'subj-book' AND question_id = 'sub-norubric'`,
      );
      expect(row).toEqual({ is_correct: 0, self_rated_mastered: 0, ai_score: null });

      const detail = await getBookDetail(driver, 'subj-book');
      expect(detail?.masteredQuestionCount).toBe(1);

      const queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      const item = reviewItemOf(queue, 'subj-book', 'sub-norubric');
      expect(item.status).toBe('active');
      expect(item.stage).toBe(0);
      expect(item.isDue).toBe(false);
      expect(item.nextReviewDate).toBe('2026-12-14');
      expect(item.intervalDays).toBe(2);
      expect(item.wrongCount).toBe(1);
      expect(item.questionType).toBe('subjective');
      expect(queue.summary.dueCount).toBe(0);
      expect(queue.summary.scheduledCount).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('H4 同题重复自评幂等：alreadyAnswered、同一 clientEventId、两表零新增', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      const first = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '第一版作答。',
        localDate: '2026-12-12',
        nowMs: 2000,
        grade: { mode: 'self', selfRatedMastered: false },
      });
      const attemptsBefore = await countRows(driver, 'quiz_attempts');
      const outboxBefore = await countRows(driver, 'sync_outbox');

      const second = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '第二版作答（不应覆盖）。',
        localDate: '2026-12-12',
        nowMs: 3000,
        grade: { mode: 'self', selfRatedMastered: true },
      });
      expect(second.alreadyAnswered).toBe(true);
      expect(second.answer.clientEventId).toBe(first.answer.clientEventId);
      expect(second.answer.selfRatedMastered).toBe(false);
      expect(second.answer.userAnswerText).toBe('第一版作答。');
      expect(await countRows(driver, 'quiz_attempts')).toBe(attemptsBefore);
      expect(await countRows(driver, 'sync_outbox')).toBe(outboxBefore);
    } finally {
      await driver.close();
    }
  });

  it('H5 非法输入快速失败：非主观题 / 空作答 / 非整数或越界 AI 分全部 throw 且零写入', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      const base = {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        localDate: '2026-12-12',
        nowMs: 2000,
      } as const;

      await expect(
        submitSubjectiveAttempt(driver, {
          ...base,
          questionId: 'subj-sc',
          userAnswerText: '给客观题走主观入口。',
          grade: { mode: 'self', selfRatedMastered: true },
        }),
      ).rejects.toThrow();
      await expect(
        submitSubjectiveAttempt(driver, {
          ...base,
          userAnswerText: '    ',
          grade: { mode: 'self', selfRatedMastered: true },
        }),
      ).rejects.toThrow();
      for (const aiScore of [7.5, 11, -1]) {
        await expect(
          submitSubjectiveAttempt(driver, {
            ...base,
            userAnswerText: '合法作答。',
            grade: { mode: 'ai', aiScore, feedback: '点评' },
          }),
        ).rejects.toThrow();
      }
      expect(await countRows(driver, 'quiz_attempts')).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('H6 草稿只写快照零事件：保存 / 清空 / 判分后该键消失', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      const draftKey = practiceAnswerKey('subj-book', 'sub-ref');

      const saved = await savePracticeDraft(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        text: '  半截草稿：围城让…  ',
        nowMs: 2000,
      });
      expect(saved.draftTexts?.[draftKey]).toBe('半截草稿：围城让…');
      expect(await countRows(driver, 'quiz_attempts')).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);

      const cleared = await savePracticeDraft(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        text: '   ',
        nowMs: 3000,
      });
      expect(cleared.draftTexts?.[draftKey]).toBeUndefined();

      await savePracticeDraft(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        text: '提交前的完整作答。',
        nowMs: 4000,
      });
      const submitted = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '提交前的完整作答。',
        localDate: '2026-12-12',
        nowMs: 5000,
        grade: { mode: 'self', selfRatedMastered: true },
      });
      expect(submitted.snapshot.draftTexts?.[draftKey]).toBeUndefined();
    } finally {
      await driver.close();
    }
  });

  it('H7 文件库强杀重启：主观题作答与草稿 100% 恢复、不重复判分', async () => {
    const os = loadNodeOs();
    const fs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-practice-subj-${currentPid()}-${Date.now()}.db`;
    let killed: SqliteDriver | null = null;
    try {
      killed = await openNodeSqliteTestDriver(path);
      await runLocalMigrations(killed);
      await insertSubjectiveBook(killed, 'subj-file');
      const started = (await loadOrStartPracticeSession(killed, {
        scopeBookId: 'subj-file',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      expect(started.snapshot.items).toHaveLength(5);

      const mastered = await submitSubjectiveAttempt(killed, {
        sessionId: started.snapshot.sessionId,
        bookId: 'subj-file',
        questionId: 'sub-ref',
        userAnswerText: '已掌握题的作答原文。',
        localDate: '2026-12-12',
        nowMs: 2000,
        grade: { mode: 'self', selfRatedMastered: true },
      });
      const needsReview = await submitSubjectiveAttempt(killed, {
        sessionId: started.snapshot.sessionId,
        bookId: 'subj-file',
        questionId: 'sub-norubric',
        userAnswerText: '需复习题的作答原文。',
        localDate: '2026-12-12',
        nowMs: 3000,
        grade: { mode: 'self', selfRatedMastered: false },
      });
      const draftKey = practiceAnswerKey('subj-file', 'sub-empty-rubric');
      await savePracticeDraft(killed, {
        sessionId: started.snapshot.sessionId,
        bookId: 'subj-file',
        questionId: 'sub-empty-rubric',
        text: '强杀前还没提交的草稿。',
        nowMs: 4000,
      });
      await advancePracticeSessionCursor(killed, {
        sessionId: started.snapshot.sessionId,
        nextIndex: 2,
        nowMs: 5000,
      });

      await killed.close();
      killed = null;

      const revived = await openNodeSqliteTestDriver(path);
      try {
        await runLocalMigrations(revived);
        const resumed = (await loadOrStartPracticeSession(revived, {
          scopeBookId: 'subj-file',
          localDate: '2026-12-12',
        })) as PracticeSession;
        expect(resumed.resumed).toBe(true);
        expect(resumed.snapshot.sessionId).toBe(started.snapshot.sessionId);
        expect(resumed.snapshot.currentIndex).toBe(2);
        expect(resumed.snapshot.draftTexts?.[draftKey]).toBe('强杀前还没提交的草稿。');

        const refKey = practiceAnswerKey('subj-file', 'sub-ref');
        const norubricKey = practiceAnswerKey('subj-file', 'sub-norubric');
        expect(resumed.snapshot.answers[refKey]?.userAnswerText).toBe('已掌握题的作答原文。');
        expect(resumed.snapshot.answers[refKey]?.selfRatedMastered).toBe(true);
        expect(resumed.snapshot.answers[refKey]?.aiScore).toBeNull();
        expect(resumed.snapshot.answers[refKey]?.clientEventId).toBe(
          mastered.answer.clientEventId,
        );
        expect(resumed.snapshot.answers[norubricKey]?.userAnswerText).toBe(
          '需复习题的作答原文。',
        );
        expect(resumed.snapshot.answers[norubricKey]?.selfRatedMastered).toBe(false);
        expect(resumed.snapshot.answers[norubricKey]?.clientEventId).toBe(
          needsReview.answer.clientEventId,
        );
        // 重启后恢复出的题目仍带参考答案与兜底细则。
        expect(itemOf(resumed, 'subj-file', 'sub-ref').rubric).toEqual([
          '点出比喻',
          '结合原文',
        ]);

        expect(await countRows(revived, 'quiz_attempts')).toBe(2);
        const quizEvents = await revived.getAll<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sync_outbox WHERE event_type = 'quiz_attempt'",
        );
        expect(quizEvents[0]?.n).toBe(2);
      } finally {
        await revived.close();
      }
    } finally {
      if (killed !== null) {
        await killed.close();
      }
      fs.rmSync(path, { force: true });
      fs.rmSync(`${path}-wal`, { force: true });
      fs.rmSync(`${path}-shm`, { force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* I. 有 Key 的 AI 判分落库 + 空 rubric + 失败降级自评                   */
/* ------------------------------------------------------------------ */

describe('I. AI 判分原子落库与降级自评', () => {
  it('I1 AI 8 分通过：ai_score=8、is_correct=1、点评格式化、payload 七键、掌握数递增', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      const result = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '围城是一个想进去又想出来的圈。',
        localDate: '2026-12-12',
        nowMs: 2000,
        grade: {
          mode: 'ai',
          aiScore: 8,
          feedback: '抓住了比喻的核心。',
          strengths: ['引文准确'],
          gaps: ['可补一句机制'],
        },
      });
      expect(result.answer.isCorrect).toBe(true);
      expect(result.answer.aiScore).toBe(8);
      expect(result.answer.selfRatedMastered).toBe(false);

      const row = await driver.getFirst<{
        ai_score: number | null;
        is_correct: number | null;
        self_rated_mastered: number;
        ai_feedback: string | null;
      }>(
        `SELECT ai_score, is_correct, self_rated_mastered, ai_feedback
           FROM quiz_attempts WHERE question_id = 'sub-ref'`,
      );
      expect(row?.ai_score).toBe(8);
      expect(row?.is_correct).toBe(1);
      expect(row?.self_rated_mastered).toBe(0);
      const feedback = row?.ai_feedback ?? '';
      expect(feedback).toContain('抓住了比喻的核心。');
      expect(feedback).toContain('亮点：');
      expect(feedback).toContain('· 引文准确');
      expect(feedback).toContain('待补足：');
      expect(feedback).toContain('· 可补一句机制');

      const outbox = await outboxRows(driver);
      expect(outbox).toHaveLength(1);
      const payload = JSON.parse(outbox[0]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toHaveLength(7);
      expect(quizAttemptPayloadSchema.parse(payload)).toEqual({
        bookId: 'subj-book',
        questionId: 'sub-ref',
        questionType: 'subjective',
        status: 'graded',
        isCorrect: true,
        aiScore: 8,
        selfRatedMastered: false,
      });
      const detail = await getBookDetail(driver, 'subj-book');
      expect(detail?.masteredQuestionCount).toBe(1);
      // AI >= 7 首答即对，不入错题本。
      const queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(reviewItemOrNull(queue, 'subj-book', 'sub-ref')).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('I2 AI 5 分未通过：不进掌握数、自动入错题队列 stage 0 / D+2', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      const result = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '只说了一句很笼统的理解。',
        localDate: '2026-12-12',
        nowMs: 2000,
        grade: { mode: 'ai', aiScore: 5, feedback: '还不够具体。' },
      });
      expect(result.answer.isCorrect).toBe(false);
      expect(result.answer.aiScore).toBe(5);
      expect(result.answer.aiFeedback).toBe('还不够具体。');
      const row = await driver.getFirst<{ ai_score: number | null; is_correct: number | null }>(
        `SELECT ai_score, is_correct FROM quiz_attempts WHERE question_id = 'sub-ref'`,
      );
      expect(row).toEqual({ ai_score: 5, is_correct: 0 });
      expect((await getBookDetail(driver, 'subj-book'))?.masteredQuestionCount).toBe(0);

      const queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      const item = reviewItemOf(queue, 'subj-book', 'sub-ref');
      expect(item.stage).toBe(0);
      expect(item.nextReviewDate).toBe('2026-12-14');
      expect(item.intervalDays).toBe(2);
    } finally {
      await driver.close();
    }
  });

  it('I3 空 rubric 题也能正常落 AI 分（数据库层不因 rubric_json=[] 阻塞）', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      const item = itemOf(session, 'subj-book', 'sub-empty-rubric');
      expect(item.rubric).toEqual(['把卡片当检索练习，而不是重读材料。']);
      const result = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-empty-rubric',
        userAnswerText: '合上卡片先回忆，再核对。',
        localDate: '2026-12-12',
        nowMs: 2000,
        grade: { mode: 'ai', aiScore: 9, feedback: '答得到位。' },
      });
      expect(result.answer.aiScore).toBe(9);
      const row = await driver.getFirst<{ ai_score: number | null }>(
        `SELECT ai_score FROM quiz_attempts WHERE question_id = 'sub-empty-rubric'`,
      );
      expect(row?.ai_score).toBe(9);
    } finally {
      await driver.close();
    }
  });

  it('I4 formatSubjectiveFeedback 纯函数：只保留非空条目、全空返回空串', () => {
    expect(formatSubjectiveFeedback('', [' a ', '', '  '], [])).toBe('亮点：\n· a');
    expect(formatSubjectiveFeedback('', [], [])).toBe('');
    expect(formatSubjectiveFeedback('点评', undefined, undefined)).toBe('点评');
    expect(formatSubjectiveFeedback(' ', [' ', ''], undefined)).toBe('');
  });

  it('I5 判分失败不留脏数据，改走自评可顺畅落库', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      await expect(
        submitSubjectiveAttempt(driver, {
          sessionId: session.snapshot.sessionId,
          bookId: 'subj-book',
          questionId: 'sub-ref',
          userAnswerText: '作答原文。',
          localDate: '2026-12-12',
          nowMs: 2000,
          grade: { mode: 'ai', aiScore: 12, feedback: '越界分' },
        }),
      ).rejects.toThrow();
      expect(await countRows(driver, 'quiz_attempts')).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);

      const fallback = await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '作答原文。',
        localDate: '2026-12-12',
        nowMs: 3000,
        grade: { mode: 'self', selfRatedMastered: true },
      });
      expect(fallback.answer.isCorrect).toBe(true);
      expect(fallback.answer.aiScore).toBeNull();
      expect(await countRows(driver, 'quiz_attempts')).toBe(1);
      expect(await countRows(driver, 'sync_outbox')).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* J. 确定性 SRS 队列（2/4/7/14）+ stale + 暂停 / 恢复                   */
/* ------------------------------------------------------------------ */

/** 应答一道客观题（correct=true 选对，false 选错）。 */
async function answerObjective(
  driver: SqliteDriver,
  session: PracticeSession,
  questionId: string,
  correct: boolean,
  localDate: string,
  nowMs: number,
  bookId = 'srs2-book',
): Promise<void> {
  const item = itemOf(session, bookId, questionId);
  let selectedOptionIndex: number | null = null;
  let selectedBoolean: boolean | null = null;
  if (item.type === 'single_choice') {
    const right = item.correctOptionIndex as number;
    selectedOptionIndex = correct ? right : right === 0 ? 1 : 0;
  } else {
    const right = item.correctOptionIndex === 0;
    selectedBoolean = correct ? right : !right;
  }
  const result = await submitObjectiveAttempt(driver, {
    sessionId: session.snapshot.sessionId,
    bookId: item.bookId,
    questionId: item.questionId,
    selectedOptionIndex,
    selectedBoolean,
    localDate,
    nowMs,
  });
  expect(result.alreadyAnswered).toBe(false);
  expect(result.answer.isCorrect).toBe(correct);
}

/** 造一本只有 1 道单选题的 SRS 书（每轮复习都必定抽到这道题）。 */
async function openLadderDriver(): Promise<SqliteDriver> {
  const driver = await openEmptyDriver();
  await insertCustomBook(driver, {
    bookId: 'srs2-book',
    title: 'SRS 阶梯书',
    questions: [{ id: 'ladder-q', type: 'single_choice', correctOptionIndex: 0 }],
  });
  return driver;
}

describe('J. 确定性 SRS 队列 + stale + 暂停 / 恢复', () => {
  it('J1 首答即对三路都不入队：客观选对 / 主观 AI 高分 / 主观自评已掌握', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        nowMs: 1000,
      })) as PracticeSession;
      await answerObjective(driver, session, 'subj-sc', true, '2026-12-12', 2000, 'subj-book');
      await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-ref',
        userAnswerText: '主观题 AI 满分作答。',
        localDate: '2026-12-12',
        nowMs: 3000,
        grade: { mode: 'ai', aiScore: 10, feedback: '很好。' },
      });
      await submitSubjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-norubric',
        userAnswerText: '自评已掌握的作答。',
        localDate: '2026-12-12',
        nowMs: 4000,
        grade: { mode: 'self', selfRatedMastered: true },
      });

      const queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(queue.items).toEqual([]);
      expect(queue.summary).toEqual({
        dueCount: 0,
        scheduledCount: 0,
        pausedCount: 0,
        masteredCount: 0,
      });
    } finally {
      await driver.close();
    }
  });

  it('J2 阶梯 2/4/7/14：D 答错 → 逐轮答对推进 stage 直至 mastered', async () => {
    const driver = await openLadderDriver();
    try {
      // D = 2026-12-10：首答答错 → stage 0，下次 2026-12-12。
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      await answerObjective(driver, dayD, 'ladder-q', false, '2026-12-10', 2000);

      let queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-11' });
      let item = reviewItemOf(queue, 'srs2-book', 'ladder-q');
      expect(item.stage).toBe(0);
      expect(item.nextReviewDate).toBe('2026-12-12');
      expect(item.intervalDays).toBe(2);
      expect(item.isDue).toBe(false);
      expect(queue.summary.scheduledCount).toBe(1);

      // D+2 到期。
      queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      item = reviewItemOf(queue, 'srs2-book', 'ladder-q');
      expect(item.isDue).toBe(true);
      expect(queue.summary.dueCount).toBe(1);

      // 2026-12-12 复习答对 → stage 1 / +4 天。
      const dayD2 = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-12',
        forceNew: true,
        nowMs: 3000,
      })) as PracticeSession;
      expect(dayD2.snapshot.sources[practiceAnswerKey('srs2-book', 'ladder-q')]).toBe('due');
      await answerObjective(driver, dayD2, 'ladder-q', true, '2026-12-12', 4000);
      queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      item = reviewItemOf(queue, 'srs2-book', 'ladder-q');
      expect(item.stage).toBe(1);
      expect(item.nextReviewDate).toBe('2026-12-16');
      expect(item.intervalDays).toBe(4);
      expect(item.wrongCount).toBe(1);

      // 2026-12-16 答对 → stage 2 / +7 天。
      const day3 = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-16',
        forceNew: true,
        nowMs: 5000,
      })) as PracticeSession;
      await answerObjective(driver, day3, 'ladder-q', true, '2026-12-16', 6000);
      queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-16' });
      item = reviewItemOf(queue, 'srs2-book', 'ladder-q');
      expect(item.stage).toBe(2);
      expect(item.nextReviewDate).toBe('2026-12-23');
      expect(item.intervalDays).toBe(7);

      // 2026-12-23 答对 → stage 3 / +14 天。
      const day4 = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-23',
        forceNew: true,
        nowMs: 7000,
      })) as PracticeSession;
      await answerObjective(driver, day4, 'ladder-q', true, '2026-12-23', 8000);
      queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-23' });
      item = reviewItemOf(queue, 'srs2-book', 'ladder-q');
      expect(item.stage).toBe(3);
      expect(item.nextReviewDate).toBe('2027-01-06');
      expect(item.intervalDays).toBe(14);

      // 2027-01-06 答对 → stage 4 mastered。
      const day5 = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2027-01-06',
        forceNew: true,
        nowMs: 9000,
      })) as PracticeSession;
      await answerObjective(driver, day5, 'ladder-q', true, '2027-01-06', 10000);
      queue = await listReviewQueue(driver, { asOfLocalDate: '2027-01-06' });
      expect(queue.items).toEqual([]);
      expect(queue.summary.masteredCount).toBe(1);
      expect(queue.summary.dueCount).toBe(0);

      const withMastered = await listReviewQueue(driver, {
        asOfLocalDate: '2027-01-06',
        includeMastered: true,
      });
      const masteredItem = reviewItemOf(withMastered, 'srs2-book', 'ladder-q');
      expect(masteredItem.status).toBe('mastered');
      expect(masteredItem.stage).toBe(4);
      expect(masteredItem.nextReviewDate).toBeNull();
      expect(masteredItem.isDue).toBe(false);
      expect(withMastered.items).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });

  it('J3 dueOnly 只组到期错题：两条 due、不补新题；全暂停后返回 null', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertCustomBook(driver, {
        bookId: 'srs2-book',
        title: '到期专练书',
        questions: [
          { id: 'd-1', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'd-2', type: 'true_false', correctAnswer: true },
          { id: 'd-3', type: 'single_choice', correctOptionIndex: 1 },
          { id: 'd-4', type: 'single_choice', correctOptionIndex: 2 },
          { id: 'd-5', type: 'true_false', correctAnswer: false },
          { id: 'n-1', type: 'single_choice', correctOptionIndex: 0 },
          { id: 'n-2', type: 'single_choice', correctOptionIndex: 1 },
          { id: 'n-3', type: 'true_false', correctAnswer: true },
          { id: 'n-4', type: 'single_choice', correctOptionIndex: 2 },
        ],
      });
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-10',
        limit: 5,
        nowMs: 1000,
      })) as PracticeSession;
      expect(dayD.snapshot.items).toHaveLength(5);
      await answerObjective(driver, dayD, 'd-1', false, '2026-12-10', 2000);
      await answerObjective(driver, dayD, 'd-2', false, '2026-12-10', 3000);
      await answerObjective(driver, dayD, 'd-3', true, '2026-12-10', 4000);
      await answerObjective(driver, dayD, 'd-4', true, '2026-12-10', 5000);
      await answerObjective(driver, dayD, 'd-5', true, '2026-12-10', 6000);

      const dueOnly = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-12',
        forceNew: true,
        dueOnly: true,
        nowMs: 7000,
      })) as PracticeSession;
      expect(dueOnly).not.toBeNull();
      const keys = dueOnly.snapshot.items.map((key) =>
        practiceAnswerKey(key.bookId, key.questionId),
      );
      // 到期日相同 → 按复合键（questionId）字典序：d-1 < d-2。
      expect(keys).toEqual([
        practiceAnswerKey('srs2-book', 'd-1'),
        practiceAnswerKey('srs2-book', 'd-2'),
      ]);
      for (const key of keys) {
        expect(dueOnly.snapshot.sources[key]).toBe('due');
      }

      // 两题都暂停后，今日到期专练为空。
      for (const questionId of ['d-1', 'd-2']) {
        const paused = await setReviewControl(driver, {
          bookId: 'srs2-book',
          questionId,
          action: 'pause',
          localDate: '2026-12-12',
          nowMs: 8000,
        });
        expect(paused.updated).toBe(true);
      }
      const empty = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-12',
        forceNew: true,
        dueOnly: true,
        nowMs: 9000,
      });
      expect(empty).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('J4 暂停：review_control 事件三键 + 表行 + 队列 paused + 不抽题 + 重复幂等', async () => {
    const driver = await openLadderDriver();
    try {
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      await answerObjective(driver, dayD, 'ladder-q', false, '2026-12-10', 2000);
      const dueBefore = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(dueBefore.summary.dueCount).toBe(1);

      const paused = await setReviewControl(driver, {
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'pause',
        localDate: '2026-12-12',
        nowMs: 3000,
      });
      expect(paused.updated).toBe(true);
      expect(paused.state?.status).toBe('paused');
      expect(paused.clientEventId).not.toBeNull();

      const outbox = await outboxRows(driver);
      const controls = outbox.filter((row) => row.event_type === 'review_control');
      expect(controls).toHaveLength(1);
      const payload = JSON.parse(controls[0]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual(['action', 'bookId', 'questionId']);
      expect(reviewControlPayloadSchema.parse(payload)).toEqual({
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'pause',
      });
      const controlRows = await driver.getAll<{ action: string; historical: number }>(
        'SELECT action, historical FROM review_controls',
      );
      expect(controlRows).toEqual([{ action: 'pause', historical: 0 }]);

      const queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      const item = reviewItemOf(queue, 'srs2-book', 'ladder-q');
      expect(item.status).toBe('paused');
      expect(item.isDue).toBe(false);
      expect(queue.summary.pausedCount).toBe(1);
      expect(queue.summary.dueCount).toBe(0);

      const nextRound = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-12',
        forceNew: true,
        nowMs: 4000,
      })) as PracticeSession | null;
      // 全书唯一一道题被暂停 → 题池为空，组卷返回 null（绝不违背暂停意图再抽它）。
      expect(nextRound).toBeNull();

      const beforeAttempts = await countRows(driver, 'quiz_attempts');
      const beforeControls = await countRows(driver, 'review_controls');
      const repeat = await setReviewControl(driver, {
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'pause',
        localDate: '2026-12-12',
        nowMs: 5000,
      });
      expect(repeat.updated).toBe(false);
      expect(repeat.clientEventId).toBeNull();
      expect(await countRows(driver, 'quiz_attempts')).toBe(beforeAttempts);
      expect(await countRows(driver, 'review_controls')).toBe(beforeControls);
    } finally {
      await driver.close();
    }
  });

  it('J5 文件库关库重开：paused 状态与 review_controls 行原样保留', async () => {
    const os = loadNodeOs();
    const fs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-practice-pause-${currentPid()}-${Date.now()}.db`;
    let driver: SqliteDriver | null = null;
    try {
      driver = await openNodeSqliteTestDriver(path);
      await runLocalMigrations(driver);
      await insertCustomBook(driver, {
        bookId: 'srs2-book',
        title: '暂停持久化书',
        questions: [{ id: 'ladder-q', type: 'single_choice', correctOptionIndex: 0 }],
      });
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      await answerObjective(driver, dayD, 'ladder-q', false, '2026-12-10', 2000);
      const paused = await setReviewControl(driver, {
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'pause',
        localDate: '2026-12-12',
        nowMs: 3000,
      });
      expect(paused.updated).toBe(true);
      await driver.close();
      driver = null;

      const revived = await openNodeSqliteTestDriver(path);
      try {
        await runLocalMigrations(revived);
        const queue = await listReviewQueue(revived, { asOfLocalDate: '2026-12-12' });
        expect(reviewItemOf(queue, 'srs2-book', 'ladder-q').status).toBe('paused');
        expect(await countRows(revived, 'review_controls')).toBe(1);
      } finally {
        await revived.close();
      }
    } finally {
      if (driver !== null) {
        await driver.close();
      }
      fs.rmSync(path, { force: true });
      fs.rmSync(`${path}-wal`, { force: true });
      fs.rmSync(`${path}-shm`, { force: true });
    }
  });

  it('J6 恢复：事件 action=resume、回到 active 且重新到期、dueOnly 重新抽到、重复幂等', async () => {
    const driver = await openLadderDriver();
    try {
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      await answerObjective(driver, dayD, 'ladder-q', false, '2026-12-10', 2000);
      await setReviewControl(driver, {
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'pause',
        localDate: '2026-12-12',
        nowMs: 3000,
      });

      const resumed = await setReviewControl(driver, {
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'resume',
        localDate: '2026-12-12',
        nowMs: 4000,
      });
      expect(resumed.updated).toBe(true);
      expect(resumed.state?.status).toBe('active');

      const controls = (await outboxRows(driver)).filter(
        (row) => row.event_type === 'review_control',
      );
      expect(controls).toHaveLength(2);
      const resumePayload = JSON.parse(controls[1]?.payload_json ?? '{}') as Record<
        string,
        unknown
      >;
      expect(reviewControlPayloadSchema.parse(resumePayload)).toEqual({
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'resume',
      });

      const queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      const item = reviewItemOf(queue, 'srs2-book', 'ladder-q');
      expect(item.status).toBe('active');
      expect(item.isDue).toBe(true);

      const dueOnly = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-12',
        forceNew: true,
        dueOnly: true,
        nowMs: 5000,
      })) as PracticeSession;
      expect(dueOnly).not.toBeNull();
      expect(
        dueOnly.snapshot.items.map((key) => practiceAnswerKey(key.bookId, key.questionId)),
      ).toContain(practiceAnswerKey('srs2-book', 'ladder-q'));

      const repeat = await setReviewControl(driver, {
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'resume',
        localDate: '2026-12-12',
        nowMs: 6000,
      });
      expect(repeat.updated).toBe(false);
      expect(repeat.clientEventId).toBeNull();
      expect(
        (await outboxRows(driver)).filter((row) => row.event_type === 'review_control'),
      ).toHaveLength(2);
    } finally {
      await driver.close();
    }
  });

  it('J7 已掌握题不可暂停：updated=false、状态保留 mastered、零新事件', async () => {
    const driver = await openLadderDriver();
    try {
      // 快速推进到 mastered：答错入队，随后四轮答对。
      const dates = ['2026-12-10', '2026-12-12', '2026-12-16', '2026-12-23', '2027-01-06'];
      for (let index = 0; index < dates.length; index += 1) {
        const localDate = dates[index] as string;
        const session = (await loadOrStartPracticeSession(driver, {
          scopeBookId: 'srs2-book',
          localDate,
          forceNew: true,
          nowMs: 1000 + index * 1000,
        })) as PracticeSession;
        await answerObjective(
          driver,
          session,
          'ladder-q',
          index > 0,
          localDate,
          1500 + index * 1000,
        );
      }
      const queue = await listReviewQueue(driver, {
        asOfLocalDate: '2027-01-06',
        includeMastered: true,
      });
      expect(reviewItemOf(queue, 'srs2-book', 'ladder-q').status).toBe('mastered');

      const pause = await setReviewControl(driver, {
        bookId: 'srs2-book',
        questionId: 'ladder-q',
        action: 'pause',
        localDate: '2027-01-06',
        nowMs: 9000,
      });
      expect(pause.updated).toBe(false);
      expect(pause.state?.status).toBe('mastered');
      expect(pause.clientEventId).toBeNull();
      expect(await countRows(driver, 'review_controls')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('J8 stale 标记：questions.stale=1 → 队列 stale=true；置 0 复原', async () => {
    const driver = await openLadderDriver();
    try {
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      await answerObjective(driver, dayD, 'ladder-q', false, '2026-12-10', 2000);

      await driver.run(
        "UPDATE questions SET stale = 1 WHERE book_id = 'srs2-book' AND id = 'ladder-q'",
      );
      let queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(reviewItemOf(queue, 'srs2-book', 'ladder-q').stale).toBe(true);

      await driver.run(
        "UPDATE questions SET stale = 0 WHERE book_id = 'srs2-book' AND id = 'ladder-q'",
      );
      queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(reviewItemOf(queue, 'srs2-book', 'ladder-q').stale).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('J9 已归档题 / 已归档书不出现在队列，汇总同步减少', async () => {
    const driver = await openLadderDriver();
    try {
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'srs2-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      await answerObjective(driver, dayD, 'ladder-q', false, '2026-12-10', 2000);
      // 2026-12-11 = 作答日 + 1，尚未到期 → scheduled。
      expect(
        (await listReviewQueue(driver, { asOfLocalDate: '2026-12-11' })).summary
          .scheduledCount,
      ).toBe(1);

      await driver.run(
        "UPDATE questions SET archived = 1 WHERE book_id = 'srs2-book' AND id = 'ladder-q'",
      );
      let queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-11' });
      expect(queue.items).toEqual([]);
      expect(queue.summary.scheduledCount).toBe(0);

      await driver.run(
        "UPDATE questions SET archived = 0 WHERE book_id = 'srs2-book' AND id = 'ladder-q'",
      );
      await driver.run("UPDATE books SET archived = 1 WHERE id = 'srs2-book'");
      queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-11' });
      expect(queue.items).toEqual([]);
      expect(queue.summary).toEqual({
        dueCount: 0,
        scheduledCount: 0,
        pausedCount: 0,
        masteredCount: 0,
      });
    } finally {
      await driver.close();
    }
  });

  it('J10 「需复习」自评确实入队，并在 D+2 被 dueOnly 抽到（双轨闭环）', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      const needsReview = await submitSubjectiveAttempt(driver, {
        sessionId: dayD.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-norubric',
        userAnswerText: '只记得一半，说不太清。',
        localDate: '2026-12-10',
        nowMs: 2000,
        grade: { mode: 'self', selfRatedMastered: false },
      });
      expect(needsReview.answer.isCorrect).toBe(false);

      const scheduled = await listReviewQueue(driver, { asOfLocalDate: '2026-12-11' });
      const item = reviewItemOf(scheduled, 'subj-book', 'sub-norubric');
      expect(item.stage).toBe(0);
      expect(item.nextReviewDate).toBe('2026-12-12');
      expect(item.status).toBe('active');

      const dueRound = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        forceNew: true,
        dueOnly: true,
        nowMs: 3000,
      })) as PracticeSession;
      expect(dueRound).not.toBeNull();
      const dueKey = practiceAnswerKey('subj-book', 'sub-norubric');
      expect(dueRound.snapshot.items.map((key) => practiceAnswerKey(key.bookId, key.questionId)))
        .toEqual([dueKey]);
      expect(dueRound.snapshot.sources[dueKey]).toBe('due');
      // 到期专练抽到的仍是主观题，且参考答案 / 兜底细则完整可用。
      expect(itemOf(dueRound, 'subj-book', 'sub-norubric').rubric.length).toBeGreaterThanOrEqual(1);
    } finally {
      await driver.close();
    }
  });

  it('J11 复现「需复习」入口：自评后错题队列 paused / resume 全链路可恢复', async () => {
    const driver = await openEmptyDriver();
    try {
      await insertSubjectiveBook(driver);
      const dayD = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-10',
        nowMs: 1000,
      })) as PracticeSession;
      await submitSubjectiveAttempt(driver, {
        sessionId: dayD.snapshot.sessionId,
        bookId: 'subj-book',
        questionId: 'sub-empty-rubric',
        userAnswerText: '自评需复习的作答。',
        localDate: '2026-12-10',
        nowMs: 2000,
        grade: { mode: 'self', selfRatedMastered: false },
      });

      const paused = await setReviewControl(driver, {
        bookId: 'subj-book',
        questionId: 'sub-empty-rubric',
        action: 'pause',
        localDate: '2026-12-12',
        nowMs: 3000,
      });
      expect(paused.updated).toBe(true);
      let queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(reviewItemOf(queue, 'subj-book', 'sub-empty-rubric').status).toBe('paused');
      expect(queue.summary.pausedCount).toBe(1);

      const dueWhenPaused = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        forceNew: true,
        dueOnly: true,
        nowMs: 4000,
      });
      expect(dueWhenPaused).toBeNull();

      const resumed = await setReviewControl(driver, {
        bookId: 'subj-book',
        questionId: 'sub-empty-rubric',
        action: 'resume',
        localDate: '2026-12-12',
        nowMs: 5000,
      });
      expect(resumed.updated).toBe(true);
      queue = await listReviewQueue(driver, { asOfLocalDate: '2026-12-12' });
      expect(reviewItemOf(queue, 'subj-book', 'sub-empty-rubric').isDue).toBe(true);
      const dueAfterResume = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'subj-book',
        localDate: '2026-12-12',
        forceNew: true,
        dueOnly: true,
        nowMs: 6000,
      })) as PracticeSession;
      expect(dueAfterResume).not.toBeNull();
      expect(
        dueAfterResume.snapshot.items.map((key) =>
          practiceAnswerKey(key.bookId, key.questionId),
        ),
      ).toContain(practiceAnswerKey('subj-book', 'sub-empty-rubric'));
    } finally {
      await driver.close();
    }
  });
});
