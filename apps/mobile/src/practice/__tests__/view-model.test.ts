/**
 * 训练场纯函数视图模型层单测（VAN-244）。
 *
 * 覆盖点（全部直接构造纯对象，不连库、不 mock）：
 * 1. toKnowledgeDeckCard：文学 / 方法论双模、作者为空、易混点与微行动缺省、
 *    关联题标签、backHeadline 首句截取、firstSentence 多种标点与无标点；
 * 2. quizEyebrowLabel：单选 / 判断 / 主观（VAN-245 预留）、due / seed / stale
 *    组合及固定顺序；
 * 3. resolveOptionVisual：未作答、正确、错误、其它项、正确与所选中、
 *    correctOptionIndex 为 null（主观题）；
 * 4. resolveQuizPrimaryAction + quizPrimaryLabel：四条分支一一对应；
 * 5. summaryHeadline / summaryDetail：答满 / 未答满 / 零新增零到期 / 都大于 0；
 * 6. resolveDeckActions：正反面 × 三状态 × 有无关联题 / 依据；
 * 7. answersForSession / sourceFor：题序与缺失默认值；
 * 8. scopeChipLabel：null / 空标题兜底 / 正常书名；
 * 9. VAN-246 情境对练文案：轮次 / 分数 / 复盘标题 / 历史标题与 meta /
 *    输入区四态 / 说话人标签 / 情境 Chip 与来源标记 / 提交与占位文案 / 常量。
 */
import { describe, expect, it, vi } from 'vitest';

import type { CardProgressStatus } from '@glint/core';

import type {
  PracticeCardItem,
  PracticeMode,
  PracticeQuestionItem,
  PracticeQuestionSource,
  PracticeReviewQueueItem,
  PracticeReviewQueueSummary,
  PracticeSessionAnswer,
  PracticeSessionSnapshot,
  PracticeSessionSummary,
} from '../types';
import { practiceAnswerKey } from '../types';
import {
  ROLEPLAY_HISTORY_EMPTY,
  ROLEPLAY_SCENARIO_EMPTY,
  ROLEPLAY_KEY_MISSING_HINT,
  answersForSession,
  firstSentence,
  performLeaveDrillForOrdinary,
  practiceModeLabel,
  questionTypeLabel,
  quizEmptyCopy,
  quizEyebrowLabel,
  quizPrimaryLabel,
  quizTypeFilterLabel,
  resolveDeckActions,
  resolveOptionVisual,
  resolveQuizPrimaryAction,
  resolveRoleplayInputState,
  resolveRoleplayTurnEffect,
  resolveSubjectiveVerdict,
  reviewDueActionLabel,
  reviewQueueSummaryLabel,
  reviewScheduleLabel,
  roleplayHistoryMeta,
  roleplayHistoryTitle,
  roleplayInputPlaceholder,
  roleplayRoundLabel,
  roleplayScenarioChipLabel,
  roleplayScenarioSourceLabel,
  roleplayScoreLabel,
  roleplaySpeakerLabel,
  roleplaySubmitLabel,
  roleplaySummaryHeadline,
  rubricLines,
  scopeChipLabel,
  sourceFor,
  SUBJECTIVE_SELF_RATE_LABELS,
  subjectiveAnswerHeadline,
  subjectiveScoreLabel,
  summaryDetail,
  summaryHeadline,
  toKnowledgeDeckCard,
  type PracticePrimaryAction,
  type SubjectiveVerdictTone,
} from '../view-model';

/** 构造一张最小可用的知识卡。 */
function makeCard(overrides: Partial<PracticeCardItem> = {}): PracticeCardItem {
  return {
    bookId: 'book-1',
    bookTitle: '呼兰河传',
    bookAuthor: '萧红',
    bookKind: 'literary',
    cardId: 'card-1',
    sortOrder: 0,
    title: '严冬一封锁了大地的时候，则大地满地裂着口。',
    frontTrigger: '这段文字让你想起什么季节？',
    backInsight: '寒凉不是背景，是人物命运的隐喻。常见误读是只看到景物描写。',
    commonPitfall: '把景物描写当成单纯的写景',
    actionStep: '重读时标注三处环境词',
    status: 'unseen',
    relatedObjectiveQuestionIds: [],
    relatedQuestions: [],
    evidence: null,
    ...overrides,
  };
}

/** 构造一道最小可用的题目（只取眉题所需的三个字段也行）。 */
function makeQuestion(
  overrides: Partial<Pick<PracticeQuestionItem, 'type' | 'source' | 'stale'>> = {},
): Pick<PracticeQuestionItem, 'type' | 'source' | 'stale'> {
  return { type: 'single_choice', source: 'new', stale: false, ...overrides };
}

/** 构造一条作答记录。 */
function makeAnswer(isCorrect: boolean): PracticeSessionAnswer {
  return {
    selectedOptionIndex: isCorrect ? 0 : 1,
    selectedBoolean: null,
    isCorrect,
    clientEventId: 'evt-1',
    answeredAtMs: 1000,
    isNewMistake: !isCorrect,
    userAnswerText: null,
    aiScore: null,
    aiFeedback: null,
    selfRatedMastered: null,
  };
}

/** 构造一条主观题作答记录（VAN-245）。 */
function makeSubjectiveAnswer(
  overrides: Partial<PracticeSessionAnswer> = {},
): PracticeSessionAnswer {
  return {
    selectedOptionIndex: null,
    selectedBoolean: null,
    isCorrect: false,
    clientEventId: 'evt-s-1',
    answeredAtMs: 2000,
    isNewMistake: false,
    userAnswerText: '我的作答原文',
    aiScore: null,
    aiFeedback: null,
    selfRatedMastered: null,
    ...overrides,
  };
}

