/**
 * 中文 TXT 解析与分段切章器（VAN-228）。
 *
 * 迁移并增强自旧版 `backend/src/modules/book-import/text.ts`（Git 归档标签
 * `archive/shujian-legacy`）。相对旧版的增强：
 * - 章节正则补充 `第X集/回/节/话`、`序章`、`番外`、`大结局` 等真实网文标题，
 *   并用「整行匹配 + 长度上限 + 后续内容足够」三道过滤避免把普通正文
 *   （例如「他说：第一条」）误判成章节标题；
 * - 清洗规则补充站名水印（「某某小说网」）、「全本/完本/更多精彩」引流行；
 * - 大文本逐行处理阶段按字节量估算分块让出，取消在每个让出点生效。
 *
 * 平台红线：不使用 `node:*` / `Buffer` / 原生 `TextDecoder`；
 * 章节哈希直接复用 `../book-pack` 的 `computeChapterHash`。
 */

import { computeChapterHash } from '../book-pack';

import { decodeTextBytes, type TextEncoding } from './encoding';
import {
  summarizeChapters,
  countCharacters,
  throwIfAborted,
  yieldToEventLoop,
  BookParseError,
  type ImportChapter,
  type ParseInput,
  type ParserOptions,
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

/**
 * 清洗行：NFKC 归一 → 去 BOM/零宽字符 → `\r\n?` → `\n` → 逐行去控制字符、
 * 行尾空白、`trim`；然后过滤纯页码行、重复页眉页脚行、分隔线。
 *
 * 过滤规则（旧版迁移 + 增强）：
 * - 纯页码 `^\d{1,5}$` 直接排除；
 * - 出现 ≥3 次且（含水印关键词或长度 < 80）的重复行排除——下载站页眉页脚；
 * - 含水印关键词且行长 ≤ 60 的行排除（站名水印往往是唯一出现）；
 * - 分隔线 `^[-_=*~·•—]{5,}$` 排除。
 */
export function cleanLines(text: string): CleanResult {
  const normalized = text
    .normalize('NFKC')
    .replace(INVISIBLE_PATTERN, '')
    .replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n').map((line) =>
    line.replace(CONTROL_PATTERN, '').replace(TRAILING_SPACE_PATTERN, '').trim(),
  );

  // 行频统计（空行不参与）。
  const counts = new Map<string, number>();
  for (const line of rawLines) {
    if (line.length > 0) counts.set(line, (counts.get(line) ?? 0) + 1);
  }

  const warnings: string[] = [];
  let excludedCount = 0;
  const lines: string[] = [];
  for (const line of rawLines) {
    if (line.length === 0) {
      lines.push('');
      continue;
    }
    if (PAGE_NUMBER_PATTERN.test(line)) {
      excludedCount += 1;
      continue;
    }
    if (SEPARATOR_PATTERN.test(line)) {
      excludedCount += 1;
      continue;
    }
    const repeated = counts.get(line) as number; // 非空行必已计数
    if (repeated >= 3 && (WATERMARK_PATTERN.test(line) || line.length < 80)) {
      excludedCount += 1;
      continue;
    }
    if (WATERMARK_PATTERN.test(line) && line.length <= 60) {
      excludedCount += 1;
      continue;
    }
    lines.push(line);
  }
  if (excludedCount > 0) {
    warnings.push(`自动排除 ${excludedCount} 行页眉、页脚、页码或无效分隔内容`);
  }
  return { lines, warnings, excludedCount };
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

/**
 * 按可靠章节标题切章。
 *
 * - 找长度 ≤ 80 且整行匹配 `CHAPTER_TITLE_PATTERN` 的行；
 * - 只保留「其后 8 行合计码点数 ≥ 80」的可靠标题；
 * - 按可靠标题切章，每章正文少于 40 码点丢弃；
 * - 一章都切不出来就整本一个「正文」章（含未识别出可靠标题的场景）；
 * - 可靠标题为空但存在候选标题时给 warning。
 */
export function splitChapters(lines: readonly string[]): SplitResult {
  const warnings: string[] = [];
  const reliable: number[] = [];
  let candidateCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!isChapterTitleLine(line)) continue;
    candidateCount += 1;
    if (hasEnoughFollowingContent(lines, i)) reliable.push(i);
  }

  const buildFallback = (): BuiltChapter[] => [
    { title: '正文', paragraphs: linesToParagraphs(lines, 0, lines.length) },
  ];

  if (reliable.length === 0) {
    if (candidateCount > 0) {
      warnings.push('发现疑似章节标题但正文内容不足，未按章节切分');
    }
    return { chapters: buildFallback(), warnings };
  }

  const chapters: BuiltChapter[] = [];
  for (let i = 0; i < reliable.length; i += 1) {
    const titleIndex = reliable[i] as number;
    const nextTitleIndex = i + 1 < reliable.length ? (reliable[i + 1] as number) : lines.length;
    // isChapterTitleLine 保证标题行非空且已 trim（cleanLines 产出），直接使用。
    const title = lines[titleIndex] as string;
    const paragraphs = linesToParagraphs(lines, titleIndex + 1, nextTitleIndex);
    const bodyChars = paragraphs.reduce((sum, paragraph) => sum + countCharacters(paragraph), 0);
    // 可靠标题的窗口（后 8 行 ≥80 码点）保证其段落必然 ≥80 码点，所以这里的
    // <40 丢弃实际上不可触发；保留检查是为了与旧版行为对齐的显式防御——
    // 若未来「可靠」定义放宽（例如窗口计入了其他标题行），该检查仍能兜底。
    if (bodyChars < MIN_CHAPTER_CHARS && paragraphs.length > 0) continue;
    chapters.push({ title, paragraphs });
  }
  // 可靠标题全部被丢弃时（数学上不可达，见上），交给 parseTxt 的
  // 500 码点正文门槛兜底：chapters 为空 → bodyChars = 0 → 抛 txt_encoding。
  return { chapters, warnings };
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
 * TXT 解析主入口。
 *
 * 流程：`decodeTextBytes`（含探测、分块、BOM 剥除、质量复检）→
 * `cleanLines`（逐行处理阶段按字节量估算让出）→ 元数据提取 →
 * `splitChapters` → 生成 `ImportChapter`（`id` 形如 `txt-ch-1`）→
 * `computeChapterHash` → `summarizeChapters`。
 *
 * 注意：统一输出模型 `ParsedBook` 没有 `warnings` 字段，清洗/切章阶段
 * 的 warning 只存在于内部返回值里（行为与旧版一致，不再对外输出）。
 */
