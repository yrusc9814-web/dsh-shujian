/**
 * 错题复习「现在练一遍」+ 小结页错题文案的纯函数单测（不连库、不 mock）。
 *
 * 背景：可用性测试 阻断-2 —— 错题卡片点不动、小结页没有复习入口。
 * 这里覆盖所有新增文案 / 决策纯函数：
 * - `reviewDrillActionLabel`：单题入口恒在、批量入口只在 >1 道时出现；
 * - `summaryMistakeLine`：0 错题不显示、日期优先、日期未知兜底（第 1 阶间隔）、
 *   连今天都非法时只说「已放进错题本」；
 * - `formatMonthDay`：`YYYY-MM-DD` → 「12月23日」，脏日期返回空串；
 * - `summaryDrillActionLabel`：1 道 / 多道 / 0 道；
 * - `wrongQuestionKeys`：按快照题序保序，只取答错的题；
 * - `DRILL_MODE_BANNER` / `REVIEW_DRILL_ACTION_LABEL` 常量；
 * - `quizEyebrowLabel`：drill 来源的眉题标记；
 * - `isDrillSnapshot` / `isDrillAnswerKey` / `isDrillSource`：练习模式判定。
 */
import { describe, expect, it } from 'vitest';

import {
  DRILL_MODE_BANNER,
  REVIEW_DRILL_ACTION_LABEL,
  formatMonthDay,
  quizEyebrowLabel,
  reviewDrillActionLabel,
  summaryDrillActionLabel,
  summaryMistakeLine,
  wrongQuestionKeys,
} from '../view-model';
import {
  isDrillAnswerKey,
  isDrillSnapshot,
  isDrillSource,
  practiceAnswerKey,
  type PracticeQuestionItem,
  type PracticeSessionAnswer,
  type PracticeSessionSnapshot,
} from '../types';

/** 构造一份最小合法的作答记录。 */
function makeAnswer(overrides: Partial<PracticeSessionAnswer> = {}): PracticeSessionAnswer {
  return {
    selectedOptionIndex: 0,
    selectedBoolean: null,
    isCorrect: true,
    clientEventId: 'evt-1',
    answeredAtMs: 1000,
    isNewMistake: false,
    userAnswerText: null,
    aiScore: null,
    aiFeedback: null,
    selfRatedMastered: null,
    ...overrides,
  };
}

/** 构造一份最小合法的会话快照（题序 = 传入顺序）。 */
function makeSnapshot(
  items: readonly { readonly bookId: string; readonly questionId: string }[],
  options: {
    readonly answers?: Readonly<Record<string, PracticeSessionAnswer>>;
    readonly sources?: Readonly<Record<string, string>>;
  } = {},
): PracticeSessionSnapshot {
  return {
    sessionId: 'session-1',
    scopeBookId: null,
    items,
    currentIndex: 0,
    completed: false,
    answers: options.answers ?? {},
    sources: (options.sources ?? {}) as PracticeSessionSnapshot['sources'],
    updatedAtMs: 1000,
  };
}

function makeQuestion(
  overrides: Partial<PracticeQuestionItem> = {},
): PracticeQuestionItem {
  return {
    bookId: 'book-1',
    bookTitle: '测试书',
    questionId: 'q-1',
    type: 'single_choice',
    prompt: '题干',
    options: ['甲', '乙'],
    correctOptionIndex: 0,
    explanation: '解析',
    evidenceQuote: '引文',
    referenceAnswer: '',
    rubric: [],
    source: 'new',
    stale: false,
    evidence: null,
    ...overrides,
  };
}