/** 构造一条复习队列项（VAN-245）。 */
function makeReviewItem(
  overrides: Partial<PracticeReviewQueueItem> = {},
): PracticeReviewQueueItem {
  return {
    bookId: 'book-1',
    bookTitle: '呼兰河传',
    questionId: 'q1',
    questionType: 'single_choice',
    prompt: '题目原文',
    stage: 1,
    status: 'active',
    isDue: false,
    nextReviewDate: '2026-12-15',
    wrongCount: 1,
    stale: false,
    intervalDays: 4,
    ...overrides,
  };
}

/** 构造一份最小会话快照。 */
function makeSnapshot(
  overrides: Partial<PracticeSessionSnapshot> = {},
): PracticeSessionSnapshot {
  return {
    sessionId: 'session-1',
    scopeBookId: null,
    items: [
      { bookId: 'book-1', questionId: 'q1' },
      { bookId: 'book-2', questionId: 'q2' },
    ],
    currentIndex: 0,
    completed: false,
    answers: {},
    sources: {},
    updatedAtMs: 1000,
    ...overrides,
  };
}

describe('知识卡映射 toKnowledgeDeckCard', () => {
  it('文学卡：正面同时带 title 与 frontTrigger，出处带作者', () => {
    const view = toKnowledgeDeckCard(makeCard());
    expect(view.id).toBe('card-1');
    expect(view.template).toBe('literary');
    expect(view.eyebrow).toBe('文学人文 · 摘句');
    expect(view.title).toBe('严冬一封锁了大地的时候，则大地满地裂着口。');
    // 规格：正面必须同时展示 title 与 front_trigger（文学卡以金句为主、触发语为副）。
    expect(view.body).toBe('这段文字让你想起什么季节？');
    expect(view.source).toBe('《呼兰河传》萧红');
  });

  it('方法论卡：eyebrow / body 取 frontTrigger', () => {
    const view = toKnowledgeDeckCard(
      makeCard({ bookKind: 'methodology', bookTitle: '如何阅读一本书' }),
    );
    expect(view.template).toBe('methodology');
    expect(view.eyebrow).toBe('阅读方法论 · 卡片');
    expect(view.body).toBe('这段文字让你想起什么季节？');
    expect(view.source).toBe('《如何阅读一本书》萧红');
  });

  it('作者为空：出处只保留书名，不出现悬空的「》」', () => {
    const view = toKnowledgeDeckCard(makeCard({ bookAuthor: '   ' }));
    expect(view.source).toBe('《呼兰河传》');
  });

  it('commonPitfall / actionStep 为 null：背面不出现多余空行', () => {
    const view = toKnowledgeDeckCard(
      makeCard({
        commonPitfall: null,
        actionStep: null,
        backInsight: '寒凉不是背景，是人物命运的隐喻。',
      }),
    );
    expect(view.backBody).toBe('寒凉不是背景，是人物命运的隐喻。');
    expect(view.backBody).not.toContain('\n');
    expect(view.backHeadline).toBe('寒凉不是背景，是人物命运的隐喻。');
  });

  it('反面拼段：易混点与微行动按顺序换行拼接', () => {
    const view = toKnowledgeDeckCard(
      makeCard({
        backInsight: '寒凉不是背景，是人物命运的隐喻。',
      }),
    );
    expect(view.backBody).toBe(
      '寒凉不是背景，是人物命运的隐喻。\n易混点：把景物描写当成单纯的写景\n微行动：重读时标注三处环境词',
    );
    expect(view.backHeadline).toBe('寒凉不是背景，是人物命运的隐喻。');
  });

  it('状态标签：未读 / 已翻看 / 已领悟，且关联题数追加', () => {
    expect(toKnowledgeDeckCard(makeCard({ status: 'unseen' })).tags).toEqual(['未读']);
    expect(toKnowledgeDeckCard(makeCard({ status: 'viewed' })).tags).toEqual(['已翻看']);
    expect(toKnowledgeDeckCard(makeCard({ status: 'understood' })).tags).toEqual(['已领悟']);
    expect(
      toKnowledgeDeckCard(makeCard({ relatedObjectiveQuestionIds: ['q1', 'q2', 'q3'] })).tags,
    ).toEqual(['未读', '关联题 3']);
  });

  it('firstSentence：句号 / 感叹 / 问号 / 分号 / 无标点', () => {
    expect(firstSentence('第一句。第二句！')).toBe('第一句。');
    expect(firstSentence('好极了！后面还有。')).toBe('好极了！');
    expect(firstSentence('这是疑问吗？然后。')).toBe('这是疑问吗？');
    expect(firstSentence('注意；后面。')).toBe('注意；');
    expect(firstSentence('  没有任何标点的整段  ')).toBe('没有任何标点的整段');
    expect(firstSentence('   ')).toBe('');
  });
});

describe('眉题文案 quizEyebrowLabel', () => {
  it('普通单选题：进度 + 题型', () => {
    expect(
      quizEyebrowLabel({ index: 0, total: 5, question: makeQuestion() }),
    ).toBe('第 1 / 5 题 · 单选题');
  });

  it('判断题 + 到期错题', () => {
    expect(
      quizEyebrowLabel({
        index: 2,
        total: 5,
        question: makeQuestion({ type: 'true_false', source: 'due' }),
      }),
    ).toBe('第 3 / 5 题 · 判断题 · 到期错题');
  });

  it('seed 来源 + stale 的顺序固定：进度 → 题型 → 来源 → stale', () => {
    expect(
      quizEyebrowLabel({
        index: 4,
        total: 5,
        question: makeQuestion({ source: 'seed', stale: true }),
      }),
    ).toBe('第 5 / 5 题 · 单选题 · 知识卡关联 · 题包已更新');
  });

  it('主观题预留 VAN-245：输出简答题', () => {
    expect(
      quizEyebrowLabel({
        index: 1,
        total: 5,
        question: makeQuestion({ type: 'subjective', source: 'due', stale: true }),
      }),
    ).toBe('第 2 / 5 题 · 简答题 · 到期错题 · 题包已更新');
  });
});

