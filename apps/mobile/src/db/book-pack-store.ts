/**
 * 书包入库与三态升级（VAN-239）。
 *
 * 原则（与 `@glint/core` 的 `planBookPackUpgrade` 完全一致）：
 * - 历史作答、复习进度、划线绝不硬删；
 * - 新版移除的章节 / 题目只归档（`archived = 1`），行永远保留；
 * - 题目内容变化标 `stale = 1`（建议重练，旧作答仍是事实）；
 * - 章节内容变化时，该章既有划线统一转「本章批注汇总」
 *   （`detached_to_chapter_summary = 1`），绝不硬挂到错位段落；
 * - 同版本、同哈希的重复导入走快速幂等跳过，不碰任何既有数据。
 *
 * 所有写库动作在**同一个** `driver.withTransaction` 内完成：导入失败
 * 不会留下半本书。
 */
import {
  planBookPackUpgrade,
  parseAndNormalizeBookPack,
  type BookPack,
  type BookPackChapter,
  type BookPackHashWarning,
  type BookPackKnowledgeCard,
  type BookPackQuestion,
  type BookPackUpgradePlan,
} from '@glint/core';

import type { SqliteDriver, SqliteTransactionExecutor } from './driver';

/** 书包来源：内置示范包或用户导入的书包。 */
export type BookPackSourceType = 'demo_pack' | 'book_pack';

/** `upsertBookPack` 可选参数。 */
export interface UpsertBookPackOptions {
  /** 首次导入时的来源标记，默认 `book_pack`；已有书保留原来源。 */
  readonly sourceType?: BookPackSourceType;
  /** 覆盖 `Date.now()`（测试注入固定时钟）。 */
  readonly nowMs?: number;
}

/** 单次 upsert 的动作类别。 */
export type BookPackUpsertAction = 'inserted' | 'unchanged' | 'upgraded';

/** 单次 upsert 的落库摘要（诊断 / 测试断言用）。 */
export interface BookPackUpsertSummary {
  readonly chapters: number;
  readonly questions: number;
  readonly knowledgeCards: number;
  readonly inspirations: number;
  readonly roleplayScenarios: number;
  readonly archivedChapters: number;
  readonly archivedQuestions: number;
  readonly staleQuestions: number;
  readonly detachedHighlights: number;
}

/** `upsertBookPack` 返回结果。 */
export interface BookPackUpsertResult {
  readonly bookId: string;
  readonly packId: string;
  readonly packVersion: number;
  readonly action: BookPackUpsertAction;
  readonly warnings: readonly BookPackHashWarning[];
  /** 同版本重放发生哈希漂移时的升级规划（无规划为 null）。 */
  readonly upgradePlan: BookPackUpgradePlan | null;
  readonly summary: BookPackUpsertSummary;
}

/** 数据库里 books 行的最小快照。 */
interface ExistingBookRow {
  readonly id: string;
  readonly pack_version: number | null;
}

/** 数据库里 chapters 行的升级快照。 */
interface ExistingChapterRow {
  readonly id: string;
  readonly chapter_index: number;
  readonly content_hash: string;
  readonly archived: number;
}

/** 数据库里 questions 行的升级快照。 */
interface ExistingQuestionRow {
  readonly id: string;
  readonly content_hash: string;
  readonly archived: number;
}

/** 统计段落的字符数（按 Unicode 码点计，中文一字一符）。 */
function countCharacters(paragraphs: readonly string[]): number {
  let total = 0;
  for (const paragraph of paragraphs) {
    total += Array.from(paragraph).length;
  }
  return total;
}

/** `evidenceLocator` → 落库的章节 / 段落索引。 */
function locatorIndexes(
  locator: { readonly chapterIndex: number; readonly paragraphIndex: number } | undefined,
): { readonly chapter: number | null; readonly paragraph: number | null } {
  if (locator === undefined) {
    return { chapter: null, paragraph: null };
  }
  return { chapter: locator.chapterIndex, paragraph: locator.paragraphIndex };
}

function nullableString(value: string | undefined): string | null {
  return value === undefined ? null : value;
}

/* ------------------------------------------------------------------ */
/* 首次导入                                                            */
/* ------------------------------------------------------------------ */

