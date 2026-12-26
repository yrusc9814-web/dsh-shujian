/**
 * 书包入库与三态升级（VAN-239）。
 *
 * 原则（与 `@glint/core` 的 `planBookPackUpgrade` 完全一致）：
 * - 历史作答、复习进度、划线绝不硬删；
 * - 新版移除的章节 / 题目只归档（`archived = 1`），行永远保留；
 * - 题目内容变化标 `stale = 1`（建议重练，旧作答仍是事实）；
 * - 章节内容变化时，该章既有划线统一转「本章批注汇总」
 *   （`detached_to_chapter_summary = 1`），绝不硬挂到错位段落；
 * - 同版本、同哈希的重复导入走快速幂等跳过，已移除的书包在升级路径回填正文。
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

import { replayDeferredBookStates } from '../sync/pull-projector';
import { clearDismissedDemoPackId } from './app-meta';
import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import { isLocalContentSourceType, type LibraryBookSourceType } from './library-store';

/** 书包来源：内置示范包或用户导入的书包。 */
export type BookPackSourceType = 'demo_pack' | 'book_pack';

/** `upsertBookPack` 可选参数。 */
export interface UpsertBookPackOptions {
  /** 首次导入时的来源标记，默认 `book_pack`；已有书保留原来源。 */
  readonly sourceType?: BookPackSourceType;
  /** 覆盖 `Date.now()`（测试注入固定时钟）。 */
  readonly nowMs?: number;
  /** 主动安装成功后恢复该书包的预置资格。 */
  readonly clearDemoDismissal?: boolean;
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
  readonly pack_id: string | null;
  readonly pack_version: number | null;
  readonly archived: number;
  readonly source_type: LibraryBookSourceType;
}

/** 数据库里 chapters 行的升级快照。 */
interface ExistingChapterRow {
  readonly id: string;
  readonly chapter_index: number;
  readonly content_hash: string;
  readonly archived: number;
  readonly body_cleared: number;
}

/** 数据库里 questions 行的升级快照。 */
interface ExistingQuestionRow {
  readonly id: string;
  readonly content_hash: string;
  readonly archived: number;
  readonly sort_order: number;
  readonly aligned_chapter_index: number | null;
  readonly aligned_paragraph_index: number | null;
  readonly alignment_status: string;
  /**
   * 以下为「非判分展示 / 定位字段」（M3.5-C / R-M02）。
   *
   * 它们不参与判分哈希，但会影响用户看到的解析、原书引文与可点跳转位置；
   * 快速幂等比对必须一并比较，否则修错别字 / 润色解析的同版本重放
   * 会被误判为「完全没变」而永不落库。
   */
  readonly explanation: string;
  readonly evidence_quote: string;
  readonly chapter_index: number | null;
  readonly evidence_chapter_index: number | null;
  readonly evidence_paragraph_index: number | null;
}

/** 已有书籍的完整元数据快照（快速幂等比对用）。 */
interface ExistingBookMetadataRow {
  readonly title: string;
  readonly author: string;
  readonly subtitle: string | null;
  readonly summary: string | null;
  readonly kind: string;
  readonly cover_hue: string | null;
  readonly cover_motif: string | null;
  readonly chapter_count: number;
  readonly question_count: number;
  readonly card_count: number;
}

/** 已有附属集合的行快照（快速幂等比对用，列与写入时的映射一一对应）。 */
interface ExistingCardRow {
  readonly id: string;
  readonly archived: number;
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
  readonly related_question_ids_json: string;
}

interface ExistingInspirationRow {
  readonly id: string;
  readonly archived: number;
  readonly sort_order: number;
  readonly quote: string;
  readonly note: string | null;
  readonly chapter_index: number | null;
  readonly evidence_chapter_index: number | null;
  readonly evidence_paragraph_index: number | null;
}

