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
  parseAndNormalizeBookPack,
  parseEpub,
  parseTxt,
  planBookPackUpgrade,
  throwIfAborted,
  type BookPack,
  type BookPackKnowledgeCard,
  type BookPackQuestion,
  type ErrorCode,
  type ParsedBook,
} from '@glint/core';

import { upsertBookPack } from './book-pack-store';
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
    `INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, ?)`,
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

/** 插入新题（同 id 复活：清空旧状态，历史作答按 client_event_id 保留）。 */
async function insertAlignedQuestion(
  tx: SqliteTransactionExecutor,
  bookId: string,
  record: AlignedQuestionRecord,
  contentHash: string,
): Promise<void> {
  await tx.run(
    `INSERT INTO questions (
       book_id, id, sort_order, type, prompt, options_json, correct_option_index,
       correct_boolean, rubric_json, reference_answer, explanation, evidence_quote,
       chapter_index, evidence_chapter_index, evidence_paragraph_index,
       aligned_chapter_index, aligned_paragraph_index, alignment_status,
       content_hash, stale, archived
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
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
       stale = 0,
       archived = 0`,
    [bookId, record.question.id, ...questionColumns(record, contentHash)],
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

/** 绑定结果摘要。 */
export interface QuestionPackBindingResult {
  readonly bookId: string;
  readonly packId: string;
  readonly packVersion: number;
  /** 本次绑定是否执行了三态升级（已绑定同 packId 的旧版本）。 */
  readonly upgraded: boolean;
  readonly questionCount: number;
  readonly cardCount: number;
  /** 精确对齐 / 章号兜底 / 未命中题数（诊断与界面提示）。 */
  readonly alignment: {
    readonly exact: number;
    readonly chapterFallback: number;
    readonly unmatched: number;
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
  const occupied = await driver.getFirst<{ id: string }>(
    'SELECT id FROM books WHERE pack_id = ? AND id != ?',
    [pack.packId, localBookId],
  );
  if (occupied !== null) {
    throw new BookPackUpgradeError(
      'pack_id_mismatch',
      `题包「${pack.packId}」已被另一本书占用，不能重复绑定`,
    );
  }

  const localChapters = await loadLocalChapters(driver, localBookId);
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

    // 以本地章节作为「新旧同一套章节」：升级规划不会归档任何本地正文。
    const localChapterRefs = localChapters.map((chapter, index) => ({
      id: `local-ch-${index}`,
      contentHash: `local-hash-${chapter.index}`,
    }));
    const existingQuestionRows = await tx.getAll<{ id: string; content_hash: string; archived: number }>(
      'SELECT id, content_hash, archived FROM questions WHERE book_id = ?',
      [localBookId],
    );

    const upgraded = freshBook.pack_id === pack.packId;
    if (!upgraded) {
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
      for (const entry of plan.questions) {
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
          );
        } else {
          // unchanged：判分语义未变 → 保留历史作答与复习进度；
          // 但非判分展示 / 定位字段必须一并写正（M3.5-C / R-M02）：
          // 修错别字、润色解析、修正原书引文都不改判分哈希，却必须立即生效。
          await tx.run(
            `UPDATE questions
                SET explanation = ?, evidence_quote = ?, chapter_index = ?,
                    evidence_chapter_index = ?, evidence_paragraph_index = ?,
                    sort_order = ?, aligned_chapter_index = ?, aligned_paragraph_index = ?,
                    alignment_status = ?, stale = 0, archived = 0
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
    }

    if (!upgraded) {
      for (const record of alignedQuestions) {
        await insertAlignedQuestion(tx, localBookId, record, record.question.contentHash ?? '');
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
    questionCount: pack.questions.length,
    cardCount: pack.knowledgeCards.length,
    alignment: alignmentStats,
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
        `INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, ?)`,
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
 * 解析并导入 `.glint.json`：
 * - 带 `chapters` 的完整书包 → `upsertBookPack`（同 `pack_id` 自动三态升级）；
 * - 纯题包且库中已有同 `pack_id` 的书、且该书有本地正文 → 对齐后绑定升级
 *   （绝不让 `upsertBookPack` 把既有正文整章归档）；
 * - 纯题包且唯一同名未绑定本地书 → 自动绑定；
 * - 纯题包但没有可绑定本地书 → 作为独立题包书目入库；
 * - 纯题包且有多个候选 / 无同名命中 → 返回 `needs_binding`，由抽屉让用户选择。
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
    pack_version: number | null;
  }>('SELECT id, source_type, pack_version FROM books WHERE pack_id = ?', [pack.packId]);

  const incomingHasChapters = hasPackChapters(rawPack);
  const existingChapterCount =
    existing === null
      ? 0
      : ((
          await driver.getFirst<{ count: number }>(
            'SELECT COUNT(*) AS count FROM chapters WHERE book_id = ? AND archived = 0',
            [existing.id],
          )
        )?.count ?? 0);
  if (existing !== null && existingChapterCount > 0 && !incomingHasChapters) {
    // 纯题包升级：保留本地正文 / 阅读进度 / 划线，只升级题与卡片。
    const binding = await bindQuestionPackToLocalBook(driver, existing.id, rawPack, {
      ...options,
      nowMs,
    });
    return { kind: 'bound', binding, matchedByTitle: false };
  }

  if (incomingHasChapters || existing !== null) {
    const result = await upsertBookPack(driver, rawPack, {
      sourceType: 'book_pack',
      nowMs,
    });
    return {
      kind: 'upserted',
      bookId: result.bookId,
      packId: result.packId,
      packVersion: result.packVersion,
      action: result.action,
    };
  }

  // 纯题包：按归一化书名在未绑定本地书中寻找唯一匹配。
  const candidates = await listBindableLocalBooks(driver);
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
    const result = await upsertBookPack(driver, rawPack, {
      sourceType: 'book_pack',
      nowMs,
    });
    return {
      kind: 'upserted',
      bookId: result.bookId,
      packId: result.packId,
      packVersion: result.packVersion,
      action: result.action,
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
