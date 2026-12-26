/**
 * VAN-320 阶段 3A：`ChapterPageMeasurer` 纯函数、LRU 缓存与隐藏测量层守护单测。
 */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  StyleSheet: {
    create: <T>(styles: T): T => styles,
    hairlineWidth: 1,
  },
}));

vi.mock('../ReaderBodyText', () => ({
  ReaderBodyText: 'ReaderBodyText',
}));

import {
  CHAPTER_PAGINATION_CACHE_LIMIT,
  PAGED_FOOTER_HEIGHT,
  READER_BODY_PADDING_H,
  READER_LINE_HEIGHT_RATIO,
  READER_PARAGRAPH_GAP,
  clearChapterPaginationCache,
  convertTextLayoutLinesToMeasuredLines,
  getCachedChapterPages,
  getChapterPaginationCacheSize,
  resolvePagedHeaderHeight,
  resolvePagedTitleFontSize,
  resolvePagedTitleLineHeight,
  resolveReaderContentWidth,
  resolveReaderLineHeight,
  setCachedChapterPages,
  type MeasuredChapterPages,
  type TextLayoutLineLike,
} from '../ChapterPageMeasurer';
import { normalizeMeasuredLines } from '../reader-pagination';

/* ------------------------------------------------------------------ */
/* 常量与公式                                                          */
/* ------------------------------------------------------------------ */

describe('ChapterPageMeasurer：布局常量与纯工具', () => {
  it('常量与契约一致', () => {
    expect(READER_BODY_PADDING_H).toBe(22);
    expect(READER_LINE_HEIGHT_RATIO).toBe(1.68);
    expect(READER_PARAGRAPH_GAP).toBe(18);
    expect(PAGED_FOOTER_HEIGHT).toBe(32);
    expect(CHAPTER_PAGINATION_CACHE_LIMIT).toBe(8);
  });

  it('resolveReaderLineHeight = round(fontSize * 1.68)', () => {
    expect(resolveReaderLineHeight(17)).toBe(29);
    expect(resolveReaderLineHeight(16)).toBe(27);
    expect(resolveReaderLineHeight(20)).toBe(34);
  });

  it('resolveReaderContentWidth 扣除左右页边距且至少为 1', () => {
    expect(resolveReaderContentWidth(390)).toBe(346);
    expect(resolveReaderContentWidth(44)).toBe(1);
    expect(resolveReaderContentWidth(30)).toBe(1);
    expect(resolveReaderContentWidth(50)).toBe(6);
  });

  it('标题字号 / 行高 / 首页标题块高度口径', () => {
    expect(resolvePagedTitleFontSize(17)).toBe(22);
    expect(resolvePagedTitleLineHeight(17)).toBe(30);
    expect(resolvePagedHeaderHeight(17)).toBe(15 + 10 + 30 + 12 + 1);
    expect(resolvePagedTitleFontSize(16)).toBe(20);
    expect(resolvePagedTitleLineHeight(16)).toBe(27);
    expect(resolvePagedHeaderHeight(16)).toBe(65);
  });
});

/* ------------------------------------------------------------------ */
/* onTextLayout → MeasuredReaderLine                                   */
/* ------------------------------------------------------------------ */

function layoutLine(
  text: string,
  y: number,
  height = 20,
  width = 90,
): TextLayoutLineLike {
  return { text, y, width, height };
}

