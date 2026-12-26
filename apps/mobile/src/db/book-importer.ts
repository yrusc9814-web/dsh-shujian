/**
 * 四种统一非阻塞导入与纯题包绑定（VAN-240）。
 *
 * 覆盖来源：
 * 1. 本地 `.epub` 字节流 → `parseEpub` → 单事务落 `books` / `chapters` / `reading_progress`；
 * 2. 本地 `.txt` 字节流 → `parseTxt`（自动探测编码）→ 单事务落库；
 * 3. 粘贴长文 → 清洗分段 + 权威章节哈希 → 单事务落库；
 * 4. `.glint.json` 书包：完整书包 / 已有 `pack_id` 三态升级 / 纯题包绑定本地书。
 *
 * 三条硬约束：
 * - **绝不阻塞 UI**：解析与引文对齐都在写事务之外异步执行，解析器内部按 64KB
 *   分块让出，对齐器每 128 段让出；取消信号随时生效。
 * - **零脏记录**：所有写库动作收敛在单笔 `driver.withTransaction` 内；解析或对齐
 *   中途取消时数据库 0 新增。
 * - **枚举映射**：`alignQuestionsToLocalBook` 的 `'aligned'` 必须映射为 SQLite
 *   CHECK 允许的 `'exact'`，其余 `'direct' | 'chapter_fallback' | 'unmatched'` 原样落库。
 *
 * 错误统一映射：`BookParseError.code`、`BookPackUpgradeError.errorCode`、
 * `AbortError` / `EvidenceAlignmentAbortedError`（→ `import.cancelled`）、
 * `ZodError` / `SyntaxError`（→ `import.glint_json_invalid`）。界面只消费
 * `ImportFlowError.userMessage`（中文可读文案），绝不显示英文堆栈。
 */
import {
  alignQuestionToLocalBook,
  alignQuestionsToLocalBook,
  assertImportSize,
  BookPackUpgradeError,
  BookParseError,
  computeChapterHash,
  decodeUtf8Bytes,
  getErrorCopy,
  mergeCardProgress,
  parseAndNormalizeBookPack,
  parseEpub,
  parseTxt,
  planBookPackUpgrade,
  throwIfAborted,
  type BookPack,
  type BookPackKnowledgeCard,
  type BookPackQuestion,
  type CardProgressStatus,
  type ErrorCode,
  type ParsedBook,
} from '@glint/core';

import { upsertBookPack, type BookPackUpsertSummary } from './book-pack-store';
import { clearDismissedDemoPackId } from './app-meta';
import { normalizePendingOutboxEventsForBook } from './pending-book-events';
import { replayDeferredBookStates } from '../sync/pull-projector';
import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import {
  getBookDetail,
  listBindableLocalBooks,
  readLocalBookBindingRow,
  readLocalBookChapters,
  type LibraryBookSummary,
} from './library-store';
import { generateUuidV4 } from './outbox';

/** 导入阶段：解析 → 对齐 → 落库 → 完成。 */
export type ImportStage = 'parse' | 'align' | 'write' | 'done';

/** 进度回调载荷：`ratio` 恒在 0..1（解析阶段按字节，其余阶段按批次数）。 */
export interface ImportProgress {
  readonly stage: ImportStage;
  readonly ratio: number;
  readonly processedBytes: number;
  readonly totalBytes: number;
  /** 面向用户的阶段说明（中文）。 */
  readonly label: string;
}

/** 导入可选参数。 */
export interface ImportOptions {
  /** 取消信号：解析 / 对齐 / 落库之间逐点检查。 */
  readonly signal?: AbortSignal;
  /** 进度回调；绝不在 React 渲染期同步调用阻塞逻辑。 */
  readonly onProgress?: (progress: ImportProgress) => void;
  /** 覆盖 `Date.now()`（测试注入固定时钟）。 */
  readonly nowMs?: number;
  /** 原始文件名（用于兜底书名与界面展示）。 */
  readonly fileName?: string;
}

/** 统一导入异常：`code` 直接查 `getErrorCopy`，`userMessage` 是中文可读文案。 */
export class ImportFlowError extends Error {
  readonly code: ErrorCode;
  readonly userMessage: string;

  constructor(code: ErrorCode, userMessage?: string) {
    const copy = getErrorCopy(code);
    super(userMessage ?? copy.message);
    this.name = code === 'import.cancelled' ? 'AbortError' : 'ImportFlowError';
    this.code = code;
    this.userMessage = userMessage ?? copy.message;
  }
}

/** 任意异常 → 统一错误码；无法识别的一律按书包格式错误处理（绝不外露堆栈）。 */
export function toImportErrorCode(error: unknown): ErrorCode {
  if (error instanceof ImportFlowError) {
    return error.code;
  }
  if (error instanceof BookParseError) {
    return error.code;
  }
  if (error instanceof BookPackUpgradeError) {
    return error.errorCode;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return 'import.cancelled';
  }
  if (error instanceof Error && (error.name === 'ZodError' || error instanceof SyntaxError)) {
    return 'import.glint_json_invalid';
  }
  if (error instanceof SyntaxError) {
    return 'import.glint_json_invalid';
  }
  return 'import.glint_json_invalid';
}

/** 任意异常 → 可展示的中文错误（取消优先保留原文案）。 */
export function toImportFlowError(error: unknown): ImportFlowError {
  const code = toImportErrorCode(error);
  if (code === 'import.cancelled') {
    return new ImportFlowError('import.cancelled');
  }
  if (error instanceof ImportFlowError) {
    return error;
  }
  return new ImportFlowError(code);
}

/* ------------------------------------------------------------------ */
/* 内部工具                                                            */
/* ------------------------------------------------------------------ */

/** 从文件名去掉扩展名（`我的书.txt` → `我的书`）。 */
function fileNameTitle(fileName: string | undefined): string | undefined {
  if (fileName === undefined) {
    return undefined;
  }
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').trim();
  return base.length > 0 ? base : undefined;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/** 解析进度包装：解析器按字节上报，这里换算成 0..1 并补齐阶段文案。 */
function parseProgressReporter(
  options: ImportOptions,
  stage: ImportStage,
  label: string,
): ((progress: { readonly processedBytes: number; readonly totalBytes: number }) => void) | undefined {
  const onProgress = options.onProgress;
  if (onProgress === undefined) {
    return undefined;
  }
  return (progress) => {
    const ratio =
      progress.totalBytes > 0
        ? clamp01(progress.processedBytes / progress.totalBytes)
        : 0;
    onProgress({
      stage,
      ratio,
      processedBytes: progress.processedBytes,
      totalBytes: progress.totalBytes,
      label,
    });
  };
}

/** 在事务之外读取本地书的全部活跃章节（对齐输入）。 */
async function loadLocalChapters(driver: SqliteDriver, bookId: string) {
  const chapters = await readLocalBookChapters(driver, bookId);
  return chapters.map((chapter) => ({
    index: chapter.index,
    title: chapter.title,
    paragraphs: chapter.paragraphs,
  }));
}

/** 解析后的书 → 事务内落库（EPUB / TXT 共用）。 */
async function insertParsedBook(
  tx: SqliteTransactionExecutor,
  input: {
    readonly bookId: string;
    readonly parsed: ParsedBook;
    readonly sourceType: 'epub' | 'txt';
    readonly nowMs: number;
  },
): Promise<void> {
  const { bookId, parsed, sourceType, nowMs } = input;
  await tx.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, ?, 'literary', ?, ?, NULL, NULL, NULL, NULL, ?, 0, 0, 0, ?, ?)`,
    [
      bookId,
      sourceType,
      parsed.title,
      parsed.author ?? '佚名',
      parsed.chapters.length,
      nowMs,
      nowMs,
    ],
  );
  for (const chapter of parsed.chapters) {
    await tx.run(
      `INSERT INTO chapters (
         book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
         char_count, content_hash, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        bookId,
        chapter.id,
        chapter.index,
        chapter.title,
        JSON.stringify(chapter.paragraphs),
        chapter.paragraphs.length,
        chapter.paragraphs.reduce((sum, paragraph) => sum + Array.from(paragraph).length, 0),
        chapter.contentHash,
      ],
    );
  }
  await tx.run(
    `INSERT INTO reading_progress (
       book_id, local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms
     ) VALUES (?, 0, 0, NULL, ?)`,
    [bookId, nowMs],
  );
}

/** 纯题包对齐后的单题落库数据。 */
interface AlignedQuestionRecord {
  readonly question: BookPackQuestion;
  readonly sortOrder: number;
  readonly alignedChapterIndex: number | null;
  readonly alignedParagraphIndex: number | null;
  readonly alignmentStatus: 'direct' | 'exact' | 'chapter_fallback' | 'unmatched';
}