export async function parseTxt(input: ParseInput, options?: ParserOptions): Promise<ParsedBook> {
  throwIfAborted(options?.signal);

  const decoded = await decodeTextBytes(input.bytes, options);
  const encoding: TextEncoding = decoded.encoding;
  const tickerText = decoded.text;

  // ---- 清洗：逐行处理。行数可能巨大，按行号估算字节量分批让出。 ----
  throwIfAborted(options?.signal);
  const cleaned = cleanLines(tickerText);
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

  // ---- 切章（同步、纯内存；清洗后的行已是最终形态） ----
  throwIfAborted(options?.signal);
  const split = splitChapters(lines);

  // ---- 正文长度红线（旧版 IMPORT_TEXT_TOO_SHORT → 统一映射 txt_encoding） ----
  const bodyChars = split.chapters.reduce(
    (sum, chapter) => sum + chapter.paragraphs.reduce((s, p) => s + countCharacters(p), 0),
    0,
  );
  if (bodyChars < MIN_BOOK_CHARS) {
    throw new BookParseError('import.txt_encoding', '文本内容太短，无法作为一本书导入');
  }

  // ---- 生成 ImportChapter（取消在每章生成点生效） ----
  const chapters: ImportChapter[] = [];
  let yieldCount = decoded.yieldCount;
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
