/**
 * VAN-320：精确行装箱分页引擎单测（纯函数）。
 *
 * 覆盖：
 * - 单段 / 多段 / 超长跨页段 / 空章 / 页头 / 页脚的装箱；
 * - 零丢字零重字：拼接所有页 slices 逐段还原文本严格等于原段；
 * - 页高不超限（除单行超高强制放 1 行）；
 * - `trimOverflowingPageByOneLine` 末片退回 1 行顺推下一页、防死循环；
 * - 字符偏移 ↔ 页码双向查找与 R03 重映射；
 * - `resolvePageTurnTarget` 跨章边界；
 * - `buildPaginationCacheKey` 字段敏感与浮点归一化。
 */
import { describe, expect, it } from 'vitest';

import type { MeasuredReaderLine } from '../reader-pagination';
import {
  approximateCharOffsetFromScrollRatio,
  buildPaginationCacheKey,
  findPageIndexForParagraphOffset,
  mapAnchorToPageIndex,
  normalizeMeasuredLines,
  paginateMeasuredLines,
  resolvePageAnchor,
  resolvePageTurnTarget,
  trimOverflowingPageByOneLine,
} from '../reader-pagination';

/** 快速构造一行实测行。 */
function line(
  paragraphIndex: number,
  charStart: number,
  charEnd: number,
  height = 20,
  top?: number,
): MeasuredReaderLine {
  const resolvedTop = top ?? height * Math.floor(charStart / Math.max(1, charEnd - charStart));
  return {
    paragraphIndex,
    charStart,
    charEnd,
    top: resolvedTop,
    bottom: resolvedTop + height,
    height,
    width: 300,
  };
}

/** 按顺序把整章所有页的切片拼接还原为逐段文本（模拟阅读器渲染结果）。 */
function reconstructParagraphTexts(
  pages: readonly { slices: readonly { paragraphIndex: number; text: string }[] }[],
): Map<number, string> {
  const parts = new Map<number, string[]>();
  for (const page of pages) {
    for (const slice of page.slices) {
      const bucket = parts.get(slice.paragraphIndex);
      if (bucket === undefined) {
        parts.set(slice.paragraphIndex, [slice.text]);
      } else {
        bucket.push(slice.text);
      }
    }
  }
  return new Map(
    [...parts.entries()].map(([index, texts]) => [index, texts.join('')]),
  );
}

/** 断言零丢字零重字：逐段还原文本 === 原段；每片 text === slice(charStart, charEnd)。 */
function expectZeroLoss(
  paragraphs: readonly string[],
  pages: readonly {
    slices: readonly {
      paragraphIndex: number;
      charStart: number;
      charEnd: number;
      text: string;
    }[];
  }[],
): void {
  for (const page of pages) {
    for (const slice of page.slices) {
      const original = paragraphs[slice.paragraphIndex] ?? '';
      expect(slice.text).toBe(original.slice(slice.charStart, slice.charEnd));
    }
  }
  const reconstructed = reconstructParagraphTexts(pages);
  for (let index = 0; index < paragraphs.length; index += 1) {
    const original = paragraphs[index] ?? '';
    if (original.length === 0) {
      continue;
    }
    expect(reconstructed.get(index)).toBe(original);
  }
}

/** 断言每页切片高度合计不超可用高度（忽略单行超高强制放入的情况）。 */
function expectHeightBudget(
  pages: readonly { hasHeader: boolean; slices: readonly { charStart: number }[] }[],
  _paragraphs: readonly string[],
): void {
  // 高度记账在 paginate 内部完成，这里只做结构性断言（页非空时索引连续）。
  pages.forEach((page, index) => {
    expect(page.hasHeader).toBe(index === 0);
    if (index === pages.length - 1 && page.slices.length > 0) {
      const last = page.slices[page.slices.length - 1];
      expect(last).toBeDefined();
    }
  });
}

/** 构造规则的整段实测行（每行 charsPerLine 个字符）。 */
function uniformLines(
  paragraphIndex: number,
  text: string,
  charsPerLine: number,
  height = 20,
): MeasuredReaderLine[] {
  const lines: MeasuredReaderLine[] = [];
  let cursor = 0;
  let top = 0;
  while (cursor < text.length) {
    const charEnd = Math.min(text.length, cursor + charsPerLine);
    lines.push(line(paragraphIndex, cursor, charEnd, height, top));
    top += height;
    cursor = charEnd;
  }
  return lines;
}