describe('convertTextLayoutLinesToMeasuredLines：UTF-16 对齐', () => {
  it('普通多行：字符偏移连续、top 相对首行归零、bottom = top + height', () => {
    const text = 'abcdef';
    const lines = convertTextLayoutLinesToMeasuredLines(3, text, [
      layoutLine('abc', 10, 20, 90),
      layoutLine('def', 30, 21, 88),
    ]);
    expect(lines).toEqual([
      { paragraphIndex: 3, charStart: 0, charEnd: 3, top: 0, bottom: 20, height: 20, width: 90 },
      { paragraphIndex: 3, charStart: 3, charEnd: 6, top: 20, bottom: 41, height: 21, width: 88 },
    ]);
    expect(lines.map((line) => text.slice(line.charStart, line.charEnd)).join('')).toBe(text);
  });

  it('emoji / 代理对按 UTF-16 code unit 推进，与 String.slice 一致', () => {
    const pair = '\uD83D\uDE00';
    const text = `${pair}a${pair}b`;
    expect(text.length).toBe(6);
    const lines = convertTextLayoutLinesToMeasuredLines(0, text, [
      layoutLine(`${pair}a`, 0),
      layoutLine(`${pair}b`, 20),
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ charStart: 0, charEnd: 3 });
    expect(lines[1]).toMatchObject({ charStart: 3, charEnd: 6 });
    expect(lines.map((line) => text.slice(line.charStart, line.charEnd)).join('')).toBe(text);
  });

  it('一行含多个代理对仍按文本长度推进', () => {
    const pair = '\uD83D\uDE00';
    const text = pair.repeat(3);
    const lines = convertTextLayoutLinesToMeasuredLines(0, text, [
      layoutLine(pair, 0),
      layoutLine(pair, 20),
      layoutLine(pair, 40),
    ]);
    expect(lines.map((line) => [line.charStart, line.charEnd])).toEqual([
      [0, 2],
      [2, 4],
      [4, 6],
    ]);
  });

  it('空段与空 lines 返回空数组', () => {
    expect(convertTextLayoutLinesToMeasuredLines(0, '', [layoutLine('x', 0)])).toEqual([]);
    expect(convertTextLayoutLinesToMeasuredLines(0, 'abc', [])).toEqual([]);
  });

  it('缺 text / 空 text 的行跳过且不推进游标', () => {
    const text = 'abcdef';
    const lines = convertTextLayoutLinesToMeasuredLines(0, text, [
      { y: 0, width: 90, height: 20 },
      layoutLine('', 0),
      layoutLine('abc', 0),
      layoutLine('def', 20),
    ]);
    expect(lines.map((line) => [line.charStart, line.charEnd])).toEqual([
      [0, 3],
      [3, 6],
    ]);
  });

  it('越界字符区间钳制到 paragraphText.length，后续行忽略', () => {
    const lines = convertTextLayoutLinesToMeasuredLines(0, 'abc', [
      layoutLine('ab', 0),
      layoutLine('cdef', 20),
      layoutLine('gh', 40),
    ]);
    expect(lines.map((line) => [line.charStart, line.charEnd])).toEqual([
      [0, 2],
      [2, 3],
    ]);
  });

  it('单行文本超过整段长度时钳制', () => {
    const lines = convertTextLayoutLinesToMeasuredLines(0, 'abc', [layoutLine('abcdef', 0)]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ charStart: 0, charEnd: 3 });
  });

  it('非法高度 / 宽度回落 0，仍保证 bottom = top + height', () => {
    const lines = convertTextLayoutLinesToMeasuredLines(0, 'ab', [
      { text: 'ab', y: Number.NaN, width: Number.NaN, height: -5 },
    ]);
    expect(lines).toHaveLength(1);
    const first = lines[0];
    expect(first).toMatchObject({ height: 0, width: 0, top: 0, bottom: 0 });
  });
});

/* ------------------------------------------------------------------ */
/* 与 normalizeMeasuredLines 协同                                       */
/* ------------------------------------------------------------------ */

function convertParagraphsToLayoutLines(
  paragraphs: readonly string[],
  charsPerLayoutLine: number,
): ReturnType<typeof convertTextLayoutLinesToMeasuredLines> {
  const all = [];
  for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
    const text = paragraphs[paragraphIndex] ?? '';
    const layoutLines: TextLayoutLineLike[] = [];
    let cursor = 0;
    let y = 0;
    while (cursor < text.length) {
      const charEnd = Math.min(text.length, cursor + charsPerLayoutLine);
      layoutLines.push({ text: text.slice(cursor, charEnd), y, width: 100, height: 24 });
      y += 24;
      cursor = charEnd;
    }
    all.push(...convertTextLayoutLinesToMeasuredLines(paragraphIndex, text, layoutLines));
  }
  return all;
}

describe('convertTextLayoutLinesToMeasuredLines + normalizeMeasuredLines：零丢字零重字', () => {
  it('含 emoji 的多段文本经归一化后逐段还原一致', () => {
    const pair = '\uD83D\uDE00';
    const paragraphs = [`第一段${pair}含代理对`, '', `第二段${pair}${pair}更长一点的文字`, '短'];
    const converted = convertParagraphsToLayoutLines(paragraphs, 4);
    const normalized = normalizeMeasuredLines(paragraphs, converted);
    for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
      const original = paragraphs[paragraphIndex] ?? '';
      if (original.length === 0) {
        expect(normalized.filter((line) => line.paragraphIndex === paragraphIndex)).toHaveLength(0);
        continue;
      }
      const joined = normalized
        .filter((line) => line.paragraphIndex === paragraphIndex)
        .map((line) => original.slice(line.charStart, line.charEnd))
        .join('');
      expect(joined).toBe(original);
      const paragraphLines = normalized.filter((line) => line.paragraphIndex === paragraphIndex);
      for (let index = 1; index < paragraphLines.length; index += 1) {
        expect(paragraphLines[index]?.charStart).toBe(paragraphLines[index - 1]?.charEnd);
      }
    }
  });

  it('实测行丢尾时 normalizeMeasuredLines 补齐剩余原串', () => {
    const text = 'abcdefgh';
    const converted = convertTextLayoutLinesToMeasuredLines(0, text, [layoutLine('abcd', 0)]);
    const normalized = normalizeMeasuredLines([text], converted);
    expect(normalized).toHaveLength(2);
    const joined = normalized.map((line) => text.slice(line.charStart, line.charEnd)).join('');
    expect(joined).toBe(text);
    expect(normalized[1]).toMatchObject({ charStart: 4, charEnd: 8, top: 20, bottom: 40 });
  });
});