async function insertBook(
  tx: SqliteTransactionExecutor,
  pack: BookPack,
  bookId: string,
  sourceType: BookPackSourceType,
  nowMs: number,
  counts: { readonly chapters: number; readonly questions: number; readonly cards: number },
): Promise<void> {
  await tx.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    [
      bookId,
      pack.packId,
      pack.packVersion,
      sourceType,
      pack.book.kind,
      pack.book.title,
      pack.book.author,
      nullableString(pack.book.subtitle),
      nullableString(pack.book.summary),
      nullableString(pack.book.cover?.hue),
      nullableString(pack.book.cover?.motif),
      counts.chapters,
      counts.questions,
      counts.cards,
      nowMs,
      nowMs,
    ],
  );
}

async function insertChapter(
  tx: SqliteTransactionExecutor,
  bookId: string,
  chapter: BookPackChapter,
  contentHash: string,
): Promise<void> {
  // `idx_chapters_active_index` 只约束 `archived = 0` 的行，因此旧归档章
  // 与新章共用 chapter_index 不会冲突（归档在阶段 1 已完成）。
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
      countCharacters(chapter.paragraphs),
      contentHash,
    ],
  );
}

async function insertKnowledgeCard(
  tx: SqliteTransactionExecutor,
  bookId: string,
  card: BookPackKnowledgeCard,
  sortOrder: number,
): Promise<void> {
  const evidence = locatorIndexes(card.evidenceLocator);
  await tx.run(
    `INSERT INTO knowledge_cards (
       book_id, id, sort_order, title, front_trigger, back_insight, common_pitfall, action_step,
       chapter_index, evidence_quote, evidence_chapter_index, evidence_paragraph_index,
       aligned_chapter_index, aligned_paragraph_index, related_question_ids_json, archived
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      bookId,
      card.id,
      sortOrder,
      card.title,
      card.frontTrigger,
      card.backInsight,
      nullableString(card.commonPitfall),
      nullableString(card.actionStep),
      card.chapterIndex ?? null,
      nullableString(card.evidenceQuote),
      evidence.chapter,
      evidence.paragraph,
      evidence.chapter,
      evidence.paragraph,
      JSON.stringify(card.relatedQuestionIds ?? []),
    ],
  );
}

/** 题目落库的共享列值（首次插入与升级更新共用，避免两套映射漂移）。 */
interface QuestionColumns {
  readonly prompt: string;
  readonly optionsJson: string | null;
  readonly correctOptionIndex: number | null;
  readonly correctBoolean: number | null;
  readonly rubricJson: string | null;
  readonly referenceAnswer: string;
  readonly explanation: string;
  readonly evidenceQuote: string;
  readonly chapterIndex: number | null;
  readonly evidenceChapterIndex: number | null;
  readonly evidenceParagraphIndex: number | null;
  readonly alignedChapterIndex: number | null;
  readonly alignedParagraphIndex: number | null;
  readonly alignmentStatus: string;
  readonly contentHash: string;
}

function questionColumns(question: BookPackQuestion, contentHash: string): QuestionColumns {
  const evidence = locatorIndexes(question.evidenceLocator);
  const aligned = evidence.chapter !== null ? 'direct' : 'unaligned';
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
  return {
    prompt: question.prompt,
    optionsJson,
    correctOptionIndex,
    correctBoolean,
    rubricJson,
    referenceAnswer: question.referenceAnswer,
    explanation: question.explanation,
    evidenceQuote: question.evidenceQuote,
    chapterIndex: question.chapterIndex ?? null,
    evidenceChapterIndex: evidence.chapter,
    evidenceParagraphIndex: evidence.paragraph,
    alignedChapterIndex: evidence.chapter,
    alignedParagraphIndex: evidence.paragraph,
    alignmentStatus: aligned,
    contentHash,
  };
}

async function insertQuestion(
  tx: SqliteTransactionExecutor,
  bookId: string,
  question: BookPackQuestion,
  sortOrder: number,
  contentHash: string,
): Promise<void> {
  const columns = questionColumns(question, contentHash);
  // 同 id 的归档题重新出现 → 原地复活（历史作答按 client_event_id 保留）。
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
    [
      bookId,
      question.id,
      sortOrder,
      question.type,
      columns.prompt,
      columns.optionsJson,
      columns.correctOptionIndex,
      columns.correctBoolean,
      columns.rubricJson,
      columns.referenceAnswer,
      columns.explanation,
      columns.evidenceQuote,
      columns.chapterIndex,
      columns.evidenceChapterIndex,
      columns.evidenceParagraphIndex,
      columns.alignedChapterIndex,
      columns.alignedParagraphIndex,
      columns.alignmentStatus,
      columns.contentHash,
    ],
  );
}

async function insertPackContent(
  tx: SqliteTransactionExecutor,
  pack: BookPack,
  bookId: string,
): Promise<void> {
  const chapters = pack.chapters ?? [];
  for (const chapter of chapters) {
    await insertChapter(tx, bookId, chapter, chapter.contentHash ?? '');
  }
  for (let i = 0; i < pack.knowledgeCards.length; i += 1) {
    const card = pack.knowledgeCards[i];
    if (card !== undefined) {
      await insertKnowledgeCard(tx, bookId, card, i);
    }
  }
  for (let i = 0; i < pack.questions.length; i += 1) {
    const question = pack.questions[i];
    if (question !== undefined) {
      await insertQuestion(tx, bookId, question, i, question.contentHash ?? '');
    }
  }
  for (let i = 0; i < pack.inspirations.length; i += 1) {
    const inspiration = pack.inspirations[i];
    if (inspiration === undefined) {
      continue;
    }
    const evidence = locatorIndexes(inspiration.evidenceLocator);
    await tx.run(
      `INSERT INTO inspirations (
         book_id, id, sort_order, quote, note, chapter_index,
         evidence_chapter_index, evidence_paragraph_index, archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        bookId,
        inspiration.id,
        i,
        inspiration.quote,
        nullableString(inspiration.note),
        inspiration.chapterIndex ?? null,
        evidence.chapter,
        evidence.paragraph,
      ],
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
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        bookId,
        scenario.id,
        i,
        scenario.title,
        scenario.context,
        scenario.opponentOpening,
        scenario.goal,
        scenario.rubric === undefined ? null : JSON.stringify(scenario.rubric),
        nullableString(scenario.relatedCardId),
      ],
    );
  }
  await tx.run(
    `INSERT INTO reading_progress (book_id, updated_at_ms) VALUES (?, ?)
       ON CONFLICT(book_id) DO NOTHING`,
    [bookId, Date.now()],
  );
}

