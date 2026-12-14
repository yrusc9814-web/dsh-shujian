/**
 * 日常积分计算（VAN-230）：48 小时钳制、单一全局「首次答对」去重、分项 / 单日双重上限、
 * 周冻结与周汇总。
 *
 * 平台约束：不读取宿主时间与本地时区；日期判断全部走 `./calendar` 的纯整数实现，
 * 归属日只由事件自带的 `answeredLocalDate` 与服务端 `receivedAtMs` 决定。本文件无 I/O，
 * 输入数组顺序即事件发生顺序（结果确定性、可重放）。
 */
import { clampScoringDate, isWeekFrozen, toShanghaiWeekStart } from './calendar';
import { DAILY_SCORE_CAPS, DAILY_TOTAL_CAP } from './rules';
import type { DailyScoreKind } from './rules';

/** 参与日常计分的原始事件。 */
export interface DailyScoreEvent {
  readonly eventId: string;
  readonly kind: DailyScoreKind;
  /** 客户端答题日（未钳制），YYYY-MM-DD。 */
  readonly answeredLocalDate: string;
  /** 服务端收到时间（epoch ms）。 */
  readonly receivedAtMs: number;
  /** true = 历史补录：0 分、不计本周学习天数，但消耗首次答对去重。 */
  readonly historical: boolean;
  /** objective_correct / subjective_passed 必填非空；其他 kind 忽略。 */
  readonly questionId?: string | null;
}

/** 单条事件的判定结果。 */
export type DailyScoreAwardStatus =
  | 'awarded'
  | 'historical'
  | 'frozen_week'
  | 'duplicate'
  | 'daily_cap'
  | 'total_cap';

/** 单条事件的计分结论（按输入顺序返回）。 */
export interface DailyScoreAward {
  readonly eventId: string;
  readonly kind: DailyScoreKind;
  readonly questionId: string | null;
  readonly scoringDate: string;
  readonly awardedPoints: number;
  readonly status: DailyScoreAwardStatus;
}

/** 单日汇总（只包含有有效得分的日期）。 */
export interface DailyScoreDay {
  readonly scoringDate: string;
  readonly points: number;
  readonly awardedEvents: number;
}

/** `computeDailyScore` 的结果。 */
export interface DailyScoreResult {
  readonly awards: readonly DailyScoreAward[];
  /** scoringDate ASC，仅含 awardedPoints > 0 的日期。 */
  readonly days: readonly DailyScoreDay[];
  readonly totalPoints: number;
}

/** 单日单种类的累计状态。 */
interface KindDayTotal {
  readonly events: number;
  readonly points: number;
}

/** 单日累计状态。 */
interface DayTotal {
  readonly points: number;
  readonly awardedEvents: number;
}

/** 需要「首次答对」去重的 kind。 */
function isDedupKind(kind: DailyScoreKind): boolean {
  return kind === 'objective_correct' || kind === 'subjective_passed';
}

/** 两位补零。 */
function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Howard Hinnant days-from-civil：公历日期 -> 1970-01-01 起的天数（纯整数、无分支）。 */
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

/**
 * 纯整数「按天推进」加日（本模块仅用于求 weekEnd = weekStart + 6）。
 *
 * 复用 Howard Hinnant 的 civil <-> days 换算，避免逐日循环引入月长 / 闰年分支；
 * 调用方已通过 `toShanghaiWeekStart` 校验入参是合法日期。
 */
function addDaysToCalendarDate(localDate: string, days: number): string {
  const year = Number(localDate.slice(0, 4));
  const month = Number(localDate.slice(5, 7));
  const day = Number(localDate.slice(8, 10));
  const shifted = daysFromCivil(year, month, day) + days + 719468;
  const era = Math.floor(shifted / 146097);
  const dayOfEra = shifted - era * 146097; // [0, 146096]
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36524) -
      Math.floor(dayOfEra / 146096)) /
      365,
  );
  const resultYear = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const adjustedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const resultDay = dayOfYear - Math.floor((153 * adjustedMonth + 2) / 5) + 1;
  const resultMonth = adjustedMonth < 10 ? adjustedMonth + 3 : adjustedMonth - 9;
  const normalizedYear = resultMonth <= 2 ? resultYear + 1 : resultYear;
  return `${String(normalizedYear).padStart(4, '0')}-${padTwo(resultMonth)}-${padTwo(resultDay)}`;
}

/** 组合 (scoringDate, kind) 作为分项计数 / 积分表的键。 */
function kindKey(scoringDate: string, kind: DailyScoreKind): string {
  return `${scoringDate}|${kind}`;
}

