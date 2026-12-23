/**
 * 打卡日历网格与受控状态纯计算（T-M5-UX3 / VAN-316）。
 *
 * 零 React / RN 依赖：把「当月天数 + 1 号星期偏移 + 今天」折算成真实日历的
 * 4~6 行网格、今天所在周索引与按行数自适应的整月高度；同时提供展示模式 /
 * 受控模式下的已打卡集合解析，供 `CalendarWeekMonthMorph` 与单测共用。
 *
 * 星期口径统一为 0=周一..6=周日（上海自然周以周一为一周开始）。
 */

/** 一周 7 天。 */
export const DAYS_PER_WEEK = 7;
/** 日历最少 4 行（如 2027 年 2 月：1 号周一、28 天）。 */
export const CALENDAR_MIN_ROWS = 4;
/** 日历最多 6 行（如 2026 年 8 月：1 号周六、31 天）。 */
export const CALENDAR_MAX_ROWS = 6;
/** 单格热区高度。 */
export const CALENDAR_DAY_CELL_HEIGHT = 48;
/** 行间距。 */
export const CALENDAR_ROW_GAP = 6;

/** 网格输入。 */
export interface CalendarMonthGridInput {
  /** 当月天数。 */
  readonly daysInMonth: number;
  /** 当月 1 号是周几：0=周一..6=周日。 */
  readonly firstWeekdayOffset: number;
  /** 今天（1 起）。 */
  readonly today: number;
}

/** 网格输出。 */
export interface CalendarMonthGrid {
  /** 每行 7 格；前导与末尾空格为 null（不显示数字、不可点击）。 */
  readonly rows: readonly (readonly (number | null)[])[];
  /** 实际行数（4~6）。 */
  readonly rowCount: number;
  /** 今天所在行（0 起）。 */
  readonly currentWeek: number;
  /** 今天所在自然周（周一~周日）的 7 个日期，空格为 null。 */
  readonly currentWeekDays: readonly (number | null)[];
  /** 整月网格高度：行数 * 48 + (行数 - 1) * 6。 */
  readonly monthGridHeight: number;
  /** 月历相对周历（单行 48）的展开高度增量。 */
  readonly expandHeightDelta: number;
}

/** 整月网格高度：行数 * 48 + (行数 - 1) * 6。 */
export function computeCalendarMonthGridHeight(rowCount: number): number {
  if (!Number.isFinite(rowCount) || rowCount < 1) {
    return CALENDAR_DAY_CELL_HEIGHT;
  }
  const normalized = Math.trunc(rowCount);
  return (
    normalized * CALENDAR_DAY_CELL_HEIGHT + (normalized - 1) * CALENDAR_ROW_GAP
  );
}

/**
 * 生成真实日历网格。
 *
 * `currentWeek = floor((firstWeekdayOffset + today - 1) / 7)`，
 * 周历展示今天所在行时即真实周一~周日（如 2026-12-23 为周三，当周 21~27）。
 */
export function buildCalendarMonthGrid(
  input: CalendarMonthGridInput,
): CalendarMonthGrid {
  const safeDaysInMonth =
    Number.isFinite(input.daysInMonth) && input.daysInMonth >= 1
      ? Math.min(31, Math.trunc(input.daysInMonth))
      : 31;
  const rawOffset = Number.isFinite(input.firstWeekdayOffset)
    ? Math.trunc(input.firstWeekdayOffset)
    : 0;
  const firstWeekdayOffset =
    ((rawOffset % DAYS_PER_WEEK) + DAYS_PER_WEEK) % DAYS_PER_WEEK;
  const rawToday = Number.isFinite(input.today) ? Math.trunc(input.today) : 1;
  const safeToday = Math.min(safeDaysInMonth, Math.max(1, rawToday));

  const rawRowCount = Math.ceil(
    (firstWeekdayOffset + safeDaysInMonth) / DAYS_PER_WEEK,
  );
  const rowCount = Math.min(
    CALENDAR_MAX_ROWS,
    Math.max(CALENDAR_MIN_ROWS, rawRowCount),
  );

  const rows: (number | null)[][] = [];
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
    const row: (number | null)[] = [];
    for (let columnIndex = 0; columnIndex < DAYS_PER_WEEK; columnIndex += 1) {
      const cellIndex = rowIndex * DAYS_PER_WEEK + columnIndex;
      const day = cellIndex - firstWeekdayOffset + 1;
      row.push(day >= 1 && day <= safeDaysInMonth ? day : null);
    }
    rows.push(row);
  }

  const currentWeek = Math.min(
    rowCount - 1,
    Math.max(
      0,
      Math.floor((firstWeekdayOffset + safeToday - 1) / DAYS_PER_WEEK),
    ),
  );
  const emptyWeek: readonly (number | null)[] = [
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  ];
  const currentWeekDays = rows[currentWeek] ?? emptyWeek;
  const monthGridHeight = computeCalendarMonthGridHeight(rowCount);

  return {
    rows,
    rowCount,
    currentWeek,
    currentWeekDays,
    monthGridHeight,
    expandHeightDelta: monthGridHeight - CALENDAR_DAY_CELL_HEIGHT,
  };
}

/** 已打卡日期列表的内容指纹：过滤非法值、去重、升序，用于判断内容是否真的变化。 */
export function calendarCheckedDaysKey(days: readonly number[]): string {
  const unique = new Set<number>();
  for (const day of days) {
    if (Number.isInteger(day) && day >= 1 && day <= 31) {
      unique.add(day);
    }
  }
  return [...unique].sort((a, b) => a - b).join(',');
}

/** `resolveCalendarCheckedDays` 的输入。 */
export interface ResolveCalendarCheckedDaysInput {
  /** 显式受控值：一旦传入就始终优先。 */
  readonly checkedDays?: readonly number[] | undefined;
  /** 初始 / 展示型数据源。 */
  readonly initialCheckedDays: readonly number[];
  /** 是否展示模式（传入 `onDayPress`）。 */
  readonly displayMode: boolean;
  /** 非受控模式的本地集合。 */
  readonly localCheckedDays: ReadonlySet<number>;
}

/**
 * 解析当前渲染与点击反馈共同使用的打卡集合：
 * 1. 显式 `checkedDays` > 2. 展示模式实时 `initialCheckedDays` > 3. 非受控本地集合。
 *
 * 展示模式与受控模式直接读取 props，不做「初始化后写死 state」的滞后复制，
 * 保证打卡 / 补传回来时日期格立即变绿且 `onDayPress` 反馈同步。
 */
export function resolveCalendarCheckedDays(
  input: ResolveCalendarCheckedDaysInput,
): ReadonlySet<number> {
  if (input.checkedDays !== undefined) {
    return new Set(input.checkedDays);
  }
  if (input.displayMode) {
    return new Set(input.initialCheckedDays);
  }
  return input.localCheckedDays;
}
