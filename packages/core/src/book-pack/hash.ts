/**
 * 书包内容哈希（VAN-226）。
 *
 * 纯 JS 实现，100% 平台无关：只用 `@noble/hashes`，禁止 `node:crypto` / `Buffer`。
 * 权威 `contentHash` 一律由 App 现算，外部提供的值只用来产生告警。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

import {
  bookPackSchema,
  type BookPack,
  type BookPackChapter,
  type BookPackQuestion,
} from './schema';

/** `\r\n` 与单独的 `\r` 统一成 `\n`。 */
const LINE_BREAK_PATTERN = /\r\n?/g;

/**
 * 连续水平空白（空格、制表符、NBSP、全角空格等）折叠为单个空格。
 * `[^\S\n]` = 「是空白且不是换行」，因此 `\n` 会被原样保留。
 */
const HORIZONTAL_WHITESPACE_PATTERN = /[^\S\n]+/g;

/**
 * 哈希前的文本归一化。
 *
 * 顺序固定：NFKC → 换行统一 → 水平空白折叠 → 整体 trim。
 * 这样排版差异（CRLF、全角空格、多余缩进）不会改变哈希，
 * 而真正的内容差异一定改变哈希。
 */
export function normalizeTextForHash(text: string): string {
  return text
    .normalize('NFKC')
    .replace(LINE_BREAK_PATTERN, '\n')
    .replace(HORIZONTAL_WHITESPACE_PATTERN, ' ')
    .trim();
}

/**
 * 章节哈希。
 *
 * 载荷用 `JSON.stringify([title, paragraphs])` 的长度无歧义编码：
 * 标题与段落之间、段落与段落之间都有结构化边界，
 * 因此「同一句话拆成两段」与「两段合并成一段」必然得到不同哈希。
 */
export function computeChapterHash(title: string, paragraphs: readonly string[]): string {
  const payload = JSON.stringify([
    normalizeTextForHash(title),
    paragraphs.map((paragraph) => normalizeTextForHash(paragraph)),
  ]);
  return bytesToHex(sha256(utf8ToBytes(payload)));
}

/** 判分相关题型（与书包 schema 的题型枚举一致）。 */
export type QuestionGradingType = 'single_choice' | 'true_false' | 'subjective';

/**
 * 题目哈希入参：选项按原顺序参与，缺省视为空数组。
 *
 * 判分字段全部可选：
 * - `type` / `correctOptionIndex` / `correctAnswer` / `rubric` 任一出现时，
 *   会作为结构化判分载荷追加进哈希（见 `computeQuestionHash`）；
 * - 全部缺省时哈希与仅三元载荷的旧版本逐字节一致（向后兼容老书包）。
 */
export interface QuestionHashInput {
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly referenceAnswer: string;
  /** 题型（可选判分字段）。 */
  readonly type?: QuestionGradingType;
  /** 单选正确项下标（仅 `single_choice` 时由调用方提供）。 */
  readonly correctOptionIndex?: number;
  /** 判断题真值（仅 `true_false` 时由调用方提供）；true / false 必须区分。 */
  readonly correctAnswer?: boolean;
  /** 主观题评分细则（仅 `subjective` 时由调用方提供）；顺序敏感。 */
  readonly rubric?: readonly string[];
}

/**
 * 题目哈希：题干 + 选项（顺序敏感）+ 参考答案 [+ 判分字段]。
 *
 * 向后兼容约定：
 * - 始终先计算老三元载荷（prompt / options / referenceAnswer）；
 * - 仅当至少一个判分字段 !== undefined 时，追加第二段结构化判分载荷
 *   （逐字段带键名、按提供与否原样记录，避免 `??` 把 undefined 渲染成默认值）；
 * - 全部判分字段缺省时，序列化结果与旧实现逐字节相同（老书包哈希不漂移）；
 * - 判断题 true / false、单选正确项下标、主观题 rubric（含顺序，逐项归一化）
 *   任一变化都会改变哈希；未变时哈希稳定。
 */
