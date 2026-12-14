/**
 * 今日页纯函数视图模型单测（VAN-247）。
 *
 * 覆盖全部导出的纯函数（纯对象字面量，不连库、不 mock、不触 React）：
 * 1. `formatTodayDate`：2026-12-14 是周一（本机时区解析）、闰日 2/29、跨年、非法回落；
 * 2. `buildTodaySubtitle`：完整副行文案与非法输入容错；
 * 3. `buildFigureItems`：三项 label / 单位 / 数值顺序与容错；
 * 4. `buildPrimaryCta`：续读 / 起读 / 无推荐三态；
 * 5. `buildSecondaryCta`：到期复习 / 随堂微练两态；
 * 6. `buildInspirationTitle`：有 / 无章节标签；
 * 7. `buildInspirationBody`：用户感悟优先于导读；
 * 8. `buildFavoriteToast` / `buildNoteToast`：收藏三态与感悟两态；
 * 9. `buildActionRows`：固定顺序、标题与 meta 直取；
 * 10. `canRotateInspiration`：null / 单条 / 多条；
 * 11. `buildCumulativeLine`：全 0 → '' 与各段组合。
 */
import { describe, expect, it } from 'vitest';

import type {
  TodayCumulativeStats,
  TodayInspirationView,
  TodayRecommendation,
  TodaySnapshot,
} from '../../db/today-store';
import {
  buildActionRows,
  buildCumulativeLine,
  buildFavoriteToast,
  buildFigureItems,
  buildInspirationBody,
  buildInspirationTitle,
  buildNoteToast,
  buildPrimaryCta,
  buildSecondaryCta,
  buildTodaySubtitle,
  canRotateInspiration,
  formatTodayDate,
} from '../view-model';

const ZERO_CUMULATIVE: TodayCumulativeStats = {
  masteredQuestionCount: 0,
  answeredAttemptCount: 0,
  understoodCardCount: 0,
  roleplaySessionCount: 0,
  favoriteHighlightCount: 0,
};

const CUMULATIVE: TodayCumulativeStats = {
  masteredQuestionCount: 21,
  answeredAttemptCount: 34,
  understoodCardCount: 6,
  roleplaySessionCount: 3,
  favoriteHighlightCount: 12,
};

const RECOMMENDATION: TodayRecommendation = {
  kind: 'continue_reading',
  bookId: 'shan-yue-ji',
  bookTitle: '山月记',
  hue: 'orange',
  motif: 'overlapping_discs',
  chapterIndex: 2,
  chapterLabel: '第三夜',
  progress: 0.42,
  progressPercent: 42,
};

const INSPIRATION: TodayInspirationView = {
  bookId: 'shan-yue-ji',
  bookTitle: '山月记',
  hue: 'orange',
  motif: 'overlapping_discs',
  inspirationId: 'insp-1',
  quote: '我生怕自己并非明珠，故不敢刻苦琢磨。',
  note: '书里的导读',
  chapterIndex: 2,
  paragraphIndex: 5,
  chapterLabel: '第三夜',
  jumpable: true,
  isFavorite: false,
  userNote: null,
  highlightId: null,
  totalCount: 4,
  rotationIndex: 0,
};

describe('formatTodayDate', () => {
  it('按本机时区解析 2026-12-14（周一）', () => {
    expect(formatTodayDate('2026-12-14')).toBe('12月14日 · 周一');
  });

  it('闰日 2024-02-29 合法（周四）', () => {
    expect(formatTodayDate('2024-02-29')).toBe('2月29日 · 周四');
  });

  it('跨年 2027-01-01 是周五', () => {
    expect(formatTodayDate('2027-01-01')).toBe('1月1日 · 周五');
  });

  it('非法日期回落「今天」', () => {
    expect(formatTodayDate('')).toBe('今天');
    expect(formatTodayDate('2026-13-01')).toBe('今天');
    expect(formatTodayDate('2026-02-30')).toBe('今天');
    expect(formatTodayDate('2026-2-1')).toBe('今天');
    expect(formatTodayDate('not-a-date')).toBe('今天');
  });
});