/* ------------------------------------------------------------------ */
/* 重复导入 / 升级                                                     */
/* ------------------------------------------------------------------ */

function packChapterHash(chapter: BookPackChapter): string {
  return chapter.contentHash ?? '';
}

function packQuestionHash(question: BookPackQuestion): string {
  return question.contentHash ?? '';
}

/** 同版本重放且全部哈希一致时返回 true（快速幂等跳过）。 */
function isFastIdempotentReplay(
  pack: BookPack,
  existingChapters: readonly ExistingChapterRow[],
  existingQuestions: readonly ExistingQuestionRow[],
): boolean {
  const activeChapters = existingChapters.filter((row) => row.archived === 0);
  const activeQuestions = existingQuestions.filter((row) => row.archived === 0);
  const incomingChapters = pack.chapters ?? [];
  if (activeChapters.length !== incomingChapters.length) {
    return false;
  }
  if (activeQuestions.length !== pack.questions.length) {
    return false;
  }
  const chapterHashes = new Map<string, string>();
  for (const row of activeChapters) {
    chapterHashes.set(row.id, row.content_hash);
  }
  for (const chapter of incomingChapters) {
    if (chapterHashes.get(chapter.id) !== packChapterHash(chapter)) {
      return false;
    }
  }
  const questionHashes = new Map<string, string>();
  for (const row of activeQuestions) {
    questionHashes.set(row.id, row.content_hash);
  }
  for (const question of pack.questions) {
    if (questionHashes.get(question.id) !== packQuestionHash(question)) {
      return false;
    }
  }
  return true;
}

async function updateChangedChapter(
  tx: SqliteTransactionExecutor,
  bookId: string,
  chapter: BookPackChapter,
  previous: { readonly chapterIndex: number; readonly contentHash: string },
  nowMs: number,
): Promise<number> {
  // 先按「旧章序号 + 旧内容哈希」精确摘挂该章既有划线：
  // 绝不按纯序号误伤其它章，也绝不把旧划线硬挂到新段落。
  const detached = await tx.run(
    `UPDATE highlights
        SET detached_to_chapter_summary = 1, updated_at_ms = ?
      WHERE book_id = ? AND chapter_index = ? AND chapter_content_hash = ?
        AND detached_to_chapter_summary = 0`,
    [nowMs, bookId, previous.chapterIndex, previous.contentHash],
  );
  await tx.run(
    `UPDATE chapters
        SET title = ?, paragraphs_json = ?, paragraph_count = ?, char_count = ?,
            content_hash = ?, archived = 0
      WHERE book_id = ? AND id = ?`,
    [
      chapter.title,
      JSON.stringify(chapter.paragraphs),
      chapter.paragraphs.length,
      countCharacters(chapter.paragraphs),
      packChapterHash(chapter),
      bookId,
      chapter.id,
    ],
  );
  return detached.changes;
}

