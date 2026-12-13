/**
 * 训练场持久化服务层（VAN-244）。
 *
 * 三块能力，全部只面向 `SqliteDriver`，`expo-sqlite` 与 Node `node:sqlite` 同构：
 * 1. 知识卡组读取 + 单调进度推进（`unseen < viewed < understood`）：
 *    只有状态严格提升时才在单笔事务内同时 upsert `card_progress` 并入队
 *    `card_progress` 事件；重复翻面 / 重复点击绝不降级、绝不重复发事件。
 * 2. 5 题微练组卷（到期错题 → 未练新题 → 其余温习）+ 断点续练会话：
 *    会话快照存 `app_meta.practice_active_session`，与每题作答同事务落盘，
 *    强杀重启后题序、游标、已答记录 100% 原样恢复。
 * 3. 客观 / 判断题本地即时判分：单笔 `executeAtomicSyncWrite` 内完成
 *    「入队 quiz_attempt → 插入 quiz_attempts → 更新会话快照」三件事。
 *
 * 跨书隔离铁律：`@glint/core` 的 SRS 重放以字符串 `questionId` 为键，不同书包
 * 可能存在同名题号。本文件在重放时一律使用 `` `${book_id}\u0000${question_id}` ``
 * 复合键，重放后再拆回 `(bookId, questionId)`；写 SQLite 与同步事件时仍传原始
 * 独立字段，绝不把复合键写进任何业务列。
 *
 * 平台无关：零 React、零原生 API、零 Node 专属模块。
 */
import {
  getDueReviewItems,
  mergeCardProgress,
  replayReviewItems,
  type CardProgressStatus,
  type QuizAttemptReplayPayload,
  type ReviewItemState,
  type ReviewReplayEvent,
} from '@glint/core';

import { APP_META_KEYS, readAppMeta, writeAppMeta } from './app-meta';
import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import type { LibraryBookKind } from './library-store';
import { executeAtomicSyncWrite, generateUuidV4 } from './outbox';
import {
  practiceAnswerKey,
  type PracticeCardItem,
  type PracticeEvidenceAnchor,
  type PracticeQuestionItem,
  type PracticeQuestionKey,
  type PracticeQuestionSource,
  type PracticeSession,
  type PracticeSessionAnswer,
  type PracticeSessionSnapshot,
  type PracticeSessionSummary,
  type PracticeSubmitResult,
} from '../practice/types';

/** 默认每轮微练题数。 */
export const DEFAULT_PRACTICE_LIMIT = 5;

/** 复合键分隔符：不可能出现在正常 id 里，重放后可按首处分隔符拆回。 */
const COMPOSITE_SEPARATOR = '\u0000';

/** 判断题的固定两项文案（UI 与写库口径共用）。 */
export const TRUE_FALSE_OPTIONS = ['正确', '错误'] as const;

/** 组合跨书唯一键（仅用于 SRS 重放与本地会话记录，绝不写库）。 */
function compositeKey(bookId: string, questionId: string): string {
  return `${bookId}${COMPOSITE_SEPARATOR}${questionId}`;
}

/** 复合键是否可安全构造（id 内不得含分隔符）。 */
function isComposableId(value: string): boolean {
  return value.length > 0 && !value.includes(COMPOSITE_SEPARATOR);
}

/* ------------------------------------------------------------------ */
/* SQLite 行类型                                                       */
/* ------------------------------------------------------------------ */

interface PracticeCardRow {
  readonly book_id: string;
  readonly book_title: string;
  readonly book_author: string;
  readonly book_kind: string;
  readonly book_updated_at_ms: number;
  readonly card_id: string;
  readonly sort_order: number;
  readonly title: string;
  readonly front_trigger: string;
  readonly back_insight: string;
  readonly common_pitfall: string | null;
  readonly action_step: string | null;
  readonly chapter_index: number | null;
  readonly evidence_quote: string | null;
  readonly evidence_chapter_index: number | null;
  readonly evidence_paragraph_index: number | null;
  readonly aligned_chapter_index: number | null;
  readonly aligned_paragraph_index: number | null;
  readonly related_question_ids_json: string;
  readonly progress_status: string | null;
}

interface ChapterWindowRow {
  readonly book_id: string;
  readonly chapter_index: number;
  readonly paragraph_count: number;
}

interface QuestionRow {
  readonly book_id: string;
  readonly book_title: string;
  readonly id: string;
  readonly sort_order: number;
  readonly type: string;
  readonly prompt: string;
  readonly options_json: string | null;
  readonly correct_option_index: number | null;
  readonly correct_boolean: number | null;
  readonly explanation: string;
  readonly evidence_quote: string;
  readonly chapter_index: number | null;
  readonly evidence_chapter_index: number | null;
  readonly evidence_paragraph_index: number | null;
  readonly aligned_chapter_index: number | null;
  readonly aligned_paragraph_index: number | null;
  readonly stale: number;
  readonly book_kind: string;
  readonly book_updated_at_ms: number;
  readonly alignment_status: string;
}

interface AttemptReplayRow {
  readonly client_event_id: string;
  readonly local_seq: number;
  readonly server_seq: number | null;
  readonly book_id: string;
  readonly question_id: string;
  readonly question_type: string;
  readonly status: string;
  readonly is_correct: number | null;
  readonly ai_score: number | null;
  readonly self_rated_mastered: number;
  readonly answered_local_date: string;
}

interface ReviewControlReplayRow {
  readonly client_event_id: string;
  readonly local_seq: number;
  readonly server_seq: number | null;
  readonly book_id: string;
  readonly question_id: string;
  readonly action: string;
  readonly local_date: string;
}

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

/** `YYYY-MM-DD` 形状 + 公历存在性（脏快照直接丢弃，绝不整页崩）。 */
function isIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

function isBookKind(value: string): value is LibraryBookKind {
  return value === 'literary' || value === 'methodology';
}

function isCardProgressStatus(value: string | null): value is CardProgressStatus {
  return value === 'unseen' || value === 'viewed' || value === 'understood';
}

/** 客观 / 判断题（本单可练题型）。 */
function isObjectiveQuestionType(value: string): value is 'single_choice' | 'true_false' {
  return value === 'single_choice' || value === 'true_false';
}

/** 解析 JSON 字符串数组；脏值一律回空数组。 */
function parseStringArray(raw: string | null): string[] {
  if (raw === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const result: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.length > 0) {
        result.push(entry);
      }
    }
    return result;
  } catch {
    return [];
  }
}

/** 解析选项数组（只保留非空字符串）。 */
function parseOptions(raw: string | null): string[] {
  return parseStringArray(raw);
}