describe('错题卡片动作标签 reviewDrillActionLabel', () => {
  it('单题入口恒为「现在练一遍」（不管有没有到期错题）', () => {
    expect(reviewDrillActionLabel({ itemCount: 1, dueCount: 0 }).single).toBe('现在练一遍');
    expect(reviewDrillActionLabel({ itemCount: 3, dueCount: 2 }).single).toBe('现在练一遍');
    expect(REVIEW_DRILL_ACTION_LABEL).toBe('现在练一遍');
  });

  it('批量入口只在可见错题 > 1 时出现，并带数量', () => {
    expect(reviewDrillActionLabel({ itemCount: 1, dueCount: 1 }).batch).toBe('');
    expect(reviewDrillActionLabel({ itemCount: 4, dueCount: 0 }).batch).toBe(
      '现在练一遍（全部 4 道）',
    );
  });

  it('空队列 / 非法计数一律返回空串（UI 隐藏按钮）', () => {
    expect(reviewDrillActionLabel({ itemCount: 0, dueCount: 0 })).toEqual({
      single: '',
      batch: '',
    });
    expect(reviewDrillActionLabel({ itemCount: Number.NaN, dueCount: 0 }).single).toBe('');
    expect(reviewDrillActionLabel({ itemCount: -3, dueCount: 0 }).single).toBe('');
  });
});

describe('日期格式化 formatMonthDay', () => {
  it('YYYY-MM-DD → 「12月23日」（不补零）', () => {
    expect(formatMonthDay('2026-12-23')).toBe('12月23日');
    expect(formatMonthDay('2026-01-05')).toBe('1月5日');
  });

  it('null / 脏日期返回空串（交给调用方走兜底）', () => {
    expect(formatMonthDay(null)).toBe('');
    expect(formatMonthDay('2026-02-30')).toBe('');
    expect(formatMonthDay('2026/12/23')).toBe('');
    expect(formatMonthDay('')).toBe('');
  });
});

describe('小结错题文案 summaryMistakeLine', () => {
  it('有错题且队列给出日期：直接用该日期', () => {
    expect(
      summaryMistakeLine({ wrongCount: 1, nextReviewDate: '2026-12-23' }),
    ).toBe('错了 1 题，已放进错题本，12月23日提醒你复习');
    expect(
      summaryMistakeLine({ wrongCount: 3, nextReviewDate: '2026-12-25' }),
    ).toBe('错了 3 题，已放进错题本，12月25日提醒你复习');
  });

  it('0 错题不显示这一行', () => {
    expect(summaryMistakeLine({ wrongCount: 0, nextReviewDate: '2026-12-23' })).toBe('');
    expect(summaryMistakeLine({ wrongCount: -1 })).toBe('');
    expect(summaryMistakeLine({ wrongCount: Number.NaN })).toBe('');
  });

  it('日期未知时按新错题第 1 阶间隔（2 天）从今天推算', () => {
    expect(
      summaryMistakeLine({
        wrongCount: 2,
        nextReviewDate: null,
        todayLocalDate: '2026-12-21',
      }),
    ).toBe('错了 2 题，已放进错题本，12月23日提醒你复习');
    // 跨月 / 跨年也必须正确。
    expect(
      summaryMistakeLine({
        wrongCount: 1,
        nextReviewDate: null,
        todayLocalDate: '2026-12-31',
      }),
    ).toBe('错了 1 题，已放进错题本，1月2日提醒你复习');
  });

  it('队列日期是脏值时同样走兜底', () => {
    expect(
      summaryMistakeLine({
        wrongCount: 1,
        nextReviewDate: '2026-02-30',
        todayLocalDate: '2026-12-21',
      }),
    ).toBe('错了 1 题，已放进错题本，12月23日提醒你复习');
  });

  it('连今天都非法时只说「已放进错题本」，绝不编造日期', () => {
    expect(
      summaryMistakeLine({
        wrongCount: 1,
        nextReviewDate: null,
        todayLocalDate: 'not-a-date',
      }),
    ).toBe('错了 1 题，已放进错题本');
    expect(summaryMistakeLine({ wrongCount: 1 })).toBe('错了 1 题，已放进错题本');
  });
});

describe('小结「现在练一遍」入口文案 summaryDrillActionLabel', () => {
  it('1 道错题：直接给入口', () => {
    expect(summaryDrillActionLabel(1)).toBe('现在练一遍');
  });

  it('多道错题：带数量', () => {
    expect(summaryDrillActionLabel(3)).toBe('现在练一遍（这 3 道错题）');
  });

  it('0 道 / 非法：不给死入口', () => {
    expect(summaryDrillActionLabel(0)).toBe('');
    expect(summaryDrillActionLabel(-2)).toBe('');
    expect(summaryDrillActionLabel(Number.NaN)).toBe('');
  });
});

