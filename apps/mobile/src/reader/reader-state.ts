/**
 * 阅读器落点与进度语义纯函数（VAN-241 / VAN-242）。
 *
 * 与 UI 解耦，便于确定性单测：
 * - 字号常量与钳制直接复用 `db/app-meta` 的持久化口径（唯一真源，绝不重复定义）；
 * - `clampChapterIndex` / `clampParagraphIndex`：把持久化里的脏值钳到有效范围；
 * - `resolveChapterSlotIndex`：真实章号（可能稀疏）→ `chapters` 数组槽位；
 * - `resolveReaderEntry`：继续阅读用 `resume` 落点并恢复本机像素偏移，目录点击直接章首，
 *   原书依据查阅落到指定章节 / 段落且永不恢复偏移；返回值同时给出数组槽位与真实章号；
 * - `resolveReaderMode`：打开请求决定只读查阅模式还是正常阅读模式；
 * - `resolvePersistParagraphIndex`：读到全书末尾时给出 100% 完读的落库口径。
 */
import {
  READER_FONT_SIZE_DEFAULT,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
  clampReaderFontSize,
} from '../db/app-meta';
import type { ReaderOpenMode, ReaderProgressState } from '../db/reader-store';

export {
  READER_FONT_SIZE_DEFAULT as READER_FONT_DEFAULT,
  READER_FONT_SIZE_MAX as READER_FONT_MAX,
  READER_FONT_SIZE_MIN as READER_FONT_MIN,
  clampReaderFontSize,
};

/**
 * 阅读器打开请求。
 *
 * - `continue`：从 `resume` 续读（详情页「继续阅读」）；
 * - `chapter`：目录直跳章首；
 * - `evidence`：刷题 / 知识卡的「查看原书依据」只读查阅，永不改写阅读进度。
 */
export type ReaderOpenRequest =
  | { readonly kind: 'continue' }
  | { readonly kind: 'chapter'; readonly chapterIndex: number }
  | {
      readonly kind: 'evidence';
      readonly chapterIndex: number;
      readonly paragraphIndex?: number;
      /** 题包里的原引文，供查阅层展示 / 需精确落段时参考。 */
      readonly evidenceQuote?: string;
      /** 返回条的来源文案（如「返回刚才那道题」）。 */
      readonly returnLabel?: string;
    };

/** 章节的最小结构（只需要索引与段数）。 */
export interface ReaderChapterLike {
  readonly chapterIndex: number;
  readonly paragraphCount: number;
}

/**
 * 打开落点。
 *
 * 两套章号绝不混用：
 * - `slotIndex`：`chapters` 数组下标（`0..chapters.length - 1`），只用于数组定位
 *   （取当前章、上一章 / 下一章、目录高亮、末章判定）；
 * - `chapterIndex`：目标章的**真实** `chapter.chapterIndex`（外部题包可能存在
 *   稀疏章号，如 `[0, 2, 5]`；空书为 `0`），一律用于落库与查询。
 */
export interface ReaderEntryTarget {
  readonly slotIndex: number;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  /** 首帧布局完成后要恢复的像素偏移（只对继续阅读生效）。 */
  readonly restoreScrollOffset: number;
}

/** 字号步进（步长 1，边界处保持不变）。 */
export function stepReaderFontSize(current: number, delta: number): number {
  const base = clampReaderFontSize(current);
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return clampReaderFontSize(base + step);
}

/** 把章节索引钳到 `0..chapterCount-1`；空书返回 0。 */
export function clampChapterIndex(chapterIndex: number, chapterCount: number): number {
  if (chapterCount <= 0) {
    return 0;
  }
  if (!Number.isFinite(chapterIndex)) {
    return 0;
  }
  return Math.min(chapterCount - 1, Math.max(0, Math.floor(chapterIndex)));
}

/**
 * 真实章号 → 数组槽位（M-06）。
 *
 * `chapters` 按 `chapter_index ASC` 排序，但章号可能是稀疏的（`[0, 2, 5]`）。
 * 外部传入的章号（打开请求 / `reading_progress` / `highlights`）永远是真实
 * `chapter.chapterIndex`，绝不能当成数组下标硬取：
 * - 精确命中优先；
 * - 未命中（旧进度指向已归档章）时取「最接近且合法」的槽位：
 *   目标小于等于首章 → 0；大于等于末章 → 末槽；否则取最后一个
 *   `chapter.chapterIndex <= target` 的槽位。
 */
export function resolveChapterSlotIndex(
  chapters: readonly ReaderChapterLike[],
  targetChapterIndex: number,
): number {
  if (chapters.length === 0) {
    return 0;
  }
  if (!Number.isFinite(targetChapterIndex)) {
    return 0;
  }
  const target = Math.floor(targetChapterIndex);
  const exact = chapters.findIndex((chapter) => chapter.chapterIndex === target);
  if (exact >= 0) {
    return exact;
  }
  const first = chapters[0];
  const last = chapters[chapters.length - 1];
  if (first === undefined || last === undefined) {
    return 0;
  }
  if (target <= first.chapterIndex) {
    return 0;
  }
  if (target >= last.chapterIndex) {
    return chapters.length - 1;
  }
  let slot = 0;
  for (let index = 0; index < chapters.length; index += 1) {
    const chapter = chapters[index];
    if (chapter !== undefined && chapter.chapterIndex <= target) {
      slot = index;
    }
  }
  return slot;
}