export function computeQuestionHash(input: QuestionHashInput): string {
  const options = input.options ?? [];
  const oldTriple = [
    normalizeTextForHash(input.prompt),
    options.map((option) => normalizeTextForHash(option)),
    normalizeTextForHash(input.referenceAnswer),
  ];
  // 判分载荷：每个字段仅在显式提供时进入数组（带键名消除边界歧义）。
  const gradingFields: unknown[] = [];
  if (input.type !== undefined) {
    gradingFields.push(['type', input.type]);
  }
  if (input.correctOptionIndex !== undefined) {
    gradingFields.push(['correctOptionIndex', input.correctOptionIndex]);
  }
  if (input.correctAnswer !== undefined) {
    gradingFields.push(['correctAnswer', input.correctAnswer]);
  }
  if (input.rubric !== undefined) {
    gradingFields.push([
      'rubric',
      input.rubric.map((item) => normalizeTextForHash(item)),
    ]);
  }
  // 老调用（无任何判分字段）：不追加第二段，保持与旧实现逐字节一致。
  const payload =
    gradingFields.length > 0 ? JSON.stringify([oldTriple, gradingFields]) : JSON.stringify(oldTriple);
  return bytesToHex(sha256(utf8ToBytes(payload)));
}

/** 外部 `contentHash` 与现算值不一致时的结构化告警（不阻断导入）。 */
export interface BookPackHashWarning {
  readonly kind: 'chapter' | 'question';
  readonly id: string;
  readonly providedHash: string;
  readonly computedHash: string;
  readonly message: string;
}

/** 解析 + 归一化结果：权威哈希已写回 `pack`，外部哈希偏差记在 `warnings`。 */
export interface ParsedBookPack {
  readonly pack: BookPack;
  readonly warnings: readonly BookPackHashWarning[];
}

/**
 * 严格校验 `.glint.json`，并把全部权威 `contentHash` 换成 App 现算值。
 *
 * - 非法结构直接抛 `ZodError`；
 * - 章节有则算，题目全算；
 * - 外部带了 `contentHash` 且与现算不一致 → 追加告警但**不阻断**；
 * - 外部没带 → 不告警。
 */
export function parseAndNormalizeBookPack(raw: unknown): ParsedBookPack {
  const parsed = bookPackSchema.parse(raw);
  const warnings: BookPackHashWarning[] = [];

  const chapters: BookPackChapter[] | undefined = parsed.chapters?.map((chapter) => {
    const computedHash = computeChapterHash(chapter.title, chapter.paragraphs);
    const providedHash = chapter.contentHash;
    if (providedHash !== undefined && providedHash !== computedHash) {
      warnings.push({
        kind: 'chapter',
        id: chapter.id,
        providedHash,
        computedHash,
        message: `章节「${chapter.id}」的外部 contentHash 与现算值不一致，已改用现算值`,
      });
    }
    return { ...chapter, contentHash: computedHash };
  });

  const questions: BookPackQuestion[] = parsed.questions.map((question) => {
    // 判分字段按题型全量喂给哈希：单选带 correctOptionIndex，判断题带 correctAnswer
    // （true / false 必须区分），主观题带 rubric；options 仍只在 single_choice 时传。
    const computedHash = computeQuestionHash({
      prompt: question.prompt,
      options: question.type === 'single_choice' ? question.options : undefined,
      referenceAnswer: question.referenceAnswer,
      type: question.type,
      correctOptionIndex: question.type === 'single_choice' ? question.correctOptionIndex : undefined,
      correctAnswer: question.type === 'true_false' ? question.correctAnswer : undefined,
      rubric: question.type === 'subjective' ? question.rubric : undefined,
    });
    const providedHash = question.contentHash;
    if (providedHash !== undefined && providedHash !== computedHash) {
      warnings.push({
        kind: 'question',
        id: question.id,
        providedHash,
        computedHash,
        message: `题目「${question.id}」的外部 contentHash 与现算值不一致，已改用现算值`,
      });
    }
    return { ...question, contentHash: computedHash };
  });

  const pack: BookPack = {
    ...parsed,
    ...(chapters === undefined ? {} : { chapters }),
    questions,
  };

  return { pack, warnings };
}
