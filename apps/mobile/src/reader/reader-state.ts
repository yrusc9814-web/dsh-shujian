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
 * - `resolveReaderProgressAnchors`：双锚点（resume / furthest）统一落库口径，
 *   含「未真正到达全书底部时严禁把 furthest 推进到末段」的完读保护（VAN-320）；
 * - `resolvePersistParagraphIndex`：读到全书末尾时给出 100% 完读的落库口径
 *   （兼容导出，内部共享 `resolveReaderProgressAnchors` 内核）。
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
  // 构造最小 chapters 数组，复用双锚点内核（段落 0 即该唯一「当前段」）。
  const chapters: readonly ReaderChapterLike[] = Array.from(
    { length: Math.max(0, Math.floor(chapterCount)) },
    () => ({ chapterIndex: 0, paragraphCount }),
  );
  const anchors = resolveReaderProgressAnchors({
    chapterSlot: chapterIndex,
    chapters,
    resumeParagraphIndex: paragraphIndex,
    reachedBookEnd: input.reachedBookEnd,
  });
  return anchors.resumeAnchor.paragraphIndex;
}

/* ------------------------------------------------------------------ */
/* 双进度锚点与完读保护（VAN-320）                                     */
/* ------------------------------------------------------------------ */

/** `resolveReaderProgressAnchors` 的入参。 */
export interface ReaderProgressAnchorInput {
  /** 当前章数组槽位（`0..chapters.length - 1`；越界 / 非有限值会被钳制）。 */
  readonly chapterSlot: number;
  readonly chapters: readonly ReaderChapterLike[];
  readonly resumeParagraphIndex: number;
  /**
   * 是否真正到达全书内容底部（滚动模式）或最后一页（分页模式）。
   * 只有它为 `true` 时才允许把锚点推进到末段（完读口径）。
   */
  readonly reachedBookEnd?: boolean;
  /**
   * 可选：末段是否跨屏 / 跨页（保留给调用方与未来细分；
   * 核心保护在 `reachedBookEnd !== true` 时始终生效）。
   */
  readonly isMultiSpanParagraph?: boolean;
}

/** 单个进度锚点位置（真实章号 + 段落索引）。 */
export interface ReaderProgressAnchorPosition {
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
}

/** 双进度锚点：resume（可回退）与 furthest（只进不退的防提前完读口径）。 */
export interface ReaderProgressAnchors {
  readonly resumeAnchor: ReaderProgressAnchorPosition;
  readonly furthestAnchor: ReaderProgressAnchorPosition;
}

/**
 * 完读保护内核：末章末段在 `reachedBookEnd !== true` 时 furthest 不得推进。
 *
 * 完读保护内核：末章末段在 `reachedBookEnd !== true` 时 furthest 不得推进。
 *
 * 返回受保护后允许记录的段落索引（槽位内索引）：
 * - 未进末段：返回当前段；
 * - 已进末段（多段末章）：停在倒数第二段；
 * - 末章仅 1 段且有上一章：调用方需要回退到上一章末段；
 * - 全书仅 1 章 1 段：停在段首。
 * 返回 `isPrevChapter: true` 表示应回退到上一章末段。
 */
function resolveProtectedLastChapterParagraphIndex(
  chapters: readonly ReaderChapterLike[],
  slot: number,
  clampedResume: number,
  lastParagraphIndex: number,
): { readonly isPrevChapter: boolean; readonly paragraphIndex: number } {
  const chapter = chapters[slot];
  const paragraphCount = chapter?.paragraphCount ?? 0;
  if (clampedResume < lastParagraphIndex) {
    // 尚未读到末段，正常记录当前段。
    return { isPrevChapter: false, paragraphIndex: clampedResume };
  }
  if (paragraphCount > 1) {
    // 已进末段但未到底：严禁推进至末段，停在倒数第二段。
    return { isPrevChapter: false, paragraphIndex: lastParagraphIndex - 1 };
  }
  if (chapters.length > 1 && slot > 0) {
    // 末章仅 1 段且存在上一章：停在上一章末段。
    return { isPrevChapter: true, paragraphIndex: 0 };
  }
  // 全书仅 1 章 1 段（或空上一章）：停在段首，绝不表达完读。
  return { isPrevChapter: false, paragraphIndex: 0 };
}

