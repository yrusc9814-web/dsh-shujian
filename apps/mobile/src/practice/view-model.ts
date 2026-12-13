/**
 * 训练场纯函数视图模型层（VAN-244）。
 *
 * 全文件零 React、零 SQLite、零宿主 API、零 emoji：只消费
 * `../practice/types`（含 `../db/library-store` 的 `LibraryBookKind`）里的
 * 共享类型，把持久化层给出的纯数据映射成 UI 可直接绑定的纯数据。
 * 单测见 `__tests__/view-model.test.ts`（不连库、不 mock）。
 *
 * 注意：本轮小结的汇总口径由持久化层的 `summarizePracticeSession`
 * （`src/db/practice-store.ts`）负责，本文件只做小结文案格式化。
 */
import type { CardProgressStatus } from '@glint/core';

import type { LibraryBookKind } from '../db/library-store';
import { practiceAnswerKey } from './types';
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
} from './types';

/** 知识卡 → 扇形卡面数据的形状（结构与 `KnowledgeDeckCard` 兼容）。 */
export interface KnowledgeDeckCardView {
  readonly id: string;
  readonly template: LibraryBookKind;
  /** 卡面顶部小字栏目说明。 */
  readonly eyebrow: string;
  /** literary 为衬线金句，methodology 为衬线标题。 */
  readonly title: string;
  /** methodology 卡面正文；literary 留空字符串。 */
  readonly body: string;
  /** 出处，右对齐印在 Hairline 之下。 */
  readonly source: string;
  /** 状态标签 + 关联题数。 */
  readonly tags: readonly string[];
  /** 反面短语结论；缺省时组件用固定兜底文案。 */
  readonly backHeadline?: string;
  /** 反面详细解析；缺省时回退到正面 `body`。 */
  readonly backBody?: string;
}

/** 选项视觉基调（DESIGN.md PO-3）。 */
export type OptionTone = 'idle' | 'correct' | 'wrong' | 'muted';

/** 单个选项在某一刻的完整视觉状态。 */
export interface OptionVisualState {
  readonly tone: OptionTone;
  /** true 时常量勾环。 */
  readonly showCheckRing: boolean;
  /** true 时右侧 X。 */
  readonly showXGlyph: boolean;
  /** 是否铺 #EAF3EE 淡底。 */
  readonly tinted: boolean;
}

/** 微练底部主按钮的状态。 */
export type PracticePrimaryAction = 'disabled' | 'next' | 'finish' | 'summary';

/** 知识卡动作区的完整状态。 */
export interface DeckActionState {
  /** 正面「翻看解析」/ 背面「下一张卡」。 */
  readonly primaryLabel: string;
  /** 背面且 status !== 'understood'。 */
  readonly canMarkUnderstood: boolean;
  /** status==='understood' ? '已领悟' : '标记已领悟'。 */
  readonly understoodLabel: string;
  /** 背面 && relatedCount > 0。 */
  readonly canPracticeRelated: boolean;
  /** 背面 && hasEvidence。 */
  readonly canOpenEvidence: boolean;
}

/**
 * 取第一句：以第一个句读收束符（。！？；）结尾的片段（含标点）；
 * 无标点则整段去首尾空白。绝不截断到空串。
 */
export function firstSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  const terminators = ['。', '！', '？', '；'] as const;
  for (let i = 0; i < trimmed.length; i += 1) {
    const char = trimmed.charAt(i);
    if (terminators.some((t) => t === char)) {
      return trimmed.slice(0, i + 1);
    }
  }
  return trimmed;
}

/** 卡片进度状态标签。 */
function statusLabel(status: CardProgressStatus): string {
  if (status === 'understood') {
    return '已领悟';
  }
  if (status === 'viewed') {
    return '已翻看';
  }
  return '未读';
}

