/**
 * 中文 TXT 解析与分段切章器（VAN-228）。
 *
 * 迁移并增强自旧版 `backend/src/modules/book-import/text.ts`（Git 归档标签
 * `archive/shujian-legacy`）。相对旧版的增强：
 * - 章节正则补充 `第X集/回/节/话`、`序章`、`番外`、`大结局` 等真实网文标题，
 *   并用「整行匹配 + 长度上限 + 后续内容足够」三道过滤避免把普通正文
 *   （例如「他说：第一条」）误判成章节标题；
 * - 清洗规则补充站名水印（「某某小说网」）、「全本/完本/更多精彩」引流行；
 * - 大文本逐行处理阶段按字节量估算分块让出（默认每 64KB 估算量让出一次），
 *   清洗与切章阶段都真实累加 `yieldCount`，取消在每个让出点生效；
 * - 相邻可靠标题之间没有正文时整章丢弃，绝不产出 `paragraphs: []` 的空章。
 *
 * 平台红线：不使用 `node:*` / `Buffer` / 原生 `TextDecoder`；
 * 章节哈希直接复用 `../book-pack` 的 `computeChapterHash`。
 */

import { computeChapterHash } from '../book-pack';

import { decodeTextBytes, type TextEncoding } from './encoding';
import {
  summarizeChapters,
  countCharacters,
  createParseTicker,
  throwIfAborted,
  yieldToEventLoop,
  BookParseError,
  type ImportChapter,
  type ParseInput,
  type ParserOptions,
  type ParseTicker,
  type ParsedBook,
} from './types';

// ---------------------------------------------------------------------------
// 正则（与旧版对齐，按增强清单扩展）
// ---------------------------------------------------------------------------

/**
 * 章节标题正则（整行匹配）。
 *
 * 覆盖：`第1章 xxx` / `第 1 章 xxx` / `第一章 xxx` / `第2回` / `第3卷` /
 * `第5集` / `第10节` / `第4部` / `第6篇` / `章节一` / `楔子` / `序章` /
 * `序言` / `前言` / `引言` / `后记` / `尾声` / `附录` / `番外一` / `番外` /
 * `大结局` / `正文` / `Chapter 1` / `PART II` / `Prologue` / `Epilogue`。
 */
const CHAPTER_TITLE_PATTERN =
  /^(?:第\s*[0-9一二三四五六七八九十百千万零〇两]+\s*[章节回卷集部篇节话]|章节\s*[0-9一二三四五六七八九十百千万零〇两]+|(?:序章|序言|前言|引言|楔子|后记|尾声|附录|大结局|正文)|番外\s*[0-9一二三四五六七八九十百千万零〇两]*|(?:chapter|part|prologue|epilogue)\s+(?:[0-9]+|one|two|three|four|five|six|seven|eight|nine|ten|i{1,3}|iv|v|vi{1,3}|ix|x{1,3})|(?:prologue|epilogue|introduction|appendix))(?:\s*[:：.．、\-—]?\s*\S.*)?$/i;

/** 「书名：」/「标题：」元数据行。 */
const METADATA_TITLE_PATTERN = /^(?:书名|标题)\s*[:：]\s*(.+)$/i;
/** 「作者：」/「著：」元数据行。 */
const METADATA_AUTHOR_PATTERN = /^(?:作者|著)\s*[:：]\s*(.+)$/i;

/** 纯页码行：1–5 位数字（可能带「第 X 页」形态的简单页码）。 */
const PAGE_NUMBER_PATTERN = /^\d{1,5}$/;
/** 分隔线：5 个以上连续的 `-_=*~·•—－—` 等。 */
const SEPARATOR_PATTERN = /^[-_=*~·•—－—]{5,}$/;
/** 站点水印关键词（页眉页脚引流）。 */
const WATERMARK_PATTERN = /下载|网址|网站|www\.|http:\/\/|https:\/\/|\.com|\.cn|\.net|小说网|文学网|正版阅读|首发|转载|更多精彩|全本|完本|请记住|最新章节/i;

// ---------------------------------------------------------------------------
// 清洗
// ---------------------------------------------------------------------------

/** `cleanLines` 的产物。 */
export interface CleanResult {
  /** 清洗后的行（空行保留，作为段落分隔信号）。 */
  readonly lines: string[];
  /** 中文 warning（旧版行为迁移；当前统一模型不输出，仅供调用方参考）。 */
  readonly warnings: readonly string[];
  /** 被排除的页眉页脚/页码/分隔线行数。 */
  readonly excludedCount: number;
}