/** 槽位 → 真实章号（空书回 0）。 */
function chapterIndexAt(
  chapters: readonly ReaderChapterLike[],
  slotIndex: number,
): number {
  return chapters[slotIndex]?.chapterIndex ?? 0;
}

/** 把段落索引钳到 `0..paragraphCount-1`；空章返回 0。 */
export function clampParagraphIndex(paragraphIndex: number, paragraphCount: number): number {
  if (paragraphCount <= 0) {
    return 0;
  }
  if (!Number.isFinite(paragraphIndex)) {
    return 0;
  }
  return Math.min(paragraphCount - 1, Math.max(0, Math.floor(paragraphIndex)));
}

/**
 * 计算打开落点。
 *
 * - 继续阅读：章节取 `resume.chapterIndex`（真实章号；稀疏章号按
 *   `resolveChapterSlotIndex` 映射到数组槽位，越界回退到最接近的合法章），
 *   段落取 `resume.paragraphIndex`（越界钳到该章最后一段）；只有「续读章号正好
 *   等于恢复章号」时才恢复本机像素偏移，跨章恢复时从章首开始以免错位；
 * - 目录点击：直接章首，不恢复偏移；
 * - 原书依据：落到目标章节的目标段落（缺省段首、越界钳制），永不恢复偏移。
 *
 * 返回值同时给出 `slotIndex`（数组下标）与 `chapterIndex`（真实章号）：
 * 前者只用于数组定位，后者一律用于落库与查询。
 */
export function resolveReaderEntry(
  request: ReaderOpenRequest,
  progress: ReaderProgressState,
  chapters: readonly ReaderChapterLike[],
): ReaderEntryTarget {
  if (chapters.length === 0) {
    return { slotIndex: 0, chapterIndex: 0, paragraphIndex: 0, restoreScrollOffset: 0 };
  }
  if (request.kind === 'chapter') {
    const slotIndex = resolveChapterSlotIndex(chapters, request.chapterIndex);
    return {
      slotIndex,
      chapterIndex: chapterIndexAt(chapters, slotIndex),
      paragraphIndex: 0,
      restoreScrollOffset: 0,
    };
  }
  if (request.kind === 'evidence') {
    const slotIndex = resolveChapterSlotIndex(chapters, request.chapterIndex);
    const chapter = chapters[slotIndex];
    const paragraphIndex = clampParagraphIndex(
      request.paragraphIndex ?? 0,
      chapter?.paragraphCount ?? 0,
    );
    return {
      slotIndex,
      chapterIndex: chapterIndexAt(chapters, slotIndex),
      paragraphIndex,
      restoreScrollOffset: 0,
    };
  }
  const resume = progress.resume;
  const slotIndex = resolveChapterSlotIndex(chapters, resume.chapterIndex);
  const chapter = chapters[slotIndex];
  const paragraphIndex = clampParagraphIndex(
    resume.paragraphIndex,
    chapter?.paragraphCount ?? 0,
  );
  const chapterIndex = chapterIndexAt(chapters, slotIndex);
  return {
    slotIndex,
    chapterIndex,
    paragraphIndex,
    restoreScrollOffset:
      chapterIndex === resume.chapterIndex ? Math.max(0, progress.localScrollOffset) : 0,
  };
}

/**
 * 打开请求 → 阅读器模式。
 *
 * `evidence` 一律进 `evidence_preview`（只读查阅，绝不写进度）；
 * 其余请求都是正常阅读。
 */
export function resolveReaderMode(request: ReaderOpenRequest): ReaderOpenMode {
  return request.kind === 'evidence' ? 'evidence_preview' : 'reading';
}

/**
 * 计算要落库的段落索引。
 *
 * 语义：
 * - 普通情况保存「当前可见首段索引」，供续读恢复；
 * - 已滚动到全书底部（末章末尾）时仍保存末段索引（`paragraphCount - 1`），
 *   配合聚合口径 `min(段数, 索引 + 1)` 准确得到 100%；
 * - 「全书仅 1 章 1 段」的极短书：未到底部保存 0（0%），到底部保存 1，
 *   这样才能把「已读完」与「尚未开卷」区分开。
 *
 * 入参 `chapterIndex` 是 **数组槽位**（`0..chapterCount - 1`），不是真实章号：
 * 稀疏章号（如 `[0, 2, 5]`）下末章判定必须按槽位比较，调用方负责换算。
 */
export function resolvePersistParagraphIndex(input: {
  readonly chapterIndex: number;
  readonly chapterCount: number;
  readonly paragraphIndex: number;
  readonly paragraphCount: number;
  /** 是否已滚动到全书底部（末章末尾）。 */
  readonly reachedBookEnd?: boolean;
}): number {
  const { chapterIndex, chapterCount, paragraphIndex, paragraphCount } = input;
  if (paragraphCount <= 0) {
    return 0;
  }
  const clamped = clampParagraphIndex(paragraphIndex, paragraphCount);
  const isLastChapter = chapterIndex >= chapterCount - 1;
  if (!isLastChapter || input.reachedBookEnd !== true) {
    return clamped;
  }
  if (chapterCount === 1 && paragraphCount === 1) {
    return 1;
  }
  return paragraphCount - 1;
}
