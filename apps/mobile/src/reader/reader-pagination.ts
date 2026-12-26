/**
 * 精确行装箱分页引擎（VAN-320，纯 TypeScript）。
 *
 * 职责边界：
 * - 不依赖 React / React Native，全部输入都是可序列化的纯数据，便于确定性单测；
 * - `buildPaginationCacheKey`：布局参数 → 稳定缓存键（浮点归一化防抖动）；
 * - `normalizeMeasuredLines`：对实测行做 UTF-16 偏移顺序断言与兜底修复，
 *   保证零丢字、零重字（每段覆盖 `0..text.length` 连续无缝、无重叠、无缺失）；
 * - `paginateMeasuredLines`：把归一化后的行按可用页高装箱为 `ReaderPage[]`
 *   （首页含标题块、页脚预留、段间距、超长段自然跨页、单行超高强制放入防死循环）；
 * - `trimOverflowingPageByOneLine`：页高溢出时把末片退回 1 行顺推下一页
 *   （UI 层 `onLayout` 二次校验的纯函数兜底，不可变，不改原数组）；
 * - `resolvePageAnchor` / `findPageIndexForParagraphOffset` / `mapAnchorToPageIndex` /
 *   `approximateCharOffsetFromScrollRatio`：字符偏移 ↔ 页码双向查找与重映射；
 * - `resolvePageTurnTarget`：翻页跨章边界的纯函数判定。
 *
 * 字符偏移一律是 **UTF-16 code unit offset**（与 `String.prototype.slice` 一致）。
 */

/* ------------------------------------------------------------------ */
/* 数据结构                                                            */
/* ------------------------------------------------------------------ */

/** 单条实测行：段内相对几何 + UTF-16 字符区间 `[charStart, charEnd)`。 */
export interface MeasuredReaderLine {
  readonly paragraphIndex: number;
  /** UTF-16 code unit offset（inclusive）。 */
  readonly charStart: number;
  /** UTF-16 code unit offset（exclusive）。 */
  readonly charEnd: number;
  /** 段内相对纵坐标（从 0 开始）。 */
  readonly top: number;
  /** `= top + height`。 */
  readonly bottom: number;
  readonly height: number;
  readonly width: number;
}

/** 页内一个段落切片（同页同段连续行已合并）。 */
export interface PageParagraphSlice {
  readonly paragraphIndex: number;
  readonly charStart: number;
  readonly charEnd: number;
  /** `= 原段文本 slice(charStart, charEnd)`。 */
  readonly text: string;
  readonly isParagraphStart: boolean;
  readonly isParagraphEnd: boolean;
  /** 仅整章最后一个切片为 true。 */
  readonly isLastInChapter: boolean;
}

/** 一页。 */
export interface ReaderPage {
  readonly pageIndex: number;
  readonly hasHeader: boolean;
  readonly slices: readonly PageParagraphSlice[];
}

/** 分页缓存键入参（全部影响布局的字段都要参与）。 */
export interface PaginationCacheKeyInput {
  readonly bookId: string;
  readonly chapterContentHash: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly paragraphGap: number;
  readonly fontFamily: string;
  readonly fontScale: number;
  readonly pixelRatio: number;
}

/** `paginateMeasuredLines` 入参。 */
export interface PaginateMeasuredLinesInput {
  readonly paragraphs: readonly string[];
  readonly lines: readonly MeasuredReaderLine[];
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly paragraphGap: number;
  /** 第 1 页顶部章节标题块高度（默认 0）；首片 `hasHeader=true` 时扣除。 */
  readonly headerHeight?: number;
  /** 每页底部页脚 / 微信息条预留高度（默认 0）。 */
  readonly footerHeight?: number;
}

/* ------------------------------------------------------------------ */
/* 内部工具                                                            */
/* ------------------------------------------------------------------ */

/** 非负有限数，否则回退 fallback。 */
function nonNegativeOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** 正数（> 0），否则回退 fallback。 */
function positiveOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/* ------------------------------------------------------------------ */
/* 缓存键                                                             */
/* ------------------------------------------------------------------ */

