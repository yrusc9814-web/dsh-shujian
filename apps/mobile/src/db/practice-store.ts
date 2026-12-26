/**
 * 训练场持久化服务层（VAN-244 / VAN-245）。
 *
 * 能力全景，全部只面向 `SqliteDriver`，`expo-sqlite` 与 Node `node:sqlite` 同构：
 * 1. 知识卡组读取 + 单调进度推进（`unseen < viewed < understood`）：
 *    只有状态严格提升时才在单笔事务内同时 upsert `card_progress` 并入队
 *    `card_progress` 事件；重复翻面 / 重复点击绝不降级、绝不重复发事件。
 * 2. 5 题微练组卷（到期错题 → 未练新题 → 其余温习）+ 断点续练会话：
 *    会话快照存 `app_meta.practice_active_session`，与每题作答同事务落盘，
 *    强杀重启后题序、游标、已答记录、未提交草稿 100% 原样恢复。
 * 3. 客观 / 判断题本地即时判分：单笔 `executeAtomicSyncWrite` 内完成
 *    「入队 quiz_attempt → 插入 quiz_attempts → 更新会话快照」三件事。
 * 4. 主观简答题双轨判分（`VAN-245`）：AI 判分（分数 0..10，判对口径复用核心
 *    `isAnswerCorrect`）与自评（已掌握 / 需复习）共用同一落库路径；作答原文、
 *    AI 分数与点评、自评结果全部写进 `quiz_attempts` 与会话快照。
 * 5. 主观题草稿（`savePracticeDraft`）：只写快照、零同步事件。
 * 6. 确定性错题复习队列（`listReviewQueue`）+ 暂停 / 恢复（`setReviewControl`）：
 *    排序只依赖本地重放状态与 `localDate`，暂停 / 恢复一律追加事件，绝不改历史行。
 * 7. 作用域书目（`listPracticeScopeBooks`）：同时计入知识卡、可练题与对练剧本
 *    三类活跃内容，任一非空即视为可练书（VAN-246 已纳入对练剧本计数）。
 *    情境对练的持久化本身在 `roleplay-store.ts`。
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
  isAnswerCorrect,
  mergeCardProgress,
  replayReviewItems,
  reviewIntervalForStage,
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
  isDrillAnswerKey,
  isDrillSnapshot,
  parsePracticeAnswerKey,
  practiceAnswerKey,
  type PracticeCardItem,
  type PracticeEvidenceAnchor,
  type PracticeQuestionItem,
  type PracticeQuestionKey,
  type PracticeQuestionSource,
  type PracticeQuestionType,
  type PracticeReviewQueue,
  type PracticeReviewQueueItem,
  type PracticeReviewQueueSummary,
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
  readonly rubric_json: string | null;
  readonly reference_answer: string;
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
  /** 题包内容哈希（M-10 会话内容签名用；旧库 / 兜底行为空串）。 */
  readonly content_hash?: string;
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

/** 训练场可练题型（单选 / 判断 / 主观简答）。 */
function isPracticeQuestionType(value: string): value is PracticeQuestionType {
  return value === 'single_choice' || value === 'true_false' || value === 'subjective';
}

/** 把外部传入的题型归一化为合法枚举；省略 / null / 非法值一律回到 null（全部题型）。 */
function normalizePracticeQuestionType(value: unknown): PracticeQuestionType | null {
  return typeof value === 'string' && isPracticeQuestionType(value) ? value : null;
}

/**
 * 拆 SRS 复合键 `bookId\u0000questionId`（按首个分隔符拆，两段都非空才认）。
 *
 * 与 `types.ts` 的答案键编码同源；题 id 内若混入分隔符，拆出的第二段仍
 * 保留剩余内容（正常 id 不含分隔符，这里只是不因脏数据抛错）。
 */