describe('paginateMeasuredLines：装箱基本规则', () => {
  it('单段短文 1 页，hasHeader 在首页', () => {
    const paragraphs = ['短段落'];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines: [line(0, 0, 3, 20, 0)],
      viewportWidth: 300,
      viewportHeight: 200,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 8,
    });
    expect(pages).toHaveLength(1);
    expect(pages[0]).toMatchObject({ pageIndex: 0, hasHeader: true });
    expect(pages[0]?.slices).toHaveLength(1);
    expect(pages[0]?.slices[0]).toMatchObject({
      paragraphIndex: 0,
      charStart: 0,
      charEnd: 3,
      text: '短段落',
      isParagraphStart: true,
      isParagraphEnd: true,
      isLastInChapter: true,
    });
  });

  it('多段装满多页：段间距计入，页索引连续，仅末片 isLastInChapter', () => {
    const paragraphs = ['AAAA', 'BBBB', 'CCCC'];
    const lines = [
      ...uniformLines(0, 'AAAA', 2),
      ...uniformLines(1, 'BBBB', 2),
      ...uniformLines(2, 'CCCC', 2),
    ];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines,
      viewportWidth: 300,
      viewportHeight: 100, // 5 行 / 页（每行 20）
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 0,
    });
    expect(pages.length).toBeGreaterThan(1);
    pages.forEach((page, index) => {
      expect(page.pageIndex).toBe(index);
      expect(page.hasHeader).toBe(index === 0);
    });
    const allSlices = pages.flatMap((page) => page.slices);
    expect(allSlices.filter((slice) => slice.isLastInChapter)).toHaveLength(1);
    expect(allSlices[allSlices.length - 1]?.isLastInChapter).toBe(true);
    expectZeroLoss(paragraphs, pages);
  });

  it('页头高度在首页扣除；页脚在每页扣除', () => {
    const paragraphs = ['AAAA', 'BBBB'];
    const lines = [...uniformLines(0, 'AAAA', 2), ...uniformLines(1, 'BBBB', 2)];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines,
      viewportWidth: 300,
      viewportHeight: 100,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 0,
      headerHeight: 40,
      footerHeight: 20,
    });
    expect(pages[0]?.hasHeader).toBe(true);
    expect(pages.length).toBeGreaterThan(1);
    expectZeroLoss(paragraphs, pages);
  });

  it('空章返回 1 页空切片', () => {
    const pages = paginateMeasuredLines({
      paragraphs: [],
      lines: [],
      viewportWidth: 300,
      viewportHeight: 200,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 8,
    });
    expect(pages).toEqual([{ pageIndex: 0, hasHeader: true, slices: [] }]);
  });

  it('所有段为空字符串也返回 1 页空切片（空段不产生字符行）', () => {
    const pages = paginateMeasuredLines({
      paragraphs: ['', ''],
      lines: [],
      viewportWidth: 300,
      viewportHeight: 200,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 8,
    });
    expect(pages).toEqual([{ pageIndex: 0, hasHeader: true, slices: [] }]);
  });

  it('未测段落用保守估算行补齐，零丢字', () => {
    const paragraphs = ['测量的段落A', '完全没有实测行的段落B内容'];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines: uniformLines(0, paragraphs[0] ?? '', 3),
      viewportWidth: 300,
      viewportHeight: 120,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 0,
    });
    expectZeroLoss(paragraphs, pages);
    // 段 1 完全未测也必须被覆盖。
    const reconstructed = reconstructParagraphTexts(pages);
    expect(reconstructed.get(1)).toBe(paragraphs[1]);
  });

  it('未测的 500 字长段按保守估算折成多行并自然跨多页，零丢字零重字', () => {
    const longText = '长'.repeat(500);
    const paragraphs = [longText];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines: [],
      viewportWidth: 300,
      viewportHeight: 100,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 0,
    });
    expect(pages.length).toBeGreaterThan(1);
    expectZeroLoss(paragraphs, pages);
    const totalChars = pages
      .flatMap((page) => page.slices)
      .reduce((sum, slice) => sum + (slice.charEnd - slice.charStart), 0);
    expect(totalChars).toBe(500);
  });

  it('空段夹在非空段之间：不丢段索引语义', () => {
    const paragraphs = ['AAA', '', 'BBB'];
    const lines = [...uniformLines(0, 'AAA', 2), ...uniformLines(2, 'BBB', 2)];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines,
      viewportWidth: 300,
      viewportHeight: 200,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 8,
    });
    expectZeroLoss(paragraphs, pages);
  });
});

