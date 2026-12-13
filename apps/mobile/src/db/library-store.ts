/**
 * 书房 / 今日书架 / 单书主页的真实 SQLite 查询聚合（VAN-240）。
 *
 * 职责：
 * - `listLibraryBooks`：按 `updated_at_ms DESC, imported_at_ms DESC` 拉取全部活跃藏书，
 *   并聚合活跃章节 / 段落 / 题目 / 已掌握题 / 划线数与真实阅读进度；
 * - `getBookDetail`：在汇总数据之上补齐章节清单与题包绑定状态；
 * - 封面兜底：`cover_hue` / `cover_motif` 非空且合法时直接采用，否则按 `book.id`
 *   确定性映射到 `@glint/core` 的 11 个 Poster hue 与 6 种纹样，保证任何导入来源
 *   都自动拥有稳定且不撞款的 `Baize Folio` 海报封面。
 *
 * 平台无关：只面向 `SqliteDriver` 编写，`expo-sqlite` 与 Node `node:sqlite`
 * 共用同一套 SQL；本文件不触碰任何原生 API。
 */
import {
  isAnswerCorrect,
  isPosterHue,
  POSTER_MOTIFS,
  replayReviewItems,
  resolvePosterHue,
  resolvePosterMotif,
  type PosterHue,
  type PosterMotif,
  type QuizAttemptReplayPayload,
  type ReviewReplayEvent,
} from '@glint/core';

import type { SqliteDriver, SqliteTransactionExecutor } from './driver';

/** `books.source_type` 的完整取值域（与迁移 CHECK 约束一致）。 */
export type LibraryBookSourceType =
  | 'demo_pack'
  | 'book_pack'
  | 'epub'
  | 'txt'
  | 'pasted_article';

/** `books.kind` 的完整取值域。 */
export type LibraryBookKind = 'literary' | 'methodology';

/** 书架 / 今日页 / 详情页共用的单书汇总。 */
export interface LibraryBookSummary {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly subtitle: string | null;
  readonly summary: string | null;
  readonly sourceType: LibraryBookSourceType;
  readonly kind: LibraryBookKind;
  readonly packId: string | null;
  readonly packVersion: number | null;
  /** 活跃章节数。 */
  readonly chapterCount: number;
  /** 已读完的章数（0..chapterCount；读到末章末尾时等于总章数）。 */
  readonly readChapterCount: number;
  /** 活跃章节的总段落数。 */
  readonly paragraphCount: number;
  /** 活跃题目数。 */
  readonly questionCount: number;
  /** 已答对 / 已掌握的不重复活跃题数。 */
  readonly masteredQuestionCount: number;
  /** 当前仍有效的划线数（`deleted_at_ms IS NULL`）。 */
  readonly highlightCount: number;
  /** 真实阅读进度，钳制在 0..1；纯题包按已掌握题占比兜底。 */
  readonly progress: number;
  /** 首章前两段真实节选（截断）；无章节时回落到简介 / 温和提示。 */
  readonly excerpt: string;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
  readonly importedAtMs: number;
  readonly updatedAtMs: number;
}

/** 单书主页的章节行。 */
export interface LibraryChapterSummary {
  readonly id: string;
  readonly chapterIndex: number;
  readonly title: string;
  readonly paragraphCount: number;
  readonly charCount: number;
}

/** 单书主页的题包绑定状态。 */
export interface LibraryPackBinding {
  readonly packId: string;
  readonly packVersion: number | null;
  readonly sourceType: LibraryBookSourceType;
  readonly questionCount: number;
  readonly cardCount: number;
}

/** 单书主页所需的完整详情。 */
export interface LibraryBookDetail extends LibraryBookSummary {
  readonly chapters: readonly LibraryChapterSummary[];
  /** 未绑定题包时为 null。 */
  readonly pack: LibraryPackBinding | null;
}

/** 无正文章节时的节选兜底文案。 */
const PRACTICE_ONLY_EXCERPT = '这是一册练习书，翻开即可开始刷题。';

/** 节选最大码点数（含省略号）。 */
const EXCERPT_MAX_CHARS = 62;

/* ------------------------------------------------------------------ */
/* SQLite 行类型                                                       */
/* ------------------------------------------------------------------ */