function parseCompositeKey(
  key: string,
): { readonly bookId: string; readonly questionId: string } | null {
  const separatorIndex = key.indexOf(COMPOSITE_SEPARATOR);
  if (separatorIndex <= 0) {
    return null;
  }
  const bookId = key.slice(0, separatorIndex);
  const questionId = key.slice(separatorIndex + COMPOSITE_SEPARATOR.length);
  if (bookId.length === 0 || questionId.length === 0) {
    return null;
  }
  return { bookId, questionId };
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

/** 评分细则全空时的最终兜底文案（保证主观题永远有 1 条可展示的细则）。 */
const FALLBACK_RUBRIC_ITEM = '对照原书引文讲清楚自己的理解';

/**
 * 归一化主观题评分细则：trim → 去空 → 按出现顺序去重（Set 保序）。
 *
 * 为什么需要兜底链：题包可能不写 `rubric_json`（可 NULL），甚至参考答案为空；
 * 上游 AI 评分 schema 要求至少 1 条非空细则，这里提前补齐，避免把空数组
 * 交给下游。纯函数、无副作用，便于单测与 UI 复用。
 */
export function normalizeRubric(
  raw: string | null,
  referenceAnswer: string,
  prompt: string,
): string[] {
  const seen = new Set<string>();
  const rubric: string[] = [];
  for (const entry of parseStringArray(raw)) {
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    rubric.push(trimmed);
  }
  if (rubric.length > 0) {
    return rubric;
  }
  const fallbackReference = referenceAnswer.trim();
  if (fallbackReference.length > 0) {
    return [fallbackReference];
  }
  const fallbackPrompt = prompt.trim();
  if (fallbackPrompt.length > 0) {
    return [fallbackPrompt];
  }
  return [FALLBACK_RUBRIC_ITEM];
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
  /** 活跃对练剧本数（VAN-246）：只算 `roleplay_scenarios`，知识卡兜底不计数。 */
  readonly scenarioCount: number;
}

/**
 * 列出有知识卡、可练题或对练剧本的活跃书目（按最近更新倒序）。
 *
 * 三类内容计数互相独立：只有同一本书的活跃卡、活跃可练题与活跃剧本全为 0
 * 时才跳过；任一非空都进入作用域 Chip 行。
 */
export async function listPracticeScopeBooks(
  driver: SqliteDriver,
): Promise<PracticeScopeBook[]> {
  const rows = await driver.getAll<{
    id: string;
    title: string;
    updated_at_ms: number;
    card_count: number;
    question_count: number;
    scenario_count: number;
  }>(
    `SELECT b.id, b.title, b.updated_at_ms,
            (SELECT COUNT(*) FROM knowledge_cards kc
              WHERE kc.book_id = b.id AND kc.archived = 0) AS card_count,
            (SELECT COUNT(*) FROM questions q
              WHERE q.book_id = b.id AND q.archived = 0
                AND q.type IN ('single_choice', 'true_false', 'subjective')
                AND q.alignment_status != 'unmatched') AS question_count,
            (SELECT COUNT(*) FROM roleplay_scenarios rs
              WHERE rs.book_id = b.id AND rs.archived = 0) AS scenario_count
       FROM books b
      WHERE b.archived = 0
      ORDER BY b.updated_at_ms DESC, b.imported_at_ms DESC, b.id ASC`,
  );
  const books: PracticeScopeBook[] = [];
  for (const row of rows) {
    const cardCount = Math.max(0, Math.floor(row.card_count));
    const questionCount = Math.max(0, Math.floor(row.question_count));
    const scenarioCount = Math.max(0, Math.floor(row.scenario_count));
    if (cardCount === 0 && questionCount === 0 && scenarioCount === 0) {
      continue;
    }
    books.push({
      bookId: row.id,
      title: row.title,
      cardCount,
      questionCount,
      scenarioCount,
    });
  }
  return books;
}

/**
 * 读取训练场知识卡组（真实 SQLite，含进度与关联可练题）。
 *
 * 查询条件：活跃书 + 活跃卡；按「书最近更新 DESC → 卡 sort_order ASC」排序。
 * 关联题只计入当前仍可练的题（活跃、未失配、三种题型），保持卡内声明顺序。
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
        AND q.type IN ('single_choice', 'true_false', 'subjective')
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

/**
 * 读取可练题池（活跃书 / 活跃题 / 三种可练题型 / 未失配）。
 *
 * `scopeQuestionType` 非空时再按题型精确过滤（参数化绑定，绝不拼接 SQL）；
 * 非法题型值一律归一化为 null（全部题型）。
 */
async function readPracticePool(
  executor: SqliteTransactionExecutor,
  scopeBookId: string | null,
  scopeQuestionType: PracticeQuestionType | null = null,
): Promise<PoolQuestion[]> {
  const scoped = scopeBookId !== null;
  const typeFilter = normalizePracticeQuestionType(scopeQuestionType);
  const params: string[] = [];
  if (scopeBookId !== null) {
    params.push(scopeBookId);
  }
  if (typeFilter !== null) {
    params.push(typeFilter);
  }
  const rows = await executor.getAll<QuestionRow>(
    `SELECT q.book_id, b.title AS book_title, q.id, q.sort_order, q.type, q.prompt,
            q.options_json, q.correct_option_index, q.correct_boolean, q.rubric_json,
            q.reference_answer, q.explanation,
            q.evidence_quote, q.chapter_index, q.evidence_chapter_index,
            q.evidence_paragraph_index, q.aligned_chapter_index, q.aligned_paragraph_index,
            q.stale, b.kind AS book_kind, b.updated_at_ms AS book_updated_at_ms,
            q.alignment_status, q.content_hash
       FROM questions q
       JOIN books b ON b.id = q.book_id AND b.archived = 0
      WHERE q.archived = 0
        AND q.type IN ('single_choice', 'true_false', 'subjective')
        AND q.alignment_status != 'unmatched'${scoped ? ' AND q.book_id = ?' : ''}${typeFilter !== null ? ' AND q.type = ?' : ''}
      ORDER BY b.updated_at_ms DESC, q.sort_order ASC, q.book_id ASC, q.id ASC`,
    params,
  );
  const pool: PoolQuestion[] = [];
  for (const row of rows) {
    if (!isPracticeQuestionType(row.type)) {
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
 * 用户点进去只会看到一个永远无法提交的题。主观题只要求题干 / 参考答案 /
 * 原书引文三者非空（评分细则允许为空，读取时会走兜底链）。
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
  if (row.type === 'subjective') {
    return (
      row.prompt.trim().length > 0 &&
      row.reference_answer.trim().length > 0 &&
      row.evidence_quote.trim().length > 0
    );
  }
  return row.type === 'true_false' && (row.correct_boolean === 0 || row.correct_boolean === 1);
}

/**
 * 智能 5 题组卷：
 * 1. `seedQuestions`（知识卡关联题）最优先；
 * 2. 今日及之前到期的活跃错题（按到期日升序）；
 * 3. 从未作答过的新题（按 sort_order）；
 * 4. 其余非暂停活跃错题 / 已练题温习补齐（温习按最久未练优先轮换）。
 *
 * `dueOnly === true`（错题复习队列专用）：只取「到期错题 ∩ 当前可练题池」，
 * 来源全部为 `due`，按到期日 + 复合键升序；绝不补新题 / 温习题，
 * 交集为空即返回空组卷（调用方据此返回 null，UI 展示「今日已复习完」）。
 *
 * `drill === true`（「现在练一遍」练习模式）：只取 `seedQuestions` 点名的题，
 * 来源全部为 `drill`，不读历史、不补任何题、不受 `limit` 截断。
 */
async function composePracticeSession(
  executor: SqliteTransactionExecutor,
  input: {
    readonly scopeBookId: string | null;
    readonly localDate: string;
    readonly seedQuestions: readonly PracticeQuestionKey[];
    readonly limit: number;
    readonly dueOnly: boolean;
    readonly drill: boolean;
    readonly scopeQuestionType?: PracticeQuestionType | null;
  },
): Promise<ComposeResult> {
  // 练习模式（drill）只认点名题：绝不按题型过滤，以免把点名题悄悄丢掉。
  const pool = await readPracticePool(
    executor,
    input.scopeBookId,
    input.drill ? null : (input.scopeQuestionType ?? null),
  );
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
  if (input.drill) {
    // 练习模式：只练调用方点名的那几道题，**不补新题 / 不补到期错题 / 不补温习**，
    // 也不受 `limit` 截断（用户点几道就练几道）；来源一律标成 `drill`。
    const drillPicked: { item: PoolQuestion; source: PracticeQuestionSource }[] = [];
    const seen = new Set<string>();
    for (const seed of input.seedQuestions) {
      if (!isComposableId(seed.bookId) || !isComposableId(seed.questionId)) {
        continue;
      }
      const composite = compositeKey(seed.bookId, seed.questionId);
      if (seen.has(composite)) {
        continue;
      }
      const item = byComposite.get(composite);
      if (item === undefined) {
        continue;
      }
      seen.add(composite);
      drillPicked.push({ item, source: 'drill' });
    }
    return { picked: drillPicked };
  }
  const history = await readAttemptHistory(executor);
  const dueItems = getDueReviewItems([...history.states.values()], input.localDate);
  if (input.dueOnly === true) {
    // 只取「到期错题 ∩ 当前可练题池」全量交集：不补新题、不补温习、不截断
    // （复习队列模式下应把今天到期的题一次排完）。
    const duePicked: { item: PoolQuestion; source: PracticeQuestionSource }[] = [];
    for (const item of dueItems) {
      const entry = byComposite.get(item.questionId);
      if (entry === undefined) {
        continue;
      }
      duePicked.push({ item: entry, source: 'due' });
    }
    return { picked: duePicked };
  }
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
  // 4b) 其余已练题温习：最久未练优先，其次题池顺序。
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
        return seqA - seqB;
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

/**
 * 旧会话因题包热升级 / 题目被删 / 归档 / 对齐失效而必须整体作废的结构化错误（M3.5-C / R-M06）。
 *
 * `restorePracticeSession` 走「返回 null」表达失效；提交入口无法返回 null
 * （返回类型是 `PracticeSubmitResult`），因此抛这个带 `reason` 的错误，
 * 让控制器可以精确识别并温和提示 + 自动重抽，而不是当成普通写库失败。
 */
export class PracticeSessionInvalidatedError extends Error {
  readonly reason: 'question_missing' | 'content_changed';

  constructor(reason: PracticeSessionInvalidatedError['reason'], message: string) {
    super(message);
    this.name = 'PracticeSessionInvalidatedError';
    this.reason = reason;
  }
}

/** 判断是否「题包刚更新 / 题目已失效」这一类需要自动重抽的会话失效错误。 */
export function isPracticeSessionInvalidatedError(
  error: unknown,
): error is PracticeSessionInvalidatedError {
  return error instanceof PracticeSessionInvalidatedError;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSourceValue(value: unknown): value is PracticeQuestionSource {
  return (
    value === 'seed' ||
    value === 'due' ||
    value === 'new' ||
    value === 'extra' ||
    value === 'drill'
  );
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
    const userAnswerText = value.userAnswerText;
    const aiScore = value.aiScore;
    const aiFeedback = value.aiFeedback;
    const selfRatedMastered = value.selfRatedMastered;
    if (
      typeof isCorrect !== 'boolean' ||
      typeof clientEventId !== 'string' ||
      clientEventId.trim().length === 0 ||
      typeof answeredAtMs !== 'number' ||
      !Number.isFinite(answeredAtMs)
    ) {
      return null;
    }
    // 主观题作答判别（三态精确区分，绝不误伤客观题）：
    // - 旧 VAN-244 客观快照：三个新字段全部缺失（undefined）→ 客观口径；
    // - VAN-245 客观快照：三个新字段显式为 null → 客观口径；
    // - 主观快照：`userAnswerText` 是字符串、`aiScore` 是数字或 `selfRatedMastered`
    //   是布尔，任一成立即主观口径（即便文本恰好被写成空白串也不回退成客观题，
    //   否则「两个选择字段同为 null」会让整份会话作废，用户无故丢掉整轮进度）。
    const isSubjectiveAnswer =
      typeof userAnswerText === 'string' ||
      typeof aiScore === 'number' ||
      typeof selfRatedMastered === 'boolean';
    const subjectiveText =
      typeof userAnswerText === 'string' ? userAnswerText.trim() : '';
    if (isSubjectiveAnswer) {
      if (subjectiveText.length === 0) {
        // 文本为空的「主观作答」不能算已答：跳过该条（该题回到未作答状态），
        // 但绝不因此作废整轮快照。
        continue;
      }
      // 新字段缺失按 null 归一化（旧快照 / 手写快照都能通过）。
      const scoreOk =
        aiScore === null ||
        aiScore === undefined ||
        (typeof aiScore === 'number' && Number.isInteger(aiScore) && aiScore >= 0 && aiScore <= 10);
      const selfRatingOk =
        selfRatedMastered === null ||
        selfRatedMastered === undefined ||
        typeof selfRatedMastered === 'boolean';
      const hasGrade = typeof aiScore === 'number' || typeof selfRatedMastered === 'boolean';
      if (
        !scoreOk ||
        !selfRatingOk ||
        !hasGrade ||
        selectedOptionIndex !== null ||
        selectedBoolean !== null
      ) {
        return null;
      }
      parsedAnswers[key] = {
        selectedOptionIndex: null,
        selectedBoolean: null,
        isCorrect,
        clientEventId,
        answeredAtMs,
        isNewMistake: isNewMistake === true,
        userAnswerText: subjectiveText,
        aiScore: typeof aiScore === 'number' ? aiScore : null,
        aiFeedback:
          typeof aiFeedback === 'string' && aiFeedback.trim().length > 0
            ? aiFeedback.trim()
            : null,
        selfRatedMastered: typeof selfRatedMastered === 'boolean' ? selfRatedMastered : null,
      };
      continue;
    }
    const optionOk =
      selectedOptionIndex === null ||
      (typeof selectedOptionIndex === 'number' &&
        Number.isInteger(selectedOptionIndex) &&
        selectedOptionIndex >= 0);
    const booleanOk = selectedBoolean === null || typeof selectedBoolean === 'boolean';
    // 脏快照一律拒绝：恰好一个作答字段有值（选项与真值不可同时 / 同时缺席）。
    const exactlyOneSelection =
      (selectedOptionIndex === null) !== (selectedBoolean === null);
    // 客观题不得带主观作答原文；缺失视为 null（旧快照兼容）。
    const textOk = userAnswerText === undefined || userAnswerText === null;
    if (
      !optionOk ||
      !booleanOk ||
      !exactlyOneSelection ||
      !textOk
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
      userAnswerText: null,
      aiScore: null,
      aiFeedback: null,
      selfRatedMastered: null,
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
  // 草稿是贴心加固：形状 / 键 / 值类型非法时只把 `draftTexts` 整体丢弃为 {}，
  // 值 trim 后为空只丢该条 —— 绝不因此废掉整轮会话。
  const parsedDrafts: Record<string, string> = {};
  const rawDrafts = parsed.draftTexts;
  if (isRecord(rawDrafts)) {
    let draftsValid = true;
    for (const [key, value] of Object.entries(rawDrafts)) {
      if (!seen.has(key) || typeof value !== 'string') {
        draftsValid = false;
        break;
      }
    }
    if (draftsValid) {
      for (const [key, value] of Object.entries(rawDrafts)) {
        const trimmed = typeof value === 'string' ? value.trim() : '';
        if (trimmed.length === 0) {
          continue;
        }
        parsedDrafts[key] = trimmed;
      }
    }
  }
  // M-09：快照版本号向后兼容 —— 缺失 / 非法（负数 / 非整数）按 undefined 处理，
  // 合法非负整数原样保留。合并时 `?? 0` 视作最旧版本。
  const rawRevision = parsed.revision;
  const revision =
    typeof rawRevision === 'number' && Number.isInteger(rawRevision) && rawRevision >= 0
      ? rawRevision
      : undefined;
  // M-10：题目内容签名。缺失 = 升级前的旧快照（首次恢复时按当前库内行补齐并落盘，
  // 既不丢未完成进度，后续热升级又能 100% 识别改题）。
  // 字段本身存在但形状非法 / 缺某题键 / 值非字符串时一律视为脏快照返回 null ——
  // 绝不允许「半截签名表」悄悄降级成不校验。
  let itemSignatures: Record<string, string> | undefined;
  const rawSignatures = parsed.itemSignatures;
  if (rawSignatures !== undefined) {
    if (!isRecord(rawSignatures)) {
      return null;
    }
    const parsedSignatures: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawSignatures)) {
      if (!seen.has(key) || typeof value !== 'string' || value.trim().length === 0) {
        return null;
      }
      parsedSignatures[key] = value;
    }
    if (Object.keys(parsedSignatures).length !== seen.size) {
      return null;
    }
    itemSignatures = parsedSignatures;
  }
  // VAN-323：小测题型筛选快照字段。
  // - 旧快照缺失（undefined）或显式 null → 归一化为 null（全部题型，向后兼容）；
  // - 合法枚举 → 保留；
  // - 任何非法非空值（字符串 / 数字 / 对象等）→ 拒绝整份脏快照。
  const rawScopeQuestionType = parsed.scopeQuestionType;
  let scopeQuestionType: PracticeQuestionType | null = null;
  if (rawScopeQuestionType !== undefined && rawScopeQuestionType !== null) {
    if (
      typeof rawScopeQuestionType !== 'string' ||
      !isPracticeQuestionType(rawScopeQuestionType)
    ) {
      return null;
    }
    scopeQuestionType = rawScopeQuestionType;
  }
  return {
    sessionId,
    scopeBookId: scopeBookId as string | null,
    scopeQuestionType,
    items: itemKeys,
    currentIndex,
    completed,
    answers: parsedAnswers,
    sources: parsedSources,
    draftTexts: parsedDrafts,
    ...(revision === undefined ? {} : { revision }),
    ...(itemSignatures === undefined ? {} : { itemSignatures }),
    updatedAtMs,
  };
}

/**
 * 读取磁盘上的普通练习快照（若无 / 脏值返回 null）。
 *
 * 练习模式（drill）只驻内存、绝不写这个 key，因此这里永远不会返回 drill 快照；
 * 它读取的是用户尚未完成的真实练习进度。
 */
export async function loadPracticeSessionSnapshot(
  driver: SqliteDriver,
): Promise<PracticeSessionSnapshot | null> {
  const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
  return parseSessionSnapshot(raw);
}

/**
 * 「现在练一遍」会话的内存态寄存器（UX-02）。
 *
 * drill 只属于当前这一轮，绝不写 `app_meta.practice_active_session`：
 * 快照按 `SqliteDriver` 存进 WeakMap，进入 / 作答 / 推进 / 草稿全部只改内存。
 * 冷启动或换库后新 driver 自动拿到空表，磁盘上的普通练习快照原封不动。
 * 同一 driver 只保留最近一轮 drill，与当前会话 id 不匹配的迟到写入会被拒绝。
 */
const drillSessionSnapshots = new WeakMap<SqliteDriver, PracticeSessionSnapshot>();

function sessionIncludesBook(snapshot: PracticeSessionSnapshot, bookId: string): boolean {
  return snapshot.scopeBookId === bookId || snapshot.items.some((item) => item.bookId === bookId);
}

/** 删书事务提交后清理受影响的内存练习。 */
export function clearDrillSessionForBook(driver: SqliteDriver, bookId: string): void {
  const snapshot = drillSessionSnapshots.get(driver);
  if (snapshot !== undefined && sessionIncludesBook(snapshot, bookId)) {
    drillSessionSnapshots.delete(driver);
  }
}

/** 读取与指定 sessionId 匹配的内存 drill 快照；不是当前 drill 返回 null。 */
function readDrillSessionSnapshot(
  driver: SqliteDriver,
  sessionId: string,
): PracticeSessionSnapshot | null {
  const snapshot = drillSessionSnapshots.get(driver);
  return snapshot !== undefined && snapshot.sessionId === sessionId ? snapshot : null;
}

/** 写入 / 推进内存 drill 快照；只允许推进当前仍指向同一 sessionId 的 drill。 */
function writeDrillSessionSnapshot(
  driver: SqliteDriver,
  sessionId: string,
  snapshot: PracticeSessionSnapshot,
): void {
  const current = drillSessionSnapshots.get(driver);
  if (current === undefined || current.sessionId !== sessionId) {
    throw new Error('练习会话已切换，拒绝写入旧会话');
  }
  drillSessionSnapshots.set(driver, snapshot);
}

/** 首次创建 drill 会话时放入内存；不会触碰磁盘快照。 */
function setDrillSessionSnapshot(
  driver: SqliteDriver,
  snapshot: PracticeSessionSnapshot,
): void {
  drillSessionSnapshots.set(driver, snapshot);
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

/** 持久主观题草稿条目（M3.5-D / C-B01）：带题目内容签名，防题包改题后串题。 */
interface PersistedQuestionDraft {
  readonly text: string;
  readonly signature: string;
  readonly updatedAtMs: number;
}

/** 宽松解析持久草稿表：脏条目直接丢弃，绝不因此废掉整张表。 */
function parsePersistedQuestionDrafts(
  raw: string | null,
): Record<string, PersistedQuestionDraft> {
  if (raw === null) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) {
    return {};
  }
  const result: Record<string, PersistedQuestionDraft> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!isRecord(value)) {
      continue;
    }
    const text = value.text;
    const signature = value.signature;
    const updatedAtMs = value.updatedAtMs;
    if (typeof text !== 'string' || text.trim().length === 0) {
      continue;
    }
    if (typeof signature !== 'string' || signature.trim().length === 0) {
      continue;
    }
    if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)) {
      continue;
    }
    result[key] = { text: text.trim(), signature, updatedAtMs };
  }
  return result;
}

