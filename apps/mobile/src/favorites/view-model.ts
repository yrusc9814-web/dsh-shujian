/**
 * 收藏金句本纯函数视图模型（VAN-247）。
 *
 * 全文件零 React / 零 SQLite / 零原生 import：只把 `db/highlight-store` 给出的
 * `FavoriteHighlightRecord` 映射成筛选器、眉题、摘要与空态文案，供覆盖层与单测
 * 直接复用。单测见 `__tests__/view-model.test.ts`（不连库、不 mock）。
 */
import type { FavoriteHighlightRecord } from '../db/highlight-store';
import { favoriteShareLabel as favoriteShareLabelBase } from '../reader/share-state';

/** 顶部横向筛选的「一本书」条目。 */
export interface FavoriteBookFilter {
  readonly bookId: string;
  readonly title: string;
  readonly count: number;
}

/** `truncateQuote` 的默认字数上限（按 Unicode 码点计）。 */
const DEFAULT_MAX_CHARS = 96;

/** 省略号：截断后补在末尾，不计入 `maxChars`。 */
const ELLIPSIS = '…';

/**
 * 按书分组：保持传入顺序首次出现序，`count` 为该书画线数。
 *
 * 同一 `bookId` 只产出一条，标题取首次出现时的书名（书改名不会让同书分裂成两枚 chip）。
 */
export function buildFavoriteBookFilters(
  items: readonly FavoriteHighlightRecord[],
): readonly FavoriteBookFilter[] {
  const order: string[] = [];
  const titles = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!titles.has(item.bookId)) {
      titles.set(item.bookId, item.bookTitle);
      order.push(item.bookId);
      counts.set(item.bookId, 1);
      continue;
    }
    counts.set(item.bookId, (counts.get(item.bookId) ?? 0) + 1);
  }
  return order.map((bookId) => ({
    bookId,
    title: titles.get(bookId) ?? '',
    count: counts.get(bookId) ?? 0,
  }));
}

/** `bookId` 为 null → 全部；找不到该书 → 空数组（书被删空后的兜底由调用方回落「全部」）。 */
export function filterFavoriteQuotes(
  items: readonly FavoriteHighlightRecord[],
  bookId: string | null,
): readonly FavoriteHighlightRecord[] {
  if (bookId === null) {
    return items;
  }
  return items.filter((item) => item.bookId === bookId);
}

/** `《书名》· 第 3 章`（`chapterIndex` 从 0 起，展示 +1）。 */
export function favoriteQuoteEyebrow(
  item: Pick<FavoriteHighlightRecord, 'bookTitle' | 'chapterIndex'>,
): string {
  return `《${item.bookTitle}》· 第 ${item.chapterIndex + 1} 章`;
}

/** 把 `maxChars` 收敛成正整数；缺省 / 非有限 / 非正数一律回落 96。 */
function normalizeMaxChars(maxChars: number | undefined): number {
  if (maxChars === undefined) {
    return DEFAULT_MAX_CHARS;
  }
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return DEFAULT_MAX_CHARS;
  }
  return Math.max(1, Math.floor(maxChars));
}

/**
 * 金句摘要：按 Unicode 码点截断，超长补省略号（默认 `maxChars` 96，非正数回落 96）。
 *
 * 用 `Array.from` 按码点切分，emoji / 生僻字不会被截成半个代理对；空白原样保留。
 */
export function truncateQuote(quote: string, maxChars?: number): string {
  const limit = normalizeMaxChars(maxChars);
  const codePoints = Array.from(quote);
  if (codePoints.length <= limit) {
    return quote;
  }
  return `${codePoints.slice(0, limit).join('')}${ELLIPSIS}`;
}

/**
 * 拆出用户感悟与 AI 伴读笔记：各自取第一条非空 `body`（trim 后非空），没有就 null。
 *
 * 顺序无关：输入即使 AI 在前、用户在後，也按 `source` 归位；全空返回两个 null。
 */
export function splitFavoriteNotes(
  notes: FavoriteHighlightRecord['notes'],
): { readonly user: string | null; readonly ai: string | null } {
  let user: string | null = null;
  let ai: string | null = null;
  for (const note of notes) {
    const body = note.body.trim();
    if (body.length === 0) {
      continue;
    }
    if (note.source === 'user') {
      if (user === null) {
        user = body;
      }
      continue;
    }
    if (note.source === 'ai_companion' && ai === null) {
      ai = body;
    }
  }
  return { user, ai };
}

/** 空状态文案：「还没有收藏的句子。阅读时点按段落收藏，或在今日书见点亮红心，都会收进这里。」 */
export function favoriteEmptyCopy(): string {
  return '还没有收藏的句子。阅读时点按段落收藏，或在每日一句点亮红心，都会收进这里。';
}

/** 总条数标签：`共 N 条金句`（负数 / 非整数按 0）。 */
export function favoriteCountLabel(count: number): string {
  const safe = Number.isInteger(count) && count > 0 ? count : 0;
  return `共 ${safe} 条金句`;
}

/**
 * 章节落点是否可跳原文：必须同时满足「划线仍锚定在活跃正文」与
 * `chapterIndex` / `paragraphIndex` 为合法的非负整数。
 *
 * `anchored` 由 `db/highlight-store` 结合当前活跃章节哈希 / 段落数与书包版本
 * 实算：章节改写后转入历史汇总的收藏金句一律 `anchored === false`，
 * 此时禁用精确跳段，绝不跳到错位的新正文。
 *
 * 段落是否真的存在越界交给阅读器兜底（书版本可能已变化）。
 */
export function canOpenFavoriteSource(
  item: Pick<FavoriteHighlightRecord, 'chapterIndex' | 'paragraphIndex' | 'anchored'>,
): boolean {
  return (
    item.anchored === true &&
    Number.isInteger(item.chapterIndex) &&
    item.chapterIndex >= 0 &&
    Number.isInteger(item.paragraphIndex) &&
    item.paragraphIndex >= 0
  );
}

/**
 * 无法跳原文时的温和标记文案（章节改写 / 归档 / 版本不兼容的历史收藏）。
 *
 * 只在 `anchored === false` 时展示，绝不使用报错口吻。
 */
export function favoriteDetachedLabel(): string {
  return '原文已更新 · 历史收藏';
}

/**
 * 金句本卡片上的共享状态（T-M5-UX1 / 小问题-4）：`sharedToClub` 为 true 写「已共享给书友」，
 * 否则写「仅自己可见」。与阅读器面板共用 `reader/share-state` 里的同一份文案，
 * 保证同一条划线在两处说法一致。
 */
export function favoriteShareLabel(shared: boolean): string {
  return favoriteShareLabelBase(shared);
}