describe('buildTodaySubtitle', () => {
  it('拼出日期、在读册数、累计已练与领悟', () => {
    expect(
      buildTodaySubtitle({
        asOfLocalDate: '2026-12-14',
        activeBookCount: 2,
        cumulative: CUMULATIVE,
      }),
    ).toBe('12月14日 · 周一 · 2 册在读 · 累计已练 34 题 · 领悟 6 卡');
  });

  it('非法日期与 NaN / 负数按 0 / 占位容错', () => {
    expect(
      buildTodaySubtitle({
        asOfLocalDate: 'bad',
        activeBookCount: Number.NaN,
        cumulative: { ...ZERO_CUMULATIVE, answeredAttemptCount: -3 },
      }),
    ).toBe('今天 · 0 册在读 · 累计已练 0 题 · 领悟 0 卡');
  });
});

describe('buildFigureItems', () => {
  it('固定三项：连续学习 / 本周积分 / 到期复习', () => {
    const items = buildFigureItems({
      streakDays: 12,
      weeklyPoints: 86,
      dueReviewCount: 4,
    });
    expect(items).toEqual([
      { value: '12', unit: '天', label: '连续学习' },
      { value: '86', unit: '分', label: '本周积分' },
      { value: '4', unit: '道', label: '到期复习' },
    ]);
  });

  it('负数 / NaN 按 0 展示', () => {
    expect(
      buildFigureItems({ streakDays: -2, weeklyPoints: Number.NaN, dueReviewCount: 1.8 }),
    ).toEqual([
      { value: '0', unit: '天', label: '连续学习' },
      { value: '0', unit: '分', label: '本周积分' },
      { value: '1', unit: '道', label: '到期复习' },
    ]);
  });
});

describe('buildPrimaryCta', () => {
  it('续读带书名与章节（0 起 → 展示 +1）', () => {
    expect(buildPrimaryCta(RECOMMENDATION)).toBe('继续读《山月记》· 第 3 章');
  });

  it('起读只带书名', () => {
    expect(
      buildPrimaryCta({ ...RECOMMENDATION, kind: 'start_reading', chapterIndex: 0 }),
    ).toBe('开始读《山月记》');
  });

  it('无推荐引导去书房', () => {
    expect(buildPrimaryCta(null)).toBe('去书房挑一本书');
  });

  it('空书名回落「这本书」', () => {
    expect(buildPrimaryCta({ ...RECOMMENDATION, bookTitle: '  ' })).toBe('继续读《这本书》· 第 3 章');
  });
});

describe('buildSecondaryCta', () => {
  it('有到期错题先复习', () => {
    expect(buildSecondaryCta({ dueReviewCount: 7, quickPracticeLimit: 5 })).toEqual({
      kind: 'review',
      label: '复习 7 道到期错题',
    });
  });

  it('无到期错题用快照题量做微练', () => {
    expect(buildSecondaryCta({ dueReviewCount: 0, quickPracticeLimit: 6 })).toEqual({
      kind: 'quick',
      label: '6 题随堂微练',
    });
  });

  it('非法题量回落 5 题', () => {
    expect(buildSecondaryCta({ dueReviewCount: -1, quickPracticeLimit: Number.NaN })).toEqual({
      kind: 'quick',
      label: '5 题随堂微练',
    });
  });
});

describe('buildInspirationTitle', () => {
  it('有章节标签时追加落点', () => {
    expect(buildInspirationTitle(INSPIRATION)).toBe('每日书见 · 《山月记》 · 第三夜');
  });

  it('无章节标签只给书名', () => {
    expect(buildInspirationTitle({ bookTitle: '山月记', chapterLabel: null })).toBe(
      '每日书见 · 《山月记》',
    );
  });

  it('空书名与空白章节标签容错', () => {
    expect(buildInspirationTitle({ bookTitle: '', chapterLabel: '   ' })).toBe(
      '每日书见 · 《这本书》',
    );
  });
});

describe('buildInspirationBody', () => {
  it('用户感悟优先于书里自带导读', () => {
    expect(buildInspirationBody({ note: '导读', userNote: '我的感悟' })).toBe('我的感悟');
  });

  it('无用户感悟时回落到导读', () => {
    expect(buildInspirationBody({ note: '导读', userNote: null })).toBe('导读');
  });

  it('两边都空返回 null', () => {
    expect(buildInspirationBody({ note: '  ', userNote: null })).toBeNull();
  });
});