/** 快照是否已包含已答记录或未提交草稿（用于判断旧快照补签是否早于书包升级）。 */
function snapshotHasProgress(snapshot: PracticeSessionSnapshot): boolean {
  return (
    Object.keys(snapshot.answers).length > 0 ||
    Object.keys(snapshot.draftTexts ?? {}).length > 0
  );
}

/** 写回持久草稿表（单条 upsert）。 */
async function writePersistedQuestionDrafts(
  executor: SqliteTransactionExecutor,
  drafts: Readonly<Record<string, PersistedQuestionDraft>>,
  nowMs: number,
): Promise<void> {
  await writeAppMeta(
    executor,
    APP_META_KEYS.practiceQuestionDrafts,
    JSON.stringify(drafts),
    nowMs,
  );
}

/** 在删书事务内清理命中该书的断点及草稿。 */
export async function clearPracticeStateForBookInTransaction(
  tx: SqliteTransactionExecutor,
  bookId: string,
  nowMs: number,
): Promise<void> {
  const snapshot = parseSessionSnapshot(await readAppMeta(tx, APP_META_KEYS.practiceActiveSession));
  if (snapshot !== null && sessionIncludesBook(snapshot, bookId)) {
    await tx.run('DELETE FROM app_meta WHERE key = ?', [APP_META_KEYS.practiceActiveSession]);
  }

  const raw = await readAppMeta(tx, APP_META_KEYS.practiceQuestionDrafts);
  if (raw === null) {
    return;
  }
  let drafts: unknown;
  try {
    drafts = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(drafts)) {
    return;
  }
  const entries = Object.entries(drafts);
  const remaining = entries.filter(([key]) => parsePracticeAnswerKey(key)?.bookId !== bookId);
  if (remaining.length !== entries.length) {
    await writeAppMeta(tx, APP_META_KEYS.practiceQuestionDrafts, JSON.stringify(Object.fromEntries(remaining)), nowMs);
  }
}

/** 事务内删除某题的持久草稿（若存在）。 */
async function deletePersistedQuestionDraft(
  executor: SqliteTransactionExecutor,
  answerKey: string,
  nowMs: number,
): Promise<void> {
  const raw = await readAppMeta(executor, APP_META_KEYS.practiceQuestionDrafts);
  const persisted = parsePersistedQuestionDrafts(raw);
  if (persisted[answerKey] === undefined) {
    return;
  }
  delete persisted[answerKey];
  await writePersistedQuestionDrafts(executor, persisted, nowMs);
}

/**
 * 题目内容签名：`` `${type}:${content_hash}` ``（M-10）。
 *
 * `content_hash` 缺失（旧库 / 兜底路径）时用空串占位：只要组卷与提交两侧都走同一
 * 函数，签名就保持稳定，不会误判成「题包被改写」。
 */
function questionContentSignature(row: QuestionRow): string {
  return `${row.type}:${row.content_hash ?? ''}`;
}

/** 把单条题目行映射成 UI 可直接渲染的题目视图。 */
function toPracticeQuestionItem(
  row: QuestionRow,
  source: PracticeQuestionSource,
  chapterWindows: ReadonlyMap<string, ReadonlyMap<number, number>>,
): PracticeQuestionItem | null {
  if (!isPracticeQuestionType(row.type)) {
    return null;
  }
  let options: string[];
  let correctOptionIndex: number | null;
  let referenceAnswer = '';
  let rubric: string[] = [];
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
  } else if (row.type === 'true_false') {
    options = [...TRUE_FALSE_OPTIONS];
    if (row.correct_boolean !== 0 && row.correct_boolean !== 1) {
      return null;
    }
    correctOptionIndex = row.correct_boolean === 1 ? 0 : 1;
  } else {
    // 主观题：无选项、无正确项；参考答案与评分细则供作答页展示与 AI 评分使用。
    options = [];
    correctOptionIndex = null;
    referenceAnswer = row.reference_answer.trim();
    rubric = normalizeRubric(row.rubric_json, row.reference_answer, row.prompt);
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
    referenceAnswer,
    rubric,
    source,
    stale: row.stale === 1,
    evidence,
  };
}

