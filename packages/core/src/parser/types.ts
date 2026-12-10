/**
 * 导入解析层的共享契约（VAN-227 / VAN-228）。
 *
 * 这里只放「两端都对」的东西：
 * - 统一输出模型 `ParsedBook` / `ImportChapter` / `ImportStats`；
 * - 统一错误 `BookParseError`，`code` 直接复用 `@glint/core/copy` 的 `ErrorCode`；
 * - 安全阈值常量（严格对齐旧版 `options.ts` 与移动端 25MB 红线）；
 * - 平台无关的取消信号 `ParserAbortSignal`；
 * - 异步让出主线程的 `ParseTicker`（64KB 默认粒度，可覆写以便测试边界）。
 *
 * 平台红线：不得出现 `node:*` / `Buffer` / `process` / 原生 `TextDecoder`，
 * 必须同时兼容 Hermes、Cloudflare Workers 与 Node。
 */

import { ERROR_COPY_MAP } from '../copy';
import type { ErrorCode } from '../copy';

// ---------------------------------------------------------------------------
// 安全阈值常量
// ---------------------------------------------------------------------------

/** 单本导入文件体积上限：25 MB（移动端红线）。 */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/** EPUB ZIP 条目数上限：5000（刻意不是 500，别改小）。 */
export const MAX_EPUB_ENTRIES = 5000;

/** 单个 EPUB 条目解压后上限：20 MB。 */
export const MAX_EPUB_ENTRY_BYTES = 20 * 1024 * 1024;

/** 整本 EPUB 解压后总上限：100 MB。 */
export const MAX_EPUB_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

/** 单条目（以及整包）真实压缩比上限：100 倍。 */
export const MAX_EPUB_COMPRESSION_RATIO = 100;

/** 默认异步让出粒度：64 KB。 */
export const YIELD_CHUNK_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------
// 统一错误
// ---------------------------------------------------------------------------

/** 构造 `BookParseError` 时可选的底层 cause。 */
export interface BookParseErrorOptions {
  readonly cause?: unknown;
}

/**
 * 解析层唯一错误类型。
 *
 * - `code` 是 `@glint/core/copy` 既有错误码，UI 可直接查文案；
 * - 取消统一抛 `import.cancelled`，并把 `name` 设为 `'AbortError'`，
 *   方便上层用通用的 `err.name === 'AbortError'` 捕获；
 * - `message` 缺省取文案总表的用户可读消息，调用方只在需要补充
 *   技术上下文（例如具体超限数字）时传入。
 */
