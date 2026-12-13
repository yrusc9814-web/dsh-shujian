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
 * 8. scopeChipLabel：null / 空标题兜底 / 正常书名。
 */
import { describe, expect, it } from 'vitest';

import type { CardProgressStatus } from '@glint/core';

import type {
  PracticeCardItem,
  PracticeQuestionItem,
  PracticeQuestionSource,
  PracticeSessionAnswer,
  PracticeSessionSnapshot,
  PracticeSessionSummary,
} from '../types';
import { practiceAnswerKey } from '../types';
import {
  answersForSession,
  firstSentence,
  quizEyebrowLabel,
  quizPrimaryLabel,
  resolveDeckActions,
  resolveOptionVisual,
  resolveQuizPrimaryAction,
  scopeChipLabel,
  sourceFor,
  summaryDetail,
  summaryHeadline,
  toKnowledgeDeckCard,
  type PracticePrimaryAction,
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

  it('判断题 + 到期错题复习', () => {
    expect(
      quizEyebrowLabel({
        index: 2,
        total: 5,
        question: makeQuestion({ type: 'true_false', source: 'due' }),
      }),
    ).toBe('第 3 / 5 题 · 判断题 · 到期错题复习');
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
    ).toBe('第 2 / 5 题 · 简答题 · 到期错题复习 · 题包已更新');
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
    expect(summaryDetail(makeSummary())).toBe('新收进错题复习 2 道；复习了 1 道到期错题');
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