/**
 * 布局参数 → 稳定缓存键。
 *
 * 数值统一按 2 位小数归一化（`Math.round(n * 100) / 100`）防浮点抖动导致缓存抖动；
 * 全部字段放入一个 JSON 数组，字符串由 JSON 转义，天然避免分隔符键冲突。
 */
export function buildPaginationCacheKey(input: PaginationCacheKeyInput): string {
  const num = (value: number): number | string =>
    Number.isFinite(value) ? Math.round(value * 100) / 100 : 'NaN';
  return JSON.stringify([
    input.bookId,
    input.chapterContentHash,
    num(input.viewportWidth),
    num(input.viewportHeight),
    num(input.fontSize),
    num(input.lineHeight),
    num(input.paragraphGap),
    input.fontFamily,
    num(input.fontScale),
    num(input.pixelRatio),
  ]);
}

/* ------------------------------------------------------------------ */
/* 实测行归一化（零丢字、零重字）                                       */
/* ------------------------------------------------------------------ */

/**
 * 对实测行做顺序断言与兜底修复，输出满足：
 * - 每个非空段覆盖 `0..paragraphText.length` 连续无缝、无重叠、无缺失；
 * - `charStart >= 0`、`height >= 0`、`bottom = top + height`；
 * - `top` 按段内顺序重排（首行 `top = 0`，后续 `top = 上一行.bottom`）。
 *
 * 修复策略：
 * - 过滤越界段落索引与非法字符偏移，按 `charStart` 排序后以游标 `cursor` 重新锚定：
 *   重叠 / 跳跃 / 越界的行统一按 `cursor` 对齐，绝不截断用户文字；
 * - 行长度 `rawLen = max(0, floor(charEnd - charStart))`，长度非法（`<= 0`）的行
 *   跳过，由末尾补齐行兜底；
 * - 段尾未被行覆盖的剩余文字按原串 `slice(cursor)` 追加为一行
 *   （继承上一行 `height` / `width`，`top = 上一行.bottom`）；
 * - 空字符串段落不产生任何行；完全未测的段落也不在此产生行
 *   （由 `paginateMeasuredLines` 用保守估算行补齐，保证最终覆盖）。
 */
export function normalizeMeasuredLines(
  paragraphs: readonly string[],
  rawLines: readonly MeasuredReaderLine[],
): MeasuredReaderLine[] {
  const output: MeasuredReaderLine[] = [];
  for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
    const text = paragraphs[paragraphIndex] ?? '';
    if (text.length === 0) {
      continue;
    }
    const raw = rawLines
      .filter(
        (line) =>
          line.paragraphIndex === paragraphIndex &&
          Number.isFinite(line.charStart) &&
          line.charStart >= 0 &&
          Number.isFinite(line.charEnd),
      )
      .sort((a, b) => a.charStart - b.charStart);

    let cursor = 0;
    let prevBottom = 0;
    let prevHeight = 0;
    let prevWidth = 0;
    let emitted = 0;
    for (const line of raw) {
      if (cursor >= text.length) {
        break;
      }
      const rawLen = Math.max(0, Math.floor(line.charEnd - line.charStart));
      if (rawLen <= 0) {
        continue;
      }
      const height = positiveOr(line.height, positiveOr(line.bottom - line.top, 0));
      const width = nonNegativeOr(line.width, 0);
      const top = prevBottom;
      const charStart = cursor;
      const charEnd = Math.min(text.length, cursor + rawLen);
      output.push({
        paragraphIndex,
        charStart,
        charEnd,
        top,
        bottom: top + height,
        height,
        width,
      });
      prevBottom = top + height;
      prevHeight = height;
      prevWidth = width;
      emitted += 1;
      cursor = charEnd;
    }
    if (emitted > 0 && cursor < text.length) {
      // 末尾缺行：按剩余原串安全补齐，继承上一行几何。
      // 完全未测段落（emitted === 0）不在此冒出任何行，交由 paginateMeasuredLines
      // 命中 estimateParagraphLines 做保守多行估算装箱。
      const top = prevBottom;
      output.push({
        paragraphIndex,
        charStart: cursor,
        charEnd: text.length,
        top,
        bottom: top + prevHeight,
        height: prevHeight,
        width: prevWidth,
      });
    }
  }
  return output;
}