/** 知识卡 → 扇形卡面纯数据映射。 */
export function toKnowledgeDeckCard(card: PracticeCardItem): KnowledgeDeckCardView {
  const eyebrow = card.bookKind === 'literary' ? '文学人文 · 摘句' : '阅读方法论 · 卡片';
  // 正面统一展示 `title` + `front_trigger`：文学卡以金句为主、触发语为副；
  // 方法论卡以标题为主、触发语为正文。两者都不丢信息。
  const body = card.frontTrigger;
  const trimmedAuthor = card.bookAuthor.trim();
  const source =
    trimmedAuthor.length > 0 ? `《${card.bookTitle}》${trimmedAuthor}` : `《${card.bookTitle}》`;

  const tags: string[] = [statusLabel(card.status)];
  if (card.relatedObjectiveQuestionIds.length > 0) {
    tags.push(`关联题 ${card.relatedObjectiveQuestionIds.length}`);
  }

  const backSegments: string[] = [card.backInsight];
  if (card.commonPitfall !== null && card.commonPitfall.trim().length > 0) {
    backSegments.push(`易混点：${card.commonPitfall}`);
  }
  if (card.actionStep !== null && card.actionStep.trim().length > 0) {
    backSegments.push(`微行动：${card.actionStep}`);
  }
  const backBody = backSegments.filter((segment) => segment.trim().length > 0).join('\n');

  const backHeadline = firstSentence(card.backInsight);

  return {
    id: card.cardId,
    template: card.bookKind,
    eyebrow,
    title: card.title,
    body,
    source,
    tags,
    ...(backHeadline.length > 0 ? { backHeadline } : {}),
    ...(backBody.length > 0 ? { backBody } : {}),
  };
}

/** 题型中文标签（VAN-245 起 export 供 UI 复习列表复用）。 */
export function questionTypeLabel(type: PracticeQuestionItem['type']): string {
  if (type === 'true_false') {
    return '判断题';
  }
  if (type === 'subjective') {
    return '简答题';
  }
  return '单选题';
}

/** 微练眉题与进度文案：进度 → 题型 → 来源 → stale，顺序固定。 */
export function quizEyebrowLabel(input: {
  readonly index: number;
  readonly total: number;
  readonly question: Pick<PracticeQuestionItem, 'type' | 'source' | 'stale'>;
  readonly pendingCount?: number;
}): string {
  const segments: string[] = [
    `第 ${input.index + 1} / ${input.total} 题`,
    questionTypeLabel(input.question.type),
  ];
  if (input.question.source === 'due') {
    segments.push('到期错题复习');
  } else if (input.question.source === 'seed') {
    segments.push('知识卡关联');
  }
  if (input.question.stale) {
    segments.push('题包已更新');
  }
  return segments.join(' · ');
}

/** 未作答时所有选项共用的初始视觉。 */
const IDLE_OPTION_VISUAL: OptionVisualState = {
  tone: 'idle',
  showCheckRing: false,
  showXGlyph: false,
  tinted: false,
};

/** 已作答、非正确非所选时所有选项共用的静默视觉。 */
const MUTED_OPTION_VISUAL: OptionVisualState = {
  tone: 'muted',
  showCheckRing: false,
  showXGlyph: false,
  tinted: false,
};

/**
 * 选项视觉状态（严格遵循 DESIGN.md PO-3）：
 * 正确项与所选项重合时只取 correct 分支；主观题（correctOptionIndex 为
 * null）已作答也不出现 correct / wrong。
 */
export function resolveOptionVisual(input: {
  readonly optionIndex: number;
  readonly correctOptionIndex: number | null;
  readonly answered: boolean;
  readonly selectedOptionIndex: number | null;
}): OptionVisualState {
  if (!input.answered) {
    return IDLE_OPTION_VISUAL;
  }
  const isCorrectOption =
    input.correctOptionIndex !== null && input.optionIndex === input.correctOptionIndex;
  if (isCorrectOption) {
    return { tone: 'correct', showCheckRing: true, showXGlyph: false, tinted: true };
  }
  const isSelectedOption =
    input.correctOptionIndex !== null &&
    input.selectedOptionIndex !== null &&
    input.optionIndex === input.selectedOptionIndex;
  if (isSelectedOption) {
    return { tone: 'wrong', showCheckRing: false, showXGlyph: true, tinted: false };
  }
  return MUTED_OPTION_VISUAL;
}

/**
 * 微练底部主按钮状态。
 */
