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
  PracticeQuestionItem,
  PracticeQuestionSource,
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

/** 题型标签（VAN-245 预留 subjective → 简答题）。 */
function questionTypeLabel(type: PracticeQuestionItem['type']): string {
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

/** 主按钮中文文案。 */
export function quizPrimaryLabel(action: PracticePrimaryAction): string {
  if (action === 'next') {
    return '下一题';
  }
  if (action === 'finish') {
    return '查看本轮小结';
  }
  if (action === 'summary') {
    return '再来一组 5 题';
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
