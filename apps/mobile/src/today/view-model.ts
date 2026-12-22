/**
 * 今日页纯函数视图模型（VAN-247）。
 *
 * 全文件零 React / 零原生 / 零 SQLite：只把 `db/today-store` 的快照映射成
 * 副行、三列数字、主副 CTA、书见眉题与正文、胶囊回执、行动行与累计行文案，
 * 供 `TodayTab` 与单测直接复用。
 *
 * 容错口径：NaN / 负数 / 非整数一律按 0；空串按占位；任何输入都不抛错。
 */
import type {
  TodayCumulativeStats,
  TodayInspirationView,
  TodayRecommendation,
  TodaySnapshot,
} from '../db/today-store';

/** 「5 题随堂微练」的兜底题量（与 `db/today-store` 的 TODAY_QUICK_PRACTICE_LIMIT 对齐）。 */
const FALLBACK_QUICK_PRACTICE_LIMIT = 5;

/** 周几标签，索引与 `Date#getDay()` 一致（0 = 周日）。 */
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/** 非法日期回落文案。 */
const TODAY_FALLBACK = '今天';

/** 胶囊回执里金句的最大展示码点数，超出补省略号。 */
const TOAST_QUOTE_MAX_CHARS = 18;

/** 非负整数收敛：非有限值 / 负数 / 非整数一律按 0。 */
function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/** 正整数收敛：非法或非正数返回 null（用于题量这类必须大于 0 的配置）。 */
function positiveIntOrNull(value: unknown): number | null {
  const safe = safeCount(value);
  return safe > 0 ? safe : null;
}

/** 去首尾空白；空串 / 全空白返回 null。 */
function trimmedOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 日期解析结果：只保留可展示的年月日与周几。 */
interface LocalDateParts {
  readonly month: number;
  readonly day: number;
  readonly weekdayIndex: number;
}

/**
 * 以**本机时区**解析 `YYYY-MM-DD`（不用 UTC 偏移，避免跨时区跑到前一天）。
 *
 * 严格校验：格式、月日范围、以及「真实存在的日期」（如 2026-02-30 判非法）。
 */
function parseLocalDate(localDate: string): LocalDateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return { month, day, weekdayIndex: date.getDay() };
}

/** `YYYY-MM-DD` → `12月14日 · 周三`；非法日期回落 `今天`。 */
export function formatTodayDate(localDate: string): string {
  const parts = parseLocalDate(localDate);
  if (parts === null) {
    return TODAY_FALLBACK;
  }
  const weekday = WEEKDAY_LABELS[parts.weekdayIndex] ?? TODAY_FALLBACK;
  return `${parts.month}月${parts.day}日 · ${weekday}`;
}

/** 台呢副行：`12月14日 · 周三 · 2 册在读 · 累计已练 34 题 · 领悟 6 卡`。 */
export function buildTodaySubtitle(input: {
  readonly asOfLocalDate: string;
  readonly activeBookCount: number;
  readonly cumulative: TodayCumulativeStats;
}): string {
  const date = formatTodayDate(input.asOfLocalDate);
  const activeBooks = safeCount(input.activeBookCount);
  const answered = safeCount(input.cumulative?.answeredAttemptCount);
  const understood = safeCount(input.cumulative?.understoodCardCount);
  return `${date} · 在读 ${activeBooks} 本 · 累计已练 ${answered} 题 · 知识卡 ${understood} 张`;
}

/** 三列数字：连续学习（天）/ 本周积分（分）/ 到期复习（道）。 */
export function buildFigureItems(
  snapshot: Pick<TodaySnapshot, 'streakDays' | 'weeklyPoints' | 'dueReviewCount'>,
): readonly {
  readonly value: string;
  readonly unit: string;
  readonly label: string;
}[] {
  return [
    { value: `${safeCount(snapshot.streakDays)}`, unit: '天', label: '连续学习' },
    { value: `${safeCount(snapshot.weeklyPoints)}`, unit: '分', label: '本周积分' },
    { value: `${safeCount(snapshot.dueReviewCount)}`, unit: '道', label: '到期复习' },
  ];
}

/** 主线主按钮文案：续读带章节，起读只带书名，无推荐引导去书房。 */
export function buildPrimaryCta(recommendation: TodayRecommendation | null): string {
  if (recommendation === null) {
    return '去书房挑一本书';
  }
  const bookTitle = trimmedOrNull(recommendation.bookTitle) ?? '这本书';
  if (recommendation.kind === 'start_reading') {
    return `开始读《${bookTitle}》`;
  }
  const chapterIndex = Number.isInteger(recommendation.chapterIndex)
    ? Math.max(0, recommendation.chapterIndex)
    : 0;
  return `继续读《${bookTitle}》· 第 ${chapterIndex + 1} 章`;
}