describe('buildFavoriteToast', () => {
  it('收藏成功弹加分胶囊', () => {
    expect(buildFavoriteToast({ kind: 'saved', quote: '一句话' })).toEqual({
      message: '已把这句收进金句本：「一句话」',
      kind: 'score',
    });
  });

  it('取消收藏弹轻声胶囊', () => {
    expect(buildFavoriteToast({ kind: 'removed', quote: '一句话' })).toEqual({
      message: '已把这句移出金句本',
      kind: 'poke',
    });
  });

  it('无落点弹温和提示', () => {
    expect(buildFavoriteToast({ kind: 'unavailable', quote: '一句话' })).toEqual({
      message: '这句暂无原文落点，暂时收不进金句本',
      kind: 'poke',
    });
  });

  it('超长金句在胶囊里截断补省略号', () => {
    const longQuote = '一二三四五六七八九十一二三四五六七八九十一二三四五';
    const toast = buildFavoriteToast({ kind: 'saved', quote: longQuote });
    expect(toast.message).toBe(`已把这句收进金句本：「${'一二三四五六七八九十一二三四五六七八'}…」`);
  });
});

describe('buildNoteToast', () => {
  it('保存成功弹加分胶囊', () => {
    expect(buildNoteToast({ saved: true, quote: '一句话' })).toEqual({
      message: '感悟已收进金句本，这句也一起收藏了：「一句话」',
      kind: 'score',
    });
  });

  it('空感悟弹提醒胶囊', () => {
    expect(buildNoteToast({ saved: false, quote: '一句话' })).toEqual({
      message: '先写几句感悟，再收进金句本',
      kind: 'poke',
    });
  });
});

describe('buildActionRows', () => {
  const actions: TodaySnapshot['actions'] = {
    reading: { done: true, activeSeconds: 190, targetSeconds: 180, meta: '今日已读 3 分钟，目标达成' },
    practice: {
      done: false,
      attemptCount: 0,
      roleplayCount: 0,
      meta: '今日还没有练习记录，去训练场做一组微练',
    },
    checkin: { done: false, count: 0, latestNote: null, meta: '把书里的一句话落到今天的一件小事上' },
  };

  it('固定顺序 reading / practice / checkin，标题与 meta 直取', () => {
    expect(buildActionRows(actions)).toEqual([
      { id: 'reading', title: '读满 3 分钟', meta: '今日已读 3 分钟，目标达成', done: true },
      {
        id: 'practice',
        title: '完成今日练习',
        meta: '今日还没有练习记录，去训练场做一组微练',
        done: false,
      },
      {
        id: 'checkin',
        title: '记一条「书见于行」',
        meta: '把书里的一句话落到今天的一件小事上',
        done: false,
      },
    ]);
  });
});

describe('canRotateInspiration', () => {
  it('多条可选时为 true', () => {
    expect(canRotateInspiration({ totalCount: 4 })).toBe(true);
  });

  it('单条或 null 时为 false', () => {
    expect(canRotateInspiration({ totalCount: 1 })).toBe(false);
    expect(canRotateInspiration(null)).toBe(false);
  });

  it('非法计数按 0 处理', () => {
    expect(canRotateInspiration({ totalCount: Number.NaN })).toBe(false);
    expect(canRotateInspiration({ totalCount: -5 })).toBe(false);
  });
});

describe('buildCumulativeLine', () => {
  it('全 0 返回空串', () => {
    expect(buildCumulativeLine(ZERO_CUMULATIVE)).toBe('');
  });

  it('四段齐全按固定顺序拼接', () => {
    expect(buildCumulativeLine(CUMULATIVE)).toBe(
      '累计已练 34 题 · 领悟 6 卡 · 完成 3 场对练 · 收藏 12 句',
    );
  });

  it('只保留大于 0 的段', () => {
    expect(
      buildCumulativeLine({ ...ZERO_CUMULATIVE, understoodCardCount: 2, favoriteHighlightCount: 9 }),
    ).toBe('领悟 2 卡 · 收藏 9 句');
  });
});