export class BookParseError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message?: string, options?: BookParseErrorOptions) {
    super(message ?? ERROR_COPY_MAP[code].message, options);
    this.name = code === 'import.cancelled' ? 'AbortError' : 'BookParseError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 取消信号与异步让出
// ---------------------------------------------------------------------------

/**
 * 平台无关的取消信号：结构上兼容 DOM / Node 的 `AbortSignal`。
 * 只读 `aborted`，不依赖任何宿主全局类型。
 */
export interface ParserAbortSignal {
  readonly aborted: boolean;
  readonly reason?: unknown;
}

/** 进度回调载荷。 */
export interface ParseProgress {
  /** 已处理字节数，可能小于 `totalBytes`。 */
  readonly processedBytes: number;
  /** 总字节数；未知时为 0。 */
  readonly totalBytes: number;
}

/** 解析器可选项。 */
export interface ParserOptions {
  /** 取消信号；`aborted === true` 时立即抛 `import.cancelled`。 */
  readonly signal?: ParserAbortSignal;
  /** 进度回调；在每次让出前调用。 */
  readonly onProgress?: (progress: ParseProgress) => void;
  /** 覆写 64KB 让出粒度，仅用于测试边界或更细的进度。 */
  readonly yieldChunkBytes?: number;
}

/** 解析入口的统一输入。 */
export interface ParseInput {
  readonly bytes: Uint8Array;
  /** 原始文件名，用于兜底标题（`我的书.txt` -> `我的书`）。 */
  readonly fileName?: string;
}

interface GlobalWithTimer {
  setTimeout?: (callback: () => void, milliseconds?: number) => unknown;
}

const GLOBAL_SCOPE = globalThis as unknown as GlobalWithTimer;

/**
 * 让出主线程一次。
 *
 * 优先 `setTimeout(0)`：在 Hermes / Workers / Node 上都存在；
 * 极端宿主没有定时器时退化成微任务，保证不会死等。
 */
export function yieldToEventLoop(): Promise<void> {
  const schedule = GLOBAL_SCOPE.setTimeout;
  if (typeof schedule !== 'function') return Promise.resolve();
  return new Promise<void>((resolve) => {
    schedule(() => resolve(), 0);
  });
}

/** 取消检查：已取消则抛 `BookParseError('import.cancelled')`。 */
export function throwIfAborted(signal?: ParserAbortSignal): void {
  if (signal !== undefined && signal.aborted) {
    throw new BookParseError('import.cancelled');
  }
}

/**
 * 分块处理器统一的「进度 + 让出」计数器。
 *
 * 用法：每处理约 `chunkBytes` 字节调用一次 `yieldNow(processed, total)`。
 * `yieldNow` 会先检查取消、上报进度、累加 `yieldCount`，再异步让出并再次检查取消。
 */
export interface ParseTicker {
  /** 实际生效的让出粒度。 */
  readonly chunkBytes: number;
  /** 已让出次数（只增不减）。 */
  readonly yieldCount: number;
  /** 只上报进度，不让出；适合小块循环里的轻量进度。 */
  progress(processedBytes: number, totalBytes: number): void;
  /** 上报进度并让出主线程一次；已取消时抛 `import.cancelled`。 */
  yieldNow(processedBytes: number, totalBytes: number): Promise<void>;
  /**
   * 只让出主线程、不上报进度；已取消时抛 `import.cancelled`。
   *
   * 供「文本已解码完成、按字符量估算让出」的清洗 / 切章阶段使用：
   * 这些阶段没有有意义的字节进度，不能污染 `onProgress` 的「已处理字节数」。
   */
  yieldOnly(): Promise<void>;
}

/** 创建分块处理器计数器。 */
export function createParseTicker(options: ParserOptions = {}): ParseTicker {
  const requested = options.yieldChunkBytes ?? YIELD_CHUNK_BYTES;
  const chunkBytes =
    Number.isSafeInteger(requested) && requested > 0 ? requested : YIELD_CHUNK_BYTES;
  let yields = 0;

  const report = (processedBytes: number, totalBytes: number): void => {
    options.onProgress?.({ processedBytes, totalBytes });
  };

  return {
    get chunkBytes() {
      return chunkBytes;
    },
    get yieldCount() {
      return yields;
    },
    progress: report,
    async yieldNow(processedBytes: number, totalBytes: number): Promise<void> {
      throwIfAborted(options.signal);
      report(processedBytes, totalBytes);
      yields += 1;
      await yieldToEventLoop();
      throwIfAborted(options.signal);
    },
    async yieldOnly(): Promise<void> {
      throwIfAborted(options.signal);
      yields += 1;
      await yieldToEventLoop();
      throwIfAborted(options.signal);
    },
  };
}

// ---------------------------------------------------------------------------
// 统一输出模型
// ---------------------------------------------------------------------------

/** 一章的解析结果；`contentHash` 必须由 `computeChapterHash(title, paragraphs)` 生成。 */
export interface ImportChapter {
  readonly id: string;
  readonly index: number;
  readonly title: string;
  paragraphs: string[];
  contentHash: string;
}

/** 导入统计；`totalCharacters` 按 Unicode 码点计数。 */
export interface ImportStats {
  readonly chapterCount: number;
  readonly paragraphCount: number;
  readonly totalCharacters: number;
  readonly yieldCount: number;
}

/** EPUB / TXT 共用的解析产物。 */
export interface ParsedBook {
  readonly title: string;
  readonly author?: string;
  readonly sourceFormat: 'epub' | 'txt';
  /** 仅 TXT 有值，例如 `utf-8` / `gb18030` / `gbk` / `utf-16le`。 */
  readonly encoding?: string;
  readonly chapters: ImportChapter[];
  readonly stats: ImportStats;
}

// ---------------------------------------------------------------------------
// 统计辅助
// ---------------------------------------------------------------------------

/**
 * 按 Unicode 码点计数（代理对算 1 个字符）。
 * 纯 JS、O(n)、不分配额外数组，25MB 文本也不会爆内存。
 */
export function countCharacters(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

/** 汇总章节统计，保证 EPUB / TXT 的 `stats` 口径完全一致。 */
export function summarizeChapters(
  chapters: readonly ImportChapter[],
  yieldCount: number,
): ImportStats {
  let paragraphCount = 0;
  let totalCharacters = 0;
  for (const chapter of chapters) {
    paragraphCount += chapter.paragraphs.length;
    for (const paragraph of chapter.paragraphs) {
      totalCharacters += countCharacters(paragraph);
    }
  }
  return {
    chapterCount: chapters.length,
    paragraphCount,
    totalCharacters,
    yieldCount,
  };
}

/** 入口处的 25MB 红线检查。 */
export function assertImportSize(bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_IMPORT_BYTES) {
    throw new BookParseError(
      'import.file_too_large',
      `文件大小 ${bytes.byteLength} 字节，超过 ${MAX_IMPORT_BYTES} 字节上限`,
    );
  }
}
