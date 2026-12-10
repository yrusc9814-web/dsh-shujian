/**
 * 积分归属日 / 自然周 / 48 小时钳制的纯整数日历工具（VAN-230）。
 *
 * 平台约束：只使用整数算术与 Howard Hinnant 的 civil-from-days / days-from-civil，
 * 不读取 `Date`、`Date.now()`、`Intl` 或宿主本地时区。Asia/Shanghai 恒为 UTC+8
 * （零夏令时），因此固定偏移即可保证 Hermes / Cloudflare Workers / Node 上结果一致。
 */

/** Asia/Shanghai 相对 UTC 的固定偏移（8 小时，零夏令时）。 */
export const SHANGHAI_OFFSET_MS = 8 * 3600 * 1000;

/** 一天的毫秒数。 */
const MS_PER_DAY = 86_400_000;

/** 48 小时对应的毫秒数（迟到事件的最长回溯窗口）。 */
const FORTY_EIGHT_HOURS_MS = 48 * 3600 * 1000;

/** 严格 ISO 日历日期形态：4 位年份 + 2 位月 + 2 位日。 */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 公历年月日（内部结构）。 */
interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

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

/** 严格校验 `YYYY-MM-DD` 且日期在公历中真实存在。 */
function isValidCalendarDate(value: string): boolean {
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

/** 解析并校验日历日期；非法时抛 `RangeError`（message 带上下文与原始值）。 */
function parseCalendarDate(value: string, context: string): CivilDate {
  if (!isValidCalendarDate(value)) {
    throw new RangeError(`${context}: 非法日历日期 ${JSON.stringify(value)}`);
  }
  return {
    year: Number(value.slice(0, 4)),
    month: Number(value.slice(5, 7)),
    day: Number(value.slice(8, 10)),
  };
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
function civilFromDays(daysSinceEpoch: number): CivilDate {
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
 * 格式化公历日期为 `YYYY-MM-DD`。
 * 结果年份必须落在 0000..9999（保证定长字符串可做字典序比较），否则抛 `RangeError`。
 */
function formatCivilDate(civil: CivilDate, context: string): string {
  if (civil.year < 0 || civil.year > 9999) {
    throw new RangeError(`${context}: 日期超出 0000-9999 年范围`);
  }
  return `${String(civil.year).padStart(4, '0')}-${padTwo(civil.month)}-${padTwo(civil.day)}`;
}

/**
 * epoch 毫秒 -> 对应的上海日历日期（`YYYY-MM-DD`）。
 *
 * 纯整数：`dayNumber = Math.floor((epochMs + SHANGHAI_OFFSET_MS) / 86_400_000)`，
 * 再走 civil-from-days。`epochMs` 非有限或非整数一律抛 `RangeError`。
 */
export function toShanghaiDate(epochMs: number): string {
  if (!Number.isFinite(epochMs) || !Number.isInteger(epochMs)) {
    throw new RangeError(`toShanghaiDate: 非法 epoch 毫秒值 ${String(epochMs)}`);
  }
  const dayNumber = Math.floor((epochMs + SHANGHAI_OFFSET_MS) / MS_PER_DAY);
  return formatCivilDate(civilFromDays(dayNumber), 'toShanghaiDate');
}

/**
 * 返回上海日历日期所在自然周的周一（`YYYY-MM-DD`）。
 * 以周一 00:00 起算；1970-01-01（epoch 第 0 天）为周四，故偏移 3 天对齐到「周一 = 0」。
 */
export function toShanghaiWeekStart(localDate: string): string {
  const civil = parseCalendarDate(localDate, 'toShanghaiWeekStart');
  const dayNumber = daysFromCivil(civil.year, civil.month, civil.day);
  const weekdayFromMonday = ((dayNumber + 3) % 7 + 7) % 7;
  return formatCivilDate(
    civilFromDays(dayNumber - weekdayFromMonday),
    'toShanghaiWeekStart',
  );
}

/**
 * 把客户端答题日钳制到 `[serverReceivedAtMs - 48h, serverReceivedAtMs]` 对应的
 * 上海日历日区间（含边界）。
 *
 * `YYYY-MM-DD` 的字典序即时间序，因此直接用字符串比较；边界相等时保留原值。
 * 非法日期或非法 epoch 抛 `RangeError`。
 */
export function clampScoringDate(answeredLocalDate: string, serverReceivedAtMs: number): string {
  parseCalendarDate(answeredLocalDate, 'clampScoringDate');
  const upperBound = toShanghaiDate(serverReceivedAtMs);
  const lowerBound = toShanghaiDate(serverReceivedAtMs - FORTY_EIGHT_HOURS_MS);
  if (answeredLocalDate < lowerBound) {
    return lowerBound;
  }
  if (answeredLocalDate > upperBound) {
    return upperBound;
  }
  return answeredLocalDate;
}

/**
 * 判断某积分日是否已被冻结（所属自然周严格早于服务器当前上海周）。
 *
 * 上海时间周一 00:00 起，上一周永久冻结；非法入参抛 `RangeError`。
 */
export function isWeekFrozen(scoringDate: string, serverReceivedAtMs: number): boolean {
  const currentWeekStart = toShanghaiWeekStart(toShanghaiDate(serverReceivedAtMs));
  const scoringWeekStart = toShanghaiWeekStart(scoringDate);
  return currentWeekStart > scoringWeekStart;
}