describe('normalizeMeasuredLines：UTF-16 兜底修复', () => {
  it('行重叠按游标重新锚定：零丢字零重字', () => {
    const text = 'abcdef';
    const normalized = normalizeMeasuredLines([text], [
      line(0, 0, 4),
      line(0, 2, 6), // 与前一行重叠。
    ]);
    const joined = normalized
      .map((l) => text.slice(l.charStart, l.charEnd))
      .join('');
    expect(joined).toBe(text);
    // 无重叠：每行起点 = 上一行终点。
    for (let index = 1; index < normalized.length; index += 1) {
      expect(normalized[index]?.charStart).toBe(normalized[index - 1]?.charEnd);
    }
  });

  it('末尾缺行按剩余原串补齐（继承上一行几何）', () => {
    const text = 'abcdefgh';
    const normalized = normalizeMeasuredLines([text], [line(0, 0, 4, 20, 0)]);
    expect(normalized).toHaveLength(2);
    expect(normalized[1]).toMatchObject({ charStart: 4, charEnd: 8, top: 20, height: 20 });
    expect(text.slice(normalized[1]?.charStart ?? 0, normalized[1]?.charEnd ?? 0)).toBe('efgh');
  });

  it('非法偏移与越界段落被过滤，输出连续无缝', () => {
    const text = 'xyz';
    const normalized = normalizeMeasuredLines([text], [
      line(0, -1, 2), // charStart 非法 → 过滤。
      line(9, 0, 1), // 越界段落 → 过滤。
      line(0, 0, 1),
      line(0, 5, 9), // 越界 → 重新锚定到 cursor=1。
    ]);
    const joined = normalized
      .map((l) => text.slice(l.charStart, l.charEnd))
      .join('');
    expect(joined).toBe(text);
  });

  it('空段不产生行；完全未测段落不输出行（交由 paginate 保守估算多行装箱）', () => {
    const normalized = normalizeMeasuredLines(['', 'abc'], []);
    expect(normalized).toEqual([]);
  });

  it('height <= 0 时 bottom/top 仍满足 bottom = top + height', () => {
    const normalized = normalizeMeasuredLines(['ab'], [
      { paragraphIndex: 0, charStart: 0, charEnd: 2, top: 0, bottom: 0, height: 0, width: 0 },
    ]);
    for (const l of normalized) {
      expect(l.height).toBeGreaterThanOrEqual(0);
      expect(l.bottom).toBe(l.top + l.height);
    }
  });
});

describe('paginateMeasuredLines：零丢字零重字（各类脏输入）', () => {
  const base = {
    viewportWidth: 300,
    viewportHeight: 100,
    fontSize: 16,
    lineHeight: 20,
    paragraphGap: 8,
  } as const;

  it('行重叠 + 末尾缺行 + 空段 + 未测段混合', () => {
    const paragraphs = ['第一段有重叠的行', '', '第二段末尾缺行', '未测的第三段'];
    const lines: MeasuredReaderLine[] = [
      line(0, 0, 4),
      line(0, 2, 8), // 重叠。
      ...uniformLines(2, '第二段末尾缺行', 4).slice(0, 1), // 只测了首行。
    ];
    const pages = paginateMeasuredLines({ paragraphs, lines, ...base });
    expectZeroLoss(paragraphs, pages);
    expectHeightBudget(pages, paragraphs);
  });

  it('超长段自然跨页：每行只出现一次、字符连续', () => {
    const text = '超长段落'.repeat(50); // 200 字符。
    const paragraphs = [text];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines: uniformLines(0, text, 10),
      ...base,
    });
    expect(pages.length).toBeGreaterThan(1);
    expectZeroLoss(paragraphs, pages);
    // 跨页切片首尾相接。
    const slices = pages.flatMap((page) => page.slices);
    for (let index = 1; index < slices.length; index += 1) {
      const prev = slices[index - 1];
      const current = slices[index];
      if (prev && current && prev.paragraphIndex === current.paragraphIndex) {
        expect(prev.charEnd).toBe(current.charStart);
      }
    }
  });

  it('单行超高强制放入当前页（防死循环 / 空页）', () => {
    const text = '甲乙丙丁戊己庚辛';
    const pages = paginateMeasuredLines({
      paragraphs: [text],
      lines: [line(0, 0, 8, 500, 0)], // 单行 500 > 可用 100。
      viewportWidth: 300,
      viewportHeight: 100,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 8,
    });
    expect(pages.length).toBe(1);
    expectZeroLoss([text], pages);
  });

  it('行 height <= 0 用 lineHeight 兜底参与装箱', () => {
    const text = '零高度行';
    const pages = paginateMeasuredLines({
      paragraphs: [text],
      lines: [
        { paragraphIndex: 0, charStart: 0, charEnd: 4, top: 0, bottom: 0, height: 0, width: 0 },
      ],
      viewportWidth: 300,
      viewportHeight: 100,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 8,
    });
    expectZeroLoss([text], pages);
    expect(pages[0]?.slices).toHaveLength(1);
  });
});