describe('选项视觉 resolveOptionVisual', () => {
  const base = { correctOptionIndex: 1 as number | null, selectedOptionIndex: 1 as number | null };

  it('未作答：全部 idle，无勾环 / X / 淡底', () => {
    expect(
      resolveOptionVisual({ ...base, optionIndex: 1, answered: false }),
    ).toEqual({ tone: 'idle', showCheckRing: false, showXGlyph: false, tinted: false });
    expect(
      resolveOptionVisual({ ...base, optionIndex: 0, answered: false }),
    ).toEqual({ tone: 'idle', showCheckRing: false, showXGlyph: false, tinted: false });
  });

  it('已作答：正确项铺淡底 + 勾环，不出 X', () => {
    expect(
      resolveOptionVisual({ ...base, optionIndex: 1, answered: true }),
    ).toEqual({ tone: 'correct', showCheckRing: true, showXGlyph: false, tinted: true });
  });

  it('已作答：所选错误项出 X，无勾环无淡底', () => {
    expect(
      resolveOptionVisual({
        optionIndex: 0,
        correctOptionIndex: 1,
        selectedOptionIndex: 0,
        answered: true,
      }),
    ).toEqual({ tone: 'wrong', showCheckRing: false, showXGlyph: true, tinted: false });
  });

  it('已作答：其它项 muted 全 false', () => {
    expect(
      resolveOptionVisual({
        optionIndex: 2,
        correctOptionIndex: 1,
        selectedOptionIndex: 0,
        answered: true,
      }),
    ).toEqual({ tone: 'muted', showCheckRing: false, showXGlyph: false, tinted: false });
  });

  it('正确项与所选中重合：只取 correct 分支', () => {
    const visual = resolveOptionVisual({
      optionIndex: 1,
      correctOptionIndex: 1,
      selectedOptionIndex: 1,
      answered: true,
    });
    expect(visual.tone).toBe('correct');
    expect(visual.showXGlyph).toBe(false);
    expect(visual.tinted).toBe(true);
  });

  it('主观题 correctOptionIndex 为 null：已作答也不出现 correct / wrong', () => {
    for (const optionIndex of [0, 1, 2]) {
      const visual = resolveOptionVisual({
        optionIndex,
        correctOptionIndex: null,
        selectedOptionIndex: optionIndex === 1 ? 1 : null,
        answered: true,
      });
      expect(['idle', 'muted']).toContain(visual.tone);
      expect(visual.showCheckRing).toBe(false);
      expect(visual.showXGlyph).toBe(false);
    }
  });
});

describe('主按钮状态', () => {
  const cases: readonly {
    readonly label: string;
    readonly input: { readonly answered: boolean; readonly isLast: boolean; readonly summaryVisible: boolean };
    readonly action: PracticePrimaryAction;
    readonly text: string;
  }[] = [
    {
      label: '未作答 → disabled',
      input: { answered: false, isLast: false, summaryVisible: false },
      action: 'disabled',
      text: '请先选择一个选项',
    },
    {
      label: '已作答非末题 → next',
      input: { answered: true, isLast: false, summaryVisible: false },
      action: 'next',
      text: '下一题',
    },
    {
      label: '已作答末题未看小结 → finish',
      input: { answered: true, isLast: true, summaryVisible: false },
      action: 'finish',
      text: '查看本轮小结',
    },
    {
      label: '看完小结 → summary',
      input: { answered: true, isLast: true, summaryVisible: true },
      action: 'summary',
      text: '再来一组 5 题',
    },
  ];

  for (const item of cases) {
    it(item.label, () => {
      expect(resolveQuizPrimaryAction(item.input)).toBe(item.action);
      expect(quizPrimaryLabel(item.action)).toBe(item.text);
    });
  }
});

describe('小结文案', () => {
  function makeSummary(overrides: Partial<PracticeSessionSummary> = {}): PracticeSessionSummary {
    return {
      questionCount: 5,
      answeredCount: 5,
      correctCount: 3,
      wrongCount: 2,
      newMistakeCount: 2,
      dueCount: 1,
      completed: true,
      ...overrides,
    };
  }

  it('答满：本轮答对 3 / 5 题', () => {
    expect(summaryHeadline(makeSummary())).toBe('本轮答对 3 / 5 题');
  });

  it('未答满：补注总题数', () => {
    expect(
      summaryHeadline(makeSummary({ answeredCount: 3, correctCount: 2, completed: false })),
    ).toBe('本轮答对 2 / 3 题（共 5 题）');
  });

  it('零新增零到期：鼓励兜底文案', () => {
    expect(summaryDetail(makeSummary({ newMistakeCount: 0, dueCount: 0 }))).toBe(
      '错题本没有新增，继续保持。',
    );
  });

  it('新增与到期都大于 0：用「；」拼接', () => {
    expect(summaryDetail(makeSummary())).toBe('新收进错题本 2 道；复习了 1 道到期错题');
  });

  it('只有到期复习时只出现一段', () => {
    expect(summaryDetail(makeSummary({ newMistakeCount: 0, dueCount: 4 }))).toBe(
      '复习了 4 道到期错题',
    );
  });

  it('文案零 emoji（无高码位字符）', () => {
    const headline = summaryHeadline(makeSummary());
    const detail = summaryDetail(makeSummary());
    for (const text of [headline, detail]) {
      for (const char of text) {
        expect(char.codePointAt(0) ?? 0).toBeLessThan(0x1f000);
      }
    }
  });
});