/** 主线副按钮：有到期错题先复习，否则做 5 题随堂微练。 */
export function buildSecondaryCta(
  snapshot: Pick<TodaySnapshot, 'dueReviewCount' | 'quickPracticeLimit'>,
): { readonly kind: 'review' | 'quick'; readonly label: string } {
  const due = safeCount(snapshot.dueReviewCount);
  if (due > 0) {
    return { kind: 'review', label: `复习 ${due} 道到期错题` };
  }
  const limit = positiveIntOrNull(snapshot.quickPracticeLimit) ?? FALLBACK_QUICK_PRACTICE_LIMIT;
  return { kind: 'quick', label: `${limit} 题小测` };
}

/** 书见卡眉题：无章节落点时只给书名，有落点时追加章节标签。 */
export function buildInspirationTitle(
  inspiration: Pick<TodayInspirationView, 'bookTitle' | 'chapterLabel'>,
): string {
  const bookTitle = trimmedOrNull(inspiration.bookTitle) ?? '这本书';
  const chapterLabel = trimmedOrNull(inspiration.chapterLabel);
  return chapterLabel === null
    ? `每日一句 · 《${bookTitle}》`
    : `每日一句 · 《${bookTitle}》 · ${chapterLabel}`;
}

/** 导读正文：用户感悟优先于书里自带的导读；都为空返回 null（不渲染空段）。 */
export function buildInspirationBody(
  inspiration: Pick<TodayInspirationView, 'note' | 'userNote'>,
): string | null {
  const userNote = trimmedOrNull(inspiration.userNote);
  if (userNote !== null) {
    return userNote;
  }
  return trimmedOrNull(inspiration.note);
}

/** 胶囊里的金句摘要：按码点截断，超长补省略号。 */
function toastQuote(quote: string): string {
  const trimmed = trimmedOrNull(quote);
  if (trimmed === null) {
    return '这句';
  }
  const codePoints = Array.from(trimmed);
  return codePoints.length <= TOAST_QUOTE_MAX_CHARS
    ? trimmed
    : `${codePoints.slice(0, TOAST_QUOTE_MAX_CHARS).join('')}…`;
}

/** 收藏 / 取消收藏的胶囊回执。 */
export function buildFavoriteToast(input: {
  readonly kind: 'saved' | 'removed' | 'unavailable';
  readonly quote: string;
}): { readonly message: string; readonly kind: 'score' | 'poke' } {
  if (input.kind === 'saved') {
    return {
      message: `已把这句收进我的金句：「${toastQuote(input.quote)}」`,
      kind: 'score',
    };
  }
  if (input.kind === 'removed') {
    return { message: '已把这句移出我的金句', kind: 'poke' };
  }
  return { message: '这句暂无原文落点，暂时收不进我的金句', kind: 'poke' };
}

/** 感悟保存的胶囊回执：空感悟由调用方提前拦截，这里只给文案。 */
export function buildNoteToast(input: {
  readonly saved: boolean;
  readonly quote: string;
}): { readonly message: string; readonly kind: 'score' | 'poke' } {
  if (!input.saved) {
    return { message: '先写几句感悟，再收进我的金句', kind: 'poke' };
  }
  return {
    message: `感悟已收进我的金句，这句也一起收藏了：「${toastQuote(input.quote)}」`,
    kind: 'score',
  };
}

/** 行动行固定标题（顺序：reading / practice / checkin）。 */
const ACTION_TITLES = {
  reading: '读满 3 分钟',
  practice: '完成今日练习',
  checkin: '记一条「读书打卡」',
} as const;

/** 三项轻行动行：标题固定，meta 直接取快照，顺序固定。 */
export function buildActionRows(
  actions: TodaySnapshot['actions'],
): readonly {
  readonly id: 'reading' | 'practice' | 'checkin';
  readonly title: string;
  readonly meta: string;
  readonly done: boolean;
}[] {
  return [
    {
      id: 'reading',
      title: ACTION_TITLES.reading,
      meta: typeof actions?.reading?.meta === 'string' ? actions.reading.meta : '',
      done: actions?.reading?.done === true,
    },
    {
      id: 'practice',
      title: ACTION_TITLES.practice,
      meta: typeof actions?.practice?.meta === 'string' ? actions.practice.meta : '',
      done: actions?.practice?.done === true,
    },
    {
      id: 'checkin',
      title: ACTION_TITLES.checkin,
      meta: typeof actions?.checkin?.meta === 'string' ? actions.checkin.meta : '',
      done: actions?.checkin?.done === true,
    },
  ];
}

/** 「换一条」只在有灵感且池子不止一条时可用（单条池子换出来还是自己）。 */
export function canRotateInspiration(
  inspiration: Pick<TodayInspirationView, 'totalCount'> | null,
): boolean {
  return inspiration !== null && safeCount(inspiration.totalCount) > 1;
}

/* ------------------------------------------------------------------ */
/* 我的打卡回看（T-M5-UX2 / F1）                                       */
/* ------------------------------------------------------------------ */