/** 读取活跃章节窗口：bookId → (chapterIndex → paragraphCount)。 */
async function readChapterWindows(
  executor: SqliteTransactionExecutor,
): Promise<Map<string, Map<number, number>>> {
  const rows = await executor.getAll<ChapterWindowRow>(
    'SELECT book_id, chapter_index, paragraph_count FROM chapters WHERE archived = 0',
  );
  const windows = new Map<string, Map<number, number>>();
  for (const row of rows) {
    let chapters = windows.get(row.book_id);
    if (chapters === undefined) {
      chapters = new Map<number, number>();
      windows.set(row.book_id, chapters);
    }
    chapters.set(row.chapter_index, Math.max(0, Math.floor(row.paragraph_count)));
  }
  return windows;
}

/**
 * 解析「原书依据」落点：章节必须真实存在且段落索引在范围内，否则 null。
 *
 * 落点优先级与题包存储口径一致：
 * `aligned_*` → `evidence_*` → 卡 / 题的 `chapter_index`（段落缺省 0）。
 */
function resolveEvidenceAnchor(input: {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapterWindows: ReadonlyMap<string, ReadonlyMap<number, number>>;
  readonly chapterIndex: number | null;
  readonly evidenceChapterIndex: number | null;
  readonly evidenceParagraphIndex: number | null;
  readonly alignedChapterIndex: number | null;
  readonly alignedParagraphIndex: number | null;
  readonly quote: string;
}): PracticeEvidenceAnchor | null {
  const quote = input.quote.trim();
  if (quote.length === 0) {
    return null;
  }
  const chapters = input.chapterWindows.get(input.bookId);
  if (chapters === undefined || chapters.size === 0) {
    return null;
  }
  const chapterIndex =
    input.alignedChapterIndex ?? input.evidenceChapterIndex ?? input.chapterIndex;
  if (chapterIndex === null || !Number.isInteger(chapterIndex)) {
    return null;
  }
  const paragraphCount = chapters.get(chapterIndex);
  if (paragraphCount === undefined || paragraphCount <= 0) {
    return null;
  }
  const paragraphIndex =
    input.alignedParagraphIndex ?? input.evidenceParagraphIndex ?? 0;
  if (
    !Number.isInteger(paragraphIndex) ||
    paragraphIndex < 0 ||
    paragraphIndex >= paragraphCount
  ) {
    return null;
  }
  return {
    bookId: input.bookId,
    bookTitle: input.bookTitle,
    chapterIndex,
    paragraphIndex,
    quote,
  };
}

/* ------------------------------------------------------------------ */
/* 知识卡组：读取 + 单调进度推进                                        */
/* ------------------------------------------------------------------ */

/** `listPracticeCards` 选项。 */
export interface PracticeCardListOptions {
  /** null / 省略 = 全部藏书；否则只看这一本。 */
  readonly bookId?: string | null;
}

/** 知识卡范围摘要（作用域 Chip 行使用）。 */
export interface PracticeScopeBook {
  readonly bookId: string;
  readonly title: string;
  readonly cardCount: number;
  readonly questionCount: number;
}

/** 列出有知识卡或客观题的活跃书目（按最近更新倒序）。 */
export async function listPracticeScopeBooks(
  driver: SqliteDriver,
): Promise<PracticeScopeBook[]> {
  const rows = await driver.getAll<{
    id: string;
    title: string;
    updated_at_ms: number;
    card_count: number;
    question_count: number;
  }>(
    `SELECT b.id, b.title, b.updated_at_ms,
            (SELECT COUNT(*) FROM knowledge_cards kc
              WHERE kc.book_id = b.id AND kc.archived = 0) AS card_count,
            (SELECT COUNT(*) FROM questions q
              WHERE q.book_id = b.id AND q.archived = 0
                AND q.type IN ('single_choice', 'true_false')
                AND q.alignment_status != 'unmatched') AS question_count
       FROM books b
      WHERE b.archived = 0
      ORDER BY b.updated_at_ms DESC, b.imported_at_ms DESC, b.id ASC`,
  );
  const books: PracticeScopeBook[] = [];
  for (const row of rows) {
    const cardCount = Math.max(0, Math.floor(row.card_count));
    const questionCount = Math.max(0, Math.floor(row.question_count));
    if (cardCount === 0 && questionCount === 0) {
      continue;
    }
    books.push({ bookId: row.id, title: row.title, cardCount, questionCount });
  }
  return books;
}

/**
 * 读取训练场知识卡组（真实 SQLite，含进度与关联客观题）。
 *
 * 查询条件：活跃书 + 活跃卡；按「书最近更新 DESC → 卡 sort_order ASC」排序。
 * 关联题只计入当前仍可练的客观 / 判断题（活跃、未失配），保持卡内声明顺序。
 */