describe('知识卡动作区 resolveDeckActions', () => {
  const statuses: readonly CardProgressStatus[] = ['unseen', 'viewed', 'understood'];

  it('正面：primaryLabel 翻看解析，其余 can* 全 false', () => {
    for (const status of statuses) {
      const state = resolveDeckActions({
        flipped: false,
        status,
        relatedCount: 2,
        hasEvidence: true,
      });
      expect(state.primaryLabel).toBe('翻看解析');
      expect(state.canMarkUnderstood).toBe(false);
      expect(state.canPracticeRelated).toBe(false);
      expect(state.canOpenEvidence).toBe(false);
    }
  });

  it('understoodLabel 按状态给出，正面也生效', () => {
    expect(
      resolveDeckActions({ flipped: false, status: 'understood', relatedCount: 0, hasEvidence: false })
        .understoodLabel,
    ).toBe('已领悟');
    expect(
      resolveDeckActions({ flipped: false, status: 'unseen', relatedCount: 0, hasEvidence: false })
        .understoodLabel,
    ).toBe('标记已领悟');
    expect(
      resolveDeckActions({ flipped: false, status: 'viewed', relatedCount: 0, hasEvidence: false })
        .understoodLabel,
    ).toBe('标记已领悟');
  });

  it('背面：primaryLabel 下一张卡，未领悟时允许标记', () => {
    const state = resolveDeckActions({
      flipped: true,
      status: 'viewed',
      relatedCount: 0,
      hasEvidence: false,
    });
    expect(state.primaryLabel).toBe('下一张卡');
    expect(state.canMarkUnderstood).toBe(true);
    expect(state.canPracticeRelated).toBe(false);
    expect(state.canOpenEvidence).toBe(false);
  });

  it('背面已领悟：canMarkUnderstood 关闭', () => {
    expect(
      resolveDeckActions({ flipped: true, status: 'understood', relatedCount: 0, hasEvidence: false })
        .canMarkUnderstood,
    ).toBe(false);
  });

  it('背面：关联题与依据各自独立开关', () => {
    const state = resolveDeckActions({
      flipped: true,
      status: 'unseen',
      relatedCount: 3,
      hasEvidence: true,
    });
    expect(state.canPracticeRelated).toBe(true);
    expect(state.canOpenEvidence).toBe(true);
    expect(
      resolveDeckActions({ flipped: true, status: 'unseen', relatedCount: 0, hasEvidence: false })
        .canPracticeRelated,
    ).toBe(false);
    expect(
      resolveDeckActions({ flipped: true, status: 'unseen', relatedCount: 2, hasEvidence: false })
        .canOpenEvidence,
    ).toBe(false);
  });
});

describe('答案键辅助', () => {
  it('answersForSession：按题序返回，缺失为 null', () => {
    const snapshot = makeSnapshot({
      answers: {
        [practiceAnswerKey('book-1', 'q1')]: makeAnswer(true),
      },
    });
    const answers = answersForSession(snapshot);
    expect(answers).toHaveLength(2);
    expect(answers[0]).not.toBeNull();
    expect(answers[0]?.isCorrect).toBe(true);
    expect(answers[1]).toBeNull();
  });

  it('answersForSession：空快照全部为 null，且长度与题序一致', () => {
    const answers = answersForSession(makeSnapshot());
    expect(answers).toHaveLength(2);
    expect(answers[0]).toBeNull();
    expect(answers[1]).toBeNull();
  });

  it('sourceFor：命中快照来源', () => {
    const snapshot = makeSnapshot({
      sources: { [practiceAnswerKey('book-2', 'q2')]: 'due' satisfies PracticeQuestionSource },
    });
    expect(sourceFor(snapshot, 'book-2', 'q2')).toBe('due');
    expect(sourceFor(snapshot, 'book-1', 'q1')).toBe('new');
  });

  it('sourceFor：缺失默认 new', () => {
    expect(sourceFor(makeSnapshot(), 'book-1', 'q1')).toBe('new');
    expect(sourceFor(makeSnapshot(), 'book-9', 'q9')).toBe('new');
  });
});

describe('作用域 Chip scopeChipLabel', () => {
  it('null → 全部藏书', () => {
    expect(scopeChipLabel(null)).toBe('全部藏书');
  });

  it('空标题兜底全部藏书', () => {
    expect(scopeChipLabel('   ')).toBe('全部藏书');
  });

  it('正常书名加书名号', () => {
    expect(scopeChipLabel('呼兰河传')).toBe('《呼兰河传》');
  });
});