/** 非法回看日期回落文案。 */
export const CHECKIN_HISTORY_DATE_FALLBACK = '日期未知';

/** 回看列表日期：`2026年12月22日 · 周二`（含年份，跨年回看不会混淆）。 */
export function formatCheckinHistoryDate(localDate: string): string {
  const parts = parseLocalDate(localDate);
  if (parts === null) {
    return CHECKIN_HISTORY_DATE_FALLBACK;
  }
  const year = localDate.slice(0, 4);
  const weekday = WEEKDAY_LABELS[parts.weekdayIndex];
  return weekday === undefined
    ? `${year}年${parts.month}月${parts.day}日`
    : `${year}年${parts.month}月${parts.day}日 · ${weekday}`;
}

/** 回看列表数据源（来自 `db/checkin-store` 的本地打卡记录）。 */
export interface CheckinHistorySource {
  readonly clientEventId: string;
  readonly localDate: string;
  readonly bookTitle: string | null;
  readonly note: string | null;
  readonly sharedToClub: boolean;
}

/** 回看列表展示行。 */
export interface CheckinHistoryRow {
  readonly id: string;
  readonly dateLabel: string;
  readonly bookLabel: string;
  readonly noteLabel: string;
  readonly shareLabel: string;
  readonly sharedToClub: boolean;
}

/**
 * 把本地打卡记录映射成回看列表展示行（保持传入的日期倒序）。
 * - 书名缺失时回落「未关联书目」；
 * - 内容为空时回落「没有附文字」；
 * - 是否可见按真实落库的 `sharedToClub` 展示。
 */
export function buildCheckinHistoryRows(
  entries: readonly CheckinHistorySource[],
): readonly CheckinHistoryRow[] {
  return entries.map((entry) => {
    const bookTitle = trimmedOrNull(entry.bookTitle);
    const note = trimmedOrNull(entry.note);
    return {
      id: entry.clientEventId,
      dateLabel: formatCheckinHistoryDate(entry.localDate),
      bookLabel: bookTitle === null ? '未关联书目' : `《${bookTitle}》`,
      noteLabel: note === null ? '没有附文字' : note,
      shareLabel: entry.sharedToClub ? '对书友可见' : '仅自己可见',
      sharedToClub: entry.sharedToClub,
    };
  });
}

/* ------------------------------------------------------------------ */
/* 打卡提交（T-M5-UX2 / F6 + E）                                       */
/* ------------------------------------------------------------------ */

/** 打卡分享选择：与 `saveCheckin` 的选项对象结构一致。 */
export interface CheckinShareChoice {
  readonly sharedToClub: boolean;
}

/** 打卡提交判定结果。 */
export type CheckinSubmitRequest =
  | {
      readonly kind: 'empty';
      readonly toast: { readonly message: string; readonly kind: 'poke' };
    }
  | {
      readonly kind: 'save';
      readonly note: string;
      readonly shareChoice: CheckinShareChoice | undefined;
    };

/**
 * 打卡提交纯判定（F6 空打卡提示 + E 组可见性）：
 * - 去空白后为空：不发请求，返回「先写一句再保存」提示；
 * - 已加入书院：默认共享给书友，`onlyMe` 打开时显式 `{ sharedToClub: false }`；
 * - 未加入书院：不传分享选择，由数据层默认保存为 `false`。
 */
export function buildCheckinSubmitRequest(input: {
  readonly draft: string;
  readonly joinedClub: boolean;
  readonly onlyMe: boolean;
}): CheckinSubmitRequest {
  const note = typeof input.draft === 'string' ? input.draft.trim() : '';
  if (note.length === 0) {
    return { kind: 'empty', toast: { message: '先写一句再保存', kind: 'poke' } };
  }
  if (input.joinedClub) {
    return { kind: 'save', note, shareChoice: { sharedToClub: !input.onlyMe } };
  }
  return { kind: 'save', note, shareChoice: undefined };
}

/** 累计沉淀行：`累计已练 34 题 · 领悟 6 卡 · 完成 3 场对练 · 收藏 12 句`，全 0 返回 ''。 */
export function buildCumulativeLine(cumulative: TodayCumulativeStats): string {
  const parts: string[] = [];
  const answered = safeCount(cumulative?.answeredAttemptCount);
  const understood = safeCount(cumulative?.understoodCardCount);
  const roleplay = safeCount(cumulative?.roleplaySessionCount);
  const favorites = safeCount(cumulative?.favoriteHighlightCount);
  if (answered > 0) {
    parts.push(`累计已练 ${answered} 题`);
  }
  if (understood > 0) {
    parts.push(`知识卡 ${understood} 张`);
  }
  if (roleplay > 0) {
    parts.push(`完成 ${roleplay} 场对练`);
  }
  if (favorites > 0) {
    parts.push(`收藏 ${favorites} 句`);
  }
  return parts.join(' · ');
}