/** 未测段落的保守估算行：按 `viewportWidth / fontSize` 估算每行字数。 */
function estimateParagraphLines(
  text: string,
  paragraphIndex: number,
  input: PaginateMeasuredLinesInput,
): MeasuredReaderLine[] {
  const charsPerLine = Math.max(
    1,
    Math.floor(input.viewportWidth / Math.max(1, input.fontSize)),
  );
  const height = Math.max(0, input.lineHeight);
  const lines: MeasuredReaderLine[] = [];
  let cursor = 0;
  let top = 0;
  while (cursor < text.length) {
    const charEnd = Math.min(text.length, cursor + charsPerLine);
    lines.push({
      paragraphIndex,
      charStart: cursor,
      charEnd,
      top,
      bottom: top + height,
      height,
      width: input.viewportWidth,
    });
    top += height;
    cursor = charEnd;
  }
  return lines;
}

/* ------------------------------------------------------------------ */
/* 装箱分页                                                            */
/* ------------------------------------------------------------------ */

/** 装箱过程中的半成品切片。 */
interface DraftSlice {
  paragraphIndex: number;
  charStart: number;
  charEnd: number;
}

/** 把切片草稿固化为 `PageParagraphSlice`（text 取原段 slice）。 */
function finalizeSlice(draft: DraftSlice, paragraphText: string): PageParagraphSlice {
  return {
    paragraphIndex: draft.paragraphIndex,
    charStart: draft.charStart,
    charEnd: draft.charEnd,
    text: paragraphText.slice(draft.charStart, draft.charEnd),
    isParagraphStart: draft.charStart === 0,
    isParagraphEnd: draft.charEnd === paragraphText.length,
    isLastInChapter: false,
  };
}

/**
 * 把归一化后的行按可用页高装箱为整章 `ReaderPage[]`。
 *
 * 规则：
 * - 整章至少 1 页（空章 / 所有段为空返回 `[{ pageIndex: 0, hasHeader: true, slices: [] }]`）；
 * - 可用高度：`baseHeight = max(1, viewportHeight - footerHeight)`；
 *   第 1 页 `available = max(1, baseHeight - headerHeight)` 且 `hasHeader = true`；
 * - 同页同段连续行合并为一个切片；段与段之间需要 `paragraphGap`
 *   （仅当前页非空且开始新段时；新段放不下先换页，新页顶部不加 gap）；
 * - 单行高度大于当前页可用高度时先换页再强制放入 1 行（防死循环 / 空页）；
 * - 未测段落（无任何有效实测行）按 `viewportWidth / fontSize` 保守估算行补齐，
 *   保证零丢字；
 * - `isLastInChapter` 仅整章最后一个切片为 true；`pageIndex` 从 0 连续递增。
 */