describe('复习进度标签 reviewScheduleLabel', () => {
  it('mastered → 已掌握', () => {
    expect(reviewScheduleLabel(makeReviewItem({ status: 'mastered' }))).toBe('已掌握');
  });

  it('paused → 已暂停复习', () => {
    expect(reviewScheduleLabel(makeReviewItem({ status: 'paused' }))).toBe('已暂停复习');
  });

  it('isDue → 今日到期 + 第 N 次复习', () => {
    expect(reviewScheduleLabel(makeReviewItem({ isDue: true }))).toBe(
      '今日到期 · 第 2 次复习（4 天后）',
    );
    expect(reviewScheduleLabel(makeReviewItem({ isDue: true, stage: 3, intervalDays: 16 }))).toBe(
      '今日到期 · 第 4 次复习（16 天后）',
    );
  });

  it('stage 0..4：stage 0 → 第 1 次复习，天数按实际排期动态展示', () => {
    for (const stage of [0, 1, 2, 3, 4] as const) {
      expect(reviewScheduleLabel(makeReviewItem({ stage }))).toBe(
        `下次复习 2026-12-15 · 第 ${stage + 1} 次复习（4 天后）`,
      );
    }
    expect(
      reviewScheduleLabel(makeReviewItem({ stage: 0, intervalDays: 2, nextReviewDate: '2026-12-17' })),
    ).toBe('下次复习 2026-12-17 · 第 1 次复习（2 天后）');
  });

  it('nextReviewDate 为 null：只输出阶段', () => {
    expect(reviewScheduleLabel(makeReviewItem({ nextReviewDate: null }))).toBe('第 2 次复习（4 天后）');
  });

  it('有日期：下次复习 + 日期 + 阶段', () => {
    expect(reviewScheduleLabel(makeReviewItem())).toBe('下次复习 2026-12-15 · 第 2 次复习（4 天后）');
  });
});

describe('复习队列汇总 reviewQueueSummaryLabel', () => {
  function makeSummary(
    overrides: Partial<PracticeReviewQueueSummary> = {},
  ): PracticeReviewQueueSummary {
    return {
      dueCount: 0,
      scheduledCount: 0,
      pausedCount: 0,
      masteredCount: 0,
      ...overrides,
    };
  }

  it('全 0 → 空字符串', () => {
    expect(reviewQueueSummaryLabel(makeSummary())).toBe('');
  });

  it('只有 masteredCount → 空字符串（mastered 不展示）', () => {
    expect(reviewQueueSummaryLabel(makeSummary({ masteredCount: 6 }))).toBe('');
  });

  it('混排：只输出 >0 的段，用「 · 」连接', () => {
    expect(
      reviewQueueSummaryLabel(
        makeSummary({ dueCount: 3, scheduledCount: 5, pausedCount: 1, masteredCount: 9 }),
      ),
    ).toBe('待复习 3 道 · 等待复习 5 道 · 已暂停 1 道');
  });

  it('只到期 / 只排期 / 只暂停', () => {
    expect(reviewQueueSummaryLabel(makeSummary({ dueCount: 2 }))).toBe('待复习 2 道');
    expect(reviewQueueSummaryLabel(makeSummary({ scheduledCount: 7 }))).toBe('等待复习 7 道');
    expect(reviewQueueSummaryLabel(makeSummary({ pausedCount: 4 }))).toBe('已暂停 4 道');
  });
});

describe('到期专练按钮 reviewDueActionLabel', () => {
  it('dueCount 0 / 负数 / 非整数 → 空字符串', () => {
    expect(reviewDueActionLabel(0)).toBe('');
    expect(reviewDueActionLabel(-3)).toBe('');
    expect(reviewDueActionLabel(1.5)).toBe('');
  });

  it('dueCount 1 / 12 → 立即复习到期错题（N）', () => {
    expect(reviewDueActionLabel(1)).toBe('立即复习到期错题（1）');
    expect(reviewDueActionLabel(12)).toBe('立即复习到期错题（12）');
  });
});

describe('主观题文案', () => {
  it('subjectiveScoreLabel：0 / 10 分 与 10 / 10 分', () => {
    expect(subjectiveScoreLabel(0)).toBe('0 / 10 分');
    expect(subjectiveScoreLabel(10)).toBe('10 / 10 分');
    expect(subjectiveScoreLabel(8)).toBe('8 / 10 分');
  });

  it('resolveSubjectiveVerdict：AI ≥7 分通过', () => {
    expect(resolveSubjectiveVerdict({ aiScore: 7, selfRatedMastered: null, isCorrect: false })).toBe(
      'passed',
    );
    expect(resolveSubjectiveVerdict({ aiScore: 6, selfRatedMastered: null, isCorrect: false })).toBe(
      'needs_work',
    );
  });

  it('resolveSubjectiveVerdict：自评已掌握通过，自评需复习不通过', () => {
    expect(
      resolveSubjectiveVerdict({ aiScore: null, selfRatedMastered: true, isCorrect: false }),
    ).toBe('passed');
    expect(
      resolveSubjectiveVerdict({ aiScore: null, selfRatedMastered: false, isCorrect: false }),
    ).toBe('needs_work');
  });

  it('resolveSubjectiveVerdict：客观判对通过', () => {
    expect(resolveSubjectiveVerdict({ aiScore: null, selfRatedMastered: null, isCorrect: true })).toBe(
      'passed',
    );
    expect(resolveSubjectiveVerdict({ aiScore: null, selfRatedMastered: null, isCorrect: false })).toBe(
      'needs_work',
    );
  });

  it('resolveSubjectiveVerdict：返回值只可能是两种基调', () => {
    const tones: readonly SubjectiveVerdictTone[] = ['passed', 'needs_work'];
    expect(tones).toContain(resolveSubjectiveVerdict({ aiScore: 3, selfRatedMastered: false, isCorrect: false }));
  });

  it('subjectiveAnswerHeadline：AI 已判分 → 分数回执优先', () => {
    expect(
      subjectiveAnswerHeadline(
        makeSubjectiveAnswer({ aiScore: 8, selfRatedMastered: true }),
      ),
    ).toBe('AI 给了 8 / 10 分');
  });

  it('subjectiveAnswerHeadline：自评已掌握 / 需复习', () => {
    expect(subjectiveAnswerHeadline(makeSubjectiveAnswer({ selfRatedMastered: true }))).toBe(
      '已标记为已掌握',
    );
    expect(subjectiveAnswerHeadline(makeSubjectiveAnswer({ selfRatedMastered: false }))).toBe(
      '已标记为需复习',
    );
  });

  it('subjectiveAnswerHeadline：AI 与自评皆缺 → 中性回执', () => {
    expect(subjectiveAnswerHeadline(makeSubjectiveAnswer())).toBe('已记录这题的作答');
  });

  it('SUBJECTIVE_SELF_RATE_LABELS：两枚动作键文案', () => {
    expect(SUBJECTIVE_SELF_RATE_LABELS).toEqual({ mastered: '已掌握', needsReview: '需复习' });
  });

  it('rubricLines：空数组 → 空数组', () => {
    expect(rubricLines([])).toEqual([]);
  });

  it('rubricLines：逐条编号并 trim，过滤空白条目', () => {
    expect(rubricLines(['点出比喻', '  结合原文  ', '   ', '联系作者生平'])).toEqual([
      '1. 点出比喻',
      '2. 结合原文',
      '3. 联系作者生平',
    ]);
  });
});