/** 把 `YYYY-MM-DD` 键升序展开为日汇总（默认 `sort()` 的码点序即时间序）。 */
function toSortedDays(totals: ReadonlyMap<string, DayTotal>): DailyScoreDay[] {
  return [...totals.keys()].sort().map((scoringDate) => {
    const total = totals.get(scoringDate)!;
    return {
      scoringDate,
      points: total.points,
      awardedEvents: total.awardedEvents,
    };
  });
}

/**
 * 计算一批日常事件的积分。
 *
 * 规则（按输入数组顺序，输入即事件发生顺序）：
 * 1. 每条事件先 `scoringDate = clampScoringDate(answeredLocalDate, receivedAtMs)`；
 *    objective_correct / subjective_passed 必须带 trim 后非空的 questionId，否则 RangeError。
 * 2. 单一全局「首次答对」集合：所有 objective_correct / subjective_passed（无论
 *    historical / frozen / 重复 / 触顶）都消耗一次 questionId；已存在即 duplicate。
 * 3. 判定优先级：historical → frozen_week → duplicate → 当日总分截断 → 分项触顶 → awarded。
 *    当日总分额度耗尽（`DAILY_TOTAL_CAP` 防御性截断）记 `total_cap`；否则分项当日次数达
 *    `maxEventsPerDay`（等价于分项积分达 `maxPointsPerDay`）记 `daily_cap`。两者都是 0 分，
 *    区别只在标签的可诊断性。之所以让 `total_cap` 优先：5 类上限之和恰为 77，若反过来判断，
 *    `total_cap` 永远不可达（77 分时必然所有分项都已触顶）。
 * 4. 单日累计受 `DAILY_TOTAL_CAP` 截断：`awardedPoints` 取分项分值与两项剩余额度的最小值，
 *    因此永不越过 77 分（防御性截断）。
 */
export function computeDailyScore(events: readonly DailyScoreEvent[]): DailyScoreResult {
  const seenQuestionIds = new Set<string>();
  const kindTotals = new Map<string, KindDayTotal>();
  const dayTotals = new Map<string, DayTotal>();
  const awards: DailyScoreAward[] = [];
  let totalPoints = 0;

  for (const event of events) {
    const scoringDate = clampScoringDate(event.answeredLocalDate, event.receivedAtMs);
    let questionId: string | null = null;
    if (isDedupKind(event.kind)) {
      const rawQuestionId = event.questionId;
      if (rawQuestionId === undefined || rawQuestionId === null) {
        throw new RangeError(
          `computeDailyScore: ${event.kind} 事件缺少 questionId（eventId=${JSON.stringify(event.eventId)}）`,
        );
      }
      const trimmedQuestionId = rawQuestionId.trim();
      if (trimmedQuestionId === '') {
        throw new RangeError(
          `computeDailyScore: ${event.kind} 事件的 questionId 为空（eventId=${JSON.stringify(event.eventId)}）`,
        );
      }
      questionId = trimmedQuestionId;
    }

    // 去重名额的消耗先于所有状态判定：historical / frozen / 触顶事件同样占用首次答对名额。
    let isDuplicate = false;
    if (questionId !== null) {
      if (seenQuestionIds.has(questionId)) {
        isDuplicate = true;
      } else {
        seenQuestionIds.add(questionId);
      }
    }

    let status: DailyScoreAwardStatus;
    let awardedPoints = 0;

    if (event.historical) {
      status = 'historical';
    } else if (isWeekFrozen(scoringDate, event.receivedAtMs)) {
      status = 'frozen_week';
    } else if (isDuplicate) {
      status = 'duplicate';
    } else {
      const cap = DAILY_SCORE_CAPS[event.kind];
      const key = kindKey(scoringDate, event.kind);
      const kindTotal = kindTotals.get(key);
      const dayTotal = dayTotals.get(scoringDate);
      const eventsToday = kindTotal?.events ?? 0;
      const kindPointsToday = kindTotal?.points ?? 0;
      const dayPointsToday = dayTotal?.points ?? 0;
      const kindRemainingPoints = cap.maxPointsPerDay - kindPointsToday;
      const dayRemainingPoints = DAILY_TOTAL_CAP - dayPointsToday;
      const atEventLimit = eventsToday >= cap.maxEventsPerDay;
      const atDayCap = dayRemainingPoints <= 0;
      if (atDayCap) {
        // 当日 77 分额度已耗尽：防御性截断优先，标 total_cap。
        status = 'total_cap';
      } else if (atEventLimit) {
        // 分项当日次数（等价于分项积分）触顶。
        status = 'daily_cap';
      } else {
        // 未触次数上限时分项剩余额度恒 >= pointsPerEvent，因此 awardedPoints 必 > 0。
        awardedPoints = Math.min(cap.pointsPerEvent, kindRemainingPoints, dayRemainingPoints);
        status = 'awarded';
        kindTotals.set(key, {
          events: eventsToday + 1,
          points: kindPointsToday + awardedPoints,
        });
        dayTotals.set(scoringDate, {
          points: dayPointsToday + awardedPoints,
          awardedEvents: (dayTotal?.awardedEvents ?? 0) + 1,
        });
        totalPoints += awardedPoints;
      }
    }

    awards.push({
      eventId: event.eventId,
      kind: event.kind,
      questionId,
      scoringDate,
      awardedPoints,
      status,
    });
  }

  return { awards, days: toSortedDays(dayTotals), totalPoints };
}