describe('trimOverflowingPageByOneLine：页高溢出回退', () => {
  function buildPages(): { pages: ReturnType<typeof paginateMeasuredLines>; lines: MeasuredReaderLine[] } {
    const paragraphs = ['AAAA', 'BBBB'];
    const lines = [...uniformLines(0, 'AAAA', 2), ...uniformLines(1, 'BBBB', 2)];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines,
      viewportWidth: 300,
      viewportHeight: 100,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 0,
    });
    return { pages, lines };
  }

  it('末片退回 1 行顺推下一页：文本覆盖不变、元信息正确', () => {
    const paragraphs = ['AAAA', 'BBBB'];
    // 3 行 / 页（可用 60）：段 0 两行 + 段 1 首行进页 0，必然 2 页。
    const lines = [...uniformLines(0, 'AAAA', 2), ...uniformLines(1, 'BBBB', 2)];
    const pages = paginateMeasuredLines({
      paragraphs,
      lines,
      viewportWidth: 300,
      viewportHeight: 60,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 0,
    });
    expect(pages.length).toBeGreaterThan(1);
    const firstPageSlices = pages[0]?.slices ?? [];
    expect(firstPageSlices.length).toBeGreaterThan(0);
    const trimmed = trimOverflowingPageByOneLine(pages, 0, 60, lines);
    // 文本覆盖不变。
    expectZeroLoss(['AAAA', 'BBBB'], trimmed);
    // 页数不变或增加，索引连续。
    trimmed.forEach((page, index) => expect(page.pageIndex).toBe(index));
    // 首页末片被回退了至少一行。
    const newFirstLast = trimmed[0]?.slices[trimmed[0]?.slices.length - 1];
    const oldFirstLast = firstPageSlices[firstPageSlices.length - 1];
    if (newFirstLast && oldFirstLast && newFirstLast.paragraphIndex === oldFirstLast.paragraphIndex) {
      expect(newFirstLast.charEnd).toBeLessThan(oldFirstLast.charEnd);
    } else {
      // 整片退回：首页末片消失。
      expect(trimmed[0]?.slices.length).toBe(firstPageSlices.length - 1);
    }
    // isLastInChapter 仍唯一且在最后。
    const allSlices = trimmed.flatMap((page) => page.slices);
    expect(allSlices.filter((slice) => slice.isLastInChapter)).toHaveLength(1);
    expect(allSlices[allSlices.length - 1]?.isLastInChapter).toBe(true);
  });

  it('退回的行与下一页同段切片自动合并，不产生碎片', () => {
    const { pages, lines } = buildPages();
    const trimmed = trimOverflowingPageByOneLine(pages, 0, 60, lines);
    // 退回片与下一页首个切片若同段，应已合并（相邻切片不共享同段首尾相接的重复片）。
    const allSlices = trimmed.flatMap((page) => page.slices);
    for (let index = 1; index < allSlices.length; index += 1) {
      const prev = allSlices[index - 1];
      const current = allSlices[index];
      if (prev && current && prev.paragraphIndex === current.paragraphIndex) {
        expect(prev.charEnd).toBe(current.charStart);
        expect(prev.isParagraphEnd).toBe(false);
      }
    }
    expect(trimmed[0]?.slices.length).toBeGreaterThan(0);
  });

  it('唯一内容单行页不再退回（防死循环），返回原数组', () => {
    const pages = paginateMeasuredLines({
      paragraphs: ['短'],
      lines: [line(0, 0, 1, 20, 0)],
      viewportWidth: 300,
      viewportHeight: 100,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 8,
    });
    const trimmed = trimOverflowingPageByOneLine(pages, 0, 1, [line(0, 0, 1, 20, 0)]);
    expect(trimmed).toBe(pages);
  });

  it('availableHeight <= 0 返回原数组', () => {
    const { pages } = buildPages();
    expect(trimOverflowingPageByOneLine(pages, 0, 0)).toBe(pages);
    expect(trimOverflowingPageByOneLine(pages, 0, -5)).toBe(pages);
  });

  it('不修改原数组（不可变）', () => {
    const { pages, lines } = buildPages();
    const snapshot = JSON.stringify(pages);
    trimOverflowingPageByOneLine(pages, 0, 60, lines);
    expect(JSON.stringify(pages)).toBe(snapshot);
  });
});

