/**
 * SRS 复习队列的确定性重放（VAN-230）。
 *
 * 输入是客户端本地事件流（含已同步 `serverSeq` 与离线 `serverSeq === null`
 * 的混排），输出纯函数的复习项状态。所有「排期」只依赖事件自带的
 * `localDate`，绝不读取系统时间。
 *
 * 平台无关：日期计算使用 Howard Hinnant 的 civil-from-days /
 * days-from-civil 纯整数算法，不依赖任何宿主日期对象、本地化 API、Node
 * 专属模块或宿主时区，可运行于 Hermes、Cloudflare Workers 与 Node。
 *
 * 排序确定性：
 * 1. 已确认（serverSeq !== null）严格排在未确认之前；
 * 2. 已确认内部 serverSeq ASC -> localSeq ASC -> clientEventId 码点序；
 * 3. 未确认内部 localSeq ASC -> clientEventId 码点序。
 * 字符串比较只用 `<` / `>`，禁止使用依赖运行环境 locale 的本地化比较。
 */

/** 复习项状态：进行中 / 手动暂停 / 已掌握。 */
export type ReviewItemStatus = 'active' | 'paused' | 'mastered';

/** 题型。 */
export type ReviewQuestionType = 'single_choice' | 'true_false' | 'subjective';

/** 判分状态：已判分 / 证据不足（一律视为答错）。 */
export type AnswerGradingStatus = 'graded' | 'insufficient_evidence';

/** 答题事件载荷。 */
export interface QuizAttemptReplayPayload {
  readonly questionId: string;
  readonly questionType: ReviewQuestionType;
  readonly status: AnswerGradingStatus;
  readonly isCorrect: boolean | null;
  readonly aiScore: number | null;
  readonly selfRatedMastered: boolean;
}

/** 复习控制事件载荷（仅暂停 / 恢复，不改变答题记录）。 */
export interface ReviewControlReplayPayload {
  readonly questionId: string;
  readonly action: 'pause' | 'resume';
}

/** 所有重放事件的公共字段。 */
export interface ReviewReplayEventBase {
  readonly clientEventId: string;
  /** 服务器确认序号；离线未确认时为 null。 */
  readonly serverSeq: number | null;
  /** 客户端本地发生序号。 */
  readonly localSeq: number;
  /** 事件自带的答题日（answeredLocalDate），YYYY-MM-DD。 */
  readonly localDate: string;
}

/** 可重放事件：答题或复习控制。 */
export type ReviewReplayEvent =
  | (ReviewReplayEventBase & {
      readonly type: 'quiz_attempt';
      readonly payload: QuizAttemptReplayPayload;
    })
  | (ReviewReplayEventBase & {
      readonly type: 'review_control';
      readonly payload: ReviewControlReplayPayload;
    });

/** 单题复习状态（不可变）。 */
export interface ReviewItemState {
  readonly questionId: string;
  readonly stage: number;
  readonly status: ReviewItemStatus;
  readonly nextReviewDate: string | null;
  readonly wrongCount: number;
}

/** 最高复习阶段；达到即掌握，不再排期。 */
export const MAX_REVIEW_STAGE = 4;

/** `YYYY-MM-DD` 的严格形状（月份 / 日期位数固定，不允许空白）。 */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 判断公历闰年（含 400 年周期；年份 0 视为闰年）。 */
function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** 公历月份天数；调用方保证 month 在 1..12。 */
function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    return 30;
  }
  return 31;
}

/**
 * 阶段 -> 复习间隔（天）：0 及以下 => 2；1 => 4；2 => 7；3 及以上 => 14。
 * 非有限值（NaN / Infinity）兜底为 stage 0；其他非整数先 `Math.floor`。
 */
export function reviewIntervalForStage(stage: number): number {
  if (!Number.isFinite(stage)) {
    return 2;
  }
  const normalized = Math.floor(stage);
  if (normalized <= 0) {
    return 2;
  }
  if (normalized === 1) {
    return 4;
  }
  if (normalized === 2) {
    return 7;
  }
  return 14;
}

/** 严格校验 `YYYY-MM-DD` 且日期在公历中真实存在（闰年正确）。 */
export function isValidCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12) {
    return false;
  }
  return day >= 1 && day <= daysInMonth(year, month);
}