/** 一周积分汇总。 */
export interface WeeklyScoreSummary {
  readonly weekStart: string;
  readonly weekEnd: string;
  readonly totalPoints: number;
  readonly studyDayCount: number;
  /**
   * 本周有效计分事件中「尚未被云端确认」的条数（M-13）。
   *
   * 需要调用方通过 `options.unackedEventIds` 提供未确认事件 id 集合
   * （客户端从 `sync_outbox` / `server_seq IS NULL` 读出）；未提供时为 0。
   * 这个数字与 `totalPoints` 严格互补：前者是「已计入的得分」，
   * 后者诚实告诉用户「其中还有多少条在等确认」。
   */
  readonly unackedCount: number;
  /** 本周有效日汇总（日期升序）。 */
  readonly days: readonly DailyScoreDay[];
  /** 本周有效计分事件（保持 computeDailyScore 的原顺序）。 */
  readonly awards: readonly DailyScoreAward[];
}

/** `computeWeeklyScoreSummary` 选项。 */
export interface WeeklyScoreSummaryOptions {
  /** 尚未被云端确认的事件 id 集合（用于统计 `unackedCount`）。 */
  readonly unackedEventIds?: ReadonlySet<string>;
}

/**
 * 汇总某个自然周（上海时间周一 00:00 起）的日常积分。
 *
 * `weekStartLocalDate` 必须是周一（`toShanghaiWeekStart` 的结果等于自身），否则 RangeError；
 * `weekEnd = weekStart + 6 天`。只保留 scoringDate 落在 `[weekStart, weekEnd]` 且
 * `awardedPoints > 0` 的 awards：迟到上周事件既不会加进本周，也不会改写上周。
 * `studyDayCount` 为本周有有效计分事件的天数（historical / frozen / duplicate / 触顶不计）。
 */
export function computeWeeklyScoreSummary(
  events: readonly DailyScoreEvent[],
  weekStartLocalDate: string,
  options: WeeklyScoreSummaryOptions = {},
): WeeklyScoreSummary {
  const normalizedWeekStart = toShanghaiWeekStart(weekStartLocalDate);
  if (normalizedWeekStart !== weekStartLocalDate) {
    throw new RangeError(
      `computeWeeklyScoreSummary: weekStart 必须是周一（收到 ${JSON.stringify(weekStartLocalDate)}，所在周周一为 ${JSON.stringify(normalizedWeekStart)}）`,
    );
  }
  const weekEnd = addDaysToCalendarDate(weekStartLocalDate, 6);
  const daily = computeDailyScore(events);
  const awards = daily.awards.filter(
    (award) =>
      award.awardedPoints > 0 &&
      award.scoringDate >= weekStartLocalDate &&
      award.scoringDate <= weekEnd,
  );

  const dayTotals = new Map<string, DayTotal>();
  let totalPoints = 0;
  for (const award of awards) {
    const dayTotal = dayTotals.get(award.scoringDate);
    totalPoints += award.awardedPoints;
    dayTotals.set(award.scoringDate, {
      points: (dayTotal?.points ?? 0) + award.awardedPoints,
      awardedEvents: (dayTotal?.awardedEvents ?? 0) + 1,
    });
  }

  const unackedEventIds = options.unackedEventIds;
  const unackedCount =
    unackedEventIds === undefined
      ? 0
      : awards.reduce(
          (count, award) => (unackedEventIds.has(award.eventId) ? count + 1 : count),
          0,
        );

  const days = toSortedDays(dayTotals);
  return {
    weekStart: weekStartLocalDate,
    weekEnd,
    totalPoints,
    studyDayCount: days.length,
    unackedCount,
    days,
    awards,
  };
}