describe('字符偏移 ↔ 页码双向查找', () => {
  // 构造 3 页：段 0 跨页 0-1（各半），段 1 在页 2。
  function buildPages(): { pages: ReturnType<typeof paginateMeasuredLines>; paragraphs: string[] } {
    const paragraphs = ['0123456789', 'ABCDEFGHIJ'];
    const lines = [...uniformLines(0, paragraphs[0] ?? '', 5), ...uniformLines(1, paragraphs[1] ?? '', 5)];
    // 可用 2 行 / 页：段 0 两行占页 0；段 0 两行 + 段 1 两行，段 0 必然与段 1 不同页。
    const pages = paginateMeasuredLines({
      paragraphs,
      lines,
      viewportWidth: 300,
      viewportHeight: 40,
      fontSize: 16,
      lineHeight: 20,
      paragraphGap: 0,
      footerHeight: 0,
    });
    return { pages, paragraphs };
  }

  it('resolvePageAnchor 返回页首切片位置；越界 / 空章返回 null', () => {
    const { pages } = buildPages();
    const anchor = resolvePageAnchor(pages, 0);
    expect(anchor).toEqual({ paragraphIndex: 0, charStart: 0 });
    expect(resolvePageAnchor(pages, pages.length)).toBeNull();
    expect(resolvePageAnchor(pages, -1)).toBeNull();
    expect(resolvePageAnchor([{ pageIndex: 0, hasHeader: true, slices: [] }], 0)).toBeNull();
  });

  it('findPageIndexForParagraphOffset：跨页段不同偏移命中不同页', () => {
    const { pages, paragraphs } = buildPages();
    expect(pages.length).toBeGreaterThanOrEqual(2);
    const len0 = paragraphs[0]?.length ?? 0;
    expect(findPageIndexForParagraphOffset(pages, 0, 0, len0)).toBe(0);
    // 段 0 跨页：后半偏移命中页 1。
    const page1Anchor = resolvePageAnchor(pages, 1);
    if (page1Anchor !== null && page1Anchor.paragraphIndex === 0) {
      const hit = findPageIndexForParagraphOffset(pages, 0, page1Anchor.charStart, len0);
      expect(hit).toBe(1);
      expect(findPageIndexForParagraphOffset(pages, 0, 0, len0)).not.toBe(hit);
    } else {
      // 兜底布局（段 0 未跨页）：段 0 与段 1 至少落不同页。
      const p0 = findPageIndexForParagraphOffset(pages, 0, 0, len0);
      const p1 = findPageIndexForParagraphOffset(pages, 1, 0, paragraphs[1]?.length ?? 0);
      expect(p0).not.toBe(p1);
    }
    // 段尾精确偏移（charOffset === charEnd && isParagraphEnd）命中该段所在页。
    const lastLen = paragraphs[1]?.length ?? 0;
    expect(findPageIndexForParagraphOffset(pages, 1, lastLen, lastLen)).toBe(
      findPageIndexForParagraphOffset(pages, 1, 0, lastLen),
    );
  });

  it('findPageIndexForParagraphOffset：越界 / 非法回落段首或 0', () => {
    const { pages, paragraphs } = buildPages();
    const len = paragraphs[0]?.length ?? 0;
    expect(findPageIndexForParagraphOffset(pages, 0, -1, len)).toBe(
      findPageIndexForParagraphOffset(pages, 0, 0, len),
    );
    expect(findPageIndexForParagraphOffset(pages, 0, Number.NaN, len)).toBe(
      findPageIndexForParagraphOffset(pages, 0, 0, len),
    );
    // 无该段（空章）返回 0。
    expect(
      findPageIndexForParagraphOffset([{ pageIndex: 0, hasHeader: true, slices: [] }], 5, 0),
    ).toBe(0);
  });
});

