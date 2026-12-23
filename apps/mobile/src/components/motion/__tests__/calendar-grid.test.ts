/**
 * T-M5-UX3（VAN-316）日历网格与受控打卡状态单测。
 *
 * 覆盖：
 * - UX-17 真实日历 4~6 行动态布局（4 行 / 5 行 / 6 行）与动态高度；
 * - 2026-12-23 周三、当周 21~27（周历切出真实周一~周日）；
 * - UX-18 展示 / 受控模式实时跟随最新 checkedDays / initialCheckedDays；
 * - CalendarWeekMonthMorph 源码接线断言（只读源码，不加载 React / RN）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildCalendarMonthGrid,
  calendarCheckedDaysKey,
  computeCalendarMonthGridHeight,
  resolveCalendarCheckedDays,
} from '../calendar-grid';
/* eslint-disable glint/no-serif-font-import -- 单测需要直接读取原始色值做 WCAG 对比度计算，不加载 RN 组件 */
import { colors } from '../../../theme/tokens';
/* eslint-enable glint/no-serif-font-import */

function hexToRgb(hex: string): readonly [number, number, number] {
  const normalized = hex.replace('#', '');
  const value = Number.parseInt(normalized, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function linearizeChannel(channel: number): number {
  const unit = channel / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const [red, green, blue] = hexToRgb(hex);
  return (
    0.2126 * linearizeChannel(red) +
    0.7152 * linearizeChannel(green) +
    0.0722 * linearizeChannel(blue)
  );
}

function contrastRatio(foreground: string, background: string): number {
  const foregroundL = relativeLuminance(foreground);
  const backgroundL = relativeLuminance(background);
  const lighter = Math.max(foregroundL, backgroundL);
  const darker = Math.min(foregroundL, backgroundL);
  return (lighter + 0.05) / (darker + 0.05);
}

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('UX-17 真实日历排布（4~6 行动态网格）', () => {
  it('2026 年 12 月：1 号周二，5 行；23 日周三落在当前周 21~27', () => {
    const grid = buildCalendarMonthGrid({
      daysInMonth: 31,
      firstWeekdayOffset: 1,
      today: 23,
    });

    expect(grid.rowCount).toBe(5);
    expect(grid.rows).toHaveLength(5);
    // 前导 1 个空格（周一），末尾 3 个空格，均不显示数字。
    expect(grid.rows[0]).toEqual([null, 1, 2, 3, 4, 5, 6]);
    expect(grid.rows[3]).toEqual([21, 22, 23, 24, 25, 26, 27]);
    expect(grid.rows[4]).toEqual([28, 29, 30, 31, null, null, null]);
    expect(grid.rows.flat().filter((day) => day !== null)).toHaveLength(31);

    // currentWeek = floor((firstWeekdayOffset + today - 1) / 7)
    expect(grid.currentWeek).toBe(3);
    expect(grid.currentWeekDays).toEqual([21, 22, 23, 24, 25, 26, 27]);
    // 周一是 21、周三是 23（索引 2）。
    expect(grid.currentWeekDays[2]).toBe(23);
    expect(grid.monthGridHeight).toBe(264);
    expect(grid.expandHeightDelta).toBe(216);
  });

  it('需要 6 行的月份：2026 年 8 月（1 号周六、31 天）', () => {
    const grid = buildCalendarMonthGrid({
      daysInMonth: 31,
      firstWeekdayOffset: 5,
      today: 10,
    });

    expect(grid.rowCount).toBe(6);
    expect(grid.rows[0]).toEqual([null, null, null, null, null, 1, 2]);
    expect(grid.rows[5]).toEqual([31, null, null, null, null, null, null]);
    expect(grid.rows.flat().filter((day) => day !== null)).toHaveLength(31);
    // 6 行高度：6*48 + 5*6 = 318；相对周历增量 270。
    expect(grid.monthGridHeight).toBe(318);
    expect(grid.expandHeightDelta).toBe(270);
  });

  it('需要 4 行的月份：2027 年 2 月（1 号周一、28 天）', () => {
    const grid = buildCalendarMonthGrid({
      daysInMonth: 28,
      firstWeekdayOffset: 0,
      today: 15,
    });

    expect(grid.rowCount).toBe(4);
    expect(grid.rows[0]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(grid.rows[3]).toEqual([22, 23, 24, 25, 26, 27, 28]);
    expect(grid.rows.flat().filter((day) => day !== null)).toHaveLength(28);
    expect(grid.currentWeek).toBe(2);
    // 4 行高度：4*48 + 3*6 = 210；相对周历增量 162。
    expect(grid.monthGridHeight).toBe(210);
    expect(grid.expandHeightDelta).toBe(162);
  });

  it('高度随行数动态计算，不再写死 5 行 264', () => {
    expect(computeCalendarMonthGridHeight(4)).toBe(210);
    expect(computeCalendarMonthGridHeight(5)).toBe(264);
    expect(computeCalendarMonthGridHeight(6)).toBe(318);
  });
});

describe('UX-18 展示 / 受控模式实时同步', () => {
  it('展示模式直接跟随最新 initialCheckedDays，不读取滞后的本地 state', () => {
    const staleLocal = new Set<number>([1, 2]);
    const before = resolveCalendarCheckedDays({
      initialCheckedDays: [1, 2],
      displayMode: true,
      localCheckedDays: staleLocal,
    });
    expect(before.has(23)).toBe(false);

    // 书院页打卡 / 补传后 props 更新，即使本地 state 还是旧值，23 日也立即变绿。
    const after = resolveCalendarCheckedDays({
      initialCheckedDays: [1, 2, 23],
      displayMode: true,
      localCheckedDays: staleLocal,
    });
    expect(after.has(23)).toBe(true);
    expect(after.has(1)).toBe(true);
  });

  it('显式受控 checkedDays 始终优先，替换后实时反映最新值', () => {
    const initial = resolveCalendarCheckedDays({
      checkedDays: [8],
      initialCheckedDays: [1, 2, 3],
      displayMode: true,
      localCheckedDays: new Set([1]),
    });
    expect([...initial]).toEqual([8]);

    const updated = resolveCalendarCheckedDays({
      checkedDays: [8, 23],
      initialCheckedDays: [1, 2, 3],
      displayMode: true,
      localCheckedDays: new Set([1]),
    });
    expect(updated.has(23)).toBe(true);
    expect(updated.has(8)).toBe(true);
    expect(updated.has(1)).toBe(false);
  });

  it('非展示模式使用本地集合；相同内容的新数组不视为变化', () => {
    const local = new Set([2, 3]);
    expect(
      resolveCalendarCheckedDays({
        initialCheckedDays: [1, 2, 3],
        displayMode: false,
        localCheckedDays: local,
      }),
    ).toBe(local);

    expect(calendarCheckedDaysKey([3, 1, 2, 2])).toBe('1,2,3');
    expect(calendarCheckedDaysKey([1, 2, 3])).toBe(calendarCheckedDaysKey([3, 2, 1]));
    expect(calendarCheckedDaysKey([2, 3])).not.toBe(calendarCheckedDaysKey([1, 2, 3]));
  });
});

describe('CalendarWeekMonthMorph 接线', () => {
  const source = readSource('../CalendarWeekMonthMorph.tsx');

  it('使用真实网格纯函数与自适应高度，不再写死固定 5 行', () => {
    expect(source).toContain('buildCalendarMonthGrid({');
    expect(source).toContain('firstWeekdayOffset = 0');
    expect(source).toContain('return { height: DAY_CELL_HEIGHT + p * expandHeightDelta };');
    expect(source).toContain('{rows.map((row, rowIndex) => {');
    expect(source).toContain('if (day === null) {');
    expect(source).not.toContain('const CALENDAR_ROWS = 5');
    expect(source).not.toContain('EXPAND_HEIGHT_DELTA');
  });

  it('展示 / 受控模式实时解析打卡集合，点击反馈读取同一最新集合', () => {
    expect(source).toContain('resolveCalendarCheckedDays({');
    expect(source).toContain('checkedDays: controlledCheckedDays,');
    expect(source).toContain('displayMode: onDayPress !== undefined,');
    expect(source).toContain('calendarCheckedDaysKey(initialCheckedDays)');
    expect(source).toContain(
      'if (onDayPress !== undefined) {\n        onDayPress(day, checkedDays.has(day));\n        return;\n      }',
    );
    expect(source).not.toContain('const [checkedDays, setCheckedDays]');
  });

  it('R2-05 星期表头文字使用 colors.ink2，在白纸 / 暖灰纸上对比度 >= 4.5:1', () => {
    expect(source).toContain('weekdayLabel: {\n    color: colors.ink2,\n  },');
    expect(source).not.toMatch(/weekdayLabel:\s*\{\s*color:\s*colors\.ink3/);
    expect(contrastRatio(colors.ink2, colors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.ink2, colors.wash)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('R2-05 书院日历图例对比度', () => {
  const source = readSource('../../../club/ClubTabView.tsx');

  it('calendarLegend 使用 colors.ink2，不再使用 ink3', () => {
    expect(source).toContain('calendarLegend: {\n    marginTop: 8,\n    color: colors.ink2,\n  },');
    expect(source).not.toMatch(/calendarLegend:\s*\{[^}]*color:\s*colors\.ink3/);
    expect(contrastRatio(colors.ink2, colors.sheet)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.ink2, colors.wash)).toBeGreaterThanOrEqual(4.5);
  });
});
