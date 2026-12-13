/**
 * 书房 / 今日 / 详情三处的视图模型映射（VAN-240）。
 *
 * 单一真源：`LibraryBookSummary` / `LibraryBookDetail` 来自 SQLite 聚合；
 * 本文件只做纯函数映射，把真实统计与节选交给既有 UI 组件，绝不引入假数据。
 */
import type {
  BookDetailChapter,
  BookDetailItem,
  BookDetailPack,
  ShelfMorphBook,
  VinylShelfBook,
} from '../components';
import type { LibraryBookDetail, LibraryBookSummary } from '../db/library-store';

/** 生成一句话状态：纯题包看掌握题，有正文看阅读进度。 */
function captionFor(book: LibraryBookSummary): string {
  const percent = Math.round(book.progress * 100);
  if (book.chapterCount === 0 && book.questionCount > 0) {
    return `${book.masteredQuestionCount} / ${book.questionCount} 题已掌握`;
  }
  if (percent >= 100) {
    return '已读完';
  }
  if (percent <= 0) {
    return `共 ${book.chapterCount} 章 · 尚未开读`;
  }
  return `读了 ${percent}%`;
}

/** 一句话简介：优先真实 summary，其次由统计生成。 */
function introFor(book: LibraryBookSummary): string {
  if (book.summary !== null && book.summary.trim().length > 0) {
    return book.summary.trim();
  }
  if (book.chapterCount === 0) {
    return book.questionCount > 0
      ? `纯题包 · ${book.questionCount} 道练习题`
      : '本地藏书 · 暂无正文';
  }
  const parts = [`${book.chapterCount} 章`, `${book.paragraphCount} 段`];
  if (book.questionCount > 0) {
    parts.push(`${book.questionCount} 道题`);
  }
  return parts.join(' · ');
}

/** 汇总 → 详情页基础数据（章节与题包由 `withBookDetail` 补齐）。 */
export function toBookDetailItem(book: LibraryBookSummary): BookDetailItem {
  return {
    bookId: book.id,
    title: book.title,
    author: book.author,
    progress: book.progress,
    caption: captionFor(book),
    intro: introFor(book),
    excerpt: book.excerpt,
    hue: book.hue,
    motif: book.motif,
    stats: {
      readChapterCount: book.readChapterCount,
      chapterCount: book.chapterCount,
      masteredQuestionCount: book.masteredQuestionCount,
      questionCount: book.questionCount,
      highlightCount: book.highlightCount,
    },
  };
}

/** 详情 → 完整详情数据（章节清单、题包绑定状态与真实统计）。 */
export function withBookDetail(detail: LibraryBookDetail): BookDetailItem {
  const chapters: BookDetailChapter[] = detail.chapters.map((chapter) => ({
    id: chapter.id,
    chapterIndex: chapter.chapterIndex,
    title: chapter.title,
    paragraphCount: chapter.paragraphCount,
    charCount: chapter.charCount,
  }));
  const pack: BookDetailPack | null =
    detail.pack === null
      ? null
      : {
          packId: detail.pack.packId,
          packVersion: detail.pack.packVersion,
          questionCount: detail.pack.questionCount,
          cardCount: detail.pack.cardCount,
        };
  return {
    ...toBookDetailItem(detail),
    chapters,
    pack,
  };
}

/** 汇总 → 3D 透视书架条目。 */
export function toVinylShelfBook(book: LibraryBookSummary): VinylShelfBook {
  return {
    bookId: book.id,
    title: book.title,
    author: book.author,
    progress: book.progress,
    intro: introFor(book),
    hue: book.hue,
    motif: book.motif,
  };
}

/** 汇总 → 海报架 / 详单条目。 */
export function toShelfMorphBook(book: LibraryBookSummary): ShelfMorphBook {
  return {
    bookId: book.id,
    title: book.title,
    progress: book.progress,
    caption: captionFor(book),
    hue: book.hue,
    motif: book.motif,
  };
}