/**
 * 计算续读 / 最远双进度锚点（滚动与分页两种模式共用，VAN-320）。
 *
 * 语义：
 * - 空书返回全 0；`chapterSlot` 钳到 `0..chapters.length - 1`；
 *   `chapterIndex` 一律取该槽位章的真实 `chapter.chapterIndex`（支持稀疏章号）；
 * - `resumeAnchor`：普通情况记录钳制后的当前段；末章且真正到达全书底部
 *   （`reachedBookEnd === true`）时推进到末段，「全书仅 1 章 1 段」的极短书
 *   保存 `paragraphIndex: 1`（把已读完与尚未开卷区分开，保持 100% 完读口径）；
 * - `furthestAnchor`（核心防提前完读）：
 *   - 非末章正常记录当前段；
 *   - 末章且 `reachedBookEnd === true`：同 resume 的完读口径；
 *   - 末章且未真正到底：若 `clampedResume === lastParagraphIndex`（例如末段
 *     跨 5 屏、刚进第 1 屏），**严禁推进至末段**——末章多段时停在倒数第二段；
 *     末章仅 1 段且存在上一章时停在上一章末段；全书仅 1 章 1 段时停在段首。
 */
export function resolveReaderProgressAnchors(
  input: ReaderProgressAnchorInput,
): ReaderProgressAnchors {
  const chapters = input.chapters;
  if (chapters.length === 0) {
    const origin: ReaderProgressAnchorPosition = { chapterIndex: 0, paragraphIndex: 0 };
    return { resumeAnchor: origin, furthestAnchor: origin };
  }
  const slot = clampChapterIndex(input.chapterSlot, chapters.length);
  const chapter = chapters[slot];
  const currentChapterIndex = chapterIndexAt(chapters, slot);
  const paragraphCount = chapter?.paragraphCount ?? 0;
  const lastParagraphIndex = Math.max(0, paragraphCount - 1);
  const clampedResume = clampParagraphIndex(input.resumeParagraphIndex, paragraphCount);

  const isLastChapter = slot === chapters.length - 1;
  const reachedBookEnd = input.reachedBookEnd === true;
  const readEndParagraphIndex =
    chapters.length === 1 && paragraphCount === 1 ? 1 : lastParagraphIndex;

  // resume：末章真正到底时表达完读（1 章 1 段书保存 1），否则记录当前段。
  const resumeParagraphIndex =
    isLastChapter && reachedBookEnd ? readEndParagraphIndex : clampedResume;
  const resumeAnchor: ReaderProgressAnchorPosition = {
    chapterIndex: currentChapterIndex,
    paragraphIndex: resumeParagraphIndex,
  };

  // furthest：核心保护——末章未真正到底且已进末段时严禁推进（见内核函数）。
  let furthest: ReaderProgressAnchorPosition;
  if (isLastChapter && !reachedBookEnd) {
    const protectedPosition = resolveProtectedLastChapterParagraphIndex(
      chapters,
      slot,
      clampedResume,
      lastParagraphIndex,
    );
    if (protectedPosition.isPrevChapter) {
      // 末章仅 1 段且有上一章：停在上一章末段（真实章号取上一章槽位）。
      const prevChapter = chapters[slot - 1];
      furthest = {
        chapterIndex: prevChapter?.chapterIndex ?? 0,
        paragraphIndex: Math.max(0, (prevChapter?.paragraphCount ?? 0) - 1),
      };
    } else {
      furthest = {
        chapterIndex: currentChapterIndex,
        paragraphIndex: protectedPosition.paragraphIndex,
      };
    }
  } else {
    const furthestParagraphIndex =
      isLastChapter && reachedBookEnd ? readEndParagraphIndex : clampedResume;
    furthest = {
      chapterIndex: currentChapterIndex,
      paragraphIndex: furthestParagraphIndex,
    };
  }

  return { resumeAnchor, furthestAnchor: furthest };
}