export async function listPracticeCards(
  driver: SqliteDriver,
  options: PracticeCardListOptions = {},
): Promise<PracticeCardItem[]> {
  const bookId = options.bookId?.trim() ?? '';
  const scoped = bookId.length > 0;
  const params: readonly string[] = scoped ? [bookId] : [];
  const cards = await driver.getAll<PracticeCardRow>(
    `SELECT kc.book_id, b.title AS book_title, b.author AS book_author, b.kind AS book_kind,
            b.updated_at_ms AS book_updated_at_ms,
            kc.id AS card_id, kc.sort_order, kc.title, kc.front_trigger, kc.back_insight,
            kc.common_pitfall, kc.action_step, kc.chapter_index, kc.evidence_quote,
            kc.evidence_chapter_index, kc.evidence_paragraph_index,
            kc.aligned_chapter_index, kc.aligned_paragraph_index,
            kc.related_question_ids_json, cp.status AS progress_status
       FROM knowledge_cards kc
       JOIN books b ON b.id = kc.book_id AND b.archived = 0
       LEFT JOIN card_progress cp ON cp.book_id = kc.book_id AND cp.card_id = kc.id
      WHERE kc.archived = 0${scoped ? ' AND kc.book_id = ?' : ''}
      ORDER BY b.updated_at_ms DESC, kc.sort_order ASC, kc.book_id ASC, kc.id ASC`,
    params,
  );
  if (cards.length === 0) {
    return [];
  }
  const chapterWindows = await readChapterWindows(driver);
  const practiceable = await driver.getAll<{ book_id: string; id: string }>(
    `SELECT q.book_id, q.id FROM questions q
       JOIN books b ON b.id = q.book_id AND b.archived = 0
      WHERE q.archived = 0
        AND q.type IN ('single_choice', 'true_false')
        AND q.alignment_status != 'unmatched'${
          scoped ? ' AND q.book_id = ?' : ''
        }`,
    params,
  );
  const practiceableByBook = new Map<string, Set<string>>();
  for (const row of practiceable) {
    let set = practiceableByBook.get(row.book_id);
    if (set === undefined) {
      set = new Set<string>();
      practiceableByBook.set(row.book_id, set);
    }
    set.add(row.id);
  }

  const items: PracticeCardItem[] = [];
  for (const row of cards) {
    const allowed = practiceableByBook.get(row.book_id) ?? new Set<string>();
    const relatedIds: string[] = [];
    const relatedQuestions: PracticeQuestionKey[] = [];
    for (const questionId of parseStringArray(row.related_question_ids_json)) {
      if (!allowed.has(questionId) || relatedIds.includes(questionId)) {
        continue;
      }
      relatedIds.push(questionId);
      relatedQuestions.push({ bookId: row.book_id, questionId });
    }
    const evidence = resolveEvidenceAnchor({
      bookId: row.book_id,
      bookTitle: row.book_title,
      chapterWindows,
      chapterIndex: row.chapter_index,
      evidenceChapterIndex: row.evidence_chapter_index,
      evidenceParagraphIndex: row.evidence_paragraph_index,
      alignedChapterIndex: row.aligned_chapter_index,
      alignedParagraphIndex: row.aligned_paragraph_index,
      quote:
        row.evidence_quote !== null && row.evidence_quote.trim().length > 0
          ? row.evidence_quote
          : row.front_trigger,
    });
    items.push({
      bookId: row.book_id,
      bookTitle: row.book_title,
      bookAuthor: row.book_author,
      bookKind: isBookKind(row.book_kind) ? row.book_kind : 'methodology',
      cardId: row.card_id,
      sortOrder: row.sort_order,
      title: row.title,
      frontTrigger: row.front_trigger,
      backInsight: row.back_insight,
      commonPitfall:
        row.common_pitfall !== null && row.common_pitfall.trim().length > 0
          ? row.common_pitfall
          : null,
      actionStep:
        row.action_step !== null && row.action_step.trim().length > 0
          ? row.action_step
          : null,
      status: isCardProgressStatus(row.progress_status) ? row.progress_status : 'unseen',
      relatedObjectiveQuestionIds: relatedIds,
      relatedQuestions,
      evidence,
    });
  }
  return items;
}

/** `advanceCardProgress` 入参。 */
export interface AdvanceCardProgressInput {
  readonly bookId: string;
  readonly cardId: string;
  /** 只允许正向推进目标：`viewed` / `understood`。 */
  readonly status: 'viewed' | 'understood';
  readonly localDate: string;
  readonly nowMs?: number;
}

/** `advanceCardProgress` 结果。 */
export interface AdvanceCardProgressResult {
  readonly status: CardProgressStatus;
  /** true = 本次确实提升了状态并产生了新的同步事件。 */
  readonly updated: boolean;
  readonly clientEventId: string | null;
  readonly localSeq: number | null;
}

/**
 * 单调推进知识卡进度。
 *
 * 复用 `@glint/core` 的 `mergeCardProgress` 计算目标状态；状态未提升直接幂等
 * 返回（不写库、不发事件）。仅当严格提升时才开单笔事务同时写
 * `card_progress` 与入队 `card_progress` 事件。
 */