async function updateStaleQuestion(
  tx: SqliteTransactionExecutor,
  bookId: string,
  question: BookPackQuestion,
): Promise<void> {
  const columns = questionColumns(question, packQuestionHash(question));
  await tx.run(
    `UPDATE questions
        SET prompt = ?, options_json = ?, correct_option_index = ?, correct_boolean = ?,
            rubric_json = ?, reference_answer = ?, explanation = ?, evidence_quote = ?,
            chapter_index = ?, evidence_chapter_index = ?, evidence_paragraph_index = ?,
            aligned_chapter_index = ?, aligned_paragraph_index = ?, alignment_status = ?,
            content_hash = ?, stale = 1, archived = 0
      WHERE book_id = ? AND id = ?`,
    [
      columns.prompt,
      columns.optionsJson,
      columns.correctOptionIndex,
      columns.correctBoolean,
      columns.rubricJson,
      columns.referenceAnswer,
      columns.explanation,
      columns.evidenceQuote,
      columns.chapterIndex,
      columns.evidenceChapterIndex,
      columns.evidenceParagraphIndex,
      columns.alignedChapterIndex,
      columns.alignedParagraphIndex,
      columns.alignmentStatus,
      columns.contentHash,
      bookId,
      question.id,
    ],
  );
}

/**
 * 把「新版已不存在的行」标归档：只用普通绑定参数，不依赖 SQLite JSON1
 * 扩展（不同 Android 系统镜像的 SQLite 编译选项不一致，不能赌）。
 */
async function archiveMissingRows(
  tx: SqliteTransactionExecutor,
  table: 'knowledge_cards' | 'inspirations' | 'roleplay_scenarios',
  bookId: string,
  keepIds: readonly string[],
): Promise<void> {
  if (keepIds.length === 0) {
    await tx.run(`UPDATE ${table} SET archived = 1 WHERE book_id = ? AND archived = 0`, [bookId]);
    return;
  }
  const placeholders = keepIds.map(() => '?').join(', ');
  await tx.run(
    `UPDATE ${table} SET archived = 1
      WHERE book_id = ? AND archived = 0 AND id NOT IN (${placeholders})`,
    [bookId, ...keepIds],
  );
}

/** 知识卡 / 灵感 / 对练情景：新版有则 upsert，无则归档（绝不删除）。 */
async function syncSideCollections(
  tx: SqliteTransactionExecutor,
  pack: BookPack,
  bookId: string,
): Promise<void> {
  await archiveMissingRows(
    tx,
    'knowledge_cards',
    bookId,
    pack.knowledgeCards.map((card) => card.id),
  );
  for (let i = 0; i < pack.knowledgeCards.length; i += 1) {
    const card = pack.knowledgeCards[i];
    if (card === undefined) {
      continue;
    }
    const evidence = locatorIndexes(card.evidenceLocator);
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
        i,
        card.title,
        card.frontTrigger,
        card.backInsight,
        nullableString(card.commonPitfall),
        nullableString(card.actionStep),
        card.chapterIndex ?? null,
        nullableString(card.evidenceQuote),
        evidence.chapter,
        evidence.paragraph,
        evidence.chapter,
        evidence.paragraph,
        JSON.stringify(card.relatedQuestionIds ?? []),
      ],
    );
  }

  await archiveMissingRows(
    tx,
    'inspirations',
    bookId,
    pack.inspirations.map((inspiration) => inspiration.id),
  );
  for (let i = 0; i < pack.inspirations.length; i += 1) {
    const inspiration = pack.inspirations[i];
    if (inspiration === undefined) {
      continue;
    }
    const evidence = locatorIndexes(inspiration.evidenceLocator);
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
        nullableString(inspiration.note),
        inspiration.chapterIndex ?? null,
        evidence.chapter,
        evidence.paragraph,
      ],
    );
  }

  await archiveMissingRows(
    tx,
    'roleplay_scenarios',
    bookId,
    pack.roleplayScenarios.map((scenario) => scenario.id),
  );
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
        nullableString(scenario.relatedCardId),
      ],
    );
  }
}

/**
 * 解析并导入 / 升级一本书包（单事务、幂等）。
 *
 * @throws ZodError 书包结构非法；BookPackUpgradeError 版本降级；
 * 其他 SQLite 约束错误原样上抛，整笔事务回滚。
 */