interface ExistingScenarioRow {
  readonly id: string;
  readonly archived: number;
  readonly sort_order: number;
  readonly title: string;
  readonly context: string;
  readonly opponent_opening: string;
  readonly goal: string;
  readonly rubric_json: string | null;
  readonly related_card_id: string | null;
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

/**
 * 题目对齐缓存的期望值：`questionColumns` 与快速幂等比对共用。
 *
 * 两处必须同源，否则「快速路径认为没变、正式路径却会写不同值」会导致
 * 落点漂移或永久不修复。
 */
function expectedQuestionAlignment(question: BookPackQuestion): {
  readonly chapter: number | null;
  readonly paragraph: number | null;
  readonly status: 'direct' | 'unaligned';
} {
  const evidence = locatorIndexes(question.evidenceLocator);
  return {
    chapter: evidence.chapter,
    paragraph: evidence.paragraph,
    status: evidence.chapter === null ? 'unaligned' : 'direct',
  };
}

function questionColumns(question: BookPackQuestion, contentHash: string): QuestionColumns {
  const evidence = locatorIndexes(question.evidenceLocator);
  const aligned = expectedQuestionAlignment(question);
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
    alignedChapterIndex: aligned.chapter,
    alignedParagraphIndex: aligned.paragraph,
    alignmentStatus: aligned.status,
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

/**
 * 同版本重放且全部内容一致时返回 true（快速幂等跳过）。
 *
 * 快速路径必须与「正式升级路径会写下的全部内容」等价：书籍元数据、
 * 章节顺序、题目顺序、知识卡 / 灵感 / 对练剧本的数量与关键内容，
 * 任一有变都返回 false 走正式路径（绝不漏更新卡片 / 灵感 / 剧本或排序）。
 */
function isFastIdempotentReplay(
  pack: BookPack,
  existingChapters: readonly ExistingChapterRow[],
  existingQuestions: readonly ExistingQuestionRow[],
  existingBook: ExistingBookMetadataRow,
  existingCards: readonly ExistingCardRow[],
  existingInspirations: readonly ExistingInspirationRow[],
  existingScenarios: readonly ExistingScenarioRow[],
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
  // 书籍元数据有变 → 必须走正式升级路径，绝不静默保留旧书名 / 旧封面。
  if (
    existingBook.title !== pack.book.title ||
    existingBook.author !== pack.book.author ||
    existingBook.kind !== pack.book.kind ||
    existingBook.subtitle !== nullableString(pack.book.subtitle) ||
    existingBook.summary !== nullableString(pack.book.summary) ||
    existingBook.cover_hue !== nullableString(pack.book.cover?.hue) ||
    existingBook.cover_motif !== nullableString(pack.book.cover?.motif)
  ) {
    return false;
  }
  // 章节：顺序（chapter_index）与内容哈希都必须一致。
  for (const chapter of incomingChapters) {
    const row = activeChapters.find((entry) => entry.id === chapter.id);
    if (row === undefined) {
      return false;
    }
    if (row.chapter_index !== chapter.index || row.content_hash !== packChapterHash(chapter)) {
      return false;
    }
  }
  // 题目：内容哈希（含判分字段）、排序位与对齐缓存都必须一致。
  // 对齐缓存不一致时走正式路径，让 `insertQuestion` 的 upsert 把 `aligned_*`
  // 与 `alignment_status` 重新写正，绝不留在「哈希没变但落点脏了」的状态。
  const questionRows = new Map(activeQuestions.map((row) => [row.id, row]));
  for (let index = 0; index < pack.questions.length; index += 1) {
    const question = pack.questions[index];
    if (question === undefined) {
      continue;
    }
    const row = questionRows.get(question.id);
    if (row === undefined) {
      return false;
    }
    if (row.content_hash !== packQuestionHash(question) || row.sort_order !== index) {
      return false;
    }
    const expected = expectedQuestionAlignment(question);
    if (
      row.aligned_chapter_index !== expected.chapter ||
      row.aligned_paragraph_index !== expected.paragraph ||
      row.alignment_status !== expected.status
    ) {
      return false;
    }
    // 非判分展示 / 定位字段（M3.5-C / R-M02）：解析、原引文、章节落点任一有变
    // 都必须走正式升级路径，让「修错别字 / 润色解析」立即生效。
    const columns = questionColumns(question, packQuestionHash(question));
    if (
      row.explanation !== columns.explanation ||
      row.evidence_quote !== columns.evidenceQuote ||
      row.chapter_index !== columns.chapterIndex ||
      row.evidence_chapter_index !== columns.evidenceChapterIndex ||
      row.evidence_paragraph_index !== columns.evidenceParagraphIndex
    ) {
      return false;
    }
  }
  // 书籍计数列（正式路径每次都会重写）也必须一致，否则走正式路径修正。
  if (
    existingBook.chapter_count !== incomingChapters.length ||
    existingBook.question_count !== pack.questions.length ||
    existingBook.card_count !== pack.knowledgeCards.length
  ) {
    return false;
  }
  // 附属集合：活跃数量、顺序与关键内容任一有变即走正式路径。
  return (
    cardsMatch(existingCards, pack.knowledgeCards) &&
    inspirationsMatch(existingInspirations, pack.inspirations) &&
    scenariosMatch(existingScenarios, pack.roleplayScenarios)
  );
}

/** 知识卡：活跃数量 + sort_order + 关键内容列全部一致。 */
function cardsMatch(
  existing: readonly ExistingCardRow[],
  incoming: readonly BookPackKnowledgeCard[],
): boolean {
  const active = existing.filter((row) => row.archived === 0);
  if (active.length !== incoming.length) {
    return false;
  }
  const byOrder = new Map(active.map((row) => [row.sort_order, row]));
  for (let index = 0; index < incoming.length; index += 1) {
    const row = byOrder.get(index);
    const card = incoming[index];
    if (row === undefined || card === undefined) {
      return false;
    }
    const evidence = locatorIndexes(card.evidenceLocator);
    if (
      row.id !== card.id ||
      row.title !== card.title ||
      row.front_trigger !== card.frontTrigger ||
      row.back_insight !== card.backInsight ||
      row.common_pitfall !== nullableString(card.commonPitfall) ||
      row.action_step !== nullableString(card.actionStep) ||
      row.chapter_index !== (card.chapterIndex ?? null) ||
      row.evidence_quote !== nullableString(card.evidenceQuote) ||
      row.evidence_chapter_index !== evidence.chapter ||
      row.evidence_paragraph_index !== evidence.paragraph ||
      row.related_question_ids_json !== JSON.stringify(card.relatedQuestionIds ?? [])
    ) {
      return false;
    }
  }
  return true;
}

/** 灵感：活跃数量 + sort_order + 关键内容列全部一致。 */
function inspirationsMatch(
  existing: readonly ExistingInspirationRow[],
  incoming: BookPack['inspirations'],
): boolean {
  const active = existing.filter((row) => row.archived === 0);
  if (active.length !== incoming.length) {
    return false;
  }
  const byOrder = new Map(active.map((row) => [row.sort_order, row]));
  for (let index = 0; index < incoming.length; index += 1) {
    const row = byOrder.get(index);
    const inspiration = incoming[index];
    if (row === undefined || inspiration === undefined) {
      return false;
    }
    const evidence = locatorIndexes(inspiration.evidenceLocator);
    if (
      row.id !== inspiration.id ||
      row.quote !== inspiration.quote ||
      row.note !== nullableString(inspiration.note) ||
      row.chapter_index !== (inspiration.chapterIndex ?? null) ||
      row.evidence_chapter_index !== evidence.chapter ||
      row.evidence_paragraph_index !== evidence.paragraph
    ) {
      return false;
    }
  }
  return true;
}

/** 对练剧本：活跃数量 + sort_order + 关键内容列全部一致。 */
function scenariosMatch(
  existing: readonly ExistingScenarioRow[],
  incoming: BookPack['roleplayScenarios'],
): boolean {
  const active = existing.filter((row) => row.archived === 0);
  if (active.length !== incoming.length) {
    return false;
  }
  const byOrder = new Map(active.map((row) => [row.sort_order, row]));
  for (let index = 0; index < incoming.length; index += 1) {
    const row = byOrder.get(index);
    const scenario = incoming[index];
    if (row === undefined || scenario === undefined) {
      return false;
    }
    if (
      row.id !== scenario.id ||
      row.title !== scenario.title ||
      row.context !== scenario.context ||
      row.opponent_opening !== scenario.opponentOpening ||
      row.goal !== scenario.goal ||
      row.rubric_json !== (scenario.rubric === undefined ? null : JSON.stringify(scenario.rubric)) ||
      row.related_card_id !== nullableString(scenario.relatedCardId)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 阶段 2：改写章节正文。
 *
 * 红线（M3.5-A / M-04）：这里**不**把 `archived` 置 0。归档章改内容后必须
 * 等阶段 3 把所有旧活跃章平移到 `parkOffset` 腾空正式序号、阶段 4 再统一
 * `chapter_index = ?` + `archived = 0` 落定，否则「旧序号已被别的章占用」
 * 时立即复活会撞 `idx_chapters_active_index` 唯一索引。
 *
 * 划线摘挂按「旧章序号 + 旧内容哈希」精确匹配：绝不误伤其它章，也绝不
 * 把旧划线硬挂到新段落。
 */
async function updateChangedChapter(
  tx: SqliteTransactionExecutor,
  bookId: string,
  chapter: BookPackChapter,
  previous: { readonly chapterIndex: number; readonly contentHash: string },
  nowMs: number,
): Promise<number> {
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
            content_hash = ?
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

/**
 * 更新一道「内容已变」的题目并标 `stale = 1`（保留历史作答作为事实）。
 *
 * 必须同步写 `type` / `sort_order`：同 id 题目变更题型或顺序后如果只改正文，
 * 会留下「半新半旧」的脏行（题型与实际判分字段不匹配、排序错位）。
 */
async function updateStaleQuestion(
  tx: SqliteTransactionExecutor,
  bookId: string,
  question: BookPackQuestion,
  sortOrder: number,
): Promise<void> {
  const columns = questionColumns(question, packQuestionHash(question));
  await tx.run(
    `UPDATE questions
        SET sort_order = ?, type = ?, prompt = ?, options_json = ?,
            correct_option_index = ?, correct_boolean = ?, rubric_json = ?,
            reference_answer = ?, explanation = ?, evidence_quote = ?,
            chapter_index = ?, evidence_chapter_index = ?, evidence_paragraph_index = ?,
            aligned_chapter_index = ?, aligned_paragraph_index = ?, alignment_status = ?,
            content_hash = ?, stale = 1, archived = 0
      WHERE book_id = ? AND id = ?`,
    [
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
 * 阶段 5（M3.5-A / M-07）：把「正文未变」章节上的既有划线推进到新版书包。
 *
 * 仅修题目错别字 / 新增知识卡时章节正文完全没变，这些划线必须继续稳稳锚定
 * 在段落上。判定标准与 `isAnchoredHighlight` 同口径：未软删 + 未脱离正文 +
 * 章节内容哈希一致；若章节只是发生了重排（id 与 content_hash 均未变），
 * 也按稳定章节把 `chapter_index` 与 `pack_version` 一并迁移对齐。
 *
 * M3.5-C / R-B02 防串章：先按每个 unchanged 章节的**旧章号 + 内容哈希**
 * 查出各自原本归属的 `highlight.id`，再按 id 更新到新章号 —— 绝不在循环里
 * 边改 `chapter_index` 边只按 `chapter_content_hash` 匹配（一旦循环推进，
 * 后续章节就可能把前面已改过的行按同哈希再次「认领」，导致划线串章）。
 */
async function syncUnchangedChapterHighlights(
  tx: SqliteTransactionExecutor,
  input: {
    readonly bookId: string;
    readonly plan: BookPackUpgradePlan;
    readonly existingChapters: readonly ExistingChapterRow[];
    readonly incomingChapters: ReadonlyMap<string, BookPackChapter>;
    readonly previousPackId: string | null;
    readonly previousPackVersion: number | null;
    readonly packId: string;
    readonly packVersion: number;
    readonly nowMs: number;
  },
): Promise<void> {
  /**
   * 第一步：先把每个 unchanged 章节「旧章号 + 内容哈希」下归属的划线 id 全部认领。
   *
   * 必须在任何 UPDATE 之前完成所有查询：若边查边改，后面章节的查询会把前面已
   * 迁到同章号的行再次认领（两章正文完全相同时尤其致命），划线就会来回串章。
   *
   * M3.5-D / C-B03 版本归属过滤：旧版本（`previousPackVersion`）升级后，若归档章
   * 与新章复用同一章号且正文同哈希，归档章留下的历史划线 `pack_version` 仍是更早版本。
   * 只认领「未绑定版本（NULL）」或「明确属于上一活跃版本」的划线，绝不把旧归档章的
   * 同坐标历史划线错误认领复活。
   */
  const versionFilter =
    input.previousPackVersion !== null
      ? ` AND (pack_version IS NULL OR (COALESCE(pack_id, '') = COALESCE(?, '') AND pack_version = ?))`
      : '';
  const versionParams =
    input.previousPackVersion !== null
      ? [input.previousPackId ?? '', input.previousPackVersion]
      : [];
  const assignments: { readonly chapterIndex: number; readonly ids: readonly string[] }[] = [];
  for (const entry of input.plan.chapters) {
    if (entry.status !== 'unchanged') {
      continue;
    }
    const chapter = input.incomingChapters.get(entry.id);
    if (chapter === undefined) {
      continue;
    }
    const previous = input.existingChapters.find((row) => row.id === entry.id);
    const contentHash = packChapterHash(chapter);
    // 双保险：哈希必须逐字节未变，否则不迁移（此类章已由阶段 2 摘挂）。
    if (previous !== undefined && previous.content_hash !== contentHash) {
      continue;
    }
    // 旧章号以数据库里的真实值为准（此时尚未被本轮更新过）。
    const chapterIndex = previous?.chapter_index ?? chapter.index;
    const rows = await tx.getAll<{ readonly id: string }>(
      `SELECT id FROM highlights
        WHERE book_id = ? AND chapter_index = ? AND chapter_content_hash = ?
          AND deleted_at_ms IS NULL AND detached_to_chapter_summary = 0${versionFilter}`,
      [input.bookId, chapterIndex, contentHash, ...versionParams],
    );
    assignments.push({
      chapterIndex: chapter.index,
      ids: rows.map((row) => row.id),
    });
  }
  // 第二步：按认领到的 id 精确迁移（同一条划线绝不被两章同时认领）。
  const updated = new Set<string>();
  for (const assignment of assignments) {
    for (const id of assignment.ids) {
      if (updated.has(id)) {
        continue;
      }
      updated.add(id);
      await tx.run(
        `UPDATE highlights
            SET pack_id = ?, pack_version = ?, chapter_index = ?, updated_at_ms = ?
          WHERE id = ? AND deleted_at_ms IS NULL AND detached_to_chapter_summary = 0`,
        [input.packId, input.packVersion, assignment.chapterIndex, input.nowMs, id],
      );
    }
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
      'SELECT id, pack_id, pack_version, archived, source_type FROM books WHERE pack_id = ?',
      [pack.packId],
    );
    if (options.clearDemoDismissal === true) {
      await clearDismissedDemoPackId(tx, pack.packId, nowMs);
    }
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
      await replayDeferredBookStates(tx, bookId, pack.packId, nowMs);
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
      `SELECT id, chapter_index, content_hash, archived,
              CASE WHEN paragraphs_json = '[]' AND paragraph_count > 0 THEN 1 ELSE 0 END AS body_cleared
         FROM chapters WHERE book_id = ?`,
      [bookId],
    );
    const existingQuestionRows = await tx.getAll<ExistingQuestionRow>(
      `SELECT id, content_hash, archived, sort_order,
              aligned_chapter_index, aligned_paragraph_index, alignment_status,
              explanation, evidence_quote, chapter_index,
              evidence_chapter_index, evidence_paragraph_index
         FROM questions WHERE book_id = ?`,
      [bookId],
    );
    const existingMetadata = await tx.getFirst<ExistingBookMetadataRow>(
      `SELECT title, author, subtitle, summary, kind, cover_hue, cover_motif,
              chapter_count, question_count, card_count
         FROM books WHERE id = ?`,
      [bookId],
    );
    const existingCards = await tx.getAll<ExistingCardRow>(
      `SELECT id, archived, sort_order, title, front_trigger, back_insight,
              common_pitfall, action_step, chapter_index, evidence_quote,
              evidence_chapter_index, evidence_paragraph_index, related_question_ids_json
         FROM knowledge_cards WHERE book_id = ?`,
      [bookId],
    );
    const existingInspirations = await tx.getAll<ExistingInspirationRow>(
      `SELECT id, archived, sort_order, quote, note, chapter_index,
              evidence_chapter_index, evidence_paragraph_index
         FROM inspirations WHERE book_id = ?`,
      [bookId],
    );
    const existingScenarios = await tx.getAll<ExistingScenarioRow>(
      `SELECT id, archived, sort_order, title, context, opponent_opening, goal,
              rubric_json, related_card_id
         FROM roleplay_scenarios WHERE book_id = ?`,
      [bookId],
    );

    if (
      existing.pack_version === pack.packVersion &&
      existing.archived === 0 &&
      !(counts.chapters > 0 && isLocalContentSourceType(existing.source_type)) &&
      !existingChapterRows.some((chapter) => chapter.archived === 0 && chapter.body_cleared === 1) &&
      existingMetadata !== null &&
      isFastIdempotentReplay(
        pack,
        existingChapterRows,
        existingQuestionRows,
        existingMetadata,
        existingCards,
        existingInspirations,
        existingScenarios,
      )
    ) {
      await replayDeferredBookStates(tx, bookId, pack.packId, nowMs);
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
    const previousChapters = new Map(existingChapterRows.map((chapter) => [chapter.id, chapter]));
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
      const previous = previousChapters.get(entry.id);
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
      const previous = previousChapters.get(entry.id);
      if (entry.status === 'added') {
        await insertChapter(tx, bookId, chapter, packChapterHash(chapter));
      } else if (
        entry.status === 'unchanged' &&
        (existing.archived === 1 || previous?.archived === 1 || previous?.body_cleared === 1)
      ) {
        await tx.run(
          `UPDATE chapters SET title = ?, paragraphs_json = ?, paragraph_count = ?,
                               char_count = ?, chapter_index = ?, archived = 0
            WHERE book_id = ? AND id = ?`,
          [
            chapter.title,
            JSON.stringify(chapter.paragraphs),
            chapter.paragraphs.length,
            countCharacters(chapter.paragraphs),
            chapter.index,
            bookId,
            chapter.id,
          ],
        );
      } else {
        // 活跃正文未变，或已在阶段 2 更新，只需落定最终序号。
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
          await updateStaleQuestion(tx, bookId, question, questionOrder.get(entry.id) ?? 0);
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
        // unchanged：判分语义未变，保留既有 stale 与复习进度。
        // 但非判分展示 / 定位字段必须一并写正（M3.5-C / R-M02）：修错别字、润色解析、
        // 修正原书引文都属「判分不变但用户可见内容变了」，绝不静默保留旧值。
        const question = incomingQuestions.get(entry.id);
        const alignment =
          question === undefined
            ? null
            : expectedQuestionAlignment(question);
        if (question === undefined || alignment === null) {
          await tx.run(
            'UPDATE questions SET sort_order = ?, archived = 0 WHERE book_id = ? AND id = ?',
            [questionOrder.get(entry.id) ?? 0, bookId, entry.id],
          );
        } else {
          const columns = questionColumns(question, packQuestionHash(question));
          await tx.run(
            `UPDATE questions
                SET explanation = ?, evidence_quote = ?, chapter_index = ?,
                    evidence_chapter_index = ?, evidence_paragraph_index = ?,
                    sort_order = ?, aligned_chapter_index = ?, aligned_paragraph_index = ?,
                    alignment_status = ?, archived = 0
              WHERE book_id = ? AND id = ?`,
            [
              columns.explanation,
              columns.evidenceQuote,
              columns.chapterIndex,
              columns.evidenceChapterIndex,
              columns.evidenceParagraphIndex,
              questionOrder.get(entry.id) ?? 0,
              alignment.chapter,
              alignment.paragraph,
              alignment.status,
              bookId,
              entry.id,
            ],
          );
        }
      }
    }

    await syncSideCollections(tx, pack, bookId);

    // 阶段 5（M3.5-A / M-07）：未变正文章节上的既有划线推进书包版本。
    await syncUnchangedChapterHighlights(tx, {
      bookId,
      plan,
      existingChapters: existingChapterRows,
      incomingChapters,
      previousPackId: existing.pack_id,
      previousPackVersion: existing.pack_version,
      packId: pack.packId,
      packVersion: pack.packVersion,
      nowMs,
    });

    await tx.run(
      `UPDATE books
          SET pack_version = ?, title = ?, author = ?, subtitle = ?, summary = ?,
              cover_hue = ?, cover_motif = ?, kind = ?,
              chapter_count = ?, question_count = ?, card_count = ?, updated_at_ms = ?,
              archived = 0, source_type = ?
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
        isLocalContentSourceType(existing.source_type) && (counts.chapters > 0 || existing.archived === 1)
          ? 'book_pack'
          : existing.source_type,
        bookId,
      ],
    );

    await replayDeferredBookStates(tx, bookId, pack.packId, nowMs);

    return {
      bookId,
      packId: pack.packId,
      packVersion: pack.packVersion,
      action: existing.archived === 1 && existing.pack_version === pack.packVersion
        ? 'inserted' as const
        : 'upgraded' as const,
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