export function paginateMeasuredLines(input: PaginateMeasuredLinesInput): ReaderPage[] {
  const { paragraphs } = input;
  const normalized = normalizeMeasuredLines(paragraphs, input.lines);
  const linesByParagraph = new Map<number, MeasuredReaderLine[]>();
  for (const line of normalized) {
    const bucket = linesByParagraph.get(line.paragraphIndex);
    if (bucket === undefined) {
      linesByParagraph.set(line.paragraphIndex, [line]);
    } else {
      bucket.push(line);
    }
  }

  const headerHeight = Math.max(0, input.headerHeight ?? 0);
  const footerHeight = Math.max(0, input.footerHeight ?? 0);
  const paragraphGap = Math.max(0, input.paragraphGap);
  const baseHeight = Math.max(1, input.viewportHeight - footerHeight);

  interface DraftPage {
    readonly hasHeader: boolean;
    slices: PageParagraphSlice[];
  }
  const pages: DraftPage[] = [];
  let currentPage: DraftPage = { hasHeader: true, slices: [] };
  let available = Math.max(1, baseHeight - headerHeight);
  let usedHeight = 0;
  let openDraft: DraftSlice | null = null;

  const closeDraft = (): void => {
    if (openDraft === null) {
      return;
    }
    const text = paragraphs[openDraft.paragraphIndex] ?? '';
    currentPage.slices.push(finalizeSlice(openDraft, text));
    openDraft = null;
  };
  const flushPage = (): void => {
    closeDraft();
    pages.push(currentPage);
    currentPage = { hasHeader: false, slices: [] };
    available = baseHeight;
    usedHeight = 0;
  };

  for (let paragraphIndex = 0; paragraphIndex < paragraphs.length; paragraphIndex += 1) {
    const text = paragraphs[paragraphIndex] ?? '';
    if (text.length === 0) {
      // 空段：不产生字符行，也不占用页高（段索引语义由切片覆盖范围保留）。
      continue;
    }
    let lines = linesByParagraph.get(paragraphIndex);
    if (lines === undefined || lines.length === 0) {
      lines = estimateParagraphLines(text, paragraphIndex, input);
    }
    for (const line of lines) {
      const lineHeight = line.height > 0 ? line.height : Math.max(0, input.lineHeight);
      const needsGap = openDraft !== null && openDraft.paragraphIndex !== paragraphIndex;
      const gap = needsGap && usedHeight > 0 ? paragraphGap : 0;
      if (usedHeight + gap + lineHeight > available && usedHeight > 0) {
        // 当前页放不下：先换页（新页顶部不加 gap）；换页后若单行仍超高也强制放入。
        flushPage();
      }
      if (openDraft === null || openDraft.paragraphIndex !== paragraphIndex) {
        closeDraft();
        openDraft = { paragraphIndex, charStart: line.charStart, charEnd: line.charEnd };
        // 新段落在非空页上：段间距计入已用高度（换页后 usedHeight === 0，不加 gap）。
        if (usedHeight > 0) {
          usedHeight += paragraphGap;
        }
      } else if (openDraft !== null) {
        openDraft = {
          paragraphIndex,
          charStart: openDraft.charStart,
          charEnd: line.charEnd,
        };
      }
      usedHeight += lineHeight;
    }
  }
  closeDraft();
  pages.push(currentPage);

  // 固化 isLastInChapter：仅整章最后一个切片为 true。
  const lastPage = pages[pages.length - 1];
  const lastSlice = lastPage?.slices[lastPage.slices.length - 1];
  const finalSlices: readonly PageParagraphSlice[] =
    lastPage !== undefined && lastSlice !== undefined
      ? [
          ...lastPage.slices.slice(0, -1),
          { ...lastSlice, isLastInChapter: true },
        ]
      : (lastPage?.slices ?? []);

  return pages.map((page, index) => ({
    pageIndex: index,
    hasHeader: page.hasHeader,
    slices: index === pages.length - 1 ? finalSlices : page.slices,
  }));
}

/* ------------------------------------------------------------------ */
/* 页元信息重排                                                        */
/* ------------------------------------------------------------------ */

/**
 * 重排页元信息：`pageIndex` 从 0 连续递增，`isLastInChapter` 仅整章最后切片为 true。
 * 纯函数，返回新数组，不改原数组。
 */
export function recomputeChapterPagesMeta(pages: readonly ReaderPage[]): ReaderPage[] {
  const lastPageIndex = pages.length - 1;
  return pages.map((page, pageIndex) => {
    const isLastPage = pageIndex === lastPageIndex;
    const lastSliceIndex = page.slices.length - 1;
    let slicesChanged = false;
    const slices = page.slices.map((slice, sliceIndex) => {
      const expected = isLastPage && sliceIndex === lastSliceIndex;
      if (slice.isLastInChapter === expected) {
        return slice;
      }
      slicesChanged = true;
      return { ...slice, isLastInChapter: expected };
    });
    if (page.pageIndex === pageIndex && !slicesChanged) {
      return page;
    }
    return { pageIndex, hasHeader: page.hasHeader, slices };
  });
}

/* ------------------------------------------------------------------ */
/* 页高溢出回退 1 行                                                   */
/* ------------------------------------------------------------------ */