describe('本轮答错的题 wrongQuestionKeys', () => {
  it('按快照题序保序，只取答错的题', () => {
    const items = [
      { bookId: 'book-1', questionId: 'q-1' },
      { bookId: 'book-1', questionId: 'q-2' },
      { bookId: 'book-2', questionId: 'q-1' },
      { bookId: 'book-1', questionId: 'q-3' },
    ];
    const snapshot = makeSnapshot(items, {
      answers: {
        [practiceAnswerKey('book-1', 'q-1')]: makeAnswer({ isCorrect: true }),
        [practiceAnswerKey('book-1', 'q-2')]: makeAnswer({ isCorrect: false }),
        [practiceAnswerKey('book-2', 'q-1')]: makeAnswer({ isCorrect: false }),
      },
    });
    expect(wrongQuestionKeys(snapshot)).toEqual([
      { bookId: 'book-1', questionId: 'q-2' },
      { bookId: 'book-2', questionId: 'q-1' },
    ]);
  });

  it('未作答的题不算错题；全对返回空数组', () => {
    const items = [
      { bookId: 'book-1', questionId: 'q-1' },
      { bookId: 'book-1', questionId: 'q-2' },
    ];
    expect(wrongQuestionKeys(makeSnapshot(items))).toEqual([]);
    expect(
      wrongQuestionKeys(
        makeSnapshot(items, {
          answers: {
            [practiceAnswerKey('book-1', 'q-1')]: makeAnswer({ isCorrect: true }),
          },
        }),
      ),
    ).toEqual([]);
  });
});

describe('练习模式判定', () => {
  it('isDrillSource 只认 drill', () => {
    expect(isDrillSource('drill')).toBe(true);
    expect(isDrillSource('seed')).toBe(false);
    expect(isDrillSource('due')).toBe(false);
    expect(isDrillSource('new')).toBe(false);
    expect(isDrillSource('extra')).toBe(false);
    expect(isDrillSource(undefined)).toBe(false);
    expect(isDrillSource(null)).toBe(false);
  });

  it('isDrillAnswerKey 按答案键查来源；缺失按非练习', () => {
    const items = [
      { bookId: 'book-1', questionId: 'q-1' },
      { bookId: 'book-1', questionId: 'q-2' },
    ];
    const snapshot = makeSnapshot(items, {
      sources: {
        [practiceAnswerKey('book-1', 'q-1')]: 'drill',
        [practiceAnswerKey('book-1', 'q-2')]: 'seed',
      },
    });
    expect(isDrillAnswerKey(snapshot, practiceAnswerKey('book-1', 'q-1'))).toBe(true);
    expect(isDrillAnswerKey(snapshot, practiceAnswerKey('book-1', 'q-2'))).toBe(false);
    expect(isDrillAnswerKey(snapshot, practiceAnswerKey('book-9', 'q-9'))).toBe(false);
  });

  it('isDrillSnapshot：任一题为 drill 即整轮是练习；null 为 false', () => {
    const items = [{ bookId: 'book-1', questionId: 'q-1' }];
    expect(isDrillSnapshot(null)).toBe(false);
    expect(isDrillSnapshot(makeSnapshot(items))).toBe(false);
    expect(
      isDrillSnapshot(
        makeSnapshot(items, {
          sources: { [practiceAnswerKey('book-1', 'q-1')]: 'drill' },
        }),
      ),
    ).toBe(true);
  });
});

describe('练习模式文案与眉题', () => {
  it('一行说明文案固定（UI 三处共用同一常量）', () => {
    expect(DRILL_MODE_BANNER).toBe('练习模式 · 不计分，也不会改动复习计划');
  });

  it('drill 来源的眉题带「练习一遍」，顺序仍是进度 → 题型 → 来源 → stale', () => {
    expect(
      quizEyebrowLabel({ index: 0, total: 1, question: makeQuestion({ source: 'drill' }) }),
    ).toBe('第 1 / 1 题 · 单选题 · 练习一遍');
    expect(
      quizEyebrowLabel({
        index: 1,
        total: 3,
        question: makeQuestion({ type: 'true_false', source: 'drill', stale: true }),
      }),
    ).toBe('第 2 / 3 题 · 判断题 · 练习一遍 · 题包已更新');
  });
});