export function resolveQuizPrimaryAction(input: {
  readonly answered: boolean;
  readonly isLast: boolean;
  readonly summaryVisible: boolean;
}): PracticePrimaryAction {
  if (!input.answered) {
    return 'disabled';
  }
  if (!input.isLast) {
    return 'next';
  }
  return input.summaryVisible ? 'summary' : 'finish';
}

/** 主按钮中文文案；disabled 时按题型区分提示（主观题无选项可选）。 */
export function quizPrimaryLabel(
  action: PracticePrimaryAction,
  questionType?: PracticeQuestionItem['type'],
): string {
  if (action === 'next') {
    return '下一题';
  }
  if (action === 'finish') {
    return '查看本轮小结';
  }
  if (action === 'summary') {
    return '再来一组 5 题';
  }
  if (questionType === 'subjective') {
    return '写下你的回答后提交';
  }
  return '请先选择一个选项';
}

/**
 * 小结标题：答满用总题数口径，未答满补注总题数。
 */
export function summaryHeadline(summary: PracticeSessionSummary): string {
  if (summary.answeredCount < summary.questionCount) {
    return `本轮答对 ${summary.correctCount} / ${summary.answeredCount} 题（共 ${summary.questionCount} 题）`;
  }
  return `本轮答对 ${summary.correctCount} / ${summary.questionCount} 题`;
}

/**
 * 小结明细：错题本动态 + 到期复习，两段都只在 >0 时出现。
 */
export function summaryDetail(summary: PracticeSessionSummary): string {
  const segments: string[] = [];
  if (summary.newMistakeCount > 0) {
    segments.push(`新收进错题复习 ${summary.newMistakeCount} 道`);
  }
  if (summary.dueCount > 0) {
    segments.push(`复习了 ${summary.dueCount} 道到期错题`);
  }
  if (segments.length === 0) {
    return '错题本没有新增，继续保持。';
  }
  return segments.join('；');
}

/** 知识卡动作区状态。 */
export function resolveDeckActions(input: {
  readonly flipped: boolean;
  readonly status: CardProgressStatus;
  readonly relatedCount: number;
  readonly hasEvidence: boolean;
}): DeckActionState {
  const understoodLabel =
    input.status === 'understood' ? '已领悟' : '标记已领悟';
  if (!input.flipped) {
    return {
      primaryLabel: '翻看解析',
      canMarkUnderstood: false,
      understoodLabel,
      canPracticeRelated: false,
      canOpenEvidence: false,
    };
  }
  return {
    primaryLabel: '下一张卡',
    canMarkUnderstood: input.status !== 'understood',
    understoodLabel,
    canPracticeRelated: input.relatedCount > 0,
    canOpenEvidence: input.hasEvidence,
  };
}

/**
 * 答案键辅助：按快照题序返回每题作答，缺失为 null。
 */
export function answersForSession(
  snapshot: PracticeSessionSnapshot,
): readonly (PracticeSessionAnswer | null)[] {
  return snapshot.items.map((item) => {
    const answer = snapshot.answers[practiceAnswerKey(item.bookId, item.questionId)];
    return answer === undefined ? null : answer;
  });
}

/**
 * 按快照题序解析某题的出题来源；缺失默认 'new'（与持久化层一致）。
 */
export function sourceFor(
  snapshot: PracticeSessionSnapshot,
  bookId: string,
  questionId: string,
): PracticeQuestionSource {
  return snapshot.sources[practiceAnswerKey(bookId, questionId)] ?? 'new';
}

/** 作用域 Chip 标签：null / 空标题 → 全部藏书。 */
export function scopeChipLabel(bookTitle: string | null): string {
  if (bookTitle === null || bookTitle.trim().length === 0) {
    return '全部藏书';
  }
  return `《${bookTitle}》`;
}

/* ------------------------------------------------------------------ */
/* 错题复习队列 / 主观简答文案（VAN-245）                                 */
/* ------------------------------------------------------------------ */

/**
 * 复习进度标签。
 * 优先级：mastered → paused → isDue → 无日期（第 N 阶）→ 有日期（下次复习 + 第 N 阶）。
 */