/* ------------------------------------------------------------------ */
/* 整章分页 LRU 缓存                                                   */
/* ------------------------------------------------------------------ */

function makeResult(key: string): MeasuredChapterPages {
  return {
    chapterId: `chapter-${key}`,
    contentHash: `hash-${key}`,
    pages: [{ pageIndex: 0, hasHeader: true, slices: [] }],
    normalizedLines: [],
    cacheKey: key,
    complete: true,
  };
}

describe('整章分页 LRU 缓存', () => {
  beforeEach(() => {
    clearChapterPaginationCache();
  });

  it('未命中返回 null，写入后可命中同一对象', () => {
    expect(getCachedChapterPages('missing')).toBeNull();
    const result = makeResult('a');
    setCachedChapterPages('a', result);
    expect(getCachedChapterPages('a')).toBe(result);
    expect(getChapterPaginationCacheSize()).toBe(1);
  });

  it('上限 8 章：第 9 章写入淘汰最久未使用项', () => {
    for (let index = 0; index < 8; index += 1) {
      setCachedChapterPages(`k${index}`, makeResult(`k${index}`));
    }
    expect(getChapterPaginationCacheSize()).toBe(8);
    setCachedChapterPages('k8', makeResult('k8'));
    expect(getChapterPaginationCacheSize()).toBe(8);
    expect(getCachedChapterPages('k0')).toBeNull();
    expect(getCachedChapterPages('k8')).not.toBeNull();
  });

  it('读取命中刷新 LRU 顺序：最近读取项不被优先淘汰', () => {
    for (const key of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
      setCachedChapterPages(key, makeResult(key));
    }
    // 读取 a 后 a 变为最新：旧顺序 [b,c,d,e,f,g,h,a]。
    expect(getCachedChapterPages('a')).not.toBeNull();
    setCachedChapterPages('i', makeResult('i'));
    expect(getCachedChapterPages('b')).toBeNull();
    expect(getCachedChapterPages('a')).not.toBeNull();
    expect(getChapterPaginationCacheSize()).toBe(8);
  });

  it('重复写入同一键刷新其位置，不增加条目数', () => {
    for (const key of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
      setCachedChapterPages(key, makeResult(key));
    }
    setCachedChapterPages('a', makeResult('a'));
    setCachedChapterPages('i', makeResult('i'));
    expect(getCachedChapterPages('b')).toBeNull();
    expect(getCachedChapterPages('a')).not.toBeNull();
    expect(getChapterPaginationCacheSize()).toBe(8);
  });

  it('clearChapterPaginationCache 清空全部缓存', () => {
    setCachedChapterPages('a', makeResult('a'));
    setCachedChapterPages('b', makeResult('b'));
    clearChapterPaginationCache();
    expect(getChapterPaginationCacheSize()).toBe(0);
    expect(getCachedChapterPages('a')).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* 隐藏测量层源码守护                                                  */
/* ------------------------------------------------------------------ */

describe('ChapterPageMeasurer：隐藏测量层源码守护', () => {
  const source = readFileSync(new URL('../ChapterPageMeasurer.tsx', import.meta.url), 'utf8');

  it('隐藏层 position absolute + opacity 0 + pointerEvents none，且绝不 display none', () => {
    const layerStyle = source.slice(source.indexOf('measureLayer: {'));
    expect(layerStyle).toMatch(/position:\s*'absolute'/);
    expect(layerStyle).toMatch(/opacity:\s*0/);
    expect(layerStyle).toMatch(/pointerEvents:\s*'none'/);
    expect(layerStyle).not.toMatch(/display:\s*'none'/);
    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    expect(codeOnly).not.toMatch(/display:\s*'none'/);
    expect(source).toMatch(/style=\{\[styles\.measureLayer, \{ width: contentWidth \}\]\}/);
  });

  it('使用与正文一致的 ReaderBodyText 与精确正文宽', () => {
    expect(source).toMatch(/<ReaderBodyText[\s\S]*?family=\{fontFamily\}[\s\S]*?maxFontSizeMultiplier=\{0\}/);
    expect(source).toMatch(/style=\{\{ width: contentWidth, fontSize, lineHeight \}\}/);
  });

  it('优先测量锚点窗口（±2）并按小批次让出主线程；清理定时器', () => {
    expect(source).toMatch(/const MEASURE_PRIORITY_RADIUS = 2;/);
    expect(source).toMatch(/const MEASURE_BATCH_SIZE = 3;/);
    expect(source).toMatch(/setTimeout\(/);
    expect(source).toMatch(/clearTimeout\(/);
    expect(source).toMatch(/complete:\s*false/);
    expect(source).toMatch(/complete:\s*true|buildMeasuredChapterPages\(session\.params, session\.measured, true\)/);
  });
});