describe('模式与题型标签（VAN-245）', () => {
  it('practiceModeLabel：deck / quiz 固定文案', () => {
    expect(practiceModeLabel('deck' satisfies PracticeMode, 0)).toBe('知识卡组');
    expect(practiceModeLabel('quiz' satisfies PracticeMode, 0)).toBe('小测');
  });

  it('practiceModeLabel：review 无到期无角标，有到期带角标', () => {
    expect(practiceModeLabel('review' satisfies PracticeMode, 0)).toBe('错题本');
    expect(practiceModeLabel('review' satisfies PracticeMode, 6)).toBe('错题本 · 6');
  });

  it('questionTypeLabel：三种题型中文标签', () => {
    expect(questionTypeLabel('subjective')).toBe('简答题');
    expect(questionTypeLabel('true_false')).toBe('判断题');
    expect(questionTypeLabel('single_choice')).toBe('单选题');
  });
});

describe('主按钮 disabled 文案按题型区分（VAN-245）', () => {
  it('disabled + subjective → 写下你的回答后提交', () => {
    expect(quizPrimaryLabel('disabled', 'subjective')).toBe('写下你的回答后提交');
  });

  it('disabled 不传第二参 → 旧文案请先选择一个选项', () => {
    expect(quizPrimaryLabel('disabled')).toBe('请先选择一个选项');
    expect(quizPrimaryLabel('disabled', 'single_choice')).toBe('请先选择一个选项');
    expect(quizPrimaryLabel('disabled', 'true_false')).toBe('请先选择一个选项');
  });
});