export function reviewScheduleLabel(
  item: Pick<
    PracticeReviewQueueItem,
    'status' | 'isDue' | 'nextReviewDate' | 'intervalDays' | 'stage'
  >,
): string {
  if (item.status === 'mastered') {
    return '已掌握';
  }
  if (item.status === 'paused') {
    return '已暂停复习';
  }
  if (item.isDue) {
    return `今日到期 · 第 ${item.stage + 1} 阶（${item.intervalDays} 天）`;
  }
  const stageText = `第 ${item.stage + 1} 阶（${item.intervalDays} 天）`;
  if (item.nextReviewDate === null) {
    return stageText;
  }
  return `下次复习 ${item.nextReviewDate} · ${stageText}`;
}

/**
 * 复习队列汇总：「待复习 N 道 · 排期中 M 道 · 已暂停 K 道」。
 * 只输出 >0 的段（masteredCount 不展示），全 0 返回空字符串。
 */
export function reviewQueueSummaryLabel(summary: PracticeReviewQueueSummary): string {
  const segments: string[] = [];
  if (summary.dueCount > 0) {
    segments.push(`待复习 ${summary.dueCount} 道`);
  }
  if (summary.scheduledCount > 0) {
    segments.push(`排期中 ${summary.scheduledCount} 道`);
  }
  if (summary.pausedCount > 0) {
    segments.push(`已暂停 ${summary.pausedCount} 道`);
  }
  return segments.join(' · ');
}

/**
 * 到期专练主按钮：「立即复习到期错题（N）」。
 * N<=0 或非整数时返回空字符串（UI 隐藏按钮）。
 */
export function reviewDueActionLabel(dueCount: number): string {
  if (!Number.isInteger(dueCount) || dueCount <= 0) {
    return '';
  }
  return `立即复习到期错题（${dueCount}）`;
}

/** 主观题分数：「8 / 10 分」。 */
export function subjectiveScoreLabel(score: number): string {
  return `${score} / 10 分`;
}

/** 主观题判定基调：AI 分数 / 自评 / 客观判分任一通过即通过。 */
export type SubjectiveVerdictTone = 'passed' | 'needs_work';

/** 主观题判定：AI ≥7 分、自评已掌握或客观判对均视为通过。 */
export function resolveSubjectiveVerdict(input: {
  readonly aiScore: number | null;
  readonly selfRatedMastered: boolean | null;
  readonly isCorrect: boolean;
}): SubjectiveVerdictTone {
  const passed =
    (input.aiScore !== null && input.aiScore >= 7) ||
    input.selfRatedMastered === true ||
    input.isCorrect;
  return passed ? 'passed' : 'needs_work';
}

/**
 * 主观题已答回执：
 * AI 已判分 → 分数回执；否则按自评结果；两者皆缺 → 中性「已记录」。
 */
export function subjectiveAnswerHeadline(answer: PracticeSessionAnswer): string {
  if (answer.aiScore !== null) {
    return `AI 给了 ${answer.aiScore} / 10 分`;
  }
  if (answer.selfRatedMastered === true) {
    return '已标记为已掌握';
  }
  if (answer.selfRatedMastered === false) {
    return '已标记为需复习';
  }
  return '已记录这题的作答';
}

/**
 * 评分细则逐条编号：「1. 点出比喻」「2. 结合原文」。
 * 先过滤 trim 后为空的条目，再按剩余顺序编号；空数组返回空数组。
 */
export function rubricLines(rubric: readonly string[]): readonly string[] {
  return rubric
    .filter((item) => item.trim().length > 0)
    .map((item, i) => `${i + 1}. ${item.trim()}`);
}

/** 自评两枚动作键文案。 */
export const SUBJECTIVE_SELF_RATE_LABELS: {
  readonly mastered: string;
  readonly needsReview: string;
} = {
  mastered: '已掌握',
  needsReview: '需复习',
};

/** 三模式 Chip 文案；review 模式带到期题数角标。 */
export function practiceModeLabel(mode: PracticeMode, dueCount: number): string {
  if (mode === 'deck') {
    return '知识卡组';
  }
  if (mode === 'quiz') {
    return '随堂问答';
  }
  return dueCount > 0 ? `错题复习 · ${dueCount}` : '错题复习';
}