export async function upsertBookPack(
  driver: SqliteDriver,
  rawPack: unknown,
  options: UpsertBookPackOptions = {},
): Promise<BookPackUpsertResult> {
  const { pack, warnings } = parseAndNormalizeBookPack(rawPack);
  const sourceType = options.sourceType ?? 'book_pack';
  const nowMs = options.nowMs ?? Date.now();

  return driver.withTransaction(async (tx) => {
    const existing = await tx.getFirst<ExistingBookRow>(
      'SELECT id, pack_version FROM books WHERE pack_id = ?',
      [pack.packId],
    );
    const counts = {
      chapters: pack.chapters?.length ?? 0,
      questions: pack.questions.length,
      cards: pack.knowledgeCards.length,
    };
    const baseSummary: BookPackUpsertSummary = {
      chapters: counts.chapters,
      questions: counts.questions,
      knowledgeCards: counts.cards,
      inspirations: pack.inspirations.length,
      roleplayScenarios: pack.roleplayScenarios.length,
      archivedChapters: 0,
      archivedQuestions: 0,
      staleQuestions: 0,
      detachedHighlights: 0,
    };

    if (existing === null) {
      const bookId = pack.packId;
      await insertBook(tx, pack, bookId, sourceType, nowMs, counts);
      await insertPackContent(tx, pack, bookId);
      return {
        bookId,
        packId: pack.packId,
        packVersion: pack.packVersion,
        action: 'inserted' as const,
        warnings,
        upgradePlan: null,
        summary: baseSummary,
      };
    }

    const bookId = existing.id;
    const existingChapterRows = await tx.getAll<ExistingChapterRow>(
      'SELECT id, chapter_index, content_hash, archived FROM chapters WHERE book_id = ?',
      [bookId],
    );
    const existingQuestionRows = await tx.getAll<ExistingQuestionRow>(
      'SELECT id, content_hash, archived FROM questions WHERE book_id = ?',
      [bookId],
    );

    if (
      existing.pack_version === pack.packVersion &&
      isFastIdempotentReplay(pack, existingChapterRows, existingQuestionRows)
    ) {
      return {
        bookId,
        packId: pack.packId,
        packVersion: pack.packVersion,
        action: 'unchanged' as const,
        warnings,
        upgradePlan: null,
        summary: baseSummary,
      };
    }

    const plan = planBookPackUpgrade(
      {
        packId: pack.packId,
        packVersion: existing.pack_version ?? 0,
        chapters: existingChapterRows.map((row) => ({
          id: row.id,
          contentHash: row.content_hash,
        })),
        questions: existingQuestionRows.map((row) => ({
          id: row.id,
          contentHash: row.content_hash,
        })),
      },
      {
        packId: pack.packId,
        packVersion: pack.packVersion,
        chapters: (pack.chapters ?? []).map((chapter) => ({
          id: chapter.id,
          contentHash: packChapterHash(chapter),
        })),
        questions: pack.questions.map((question) => ({
          id: question.id,
          contentHash: packQuestionHash(question),
        })),
      },
    );

    const incomingChapters = new Map((pack.chapters ?? []).map((chapter) => [chapter.id, chapter]));
    const incomingQuestions = new Map(pack.questions.map((question) => [question.id, question]));
    let detachedHighlights = 0;

    // 阶段 1：先归档被移除的章。必须排在任何新增 / 改序号之前：
    // 归档行不参与 `idx_chapters_active_index`，新章随后才能安全占用同序号。
    for (const entry of plan.chapters) {
      if (entry.status === 'archived') {
        await tx.run('UPDATE chapters SET archived = 1 WHERE book_id = ? AND id = ?', [
          bookId,
          entry.id,
        ]);
      }
    }

    // 阶段 2：改写章先按「旧序号 + 旧内容哈希」摘挂划线，再更新正文。
    for (const entry of plan.chapters) {
      if (entry.status !== 'changed') {
        continue;
      }
      const chapter = incomingChapters.get(entry.id);
      const previous = existingChapterRows.find((row) => row.id === entry.id);
      if (chapter !== undefined && previous !== undefined) {
        detachedHighlights += await updateChangedChapter(
          tx,
          bookId,
          chapter,
          { chapterIndex: previous.chapter_index, contentHash: previous.content_hash },
          nowMs,
        );
      }
    }

    // 阶段 3：把存活章整体平移到最大序号之上，腾空全部正式序号。
    // 原因：`idx_chapters_active_index` 在单条 UPDATE 时即校验唯一性，
    // 若新版交换了两章的位置，直接互改会中途撞索引；平移是严格单调的，
    // 自身绝不会冲突，且平移后所有值都大于任何新版正式序号。
    const activeChapters = existingChapterRows.filter(
      (row) => row.archived === 0 && row.chapter_index >= 0,
    );
    if (activeChapters.length > 0) {
      let maxIndex = 0;
      for (const row of activeChapters) {
        maxIndex = Math.max(maxIndex, row.chapter_index);
      }
      for (const chapter of pack.chapters ?? []) {
        maxIndex = Math.max(maxIndex, chapter.index);
      }
      const parkOffset = maxIndex + 1;
      await tx.run(
        'UPDATE chapters SET chapter_index = chapter_index + ? WHERE book_id = ? AND archived = 0',
        [parkOffset, bookId],
      );
    }

    // 阶段 4：插入新增章 / 为存活章落定最终序号。
    for (const entry of plan.chapters) {
      if (entry.status !== 'unchanged' && entry.status !== 'changed' && entry.status !== 'added') {
        continue;
      }
      const chapter = incomingChapters.get(entry.id);
      if (chapter === undefined) {
        continue;
      }
      if (entry.status === 'added') {
        await insertChapter(tx, bookId, chapter, packChapterHash(chapter));
      } else {
        // unchanged / changed：落定最终序号（内容未变的归档章在这里复活）。
        await tx.run(
          'UPDATE chapters SET chapter_index = ?, archived = 0 WHERE book_id = ? AND id = ?',
          [chapter.index, bookId, chapter.id],
        );
      }
    }

    const questionOrder = new Map(pack.questions.map((question, index) => [question.id, index]));
    for (const entry of plan.questions) {
      if (entry.status === 'archived') {
        await tx.run(
          'UPDATE questions SET archived = 1 WHERE book_id = ? AND id = ?',
          [bookId, entry.id],
        );
      } else if (entry.status === 'stale') {
        const question = incomingQuestions.get(entry.id);
        if (question !== undefined) {
          await updateStaleQuestion(tx, bookId, question);
        }
      } else if (entry.status === 'added') {
        const question = incomingQuestions.get(entry.id);
        if (question !== undefined) {
          await insertQuestion(
            tx,
            bookId,
            question,
            questionOrder.get(entry.id) ?? 0,
            packQuestionHash(question),
          );
        }
      } else {
        // unchanged：保留历史作答与复习进度；仅同步排序位，并复活可能归档的同 id 题。
        await tx.run(
          'UPDATE questions SET sort_order = ?, stale = 0, archived = 0 WHERE book_id = ? AND id = ?',
          [questionOrder.get(entry.id) ?? 0, bookId, entry.id],
        );
      }
    }

    await syncSideCollections(tx, pack, bookId);

    await tx.run(
      `UPDATE books
          SET pack_version = ?, title = ?, author = ?, subtitle = ?, summary = ?,
              cover_hue = ?, cover_motif = ?, kind = ?,
              chapter_count = ?, question_count = ?, card_count = ?, updated_at_ms = ?
        WHERE id = ?`,
      [
        pack.packVersion,
        pack.book.title,
        pack.book.author,
        nullableString(pack.book.subtitle),
        nullableString(pack.book.summary),
        nullableString(pack.book.cover?.hue),
        nullableString(pack.book.cover?.motif),
        pack.book.kind,
        counts.chapters,
        counts.questions,
        counts.cards,
        nowMs,
        bookId,
      ],
    );

    return {
      bookId,
      packId: pack.packId,
      packVersion: pack.packVersion,
      action: 'upgraded' as const,
      warnings,
      upgradePlan: plan,
      summary: {
        ...baseSummary,
        archivedChapters: plan.chapters.filter((entry) => entry.status === 'archived').length,
        archivedQuestions: plan.questions.filter((entry) => entry.status === 'archived').length,
        staleQuestions: plan.questions.filter((entry) => entry.status === 'stale').length,
        detachedHighlights,
      },
    };
  });
}

/** 读取书包当前入库的 `packVersion`；未导入返回 null。 */
export async function readInstalledPackVersion(
  driver: SqliteDriver,
  packId: string,
): Promise<number | null> {
  const row = await driver.getFirst<{ pack_version: number | null }>(
    'SELECT pack_version FROM books WHERE pack_id = ?',
    [packId],
  );
  return row?.pack_version ?? null;
}