describe('情境对练文案（VAN-246）', () => {
  it('practiceModeLabel：roleplay 在 dueCount 0 与 6 都是「情境对练」', () => {
    expect(practiceModeLabel('roleplay' satisfies PracticeMode, 0)).toBe('情境对练');
    expect(practiceModeLabel('roleplay' satisfies PracticeMode, 6)).toBe('情境对练');
  });

  it('roleplayRoundLabel：1..3 逐轮递进', () => {
    expect(roleplayRoundLabel(1)).toBe('第 1 / 3 轮');
    expect(roleplayRoundLabel(2)).toBe('第 2 / 3 轮');
    expect(roleplayRoundLabel(3)).toBe('第 3 / 3 轮');
  });

  it('roleplayRoundLabel：越界与非法轮次收敛到合法区间', () => {
    expect(roleplayRoundLabel(0)).toBe('第 1 / 3 轮');
    expect(roleplayRoundLabel(4)).toBe('第 3 / 3 轮');
    expect(roleplayRoundLabel(Number.NaN)).toBe('第 1 / 3 轮');
  });

  it('roleplayScoreLabel：整数 0..10 输出「N / 10 分」', () => {
    expect(roleplayScoreLabel(8)).toBe('8 / 10 分');
    expect(roleplayScoreLabel(0)).toBe('0 / 10 分');
    expect(roleplayScoreLabel(10)).toBe('10 / 10 分');
  });

  it('roleplayScoreLabel：null / 越界 / 小数 → 空串（UI 隐藏分数）', () => {
    expect(roleplayScoreLabel(null)).toBe('');
    expect(roleplayScoreLabel(11)).toBe('');
    expect(roleplayScoreLabel(-1)).toBe('');
    expect(roleplayScoreLabel(8.5)).toBe('');
  });

  it('roleplaySummaryHeadline：本场对练完成 · 第 3 / 3 轮', () => {
    expect(roleplaySummaryHeadline()).toBe('本场对练完成 · 第 3 / 3 轮');
  });

  it('roleplayHistoryTitle：双段与单段拼接', () => {
    expect(roleplayHistoryTitle({ bookTitle: '山月记', scenarioTitle: '劝诱史官' })).toBe(
      '《山月记》· 劝诱史官',
    );
    expect(roleplayHistoryTitle({ bookTitle: '山月记', scenarioTitle: null })).toBe('《山月记》');
    expect(roleplayHistoryTitle({ bookTitle: null, scenarioTitle: '劝诱史官' })).toBe('劝诱史官');
  });

  it('roleplayHistoryTitle：都缺失 / 空串 → 兜底「已归档的对练情境」', () => {
    expect(roleplayHistoryTitle({ bookTitle: null, scenarioTitle: null })).toBe(
      '已归档的对练情境',
    );
    expect(roleplayHistoryTitle({ bookTitle: '   ', scenarioTitle: '' })).toBe(
      '已归档的对练情境',
    );
  });

  it('roleplayHistoryMeta：有分数拼「日期 · 分数」，无分数只留日期', () => {
    expect(roleplayHistoryMeta({ localDate: '2026-12-14', score: 8 })).toBe(
      '2026-12-14 · 8 / 10 分',
    );
    expect(roleplayHistoryMeta({ localDate: '2026-12-14', score: null })).toBe('2026-12-14');
  });

  it('resolveRoleplayInputState：按 Key 探测与完成态解析四态', () => {
    expect(resolveRoleplayInputState({ hasAiKey: false, completed: false })).toBe('key_missing');
    expect(resolveRoleplayInputState({ hasAiKey: null, completed: false })).toBe('probing');
    expect(resolveRoleplayInputState({ hasAiKey: true, completed: false })).toBe('ready');
    // 完成态优先：即使 Key 未配置也不再渲染输入区。
    expect(resolveRoleplayInputState({ hasAiKey: false, completed: true })).toBe('complete');
    expect(resolveRoleplayInputState({ hasAiKey: true, completed: true })).toBe('complete');
  });

  it('roleplaySpeakerLabel：首条对手「对手 · 开场」，后续对手「对手」，用户「我」', () => {
    expect(roleplaySpeakerLabel({ role: 'opponent', isOpening: true })).toBe('对手 · 开场');
    expect(roleplaySpeakerLabel({ role: 'opponent', isOpening: false })).toBe('对手');
    expect(roleplaySpeakerLabel({ role: 'user', isOpening: false })).toBe('我');
    // 用户永远不可能是开场方（首条固定为对手开场白）。
    expect(roleplaySpeakerLabel({ role: 'user', isOpening: true })).toBe('我');
  });

  it('roleplayScenarioChipLabel：书名 + 情境名加书名号拼接', () => {
    expect(roleplayScenarioChipLabel({ bookTitle: '山月记', title: '劝诱史官' })).toBe(
      '《山月记》· 劝诱史官',
    );
  });

  it('roleplayScenarioSourceLabel：pack / card_fallback 两来源标记', () => {
    expect(roleplayScenarioSourceLabel('pack')).toBe('书包剧本');
    expect(roleplayScenarioSourceLabel('card_fallback')).toBe('由知识卡生成');
  });

  it('roleplaySubmitLabel：按轮次与请求中区分', () => {
    expect(roleplaySubmitLabel({ round: 1, pending: false })).toBe('发送这一轮');
    expect(roleplaySubmitLabel({ round: 3, pending: false })).toBe('提交并看复盘');
    expect(roleplaySubmitLabel({ round: 2, pending: true })).toBe('正在等对方回应…');
  });

  it('roleplayInputPlaceholder：三轮各有引导且互不相同', () => {
    const round1 = roleplayInputPlaceholder(1);
    const round2 = roleplayInputPlaceholder(2);
    const round3 = roleplayInputPlaceholder(3);
    expect(round1.length).toBeGreaterThan(0);
    expect(round2.length).toBeGreaterThan(0);
    expect(round3.length).toBeGreaterThan(0);
    expect(round1).not.toBe(round2);
    expect(round2).not.toBe(round3);
    expect(round1).not.toBe(round3);
  });

  it('三个常量文案非空', () => {
    expect(ROLEPLAY_KEY_MISSING_HINT.length).toBeGreaterThan(0);
    expect(ROLEPLAY_HISTORY_EMPTY.length).toBeGreaterThan(0);
    expect(ROLEPLAY_SCENARIO_EMPTY.length).toBeGreaterThan(0);
  });

  it('roleplay 文案零 emoji（无高码位字符）', () => {
    const texts = [
      roleplayRoundLabel(1),
      roleplayInputPlaceholder(1),
      roleplaySubmitLabel({ round: 2, pending: true }),
      roleplaySummaryHeadline(),
      ROLEPLAY_KEY_MISSING_HINT,
      ROLEPLAY_HISTORY_EMPTY,
      ROLEPLAY_SCENARIO_EMPTY,
    ];
    for (const text of texts) {
      for (const char of text) {
        expect(char.codePointAt(0) ?? 0).toBeLessThan(0x1f000);
      }
    }
  });

  it('resolveRoleplayTurnEffect：第 1 / 2 轮绝不落库，只推进对话', () => {
    expect(
      resolveRoleplayTurnEffect({
        requestedRound: 1,
        outcomeCompleted: false,
        stillOwner: true,
        attemptAlreadySaved: false,
      }),
    ).toEqual({ kind: 'append_ongoing', nextRound: 2 });
    expect(
      resolveRoleplayTurnEffect({
        requestedRound: 2,
        outcomeCompleted: false,
        stillOwner: true,
        attemptAlreadySaved: false,
      }),
    ).toEqual({ kind: 'append_ongoing', nextRound: 3 });
  });

  it('resolveRoleplayTurnEffect：第 3 轮完成才允许原子落库', () => {
    expect(
      resolveRoleplayTurnEffect({
        requestedRound: 3,
        outcomeCompleted: true,
        stillOwner: true,
        attemptAlreadySaved: false,
      }),
    ).toEqual({ kind: 'persist_terminal' });
  });

  it('resolveRoleplayTurnEffect：同场已保存 / 迟到回包 / 形状不符一律 ignore', () => {
    // 同一场已保存过：绝不二次入队。
    expect(
      resolveRoleplayTurnEffect({
        requestedRound: 3,
        outcomeCompleted: true,
        stillOwner: true,
        attemptAlreadySaved: true,
      }),
    ).toEqual({ kind: 'ignore' });
    // 迟到回包（已切情境 / 切书）：绝不串场、绝不落库。
    for (const requestedRound of [1, 2, 3] as const) {
      expect(
        resolveRoleplayTurnEffect({
          requestedRound,
          outcomeCompleted: requestedRound === 3,
          stillOwner: false,
          attemptAlreadySaved: false,
        }),
      ).toEqual({ kind: 'ignore' });
    }
    // 第 3 轮却没拿到终局复盘：不落库。
    expect(
      resolveRoleplayTurnEffect({
        requestedRound: 3,
        outcomeCompleted: false,
        stillOwner: true,
        attemptAlreadySaved: false,
      }),
    ).toEqual({ kind: 'ignore' });
    // 第 1 / 2 轮却拿到终局复盘：形状不符，丢弃。
    for (const requestedRound of [1, 2] as const) {
      expect(
        resolveRoleplayTurnEffect({
          requestedRound,
          outcomeCompleted: true,
          stillOwner: true,
          attemptAlreadySaved: false,
        }),
      ).toEqual({ kind: 'ignore' });
    }
  });
});