/** 纯题包对齐后的知识卡落库数据。 */
interface AlignedCardRecord {
  readonly card: BookPackKnowledgeCard;
  readonly sortOrder: number;
  readonly alignedChapterIndex: number | null;
  readonly alignedParagraphIndex: number | null;
}

/**
 * `QuestionAlignment.status` → `questions.alignment_status`。
 *
 * **必看**：对齐器返回 `'aligned'`，而 SQLite CHECK 只允许
 * `('direct', 'exact', 'chapter_fallback', 'unmatched', 'unaligned')`。
 * 必须映射为 `'exact'`，否则整笔绑定事务会触发约束错误。
 */
function toDbAlignmentStatus(
  status: 'direct' | 'aligned' | 'chapter_fallback' | 'unmatched',
): 'direct' | 'exact' | 'chapter_fallback' | 'unmatched' {
  return status === 'aligned' ? 'exact' : status;
}

/** 题目列值（绑定 / 升级共用）。 */
function questionColumns(
  record: AlignedQuestionRecord,
  contentHash: string,
): readonly (string | number | null)[] {
  const question = record.question;
  const evidenceChapter = question.evidenceLocator?.chapterIndex ?? null;
  const evidenceParagraph = question.evidenceLocator?.paragraphIndex ?? null;
  let optionsJson: string | null = null;
  let correctOptionIndex: number | null = null;
  let correctBoolean: number | null = null;
  let rubricJson: string | null = null;
  if (question.type === 'single_choice') {
    optionsJson = JSON.stringify(question.options);
    correctOptionIndex = question.correctOptionIndex;
  } else if (question.type === 'true_false') {
    correctBoolean = question.correctAnswer ? 1 : 0;
  } else if (question.rubric !== undefined) {
    rubricJson = JSON.stringify(question.rubric);
  }
  return [
    record.sortOrder,
    question.type,
    question.prompt,
    optionsJson,
    correctOptionIndex,
    correctBoolean,
    rubricJson,
    question.referenceAnswer,
    question.explanation,
    question.evidenceQuote,
    question.chapterIndex ?? null,
    evidenceChapter,
    evidenceParagraph,
    record.alignedChapterIndex,
    record.alignedParagraphIndex,
    record.alignmentStatus,
    contentHash,
  ];
}

/**
 * 插入新题（同 id 复活：按传入 stale 写回旧状态，历史作答按 client_event_id 保留）。
 *
 * T-VAN-318：归档旧壳迁移时由调用方按旧 questions 快照传入 `stale`
 * （同 hash 保留旧 stale，不同置 1）；常规首绑 / 新增题传 0。
 */
async function insertAlignedQuestion(
  tx: SqliteTransactionExecutor,
  bookId: string,
  record: AlignedQuestionRecord,
  contentHash: string,
  stale: number = 0,
): Promise<void> {
  await tx.run(
    `INSERT INTO questions (
       book_id, id, sort_order, type, prompt, options_json, correct_option_index,
       correct_boolean, rubric_json, reference_answer, explanation, evidence_quote,
       chapter_index, evidence_chapter_index, evidence_paragraph_index,
       aligned_chapter_index, aligned_paragraph_index, alignment_status,
       content_hash, stale, archived
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
     ON CONFLICT(book_id, id) DO UPDATE SET
       sort_order = excluded.sort_order,
       type = excluded.type,
       prompt = excluded.prompt,
       options_json = excluded.options_json,
       correct_option_index = excluded.correct_option_index,
       correct_boolean = excluded.correct_boolean,
       rubric_json = excluded.rubric_json,
       reference_answer = excluded.reference_answer,
       explanation = excluded.explanation,
       evidence_quote = excluded.evidence_quote,
       chapter_index = excluded.chapter_index,
       evidence_chapter_index = excluded.evidence_chapter_index,
       evidence_paragraph_index = excluded.evidence_paragraph_index,
       aligned_chapter_index = excluded.aligned_chapter_index,
       aligned_paragraph_index = excluded.aligned_paragraph_index,
       alignment_status = excluded.alignment_status,
       content_hash = excluded.content_hash,
       stale = excluded.stale,
       archived = 0`,
    [bookId, record.question.id, ...questionColumns(record, contentHash), stale === 1 ? 1 : 0],
  );
}

/** 更新已变更题：保留历史作答，标 `stale = 1`，同时刷新对齐缓存。 */
async function updateStaleQuestion(
  tx: SqliteTransactionExecutor,
  bookId: string,
  record: AlignedQuestionRecord,
  contentHash: string,
): Promise<void> {
  await tx.run(
    `UPDATE questions
        SET sort_order = ?, type = ?, prompt = ?, options_json = ?, correct_option_index = ?,
            correct_boolean = ?, rubric_json = ?, reference_answer = ?, explanation = ?,
            evidence_quote = ?, chapter_index = ?, evidence_chapter_index = ?,
            evidence_paragraph_index = ?, aligned_chapter_index = ?,
            aligned_paragraph_index = ?, alignment_status = ?, content_hash = ?,
            stale = 1, archived = 0
      WHERE book_id = ? AND id = ?`,
    [...questionColumns(record, contentHash), bookId, record.question.id],
  );
}

/** 升级已不存在的题：只归档，不删除历史作答。 */
async function archiveMissingQuestions(
  tx: SqliteTransactionExecutor,
  bookId: string,
  keepIds: readonly string[],
): Promise<void> {
  if (keepIds.length === 0) {
    await tx.run('UPDATE questions SET archived = 1 WHERE book_id = ? AND archived = 0', [bookId]);
    return;
  }
  const placeholders = keepIds.map(() => '?').join(', ');
  await tx.run(
    `UPDATE questions SET archived = 1
      WHERE book_id = ? AND archived = 0 AND id NOT IN (${placeholders})`,
    [bookId, ...keepIds],
  );
}