/**
 * 页高溢出兜底：把第 `pageIndex` 页最后一个切片退回 1 行，退回的内容顺推到下一页。
 *
 * - 第 4 参数 `normalizedLines`（可选）建议传 `normalizeMeasuredLines` 的输出：
 *   用它精确查到末片包含的最后一行，把 `charEnd` 回退到该行起点；
 *   未传时按「整片单行」处理（只能整片退回）。
 * - 退回的行 / 片推入下一页（下一页 `hasHeader` 保持既有语义；当前已是最后一页时
 *   新增下一页，`hasHeader: false`）；与下一页同段连续切片自动合并。
 * - 不可退（页只有唯一单片且单行、`availableHeight <= 0`、空页等）返回原数组防死循环；
 *   调用方需自设最大重试次数。
 * - 纯函数：返回新的 `ReaderPage[]`，绝不修改原数组；`isLastInChapter` /
 *   `pageIndex` 由 `recomputeChapterPagesMeta` 保证正确。
 */
export function trimOverflowingPageByOneLine(
  pages: readonly ReaderPage[],
  pageIndex: number,
  availableHeight: number,
  normalizedLines?: readonly MeasuredReaderLine[],
): ReaderPage[] {
  if (!(availableHeight > 0) || !Number.isFinite(availableHeight)) {
    return pages as ReaderPage[];
  }
  const page = pages[pageIndex];
  if (page === undefined || page.slices.length === 0) {
    return pages as ReaderPage[];
  }
  const lastSlice = page.slices[page.slices.length - 1];
  if (lastSlice === undefined || lastSlice.charEnd <= lastSlice.charStart) {
    // 空占位末片：不变。
    return pages as ReaderPage[];
  }

  // 在归一化行里找末片包含的行（按 charStart 升序）。
  const sliceLines = (normalizedLines ?? [])
    .filter(
      (line) =>
        line.paragraphIndex === lastSlice.paragraphIndex &&
        line.charStart >= lastSlice.charStart &&
        line.charEnd <= lastSlice.charEnd,
    )
    .sort((a, b) => a.charStart - b.charStart);
  const lastLine = sliceLines.length > 0 ? sliceLines[sliceLines.length - 1] : undefined;

  let trimmedSlice: PageParagraphSlice | null = null;
  let pushedSlice: PageParagraphSlice | null = null;

  if (
    lastLine !== undefined &&
    lastLine.charStart > lastSlice.charStart &&
    lastLine.charStart < lastSlice.charEnd
  ) {
    // 末片多行：末行退回，余下部分留在本页。
    trimmedSlice = {
      ...lastSlice,
      charEnd: lastLine.charStart,
      text: lastSlice.text.slice(0, lastLine.charStart - lastSlice.charStart),
      isParagraphEnd: false,
      isLastInChapter: false,
    };
    pushedSlice = {
      paragraphIndex: lastSlice.paragraphIndex,
      charStart: lastLine.charStart,
      charEnd: lastSlice.charEnd,
      text: lastSlice.text.slice(lastLine.charStart - lastSlice.charStart),
      isParagraphStart: false,
      isParagraphEnd: lastSlice.isParagraphEnd,
      isLastInChapter: false,
    };
  } else if (page.slices.length > 1) {
    // 末片单行但页内还有其他内容：整片退回。
    pushedSlice = { ...lastSlice, isLastInChapter: false };
  } else {
    // 该页只有这唯一一片且单行（或无行信息）：无法再退，防死循环。
    return pages as ReaderPage[];
  }

  const keptSlices = trimmedSlice === null ? page.slices.slice(0, -1) : [...page.slices.slice(0, -1), trimmedSlice];
  const trimmedPage: ReaderPage = { ...page, slices: keptSlices };

  const isLastPage = pageIndex === pages.length - 1;
  let nextPages: ReaderPage[];
  if (isLastPage) {
    // 当前已是最后一页：新增下一页（hasHeader: false）。
    nextPages = [
      ...pages.slice(0, pageIndex),
      trimmedPage,
      { pageIndex: pageIndex + 1, hasHeader: false, slices: [pushedSlice] },
    ];
  } else {
    const nextPage = pages[pageIndex + 1];
    if (nextPage === undefined) {
      return pages as ReaderPage[];
    }
    // 与下一页首个切片同段且字符连续时自动合并，避免人为碎片化。
    const nextFirst = nextPage.slices[0];
    const mergedHead =
      nextFirst !== undefined &&
      nextFirst.paragraphIndex === pushedSlice.paragraphIndex &&
      pushedSlice.charEnd === nextFirst.charStart
        ? {
            paragraphIndex: pushedSlice.paragraphIndex,
            charStart: pushedSlice.charStart,
            charEnd: nextFirst.charEnd,
            text: pushedSlice.text + nextFirst.text,
            isParagraphStart: pushedSlice.charStart === 0,
            isParagraphEnd: nextFirst.isParagraphEnd,
            isLastInChapter: nextFirst.isLastInChapter,
          }
        : null;
    const mergedNextSlices =
      mergedHead === null
        ? [pushedSlice, ...nextPage.slices]
        : [mergedHead, ...nextPage.slices.slice(1)];
    nextPages = [
      ...pages.slice(0, pageIndex),
      trimmedPage,
      { ...nextPage, slices: mergedNextSlices },
    ];
  }
  return recomputeChapterPagesMeta(nextPages);
}

