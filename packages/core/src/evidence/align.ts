/**
 * 证据引文一次性异步对齐器（VAN-229）。
 *
 * 用途：把题包里的 `evidenceQuote` 重新对齐到本地书的章节段落上。
 * 这是**一次性**的导入期动作，**绝不能**用在阅读 / 刷题热路径上。
 *
 * 平台无关：只用 `Promise` / `setTimeout` / `AbortSignal`，无 Node 专属 API。
 * 纯函数：不修改任何入参。
 */
import type { EvidenceLocator } from '../book-pack/schema';

import { normalizeForEvidence } from './normalize';
import { hasVerifiedEvidenceQuote } from './verify';

/**
 * 章节 + 段落的二维定位沿用 `.glint.json` 契约里的 `EvidenceLocator`
 * （唯一真源：`../book-pack/schema.ts`），这里只做 `import type`，运行时零耦合。
 */

/** 可对齐的题目最小形状（题包 / 完整包都满足）。 */
export interface AlignableQuestion {
  readonly id: string;
  readonly evidenceQuote: string;
  readonly chapterIndex?: number;
  readonly evidenceLocator?: EvidenceLocator | null;
}

/** 本地书章节。 */
export interface LocalBookChapter {
  readonly index: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
}

/** 对齐选项。 */
export interface AlignQuestionsOptions {
  /**
   * 结构化取消信号：只声明用到的 `aborted` 形状，不依赖 DOM / Node 全局类型。
   * 浏览器、React Native、Workers 与 Node 的 `AbortSignal` 都天然满足。
   */
  readonly signal?: EvidenceAbortSignal;
  /** 每扫描多少个段落让出一次事件循环，默认 128，必须为正整数 */
  readonly yieldEveryParagraphs?: number;
}

/** 平台无关的取消信号最小形状。 */
export interface EvidenceAbortSignal {
  readonly aborted: boolean;
}

/**
 * 对齐结论：
 * - `direct`：完整包自带的 locator 直接命中；
 * - `aligned`：扫描后精确命中；
 * - `chapter_fallback`：无精确命中，但提示章有效，退回章首；
 * - `unmatched`：无精确命中且提示章无效。
 */
export type EvidenceAlignmentStatus = 'direct' | 'aligned' | 'chapter_fallback' | 'unmatched';

/** 单题对齐结果。 */
export interface QuestionAlignment {
  readonly id: string;
  readonly status: EvidenceAlignmentStatus;
  readonly locator: EvidenceLocator | null;
  /** 命中时为 1（单段）或 2（跨两段），未精确命中为 0 */
  readonly matchedParagraphSpan: 0 | 1 | 2;
}

/** 批量对齐统计。 */
export interface EvidenceAlignmentStats {
  readonly direct: number;
  readonly aligned: number;
  readonly chapterFallback: number;
  readonly unmatched: number;
}

/** 批量对齐结果（与输入同序）。 */
export interface BatchAlignmentResult {
  readonly results: readonly QuestionAlignment[];
  readonly stats: EvidenceAlignmentStats;
}

/** 对齐被 `AbortSignal` 取消时抛出。调用方按 `name === 'AbortError'` 判断。 */
export class EvidenceAlignmentAbortedError extends Error {
  constructor() {
    super('证据对齐已取消');
    this.name = 'AbortError';
  }
}

/** 默认让出间隔：每扫描 128 个段落让出一次事件循环。 */
const DEFAULT_YIELD_EVERY_PARAGRAPHS = 128;

/** 解析并校验 `yieldEveryParagraphs`；非法值（非正整数）抛 `RangeError`。 */
function resolveYieldEveryParagraphs(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_YIELD_EVERY_PARAGRAPHS;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(
      `yieldEveryParagraphs 必须是正整数，收到 ${String(value)}`,
    );
  }
  return value;
}

/** 宿主定时器最小形状：Hermes、Cloudflare Workers 与 Node 都提供。 */
type HostSetTimeout = (handler: () => void, ms?: number) => unknown;

/**
 * 让出一次事件循环，避免长扫描卡住 UI / 请求线程。
 *
 * `packages/core` 的 `lib` 只有 `ES2022`、`types: []`，不引入 DOM / Node 全局类型；
 * 这里只声明实际用到的宿主能力。`setTimeout` 每次调用时从 `globalThis`
 * **惰性**读取（不在模块加载时捕获）：测试用 `vi.stubGlobal` 把定时器置空，
 * 或宿主缺失时安全退化成微任务，绝不抛「not a function」。
 */
function yieldToEventLoop(): Promise<void> {
  const hostSetTimeout = (globalThis as { setTimeout?: HostSetTimeout }).setTimeout;
  if (typeof hostSetTimeout !== 'function') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    hostSetTimeout(() => {
      resolve();
    }, 0);
  });
}

/** 响应取消信号。 */
function throwIfAborted(signal: EvidenceAbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new EvidenceAlignmentAbortedError();
  }
}

/** 提示章是否存在于本地书（按 `chapter.index` 匹配）。 */
function chapterExists(chapters: readonly LocalBookChapter[], chapterIndex: number): boolean {
  return chapters.some((chapter) => chapter.index === chapterIndex);
}

