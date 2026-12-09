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

/** 题目哈希入参：选项按原顺序参与，缺省视为空数组。 */
export interface QuestionHashInput {
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly referenceAnswer: string;
}

/** 题目哈希：题干 + 选项（顺序敏感）+ 参考答案。 */
export function computeQuestionHash(input: QuestionHashInput): string {
  const options = input.options ?? [];
  const payload = JSON.stringify([
    normalizeTextForHash(input.prompt),
    options.map((option) => normalizeTextForHash(option)),
    normalizeTextForHash(input.referenceAnswer),
  ]);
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
    const computedHash = computeQuestionHash({
      prompt: question.prompt,
      options: question.type === 'single_choice' ? question.options : undefined,
      referenceAnswer: question.referenceAnswer,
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