/* ------------------------------------------------------------------ */
/* 字符偏移 ↔ 页码双向查找                                             */
/* ------------------------------------------------------------------ */

/** 某页首个切片的位置（`pageIndex` 越界或空章无切片返回 null）。 */
export function resolvePageAnchor(
  pages: readonly ReaderPage[],
  pageIndex: number,
): { readonly paragraphIndex: number; readonly charStart: number } | null {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.length) {
    return null;
  }
  const page = pages[pageIndex];
  const first = page?.slices[0];
  if (page === undefined || first === undefined) {
    return null;
  }
  return { paragraphIndex: first.paragraphIndex, charStart: first.charStart };
}

/**
 * 段内字符偏移 → 页码。
 *
 * - 优先返回包含 `(paragraphIndex, charOffset)` 的切片所在页
 *   （`charOffset === slice.charEnd && slice.isParagraphEnd` 也算命中，覆盖段尾精确落点）；
 * - `paragraphTextLength` 提供且 `charOffset` 非有限 / 越界时按段首 0 安全回落；
 * - 偏移未命中任何切片时回落该段首个切片所在页；该段不在任何页（空章 / 无该段）
 *   返回 0。
 */
export function findPageIndexForParagraphOffset(
  pages: readonly ReaderPage[],
  paragraphIndex: number,
  charOffset: number,
  paragraphTextLength?: number,
): number {
  let offset = charOffset;
  if (
    paragraphTextLength !== undefined &&
    (!Number.isFinite(offset) || offset < 0 || offset > paragraphTextLength)
  ) {
    offset = 0;
  }
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return 0;
  }
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    if (page === undefined) {
      continue;
    }
    for (const slice of page.slices) {
      if (slice.paragraphIndex !== paragraphIndex) {
        continue;
      }
      if (
        offset >= slice.charStart &&
        (offset < slice.charEnd || (offset === slice.charEnd && slice.isParagraphEnd))
      ) {
        return pageIndex;
      }
    }
  }
  // 回落：该段首个切片所在页；仍找不到（空章 / 无该段）返回 0。
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    if (page === undefined) {
      continue;
    }
    if (page.slices.some((slice) => slice.paragraphIndex === paragraphIndex)) {
      return pageIndex;
    }
  }
  return 0;
}

/** `mapAnchorToPageIndex` 入参。 */
export interface MapAnchorToPageIndexParams {
  /** 锚点落库时的章内容哈希（null 表示未知，视为一致）。 */
  readonly anchorChapterContentHash: string | null;
  readonly currentChapterContentHash: string;
  readonly paragraphIndex: number;
  readonly localCharOffset: number;
  readonly paragraphTextLength: number;
}

/**
 * 恢复锚点 → 目标页码（R03 重映射）。
 *
 * 章内容哈希不一致（章被更新 / 重导）或 `localCharOffset` 非法 / 越界时，
 * 安全回落段首 `charOffset = 0`，再调 `findPageIndexForParagraphOffset`。
 */