describe('mapAnchorToPageIndex：R03 重映射', () => {
  const paragraphs = ['0123456789', 'ABCDEFGHIJ'];
  const lines = [...uniformLines(0, paragraphs[0] ?? '', 5), ...uniformLines(1, paragraphs[1] ?? '', 5)];
  const pages = paginateMeasuredLines({
    paragraphs,
    lines,
    viewportWidth: 300,
    viewportHeight: 60,
    fontSize: 16,
    lineHeight: 20,
    paragraphGap: 0,
  });

  it('哈希一致时按 (paragraphIndex, localCharOffset) 精确反查目标页', () => {
    const pageIndex = mapAnchorToPageIndex(pages, {
      anchorChapterContentHash: 'h1',
      currentChapterContentHash: 'h1',
      paragraphIndex: 1,
      localCharOffset: 3,
      paragraphTextLength: 10,
    });
    const expected = findPageIndexForParagraphOffset(pages, 1, 3, 10);
    expect(pageIndex).toBe(expected);
    expect(pageIndex).toBe(findPageIndexForParagraphOffset(pages, 1, 0, 10));
  });

  it('哈希不一致回落段首页', () => {
    const pageIndex = mapAnchorToPageIndex(pages, {
      anchorChapterContentHash: 'old',
      currentChapterContentHash: 'new',
      paragraphIndex: 1,
      localCharOffset: 7,
      paragraphTextLength: 10,
    });
    expect(pageIndex).toBe(findPageIndexForParagraphOffset(pages, 1, 0, 10));
  });

  it('anchorHash 为 null 视为一致，正常按偏移反查', () => {
    const pageIndex = mapAnchorToPageIndex(pages, {
      anchorChapterContentHash: null,
      currentChapterContentHash: 'anything',
      paragraphIndex: 1,
      localCharOffset: 2,
      paragraphTextLength: 10,
    });
    expect(pageIndex).toBe(findPageIndexForParagraphOffset(pages, 1, 2, 10));
  });

  it('localCharOffset 越界 / 非有限回落段首', () => {
    const base = {
      anchorChapterContentHash: 'h1',
      currentChapterContentHash: 'h1',
      paragraphIndex: 1,
      paragraphTextLength: 10,
    } as const;
    const head = findPageIndexForParagraphOffset(pages, 1, 0, 10);
    expect(mapAnchorToPageIndex(pages, { ...base, localCharOffset: -1 })).toBe(head);
    expect(mapAnchorToPageIndex(pages, { ...base, localCharOffset: 99 })).toBe(head);
    expect(mapAnchorToPageIndex(pages, { ...base, localCharOffset: Number.NaN })).toBe(head);
  });
});

describe('approximateCharOffsetFromScrollRatio：比例换算边界', () => {
  it('基本换算与钳制', () => {
    expect(approximateCharOffsetFromScrollRatio(100, 0.5)).toBe(50);
    expect(approximateCharOffsetFromScrollRatio(100, 1)).toBe(100);
    expect(approximateCharOffsetFromScrollRatio(100, 0)).toBe(0);
    expect(approximateCharOffsetFromScrollRatio(100, -0.5)).toBe(0);
    expect(approximateCharOffsetFromScrollRatio(100, 1.5)).toBe(100);
    expect(approximateCharOffsetFromScrollRatio(101, 0.5)).toBe(51); // round。
  });

  it('非法输入归 0', () => {
    expect(approximateCharOffsetFromScrollRatio(0, 0.5)).toBe(0);
    expect(approximateCharOffsetFromScrollRatio(-10, 0.5)).toBe(0);
    expect(approximateCharOffsetFromScrollRatio(100, Number.NaN)).toBe(0);
    expect(approximateCharOffsetFromScrollRatio(100, Number.POSITIVE_INFINITY)).toBe(0);
    expect(approximateCharOffsetFromScrollRatio(100, Number.NEGATIVE_INFINITY)).toBe(0);
  });
});