interface BookRow {
  readonly id: string;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
  readonly source_type: string;
  readonly kind: string;
  readonly title: string;
  readonly author: string;
  readonly subtitle: string | null;
  readonly summary: string | null;
  readonly cover_hue: string | null;
  readonly cover_motif: string | null;
  readonly imported_at_ms: number;
  readonly updated_at_ms: number;
}

interface ChapterRow {
  readonly book_id: string;
  readonly id: string;
  readonly chapter_index: number;
  readonly title: string;
  readonly paragraphs_json: string;
  readonly paragraph_count: number;
  readonly char_count: number;
  readonly content_hash: string;
}

interface QuestionRow {
  readonly book_id: string;
  readonly id: string;
}

interface HighlightCountRow {
  readonly book_id: string;
  readonly count: number;
}

interface ProgressRow {
  readonly book_id: string;
  readonly furthest_chapter_index: number;
  readonly furthest_paragraph_index: number;
}

interface QuizAttemptRow {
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

interface ReviewControlRow {
  readonly client_event_id: string;
  readonly local_seq: number;
  readonly server_seq: number | null;
  readonly book_id: string;
  readonly question_id: string;
  readonly action: string;
  readonly local_date: string;
}

/** 全库聚合查询的原始输入。 */
interface AggregateInputs {
  readonly chapters: readonly ChapterRow[];
  readonly questions: readonly QuestionRow[];
  readonly highlights: readonly HighlightCountRow[];
  readonly progress: readonly ProgressRow[];
  readonly attempts: readonly QuizAttemptRow[];
  readonly controls: readonly ReviewControlRow[];
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function isSourceType(value: string): value is LibraryBookSourceType {
  return (
    value === 'demo_pack' ||
    value === 'book_pack' ||
    value === 'epub' ||
    value === 'txt' ||
    value === 'pasted_article'
  );
}

function isBookKind(value: string): value is LibraryBookKind {
  return value === 'literary' || value === 'methodology';
}

/** 是否是本地导入的有正文书籍（EPUB / TXT / 粘贴长文）。 */
export function isLocalContentSourceType(sourceType: LibraryBookSourceType): boolean {
  return sourceType === 'epub' || sourceType === 'txt' || sourceType === 'pasted_article';
}

/** 按 Unicode 码点截断，超长补省略号。 */
function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  const codePoints = Array.from(trimmed);
  if (codePoints.length <= maxChars) {
    return trimmed;
  }
  return `${codePoints.slice(0, maxChars - 1).join('')}…`;
}

/** 解析 `paragraphs_json`；坏数据一律回落到空数组，绝不让书架崩。 */
function parseParagraphs(json: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function groupByBook<T extends { readonly book_id: string }>(
  rows: readonly T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const bucket = grouped.get(row.book_id);
    if (bucket === undefined) {
      grouped.set(row.book_id, [row]);
    } else {
      bucket.push(row);
    }
  }
  return grouped;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/** 事件确定性比较：已确认优先，其次 `server_seq` → `local_seq` → 事件 id。 */
function compareEventOrder(
  a: { readonly serverSeq: number | null; readonly localSeq: number; readonly clientEventId: string },
  b: { readonly serverSeq: number | null; readonly localSeq: number; readonly clientEventId: string },
): number {
  if (a.serverSeq !== null && b.serverSeq !== null) {
    if (a.serverSeq !== b.serverSeq) {
      return a.serverSeq - b.serverSeq;
    }
  } else if (a.serverSeq !== null) {
    return -1;
  } else if (b.serverSeq !== null) {
    return 1;
  }
  if (a.localSeq !== b.localSeq) {
    return a.localSeq - b.localSeq;
  }
  if (a.clientEventId < b.clientEventId) {
    return -1;
  }
  return a.clientEventId > b.clientEventId ? 1 : 0;
}

/** 把答题行转成 `@glint/core` 的重放载荷（无法判定的脏行返回 null）。 */
function attemptPayload(row: QuizAttemptRow): QuizAttemptReplayPayload | null {
  const { question_type: questionType, status } = row;
  if (
    questionType !== 'single_choice' &&
    questionType !== 'true_false' &&
    questionType !== 'subjective'
  ) {
    return null;
  }
  if (status !== 'graded' && status !== 'insufficient_evidence') {
    return null;
  }
  return {
    questionId: row.question_id,
    questionType,
    status,
    isCorrect: row.is_correct === null ? null : row.is_correct === 1,
    aiScore: typeof row.ai_score === 'number' ? row.ai_score : null,
    selfRatedMastered: row.self_rated_mastered === 1,
  };
}

/** 轻量 `YYYY-MM-DD` 形状 + 公历存在性检查（脏行跳过而不是整页崩）。 */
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

/** 构建复习重放事件（跳过日期非法的历史脏行）。 */
function buildReviewEvents(
  attempts: readonly QuizAttemptRow[],
  controls: readonly ReviewControlRow[],
): ReviewReplayEvent[] {
  const events: ReviewReplayEvent[] = [];
  for (const row of attempts) {
    const payload = attemptPayload(row);
    if (payload === null || !isIsoCalendarDate(row.answered_local_date)) {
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
      payload: { questionId: row.question_id, action: row.action },
    });
  }
  return events;
}

/** 每道活跃题的最新一次作答是否答对。 */
function collectCorrectQuestionIds(
  attempts: readonly QuizAttemptRow[],
  activeQuestionIds: ReadonlySet<string>,
): Set<string> {
  const latest = new Map<
    string,
    { readonly row: QuizAttemptRow; readonly payload: QuizAttemptReplayPayload }
  >();
  for (const row of attempts) {
    if (!activeQuestionIds.has(row.question_id)) {
      continue;
    }
    const payload = attemptPayload(row);
    if (payload === null) {
      continue;
    }
    const current = latest.get(row.question_id);
    if (
      current === undefined ||
      compareEventOrder(
        { serverSeq: row.server_seq, localSeq: row.local_seq, clientEventId: row.client_event_id },
        {
          serverSeq: current.row.server_seq,
          localSeq: current.row.local_seq,
          clientEventId: current.row.client_event_id,
        },
      ) > 0
    ) {
      latest.set(row.question_id, { row, payload });
    }
  }
  const correct = new Set<string>();
  for (const { payload } of latest.values()) {
    if (isAnswerCorrect(payload)) {
      correct.add(payload.questionId);
    }
  }
  return correct;
}

/**
 * 计算全书进度：furthest 之前各章总段数 + 当前章已读段数，除以全书总段数。
 *
 * 锚点语义（VAN-241 起与阅读器统一）：
 * - `furthest_paragraph_index` 是「当前读到的段落索引」（0 起），不是已读段数；
 * - 未开卷（或刚「从头重读」）时双锚点均为 `(0, 0)`，进度严格为 0；
 * - 一旦任一锚点 > 0，当前最远章按 `min(paragraph_count, index + 1)` 计入已读，
 *   因此读到末章最后一段（`index = count - 1`）即 `readParagraphs === totalParagraphs`，
 *   进度准确达到 100%；
 * - 「全书仅 1 章 1 段」的短文允许把 furthest 推进到 `1` 表达完读，
 *   该值与 `min(1, 1 + 1)` 一致，仍是 100%。
 */
function computeReadingProgress(
  chapters: readonly ChapterRow[],
  progress: ProgressRow | undefined,
  questionCount: number,
  masteredQuestionCount: number,
): number {
  const sorted = [...chapters].sort((a, b) => a.chapter_index - b.chapter_index);
  let totalParagraphs = 0;
  for (const chapter of sorted) {
    totalParagraphs += Math.max(0, chapter.paragraph_count);
  }
  if (totalParagraphs === 0) {
    // 纯题包：没有正文可读，按已掌握题占比兜底。
    return questionCount > 0 ? clamp01(masteredQuestionCount / questionCount) : 0;
  }
  if (progress === undefined) {
    return 0;
  }
  const furthestChapter = Math.max(0, Math.floor(progress.furthest_chapter_index));
  const furthestParagraph = Math.max(0, Math.floor(progress.furthest_paragraph_index));
  // 尚未开卷：双锚点都在起点，绝不显示非零进度。
  if (furthestChapter === 0 && furthestParagraph === 0) {
    return 0;
  }
  let readParagraphs = 0;
  for (const chapter of sorted) {
    if (chapter.chapter_index < furthestChapter) {
      readParagraphs += Math.max(0, chapter.paragraph_count);
    } else if (chapter.chapter_index === furthestChapter) {
      readParagraphs += Math.min(
        Math.max(0, chapter.paragraph_count),
        furthestParagraph + 1,
      );
    }
  }
  return clamp01(readParagraphs / totalParagraphs);
}

/** 首章前两段节选；无正文时回落到简介 / 练习提示。 */
function buildExcerpt(chapters: readonly ChapterRow[], summary: string | null): string {
  const first = [...chapters].sort((a, b) => a.chapter_index - b.chapter_index)[0];
  if (first !== undefined) {
    const merged = parseParagraphs(first.paragraphs_json).slice(0, 2).join(' ').trim();
    if (merged.length > 0) {
      return truncateText(merged, EXCERPT_MAX_CHARS);
    }
  }
  if (summary !== null && summary.trim().length > 0) {
    return truncateText(summary, EXCERPT_MAX_CHARS);
  }
  return PRACTICE_ONLY_EXCERPT;
}

/** `books` 行 + 聚合数据 → UI 可直接消费的汇总。 */
function toSummary(
  book: BookRow,
  chapters: readonly ChapterRow[],
  questions: readonly QuestionRow[],
  attempts: readonly QuizAttemptRow[],
  controls: readonly ReviewControlRow[],
  progressRow: ProgressRow | undefined,
  highlightCount: number,
): LibraryBookSummary {
  const activeQuestionIds = new Set(questions.map((question) => question.id));
  const correctIds = collectCorrectQuestionIds(attempts, activeQuestionIds);

  let masteredIds = new Set<string>();
  const events = buildReviewEvents(attempts, controls);
  if (events.length > 0) {
    const states = replayReviewItems(events);
    masteredIds = new Set(
      states
        .filter((state) => state.status === 'mastered' && activeQuestionIds.has(state.questionId))
        .map((state) => state.questionId),
    );
  }
  const union = new Set<string>(correctIds);
  for (const id of masteredIds) {
    union.add(id);
  }

  let paragraphCount = 0;
  for (const chapter of chapters) {
    paragraphCount += Math.max(0, chapter.paragraph_count);
  }

  const sourceType = isSourceType(book.source_type) ? book.source_type : 'book_pack';
  const kind = isBookKind(book.kind) ? book.kind : 'literary';
  const hue: PosterHue =
    book.cover_hue !== null && isPosterHue(book.cover_hue)
      ? book.cover_hue
      : resolvePosterHue(book.id);
  const motif: PosterMotif =
    book.cover_motif !== null && POSTER_MOTIFS.includes(book.cover_motif as PosterMotif)
      ? (book.cover_motif as PosterMotif)
      : resolvePosterMotif(book.id);

  const progress = computeReadingProgress(
    chapters,
    progressRow,
    activeQuestionIds.size,
    union.size,
  );
  // 已读完的章数：furthest 之前各章全部完成；当前章读到末段（index + 1 >= 段数）也算完成。
  // 双锚点仍在起点视为未开卷，已读章数严格为 0（与 0% 进度一致）。
  const furthestChapter = Math.max(0, Math.floor(progressRow?.furthest_chapter_index ?? 0));
  const furthestParagraph = Math.max(0, Math.floor(progressRow?.furthest_paragraph_index ?? 0));
  let readChapterCount = 0;
  if (progressRow !== undefined && !(furthestChapter === 0 && furthestParagraph === 0)) {
    for (const chapter of chapters) {
      if (chapter.chapter_index < furthestChapter) {
        readChapterCount += 1;
      } else if (
        chapter.chapter_index === furthestChapter &&
        chapter.paragraph_count > 0 &&
        furthestParagraph + 1 >= chapter.paragraph_count
      ) {
        readChapterCount += 1;
      }
    }
  }

  return {
    id: book.id,
    title: book.title,
    author: book.author,
    subtitle: book.subtitle,
    summary: book.summary,
    sourceType,
    kind,
    packId: book.pack_id,
    packVersion: book.pack_version,
    chapterCount: chapters.length,
    readChapterCount,
    paragraphCount,
    questionCount: activeQuestionIds.size,
    masteredQuestionCount: union.size,
    highlightCount,
    progress,
    excerpt: buildExcerpt(chapters, book.summary),
    hue,
    motif,
    importedAtMs: book.imported_at_ms,
    updatedAtMs: book.updated_at_ms,
  };
}

/* ------------------------------------------------------------------ */
/* 聚合查询                                                            */
/* ------------------------------------------------------------------ */

const BOOK_COLUMNS = `id, pack_id, pack_version, source_type, kind, title, author, subtitle,
  summary, cover_hue, cover_motif, imported_at_ms, updated_at_ms`;

const CHAPTER_COLUMNS = `book_id, id, chapter_index, title, paragraphs_json,
  paragraph_count, char_count, content_hash`;

/** 读取聚合输入；`scope` 为 null 时读全库，否则只读单本。 */
async function readAggregateInputs(
  executor: SqliteTransactionExecutor,
  scope: { readonly bookId: string } | null,
): Promise<AggregateInputs> {
  const scopedWhere = (base: string): string =>
    scope === null ? base : `${base} AND book_id = ?`;
  const params: readonly string[] = scope === null ? [] : [scope.bookId];
  const chapters = await executor.getAll<ChapterRow>(
    `SELECT ${CHAPTER_COLUMNS} FROM chapters
      WHERE archived = 0${scope === null ? '' : ' AND book_id = ?'}
      ORDER BY book_id ASC, chapter_index ASC`,
    params,
  );
  const questions = await executor.getAll<QuestionRow>(
    `SELECT book_id, id FROM questions
      WHERE archived = 0${scope === null ? '' : ' AND book_id = ?'}`,
    params,
  );
  const highlights = await executor.getAll<HighlightCountRow>(
    `SELECT book_id, COUNT(*) AS count FROM highlights
      WHERE deleted_at_ms IS NULL${scope === null ? '' : ' AND book_id = ?'}
      GROUP BY book_id`,
    params,
  );
  const progress = await executor.getAll<ProgressRow>(
    `SELECT book_id, furthest_chapter_index, furthest_paragraph_index
       FROM reading_progress${scopedWhere(' WHERE 1 = 1')}`,
    params,
  );
  const attempts = await executor.getAll<QuizAttemptRow>(
    `SELECT client_event_id, local_seq, server_seq, book_id, question_id, question_type,
            status, is_correct, ai_score, self_rated_mastered, answered_local_date
       FROM quiz_attempts${scopedWhere(' WHERE 1 = 1')}
      ORDER BY local_seq ASC`,
    params,
  );
  const controls = await executor.getAll<ReviewControlRow>(
    `SELECT client_event_id, local_seq, server_seq, book_id, question_id, action, local_date
       FROM review_controls${scopedWhere(' WHERE 1 = 1')}
      ORDER BY local_seq ASC`,
    params,
  );
  return { chapters, questions, highlights, progress, attempts, controls };
}

/** 由书本行与聚合输入构建汇总表；保持传入书本行的顺序。 */
function buildSummaries(
  books: readonly BookRow[],
  inputs: AggregateInputs,
): Map<string, LibraryBookSummary> {
  const chapterBuckets = groupByBook(inputs.chapters);
  const questionBuckets = groupByBook(inputs.questions);
  const highlightBuckets = new Map(inputs.highlights.map((row) => [row.book_id, row.count]));
  const progressBuckets = new Map(inputs.progress.map((row) => [row.book_id, row]));
  const attemptBuckets = groupByBook(inputs.attempts);
  const controlBuckets = groupByBook(inputs.controls);

  const result = new Map<string, LibraryBookSummary>();
  for (const book of books) {
    result.set(
      book.id,
      toSummary(
        book,
        chapterBuckets.get(book.id) ?? [],
        questionBuckets.get(book.id) ?? [],
        attemptBuckets.get(book.id) ?? [],
        controlBuckets.get(book.id) ?? [],
        progressBuckets.get(book.id),
        highlightBuckets.get(book.id) ?? 0,
      ),
    );
  }
  return result;
}

async function readBooksWithSummaries(
  driver: SqliteDriver,
  where: string,
): Promise<LibraryBookSummary[]> {
  const books = await driver.getAll<BookRow>(
    `SELECT ${BOOK_COLUMNS} FROM books
      WHERE archived = 0${where}
      ORDER BY updated_at_ms DESC, imported_at_ms DESC`,
  );
  if (books.length === 0) {
    return [];
  }
  const inputs = await readAggregateInputs(driver, null);
  const summaries = buildSummaries(books, inputs);
  return books
    .map((book) => summaries.get(book.id))
    .filter((summary): summary is LibraryBookSummary => summary !== undefined);
}

/**
 * 列出全部未归档藏书（按最近更新倒序）。
 *
 * 顺序稳定：`updated_at_ms DESC, imported_at_ms DESC`。
 */
export async function listLibraryBooks(driver: SqliteDriver): Promise<LibraryBookSummary[]> {
  return readBooksWithSummaries(driver, '');
}

/**
 * 列出可绑定纯题包的本地书（本地导入、尚未绑定任何 `pack_id`）。
 *
 * 供 `+` 抽屉的「选择要绑定哪本本地书」列表使用；按最近更新倒序。
 */
export async function listBindableLocalBooks(
  driver: SqliteDriver,
): Promise<LibraryBookSummary[]> {
  return readBooksWithSummaries(
    driver,
    " AND pack_id IS NULL AND source_type IN ('epub', 'txt', 'pasted_article')",
  );
}

/** 读取单本书的完整详情；书不存在或已归档返回 null。 */
export async function getBookDetail(
  driver: SqliteDriver,
  bookId: string,
): Promise<LibraryBookDetail | null> {
  const book = await driver.getFirst<BookRow>(
    `SELECT ${BOOK_COLUMNS} FROM books WHERE id = ? AND archived = 0`,
    [bookId],
  );
  if (book === null) {
    return null;
  }
  const inputs = await readAggregateInputs(driver, { bookId });
  const summary = buildSummaries([book], inputs).get(bookId);
  if (summary === undefined) {
    return null;
  }
  const chapters: LibraryChapterSummary[] = [...inputs.chapters]
    .sort((a, b) => a.chapter_index - b.chapter_index)
    .map((chapter) => ({
      id: chapter.id,
      chapterIndex: chapter.chapter_index,
      title: chapter.title,
      paragraphCount: chapter.paragraph_count,
      charCount: chapter.char_count,
    }));
  const cardRow = await driver.getFirst<{ count: number }>(
    'SELECT COUNT(*) AS count FROM knowledge_cards WHERE book_id = ? AND archived = 0',
    [bookId],
  );
  const pack: LibraryPackBinding | null =
    book.pack_id === null
      ? null
      : {
          packId: book.pack_id,
          packVersion: book.pack_version,
          sourceType: isSourceType(book.source_type) ? book.source_type : 'book_pack',
          questionCount: summary.questionCount,
          cardCount: cardRow?.count ?? 0,
        };
  return { ...summary, chapters, pack };
}

/** 本地书的一章正文（纯题包对齐的唯一输入）。 */
export interface LocalChapterContent {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
  readonly contentHash: string;
}

/** 读取某本书的全部活跃章节正文（按 `chapter_index` 升序）。 */
export async function readLocalBookChapters(
  executor: SqliteTransactionExecutor,
  bookId: string,
): Promise<LocalChapterContent[]> {
  const rows = await executor.getAll<ChapterRow>(
    `SELECT ${CHAPTER_COLUMNS} FROM chapters
      WHERE book_id = ? AND archived = 0
      ORDER BY chapter_index ASC`,
    [bookId],
  );
  return rows.map((row) => ({
    id: row.id,
    index: row.chapter_index,
    title: row.title,
    paragraphs: parseParagraphs(row.paragraphs_json),
    contentHash: row.content_hash,
  }));
}

/** 本地书的绑定目标快照（绑定前置校验用）。 */
export interface LocalBookBindingRow {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
  readonly source_type: string;
}

/** 读取本地书的标题 / 来源 / 绑定状态。 */
export async function readLocalBookBindingRow(
  executor: SqliteTransactionExecutor,
  bookId: string,
): Promise<LocalBookBindingRow | null> {
  return executor.getFirst<LocalBookBindingRow>(
    `SELECT id, title, author, pack_id, pack_version, source_type
       FROM books WHERE id = ? AND archived = 0`,
    [bookId],
  );
}