export function mapAnchorToPageIndex(
  pages: readonly ReaderPage[],
  params: MapAnchorToPageIndexParams,
): number {
  let charOffset = params.localCharOffset;
  if (
    params.anchorChapterContentHash !== null &&
    params.anchorChapterContentHash !== params.currentChapterContentHash
  ) {
    charOffset = 0;
  }
  if (
    !Number.isFinite(charOffset) ||
    charOffset < 0 ||
    charOffset > params.paragraphTextLength
  ) {
    charOffset = 0;
  }
  return findPageIndexForParagraphOffset(
    pages,
    params.paragraphIndex,
    charOffset,
    params.paragraphTextLength,
  );
}

/** 长段滚动比例 → 近似字符偏移（`ratio` 钳到 0..1，非有限归 0）。 */
export function approximateCharOffsetFromScrollRatio(
  paragraphTextLength: number,
  ratio: number,
): number {
  if (!(paragraphTextLength > 0)) {
    return 0;
  }
  const clampedRatio = Number.isFinite(ratio) ? ratio : 0;
  const clamped = Math.min(1, Math.max(0, clampedRatio));
  return Math.min(
    paragraphTextLength,
    Math.max(0, Math.round(paragraphTextLength * clamped)),
  );
}

/* ------------------------------------------------------------------ */
/* 跨章边界                                                            */
/* ------------------------------------------------------------------ */

/** 翻页目标：同章翻页 / 跨章（带落点边缘）/ 书边界。 */
export type PageTurnTarget =
  | { readonly kind: 'same_chapter'; readonly pageIndex: number }
  | { readonly kind: 'cross_chapter'; readonly chapterSlot: number; readonly edge: 'first' | 'last' }
  | { readonly kind: 'boundary' };

/**
 * 翻页跨章边界判定（纯函数）。
 *
 * - `direction = 1`：同章后翻；末页且还有下一章 → 跨到下一章 `first`；
 *   末章末页 → `boundary`；
 * - `direction = -1`：同章前翻；首页且还有上一章 → 跨到上一章 `last`；
 *   首章首页 → `boundary`；
 * - 空 / 非法参数（`pageCount <= 0`、`chapterCount <= 0`、非法 direction、
 *   非有限索引）安全返回 `boundary`；索引先钳到合法范围再判定。
 */
export function resolvePageTurnTarget(params: {
  readonly chapterSlot: number;
  readonly chapterCount: number;
  readonly pageIndex: number;
  readonly pageCount: number;
  readonly direction: -1 | 1;
}): PageTurnTarget {
  const { direction } = params;
  const pageCount = Math.floor(params.pageCount);
  const chapterCount = Math.floor(params.chapterCount);
  if (
    (direction !== -1 && direction !== 1) ||
    !Number.isFinite(params.pageCount) ||
    !Number.isFinite(params.chapterCount) ||
    pageCount <= 0 ||
    chapterCount <= 0
  ) {
    return { kind: 'boundary' };
  }
  const pageIndex = Number.isFinite(params.pageIndex)
    ? Math.min(pageCount - 1, Math.max(0, Math.floor(params.pageIndex)))
    : 0;
  const chapterSlot = Number.isFinite(params.chapterSlot)
    ? Math.min(chapterCount - 1, Math.max(0, Math.floor(params.chapterSlot)))
    : 0;

  if (direction === 1) {
    if (pageIndex < pageCount - 1) {
      return { kind: 'same_chapter', pageIndex: pageIndex + 1 };
    }
    if (chapterSlot < chapterCount - 1) {
      return { kind: 'cross_chapter', chapterSlot: chapterSlot + 1, edge: 'first' };
    }
    return { kind: 'boundary' };
  }
  if (pageIndex > 0) {
    return { kind: 'same_chapter', pageIndex: pageIndex - 1 };
  }
  if (chapterSlot > 0) {
    return { kind: 'cross_chapter', chapterSlot: chapterSlot - 1, edge: 'last' };
  }
  return { kind: 'boundary' };
}
