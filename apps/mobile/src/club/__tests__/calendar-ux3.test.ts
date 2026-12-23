/**
 * T-M5-UX3（VAN-316）书院打卡日历：真实年月视图模型、受控接线与副标题单测。
 *
 * 覆盖：
 * - UX-17 上海自然月的真实 year / month / firstWeekdayOffset 与 4/5/6 行网格；
 * - UX-18 ClubTabView 受控传参 + 补传后点击反馈读取最新打卡状态；
 * - UX-24 日历副标题文案（只读源码，不加载 React / RN）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildCalendarMonthGrid,
  resolveCalendarCheckedDays,
} from '../../components/motion/calendar-grid';
import {
  buildCalendarModel,
  computeFirstWeekdayOffset,
  describeCalendarDayTap,
} from '../calendar-view-model';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('UX-17 真实年月与日历排布（上海自然月）', () => {
  it('2026-12-23 周三：1 号周二，当周 21~27，currentWeek=3', () => {
    expect(computeFirstWeekdayOffset(2026, 12)).toBe(1);

    // 上海时间 2026-12-23 00:30（UTC 仍是 12-22 16:30）也应算 23 日。
    const model = buildCalendarModel(
      ['2026-12-21', '2026-12-23'],
      Date.UTC(2026, 11, 22, 16, 30, 0),
    );
    expect(model.year).toBe(2026);
    expect(model.month).toBe(12);
    expect(model.monthLabel).toBe('十二月');
    expect(model.today).toBe(23);
    expect(model.firstWeekdayOffset).toBe(1);
    expect(model.daysInMonth).toBe(31);
    expect(model.checkedDays).toEqual([21, 23]);

    const grid = buildCalendarMonthGrid({
      daysInMonth: model.daysInMonth,
      firstWeekdayOffset: model.firstWeekdayOffset,
      today: model.today,
    });
    expect(grid.rowCount).toBe(5);
    expect(grid.currentWeek).toBe(3);
    expect(grid.currentWeekDays).toEqual([21, 22, 23, 24, 25, 26, 27]);
    // 周一列 0=21、周三列 2=23。
    expect(grid.currentWeekDays[0]).toBe(21);
    expect(grid.currentWeekDays[2]).toBe(23);
    expect(grid.currentWeekDays[6]).toBe(27);
  });

  it('需要 6 行的月份：2026 年 8 月（1 号周六、31 天）', () => {
    const model = buildCalendarModel([], Date.UTC(2026, 7, 10, 4, 0, 0));
    expect(model.year).toBe(2026);
    expect(model.month).toBe(8);
    expect(model.daysInMonth).toBe(31);
    expect(model.firstWeekdayOffset).toBe(5);

    const grid = buildCalendarMonthGrid({
      daysInMonth: model.daysInMonth,
      firstWeekdayOffset: model.firstWeekdayOffset,
      today: model.today,
    });
    expect(grid.rowCount).toBe(6);
    expect(grid.rows[0]).toEqual([null, null, null, null, null, 1, 2]);
    expect(grid.rows[5]).toEqual([31, null, null, null, null, null, null]);
    expect(grid.monthGridHeight).toBe(318);
  });

  it('需要 4 行的月份：2027 年 2 月（1 号周一、28 天）', () => {
    const model = buildCalendarModel([], Date.UTC(2027, 1, 10, 4, 0, 0));
    expect(model.year).toBe(2027);
    expect(model.month).toBe(2);
    expect(model.daysInMonth).toBe(28);
    expect(model.firstWeekdayOffset).toBe(0);

    const grid = buildCalendarMonthGrid({
      daysInMonth: model.daysInMonth,
      firstWeekdayOffset: model.firstWeekdayOffset,
      today: model.today,
    });
    expect(grid.rowCount).toBe(4);
    expect(grid.rows[0]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(grid.rows[3]).toEqual([22, 23, 24, 25, 26, 27, 28]);
    expect(grid.monthGridHeight).toBe(210);
  });
});

describe('UX-18 书院页受控接线与点击反馈', () => {
  const clubSource = readSource('../ClubTabView.tsx');

  it('ClubTabView 把真实星期偏移与受控 checkedDays 传给日历', () => {
    expect(clubSource).toContain('firstWeekdayOffset={calendarModel.firstWeekdayOffset}');
    expect(clubSource).toContain('checkedDays={calendarModel.checkedDays}');
    expect(clubSource).toContain('onDayPress={(day, checked) => {');
  });

  it('补传 / 打卡后 checkedDays 立即变绿，点击反馈读取同一最新集合', () => {
    const before = resolveCalendarCheckedDays({
      initialCheckedDays: [1, 2],
      displayMode: true,
      localCheckedDays: new Set([1, 2]),
    });
    expect(before.has(23)).toBe(false);

    const after = resolveCalendarCheckedDays({
      checkedDays: [1, 2, 23],
      initialCheckedDays: [1, 2],
      displayMode: true,
      localCheckedDays: before,
    });
    expect(after.has(23)).toBe(true);
    expect(describeCalendarDayTap('十二月', 23, after.has(23))).toBe('十二月23日已打卡');
    expect(describeCalendarDayTap('十二月', 22, after.has(22))).toBe('这天没有打卡');
  });

  it('UX-18 收口：底栏「+」打卡成功后同时递增今日页与书院页刷新令牌', () => {
    const appSource = readSource('../../../app/index.tsx');
    expect(appSource).toMatch(
      /const saved = await library\.saveCheckin\(note, shareChoice\);\s*if \(saved\) \{\s*setTodayRefreshToken\(\(previous\) => previous \+ 1\);\s*(?:\/\/[^\n]*\n\s*)?setClubRefreshToken\(\(previous\) => previous \+ 1\);\s*\}\s*return saved;/,
    );
  });
});

describe('UX-24 日历副标题准确与空动态墙文案对齐', () => {
  const clubSource = readSource('../ClubTabView.tsx');

  it('副标题为「点按日期格查看当天是否打卡」', () => {
    expect(clubSource).toContain('subtitle="点按日期格查看当天是否打卡"');
    expect(clubSource).not.toContain('本机真实「读书打卡」日期，点按日期格查看当天打卡。');
  });

  it('空动态墙文案对齐默认分享语义，不再残留旧开关文案', () => {
    expect(clubSource).toContain(
      '还没有亲友分享打卡，去今日页或点底部「+」打卡，默认会分享给书友。',
    );
    expect(clubSource).not.toContain('同步分享到书院动态');
  });
});