/** 去 BOM 与零宽字符（`\uFEFF` / `\u200B-\u200D` / `\u2060`）。 */
const INVISIBLE_PATTERN = /[\uFEFF\u200B-\u200D\u2060]/g;
/** 行内控制字符（保留制表符；换行已在 split 前统一）。 */
const CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
/** 行尾水平空白（含全角空格）。 */
const TRAILING_SPACE_PATTERN = /[ \t\u00A0\u3000]+$/g;

/** 文本级归一（NFKC + 去不可见字符 + 统一换行）：同步 / 异步清洗共用。 */
function normalizeRawText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE_PATTERN, '')
    .replace(/\r\n?/g, '\n');
}

/** 单行归一：去控制字符、行尾空白与首尾空白。 */
function normalizeRawLine(line: string): string {
  return line.replace(CONTROL_PATTERN, '').replace(TRAILING_SPACE_PATTERN, '').trim();
}

/** 行频统计（空行不参与）。 */
function countLineFrequencies(rawLines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of rawLines) {
    if (line.length > 0) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/**
 * 单行是否应被排除（空行一律保留，作为段落分隔信号）：
 * 纯页码 / 分隔线 / 重复页眉页脚 / 站名水印。
 */
function shouldExcludeLine(line: string, counts: ReadonlyMap<string, number>): boolean {
  if (line.length === 0) {
    return false;
  }
  if (PAGE_NUMBER_PATTERN.test(line)) {
    return true;
  }
  if (SEPARATOR_PATTERN.test(line)) {
    return true;
  }
  const repeated = counts.get(line) as number; // 非空行必已计数
  if (repeated >= 3 && (WATERMARK_PATTERN.test(line) || line.length < 80)) {
    return true;
  }
  return WATERMARK_PATTERN.test(line) && line.length <= 60;
}

/** 排除计数 → 中文 warning（同步 / 异步两条清洗路径共用）。 */
function buildCleanWarnings(excludedCount: number): string[] {
  return excludedCount > 0 ? [`自动排除 ${excludedCount} 行页眉、页脚、页码或无效分隔内容`] : [];
}

/**
 * 清洗行：NFKC 归一 → 去 BOM/零宽字符 → `\r\n?` → `\n` → 逐行去控制字符、
 * 行尾空白、`trim`；然后过滤纯页码行、重复页眉页脚行、分隔线。
 *
 * 过滤规则（旧版迁移 + 增强）：
 * - 纯页码 `^\d{1,5}$` 直接排除；
 * - 出现 ≥3 次且（含水印关键词或长度 < 80）的重复行排除——下载站页眉页脚；
 * - 含水印关键词且行长 ≤ 60 的行排除（站名水印往往是唯一出现）；
 * - 分隔线 `^[-_=*~·•—]{5,}$` 排除。
 *
 * 同步版本（供直调与单测使用）；`parseTxt` 走分批异步版本，以便清洗阶段
 * 也按约 64KB 估算量让出主线程并响应取消。
 */
export function cleanLines(text: string): CleanResult {
  const rawLines = normalizeRawText(text).split('\n').map(normalizeRawLine);
  const counts = countLineFrequencies(rawLines);
  let excludedCount = 0;
  const lines: string[] = [];
  for (const line of rawLines) {
    if (shouldExcludeLine(line, counts)) {
      excludedCount += 1;
      continue;
    }
    lines.push(line);
  }
  return { lines, warnings: buildCleanWarnings(excludedCount), excludedCount };
}

// ---------------------------------------------------------------------------
// 切章
// ---------------------------------------------------------------------------

/** 内部构建中的一章（`id` / `contentHash` 尚未生成）。 */
export interface BuiltChapter {
  readonly title: string;
  readonly paragraphs: string[];
}

/** `splitChapters` 的产物。 */
export interface SplitResult {
  readonly chapters: BuiltChapter[];
  readonly warnings: readonly string[];
}

/** 单章最少正文字符数（码点）：低于它丢弃该章（旧版阈值 40）。 */
const MIN_CHAPTER_CHARS = 40;
/**
 * 标题行最大长度（码点）：超过视为正文。
 *
 * 旧版是 80，但「第N章」后跟任意内容都匹配的正则 + 80 上限会把
 * 「第1章的正文段落：风雪…」这类以章号开头的正文行误判成标题。
 * 真实网文标题几乎都在 30 字符以内，收紧到 30 可以同时满足
 * 「整行匹配 + 长度上限 + 后续内容足够」三道过滤。
 */
const MAX_TITLE_LENGTH = 30;
/** 可靠标题的后续内容最少码点数（旧版阈值 80）。 */
const MIN_FOLLOWING_CHARS = 80;
/** 可靠标题检查窗口：标题后 8 行。 */
const RELIABLE_WINDOW = 8;

/** 判断一行是否为「候选章节标题」（整行匹配 + 长度上限）。 */
function isChapterTitleLine(line: string): boolean {
  return line.length > 0 && line.length <= MAX_TITLE_LENGTH && CHAPTER_TITLE_PATTERN.test(line);
}

/** 标题后 8 行合计码点数是否足够（正文太少的标题不可靠）。 */
function hasEnoughFollowingContent(lines: readonly string[], titleIndex: number): boolean {
  const end = Math.min(lines.length, titleIndex + 1 + RELIABLE_WINDOW);
  let codePoints = 0;
  for (let i = titleIndex + 1; i < end; i += 1) {
    codePoints += countCharacters(lines[i] as string);
    if (codePoints >= MIN_FOLLOWING_CHARS) return true;
  }
  return codePoints >= MIN_FOLLOWING_CHARS;
}

/**
 * 把「标题行之后到下一个标题行之前」的行合并成段落。
 *
 * TXT 逐行是常态：非空行各自成段；连续空行是分段信号。
 * 段落不含空串，也不含章节标题本身。
 */
function linesToParagraphs(lines: readonly string[], from: number, to: number): string[] {
  const paragraphs: string[] = [];
  let current: string[] = [];
  for (let i = from; i < to; i += 1) {
    const line = lines[i] as string;
    if (line.length === 0) {
      if (current.length > 0) {
        paragraphs.push(current.join('\n'));
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) paragraphs.push(current.join('\n'));
  return paragraphs;
}

/** 切章规划：可靠标题行号 + 候选标题数（切分第一阶段，纯计算）。 */
interface ChapterSplitPlan {
  readonly reliable: readonly number[];
  readonly candidateCount: number;
}

/** 第一阶段：扫描可靠标题（同步）。 */
function planChapterSplit(lines: readonly string[]): ChapterSplitPlan {
  const reliable: number[] = [];
  let candidateCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!isChapterTitleLine(line)) continue;
    candidateCount += 1;
    if (hasEnoughFollowingContent(lines, i)) reliable.push(i);
  }
  return { reliable, candidateCount };
}

/** 切分 warning（两阶段共用）：有候选但都不够可靠时提示未按章节切分。 */
function buildSplitWarnings(plan: ChapterSplitPlan): string[] {
  if (plan.reliable.length === 0 && plan.candidateCount > 0) {
    return ['发现疑似章节标题但正文内容不足，未按章节切分'];
  }
  return [];
}

/**
 * 第二阶段：按规划构建第 `index` 章；正文不足 40 码点时返回 `null`。
 *
 * 相邻可靠标题（如「第一卷」紧接「第一章」+ 正文）之间可能没有正文：
 * 这类章必须整章丢弃，否则会产出 `paragraphs: []` 的空章，破坏
 * 「每章至少有正文」的契约。
 */
function buildChapterAt(
  lines: readonly string[],
  plan: ChapterSplitPlan,
  index: number,
): BuiltChapter | null {
  const titleIndex = plan.reliable[index] as number;
  const nextTitleIndex =
    index + 1 < plan.reliable.length ? (plan.reliable[index + 1] as number) : lines.length;
  // isChapterTitleLine 保证标题行非空且已 trim（cleanLines 产出），直接使用。
  const title = lines[titleIndex] as string;
  const paragraphs = linesToParagraphs(lines, titleIndex + 1, nextTitleIndex);
  const bodyChars = paragraphs.reduce((sum, paragraph) => sum + countCharacters(paragraph), 0);
  if (bodyChars < MIN_CHAPTER_CHARS) {
    return null;
  }
  return { title, paragraphs };
}

/** 兜底章：整本一个「正文」章（无可靠标题时）。 */
function buildFallbackChapter(lines: readonly string[]): BuiltChapter {
  return { title: '正文', paragraphs: linesToParagraphs(lines, 0, lines.length) };
}

/**
 * 按可靠章节标题切章（同步版，供直调与单测使用）。
 *
 * - 找长度 ≤ MAX_TITLE_LENGTH 且整行匹配 `CHAPTER_TITLE_PATTERN` 的行；
 * - 只保留「其后 8 行合计码点数 ≥ 80」的可靠标题；
 * - 按可靠标题切章，每章正文少于 40 码点整章丢弃（绝不产出空章）；
 * - 一章都切不出来就整本一个「正文」章（含未识别出可靠标题的场景）；
 * - 可靠标题为空但存在候选标题时给 warning。
 */
export function splitChapters(lines: readonly string[]): SplitResult {
  const plan = planChapterSplit(lines);
  if (plan.reliable.length === 0) {
    return { chapters: [buildFallbackChapter(lines)], warnings: buildSplitWarnings(plan) };
  }
  const chapters: BuiltChapter[] = [];
  for (let i = 0; i < plan.reliable.length; i += 1) {
    const chapter = buildChapterAt(lines, plan, i);
    if (chapter !== null) {
      chapters.push(chapter);
    }
  }
  return { chapters, warnings: buildSplitWarnings(plan) };
}

// ---------------------------------------------------------------------------
// 元数据与兜底标题
// ---------------------------------------------------------------------------

/** 文件名兜底标题的清理：去扩展名、去前导序号、去下载站后缀、去书名号。 */
function filenameTitle(fileName: string): string {
  const cleaned = fileName
    .replace(/\.[^.]+$/, '')
    .replace(/^\s*\d+[\s._-]*/, '')
    .replace(/[（(][^）)]*(?:精校版|完整版|全集|TXT下载|电子书|网站|小说网|www\.)[^）)]*[）)]/gi, '')
    .replace(/[（(](?:精校版|完整版|全集|TXT下载|电子书)[）)]/gi, '')
    .replace(/(?:精校版|完整版|全集|TXT下载|电子书)$/gi, '')
    .replace(/^[《「『"]+/, '')
    .replace(/[》」』"]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : '未命名书籍';
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/** 最低正文字符数（码点）：低于它抛 `import.txt_encoding`（旧版阈值 500）。 */
const MIN_BOOK_CHARS = 500;

/**
 * 估算用字节/字符比：UTF-8 下 CJK 恰为 3 字节。只用于控制让出节奏，
 * 不参与任何正确性判断。
 */
const ESTIMATED_BYTES_PER_CHAR = 3;

/** 分批切章中，每规划这么多行粗算一次已处理文本量。 */
const SPLIT_LINES_PER_YIELD = 256;

/**
 * 分批清洗：与 `cleanLines` 完全同口径，但每处理约一个让出粒度就
 * `await ticker.yieldNow()` —— 让出并响应取消。
 */
async function cleanLinesInBatches(
  text: string,
  ticker: ParseTicker,
): Promise<{ readonly lines: string[]; readonly warnings: readonly string[] }> {
  const rawLines = normalizeRawText(text).split('\n');
  const counts = countLineFrequencies(rawLines);
  const lines: string[] = [];
  let excludedCount = 0;
  let estimatedBytes = 0;

  for (const rawLine of rawLines) {
    const line = normalizeRawLine(rawLine);
    if (shouldExcludeLine(line, counts)) {
      excludedCount += 1;
    } else {
      lines.push(line);
    }
    estimatedBytes += rawLine.length * ESTIMATED_BYTES_PER_CHAR;
    if (estimatedBytes >= ticker.chunkBytes) {
      estimatedBytes = 0;
      await ticker.yieldOnly();
    }
  }
  return { lines, warnings: buildCleanWarnings(excludedCount) };
}

/**
 * 分批切章：先分批扫描可靠标题（每 256 行按平均行长折算估算量），
 * 再逐章构建（每章一次让出）。输出与 `splitChapters` 完全一致。
 */
async function splitChaptersInBatches(
  lines: readonly string[],
  ticker: ParseTicker,
): Promise<SplitResult> {
  const reliable: number[] = [];
  let candidateCount = 0;
  let charsSinceYield = 0;
  let linesSinceYield = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    charsSinceYield += line.length;
    linesSinceYield += 1;
    if (isChapterTitleLine(line)) {
      candidateCount += 1;
      if (hasEnoughFollowingContent(lines, i)) reliable.push(i);
    }
    if (
      linesSinceYield >= SPLIT_LINES_PER_YIELD &&
      charsSinceYield * ESTIMATED_BYTES_PER_CHAR >= ticker.chunkBytes
    ) {
      charsSinceYield = 0;
      linesSinceYield = 0;
      await ticker.yieldOnly();
    }
  }

  const plan: ChapterSplitPlan = { reliable, candidateCount };
  if (reliable.length === 0) {
    return { chapters: [buildFallbackChapter(lines)], warnings: buildSplitWarnings(plan) };
  }
  const chapters: BuiltChapter[] = [];
  for (let i = 0; i < reliable.length; i += 1) {
    const chapter = buildChapterAt(lines, plan, i);
    if (chapter !== null) {
      chapters.push(chapter);
    }
    await ticker.yieldOnly();
  }
  return { chapters, warnings: buildSplitWarnings(plan) };
}

/**
 * TXT 解析主入口。
 *
 * 流程：`decodeTextBytes`（含探测、分块、BOM 剥除、质量复检）→
 * 分批 `cleanLines`（清洗阶段按 64KB 估算量让出）→ 元数据提取 →
 * 分批 `splitChapters`（切章阶段同样让出）→ 生成 `ImportChapter`
 * （`id` 形如 `txt-ch-1`）→ `computeChapterHash` → `summarizeChapters`。
 *
 * 注意：统一输出模型 `ParsedBook` 没有 `warnings` 字段，清洗/切章阶段
 * 的 warning 只存在于内部返回值里（行为与旧版一致，不再对外输出）。
 */
export async function parseTxt(input: ParseInput, options?: ParserOptions): Promise<ParsedBook> {
  throwIfAborted(options?.signal);

  const decoded = await decodeTextBytes(input.bytes, options);
  const encoding: TextEncoding = decoded.encoding;
  const tickerText = decoded.text;
  // 清洗 / 切章阶段的让出计数器与解码阶段共享同一份 options（同一粒度和取消信号）。
  const ticker = createParseTicker(options);

  // ---- 清洗：分批让出，清洗阶段中途取消同样生效。 ----
  throwIfAborted(options?.signal);
  const cleaned = await cleanLinesInBatches(tickerText, ticker);
  const lines = cleaned.lines;

  // ---- 元数据：前 12 个非空行里找「书名/标题」「作者/著」 ----
  const nonEmpty: string[] = [];
  for (const line of lines) {
    if (line.length > 0) nonEmpty.push(line);
    if (nonEmpty.length >= 12) break;
  }
  let metaTitle: string | undefined;
  let metaAuthor: string | undefined;
  for (const line of nonEmpty) {
    // 两个元数据都找到后提前退出；只找到一个时继续找另一个
    // （作者行出现在书名行之前、或行内只有其中一项都会走到）。
    if (metaTitle === undefined) {
      metaTitle = METADATA_TITLE_PATTERN.exec(line)?.[1]?.trim();
    }
    if (metaAuthor === undefined) {
      metaAuthor = METADATA_AUTHOR_PATTERN.exec(line)?.[1]?.trim();
    }
    if (metaTitle !== undefined && metaAuthor !== undefined) break;
  }
  const title = metaTitle !== undefined && metaTitle.length > 0 ? metaTitle : filenameTitle(input.fileName ?? '');
  const author = metaAuthor !== undefined && metaAuthor.length > 0 ? metaAuthor : undefined;

  // ---- 切章：分批规划 + 逐章构建，全部经 ticker 让出与取消检查。 ----
  throwIfAborted(options?.signal);
  const split = await splitChaptersInBatches(lines, ticker);

  // ---- 正文长度红线（旧版 IMPORT_TEXT_TOO_SHORT → 统一映射 txt_encoding） ----
  const bodyChars = split.chapters.reduce(
    (sum, chapter) => sum + chapter.paragraphs.reduce((s, p) => s + countCharacters(p), 0),
    0,
  );
  if (bodyChars < MIN_BOOK_CHARS) {
    throw new BookParseError('import.txt_encoding', '文本内容太短，无法作为一本书导入');
  }

  // ---- 生成 ImportChapter（每 64 章让出一次） ----
  const chapters: ImportChapter[] = [];
  let yieldCount = decoded.yieldCount + ticker.yieldCount;
  for (let i = 0; i < split.chapters.length; i += 1) {
    const built = split.chapters[i] as BuiltChapter;
    chapters.push({
      id: `txt-ch-${i + 1}`,
      index: i,
      title: built.title,
      paragraphs: built.paragraphs,
      contentHash: computeChapterHash(built.title, built.paragraphs),
    });
    if ((i + 1) % 64 === 0) {
      // 每 64 章让出一次，避免超大书的同步循环长时间占住主线程。
      yieldCount += 1;
      throwIfAborted(options?.signal);
      await yieldToEventLoop();
    }
  }

  const stats = summarizeChapters(chapters, yieldCount);
  return {
    title,
    ...(author !== undefined ? { author } : {}),
    sourceFormat: 'txt',
    encoding,
    chapters,
    stats,
  };
}

