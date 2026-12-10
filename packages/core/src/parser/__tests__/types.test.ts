/**
 * 解析层共享契约的回归测试（VAN-227 / VAN-228 公共基础）。
 *
 * 只测 `types.ts` 里手写逻辑的分支：
 * - 取消 → `import.cancelled` 且 `name === 'AbortError'`；
 * - `createParseTicker` 的无效粒度回退、`yieldCount` 累加、`onProgress` 上报；
 * - `yieldToEventLoop` 在宿主没有 `setTimeout` 时的微任务退化路径；
 * - `countCharacters` 的代理对合并与「高代理位在末尾」的兜底；
 * - `summarizeChapters` 的统计口径；`assertImportSize` 的 25MB 红线。
 *
 * 这里有意用 `vi.stubGlobal` 临时摘掉 `setTimeout`，因此每个用例后都必须
 * `vi.unstubAllGlobals()`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BookParseError,
  MAX_IMPORT_BYTES,
  MAX_EPUB_COMPRESSION_RATIO,
  MAX_EPUB_ENTRIES,
  MAX_EPUB_ENTRY_BYTES,
  MAX_EPUB_UNCOMPRESSED_BYTES,
  YIELD_CHUNK_BYTES,
  assertImportSize,
  countCharacters,
  createParseTicker,
  summarizeChapters,
  throwIfAborted,
  yieldToEventLoop,
  type ImportChapter,
} from '../index';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('安全阈值常量', () => {
  it('25MB / 5000 条目 / 20MB 单条 / 100MB 总解压 / 压缩比 100 / 64KB 让出', () => {
    expect(MAX_IMPORT_BYTES).toBe(25 * 1024 * 1024);
    expect(MAX_EPUB_ENTRIES).toBe(5000);
    expect(MAX_EPUB_ENTRY_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_EPUB_UNCOMPRESSED_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_EPUB_COMPRESSION_RATIO).toBe(100);
    expect(YIELD_CHUNK_BYTES).toBe(64 * 1024);
  });
});

describe('BookParseError', () => {
  it('缺省 message 取文案总表，name 为 BookParseError', () => {
    const error = new BookParseError('import.archive_guard');
    expect(error.name).toBe('BookParseError');
    expect(error.code).toBe('import.archive_guard');
    expect(error.message.length).toBeGreaterThan(0);
  });

  it('取消错误 name 固定为 AbortError，便于通用捕获', () => {
    const error = new BookParseError('import.cancelled');
    expect(error.name).toBe('AbortError');
    expect(error.code).toBe('import.cancelled');
  });

  it('自定义 message 与 cause 会保留', () => {
    const cause = new Error('底层原因');
    const error = new BookParseError('import.file_too_large', '自定义说明', { cause });
    expect(error.message).toBe('自定义说明');
    expect(error.cause).toBe(cause);
  });
});

describe('throwIfAborted', () => {
  it('没有 signal 时不做任何事', () => {
    expect(() => throwIfAborted(undefined)).not.toThrow();
  });

  it('signal 未取消时不做任何事', () => {
    expect(() => throwIfAborted({ aborted: false })).not.toThrow();
  });

  it('signal 已取消时抛 import.cancelled / AbortError', () => {
    try {
      throwIfAborted({ aborted: true });
      throw new Error('应当抛错');
    } catch (error) {
      expect(error).toBeInstanceOf(BookParseError);
      expect((error as BookParseError).code).toBe('import.cancelled');
      expect((error as Error).name).toBe('AbortError');
    }
  });
});

describe('yieldToEventLoop', () => {
  it('正常宿主走 setTimeout(0)', async () => {
    const schedule = vi.fn((callback: () => void, _delay?: number) => {
      callback();
      return 0;
    });
    vi.stubGlobal('setTimeout', schedule);
    await yieldToEventLoop();
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule.mock.calls[0]?.[1]).toBe(0);
  });

  it('宿主没有 setTimeout 时退化成微任务，不会死等', async () => {
    vi.stubGlobal('setTimeout', undefined);
    await expect(yieldToEventLoop()).resolves.toBeUndefined();
  });
});

describe('createParseTicker', () => {
  it('默认粒度是 64KB，且不传选项也能创建', () => {
    const ticker = createParseTicker();
    expect(ticker.chunkBytes).toBe(YIELD_CHUNK_BYTES);
    expect(ticker.yieldCount).toBe(0);
  });

  it('合法覆写生效', () => {
    expect(createParseTicker({ yieldChunkBytes: 1024 }).chunkBytes).toBe(1024);
  });

  it('非正整数 / 非安全整数的覆写回退到默认 64KB', () => {
    expect(createParseTicker({ yieldChunkBytes: 0 }).chunkBytes).toBe(YIELD_CHUNK_BYTES);
    expect(createParseTicker({ yieldChunkBytes: -1 }).chunkBytes).toBe(YIELD_CHUNK_BYTES);
    expect(createParseTicker({ yieldChunkBytes: 1.5 }).chunkBytes).toBe(YIELD_CHUNK_BYTES);
    expect(createParseTicker({ yieldChunkBytes: Number.MAX_SAFE_INTEGER + 2 }).chunkBytes).toBe(
      YIELD_CHUNK_BYTES,
    );
  });

  it('yieldNow 累加 yieldCount 并上报进度', async () => {
    const progress: Array<{ processedBytes: number; totalBytes: number }> = [];
    const ticker = createParseTicker({
      onProgress: (value) => progress.push({ ...value }),
    });
    await ticker.yieldNow(100, 400);
    await ticker.yieldNow(200, 400);
    expect(ticker.yieldCount).toBe(2);
    expect(progress).toEqual([
      { processedBytes: 100, totalBytes: 400 },
      { processedBytes: 200, totalBytes: 400 },
    ]);
  });

  it('progress 只上报不让出', () => {
    const progress: number[] = [];
    const ticker = createParseTicker({ onProgress: (value) => progress.push(value.processedBytes) });
    ticker.progress(64, 128);
    expect(progress).toEqual([64]);
    expect(ticker.yieldCount).toBe(0);
  });

  it('让出前已取消：直接抛 import.cancelled 且不计让出次数', async () => {
    const ticker = createParseTicker({ signal: { aborted: true } });
    await expect(ticker.yieldNow(1, 2)).rejects.toMatchObject({
      code: 'import.cancelled',
      name: 'AbortError',
    });
    expect(ticker.yieldCount).toBe(0);
  });

  it('让出期间取消（第二次检查）也能被捕获，且 yieldCount 已累加', async () => {
    const signal = { aborted: false };
    // 让出用的是 setTimeout(0)：把取消安排在下一个宏任务，正好落在 await 之后。
    const schedule = (callback: () => void) => {
      signal.aborted = true;
      callback();
      return 0;
    };
    vi.stubGlobal('setTimeout', schedule);
    const ticker = createParseTicker({ signal });
    await expect(ticker.yieldNow(1, 2)).rejects.toMatchObject({ code: 'import.cancelled' });
    expect(ticker.yieldCount).toBe(1);
  });
});

describe('countCharacters', () => {
  it('代理对算 1 个字符', () => {
    expect(countCharacters('a\u{1F600}b')).toBe(3);
    expect(countCharacters('\u{20000}\u{20001}')).toBe(2);
  });

  it('落在末尾的孤立高代理位按 1 个字符计', () => {
    expect(countCharacters('\uD83D')).toBe(1);
    expect(countCharacters('a\uD83D')).toBe(2);
  });

  it('高代理位之后不是低代理位时不合并', () => {
    expect(countCharacters('\uD83Da')).toBe(2);
    expect(countCharacters('\uD83D\uD83D')).toBe(2);
  });

  it('空串是 0', () => {
    expect(countCharacters('')).toBe(0);
  });
});

describe('summarizeChapters', () => {
  it('汇总章节数、段落数与码点总数', () => {
    const chapters: ImportChapter[] = [
      { id: 'c1', index: 0, title: '第一章', paragraphs: ['你好', '世界'], contentHash: 'h1' },
      { id: 'c2', index: 1, title: '第二章', paragraphs: ['\u{1F600}'], contentHash: 'h2' },
    ];
    expect(summarizeChapters(chapters, 7)).toEqual({
      chapterCount: 2,
      paragraphCount: 3,
      totalCharacters: 5,
      yieldCount: 7,
    });
  });

  it('空章节列表给出全零统计', () => {
    expect(summarizeChapters([], 0)).toEqual({
      chapterCount: 0,
      paragraphCount: 0,
      totalCharacters: 0,
      yieldCount: 0,
    });
  });
});

describe('assertImportSize', () => {
  it('恰好 25MB 放行', () => {
    expect(() => assertImportSize(new Uint8Array(MAX_IMPORT_BYTES))).not.toThrow();
  });

  it('25MB + 1 抛 import.file_too_large 并带上具体字节数', () => {
    expect(() => assertImportSize(new Uint8Array(MAX_IMPORT_BYTES + 1))).toThrowError(
      /超过/,
    );
    try {
      assertImportSize(new Uint8Array(MAX_IMPORT_BYTES + 1));
    } catch (error) {
      expect((error as BookParseError).code).toBe('import.file_too_large');
    }
  });
});
