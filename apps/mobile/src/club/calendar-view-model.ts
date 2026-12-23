/**
 * 个人打卡日历纯视图模型（T-M4-B5a / VAN-254）。
 *
 * 零 React / RN / DB 依赖：把本机真实 `action_checkins` 日期集合
 * 按上海自然月折算为 `CalendarWeekMonthMorph` 所需的 `year / month /
 * monthLabel / daysInMonth / today / firstWeekdayOffset / checkedDays`。
 */
import { toShanghaiDate } from '@glint/core';

/** 中文月份标签。 */
const CHINESE_MONTHS: readonly string[] = [
  '一月',
  '二月',
  '三月',
  '四月',
  '五月',
  '六月',
  '七月',
  '八月',
  '九月',
  '十月',
  '十一月',
  '十二月',
];

/** 个人日历视图模型。 */
export interface ClubCalendarModel {
  readonly year: number;
  readonly month: number;
  readonly monthLabel: string;
  readonly daysInMonth: number;
  readonly today: number;
  /** 当月 1 号是周几：0=周一..6=周日（上海自然周口径）。 */
  readonly firstWeekdayOffset: number;
  readonly checkedDays: readonly number[];
}

/**
 * 计算某年某月 1 号是周几（0=周一..6=周日）。
 *
 * 纯公历 UTC 计算，不依赖宿主本地时区；星期与日期一一对应，上海自然周同样适用。
 */
export function computeFirstWeekdayOffset(year: number, month: number): number {
  // getUTCDay(): 0=周日..6=周六 → 转成 0=周一..6=周日。
  return (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
}

/** 构建个人日历视图模型（上海自然月口径）。 */
export function buildCalendarModel(
  dates: readonly string[],
  nowMs: number,
): ClubCalendarModel {
  const todayStr = toShanghaiDate(nowMs);
  const [yearText = '1970', monthText = '1', dayText = '1'] = todayStr.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const firstWeekdayOffset = computeFirstWeekdayOffset(year, month);
  const prefix = `${yearText}-${monthText}-`;
  const checked = new Set<number>();
  for (const date of dates) {
    if (!date.startsWith(prefix)) {
      continue;
    }
    const dayNumber = Number(date.slice(8, 10));
    if (Number.isInteger(dayNumber) && dayNumber >= 1 && dayNumber <= daysInMonth) {
      checked.add(dayNumber);
    }
  }
  return {
    year,
    month,
    monthLabel: CHINESE_MONTHS[month - 1] ?? `${month} 月`,
    daysInMonth,
    today: day,
    firstWeekdayOffset,
    checkedDays: [...checked].sort((a, b) => a - b),
  };
}

/** 打卡日历色块图例：深绿色（colors.done）表示已打卡。 */
export const CALENDAR_CHECKED_LEGEND_COPY = '深绿色表示已打卡';

/** 点按日期格的反馈文案：已打卡给出确认，未打卡明确说「这天没有打卡」。 */
export function describeCalendarDayTap(
  monthLabel: string,
  day: number,
  checked: boolean,
): string {
  if (!checked) {
    return '这天没有打卡';
  }
  return `${monthLabel}${day}日已打卡`;
}