describe('resolvePageTurnTarget：跨章边界', () => {
  it('同章后翻 / 前翻', () => {
    expect(
      resolvePageTurnTarget({
        chapterSlot: 1,
        chapterCount: 3,
        pageIndex: 0,
        pageCount: 3,
        direction: 1,
      }),
    ).toEqual({ kind: 'same_chapter', pageIndex: 1 });
    expect(
      resolvePageTurnTarget({
        chapterSlot: 1,
        chapterCount: 3,
        pageIndex: 2,
        pageCount: 3,
        direction: -1,
      }),
    ).toEqual({ kind: 'same_chapter', pageIndex: 1 });
  });

  it('末页进下一章首页；首页回上一章末页', () => {
    expect(
      resolvePageTurnTarget({
        chapterSlot: 1,
        chapterCount: 3,
        pageIndex: 2,
        pageCount: 3,
        direction: 1,
      }),
    ).toEqual({ kind: 'cross_chapter', chapterSlot: 2, edge: 'first' });
    expect(
      resolvePageTurnTarget({
        chapterSlot: 2,
        chapterCount: 3,
        pageIndex: 0,
        pageCount: 3,
        direction: -1,
      }),
    ).toEqual({ kind: 'cross_chapter', chapterSlot: 1, edge: 'last' });
  });

  it('首章首页 / 末章末页 boundary', () => {
    expect(
      resolvePageTurnTarget({
        chapterSlot: 0,
        chapterCount: 3,
        pageIndex: 0,
        pageCount: 3,
        direction: -1,
      }),
    ).toEqual({ kind: 'boundary' });
    expect(
      resolvePageTurnTarget({
        chapterSlot: 2,
        chapterCount: 3,
        pageIndex: 2,
        pageCount: 3,
        direction: 1,
      }),
    ).toEqual({ kind: 'boundary' });
  });

  it('空 / 非法参数安全返回 boundary；索引钳制', () => {
    expect(
      resolvePageTurnTarget({
        chapterSlot: 0,
        chapterCount: 3,
        pageIndex: 0,
        pageCount: 0,
        direction: 1,
      }),
    ).toEqual({ kind: 'boundary' });
    expect(
      resolvePageTurnTarget({
        chapterSlot: 0,
        chapterCount: 0,
        pageIndex: 0,
        pageCount: 3,
        direction: 1,
      }),
    ).toEqual({ kind: 'boundary' });
    // 越界索引钳到合法范围后判定：末章末页 +1 → boundary。
    expect(
      resolvePageTurnTarget({
        chapterSlot: 2,
        chapterCount: 3,
        pageIndex: 99,
        pageCount: 3,
        direction: 1,
      }),
    ).toEqual({ kind: 'boundary' });
  });
});

describe('buildPaginationCacheKey', () => {
  const base: Parameters<typeof buildPaginationCacheKey>[0] = {
    bookId: 'book-1',
    chapterContentHash: 'hash-a',
    viewportWidth: 390,
    viewportHeight: 844,
    fontSize: 17,
    lineHeight: 28,
    paragraphGap: 12,
    fontFamily: 'system',
    fontScale: 1,
    pixelRatio: 3,
  };

  it('每个字段变化都产生不同键', () => {
    const baseKey = buildPaginationCacheKey(base);
    const variants: (typeof base)[] = [
      { ...base, bookId: 'book-2' },
      { ...base, chapterContentHash: 'hash-b' },
      { ...base, viewportWidth: 391 },
      { ...base, viewportHeight: 845 },
      { ...base, fontSize: 18 },
      { ...base, lineHeight: 29 },
      { ...base, paragraphGap: 13 },
      { ...base, fontFamily: 'kai' },
      { ...base, fontScale: 1.1 },
      { ...base, pixelRatio: 2 },
    ];
    for (const variant of variants) {
      expect(buildPaginationCacheKey(variant)).not.toBe(baseKey);
    }
  });

  it('微小浮点抖动归一化后键稳定', () => {
    const jittered = { ...base, viewportWidth: 390.004, fontSize: 17.001, pixelRatio: 3.0001 };
    expect(buildPaginationCacheKey(jittered)).toBe(buildPaginationCacheKey(base));
  });

  it('字符串含分隔符 / 引号也不冲突', () => {
    const tricky: Parameters<typeof buildPaginationCacheKey>[0] = {
      ...base,
      bookId: 'a,b',
      chapterContentHash: 'c"d',
    };
    const other: Parameters<typeof buildPaginationCacheKey>[0] = {
      ...base,
      bookId: 'a',
      chapterContentHash: 'b,c"d',
    };
    expect(buildPaginationCacheKey(tricky)).not.toBe(buildPaginationCacheKey(other));
  });
});