/** Howard Hinnant days-from-civil：公历日期 -> 1970-01-01 起的天数。 */
function daysFromCivil(year: number, month: number, day: number): number {
  const adjustedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(adjustedYear / 400);
  const yearOfEra = adjustedYear - era * 400; // [0, 399]
  const adjustedMonth = month > 2 ? month - 3 : month + 9; // [0, 11]
  const dayOfYear = Math.floor((153 * adjustedMonth + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

/** Howard Hinnant civil-from-days：天数 -> 公历日期（纯整数）。 */
function civilFromDays(daysSinceEpoch: number): { year: number; month: number; day: number } {
  const shifted = daysSinceEpoch + 719468;
  const era = Math.floor(shifted / 146097);
  const dayOfEra = shifted - era * 146097; // [0, 146096]
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36524) -
      Math.floor(dayOfEra / 146096)) /
      365,
  );
  const year = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const adjustedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * adjustedMonth + 2) / 5) + 1;
  const month = adjustedMonth < 10 ? adjustedMonth + 3 : adjustedMonth - 9;
  return { year: month <= 2 ? year + 1 : year, month, day };
}

/** 两位补零。 */
function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * 在某个日历日上加减整数天，返回 `YYYY-MM-DD`。
 *
 * 纯整数算术，不读取任何系统时钟或本地化数据。输入日期非法或
 * days 不是整数一律抛 `RangeError`；结果年份必须仍落在 0000..9999
 * （保证输出固定 4 位年份），否则同样抛 `RangeError`。
 */
export function addCalendarDays(localDate: string, days: number): string {
  if (!isValidCalendarDate(localDate)) {
    throw new RangeError(`addCalendarDays: 非法日历日期 ${JSON.stringify(localDate)}`);
  }
  if (!Number.isInteger(days)) {
    throw new RangeError(`addCalendarDays: 天数必须为整数 ${String(days)}`);
  }
  const year = Number(localDate.slice(0, 4));
  const month = Number(localDate.slice(5, 7));
  const day = Number(localDate.slice(8, 10));
  const result = civilFromDays(daysFromCivil(year, month, day) + days);
  if (result.year < 0 || result.year > 9999) {
    throw new RangeError(
      `addCalendarDays: 结果年份超出 0000-9999 范围 ${JSON.stringify(localDate)} ${String(days)}`,
    );
  }
  return `${String(result.year).padStart(4, '0')}-${padTwo(result.month)}-${padTwo(result.day)}`;
}

/**
 * 判定单次答题是否算「答对」。
 *
 * - `status !== 'graded'` 一律答错（证据不足不能计入正确）；
 * - 主观题：AI 分 >= 7 或自评已掌握；
 * - 客观题：`isCorrect === true`。
 */
export function isAnswerCorrect(payload: QuizAttemptReplayPayload): boolean {
  if (payload.status !== 'graded') {
    return false;
  }
  if (payload.questionType === 'subjective') {
    return (payload.aiScore !== null && payload.aiScore >= 7) ||
      payload.selfRatedMastered === true;
  }
  return payload.isCorrect === true;
}

/** 码点字典序比较（不使用依赖 locale 的本地化比较）。 */
function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/** 事件确定性比较器：已确认优先，再按序号 / 本地序号 / 事件 id。 */
function compareReviewEvents(a: ReviewReplayEvent, b: ReviewReplayEvent): number {
  if (a.serverSeq !== null && b.serverSeq !== null) {
    if (a.serverSeq !== b.serverSeq) {
      return a.serverSeq - b.serverSeq;
    }
    if (a.localSeq !== b.localSeq) {
      return a.localSeq - b.localSeq;
    }
    return compareStrings(a.clientEventId, b.clientEventId);
  }
  if (a.serverSeq !== null) {
    return -1;
  }
  if (b.serverSeq !== null) {
    return 1;
  }
  if (a.localSeq !== b.localSeq) {
    return a.localSeq - b.localSeq;
  }
  return compareStrings(a.clientEventId, b.clientEventId);
}

/**
 * 返回确定性排序的新数组，并按 `clientEventId` 幂等去重。
 *
 * 去重发生在排序之后：同一 id 只保留排序后的第一条（已确认优先），
 * 避免 SQLite `ORDER BY server_seq` 把 NULL 排在最前导致离线事件
 * 抢先覆盖已确认事件。输入数组不被修改。
 */
export function sortReviewEvents(events: readonly ReviewReplayEvent[]): ReviewReplayEvent[] {
  const sorted = [...events].sort(compareReviewEvents);
  const seen = new Set<string>();
  const unique: ReviewReplayEvent[] = [];
  for (const event of sorted) {
    if (seen.has(event.clientEventId)) {
      continue;
    }
    seen.add(event.clientEventId);
    unique.push(event);
  }
  return unique;
}

/** 先校验所有事件的 localDate，避免半应用状态。 */
function assertValidEventDates(events: readonly ReviewReplayEvent[]): void {
  for (const event of events) {
    if (!isValidCalendarDate(event.localDate)) {
      throw new RangeError(
        `replayReviewItems: 事件 ${event.clientEventId} 的 localDate 非法 ${JSON.stringify(
          event.localDate,
        )}`,
      );
    }
  }
}