describe('小测题型筛选与空状态文案（VAN-323）', () => {
  it('quizTypeFilterLabel：全部 / 单选 / 判断 / 问答 四态', () => {
    expect(quizTypeFilterLabel(null)).toBe('全部');
    expect(quizTypeFilterLabel('single_choice')).toBe('单选');
    expect(quizTypeFilterLabel('true_false')).toBe('判断');
    expect(quizTypeFilterLabel('subjective')).toBe('问答');
  });

  it('quizEmptyCopy：单书分题型标题与正文', () => {
    expect(quizEmptyCopy({ scopeBookId: 'book-1', scopeQuestionType: 'single_choice' })).toEqual({
      title: '这本书还没有可练的单选题',
      message: '这本书的书包里暂时没有这类题目。切回全部题型，或换一本书看看。',
    });
    expect(quizEmptyCopy({ scopeBookId: 'book-1', scopeQuestionType: 'true_false' })).toEqual({
      title: '这本书还没有可练的判断题',
      message: '这本书的书包里暂时没有这类题目。切回全部题型，或换一本书看看。',
    });
    expect(quizEmptyCopy({ scopeBookId: 'book-1', scopeQuestionType: 'subjective' })).toEqual({
      title: '这本书还没有可练的问答题',
      message: '这本书的书包里暂时没有这类题目。切回全部题型，或换一本书看看。',
    });
  });

  it('quizEmptyCopy：全部藏书分题型标题与正文', () => {
    expect(quizEmptyCopy({ scopeBookId: null, scopeQuestionType: 'single_choice' })).toEqual({
      title: '还没有可练的单选题',
      message: '书房的这些书包暂时没有这类题目。切回全部题型，或导入带这类题目的题包。',
    });
    expect(quizEmptyCopy({ scopeBookId: null, scopeQuestionType: 'true_false' })).toEqual({
      title: '还没有可练的判断题',
      message: '书房的这些书包暂时没有这类题目。切回全部题型，或导入带这类题目的题包。',
    });
    expect(quizEmptyCopy({ scopeBookId: null, scopeQuestionType: 'subjective' })).toEqual({
      title: '还没有可练的问答题',
      message: '书房的这些书包暂时没有这类题目。切回全部题型，或导入带这类题目的题包。',
    });
  });

  it('quizEmptyCopy：scopeQuestionType 为 null 时保留原有兜底口径', () => {
    expect(quizEmptyCopy({ scopeBookId: 'book-1', scopeQuestionType: null })).toEqual({
      title: '这本书还没有可练的客观题',
      message: '这本书的书包暂时没有带这类内容。换一本书，或回到全部藏书看看。',
    });
    expect(quizEmptyCopy({ scopeBookId: null, scopeQuestionType: null })).toEqual({
      title: '还没有可练的客观题',
      message: '书房的这些书包暂时没有带知识卡或客观 / 判断题。导入题包后，这里就热闹了。',
    });
  });

  it('performLeaveDrillForOrdinary：未提供 scopeQuestionType 时保持旧调用形状', async () => {
    const ensureSession = vi.fn(async () => null);
    await performLeaveDrillForOrdinary({
      forceNewWhenMissing: true,
      scopeBookId: 'book-x',
      exitDrillSession: async () => ({ status: 'empty' }),
      ensureSession,
      showToast: () => {},
    });
    expect(ensureSession).toHaveBeenCalledWith({ bookId: 'book-x', forceNew: true });
  });

  it('performLeaveDrillForOrdinary：提供 scopeQuestionType 时透传（含显式 null）', async () => {
    const ensureSubjective = vi.fn(async () => null);
    await performLeaveDrillForOrdinary({
      forceNewWhenMissing: false,
      scopeBookId: 'book-x',
      scopeQuestionType: 'subjective',
      exitDrillSession: async () => ({ status: 'empty' }),
      ensureSession: ensureSubjective,
      showToast: () => {},
    });
    expect(ensureSubjective).toHaveBeenCalledWith({
      bookId: 'book-x',
      forceNew: false,
      scopeQuestionType: 'subjective',
    });

    const ensureAll = vi.fn(async () => null);
    await performLeaveDrillForOrdinary({
      forceNewWhenMissing: true,
      scopeBookId: null,
      scopeQuestionType: null,
      exitDrillSession: async () => ({ status: 'empty' }),
      ensureSession: ensureAll,
      showToast: () => {},
    });
    expect(ensureAll).toHaveBeenCalledWith({
      bookId: null,
      forceNew: true,
      scopeQuestionType: null,
    });
  });
});