/** 知识卡 / 灵感 / 情景：新版有则 upsert，无则归档（绝不硬删）。 */
async function syncSideCollections(
  tx: SqliteTransactionExecutor,
  bookId: string,
  pack: BookPack,
  alignedCards: readonly AlignedCardRecord[],
): Promise<void> {
  const keepCards = alignedCards.map((record) => record.card.id);
  if (keepCards.length === 0) {
    await tx.run(
      'UPDATE knowledge_cards SET archived = 1 WHERE book_id = ? AND archived = 0',
      [bookId],
    );
  } else {
    const placeholders = keepCards.map(() => '?').join(', ');
    await tx.run(
      `UPDATE knowledge_cards SET archived = 1
        WHERE book_id = ? AND archived = 0 AND id NOT IN (${placeholders})`,
      [bookId, ...keepCards],
    );
  }
  for (const record of alignedCards) {
    const card = record.card;
    const evidenceChapter = card.evidenceLocator?.chapterIndex ?? null;
    const evidenceParagraph = card.evidenceLocator?.paragraphIndex ?? null;
    await tx.run(
      `INSERT INTO knowledge_cards (
         book_id, id, sort_order, title, front_trigger, back_insight, common_pitfall, action_step,
         chapter_index, evidence_quote, evidence_chapter_index, evidence_paragraph_index,
         aligned_chapter_index, aligned_paragraph_index, related_question_ids_json, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(book_id, id) DO UPDATE SET
         sort_order = excluded.sort_order,
         title = excluded.title,
         front_trigger = excluded.front_trigger,
         back_insight = excluded.back_insight,
         common_pitfall = excluded.common_pitfall,
         action_step = excluded.action_step,
         chapter_index = excluded.chapter_index,
         evidence_quote = excluded.evidence_quote,
         evidence_chapter_index = excluded.evidence_chapter_index,
         evidence_paragraph_index = excluded.evidence_paragraph_index,
         aligned_chapter_index = excluded.aligned_chapter_index,
         aligned_paragraph_index = excluded.aligned_paragraph_index,
         related_question_ids_json = excluded.related_question_ids_json,
         archived = 0`,
      [
        bookId,
        card.id,
        record.sortOrder,
        card.title,
        card.frontTrigger,
        card.backInsight,
        card.commonPitfall ?? null,
        card.actionStep ?? null,
        card.chapterIndex ?? null,
        card.evidenceQuote ?? null,
        evidenceChapter,
        evidenceParagraph,
        record.alignedChapterIndex,
        record.alignedParagraphIndex,
        JSON.stringify(card.relatedQuestionIds ?? []),
      ],
    );
  }

  const keepInspirations = pack.inspirations.map((inspiration) => inspiration.id);
  if (keepInspirations.length === 0) {
    await tx.run(
      'UPDATE inspirations SET archived = 1 WHERE book_id = ? AND archived = 0',
      [bookId],
    );
  } else {
    const placeholders = keepInspirations.map(() => '?').join(', ');
    await tx.run(
      `UPDATE inspirations SET archived = 1
        WHERE book_id = ? AND archived = 0 AND id NOT IN (${placeholders})`,
      [bookId, ...keepInspirations],
    );
  }
  for (let i = 0; i < pack.inspirations.length; i += 1) {
    const inspiration = pack.inspirations[i];
    if (inspiration === undefined) {
      continue;
    }
    await tx.run(
      `INSERT INTO inspirations (
         book_id, id, sort_order, quote, note, chapter_index,
         evidence_chapter_index, evidence_paragraph_index, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(book_id, id) DO UPDATE SET
         sort_order = excluded.sort_order,
         quote = excluded.quote,
         note = excluded.note,
         chapter_index = excluded.chapter_index,
         evidence_chapter_index = excluded.evidence_chapter_index,
         evidence_paragraph_index = excluded.evidence_paragraph_index,
         archived = 0`,
      [
        bookId,
        inspiration.id,
        i,
        inspiration.quote,
        inspiration.note ?? null,
        inspiration.chapterIndex ?? null,
        inspiration.evidenceLocator?.chapterIndex ?? null,
        inspiration.evidenceLocator?.paragraphIndex ?? null,
      ],
    );
  }

  const keepScenarios = pack.roleplayScenarios.map((scenario) => scenario.id);
  if (keepScenarios.length === 0) {
    await tx.run(
      'UPDATE roleplay_scenarios SET archived = 1 WHERE book_id = ? AND archived = 0',
      [bookId],
    );
  } else {
    const placeholders = keepScenarios.map(() => '?').join(', ');
    await tx.run(
      `UPDATE roleplay_scenarios SET archived = 1
        WHERE book_id = ? AND archived = 0 AND id NOT IN (${placeholders})`,
      [bookId, ...keepScenarios],
    );
  }
  for (let i = 0; i < pack.roleplayScenarios.length; i += 1) {
    const scenario = pack.roleplayScenarios[i];
    if (scenario === undefined) {
      continue;
    }
    await tx.run(
      `INSERT INTO roleplay_scenarios (
         book_id, id, sort_order, title, context, opponent_opening, goal,
         rubric_json, related_card_id, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(book_id, id) DO UPDATE SET
         sort_order = excluded.sort_order,
         title = excluded.title,
         context = excluded.context,
         opponent_opening = excluded.opponent_opening,
         goal = excluded.goal,
         rubric_json = excluded.rubric_json,
         related_card_id = excluded.related_card_id,
         archived = 0`,
      [
        bookId,
        scenario.id,
        i,
        scenario.title,
        scenario.context,
        scenario.opponentOpening,
        scenario.goal,
        scenario.rubric === undefined ? null : JSON.stringify(scenario.rubric),
        scenario.relatedCardId ?? null,
      ],
    );
  }
}

/* ------------------------------------------------------------------ */
/* T-VAN-318：归档旧壳迁移到活跃本地正文目标                             */
/* ------------------------------------------------------------------ */

/** 占位书行（同一 `pack_id` 的另一本旧书）快照。 */
interface PlaceholderBookRow {
  readonly id: string;
  readonly archived: number;
  readonly source_type: string;
  readonly pack_version: number | null;
}

/** questions 旧快照行（旧壳迁移 stale 判定 / 对齐期间变化校验用）。 */
interface QuestionSnapshotRow {
  readonly id: string;
  readonly content_hash: string;
  readonly archived: number;
  readonly stale: number;
}

/** 目标书是否仍有活跃正文（至少一章至少一段非空正文）。 */
async function hasActiveChapterBody(
  executor: SqliteTransactionExecutor,
  bookId: string,
): Promise<boolean> {
  const chapters = await executor.getAll<{ readonly paragraphs_json: string }>(
    'SELECT paragraphs_json FROM chapters WHERE book_id = ? AND archived = 0',
    [bookId],
  );
  for (const chapter of chapters) {
    try {
      const parsed: unknown = JSON.parse(chapter.paragraphs_json);
      if (
        Array.isArray(parsed) &&
        parsed.some((paragraph) => typeof paragraph === 'string' && paragraph.trim().length > 0)
      ) {
        return true;
      }
    } catch {
      // 损坏 JSON 视为无正文。
    }
  }
  return false;
}

function samePlaceholderRow(
  left: PlaceholderBookRow | null,
  right: PlaceholderBookRow | null,
): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.id === right.id &&
    left.archived === right.archived &&
    left.source_type === right.source_type &&
    left.pack_version === right.pack_version
  );
}