/** 是否掌握：`stage` 达到 `MAX_REVIEW_STAGE` 时固定为 mastered 且无下次日期。 */
function masteredState(item: ReviewItemState): ReviewItemState {
  return {
    questionId: item.questionId,
    stage: MAX_REVIEW_STAGE,
    status: 'mastered',
    nextReviewDate: null,
    wrongCount: item.wrongCount,
  };
}

/** 应用一条答题事件。 */
function applyQuizAttempt(
  items: Map<string, ReviewItemState>,
  event: ReviewReplayEventBase & {
    readonly type: 'quiz_attempt';
    readonly payload: QuizAttemptReplayPayload;
  },
): void {
  const { questionId } = event.payload;
  const existing = items.get(questionId);
  const correct = isAnswerCorrect(event.payload);

  if (existing === undefined) {
    if (correct) {
      // 首答即对：绝不进入错题复习队列。
      return;
    }
    items.set(questionId, {
      questionId,
      stage: 0,
      status: 'active',
      nextReviewDate: addCalendarDays(event.localDate, reviewIntervalForStage(0)),
      wrongCount: 1,
    });
    return;
  }

  if (correct) {
    if (existing.status === 'active') {
      const nextStage = existing.stage + 1;
      if (nextStage >= MAX_REVIEW_STAGE) {
        items.set(questionId, masteredState(existing));
        return;
      }
      items.set(questionId, {
        questionId,
        stage: nextStage,
        status: 'active',
        nextReviewDate: addCalendarDays(event.localDate, reviewIntervalForStage(nextStage)),
        wrongCount: existing.wrongCount,
      });
    }
    // paused：答对绝不推进、绝不取消手动暂停；mastered：保持不变。
    return;
  }

  // 答错：降阶并重新激活（mastered / paused 也不例外）。
  const nextStage = Math.max(0, existing.stage - 1);
  items.set(questionId, {
    questionId,
    stage: nextStage,
    status: 'active',
    nextReviewDate: addCalendarDays(event.localDate, reviewIntervalForStage(nextStage)),
    wrongCount: existing.wrongCount + 1,
  });
}

/** 应用一条复习控制事件。 */
function applyReviewControl(
  items: Map<string, ReviewItemState>,
  event: ReviewReplayEventBase & {
    readonly type: 'review_control';
    readonly payload: ReviewControlReplayPayload;
  },
): void {
  const existing = items.get(event.payload.questionId);
  if (existing === undefined) {
    return;
  }
  if (event.payload.action === 'pause') {
    if (existing.status !== 'mastered') {
      items.set(existing.questionId, { ...existing, status: 'paused' });
    }
    return;
  }
  if (existing.status === 'paused') {
    items.set(existing.questionId, { ...existing, status: 'active' });
  }
}

/**
 * 重放全部事件，返回按 `questionId` 码点升序的复习项数组。
 *
 * 所有 `localDate` 在应用任何事件前统一校验，非法即抛 `RangeError`，
 * 不产生部分写入（纯函数，也不会改动输入）。
 */
export function replayReviewItems(events: readonly ReviewReplayEvent[]): ReviewItemState[] {
  assertValidEventDates(events);
  const items = new Map<string, ReviewItemState>();
  for (const event of sortReviewEvents(events)) {
    if (event.type === 'quiz_attempt') {
      applyQuizAttempt(items, event);
    } else {
      applyReviewControl(items, event);
    }
  }
  return [...items.values()].sort((a, b) => compareStrings(a.questionId, b.questionId));
}

/**
 * 返回在 `asOfLocalDate` 当天或之前到期的进行中复习项。
 *
 * 仅包含 `status === 'active'` 且 `nextReviewDate <= asOfLocalDate` 的项；
 * 暂停 / 已掌握 / 未排期项不出现。按到期日 ASC、再按 questionId
 * 码点升序返回新数组，输入不被修改。
 */
export function getDueReviewItems(
  items: readonly ReviewItemState[],
  asOfLocalDate: string,
): ReviewItemState[] {
  if (!isValidCalendarDate(asOfLocalDate)) {
    throw new RangeError(`getDueReviewItems: 非法日历日期 ${JSON.stringify(asOfLocalDate)}`);
  }
  const due: { readonly item: ReviewItemState; readonly date: string }[] = [];
  for (const item of items) {
    const nextReviewDate = item.nextReviewDate;
    if (item.status !== 'active' || nextReviewDate === null || nextReviewDate > asOfLocalDate) {
      continue;
    }
    due.push({ item, date: nextReviewDate });
  }
  due.sort((a, b) => {
    if (a.date !== b.date) {
      return a.date < b.date ? -1 : 1;
    }
    return compareStrings(a.item.questionId, b.item.questionId);
  });
  return due.map((entry) => entry.item);
}