/** 按作用域键读取全部仍有效的活跃可练题（丢失任何一题即视为会话失效）。 */
async function readSessionQuestions(
  executor: SqliteTransactionExecutor,
  items: readonly PracticeQuestionKey[],
): Promise<Map<string, QuestionRow>> {
  const rows = new Map<string, QuestionRow>();
  for (const key of items) {
    const row = await executor.getFirst<QuestionRow>(
      `SELECT q.book_id, b.title AS book_title, q.id, q.sort_order, q.type, q.prompt,
              q.options_json, q.correct_option_index, q.correct_boolean, q.rubric_json,
              q.reference_answer, q.explanation,
              q.evidence_quote, q.chapter_index, q.evidence_chapter_index,
              q.evidence_paragraph_index, q.aligned_chapter_index, q.aligned_paragraph_index,
              q.stale, b.kind AS book_kind, b.updated_at_ms AS book_updated_at_ms,
              q.alignment_status, q.content_hash
         FROM questions q
         JOIN books b ON b.id = q.book_id AND b.archived = 0
        WHERE q.book_id = ? AND q.id = ? AND q.archived = 0
          AND q.type IN ('single_choice', 'true_false', 'subjective')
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
    // M-10：题包在会话中途被热升级改写（题型 / 内容哈希变化）时，旧会话必须安全
    // 失效 —— 返回 null 让调用方重抽新卷，绝不拿旧选项 / 旧题型硬判新题。
    const expectedSignature = snapshot.itemSignatures?.[answerKey];
    if (expectedSignature !== undefined && expectedSignature !== questionContentSignature(row)) {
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
  /** 小测题型筛选（VAN-323）：null / 省略 = 全部题型。 */
  readonly scopeQuestionType?: PracticeQuestionType | null;
  /** 今日本地日历日 `YYYY-MM-DD`（SRS 到期判定基准）。 */
  readonly localDate: string;
  /** true = 无条件新开一轮（“再来一组 5 题”）。 */
  readonly forceNew?: boolean;
  /** 知识卡「练关联题」直达：优先排入这些题。 */
  readonly seedQuestions?: readonly PracticeQuestionKey[];
  /** true = 错题复习队列专用：只取到期错题，跳过会话恢复且不补新题。 */
  readonly dueOnly?: boolean;
  /**
   * true = 「现在练一遍」练习模式：只练 `seedQuestions` 点名的题，
   * 来源一律标成 `drill`；跳过会话恢复、不补任何题。
   *
   * 练习模式下的会话**只驻内存**（UX-02）：不写 `app_meta.practice_active_session`，
   * 绝不覆盖 / 清除磁盘上未完成的普通练习快照；作答也不写 `quiz_attempts`、
   * 不入队 `quiz_attempt`、不改复习排期。
   */
  readonly drill?: boolean;
  readonly limit?: number;
  readonly nowMs?: number;
  /**
   * 落盘提交闸（M3.5-C / R-B04）：在真正写入新快照之前调用。
   *
   * 调用方（训练场控制器）用它传「代数未变且仍挂载」的判定；返回 false 时本函数
   * 直接返回 null，**绝不写入** `app_meta.practice_active_session` —— 用户快切书目
   * 时，迟到的旧组卷结果绝不会污染数据库里的活跃会话。
   */
  readonly shouldCommit?: () => boolean;
}

/**
 * 无签名旧快照保存之后，题包是否已被升级改题（M3.5-D / C-M03）。
 *
 * 仅靠 `row.stale === 1` 不足以识别「同版本重放改了解析 / 正文哈希被改」等场景；
 * 快照存有已答 / 草稿进度时，若书行 `updated_at_ms` 晚于快照保存时间，
 * 就无法安全地把新题签名钉进旧作答快照（题可能已被改写），必须判失效重抽。
 */
function snapshotModifiedSinceSaved(
  snapshot: PracticeSessionSnapshot,
  rows: ReadonlyMap<string, QuestionRow>,
): boolean {
  const hasProgress = snapshotHasProgress(snapshot);
  for (const row of rows.values()) {
    if (row.stale === 1) {
      return true;
    }
    if (hasProgress && row.book_updated_at_ms > snapshot.updatedAtMs) {
      return true;
    }
  }
  return false;
}

/**
 * 按当前库内行计算每题内容签名；任一题缺行或旧快照已早于书包升级返回 null。
 *
 * 仅用于「无签名旧快照」的首次恢复补齐：把当前库内真实签名钉进快照后落盘，
 * 后续热升级即可 100% 识别改题，同时不丢未完成进度。
 */
function computeItemSignatures(
  snapshot: PracticeSessionSnapshot,
  rows: ReadonlyMap<string, QuestionRow>,
): Record<string, string> | null {
  if (rows.size !== snapshot.items.length) {
    return null;
  }
  if (snapshotModifiedSinceSaved(snapshot, rows)) {
    return null;
  }
  const signatures: Record<string, string> = {};
  for (const key of snapshot.items) {
    const answerKey = practiceAnswerKey(key.bookId, key.questionId);
    const row = rows.get(answerKey);
    if (row === undefined) {
      return null;
    }
    signatures[answerKey] = questionContentSignature(row);
  }
  return signatures;
}

/**
 * 无签名旧快照 → 补齐签名并事务条件写回；已有签名原样返回。
 *
 * M3.5-D / C-B02：写回包在单笔事务里重读活跃快照，必须仍满足
 * 「非空、同 sessionId、同 revision、仍无 itemSignatures」才落盘并 `revision + 1`；
 * 若期间已被新会话 B 替换 / 推进，绝不覆写数据库，直接返回当前 call 方应视为失败（null）。
 *
 * 返回 null 表示题目已缺行 / 旧快照早于书包升级（C-M03）/ 事务内条件不再成立。
 */
async function ensureSnapshotSignatures(
  driver: SqliteDriver,
  snapshot: PracticeSessionSnapshot,
  rows: ReadonlyMap<string, QuestionRow>,
  nowMs: number,
  shouldCommit?: () => boolean,
): Promise<PracticeSessionSnapshot | null> {
  if (snapshot.itemSignatures !== undefined) {
    return snapshot;
  }
  if (shouldCommit !== undefined && !shouldCommit()) {
    return null;
  }
  const signatures = computeItemSignatures(snapshot, rows);
  if (signatures === null) {
    return null;
  }
  return driver.withTransaction(async (tx): Promise<PracticeSessionSnapshot | null> => {
    if (shouldCommit !== undefined && !shouldCommit()) {
      return null;
    }
    const raw = await readAppMeta(tx, APP_META_KEYS.practiceActiveSession);
    const current = parseSessionSnapshot(raw);
    if (current === null) {
      return null;
    }
    if (current.sessionId !== snapshot.sessionId) {
      return null;
    }
    if ((current.revision ?? 0) !== (snapshot.revision ?? 0)) {
      return null;
    }
    if (current.itemSignatures !== undefined) {
      // 已被并发补签：只要签名一致，直接视作成功结果返回；否则判失效。
      const same =
        Object.keys(current.itemSignatures).length === Object.keys(signatures).length &&
        Object.entries(signatures).every(
          ([key, value]) => current.itemSignatures?.[key] === value,
        );
      return same ? current : null;
    }
    const next: PracticeSessionSnapshot = {
      ...current,
      itemSignatures: signatures,
      revision: (current.revision ?? 0) + 1,
    };
    await writePracticeSessionSnapshot(tx, next, nowMs);
    return next;
  });
}

/**
 * 提交路径上的签名按需补算（M3.5-C / R-M06 / M3.5-D / C-M03）。
 *
 * 极少数路径下会话快照可能仍是升级前的无签名旧格式（未经 restore / loadOrStart
 * 补齐）；提交时若直接跳过签名校验，题包热升级改写后就会拿旧判分字段硬判新题。
 * 这里按当前库内全部题行现场补算完整签名（不落盘，随本次提交快照一起写回）；
 * 任一题已缺行或旧快照保存后书包已被升级修改，直接判会话失效，由控制器自动重抽。
 */
async function resolveSnapshotSignaturesForSubmit(
  tx: SqliteTransactionExecutor,
  snapshot: PracticeSessionSnapshot,
): Promise<PracticeSessionSnapshot> {
  if (snapshot.itemSignatures !== undefined) {
    return snapshot;
  }
  const rows = await readSessionQuestions(tx, snapshot.items);
  if (rows.size !== snapshot.items.length) {
    throw new PracticeSessionInvalidatedError(
      'question_missing',
      '这道题已从题包中移除，已为你刷新本组练习',
    );
  }
  if (snapshotModifiedSinceSaved(snapshot, rows)) {
    throw new PracticeSessionInvalidatedError(
      'content_changed',
      '这道题在练习途中更新了，请重新开始这一组',
    );
  }
  const signatures = computeItemSignatures(snapshot, rows);
  if (signatures === null) {
    throw new PracticeSessionInvalidatedError(
      'question_missing',
      '这道题已从题包中移除，已为你刷新本组练习',
    );
  }
  return { ...snapshot, itemSignatures: signatures };
}

/**
 * 严格「被动恢复」既有未完成会话（M-08）。
 *
 * 与 `loadOrStartPracticeSession` 的关键区别：**绝不新建快照、绝不覆盖既有快照**
 * （唯一例外：无签名的升级前旧快照，会按当前库内行补齐 `itemSignatures` 后写回，
 * 既不丢未完成进度、又让后续热升级 100% 可识别）。
 *
 * - 无快照 / 快照已完成 → `null`；
 * - 题目已失效或被题包改写（M-10 内容签名不一致）→ `null`；
 * - 有效且未完成 → 原样恢复，并保留快照自身的 `scopeBookId`
 *   （无视调用方当前默认作用域）。
 */
export interface RestorePracticeSessionOptions {
  /**
   * 落盘提交闸（M3.5-D / C-B02）：仅在无签名旧快照补签写回前检查。
   * 返回 false 时不写数据库并返回 null，避免过期挂载覆盖新会话。
   */
  readonly shouldCommit?: () => boolean;
}

export async function restorePracticeSession(
  driver: SqliteDriver,
  options: RestorePracticeSessionOptions = {},
): Promise<PracticeSession | null> {
  const existing = await loadPracticeSessionSnapshot(driver);
  // 练习模式是只属于本轮的临时会话：重启后绝不把它当成可恢复的普通会话。
  if (existing === null || existing.completed || isDrillSnapshot(existing)) {
    return null;
  }
  const rows = await readSessionQuestions(driver, existing.items);
  if (rows.size !== existing.items.length) {
    return null;
  }
  const chapterWindows = await readChapterWindows(driver);
  const questions = buildSessionQuestions(existing, rows, chapterWindows);
  if (questions === null) {
    return null;
  }
  const backfilled = await ensureSnapshotSignatures(
    driver,
    existing,
    rows,
    existing.updatedAtMs,
    options.shouldCommit,
  );
  if (backfilled === null) {
    return null;
  }
  const currentQuestions =
    backfilled === existing
      ? questions
      : buildSessionQuestions(backfilled, rows, chapterWindows);
  if (currentQuestions === null) {
    return null;
  }
  return { snapshot: backfilled, questions: currentQuestions, resumed: true };
}

/**
 * 恢复或新开一轮微练。
 *
 * - `forceNew`、传入 `seedQuestions` 或 `dueOnly` 时一律新开；
 * - 否则若存在未完成会话、作用域一致且所有题仍有效，100% 原样恢复
 *   （`sessionId` / 题序 / `currentIndex` / `answers` / `draftTexts`）；
 * - `dueOnly` 只取到期错题交集，交集为空返回 null（UI 展示「今日已复习完」）；
 * - `drill` 只取 `seedQuestions` 点名的题（来源全为 `drill`），点名的题都不可练时
 *   返回 null；练习模式跳过会话恢复，且只驻内存、不写磁盘快照（UX-02）；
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
  const normalizedQuestionType = normalizePracticeQuestionType(options.scopeQuestionType);
  const seeds = options.seedQuestions ?? [];
  const dueOnly = options.dueOnly === true;
  const drill = options.drill === true;
  const limit = options.limit ?? DEFAULT_PRACTICE_LIMIT;
  const nowMs = options.nowMs ?? Date.now();

  if (!dueOnly && !drill && options.forceNew !== true && seeds.length === 0) {
    const existing = await loadPracticeSessionSnapshot(driver);
    if (
      existing !== null &&
      !existing.completed &&
      // 练习模式是只属于本轮的临时会话：重启后绝不把它当成可恢复的普通会话。
      !isDrillSnapshot(existing) &&
      existing.scopeBookId === normalizedScope &&
      // VAN-323：作用域与题型筛选必须同时一致才允许恢复旧快照。
      (existing.scopeQuestionType ?? null) === normalizedQuestionType
    ) {
      const rows = await readSessionQuestions(driver, existing.items);
      if (rows.size === existing.items.length) {
        const chapterWindows = await readChapterWindows(driver);
        const questions = buildSessionQuestions(existing, rows, chapterWindows);
        if (questions !== null) {
          // 无签名旧快照：按当前库内行补齐并落盘（不丢进度、后续热升级可识别）。
          const backfilled = await ensureSnapshotSignatures(
            driver,
            existing,
            rows,
            existing.updatedAtMs,
            options.shouldCommit,
          );
          if (backfilled !== null) {
            const restoredQuestions =
              backfilled === existing
                ? questions
                : buildSessionQuestions(backfilled, rows, chapterWindows);
            if (restoredQuestions !== null) {
              return { snapshot: backfilled, questions: restoredQuestions, resumed: true };
            }
          }
        }
      }
    }
  }

  const composed = await composePracticeSession(driver, {
    scopeBookId: normalizedScope,
    localDate: options.localDate,
    seedQuestions: seeds,
    limit,
    dueOnly,
    drill,
    scopeQuestionType: normalizedQuestionType,
  });
  if (composed.picked.length === 0) {
    return null;
  }
  const items = composed.picked.map((entry) => entry.item.key);
  const sources: Record<string, PracticeQuestionSource> = {};
  const itemSignatures: Record<string, string> = {};
  for (const entry of composed.picked) {
    const answerKey = practiceAnswerKey(entry.item.key.bookId, entry.item.key.questionId);
    sources[answerKey] = entry.source;
    // M-10：把组卷那一刻的题型 + 内容哈希钉进快照，后续任何改写都能被识别。
    itemSignatures[answerKey] = questionContentSignature(entry.item.row);
  }
  // M3.5-D / C-B01：热升级重抽 / 切换会话时，把未变题已落盘的主观草稿带入新快照。
  // 签名不一致的旧草稿自动忽略并清理，绝不串题；未抽进本轮的草稿仍安全留在持久表里。
  // 练习模式（drill）**绝不**读写持久草稿表：练习只属于这一轮，不带走也不清理任何历史草稿。
  const previousRaw = drill
    ? null
    : await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts);
  const persistedDrafts = parsePersistedQuestionDrafts(previousRaw);
  const previousSnapshot = drill ? null : await loadPracticeSessionSnapshot(driver);
  const previousDraftTexts = previousSnapshot?.draftTexts ?? {};
  const rowByAnswerKey = new Map<string, QuestionRow>();
  for (const entry of composed.picked) {
    rowByAnswerKey.set(
      practiceAnswerKey(entry.item.key.bookId, entry.item.key.questionId),
      entry.item.row,
    );
  }
  let persistedChanged = false;
  if (!drill && Object.keys(previousDraftTexts).length > 0 && previousSnapshot !== null) {
    for (const [answerKey, text] of Object.entries(previousDraftTexts)) {
      const trimmed = text.trim();
      if (trimmed.length === 0 || persistedDrafts[answerKey] !== undefined) {
        continue;
      }
      const signature = itemSignatures[answerKey];
      const row = rowByAnswerKey.get(answerKey);
      if (signature === undefined || row === undefined) {
        continue;
      }
      const oldSignature = previousSnapshot.itemSignatures?.[answerKey];
      const signatureMatches =
        oldSignature !== undefined
          ? oldSignature === signature
          : row.stale !== 1 && row.book_updated_at_ms <= previousSnapshot.updatedAtMs;
      if (!signatureMatches) {
        continue;
      }
      persistedDrafts[answerKey] = {
        text: trimmed,
        signature,
        updatedAtMs: previousSnapshot.updatedAtMs,
      };
      persistedChanged = true;
    }
  }
  const draftTexts: Record<string, string> = {};
  // 练习模式（drill）：本轮快照不带任何持久草稿（不带入、不清理持久表）。
  if (!drill) {
    for (const [answerKey, draft] of Object.entries(persistedDrafts)) {
      const signature = itemSignatures[answerKey];
      if (signature === undefined) {
        // 本轮没抽到该题：草稿留在持久表里，下次抽到自动恢复。
        continue;
      }
      if (signature !== draft.signature) {
        // 判分内容已改写：旧草稿自动清理，绝不串题。
        delete persistedDrafts[answerKey];
        persistedChanged = true;
        continue;
      }
      draftTexts[answerKey] = draft.text;
    }
  }
  const snapshot: PracticeSessionSnapshot = {
    sessionId: generateUuidV4(),
    scopeBookId: normalizedScope,
    scopeQuestionType: normalizedQuestionType,
    items,
    currentIndex: 0,
    completed: false,
    answers: {},
    sources,
    draftTexts,
    revision: 1,
    itemSignatures,
    updatedAtMs: nowMs,
  };
  // M3.5-C / R-B04：先按新快照读回题目并校验（避免「先污染再返回 null」），
  // 校验成功且调用方代数未变时才落盘；用户已切走则绝不触碰活跃会话。
  const rows = await readSessionQuestions(driver, items);
  const chapterWindows = await readChapterWindows(driver);
  const questions = buildSessionQuestions(snapshot, rows, chapterWindows);
  if (questions === null) {
    // 组卷与读回之间题包被并发降级：不落盘、不返回半截会话，交给 UI 展示空状态。
    return null;
  }
  if (options.shouldCommit !== undefined && !options.shouldCommit()) {
    return null;
  }
  // UX-02：drill 只驻内存，绝不覆写 / 清除磁盘上的普通练习快照。
  if (drill) {
    setDrillSessionSnapshot(driver, snapshot);
    return { snapshot, questions, resumed: false };
  }
  await driver.withTransaction(async (tx) => {
    await writePracticeSessionSnapshot(tx, snapshot, nowMs);
    if (persistedChanged) {
      await writePersistedQuestionDrafts(tx, persistedDrafts, nowMs);
    }
  });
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

/** 纯计算：按输入推进快照游标；无变化时原样返回同一对象。 */
function buildAdvancedCursorSnapshot(
  snapshot: PracticeSessionSnapshot,
  input: AdvancePracticeCursorInput,
  nowMs: number,
): PracticeSessionSnapshot {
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
  return {
    ...snapshot,
    currentIndex: nextIndex,
    completed,
    // M-09：每次快照更新都推进单调版本号，异步回包据此拒绝陈旧覆盖。
    revision: (snapshot.revision ?? 0) + 1,
    updatedAtMs: nowMs,
  };
}

/**
 * 推进会话游标并立即持久化（drill 只推进内存快照，不碰磁盘）。
 *
 * 停在未作答的第 3 题时强杀重启仍精准落在第 3 题（而不是退回第 2 题）。
 */
export async function advancePracticeSessionCursor(
  driver: SqliteDriver,
  input: AdvancePracticeCursorInput,
): Promise<PracticeSessionSnapshot> {
  const nowMs = input.nowMs ?? Date.now();
  // UX-02：drill 只改内存状态，不读写磁盘普通练习快照。
  const drillSnapshot = readDrillSessionSnapshot(driver, input.sessionId);
  if (drillSnapshot !== null) {
    const next = buildAdvancedCursorSnapshot(drillSnapshot, input, nowMs);
    if (next !== drillSnapshot) {
      writeDrillSessionSnapshot(driver, input.sessionId, next);
    }
    return next;
  }
  return driver.withTransaction(async (tx) => {
    const raw = await readAppMeta(tx, APP_META_KEYS.practiceActiveSession);
    const snapshot = parseSessionSnapshot(raw);
    if (snapshot === null) {
      throw new Error('advancePracticeSessionCursor：没有可推进的微练会话');
    }
    const next = buildAdvancedCursorSnapshot(snapshot, input, nowMs);
    if (next === snapshot) {
      return snapshot;
    }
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
  throw new Error(`该入口只判客观 / 判断题，收到题型 ${question.type}`);
}

/** drill 客观题提交：只推进内存快照，零磁盘写入、零同步事件。 */
async function submitDrillObjectiveAttempt(
  driver: SqliteDriver,
  input: SubmitObjectiveAttemptInput,
  snapshot: PracticeSessionSnapshot,
): Promise<PracticeSubmitResult> {
  const answerKey = practiceAnswerKey(input.bookId, input.questionId);
  if (!snapshot.items.some((item) => practiceAnswerKey(item.bookId, item.questionId) === answerKey)) {
    throw new Error('submitObjectiveAttempt：该题不属于当前会话');
  }
  const activeSnapshot =
    snapshot.itemSignatures === undefined
      ? await resolveSnapshotSignaturesForSubmit(driver, snapshot)
      : snapshot;
  const rows = await readSessionQuestions(driver, [input]);
  const row = rows.get(answerKey);
  if (row === undefined) {
    throw new PracticeSessionInvalidatedError(
      'question_missing',
      'submitObjectiveAttempt：这道题已从题包中移除，已为你刷新本组练习',
    );
  }
  const expectedSignature = activeSnapshot.itemSignatures?.[answerKey];
  if (expectedSignature !== undefined && expectedSignature !== questionContentSignature(row)) {
    throw new PracticeSessionInvalidatedError(
      'content_changed',
      'submitObjectiveAttempt：这道题在练习途中更新了，请重新开始这一组',
    );
  }
  const chapterWindows = await readChapterWindows(driver);
  const source = activeSnapshot.sources[answerKey] ?? 'new';
  const question = toPracticeQuestionItem(row, source, chapterWindows);
  if (question === null) {
    throw new Error('submitObjectiveAttempt：题目数据不完整，无法判分');
  }
  const existing = activeSnapshot.answers[answerKey];
  if (existing !== undefined) {
    return { answer: existing, alreadyAnswered: true, snapshot: activeSnapshot, question };
  }
  const graded = gradeObjectiveAnswer(question, {
    selectedOptionIndex: input.selectedOptionIndex ?? null,
    selectedBoolean: input.selectedBoolean ?? null,
  });
  const nowMs = input.nowMs ?? Date.now();
  const answer: PracticeSessionAnswer = {
    selectedOptionIndex: graded.selectedOptionIndex,
    selectedBoolean: graded.selectedBoolean,
    isCorrect: graded.isCorrect,
    // 练习模式零副作用：本地唯一 id，不对应任何 outbox / quiz_attempts 行。
    clientEventId: generateUuidV4(),
    answeredAtMs: nowMs,
    isNewMistake: false,
    userAnswerText: null,
    aiScore: null,
    aiFeedback: null,
    selfRatedMastered: null,
  };
  const next: PracticeSessionSnapshot = {
    ...activeSnapshot,
    answers: { ...activeSnapshot.answers, [answerKey]: answer },
    revision: (activeSnapshot.revision ?? 0) + 1,
    updatedAtMs: nowMs,
  };
  writeDrillSessionSnapshot(driver, input.sessionId, next);
  return { answer, alreadyAnswered: false, snapshot: next, question };
}

/**
 * 提交一道客观 / 判断题：本地即时判分，单笔事务原子落库。
 *
 * 幂等：同一会话内该题已有作答记录时直接返回既有判分结果，
 * 绝不重复入队 `quiz_attempt`、绝不重复插入 `quiz_attempts`。
 *
 * 练习模式（该题来源为 `drill`）：只更新内存会话快照与本地判分，
 * **不 INSERT `quiz_attempts`、不入队 `quiz_attempt`、不写 / 不清持久草稿、不写磁盘快照**，
 * `isNewMistake` 恒为 false —— 因此绝不改复习排期、绝不加积分、绝不产生云端事件。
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
  // UX-02：drill 驻内存，提交只更新内存快照，绝不走磁盘事务。
  const drillSnapshot = readDrillSessionSnapshot(driver, input.sessionId);
  if (drillSnapshot !== null) {
    return submitDrillObjectiveAttempt(driver, input, drillSnapshot);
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
      // R-M06：半截 / 无签名旧快照在提交前按当前库内行现场补算签名；
      // 任一题已缺行直接判会话失效（结构化错误 → 控制器自动重抽）。
      const activeSnapshot =
        snapshot.itemSignatures === undefined
          ? await resolveSnapshotSignaturesForSubmit(tx, snapshot)
          : snapshot;
      const rows = await readSessionQuestions(tx, [input]);
      const row = rows.get(answerKey);
      if (row === undefined) {
        // M3.5-C / R-M06：题目被删 / 归档 / 对齐失效 → 结构化失效错误，控制器自动重抽。
        throw new PracticeSessionInvalidatedError(
          'question_missing',
          'submitObjectiveAttempt：这道题已从题包中移除，已为你刷新本组练习',
        );
      }
      // M-10：题包在会话中途被热升级改写（题型 / 内容哈希变化）时拒绝判分，
      // 由 `usePractice` 捕获后温和提示并刷新当前会话。
      const expectedSignature = activeSnapshot.itemSignatures?.[answerKey];
      if (expectedSignature !== undefined && expectedSignature !== questionContentSignature(row)) {
        throw new PracticeSessionInvalidatedError(
          'content_changed',
          'submitObjectiveAttempt：这道题在练习途中更新了，请重新开始这一组',
        );
      }
      const chapterWindows = await readChapterWindows(tx);
      const source = activeSnapshot.sources[answerKey] ?? 'new';
      const question = toPracticeQuestionItem(row, source, chapterWindows);
      if (question === null) {
        throw new Error('submitObjectiveAttempt：题目数据不完整，无法判分');
      }
      const existing = activeSnapshot.answers[answerKey];
      if (existing !== undefined) {
        return { answer: existing, alreadyAnswered: true, snapshot: activeSnapshot, question };
      }
      const graded = gradeObjectiveAnswer(question, {
        selectedOptionIndex: input.selectedOptionIndex ?? null,
        selectedBoolean: input.selectedBoolean ?? null,
      });
      // 练习模式判定只看本轮快照里这道题的来源；旧快照 / 普通练习一律按非练习处理。
      const drill = isDrillAnswerKey(activeSnapshot, answerKey);
      const isNewMistake = drill
        ? false
        : !(await readSingleAttemptHistory(tx, input.bookId, input.questionId)).wrongBefore &&
          !graded.isCorrect;
      let clientEventId: string;
      if (drill) {
        // 练习模式：零业务副作用 —— 不入队 quiz_attempt、不 INSERT quiz_attempts。
        // 快照里的 clientEventId 只是本轮作答的本地唯一标识，不对应任何 outbox 行。
        clientEventId = generateUuidV4();
      } else {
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
        clientEventId = event.clientEventId;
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
      }
      const answer: PracticeSessionAnswer = {
        selectedOptionIndex: graded.selectedOptionIndex,
        selectedBoolean: graded.selectedBoolean,
        isCorrect: graded.isCorrect,
        clientEventId,
        answeredAtMs: nowMs,
        isNewMistake,
        userAnswerText: null,
        aiScore: null,
        aiFeedback: null,
        selfRatedMastered: null,
      };
      const next: PracticeSessionSnapshot = {
        ...activeSnapshot,
        answers: { ...activeSnapshot.answers, [answerKey]: answer },
        revision: (activeSnapshot.revision ?? 0) + 1,
        updatedAtMs: nowMs,
      };
      await writePracticeSessionSnapshot(tx, next, nowMs);
      // 判分落盘即清掉该题持久草稿（与快照 `draftTexts` 同事务）。
      // 练习模式绝不触碰持久草稿表：那属于真实的练习记录，不属于这一轮练习。
      if (!drill) {
        await deletePersistedQuestionDraft(tx, answerKey, nowMs);
      }
      return { answer, alreadyAnswered: false, snapshot: next, question };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 主观题草稿（不产生同步事件）                                         */
/* ------------------------------------------------------------------ */

/** `savePracticeDraft` 入参。 */
export interface SavePracticeDraftInput {
  readonly sessionId: string;
  readonly bookId: string;
  readonly questionId: string;
  /** trim 后为空 = 清除该题草稿。 */
  readonly text: string;
  readonly nowMs?: number;
}

/**
 * 保存主观题草稿（单笔事务，只写 `app_meta` 会话快照）。
 *
 * 为什么单独一个入口：草稿是「用户还在打字」的高频写，绝不能顺手产生
 * 同步事件或写 `quiz_attempts`；因此这里**不**走 `executeAtomicSyncWrite`，
 * 只做快照 upsert，幂等且零事件。
 *
 * 语义：
 * - 会话 id 不符 / 题不属于当前会话 → throw（拒绝把草稿写进别的会话）；
 * - 该题已作答 → 原样返回快照（已判分的题不再接受草稿，避免覆盖判分记录）；
 * - `text.trim()` 为空 → 删除该键；否则写入 trim 后文本；
 * - 始终显式写 `draftTexts`（空表写 `{}`），避免 `...snapshot` 残留旧草稿；
 * - 练习模式（该题来源为 `drill`）只写本轮快照，**绝不**读写持久草稿表：
 *   练习不带走、也不清理任何真实练习记录里的草稿。
 */
export async function savePracticeDraft(
  driver: SqliteDriver,
  input: SavePracticeDraftInput,
): Promise<PracticeSessionSnapshot> {
  const answerKey = practiceAnswerKey(input.bookId, input.questionId);
  const nowMs = input.nowMs ?? Date.now();
  // UX-02：drill 草稿只改内存快照，不读写磁盘普通练习快照与持久草稿表。
  const drillSnapshot = readDrillSessionSnapshot(driver, input.sessionId);
  if (drillSnapshot !== null) {
    if (
      !drillSnapshot.items.some(
        (item) => practiceAnswerKey(item.bookId, item.questionId) === answerKey,
      )
    ) {
      throw new Error('savePracticeDraft：该题不属于当前会话');
    }
    if (drillSnapshot.answers[answerKey] !== undefined) {
      return drillSnapshot;
    }
    const drafts: Record<string, string> = { ...(drillSnapshot.draftTexts ?? {}) };
    const trimmed = input.text.trim();
    if (trimmed.length === 0) {
      delete drafts[answerKey];
    } else {
      drafts[answerKey] = trimmed;
    }
    const next: PracticeSessionSnapshot = {
      ...drillSnapshot,
      draftTexts: drafts,
      revision: (drillSnapshot.revision ?? 0) + 1,
      updatedAtMs: nowMs,
    };
    writeDrillSessionSnapshot(driver, input.sessionId, next);
    return next;
  }
  return driver.withTransaction(async (tx) => {
    const raw = await readAppMeta(tx, APP_META_KEYS.practiceActiveSession);
    const snapshot = parseSessionSnapshot(raw);
    if (snapshot === null) {
      throw new Error('savePracticeDraft：没有进行中的微练会话');
    }
    if (snapshot.sessionId !== input.sessionId) {
      throw new Error('savePracticeDraft：会话已切换，拒绝写入旧会话的草稿');
    }
    if (
      !snapshot.items.some(
        (item) => practiceAnswerKey(item.bookId, item.questionId) === answerKey,
      )
    ) {
      throw new Error('savePracticeDraft：该题不属于当前会话');
    }
    if (snapshot.answers[answerKey] !== undefined) {
      // 已作答的题不接受草稿：判分记录是事实，不能被后续输入覆盖。
      return snapshot;
    }
    const drill = isDrillAnswerKey(snapshot, answerKey);
    const drafts: Record<string, string> = { ...(snapshot.draftTexts ?? {}) };
    const trimmed = input.text.trim();
    if (trimmed.length === 0) {
      delete drafts[answerKey];
    } else {
      drafts[answerKey] = trimmed;
    }
    const next: PracticeSessionSnapshot = {
      ...snapshot,
      // 显式覆盖为最新草稿表（可为空对象）：否则 `...snapshot` 里的旧草稿会残留。
      draftTexts: drafts,
      revision: (snapshot.revision ?? 0) + 1,
      updatedAtMs: nowMs,
    };
    await writePracticeSessionSnapshot(tx, next, nowMs);
    if (drill) {
      // 练习模式到此为止：持久草稿表属于真实练习记录，练习绝不触碰。
      return next;
    }
    // M3.5-D / C-B01：同步维护持久草稿表（带当前题行内容签名）。
    const persistedRaw = await readAppMeta(tx, APP_META_KEYS.practiceQuestionDrafts);
    const persisted = parsePersistedQuestionDrafts(persistedRaw);
    if (trimmed.length === 0) {
      if (persisted[answerKey] !== undefined) {
        delete persisted[answerKey];
        await writePersistedQuestionDrafts(tx, persisted, nowMs);
      }
    } else {
      // 读当前题行计算签名；若题已被归档 / 移除，至少保留快照草稿、不写坏持久表。
      const row = await tx.getFirst<QuestionRow>(
        `SELECT q.book_id, b.title AS book_title, q.id, q.sort_order, q.type, q.prompt,
                q.options_json, q.correct_option_index, q.correct_boolean, q.rubric_json,
                q.reference_answer, q.explanation,
                q.evidence_quote, q.chapter_index, q.evidence_chapter_index,
                q.evidence_paragraph_index, q.aligned_chapter_index, q.aligned_paragraph_index,
                q.stale, b.kind AS book_kind, b.updated_at_ms AS book_updated_at_ms,
                q.alignment_status, q.content_hash
           FROM questions q
           JOIN books b ON b.id = q.book_id AND b.archived = 0
          WHERE q.book_id = ? AND q.id = ? AND q.archived = 0
            AND q.type IN ('single_choice', 'true_false', 'subjective')
            AND q.alignment_status != 'unmatched'`,
        [input.bookId, input.questionId],
      );
      if (row !== null) {
        const signature = questionContentSignature(row);
        const existingDraft = persisted[answerKey];
        if (
          existingDraft === undefined ||
          existingDraft.signature !== signature ||
          existingDraft.text !== trimmed
        ) {
          persisted[answerKey] = { text: trimmed, signature, updatedAtMs: nowMs };
          await writePersistedQuestionDrafts(tx, persisted, nowMs);
        }
      }
    }
    return next;
  });
}

/* ------------------------------------------------------------------ */
/* 主观题判分提交（AI / 自评双轨）                                      */
/* ------------------------------------------------------------------ */

/** `submitSubjectiveAttempt` 入参。 */
export interface SubmitSubjectiveAttemptInput {
  readonly sessionId: string;
  readonly bookId: string;
  readonly questionId: string;
  readonly userAnswerText: string;
  readonly localDate: string;
  readonly nowMs?: number;
  readonly grade:
    | {
        readonly mode: 'ai';
        /** 0..10 整数，非整数 / 越界必须 throw（不落库）。 */
        readonly aiScore: number;
        readonly feedback: string;
        readonly strengths?: readonly string[];
        readonly gaps?: readonly string[];
      }
    | {
        readonly mode: 'self';
        readonly selfRatedMastered: boolean;
      };
}

/**
 * 把 AI 简评拼成一段可落库的干净文本。
 *
 * 段落顺序固定：`feedback` → `亮点：` + 每条 `· ` 一行 → `待补足：` + 每条 `· ` 一行；
 * 只保留 trim 后非空条目，整段再 trim；全空返回空串（写库时转 NULL）。
 * 纯函数：同一输入永远得到同一输出，便于快照回放与单测。
 */
export function formatSubjectiveFeedback(
  feedback: string,
  strengths?: readonly string[],
  gaps?: readonly string[],
): string {
  const lines: string[] = [];
  const main = feedback.trim();
  if (main.length > 0) {
    lines.push(main);
  }
  const appendList = (label: string, entries?: readonly string[]): void => {
    const bullets: string[] = [];
    for (const entry of entries ?? []) {
      const trimmed = entry.trim();
      if (trimmed.length > 0) {
        bullets.push(`· ${trimmed}`);
      }
    }
    if (bullets.length > 0) {
      lines.push(label, ...bullets);
    }
  };
  appendList('亮点：', strengths);
  appendList('待补足：', gaps);
  return lines.join('\n').trim();
}

/** drill 主观题提交：只推进内存快照，零磁盘写入、零同步事件。 */
async function submitDrillSubjectiveAttempt(
  driver: SqliteDriver,
  input: SubmitSubjectiveAttemptInput,
  snapshot: PracticeSessionSnapshot,
  graded: {
    readonly userAnswerText: string;
    readonly isCorrect: boolean;
    readonly aiScore: number | null;
    readonly aiFeedback: string | null;
    readonly selfRatedMastered: boolean | null;
  },
): Promise<PracticeSubmitResult> {
  const answerKey = practiceAnswerKey(input.bookId, input.questionId);
  if (!snapshot.items.some((item) => practiceAnswerKey(item.bookId, item.questionId) === answerKey)) {
    throw new Error('submitSubjectiveAttempt：该题不属于当前会话');
  }
  const activeSnapshot =
    snapshot.itemSignatures === undefined
      ? await resolveSnapshotSignaturesForSubmit(driver, snapshot)
      : snapshot;
  const rows = await readSessionQuestions(driver, [input]);
  const row = rows.get(answerKey);
  if (row === undefined) {
    throw new PracticeSessionInvalidatedError(
      'question_missing',
      'submitSubjectiveAttempt：这道题已从题包中移除，已为你刷新本组练习',
    );
  }
  const expectedSignature = activeSnapshot.itemSignatures?.[answerKey];
  if (expectedSignature !== undefined && expectedSignature !== questionContentSignature(row)) {
    throw new PracticeSessionInvalidatedError(
      'content_changed',
      'submitSubjectiveAttempt：这道题在练习途中更新了，请重新开始这一组',
    );
  }
  if (row.type !== 'subjective') {
    throw new Error(`submitSubjectiveAttempt：只接受主观题，收到题型 ${row.type}`);
  }
  const chapterWindows = await readChapterWindows(driver);
  const source = activeSnapshot.sources[answerKey] ?? 'new';
  const question = toPracticeQuestionItem(row, source, chapterWindows);
  if (question === null) {
    throw new Error('submitSubjectiveAttempt：题目数据不完整，无法判分');
  }
  const existing = activeSnapshot.answers[answerKey];
  if (existing !== undefined) {
    return { answer: existing, alreadyAnswered: true, snapshot: activeSnapshot, question };
  }
  const nowMs = input.nowMs ?? Date.now();
  const answer: PracticeSessionAnswer = {
    selectedOptionIndex: null,
    selectedBoolean: null,
    isCorrect: graded.isCorrect,
    // 练习模式零副作用：本地唯一 id，不对应任何 outbox / quiz_attempts 行。
    clientEventId: generateUuidV4(),
    answeredAtMs: nowMs,
    isNewMistake: false,
    userAnswerText: graded.userAnswerText,
    aiScore: graded.aiScore,
    aiFeedback: graded.aiFeedback,
    selfRatedMastered: graded.selfRatedMastered,
  };
  const drafts: Record<string, string> = { ...(activeSnapshot.draftTexts ?? {}) };
  delete drafts[answerKey];
  const next: PracticeSessionSnapshot = {
    ...activeSnapshot,
    answers: { ...activeSnapshot.answers, [answerKey]: answer },
    draftTexts: drafts,
    revision: (activeSnapshot.revision ?? 0) + 1,
    updatedAtMs: nowMs,
  };
  writeDrillSessionSnapshot(driver, input.sessionId, next);
  return { answer, alreadyAnswered: false, snapshot: next, question };
}

/**
 * 提交一道主观简答题（AI 判分 / 自评双轨），单笔事务原子落库。
 *
 * 幂等：同一会话内该题已有作答记录时直接返回既有判分结果，
 * 绝不重复入队 `quiz_attempt`、绝不重复插入 `quiz_attempts`。
 * AI 分必须是 0..10 整数，否则在写库前 throw（事务未开始即拒绝）。
 *
 * 练习模式（该题来源为 `drill`）：只更新内存会话快照与本地判分，
 * **不 INSERT `quiz_attempts`、不入队 `quiz_attempt`、不写 / 不清持久草稿、不写磁盘快照**，
 * `isNewMistake` 恒为 false —— 因此绝不改复习排期、绝不加积分、绝不产生云端事件。
 */
export async function submitSubjectiveAttempt(
  driver: SqliteDriver,
  input: SubmitSubjectiveAttemptInput,
): Promise<PracticeSubmitResult> {
  if (!isIsoCalendarDate(input.localDate)) {
    throw new Error(
      `submitSubjectiveAttempt：localDate 非法 ${JSON.stringify(input.localDate)}`,
    );
  }
  const userAnswerText = input.userAnswerText.trim();
  if (userAnswerText.length === 0) {
    throw new Error('submitSubjectiveAttempt：作答原文不能为空');
  }
  const grade = input.grade;
  let aiScore: number | null = null;
  let aiFeedback: string | null = null;
  let selfRatedMastered: boolean | null = null;
  let isCorrect: boolean;
  if (grade.mode === 'ai') {
    if (!Number.isInteger(grade.aiScore) || grade.aiScore < 0 || grade.aiScore > 10) {
      throw new Error(
        `submitSubjectiveAttempt：AI 分数必须是 0..10 的整数，收到 ${String(grade.aiScore)}`,
      );
    }
    aiScore = grade.aiScore;
    const formatted = formatSubjectiveFeedback(grade.feedback, grade.strengths, grade.gaps);
    aiFeedback = formatted.length > 0 ? formatted : null;
    // 判对口径一律复用 `@glint/core` 的 `isAnswerCorrect`（与 SRS / 积分同一真源），
    // 绝不在多处硬编码 `>= 7`。
    isCorrect = isAnswerCorrect({
      questionId: input.questionId,
      questionType: 'subjective',
      status: 'graded',
      isCorrect: false,
      aiScore,
      selfRatedMastered: false,
    });
    selfRatedMastered = false;
  } else {
    if (typeof grade.selfRatedMastered !== 'boolean') {
      throw new Error('submitSubjectiveAttempt：自评必须给出 selfRatedMastered 布尔值');
    }
    isCorrect = isAnswerCorrect({
      questionId: input.questionId,
      questionType: 'subjective',
      status: 'graded',
      isCorrect: false,
      aiScore: null,
      selfRatedMastered: grade.selfRatedMastered,
    });
    selfRatedMastered = grade.selfRatedMastered;
  }

  const answerKey = practiceAnswerKey(input.bookId, input.questionId);
  // UX-02：drill 驻内存，提交只更新内存快照，绝不走磁盘事务。
  const drillSnapshot = readDrillSessionSnapshot(driver, input.sessionId);
  if (drillSnapshot !== null) {
    return submitDrillSubjectiveAttempt(driver, input, drillSnapshot, {
      userAnswerText,
      isCorrect,
      aiScore,
      aiFeedback,
      selfRatedMastered,
    });
  }
  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const raw = await readAppMeta(tx, APP_META_KEYS.practiceActiveSession);
      const snapshot = parseSessionSnapshot(raw);
      if (snapshot === null) {
        throw new Error('submitSubjectiveAttempt：没有进行中的微练会话');
      }
      if (snapshot.sessionId !== input.sessionId) {
        throw new Error('submitSubjectiveAttempt：会话已切换，拒绝写入旧会话的作答');
      }
      if (
        !snapshot.items.some(
          (item) => practiceAnswerKey(item.bookId, item.questionId) === answerKey,
        )
      ) {
        throw new Error('submitSubjectiveAttempt：该题不属于当前会话');
      }
      // R-M06：半截 / 无签名旧快照在提交前按当前库内行现场补算签名；
      // 任一题已缺行直接判会话失效（结构化错误 → 控制器自动重抽）。
      const activeSnapshot =
        snapshot.itemSignatures === undefined
          ? await resolveSnapshotSignaturesForSubmit(tx, snapshot)
          : snapshot;
      const rows = await readSessionQuestions(tx, [input]);
      const row = rows.get(answerKey);
      if (row === undefined) {
        // M3.5-C / R-M06：题目被删 / 归档 / 对齐失效 → 结构化失效错误，控制器自动重抽。
        throw new PracticeSessionInvalidatedError(
          'question_missing',
          'submitSubjectiveAttempt：这道题已从题包中移除，已为你刷新本组练习',
        );
      }
      // M-10：题包中途热升级改写了这道题（题型 / 内容哈希变化）时拒绝判分。
      const expectedSignature = activeSnapshot.itemSignatures?.[answerKey];
      if (expectedSignature !== undefined && expectedSignature !== questionContentSignature(row)) {
        throw new PracticeSessionInvalidatedError(
          'content_changed',
          'submitSubjectiveAttempt：这道题在练习途中更新了，请重新开始这一组',
        );
      }
      if (row.type !== 'subjective') {
        throw new Error(`submitSubjectiveAttempt：只接受主观题，收到题型 ${row.type}`);
      }
      const chapterWindows = await readChapterWindows(tx);
      const source = activeSnapshot.sources[answerKey] ?? 'new';
      const question = toPracticeQuestionItem(row, source, chapterWindows);
      if (question === null) {
        throw new Error('submitSubjectiveAttempt：题目数据不完整，无法判分');
      }
      const existing = activeSnapshot.answers[answerKey];
      if (existing !== undefined) {
        return { answer: existing, alreadyAnswered: true, snapshot: activeSnapshot, question };
      }
      // 练习模式判定只看本轮快照里这道题的来源；旧快照 / 普通练习一律按非练习处理。
      const drill = isDrillAnswerKey(activeSnapshot, answerKey);
      const isNewMistake = drill
        ? false
        : !isCorrect &&
          !(await readSingleAttemptHistory(tx, input.bookId, input.questionId)).wrongBefore;
      let clientEventId: string;
      if (drill) {
        // 练习模式：零业务副作用 —— 不入队 quiz_attempt、不 INSERT quiz_attempts。
        // 快照里的 clientEventId 只是本轮作答的本地唯一标识，不对应任何 outbox 行。
        clientEventId = generateUuidV4();
      } else {
        const { event, localSeq } = await enqueueSyncEvent({
          type: 'quiz_attempt',
          localDate: input.localDate,
          payload: {
            bookId: input.bookId,
            questionId: input.questionId,
            questionType: 'subjective',
            status: 'graded',
            isCorrect,
            aiScore,
            selfRatedMastered: selfRatedMastered === true,
          },
        });
        clientEventId = event.clientEventId;
        await tx.run(
          `INSERT INTO quiz_attempts (
             client_event_id, local_seq, server_seq, book_id, question_id, question_type,
             status, is_correct, selected_option_index, selected_boolean, user_answer_text,
             ai_score, ai_feedback, self_rated_mastered, answered_local_date, scoring_date,
             historical, created_at_ms
           ) VALUES (?, ?, NULL, ?, ?, 'subjective', 'graded', ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, 0, ?)`,
          [
            event.clientEventId,
            localSeq,
            input.bookId,
            input.questionId,
            isCorrect ? 1 : 0,
            userAnswerText,
            aiScore,
            aiFeedback,
            selfRatedMastered === true ? 1 : 0,
            input.localDate,
            nowMs,
          ],
        );
      }
      const answer: PracticeSessionAnswer = {
        selectedOptionIndex: null,
        selectedBoolean: null,
        isCorrect,
        clientEventId,
        answeredAtMs: nowMs,
        isNewMistake,
        userAnswerText,
        aiScore,
        aiFeedback,
        selfRatedMastered,
      };
      // 判分落盘即清掉该题草稿：草稿只服务于「未提交」状态。
      const drafts: Record<string, string> = { ...(activeSnapshot.draftTexts ?? {}) };
      delete drafts[answerKey];
      const next: PracticeSessionSnapshot = {
        ...activeSnapshot,
        answers: { ...activeSnapshot.answers, [answerKey]: answer },
        // 显式覆盖（而非条件展开）：否则空草稿时旧 `draftTexts` 会残留。
        draftTexts: drafts,
        revision: (activeSnapshot.revision ?? 0) + 1,
        updatedAtMs: nowMs,
      };
      await writePracticeSessionSnapshot(tx, next, nowMs);
      // M3.5-D / C-B01：判分落盘即从持久草稿表删除该题草稿。
      // 练习模式绝不触碰持久草稿表：那属于真实的练习记录，不属于这一轮练习。
      if (!drill) {
        await deletePersistedQuestionDraft(tx, answerKey, nowMs);
      }
      return { answer, alreadyAnswered: false, snapshot: next, question };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 错题复习队列（确定性排序 + 暂停 / 恢复）                             */
/* ------------------------------------------------------------------ */

/** `listReviewQueue` 选项。 */
export interface ListReviewQueueOptions {
  readonly asOfLocalDate: string;
  /** null / 省略 = 全部藏书；否则只看这一本。 */
  readonly scopeBookId?: string | null;
  /** true = 额外返回 mastered 项（排在最后）。 */
  readonly includeMastered?: boolean;
}

/** 复习队列查询行（只取渲染与排序所需列；主观题参考文本一并取出备用）。 */
interface ReviewQueueRow {
  readonly book_id: string;
  readonly id: string;
  readonly type: string;
  readonly prompt: string;
  readonly rubric_json: string | null;
  readonly reference_answer: string;
  readonly stale: number;
  readonly book_title: string;
}

/** 码点字典序（不使用依赖 locale 的本地化比较）。 */
function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 队列项排序键：到期日（NULL 最后）→ 书名 → 题号 → 书号。 */
function compareReviewQueueItems(
  a: PracticeReviewQueueItem,
  b: PracticeReviewQueueItem,
): number {
  const dateA = a.nextReviewDate;
  const dateB = b.nextReviewDate;
  if (dateA !== dateB) {
    if (dateA === null) {
      return 1;
    }
    if (dateB === null) {
      return -1;
    }
    return compareCodePoints(dateA, dateB);
  }
  const byTitle = compareCodePoints(a.bookTitle, b.bookTitle);
  if (byTitle !== 0) {
    return byTitle;
  }
  const byQuestion = compareCodePoints(a.questionId, b.questionId);
  if (byQuestion !== 0) {
    return byQuestion;
  }
  return compareCodePoints(a.bookId, b.bookId);
}

/**
 * 读取错题复习队列（确定性排序，只含当前仍可练的题）。
 *
 * 数据来源：`quiz_attempts` + `review_controls` 的本地重放状态，与活跃题表
 * 求交集。题已归档 / 书已归档 / 题包失配的状态一律跳过（不给死入口）。
 *
 * 排序：到期 active（到期日 ASC → 书名 → 题号）→ 未到期 active（同序，
 * NULL 最后）→ paused → mastered（仅 includeMastered 时出现在末尾）。
 * 汇总里的 `masteredCount` 始终是真实 mastered 数，不受 includeMastered 影响。
 */
export async function listReviewQueue(
  driver: SqliteDriver,
  options: ListReviewQueueOptions,
): Promise<PracticeReviewQueue> {
  if (!isIsoCalendarDate(options.asOfLocalDate)) {
    throw new Error(
      `listReviewQueue：asOfLocalDate 非法 ${JSON.stringify(options.asOfLocalDate)}`,
    );
  }
  const scopeBookId =
    options.scopeBookId === null || options.scopeBookId === undefined
      ? null
      : options.scopeBookId.trim();
  const normalizedScope =
    scopeBookId !== null && scopeBookId.length > 0 ? scopeBookId : null;
  const includeMastered = options.includeMastered === true;

  const history = await readAttemptHistory(driver);
  const params: readonly string[] = normalizedScope !== null ? [normalizedScope] : [];
  const rows = await driver.getAll<ReviewQueueRow>(
    `SELECT q.book_id, q.id, q.type, q.prompt, q.rubric_json, q.reference_answer,
            q.stale, b.title AS book_title
       FROM questions q
       JOIN books b ON b.id = q.book_id AND b.archived = 0
      WHERE q.archived = 0
        AND q.alignment_status != 'unmatched'
        AND q.type IN ('single_choice', 'true_false', 'subjective')${
          normalizedScope !== null ? ' AND q.book_id = ?' : ''
        }
      ORDER BY q.book_id ASC, q.id ASC`,
    params,
  );
  // 题行索引：复合键 → 行；只有仍在活跃题表里的状态才进队列（不给死入口）。
  const rowByKey = new Map<string, ReviewQueueRow>();
  for (const row of rows) {
    if (!isPracticeQuestionType(row.type)) {
      continue;
    }
    rowByKey.set(compositeKey(row.book_id, row.id), row);
  }

  const dueItems: PracticeReviewQueueItem[] = [];
  const scheduledItems: PracticeReviewQueueItem[] = [];
  const pausedItems: PracticeReviewQueueItem[] = [];
  const masteredItems: PracticeReviewQueueItem[] = [];
  let masteredCount = 0;

  for (const state of history.states.values()) {
    const parsed = parseCompositeKey(state.questionId);
    if (parsed === null) {
      continue;
    }
    if (normalizedScope !== null && parsed.bookId !== normalizedScope) {
      continue;
    }
    const row = rowByKey.get(state.questionId);
    if (row === undefined) {
      continue;
    }
    const questionType = row.type;
    if (!isPracticeQuestionType(questionType)) {
      continue;
    }
    const isDue =
      state.status === 'active' &&
      state.nextReviewDate !== null &&
      state.nextReviewDate <= options.asOfLocalDate;
    const item: PracticeReviewQueueItem = {
      bookId: parsed.bookId,
      bookTitle: row.book_title,
      questionId: parsed.questionId,
      questionType,
      prompt: row.prompt,
      stage: state.stage,
      status: state.status,
      isDue,
      nextReviewDate: state.nextReviewDate,
      wrongCount: state.wrongCount,
      stale: row.stale === 1,
      intervalDays: reviewIntervalForStage(state.stage),
    };
    if (state.status === 'mastered') {
      masteredCount += 1;
      if (includeMastered) {
        masteredItems.push(item);
      }
      continue;
    }
    if (state.status === 'paused') {
      pausedItems.push(item);
      continue;
    }
    if (isDue) {
      dueItems.push(item);
    } else {
      scheduledItems.push(item);
    }
  }

  dueItems.sort(compareReviewQueueItems);
  scheduledItems.sort(compareReviewQueueItems);
  pausedItems.sort(compareReviewQueueItems);
  masteredItems.sort(compareReviewQueueItems);

  const items: PracticeReviewQueueItem[] = [
    ...dueItems,
    ...scheduledItems,
    ...pausedItems,
    ...masteredItems,
  ];
  const summary: PracticeReviewQueueSummary = {
    dueCount: dueItems.length,
    scheduledCount: scheduledItems.length,
    pausedCount: pausedItems.length,
    masteredCount,
  };
  return { asOfLocalDate: options.asOfLocalDate, items, summary };
}

/* ------------------------------------------------------------------ */
/* 复习控制（暂停 / 恢复，追加事件绝不改历史行）                        */
/* ------------------------------------------------------------------ */

/** `setReviewControl` 入参。 */
export interface SetReviewControlInput {
  readonly bookId: string;
  readonly questionId: string;
  readonly action: 'pause' | 'resume';
  readonly localDate: string;
  readonly nowMs?: number;
}

/** `setReviewControl` 结果。 */
export interface SetReviewControlResult {
  readonly updated: boolean;
  readonly state: ReviewItemState | null;
  readonly clientEventId: string | null;
}

/**
 * 暂停 / 恢复某题的复习计划（追加事件，绝不改历史行）。
 *
 * 幂等语义：
 * - 状态不存在或已 mastered → 不写库、不发事件，返回 `updated:false`；
 * - 已是目标状态（paused 再 pause / active 再 resume）→ 同样幂等返回；
 * - 只有「状态确实变化」才在单笔事务内入队 `review_control` 并追加一行，
 *   事务内二次确认，避免并发调用重复写入。
 */
export async function setReviewControl(
  driver: SqliteDriver,
  input: SetReviewControlInput,
): Promise<SetReviewControlResult> {
  const bookId = input.bookId.trim();
  const questionId = input.questionId.trim();
  if (bookId.length === 0 || questionId.length === 0) {
    throw new Error('setReviewControl：bookId / questionId 不能为空');
  }
  if (input.action !== 'pause' && input.action !== 'resume') {
    throw new Error(`setReviewControl：action 非法 ${JSON.stringify(input.action)}`);
  }
  if (!isIsoCalendarDate(input.localDate)) {
    throw new Error(`setReviewControl：localDate 非法 ${JSON.stringify(input.localDate)}`);
  }
  const key = compositeKey(bookId, questionId);
  const targetStatus = input.action === 'pause' ? 'paused' : 'active';

  const history = await readAttemptHistory(driver);
  const current = history.states.get(key) ?? null;
  if (current === null || current.status === 'mastered' || current.status === targetStatus) {
    return { updated: false, state: current, clientEventId: null };
  }

  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      // 事务内二次确认：并发调用可能已经把状态改到目标值。
      const latestHistory = await readAttemptHistory(tx);
      const latest = latestHistory.states.get(key) ?? null;
      if (latest === null || latest.status === 'mastered' || latest.status === targetStatus) {
        return { updated: false, state: latest, clientEventId: null };
      }
      const { event, localSeq } = await enqueueSyncEvent({
        type: 'review_control',
        localDate: input.localDate,
        payload: { bookId, questionId, action: input.action },
      });
      await tx.run(
        `INSERT INTO review_controls (
           client_event_id, local_seq, server_seq, book_id, question_id, action,
           local_date, historical, created_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, 0, ?)`,
        [event.clientEventId, localSeq, bookId, questionId, input.action, input.localDate, nowMs],
      );
      return {
        updated: true,
        state: { ...latest, status: targetStatus },
        clientEventId: event.clientEventId,
      };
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