export async function advanceCardProgress(
  driver: SqliteDriver,
  input: AdvanceCardProgressInput,
): Promise<AdvanceCardProgressResult> {
  const bookId = input.bookId.trim();
  const cardId = input.cardId.trim();
  if (bookId.length === 0 || cardId.length === 0) {
    throw new Error('advanceCardProgress：bookId / cardId 不能为空');
  }
  if (!isIsoCalendarDate(input.localDate)) {
    throw new Error(`advanceCardProgress：localDate 非法 ${JSON.stringify(input.localDate)}`);
  }

  const readCurrent = async (
    executor: SqliteTransactionExecutor,
  ): Promise<CardProgressStatus> => {
    const row = await executor.getFirst<{ status: string }>(
      'SELECT status FROM card_progress WHERE book_id = ? AND card_id = ?',
      [bookId, cardId],
    );
    return row !== null && isCardProgressStatus(row.status) ? row.status : 'unseen';
  };

  const current = await readCurrent(driver);
  const target = mergeCardProgress(
    { cardId, status: current },
    { cardId, status: input.status },
  );
  if (target.status === current) {
    return { status: current, updated: false, clientEventId: null, localSeq: null };
  }

  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      // 事务内二次确认，避免并发调用把同一状态重复写两遍。
      const latest = await readCurrent(tx);
      const next = mergeCardProgress(
        { cardId, status: latest },
        { cardId, status: input.status },
      );
      if (next.status === latest) {
        return {
          status: latest,
          updated: false,
          clientEventId: null,
          localSeq: null,
        };
      }
      const { event, localSeq } = await enqueueSyncEvent({
        type: 'card_progress',
        localDate: input.localDate,
        payload: { bookId, cardId, status: next.status },
      });
      await tx.run(
        `INSERT INTO card_progress (book_id, card_id, status, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(book_id, card_id) DO UPDATE SET
           status = excluded.status,
           updated_at_ms = excluded.updated_at_ms`,
        [bookId, cardId, next.status, nowMs],
      );
      return {
        status: next.status,
        updated: true,
        clientEventId: event.clientEventId,
        localSeq,
      };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 复习重放（跨书复合键隔离）                                          */
/* ------------------------------------------------------------------ */

function attemptPayloadOf(
  row: AttemptReplayRow,
  compositeQuestionId: string,
): QuizAttemptReplayPayload | null {
  const type = row.question_type;
  const status = row.status;
  if (
    type !== 'single_choice' &&
    type !== 'true_false' &&
    type !== 'subjective'
  ) {
    return null;
  }
  if (status !== 'graded' && status !== 'insufficient_evidence') {
    return null;
  }
  return {
    questionId: compositeQuestionId,
    questionType: type,
    status,
    isCorrect: row.is_correct === null ? null : row.is_correct === 1,
    aiScore: typeof row.ai_score === 'number' ? row.ai_score : null,
    selfRatedMastered: row.self_rated_mastered === 1,
  };
}

/** 读取全库答题 / 复习控制，重放为「复合键 → 复习状态」。 */
interface AttemptHistory {
  readonly states: ReadonlyMap<string, ReviewItemState>;
  readonly attemptedKeys: ReadonlySet<string>;
  readonly lastAttemptSeq: ReadonlyMap<string, number>;
}

async function readAttemptHistory(executor: SqliteTransactionExecutor): Promise<AttemptHistory> {
  const attempts = await executor.getAll<AttemptReplayRow>(
    `SELECT client_event_id, local_seq, server_seq, book_id, question_id, question_type,
            status, is_correct, ai_score, self_rated_mastered, answered_local_date
       FROM quiz_attempts
      ORDER BY local_seq ASC`,
  );
  const controls = await executor.getAll<ReviewControlReplayRow>(
    `SELECT client_event_id, local_seq, server_seq, book_id, question_id, action, local_date
       FROM review_controls
      ORDER BY local_seq ASC`,
  );
  const events: ReviewReplayEvent[] = [];
  const attemptedKeys = new Set<string>();
  const lastAttemptSeq = new Map<string, number>();
  for (const row of attempts) {
    if (!isComposableId(row.book_id) || !isComposableId(row.question_id)) {
      continue;
    }
    if (!isIsoCalendarDate(row.answered_local_date)) {
      continue;
    }
    const key = compositeKey(row.book_id, row.question_id);
    attemptedKeys.add(key);
    const previous = lastAttemptSeq.get(key);
    if (previous === undefined || row.local_seq > previous) {
      lastAttemptSeq.set(key, row.local_seq);
    }
    const payload = attemptPayloadOf(row, key);
    if (payload === null) {
      continue;
    }
    events.push({
      type: 'quiz_attempt',
      clientEventId: row.client_event_id,
      serverSeq: row.server_seq,
      localSeq: row.local_seq,
      localDate: row.answered_local_date,
      payload,
    });
  }
  for (const row of controls) {
    if (!isComposableId(row.book_id) || !isComposableId(row.question_id)) {
      continue;
    }
    if (row.action !== 'pause' && row.action !== 'resume') {
      continue;
    }
    if (!isIsoCalendarDate(row.local_date)) {
      continue;
    }
    events.push({
      type: 'review_control',
      clientEventId: row.client_event_id,
      serverSeq: row.server_seq,
      localSeq: row.local_seq,
      localDate: row.local_date,
      payload: {
        questionId: compositeKey(row.book_id, row.question_id),
        action: row.action,
      },
    });
  }
  const states = new Map<string, ReviewItemState>();
  for (const state of replayReviewItems(events)) {
    states.set(state.questionId, state);
  }
  return { states, attemptedKeys, lastAttemptSeq };
}

/** 只针对单题读取历史（提交判分时判断是否「新入错题」）。 */
async function readSingleAttemptHistory(
  executor: SqliteTransactionExecutor,
  bookId: string,
  questionId: string,
): Promise<{ readonly existed: boolean; readonly wrongBefore: boolean }> {
  const attempts = await executor.getAll<AttemptReplayRow>(
    `SELECT client_event_id, local_seq, server_seq, book_id, question_id, question_type,
            status, is_correct, ai_score, self_rated_mastered, answered_local_date
       FROM quiz_attempts
      WHERE book_id = ? AND question_id = ?
      ORDER BY local_seq ASC`,
    [bookId, questionId],
  );
  if (attempts.length === 0) {
    return { existed: false, wrongBefore: false };
  }
  const key = compositeKey(bookId, questionId);
  const events: ReviewReplayEvent[] = [];
  for (const row of attempts) {
    if (!isIsoCalendarDate(row.answered_local_date)) {
      continue;
    }
    const payload = attemptPayloadOf(row, key);
    if (payload === null) {
      continue;
    }
    events.push({
      type: 'quiz_attempt',
      clientEventId: row.client_event_id,
      serverSeq: row.server_seq,
      localSeq: row.local_seq,
      localDate: row.answered_local_date,
      payload,
    });
  }
  const states = replayReviewItems(events);
  return { existed: true, wrongBefore: states.length > 0 };
}

/* ------------------------------------------------------------------ */
/* 微练组卷                                                            */
/* ------------------------------------------------------------------ */

interface PoolQuestion {
  readonly key: PracticeQuestionKey;
  readonly composite: string;
  readonly row: QuestionRow;
}

/** 读取可练题池（活跃书 / 活跃题 / 客观判断题 / 未失配）。 */
async function readPracticePool(
  executor: SqliteTransactionExecutor,
  scopeBookId: string | null,
): Promise<PoolQuestion[]> {
  const scoped = scopeBookId !== null;
  const params: readonly string[] = scoped ? [scopeBookId] : [];
  const rows = await executor.getAll<QuestionRow>(
    `SELECT q.book_id, b.title AS book_title, q.id, q.sort_order, q.type, q.prompt,
            q.options_json, q.correct_option_index, q.correct_boolean, q.explanation,
            q.evidence_quote, q.chapter_index, q.evidence_chapter_index,
            q.evidence_paragraph_index, q.aligned_chapter_index, q.aligned_paragraph_index,
            q.stale, b.kind AS book_kind, b.updated_at_ms AS book_updated_at_ms,
            q.alignment_status
       FROM questions q
       JOIN books b ON b.id = q.book_id AND b.archived = 0
      WHERE q.archived = 0
        AND q.type IN ('single_choice', 'true_false')
        AND q.alignment_status != 'unmatched'${scoped ? ' AND q.book_id = ?' : ''}
      ORDER BY b.updated_at_ms DESC, q.sort_order ASC, q.book_id ASC, q.id ASC`,
    params,
  );
  const pool: PoolQuestion[] = [];
  for (const row of rows) {
    if (!isObjectiveQuestionType(row.type)) {
      continue;
    }
    if (!isComposableId(row.book_id) || !isComposableId(row.id)) {
      continue;
    }
    if (!isGradeableRow(row)) {
      continue;
    }
    pool.push({
      key: { bookId: row.book_id, questionId: row.id },
      composite: compositeKey(row.book_id, row.id),
      row,
    });
  }
  return pool;
}

/** 组卷候选来源标记（内部用）。 */
interface ComposeResult {
  readonly picked: readonly { readonly item: PoolQuestion; readonly source: PracticeQuestionSource }[];
}

/**
 * 该题数据是否足以本地判分（与 `toPracticeQuestionItem` 的校验口径一致）。
 *
 * 组卷阶段就过滤掉不可判分的题：否则会把「必然判分失败」的题写进会话快照，
 * 用户点进去只会看到一个永远无法提交的题。
 */
function isGradeableRow(row: QuestionRow): boolean {
  if (row.type === 'single_choice') {
    const options = parseOptions(row.options_json);
    const correctOptionIndex = row.correct_option_index;
    return (
      options.length > 0 &&
      correctOptionIndex !== null &&
      Number.isInteger(correctOptionIndex) &&
      correctOptionIndex >= 0 &&
      correctOptionIndex < options.length
    );
  }
  return row.type === 'true_false' && (row.correct_boolean === 0 || row.correct_boolean === 1);
}

/**
 * 智能 5 题组卷：
 * 1. `seedQuestions`（知识卡关联题）最优先；
 * 2. 今日及之前到期的活跃错题（按到期日升序）；
 * 3. 从未作答过的新题（按 sort_order）；
 * 4. 其余非暂停活跃错题 / 已练题温习补齐。
 */
async function composePracticeSession(
  executor: SqliteTransactionExecutor,
  input: {
    readonly scopeBookId: string | null;
    readonly localDate: string;
    readonly seedQuestions: readonly PracticeQuestionKey[];
    readonly limit: number;
  },
): Promise<ComposeResult> {
  const pool = await readPracticePool(executor, input.scopeBookId);
  if (pool.length === 0) {
    return { picked: [] };
  }
  const byComposite = new Map<string, PoolQuestion>();
  const poolOrder = new Map<string, number>();
  for (let index = 0; index < pool.length; index += 1) {
    const entry = pool[index];
    if (entry === undefined) {
      continue;
    }
    byComposite.set(entry.composite, entry);
    poolOrder.set(entry.composite, index);
  }
  const history = await readAttemptHistory(executor);
  const dueItems = getDueReviewItems([...history.states.values()], input.localDate);
  const dueKeys: string[] = [];
  const extraActiveKeys: { readonly key: string; readonly date: string }[] = [];
  // 用户显式暂停的题：既不当到期错题，也不当温习补位。
  const pausedKeys = new Set<string>();
  for (const state of history.states.values()) {
    if (state.status === 'paused') {
      pausedKeys.add(state.questionId);
    }
  }
  for (const item of dueItems) {
    if (byComposite.has(item.questionId) && !pausedKeys.has(item.questionId)) {
      dueKeys.push(item.questionId);
    }
  }
  for (const state of history.states.values()) {
    if (!byComposite.has(state.questionId) || state.status !== 'active') {
      continue;
    }
    if (pausedKeys.has(state.questionId)) {
      continue;
    }
    if (state.nextReviewDate !== null && state.nextReviewDate > input.localDate) {
      extraActiveKeys.push({ key: state.questionId, date: state.nextReviewDate });
    }
  }
  extraActiveKeys.sort((a, b) => {
    if (a.date !== b.date) {
      return a.date < b.date ? -1 : 1;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  const picked: { item: PoolQuestion; source: PracticeQuestionSource }[] = [];
  const chosen = new Set<string>();
  const limit = Math.max(1, Math.floor(input.limit));

  const push = (composite: string, source: PracticeQuestionSource): void => {
    if (picked.length >= limit || chosen.has(composite)) {
      return;
    }
    const item = byComposite.get(composite);
    if (item === undefined) {
      return;
    }
    chosen.add(composite);
    picked.push({ item, source });
  };

  // 1) 知识卡关联题：保持调用方声明的顺序。
  for (const seed of input.seedQuestions) {
    if (!isComposableId(seed.bookId) || !isComposableId(seed.questionId)) {
      continue;
    }
    push(compositeKey(seed.bookId, seed.questionId), 'seed');
  }
  // 2) 到期错题：`getDueReviewItems` 已按到期日 + 复合键升序。
  for (const key of dueKeys) {
    push(key, 'due');
  }
  // 3) 从未作答过的新题：题池顺序即 sort_order 口径。
  for (const entry of pool) {
    if (picked.length >= limit) {
      break;
    }
    if (history.attemptedKeys.has(entry.composite)) {
      continue;
    }
    push(entry.composite, 'new');
  }
  // 4a) 未到期的非暂停活跃错题：按下次复习日升序。
  for (const entry of extraActiveKeys) {
    if (picked.length >= limit) {
      break;
    }
    push(entry.key, 'extra');
  }
  const selectedKeys = new Set<string>([...chosen]);
  // 4b) 其余已练题温习：最近练过的优先，其次题池顺序。
  //     显式排除 `review_control` 暂停的题：暂停是用户意图，温习也不得违背。
  const practicedRest = pool
    .filter(
      (entry) =>
        history.attemptedKeys.has(entry.composite) &&
        !selectedKeys.has(entry.composite) &&
        !pausedKeys.has(entry.composite),
    )
    .sort((a, b) => {
      const seqA = history.lastAttemptSeq.get(a.composite) ?? -1;
      const seqB = history.lastAttemptSeq.get(b.composite) ?? -1;
      if (seqA !== seqB) {
        return seqB - seqA;
      }
      return (poolOrder.get(a.composite) ?? 0) - (poolOrder.get(b.composite) ?? 0);
    });
  for (const entry of practicedRest) {
    if (picked.length >= limit) {
      break;
    }
    push(entry.composite, 'extra');
  }
  return { picked };
}

/* ------------------------------------------------------------------ */
/* 会话快照持久化                                                       */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSourceValue(value: unknown): value is PracticeQuestionSource {
  return value === 'seed' || value === 'due' || value === 'new' || value === 'extra';
}

/** 严格校验并解析快照 JSON；任何脏值一律丢弃返回 null。 */
function parseSessionSnapshot(raw: string | null): PracticeSessionSnapshot | null {
  if (raw === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const sessionId = parsed.sessionId;
  const scopeBookId = parsed.scopeBookId;
  const items = parsed.items;
  const currentIndex = parsed.currentIndex;
  const completed = parsed.completed;
  const answers = parsed.answers;
  const sources = parsed.sources;
  const updatedAtMs = parsed.updatedAtMs;
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    return null;
  }
  if (scopeBookId !== null && (typeof scopeBookId !== 'string' || scopeBookId.trim().length === 0)) {
    return null;
  }
  if (!Array.isArray(items) || items.length === 0) {
    return null;
  }
  const itemKeys: PracticeQuestionKey[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    if (!isRecord(entry)) {
      return null;
    }
    const bookId = entry.bookId;
    const questionId = entry.questionId;
    if (typeof bookId !== 'string' || typeof questionId !== 'string') {
      return null;
    }
    if (!isComposableId(bookId) || !isComposableId(questionId)) {
      return null;
    }
    const key = practiceAnswerKey(bookId, questionId);
    if (seen.has(key)) {
      return null;
    }
    seen.add(key);
    itemKeys.push({ bookId, questionId });
  }
  if (
    typeof currentIndex !== 'number' ||
    !Number.isInteger(currentIndex) ||
    currentIndex < 0 ||
    currentIndex >= items.length
  ) {
    return null;
  }
  if (typeof completed !== 'boolean') {
    return null;
  }
  if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) {
    return null;
  }
  if (!isRecord(answers) || !isRecord(sources)) {
    return null;
  }
  const parsedAnswers: Record<string, PracticeSessionAnswer> = {};
  for (const [key, value] of Object.entries(answers)) {
    if (!seen.has(key) || !isRecord(value)) {
      return null;
    }
    const selectedOptionIndex = value.selectedOptionIndex;
    const selectedBoolean = value.selectedBoolean;
    const isCorrect = value.isCorrect;
    const clientEventId = value.clientEventId;
    const answeredAtMs = value.answeredAtMs;
    const isNewMistake = value.isNewMistake;
    const optionOk =
      selectedOptionIndex === null ||
      (typeof selectedOptionIndex === 'number' &&
        Number.isInteger(selectedOptionIndex) &&
        selectedOptionIndex >= 0);
    const booleanOk = selectedBoolean === null || typeof selectedBoolean === 'boolean';
    // 脏快照一律拒绝：恰好一个作答字段有值（选项与真值不可同时 / 同时缺席）。
    const exactlyOneSelection =
      (selectedOptionIndex === null) !== (selectedBoolean === null);
    if (
      !optionOk ||
      !booleanOk ||
      !exactlyOneSelection ||
      typeof isCorrect !== 'boolean' ||
      typeof clientEventId !== 'string' ||
      clientEventId.trim().length === 0 ||
      typeof answeredAtMs !== 'number' ||
      !Number.isFinite(answeredAtMs)
    ) {
      return null;
    }
    parsedAnswers[key] = {
      selectedOptionIndex,
      selectedBoolean,
      isCorrect,
      clientEventId,
      answeredAtMs,
      // 兼容早期快照：缺字段按 false 处理。
      isNewMistake: isNewMistake === true,
    };
  }
  const parsedSources: Record<string, PracticeQuestionSource> = {};
  for (const [key, value] of Object.entries(sources)) {
    if (!seen.has(key) || !isSourceValue(value)) {
      return null;
    }
    parsedSources[key] = value;
  }
  for (const key of seen) {
    if (parsedSources[key] === undefined) {
      parsedSources[key] = 'new';
    }
  }
  return {
    sessionId,
    scopeBookId: scopeBookId as string | null,
    items: itemKeys,
    currentIndex,
    completed,
    answers: parsedAnswers,
    sources: parsedSources,
    updatedAtMs,
  };
}

/** 读取当前未完成会话快照（若无 / 脏值返回 null）。 */
export async function loadPracticeSessionSnapshot(
  driver: SqliteDriver,
): Promise<PracticeSessionSnapshot | null> {
  const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
  return parseSessionSnapshot(raw);
}

/** 持久化会话快照（单条 upsert）。 */
async function writePracticeSessionSnapshot(
  executor: SqliteTransactionExecutor,
  snapshot: PracticeSessionSnapshot,
  nowMs: number,
): Promise<void> {
  await writeAppMeta(
    executor,
    APP_META_KEYS.practiceActiveSession,
    JSON.stringify(snapshot),
    nowMs,
  );
}

/** 把单条题目行映射成 UI 可直接渲染的题目视图。 */
function toPracticeQuestionItem(
  row: QuestionRow,
  source: PracticeQuestionSource,
  chapterWindows: ReadonlyMap<string, ReadonlyMap<number, number>>,
): PracticeQuestionItem | null {
  if (!isObjectiveQuestionType(row.type)) {
    return null;
  }
  let options: string[];
  let correctOptionIndex: number | null;
  if (row.type === 'single_choice') {
    options = parseOptions(row.options_json);
    correctOptionIndex = row.correct_option_index;
    if (
      options.length === 0 ||
      correctOptionIndex === null ||
      !Number.isInteger(correctOptionIndex) ||
      correctOptionIndex < 0 ||
      correctOptionIndex >= options.length
    ) {
      return null;
    }
  } else {
    options = [...TRUE_FALSE_OPTIONS];
    if (row.correct_boolean !== 0 && row.correct_boolean !== 1) {
      return null;
    }
    correctOptionIndex = row.correct_boolean === 1 ? 0 : 1;
  }
  const evidence = resolveEvidenceAnchor({
    bookId: row.book_id,
    bookTitle: row.book_title,
    chapterWindows,
    chapterIndex: row.chapter_index,
    evidenceChapterIndex: row.evidence_chapter_index,
    evidenceParagraphIndex: row.evidence_paragraph_index,
    alignedChapterIndex: row.aligned_chapter_index,
    alignedParagraphIndex: row.aligned_paragraph_index,
    quote: row.evidence_quote,
  });
  return {
    bookId: row.book_id,
    bookTitle: row.book_title,
    questionId: row.id,
    type: row.type,
    prompt: row.prompt,
    options,
    correctOptionIndex,
    explanation: row.explanation,
    evidenceQuote: row.evidence_quote,
    source,
    stale: row.stale === 1,
    evidence,
  };
}

/** 按作用域键读取全部仍有效的活跃客观题（丢失任何一题即视为会话失效）。 */
async function readSessionQuestions(
  executor: SqliteTransactionExecutor,
  items: readonly PracticeQuestionKey[],
): Promise<Map<string, QuestionRow>> {
  const rows = new Map<string, QuestionRow>();
  for (const key of items) {
    const row = await executor.getFirst<QuestionRow>(
      `SELECT q.book_id, b.title AS book_title, q.id, q.sort_order, q.type, q.prompt,
              q.options_json, q.correct_option_index, q.correct_boolean, q.explanation,
              q.evidence_quote, q.chapter_index, q.evidence_chapter_index,
              q.evidence_paragraph_index, q.aligned_chapter_index, q.aligned_paragraph_index,
              q.stale, b.kind AS book_kind, b.updated_at_ms AS book_updated_at_ms,
              q.alignment_status
         FROM questions q
         JOIN books b ON b.id = q.book_id AND b.archived = 0
        WHERE q.book_id = ? AND q.id = ? AND q.archived = 0
          AND q.type IN ('single_choice', 'true_false')
          AND q.alignment_status != 'unmatched'`,
      [key.bookId, key.questionId],
    );
    if (row !== null) {
      rows.set(practiceAnswerKey(key.bookId, key.questionId), row);
    }
  }
  return rows;
}

/** 由快照 + 行解析出完整题目视图；任一题失效返回 null。 */
function buildSessionQuestions(
  snapshot: PracticeSessionSnapshot,
  rows: ReadonlyMap<string, QuestionRow>,
  chapterWindows: ReadonlyMap<string, ReadonlyMap<number, number>>,
): PracticeQuestionItem[] | null {
  const questions: PracticeQuestionItem[] = [];
  for (const key of snapshot.items) {
    const answerKey = practiceAnswerKey(key.bookId, key.questionId);
    const row = rows.get(answerKey);
    if (row === undefined) {
      return null;
    }
    const source = snapshot.sources[answerKey] ?? 'new';
    const item = toPracticeQuestionItem(row, source, chapterWindows);
    if (item === null) {
      return null;
    }
    questions.push(item);
  }
  return questions;
}

/** `loadOrStartPracticeSession` 选项。 */
export interface LoadOrStartPracticeOptions {
  /** null / 省略 = 全部藏书。 */
  readonly scopeBookId?: string | null;
  /** 今日本地日历日 `YYYY-MM-DD`（SRS 到期判定基准）。 */
  readonly localDate: string;
  /** true = 无条件新开一轮（“再来一组 5 题”）。 */
  readonly forceNew?: boolean;
  /** 知识卡「练关联题」直达：优先排入这些题。 */
  readonly seedQuestions?: readonly PracticeQuestionKey[];
  readonly limit?: number;
  readonly nowMs?: number;
}

/**
 * 恢复或新开一轮微练。
 *
 * - `forceNew` 或传入 `seedQuestions` 时一律新开；
 * - 否则若存在未完成会话、作用域一致且所有题仍有效，100% 原样恢复
 *   （`sessionId` / 题序 / `currentIndex` / `answers`）；
 * - 题池为空返回 null（UI 展示清晰空状态），不覆盖既有会话。
 */
export async function loadOrStartPracticeSession(
  driver: SqliteDriver,
  options: LoadOrStartPracticeOptions,
): Promise<PracticeSession | null> {
  if (!isIsoCalendarDate(options.localDate)) {
    throw new Error(
      `loadOrStartPracticeSession：localDate 非法 ${JSON.stringify(options.localDate)}`,
    );
  }
  const scopeBookId =
    options.scopeBookId === null || options.scopeBookId === undefined
      ? null
      : options.scopeBookId.trim();
  const normalizedScope =
    scopeBookId !== null && scopeBookId.length > 0 ? scopeBookId : null;
  const seeds = options.seedQuestions ?? [];
  const limit = options.limit ?? DEFAULT_PRACTICE_LIMIT;
  const nowMs = options.nowMs ?? Date.now();

  if (options.forceNew !== true && seeds.length === 0) {
    const existing = await loadPracticeSessionSnapshot(driver);
    if (
      existing !== null &&
      !existing.completed &&
      existing.scopeBookId === normalizedScope
    ) {
      const rows = await readSessionQuestions(driver, existing.items);
      if (rows.size === existing.items.length) {
        const chapterWindows = await readChapterWindows(driver);
        const questions = buildSessionQuestions(existing, rows, chapterWindows);
        if (questions !== null) {
          return { snapshot: existing, questions, resumed: true };
        }
      }
    }
  }

  const composed = await composePracticeSession(driver, {
    scopeBookId: normalizedScope,
    localDate: options.localDate,
    seedQuestions: seeds,
    limit,
  });
  if (composed.picked.length === 0) {
    return null;
  }
  const items = composed.picked.map((entry) => entry.item.key);
  const sources: Record<string, PracticeQuestionSource> = {};
  for (const entry of composed.picked) {
    sources[practiceAnswerKey(entry.item.key.bookId, entry.item.key.questionId)] = entry.source;
  }
  const snapshot: PracticeSessionSnapshot = {
    sessionId: generateUuidV4(),
    scopeBookId: normalizedScope,
    items,
    currentIndex: 0,
    completed: false,
    answers: {},
    sources,
    updatedAtMs: nowMs,
  };
  await writePracticeSessionSnapshot(driver, snapshot, nowMs);
  const rows = await readSessionQuestions(driver, items);
  const chapterWindows = await readChapterWindows(driver);
  const questions = buildSessionQuestions(snapshot, rows, chapterWindows);
  if (questions === null) {
    // 组卷与读回之间题包被并发降级：不返回半截会话，交给 UI 展示空状态。
    return null;
  }
  return { snapshot, questions, resumed: false };
}

/** `advancePracticeSessionCursor` 入参。 */
export interface AdvancePracticeCursorInput {
  readonly sessionId: string;
  readonly nextIndex: number;
  /** true = 本轮最后一题答完，标记会话完成。 */
  readonly completed?: boolean;
  readonly nowMs?: number;
}

/**
 * 推进会话游标并立即持久化。
 *
 * 停在未作答的第 3 题时强杀重启仍精准落在第 3 题（而不是退回第 2 题）。
 */
export async function advancePracticeSessionCursor(
  driver: SqliteDriver,
  input: AdvancePracticeCursorInput,
): Promise<PracticeSessionSnapshot> {
  const nowMs = input.nowMs ?? Date.now();
  return driver.withTransaction(async (tx) => {
    const raw = await readAppMeta(tx, APP_META_KEYS.practiceActiveSession);
    const snapshot = parseSessionSnapshot(raw);
    if (snapshot === null) {
      throw new Error('advancePracticeSessionCursor：没有可推进的微练会话');
    }
    if (snapshot.sessionId !== input.sessionId) {
      throw new Error(
        `advancePracticeSessionCursor：会话 id 不匹配（${input.sessionId} vs ${snapshot.sessionId}）`,
      );
    }
    const lastIndex = snapshot.items.length - 1;
    const rawIndex = Number.isFinite(input.nextIndex)
      ? Math.floor(input.nextIndex)
      : snapshot.currentIndex;
    const nextIndex = Math.min(lastIndex, Math.max(0, rawIndex));
    const completed = input.completed === true ? true : snapshot.completed;
    if (nextIndex === snapshot.currentIndex && completed === snapshot.completed) {
      return snapshot;
    }
    const next: PracticeSessionSnapshot = {
      ...snapshot,
      currentIndex: nextIndex,
      completed,
      updatedAtMs: nowMs,
    };
    await writePracticeSessionSnapshot(tx, next, nowMs);
    return next;
  });
}

/* ------------------------------------------------------------------ */
/* 客观 / 判断题提交（原子判分）                                        */
/* ------------------------------------------------------------------ */

/** `submitObjectiveAttempt` 入参。 */
export interface SubmitObjectiveAttemptInput {
  readonly sessionId: string;
  readonly bookId: string;
  readonly questionId: string;
  /** 单选：所选下标（从 0 起）。 */
  readonly selectedOptionIndex?: number | null;
  /** 判断题：所选真值。 */
  readonly selectedBoolean?: boolean | null;
  readonly localDate: string;
  readonly nowMs?: number;
}

/** 单题判分：返回正误与写库字段（纯函数，便于单测）。 */
export function gradeObjectiveAnswer(
  question: Pick<
    PracticeQuestionItem,
    'type' | 'options' | 'correctOptionIndex'
  >,
  selection: { readonly selectedOptionIndex?: number | null; readonly selectedBoolean?: boolean | null },
): {
  readonly selectedOptionIndex: number | null;
  readonly selectedBoolean: boolean | null;
  readonly isCorrect: boolean;
} {
  if (question.type === 'single_choice') {
    const index = selection.selectedOptionIndex;
    if (
      index === null ||
      index === undefined ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= question.options.length
    ) {
      throw new Error(`单选题提交非法选项下标：${String(index)}`);
    }
    if (question.correctOptionIndex === null) {
      throw new Error('单选题缺少正确项，拒绝判分');
    }
    return {
      selectedOptionIndex: index,
      selectedBoolean: null,
      isCorrect: index === question.correctOptionIndex,
    };
  }
  if (question.type === 'true_false') {
    let value = selection.selectedBoolean;
    if (value === null || value === undefined) {
      const index = selection.selectedOptionIndex;
      if (index !== null && index !== undefined && Number.isInteger(index)) {
        if (index === 0) {
          value = true;
        } else if (index === 1) {
          value = false;
        }
      }
    }
    if (typeof value !== 'boolean') {
      throw new Error('判断题提交缺少 selectedBoolean');
    }
    const expected = question.correctOptionIndex === 0;
    return {
      selectedOptionIndex: null,
      selectedBoolean: value,
      isCorrect: value === expected,
    };
  }
  throw new Error(`本单只支持客观 / 判断题判分，收到题型 ${question.type}`);
}

/**
 * 提交一道客观 / 判断题：本地即时判分，单笔事务原子落库。
 *
 * 幂等：同一会话内该题已有作答记录时直接返回既有判分结果，
 * 绝不重复入队 `quiz_attempt`、绝不重复插入 `quiz_attempts`。
 */
export async function submitObjectiveAttempt(
  driver: SqliteDriver,
  input: SubmitObjectiveAttemptInput,
): Promise<PracticeSubmitResult> {
  if (!isIsoCalendarDate(input.localDate)) {
    throw new Error(
      `submitObjectiveAttempt：localDate 非法 ${JSON.stringify(input.localDate)}`,
    );
  }
  const answerKey = practiceAnswerKey(input.bookId, input.questionId);
  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const raw = await readAppMeta(tx, APP_META_KEYS.practiceActiveSession);
      const snapshot = parseSessionSnapshot(raw);
      if (snapshot === null) {
        throw new Error('submitObjectiveAttempt：没有进行中的微练会话');
      }
      if (snapshot.sessionId !== input.sessionId) {
        throw new Error('submitObjectiveAttempt：会话已切换，拒绝写入旧会话的作答');
      }
      if (!snapshot.items.some((item) => practiceAnswerKey(item.bookId, item.questionId) === answerKey)) {
        throw new Error('submitObjectiveAttempt：该题不属于当前会话');
      }
      const rows = await readSessionQuestions(tx, [input]);
      const row = rows.get(answerKey);
      if (row === undefined) {
        throw new Error('submitObjectiveAttempt：题目已失效，无法提交');
      }
      const chapterWindows = await readChapterWindows(tx);
      const source = snapshot.sources[answerKey] ?? 'new';
      const question = toPracticeQuestionItem(row, source, chapterWindows);
      if (question === null) {
        throw new Error('submitObjectiveAttempt：题目数据不完整，无法判分');
      }
      const existing = snapshot.answers[answerKey];
      if (existing !== undefined) {
        return { answer: existing, alreadyAnswered: true, snapshot, question };
      }
      const graded = gradeObjectiveAnswer(question, {
        selectedOptionIndex: input.selectedOptionIndex ?? null,
        selectedBoolean: input.selectedBoolean ?? null,
      });
      const history = await readSingleAttemptHistory(tx, input.bookId, input.questionId);
      const isNewMistake = !graded.isCorrect && !history.wrongBefore;
      const { event, localSeq } = await enqueueSyncEvent({
        type: 'quiz_attempt',
        localDate: input.localDate,
        payload: {
          bookId: input.bookId,
          questionId: input.questionId,
          questionType: question.type,
          status: 'graded',
          isCorrect: graded.isCorrect,
          aiScore: null,
          selfRatedMastered: false,
        },
      });
      await tx.run(
        `INSERT INTO quiz_attempts (
           client_event_id, local_seq, server_seq, book_id, question_id, question_type,
           status, is_correct, selected_option_index, selected_boolean, user_answer_text,
           ai_score, ai_feedback, self_rated_mastered, answered_local_date, scoring_date,
           historical, created_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, 'graded', ?, ?, ?, NULL, NULL, NULL, 0, ?, NULL, 0, ?)`,
        [
          event.clientEventId,
          localSeq,
          input.bookId,
          input.questionId,
          question.type,
          graded.isCorrect ? 1 : 0,
          graded.selectedOptionIndex,
          graded.selectedBoolean === null ? null : graded.selectedBoolean ? 1 : 0,
          input.localDate,
          nowMs,
        ],
      );
      const answer: PracticeSessionAnswer = {
        selectedOptionIndex: graded.selectedOptionIndex,
        selectedBoolean: graded.selectedBoolean,
        isCorrect: graded.isCorrect,
        clientEventId: event.clientEventId,
        answeredAtMs: nowMs,
        isNewMistake,
      };
      const next: PracticeSessionSnapshot = {
        ...snapshot,
        answers: { ...snapshot.answers, [answerKey]: answer },
        updatedAtMs: nowMs,
      };
      await writePracticeSessionSnapshot(tx, next, nowMs);
      return { answer, alreadyAnswered: false, snapshot: next, question };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 小结                                                                */
/* ------------------------------------------------------------------ */

/** 汇总一轮微练的纯数据（UI 小结卡直接消费）。 */
export function summarizePracticeSession(session: PracticeSession): PracticeSessionSummary {
  let answeredCount = 0;
  let correctCount = 0;
  let newMistakeCount = 0;
  let dueCount = 0;
  for (const key of session.snapshot.items) {
    const answerKey = practiceAnswerKey(key.bookId, key.questionId);
    const answer = session.snapshot.answers[answerKey];
    if (answer === undefined) {
      continue;
    }
    answeredCount += 1;
    if (answer.isCorrect) {
      correctCount += 1;
    }
    if (answer.isNewMistake) {
      newMistakeCount += 1;
    }
    if (session.snapshot.sources[answerKey] === 'due') {
      dueCount += 1;
    }
  }
  return {
    questionCount: session.snapshot.items.length,
    answeredCount,
    correctCount,
    wrongCount: answeredCount - correctCount,
    newMistakeCount,
    dueCount,
    completed: session.snapshot.completed,
  };
}