function sameQuestionSnapshot(
  left: readonly QuestionSnapshotRow[],
  right: readonly QuestionSnapshotRow[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const leftById = new Map(left.map((row) => [row.id, row]));
  return right.every((row) => {
    const other = leftById.get(row.id);
    return (
      other !== undefined &&
      other.content_hash === row.content_hash &&
      other.archived === row.archived &&
      other.stale === row.stale
    );
  });
}

interface ReadingProgressSnapshotRow {
  readonly reset_epoch: number;
  readonly furthest_chapter_index: number;
  readonly furthest_paragraph_index: number;
  readonly resume_chapter_index: number;
  readonly resume_paragraph_index: number;
  readonly local_scroll_offset: number;
  readonly local_char_offset: number;
  readonly local_anchor_content_hash: string | null;
  readonly updated_at_ms: number;
}

const READING_PROGRESS_SNAPSHOT_COLUMNS = `reset_epoch, furthest_chapter_index,
  furthest_paragraph_index, resume_chapter_index, resume_paragraph_index,
  local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms`;

interface MergedReadingProgress {
  readonly resetEpoch: number;
  readonly furthestChapterIndex: number;
  readonly furthestParagraphIndex: number;
  readonly resumeChapterIndex: number;
  readonly resumeParagraphIndex: number;
  readonly localScrollOffset: number;
  readonly localCharOffset: number;
  readonly localAnchorContentHash: string | null;
  readonly updatedAtMs: number;
}

/** 目标进度行是否仍是刚导入时的全空初始行（无任何阅读与本机锚点）。 */
function isEmptyInitialReadingProgress(row: ReadingProgressSnapshotRow): boolean {
  return (
    row.reset_epoch === 0 &&
    row.furthest_chapter_index === 0 &&
    row.furthest_paragraph_index === 0 &&
    row.resume_chapter_index === 0 &&
    row.resume_paragraph_index === 0 &&
    row.local_scroll_offset === 0 &&
    row.local_char_offset === 0 &&
    (row.local_anchor_content_hash === null || row.local_anchor_content_hash === '')
  );
}

/**
 * 合并「归档旧壳」与「活跃本地正文目标」的阅读进度。
 *
 * - 取两书 epoch 最大值，并把 reset / furthest / resume 三个 epoch 字段统一对齐；
 * - 目标书有效的续读位置 / 最远位置原样保留，不因迁移旧壳被覆盖；
 * - 目标未读（无进度行或仍为空初始行）时保持章首和零本机锚点，旧书坐标与
 *   本机锚点（滚动 / 字符 / 正文哈希）不适用于新正文，统一清零；
 * - 目标书原有有效进度时，本机精确锚点三列照常保留。
 */
function mergeMigratedReadingProgress(
  target: ReadingProgressSnapshotRow | null,
  shell: ReadingProgressSnapshotRow,
  nowMs: number,
): MergedReadingProgress {
  const targetHasOwnProgress = target !== null && !isEmptyInitialReadingProgress(target);
  return {
    resetEpoch: Math.max(shell.reset_epoch, target?.reset_epoch ?? 0),
    furthestChapterIndex: target?.furthest_chapter_index ?? 0,
    furthestParagraphIndex: target?.furthest_paragraph_index ?? 0,
    resumeChapterIndex: target?.resume_chapter_index ?? 0,
    resumeParagraphIndex: target?.resume_paragraph_index ?? 0,
    localScrollOffset: targetHasOwnProgress ? (target?.local_scroll_offset ?? 0) : 0,
    localCharOffset: targetHasOwnProgress ? (target?.local_char_offset ?? 0) : 0,
    localAnchorContentHash: targetHasOwnProgress ? (target?.local_anchor_content_hash ?? null) : null,
    updatedAtMs: Math.max(target?.updated_at_ms ?? 0, shell.updated_at_ms, nowMs),
  };
}

/**
 * 目标书自己待推送的 `reading_progress_*` 事件若 resetEpoch 低于合并后的
 * max epoch，把 resetEpoch 抬到合并值（否则推送 / 投影侧会按旧轮次丢弃）。
 * 只改目标本地书（`payload.bookId === targetBookId`）的事件。
 */
async function raiseTargetPendingReadingProgressResetEpoch(
  tx: SqliteTransactionExecutor,
  targetBookId: string,
  epoch: number,
): Promise<void> {
  if (epoch <= 0) {
    return;
  }
  const rows = await tx.getAll<{ readonly local_seq: number; readonly payload_json: string }>(
    `SELECT local_seq, payload_json FROM sync_outbox
      WHERE origin = 'local' AND delivery_state = 'pending'
        AND event_type IN (
          'reading_progress_furthest',
          'reading_progress_resume',
          'reading_progress_reset'
        )`,
  );
  for (const row of rows) {
    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (payload.bookId !== targetBookId) {
      continue;
    }
    const resetEpoch = payload.resetEpoch;
    if (
      typeof resetEpoch !== 'number' ||
      !Number.isFinite(resetEpoch) ||
      resetEpoch >= epoch
    ) {
      continue;
    }
    payload.resetEpoch = epoch;
    await tx.run('UPDATE sync_outbox SET payload_json = ? WHERE local_seq = ?', [
      JSON.stringify(payload),
      row.local_seq,
    ]);
  }
}

function toCardProgressStatus(value: string): CardProgressStatus {
  return value === 'viewed' || value === 'understood' ? value : 'unseen';
}

/**
 * 把归档旧壳的全部历史迁到活跃本地正文目标，并在释放 `books.pack_id`
 * 唯一约束前清理旧 `books` 行。
 */
async function migrateArchivedShellIntoLocalBook(
  tx: SqliteTransactionExecutor,
  targetBookId: string,
  shellBookId: string,
  packId: string,
  nowMs: number,
): Promise<void> {
  // 1. 删除旧 books 行前先把旧壳待推事件的 bookId 归一为 packId（删后无法再解析）。
  await normalizePendingOutboxEventsForBook(tx, { bookId: shellBookId, packId });

  // 2. 四张历史表直接改挂目标书。
  await tx.run('UPDATE quiz_attempts SET book_id = ? WHERE book_id = ?', [
    targetBookId,
    shellBookId,
  ]);
  await tx.run('UPDATE review_controls SET book_id = ? WHERE book_id = ?', [
    targetBookId,
    shellBookId,
  ]);
  await tx.run('UPDATE action_checkins SET book_id = ? WHERE book_id = ?', [
    targetBookId,
    shellBookId,
  ]);
  await tx.run('UPDATE roleplay_summaries SET book_id = ? WHERE book_id = ?', [
    targetBookId,
    shellBookId,
  ]);

  // 3. card_progress 复合主键 (book_id, card_id)：先合并再删旧，绝不直接 UPDATE 撞主键。
  const shellCards = await tx.getAll<{
    readonly card_id: string;
    readonly status: string;
    readonly updated_at_ms: number;
  }>(
    'SELECT card_id, status, updated_at_ms FROM card_progress WHERE book_id = ?',
    [shellBookId],
  );
  for (const shellCard of shellCards) {
    const existing = await tx.getFirst<{
      readonly status: string;
      readonly updated_at_ms: number;
    }>(
      'SELECT status, updated_at_ms FROM card_progress WHERE book_id = ? AND card_id = ?',
      [targetBookId, shellCard.card_id],
    );
    const shellStatus = toCardProgressStatus(shellCard.status);
    if (existing === null) {
      await tx.run(
        'INSERT INTO card_progress (book_id, card_id, status, updated_at_ms) VALUES (?, ?, ?, ?)',
        [targetBookId, shellCard.card_id, shellStatus, shellCard.updated_at_ms],
      );
      continue;
    }
    const existingStatus = toCardProgressStatus(existing.status);
    const merged = mergeCardProgress(
      { cardId: shellCard.card_id, status: existingStatus },
      { cardId: shellCard.card_id, status: shellStatus },
    );
    const updatedAtMs =
      existingStatus === shellStatus
        ? Math.max(existing.updated_at_ms, shellCard.updated_at_ms)
        : merged.status === existingStatus
          ? existing.updated_at_ms
          : shellCard.updated_at_ms;
    await tx.run(
      'UPDATE card_progress SET status = ?, updated_at_ms = ? WHERE book_id = ? AND card_id = ?',
      [merged.status, updatedAtMs, targetBookId, shellCard.card_id],
    );
  }
  await tx.run('DELETE FROM card_progress WHERE book_id = ?', [shellBookId]);

  // 4. 阅读进度合并（epoch 取两书最大、目标有效位置 / 偏移优先，未读归零）。
  const shellProgress = await tx.getFirst<ReadingProgressSnapshotRow>(
    `SELECT ${READING_PROGRESS_SNAPSHOT_COLUMNS} FROM reading_progress WHERE book_id = ?`,
    [shellBookId],
  );
  if (shellProgress !== null) {
    const targetProgress = await tx.getFirst<ReadingProgressSnapshotRow>(
      `SELECT ${READING_PROGRESS_SNAPSHOT_COLUMNS} FROM reading_progress WHERE book_id = ?`,
      [targetBookId],
    );
    const merged = mergeMigratedReadingProgress(targetProgress, shellProgress, nowMs);
    if (targetProgress === null) {
      await tx.run(
        `INSERT INTO reading_progress (
           book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
           furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
           resume_paragraph_index, local_scroll_offset, local_char_offset,
           local_anchor_content_hash, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          targetBookId,
          merged.resetEpoch,
          merged.resetEpoch,
          merged.furthestChapterIndex,
          merged.furthestParagraphIndex,
          merged.resetEpoch,
          merged.resumeChapterIndex,
          merged.resumeParagraphIndex,
          merged.localScrollOffset,
          merged.localCharOffset,
          merged.localAnchorContentHash,
          merged.updatedAtMs,
        ],
      );
    } else {
      await tx.run(
        `UPDATE reading_progress
            SET reset_epoch = ?, furthest_reset_epoch = ?, furthest_chapter_index = ?,
                furthest_paragraph_index = ?, resume_reset_epoch = ?, resume_chapter_index = ?,
                resume_paragraph_index = ?, local_scroll_offset = ?, local_char_offset = ?,
                local_anchor_content_hash = ?, updated_at_ms = ?
          WHERE book_id = ?`,
        [
          merged.resetEpoch,
          merged.resetEpoch,
          merged.furthestChapterIndex,
          merged.furthestParagraphIndex,
          merged.resetEpoch,
          merged.resumeChapterIndex,
          merged.resumeParagraphIndex,
          merged.localScrollOffset,
          merged.localCharOffset,
          merged.localAnchorContentHash,
          merged.updatedAtMs,
          targetBookId,
        ],
      );
    }
    await raiseTargetPendingReadingProgressResetEpoch(tx, targetBookId, merged.resetEpoch);
  }

  // 5. 旧划线连同 notes（notes 按 highlight_id 关联，随 highlight 行保留）整体改挂目标书：
  //    统一转本章批注汇总（detached），章索引按目标书最大活跃章索引兜底。
  const maxChapterRow = await tx.getFirst<{ readonly max_index: number | null }>(
    'SELECT MAX(chapter_index) AS max_index FROM chapters WHERE book_id = ? AND archived = 0',
    [targetBookId],
  );
  const maxChapterIndex = Math.max(0, maxChapterRow?.max_index ?? 0);
  await tx.run(
    `UPDATE highlights
        SET book_id = ?, detached_to_chapter_summary = 1,
            chapter_index = CASE WHEN chapter_index > ? THEN ? ELSE chapter_index END,
            updated_at_ms = ?
      WHERE book_id = ?`,
    [targetBookId, maxChapterIndex, maxChapterIndex, nowMs, shellBookId],
  );

  // 6. 删除旧 books 行释放 pack_id 唯一约束；旧壳其余内容行随 FK CASCADE 清理
  //    （历史表 / 阅读进度 / 划线已先迁走；旧 questions 快照已由调用方保留）。
  await tx.run('DELETE FROM books WHERE id = ?', [shellBookId]);
}

/** 绑定结果摘要。 */
export interface QuestionPackBindingResult {
  readonly bookId: string;
  readonly packId: string;
  readonly packVersion: number;
  /** 本次绑定是否执行了三态升级（已绑定同 packId 的旧版本）。 */
  readonly upgraded: boolean;
  /** 目标本地书的活跃章节数（云下载摘要用真实章节数）。 */
  readonly chapterCount: number;
  readonly questionCount: number;
  readonly cardCount: number;
  /** 精确对齐 / 章号兜底 / 未命中题数（诊断与界面提示）。 */
  readonly alignment: {
    readonly exact: number;
    readonly chapterFallback: number;
    readonly unmatched: number;
  };
  /** T-VAN-318：升级路径的题目三态计数（首绑路径全为 0）。 */
  readonly upgrade: {
    readonly unchanged: number;
    readonly stale: number;
    readonly archived: number;
    readonly added: number;
  };
}

/**
 * 把纯题包绑定到本地已导入书。
 *
 * 流程固定：
 * 1. 严格校验题包并现算权威哈希；
 * 2. 校验目标书存在且未归档；`pack_id` 不同 / 版本降级直接抛
 *    `BookPackUpgradeError`（`errorCode` 可查文案）；
 * 3. 写事务之外异步对齐全部题目与知识卡（每 128 段让出，随时可取消）；
 * 4. 单事务落库：更新 `books` 绑定字段，保留本地正文、进度与划线不动；
 *    同 `pack_id` 升级按 `unchanged / stale / archived / added` 三态处理并保留历史作答。
 */
export async function bindQuestionPackToLocalBook(
  driver: SqliteDriver,
  localBookId: string,
  rawPack: unknown,
  options: ImportOptions = {},
): Promise<QuestionPackBindingResult> {
  const { pack } = parseAndNormalizeBookPack(rawPack);
  const nowMs = options.nowMs ?? Date.now();
  throwIfAborted(options.signal);

  const binding = await readLocalBookBindingRow(driver, localBookId);
  if (binding === null) {
    throw new ImportFlowError('import.pack_id_mismatch', '要绑定的本地书不存在或已归档，请重新选择。');
  }
  if (binding.pack_id !== null && binding.pack_id !== pack.packId) {
    throw new BookPackUpgradeError(
      'pack_id_mismatch',
      `这本书已绑定「${binding.pack_id}」，与待绑定的「${pack.packId}」不一致`,
    );
  }
  if (
    binding.pack_id === pack.packId &&
    binding.pack_version !== null &&
    pack.packVersion < binding.pack_version
  ) {
    throw new BookPackUpgradeError(
      'pack_version_downgrade',
      `已绑定第 ${binding.pack_version} 版，待绑定为第 ${pack.packVersion} 版`,
    );
  }

  // 目标必须是有真实正文的活跃书：绝不绑定到归档书壳或空正文书壳。
  const localChapters = await loadLocalChapters(driver, localBookId);
  if (
    localChapters.length === 0 ||
    !localChapters.some((chapter) =>
      chapter.paragraphs.some((paragraph) => paragraph.trim().length > 0),
    )
  ) {
    throw new ImportFlowError(
      'import.pack_id_mismatch',
      '这本书没有可绑定的正文，请先导入正文后再绑定题包。',
    );
  }

  // T-VAN-318：同一 packId 的「占位」旧书（旧书包壳 / 被移除的旧本地书）。
  // - 活跃占位：题包已被另一本在架书占用，拒绝；
  // - 归档占位：仅版本不降级时允许，随后把旧壳历史迁移到当前活跃正文目标。
  const placeholder = await driver.getFirst<PlaceholderBookRow>(
    'SELECT id, archived, source_type, pack_version FROM books WHERE pack_id = ? AND id != ?',
    [pack.packId, localBookId],
  );
  if (placeholder !== null) {
    if (placeholder.archived === 0) {
      throw new BookPackUpgradeError(
        'pack_id_mismatch',
        `题包「${pack.packId}」已被另一本书占用，不能重复绑定`,
      );
    }
    if (placeholder.pack_version !== null && pack.packVersion < placeholder.pack_version) {
      throw new BookPackUpgradeError(
        'pack_version_downgrade',
        `旧书已绑定第 ${placeholder.pack_version} 版，待绑定为第 ${pack.packVersion} 版`,
      );
    }
  }
  const placeholderQuestions =
    placeholder === null
      ? []
      : await driver.getAll<QuestionSnapshotRow>(
          `SELECT id, content_hash, archived, stale FROM questions
            WHERE book_id = ? ORDER BY id ASC`,
          [placeholder.id],
        );
  const targetQuestionsBeforeAlign = await driver.getAll<QuestionSnapshotRow>(
    `SELECT id, content_hash, archived, stale FROM questions
      WHERE book_id = ? ORDER BY id ASC`,
    [localBookId],
  );
  const progressReporter = options.onProgress;

  progressReporter?.({
    stage: 'align',
    ratio: 0,
    processedBytes: 0,
    totalBytes: pack.questions.length,
    label: '正在对齐原文段落',
  });

  // 对齐在写事务之外执行：中途取消时数据库 0 写入。
  const questionAlignment = await alignQuestionsToLocalBook(
    pack.questions.map((question) => ({
      id: question.id,
      evidenceQuote: question.evidenceQuote,
      ...(question.chapterIndex === undefined ? {} : { chapterIndex: question.chapterIndex }),
      evidenceLocator: question.evidenceLocator ?? null,
    })),
    localChapters,
    { ...(options.signal === undefined ? {} : { signal: options.signal }), yieldEveryParagraphs: 128 },
  );
  throwIfAborted(options.signal);

  const alignedQuestions: AlignedQuestionRecord[] = [];
  const alignmentStats = { exact: 0, chapterFallback: 0, unmatched: 0 };
  for (let i = 0; i < pack.questions.length; i += 1) {
    const question = pack.questions[i];
    const alignment = questionAlignment.results[i];
    if (question === undefined || alignment === undefined) {
      continue;
    }
    const status = toDbAlignmentStatus(alignment.status);
    if (status === 'exact' || status === 'direct') {
      alignmentStats.exact += 1;
    } else if (status === 'chapter_fallback') {
      alignmentStats.chapterFallback += 1;
    } else {
      alignmentStats.unmatched += 1;
    }
    alignedQuestions.push({
      question,
      sortOrder: i,
      alignedChapterIndex: alignment.locator?.chapterIndex ?? null,
      alignedParagraphIndex: alignment.locator?.paragraphIndex ?? null,
      alignmentStatus: status,
    });
  }

  // 知识卡复用同一套对齐器：没有引文的卡只保留题包自带定位。
  const alignedCards: AlignedCardRecord[] = [];
  for (let i = 0; i < pack.knowledgeCards.length; i += 1) {
    const card = pack.knowledgeCards[i];
    if (card === undefined) {
      continue;
    }
    if (card.evidenceQuote === undefined) {
      alignedCards.push({
        card,
        sortOrder: i,
        alignedChapterIndex: card.evidenceLocator?.chapterIndex ?? null,
        alignedParagraphIndex: card.evidenceLocator?.paragraphIndex ?? null,
      });
      continue;
    }
    const alignment = await alignQuestionToLocalBook(
      {
        id: card.id,
        evidenceQuote: card.evidenceQuote,
        ...(card.chapterIndex === undefined ? {} : { chapterIndex: card.chapterIndex }),
        evidenceLocator: card.evidenceLocator ?? null,
      },
      localChapters,
      { ...(options.signal === undefined ? {} : { signal: options.signal }), yieldEveryParagraphs: 128 },
    );
    throwIfAborted(options.signal);
    alignedCards.push({
      card,
      sortOrder: i,
      alignedChapterIndex: alignment.locator?.chapterIndex ?? null,
      alignedParagraphIndex: alignment.locator?.paragraphIndex ?? null,
    });
  }

  progressReporter?.({
    stage: 'write',
    ratio: 0.85,
    processedBytes: pack.questions.length,
    totalBytes: pack.questions.length,
    label: '正在写入本地书房',
  });
  throwIfAborted(options.signal);

  // 升级路径的题目三态计数（写入事务内统计，事务成功后对外汇报）。
  const upgradeCounts = { unchanged: 0, stale: 0, archived: 0, added: 0 };
  await driver.withTransaction(async (tx) => {
    // M3.5-A / M-21：耗时引文对齐结束、进入落库事务后**立刻二次校验**目标书状态。
    // 对齐期间书可能已被归档、章节可能已被改内容 / 重排，绝不能拿过期快照盲写。
    const freshBook = await tx.getFirst<{
      readonly id: string;
      readonly pack_id: string | null;
      readonly pack_version: number | null;
    }>(
      'SELECT id, pack_id, pack_version FROM books WHERE id = ? AND archived = 0',
      [localBookId],
    );
    if (freshBook === null) {
      throw new ImportFlowError(
        'import.pack_id_mismatch',
        '这本书在题包对齐期间已被归档或移除，请重新选择后再试一次。',
      );
    }
    if (freshBook.pack_id !== binding.pack_id || freshBook.pack_version !== binding.pack_version) {
      throw new ImportFlowError(
        'sync.content_changed',
        '这本书在题包对齐期间发生了变化，请重新打开后再绑定一次。',
      );
    }

    const freshChapters = await tx.getAll<{
      readonly chapter_index: number;
      readonly content_hash: string;
    }>(
      `SELECT chapter_index, content_hash FROM chapters
        WHERE book_id = ? AND archived = 0 ORDER BY chapter_index ASC`,
      [localBookId],
    );
    if (
      freshChapters.length !== localChapters.length ||
      freshChapters.some((row, index) => {
        const previous = localChapters[index];
        return (
          previous === undefined ||
          previous.index !== row.chapter_index ||
          computeChapterHash(previous.title, previous.paragraphs) !== row.content_hash
        );
      })
    ) {
      throw new ImportFlowError(
        'sync.content_changed',
        '这本书的正文在题包对齐期间发生了变化，请重新打开后再绑定一次。',
      );
    }

    // T-VAN-318：二次校验占位旧书与对齐前 questions 快照；期间被改动就整笔拒绝。
    const freshPlaceholder = await tx.getFirst<PlaceholderBookRow>(
      'SELECT id, archived, source_type, pack_version FROM books WHERE pack_id = ? AND id != ?',
      [pack.packId, localBookId],
    );
    if (!samePlaceholderRow(freshPlaceholder, placeholder)) {
      throw new ImportFlowError(
        'sync.content_changed',
        '这本书在题包对齐期间发生了变化，请重新打开后再绑定一次。',
      );
    }
    const freshPlaceholderQuestions =
      freshPlaceholder === null
        ? []
        : await tx.getAll<QuestionSnapshotRow>(
            `SELECT id, content_hash, archived, stale FROM questions
              WHERE book_id = ? ORDER BY id ASC`,
            [freshPlaceholder.id],
          );
    const freshTargetQuestions = await tx.getAll<QuestionSnapshotRow>(
      `SELECT id, content_hash, archived, stale FROM questions
        WHERE book_id = ? ORDER BY id ASC`,
      [localBookId],
    );
    if (
      !sameQuestionSnapshot(freshPlaceholderQuestions, placeholderQuestions) ||
      !sameQuestionSnapshot(freshTargetQuestions, targetQuestionsBeforeAlign)
    ) {
      throw new ImportFlowError(
        'sync.content_changed',
        '这本书在题包对齐期间发生了变化，请重新打开后再绑定一次。',
      );
    }

    // 以本地章节作为「新旧同一套章节」：升级规划不会归档任何本地正文。
    const localChapterRefs = localChapters.map((chapter, index) => ({
      id: `local-ch-${index}`,
      contentHash: `local-hash-${chapter.index}`,
    }));
    const upgraded = freshBook.pack_id === pack.packId;

    // 旧 questions 快照（同 id 同 hash 保留 stale；hash 变化置 1）：
    // 目标书既有题优先，归档旧壳快照覆盖同名题。
    const previousQuestions = new Map<string, QuestionSnapshotRow>();
    for (const row of freshTargetQuestions) {
      previousQuestions.set(row.id, row);
    }
    for (const row of freshPlaceholderQuestions) {
      previousQuestions.set(row.id, row);
    }

    // 只迁归档旧壳到活跃本地正文目标；删旧书释放 books.pack_id 唯一约束。
    if (!upgraded && freshPlaceholder !== null) {
      await migrateArchivedShellIntoLocalBook(
        tx,
        localBookId,
        freshPlaceholder.id,
        pack.packId,
        nowMs,
      );
    }

    const existingQuestionRows = await tx.getAll<QuestionSnapshotRow>(
      `SELECT id, content_hash, archived, stale FROM questions
        WHERE book_id = ? ORDER BY id ASC`,
      [localBookId],
    );
    if (!upgraded) {
      // 首次绑定：库内已有题目（同一本地书先前的练习快照）不与新题混判，
      // 全部按「旧快照」归档保留；随后新题完整落库。
      await archiveMissingQuestions(
        tx,
        localBookId,
        pack.questions.map((question) => question.id),
      );
    } else {
      const plan = planBookPackUpgrade(
        {
          packId: pack.packId,
          packVersion: freshBook.pack_version ?? 0,
          chapters: localChapterRefs.map((chapter) => ({ ...chapter })),
          questions: existingQuestionRows.map((row) => ({
            id: row.id,
            contentHash: row.content_hash,
          })),
        },
        {
          packId: pack.packId,
          packVersion: pack.packVersion,
          chapters: localChapterRefs.map((chapter) => ({ ...chapter })),
          questions: pack.questions.map((question) => ({
            id: question.id,
            contentHash: question.contentHash ?? '',
          })),
        },
      );
      const incoming = new Map(alignedQuestions.map((record) => [record.question.id, record]));
      const counts = { unchanged: 0, stale: 0, archived: 0, added: 0 };
      for (const entry of plan.questions) {
        counts[entry.status] += 1;
        const record = incoming.get(entry.id);
        if (entry.status === 'archived') {
          // 新版已移除：只归档，历史作答与复习进度原样保留。
          await tx.run('UPDATE questions SET archived = 1 WHERE book_id = ? AND id = ?', [
            localBookId,
            entry.id,
          ]);
          continue;
        }
        if (record === undefined) {
          continue;
        }
        if (entry.status === 'stale') {
          await updateStaleQuestion(
            tx,
            localBookId,
            record,
            record.question.contentHash ?? '',
          );
        } else if (entry.status === 'added') {
          await insertAlignedQuestion(
            tx,
            localBookId,
            record,
            record.question.contentHash ?? '',
            0,
          );
        } else {
          // unchanged：判分语义未变 → 保留历史作答与复习进度（含既有 stale 标记，
          // 绝不因再次升级把 stale=1 清回 0）；非判分展示 / 定位字段仍一并写正
          // （M3.5-C / R-M02：修错别字、润色解析、修正原书引文必须立即生效）。
          await tx.run(
            `UPDATE questions
                SET explanation = ?, evidence_quote = ?, chapter_index = ?,
                    evidence_chapter_index = ?, evidence_paragraph_index = ?,
                    sort_order = ?, aligned_chapter_index = ?, aligned_paragraph_index = ?,
                    alignment_status = ?, archived = 0
              WHERE book_id = ? AND id = ?`,
            [
              record.question.explanation,
              record.question.evidenceQuote,
              record.question.chapterIndex ?? null,
              record.question.evidenceLocator?.chapterIndex ?? null,
              record.question.evidenceLocator?.paragraphIndex ?? null,
              record.sortOrder,
              record.alignedChapterIndex,
              record.alignedParagraphIndex,
              record.alignmentStatus,
              localBookId,
              entry.id,
            ],
          );
        }
      }
      Object.assign(upgradeCounts, counts);
    }

    if (!upgraded) {
      for (const record of alignedQuestions) {
        const questionId = record.question.id;
        const contentHash = record.question.contentHash ?? '';
        const previous = previousQuestions.get(questionId);
        const stale =
          previous === undefined
            ? 0
            : previous.content_hash === contentHash
              ? previous.stale === 1
                ? 1
                : 0
              : 1;
        await insertAlignedQuestion(tx, localBookId, record, contentHash, stale);
      }
    }

    await syncSideCollections(tx, localBookId, pack, alignedCards);

    // M3.5-A / M-07：纯题包「版本升级」（章节正文一字未改）时，既有正文划线
    // 必须继续锚定段落——把它们的 pack_id / pack_version 推进到新版题包。
    //
    // 只在版本升级路径执行，且只推进**已绑定书包**的划线：
    // 本地导入书首次绑包时，原有划线的 `pack_id` 保持 NULL（`isAnchoredHighlight`
    // 对双侧 packId 为 null 的情形只看哈希与段号），绝不把本地划线偷偷“升级”成
    // 书包划线，避免语义漂移。
    if (upgraded) {
      await tx.run(
        `UPDATE highlights
            SET pack_id = ?, pack_version = ?, updated_at_ms = ?
          WHERE book_id = ? AND pack_id IS NOT NULL
            AND deleted_at_ms IS NULL AND detached_to_chapter_summary = 0`,
        [pack.packId, pack.packVersion, nowMs, localBookId],
      );
    }

    await tx.run(
      `UPDATE books
          SET pack_id = ?, pack_version = ?, kind = ?, question_count = ?, card_count = ?,
              updated_at_ms = ?
        WHERE id = ?`,
      [
        pack.packId,
        pack.packVersion,
        pack.book.kind,
        pack.questions.length,
        pack.knowledgeCards.length,
        nowMs,
        localBookId,
      ],
    );
    // T-M4-B3：本地导入书绑定题包后，在同一事务内重放暂存的外键依赖事件，
    // 并把先前以 packId 落库的五表 book_id 归一为本地 bookId。
    await replayDeferredBookStates(tx, localBookId, pack.packId, nowMs);
    // T-VAN-318：主动绑定即解除「不再预置」标记（与落库同一事务，失败一起回滚）。
    await clearDismissedDemoPackId(tx, pack.packId, nowMs);
  });

  progressReporter?.({
    stage: 'done',
    ratio: 1,
    processedBytes: pack.questions.length,
    totalBytes: pack.questions.length,
    label: '题包已绑定',
  });

  return {
    bookId: localBookId,
    packId: pack.packId,
    packVersion: pack.packVersion,
    upgraded: binding.pack_id === pack.packId,
    chapterCount: localChapters.length,
    questionCount: pack.questions.length,
    cardCount: pack.knowledgeCards.length,
    alignment: alignmentStats,
    upgrade: { ...upgradeCounts },
  };
}

/* ------------------------------------------------------------------ */
/* 来源 1：EPUB                                                        */
/* ------------------------------------------------------------------ */

/**
 * 从 EPUB 字节流导入（非阻塞、可取消、单事务落库）。
 *
 * 先做 25MB 预检，再按 64KB 分块解析（`parseEpub` 内部让出主线程）；
 * 解析完成后才进入写事务，因此解析中途取消时数据库 0 脏记录。
 */
export async function importEpubFromBytes(
  driver: SqliteDriver,
  input: { readonly bytes: Uint8Array; readonly fileName?: string },
  options: ImportOptions = {},
): Promise<LibraryBookSummary> {
  const nowMs = options.nowMs ?? Date.now();
  try {
    assertImportSize(input.bytes);
  } catch (error) {
    throw toImportFlowError(error);
  }
  throwIfAborted(options.signal);
  options.onProgress?.({
    stage: 'parse',
    ratio: 0,
    processedBytes: 0,
    totalBytes: input.bytes.byteLength,
    label: '正在解析电子书',
  });

  let parsed: ParsedBook;
  try {
    parsed = await parseEpub(
      { bytes: input.bytes, ...(input.fileName === undefined ? {} : { fileName: input.fileName }) },
      {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onProgress === undefined
          ? {}
          : { onProgress: parseProgressReporter(options, 'parse', '正在解析电子书') }),
      },
    );
  } catch (error) {
    throw toImportFlowError(error);
  }
  throwIfAborted(options.signal);

  const bookId = generateUuidV4();
  try {
    await driver.withTransaction(async (tx) => {
      await insertParsedBook(tx, {
        bookId,
        parsed: {
          ...parsed,
          title:
            parsed.title.trim().length > 0
              ? parsed.title
              : (fileNameTitle(input.fileName) ?? '未命名书籍'),
        },
        sourceType: 'epub',
        nowMs,
      });
    });
  } catch (error) {
    throw toImportFlowError(error);
  }
  const summary = await readImportedSummary(driver, bookId);
  options.onProgress?.({
    stage: 'done',
    ratio: 1,
    processedBytes: input.bytes.byteLength,
    totalBytes: input.bytes.byteLength,
    label: '电子书已收入书房',
  });
  return summary;
}

/* ------------------------------------------------------------------ */
/* 来源 2：TXT                                                         */
/* ------------------------------------------------------------------ */

/** 从 TXT 字节流导入（自动探测 UTF-8 / GB18030 / GBK / UTF-16LE）。 */
export async function importTxtFromBytes(
  driver: SqliteDriver,
  input: { readonly bytes: Uint8Array; readonly fileName?: string },
  options: ImportOptions = {},
): Promise<LibraryBookSummary> {
  const nowMs = options.nowMs ?? Date.now();
  try {
    assertImportSize(input.bytes);
  } catch (error) {
    throw toImportFlowError(error);
  }
  throwIfAborted(options.signal);
  options.onProgress?.({
    stage: 'parse',
    ratio: 0,
    processedBytes: 0,
    totalBytes: input.bytes.byteLength,
    label: '正在解析纯文本',
  });

  let parsed: ParsedBook;
  try {
    parsed = await parseTxt(
      { bytes: input.bytes, ...(input.fileName === undefined ? {} : { fileName: input.fileName }) },
      {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.onProgress === undefined
          ? {}
          : { onProgress: parseProgressReporter(options, 'parse', '正在解析纯文本') }),
      },
    );
  } catch (error) {
    throw toImportFlowError(error);
  }
  throwIfAborted(options.signal);

  const bookId = generateUuidV4();
  try {
    await driver.withTransaction(async (tx) => {
      await insertParsedBook(tx, {
        bookId,
        parsed: {
          ...parsed,
          title:
            parsed.title.trim().length > 0
              ? parsed.title
              : (fileNameTitle(input.fileName) ?? '未命名书籍'),
        },
        sourceType: 'txt',
        nowMs,
      });
    });
  } catch (error) {
    throw toImportFlowError(error);
  }
  const summary = await readImportedSummary(driver, bookId);
  options.onProgress?.({
    stage: 'done',
    ratio: 1,
    processedBytes: input.bytes.byteLength,
    totalBytes: input.bytes.byteLength,
    label: '纯文本已收入书房',
  });
  return summary;
}

/* ------------------------------------------------------------------ */
/* 来源 3：粘贴长文                                                    */
/* ------------------------------------------------------------------ */

/** 粘贴长文输入。 */
export interface PastedArticleInput {
  readonly title: string;
  readonly author?: string;
  readonly content: string;
}

/** 把长文按空行 / 换行切分为干净段落。 */
export function splitPastedParagraphs(content: string): string[] {
  const normalized = content.replace(/\r\n?/g, '\n');
  const rawSegments = normalized.split(/\n\s*\n/);
  const paragraphs: string[] = [];
  for (const segment of rawSegments) {
    for (const line of segment.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        paragraphs.push(trimmed);
      }
    }
  }
  return paragraphs;
}

/** 取首句前 18 个码点作为书名兜底。 */
function deriveArticleTitle(paragraphs: readonly string[]): string {
  const head = paragraphs[0] ?? '';
  const firstSentence = head.split(/[。！？!?；;]/)[0] ?? head;
  const codePoints = Array.from(firstSentence.trim());
  return codePoints.slice(0, 18).join('') || '未命名长文';
}

/**
 * 导入粘贴长文（单章、权威章节哈希、单事务落库）。
 *
 * 正文为空时抛 `ImportFlowError`（中文可读文案），绝不写入半本书。
 */
export async function importPastedArticle(
  driver: SqliteDriver,
  input: PastedArticleInput,
  options: ImportOptions = {},
): Promise<LibraryBookSummary> {
  const paragraphs = splitPastedParagraphs(input.content);
  if (paragraphs.length === 0) {
    throw new ImportFlowError(
      'import.unsupported_format',
      '正文还是空的，先贴一点内容再收入书房。',
    );
  }
  throwIfAborted(options.signal);
  const nowMs = options.nowMs ?? Date.now();
  const title =
    input.title.trim().length > 0 ? input.title.trim() : deriveArticleTitle(paragraphs);
  const author =
    input.author !== undefined && input.author.trim().length > 0
      ? input.author.trim()
      : '本地摘录';
  const chapterTitle = title;
  const contentHash = computeChapterHash(chapterTitle, paragraphs);
  const bookId = generateUuidV4();

  try {
    await driver.withTransaction(async (tx) => {
      await tx.run(
        `INSERT INTO books (
           id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
           cover_hue, cover_motif, chapter_count, question_count, card_count,
           archived, imported_at_ms, updated_at_ms
         ) VALUES (?, NULL, NULL, 'pasted_article', 'literary', ?, ?, NULL, NULL, NULL, NULL, 1, 0, 0, 0, ?, ?)`,
        [bookId, title, author, nowMs, nowMs],
      );
      await tx.run(
        `INSERT INTO chapters (
           book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
           char_count, content_hash, archived
         ) VALUES (?, 'ch-0', 0, ?, ?, ?, ?, ?, 0)`,
        [
          bookId,
          chapterTitle,
          JSON.stringify(paragraphs),
          paragraphs.length,
          paragraphs.reduce((sum, paragraph) => sum + Array.from(paragraph).length, 0),
          contentHash,
        ],
      );
      await tx.run(
        `INSERT INTO reading_progress (
           book_id, local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms
         ) VALUES (?, 0, 0, NULL, ?)`,
        [bookId, nowMs],
      );
    });
  } catch (error) {
    throw toImportFlowError(error);
  }
  const summary = await readImportedSummary(driver, bookId);
  options.onProgress?.({
    stage: 'done',
    ratio: 1,
    processedBytes: input.content.length,
    totalBytes: input.content.length,
    label: '长文已收入书房',
  });
  return summary;
}

/* ------------------------------------------------------------------ */
/* 来源 4：.glint.json                                                 */
/* ------------------------------------------------------------------ */

/** 纯题包需要用户选择绑定目标时的返回。 */
export interface PackNeedsBindingOutcome {
  readonly kind: 'needs_binding';
  readonly packId: string;
  readonly packVersion: number;
  readonly packTitle: string;
  readonly candidates: readonly LibraryBookSummary[];
}

/** 完整书包 / 独立纯题包 / 绑定完成的结果。 */
export type GlintJsonImportOutcome =
  | {
      readonly kind: 'upserted';
      readonly bookId: string;
      readonly packId: string;
      readonly packVersion: number;
      readonly action: 'inserted' | 'unchanged' | 'upgraded';
      /** T-VAN-318：upsert 落库摘要（云下载 toast / 诊断直接消费）。 */
      readonly summary: BookPackUpsertSummary;
    }
  | {
      readonly kind: 'bound';
      readonly binding: QuestionPackBindingResult;
      readonly matchedByTitle: boolean;
    }
  | PackNeedsBindingOutcome;

/** 归一化书名：NFKC、去空白、去书名号，用于纯题包自动匹配。 */
export function normalizePackBookTitle(title: string): string {
  return title
    .normalize('NFKC')
    .replace(/[\s《》「」『』【】]/g, '')
    .toLowerCase();
}

/** 解析 `.glint.json` 字节流（UTF-8）；非法 JSON 映射为 `import.glint_json_invalid`。 */
export function parseGlintJsonBytes(bytes: Uint8Array): unknown {
  let text: string;
  try {
    // 复用 `@glint/core` 的纯 JS UTF-8 解码器：Hermes 上没有原生 `TextDecoder`，
    // 这里绝不能依赖 DOM / Node 全局。
    text = decodeUtf8Bytes(bytes);
  } catch (error) {
    throw new ImportFlowError('import.glint_json_invalid');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw toImportFlowError(error);
  }
}

/** JSON 中是否带非空 `chapters`（完整书包判定）。 */
function hasPackChapters(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) {
    return false;
  }
  const chapters = (raw as { chapters?: unknown }).chapters;
  return Array.isArray(chapters) && chapters.length > 0;
}

/** 判断某本书是否是本地导入的有正文章籍。 */
export function isLocalContentBook(sourceType: string): boolean {
  return sourceType === 'epub' || sourceType === 'txt' || sourceType === 'pasted_article';
}

/**
 * 解析并导入 `.glint.json`（T-VAN-318 统一纯题包分流，JSON 导入与云下载共用）：
 * - 带 `chapters` 的完整书包 → 直接 `upsertBookPack`（三态升级；本地壳书 / 归档壳书
 *   的复活、正文回填与 stale 恢复均在 upsert 的既有升级事务内完成）；
 * - 纯题包命中「活跃且有真实正文」的既有书 → 沿旧 bind 路径升级（兼容既有 cloud/demo）；
 * - 活跃但无正文的既有书（独立纯题包书）→ `upsertBookPack` 原地升级，绝不绑定空正文；
 * - 归档书壳彻底跳过旧 bind 分支，纯题包先找活跃正文候选：
 *   - 唯一同名命中 → 绑定该活跃本地正文书（bind 内部迁移归档旧壳历史）；
 *   - 未匹配但有候选 → `needs_binding`（云端下载返回温和提示）；
 *   - 无候选 → `upsertBookPack`（独立题包入库 / 归档旧章）。
 * - 主动导入 / 下载调用 upsert 时传 `clearDemoDismissal: true`；bind 路径在写事务内清除。
 */
export async function importGlintJsonPack(
  driver: SqliteDriver,
  rawPack: unknown,
  options: ImportOptions = {},
): Promise<GlintJsonImportOutcome> {
  // 先校验一次以拿到 packId / 书目信息；正式落库路径内部会再校验（保持单一真源）。
  const { pack } = parseAndNormalizeBookPack(rawPack);
  throwIfAborted(options.signal);
  const nowMs = options.nowMs ?? Date.now();

  const existing = await driver.getFirst<{
    id: string;
    source_type: string;
    archived: number;
    pack_version: number | null;
  }>(
    'SELECT id, source_type, archived, pack_version FROM books WHERE pack_id = ?',
    [pack.packId],
  );

  const incomingHasChapters = hasPackChapters(rawPack);
  const upsertOptions = {
    sourceType: 'book_pack' as const,
    nowMs,
    clearDemoDismissal: true,
  };

  // 完整书包：直接 upsertBookPack（不做纯题包 bind 分流）。
  if (incomingHasChapters) {
    const result = await upsertBookPack(driver, rawPack, upsertOptions);
    return {
      kind: 'upserted',
      bookId: result.bookId,
      packId: result.packId,
      packVersion: result.packVersion,
      action: result.action,
      summary: result.summary,
    };
  }

  // 纯题包 + 活跃既有书：只有确有真实正文才沿旧 bind 路径升级。
  if (existing !== null && existing.archived === 0) {
    if (await hasActiveChapterBody(driver, existing.id)) {
      // 兼容既有 cloud / demo：保留正文 / 进度 / 划线，只升级题与卡片。
      const binding = await bindQuestionPackToLocalBook(driver, existing.id, rawPack, {
        ...options,
        nowMs,
      });
      return { kind: 'bound', binding, matchedByTitle: false };
    }
    // 活跃但无正文（独立纯题包书）：原地 upsert，绝不绑定归档 / 空正文书。
    const result = await upsertBookPack(driver, rawPack, upsertOptions);
    return {
      kind: 'upserted',
      bookId: result.bookId,
      packId: result.packId,
      packVersion: result.packVersion,
      action: result.action,
      summary: result.summary,
    };
  }

  // 归档书壳（或此前无同 packId 书）：纯题包先找活跃正文候选本地书。
  const candidates: LibraryBookSummary[] = [];
  for (const candidate of await listBindableLocalBooks(driver)) {
    if (await hasActiveChapterBody(driver, candidate.id)) {
      candidates.push(candidate);
    }
  }
  const targetTitle = normalizePackBookTitle(pack.book.title);
  const titleMatches = candidates.filter(
    (candidate) => normalizePackBookTitle(candidate.title) === targetTitle,
  );
  if (titleMatches.length === 1) {
    const target = titleMatches[0] as LibraryBookSummary;
    const binding = await bindQuestionPackToLocalBook(driver, target.id, rawPack, {
      ...options,
      nowMs,
    });
    return { kind: 'bound', binding, matchedByTitle: true };
  }
  if (candidates.length === 0) {
    // 无活跃正文候选：独立题包入库 / 归档书壳由 upsert 在既有升级事务内处理（归档旧章）。
    const result = await upsertBookPack(driver, rawPack, upsertOptions);
    return {
      kind: 'upserted',
      bookId: result.bookId,
      packId: result.packId,
      packVersion: result.packVersion,
      action: result.action,
      summary: result.summary,
    };
  }
  return {
    kind: 'needs_binding',
    packId: pack.packId,
    packVersion: pack.packVersion,
    packTitle: pack.book.title,
    candidates,
  };
}

/** 读取刚导入书籍的汇总（书房刷新用）；异常时回退到最小快照。 */
async function readImportedSummary(
  driver: SqliteDriver,
  bookId: string,
): Promise<LibraryBookSummary> {
  const detail = await getBookDetail(driver, bookId);
  if (detail === null) {
    throw new ImportFlowError('import.unsupported_format', '导入的书没有成功写入本地书房，请再试一次。');
  }
  const { chapters: _chapters, pack: _pack, ...summary } = detail;
  return summary;
}

/** 供 UI 复用：判断书包 JSON 是否是纯题包（无 `chapters`）。 */
export function isPureQuestionPack(raw: unknown): boolean {
  return !hasPackChapters(raw);
}