/** 扫描顺序：提示章优先，其余按数组顺序；重复 `chapter.index` 只保留第一个。 */
function buildScanOrder(
  chapters: readonly LocalBookChapter[],
  hintChapterIndex: number | undefined,
): readonly LocalBookChapter[] {
  const seen = new Set<number>();
  const unique: LocalBookChapter[] = [];
  for (const chapter of chapters) {
    if (!seen.has(chapter.index)) {
      seen.add(chapter.index);
      unique.push(chapter);
    }
  }

  if (hintChapterIndex === undefined) {
    return unique;
  }

  const hinted = unique.find((chapter) => chapter.index === hintChapterIndex);
  if (hinted === undefined) {
    return unique;
  }
  return [hinted, ...unique.filter((chapter) => chapter !== hinted)];
}

/** 未精确命中时的降级结论。 */
function fallbackAlignment(
  question: AlignableQuestion,
  chapters: readonly LocalBookChapter[],
): QuestionAlignment {
  const hint = question.chapterIndex;
  if (hint !== undefined && chapterExists(chapters, hint)) {
    return {
      id: question.id,
      status: 'chapter_fallback',
      locator: { chapterIndex: hint, paragraphIndex: 0 },
      matchedParagraphSpan: 0,
    };
  }
  return {
    id: question.id,
    status: 'unmatched',
    locator: null,
    matchedParagraphSpan: 0,
  };
}

/** 命中时的精确结论。 */
function alignedResult(
  question: AlignableQuestion,
  chapterIndex: number,
  paragraphIndex: number,
  span: 1 | 2,
): QuestionAlignment {
  return {
    id: question.id,
    status: 'aligned',
    locator: { chapterIndex, paragraphIndex },
    matchedParagraphSpan: span,
  };
}

/**
 * 把单道题对齐到本地书。
 *
 * 1. 完整包直通：locator 有效且引文在该段命中 → `direct`（不扫描）。
 * 2. 否则一次性异步扫描：提示章优先，单段 → 相邻两段。
 * 3. 仍未命中 → `chapter_fallback` / `unmatched`。
 */
export async function alignQuestionToLocalBook(
  question: AlignableQuestion,
  chapters: readonly LocalBookChapter[],
  options: AlignQuestionsOptions = {},
): Promise<QuestionAlignment> {
  const signal = options.signal;
  throwIfAborted(signal);

  const yieldEveryParagraphs = resolveYieldEveryParagraphs(options.yieldEveryParagraphs);
  const quote = question.evidenceQuote;

  // 1) 完整包直通
  const locator = question.evidenceLocator;
  if (locator != null) {
    const chapter = chapters.find((item) => item.index === locator.chapterIndex);
    const paragraph =
      chapter === undefined ? undefined : chapter.paragraphs[locator.paragraphIndex];
    if (paragraph !== undefined && hasVerifiedEvidenceQuote(quote, paragraph)) {
      return {
        id: question.id,
        status: 'direct',
        locator,
        matchedParagraphSpan: 1,
      };
    }
  }

  // 归一化后为空引文无法精确命中，直接降级，不扫描。
  if (normalizeForEvidence(quote).length === 0) {
    return fallbackAlignment(question, chapters);
  }

  // 2) 一次性异步扫描
  const scanOrder = buildScanOrder(chapters, question.chapterIndex);
  let scannedSinceYield = 0;

  /** 累计扫描够一段落就让出一次事件循环，并在让出后再次响应取消信号。 */
  const maybeYield = async (): Promise<void> => {
    if (scannedSinceYield >= yieldEveryParagraphs) {
      await yieldToEventLoop();
      throwIfAborted(signal);
      scannedSinceYield = 0;
    }
  };

  for (const chapter of scanOrder) {
    const paragraphs = chapter.paragraphs;

    // 第一轮：单段精确命中。必须先扫完整章，再考虑跨段，
    // 否则完整落在第 i+1 段的引文会被第 i 段的拼接提前误判为跨两段。
    for (const [index, paragraph] of paragraphs.entries()) {
      throwIfAborted(signal);
      await maybeYield();
      if (hasVerifiedEvidenceQuote(quote, paragraph)) {
        return alignedResult(question, chapter.index, index, 1);
      }
      scannedSinceYield += 1;
    }

    // 第二轮：相邻两段拼接（EPUB 拆段），归一化会把换行折叠成单个空格。
    // 落点取起始段。
    for (const [index, paragraph] of paragraphs.entries()) {
      throwIfAborted(signal);
      await maybeYield();
      const next = paragraphs[index + 1];
      if (next !== undefined && hasVerifiedEvidenceQuote(quote, `${paragraph}\n${next}`)) {
        return alignedResult(question, chapter.index, index, 2);
      }
      scannedSinceYield += 1;
    }
  }

  // 3) 降级
  return fallbackAlignment(question, chapters);
}

/**
 * 顺序逐题对齐（不并发，避免一次性 CPU 峰值）。
 * 任一题抛 AbortError 时整体中止并向上抛。
 */
export async function alignQuestionsToLocalBook(
  questions: readonly AlignableQuestion[],
  chapters: readonly LocalBookChapter[],
  options: AlignQuestionsOptions = {},
): Promise<BatchAlignmentResult> {
  const results: QuestionAlignment[] = [];
  const stats = { direct: 0, aligned: 0, chapterFallback: 0, unmatched: 0 };

  for (const question of questions) {
    const alignment = await alignQuestionToLocalBook(question, chapters, options);
    results.push(alignment);
    if (alignment.status === 'direct') {
      stats.direct += 1;
    } else if (alignment.status === 'aligned') {
      stats.aligned += 1;
    } else if (alignment.status === 'chapter_fallback') {
      stats.chapterFallback += 1;
    } else {
      stats.unmatched += 1;
    }
  }

  return { results, stats };
}
