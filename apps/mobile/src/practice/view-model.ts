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
import { addCalendarDays, isValidCalendarDate, reviewIntervalForStage } from '@glint/core';
import type { CardProgressStatus } from '@glint/core';

import type { LibraryBookKind } from '../db/library-store';
import { practiceAnswerKey, ROLEPLAY_TOTAL_ROUNDS } from './types';
import type {
  ExitDrillSessionOutcome,
  PracticeCardItem,
  PracticeMode,
  PracticeQuestionItem,
  PracticeQuestionKey,
  PracticeQuestionSource,
  PracticeQuestionType,
  PracticeReviewQueueItem,
  PracticeReviewQueueSummary,
  PracticeSession,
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

/** 小测题型筛选 Chip 标签（VAN-323）：null = 全部题型。 */
export function quizTypeFilterLabel(filter: PracticeQuestionType | null): string {
  if (filter === 'single_choice') {
    return '单选';
  }
  if (filter === 'true_false') {
    return '判断';
  }
  if (filter === 'subjective') {
    return '问答';
  }
  return '全部';
}

/**
 * 小测空状态文案（VAN-323）。
 *
 * - `scopeQuestionType !== null`：按题型给出精准标题与指引，绝不再笼统说「客观题」；
 * - `scopeQuestionType === null`：保留原有兜底口径（单书 / 全部藏书）。
 */
export function quizEmptyCopy(input: {
  readonly scopeBookId: string | null;
  readonly scopeQuestionType: PracticeQuestionType | null;
}): { readonly title: string; readonly message: string } {
  const scoped = input.scopeBookId !== null;
  const type = input.scopeQuestionType;
  if (type !== null) {
    if (type === 'single_choice') {
      return {
        title: scoped ? '这本书还没有可练的单选题' : '还没有可练的单选题',
        message: scoped
          ? '这本书的书包里暂时没有这类题目。切回全部题型，或换一本书看看。'
          : '书房的这些书包暂时没有这类题目。切回全部题型，或导入带这类题目的题包。',
      };
    }
    if (type === 'true_false') {
      return {
        title: scoped ? '这本书还没有可练的判断题' : '还没有可练的判断题',
        message: scoped
          ? '这本书的书包里暂时没有这类题目。切回全部题型，或换一本书看看。'
          : '书房的这些书包暂时没有这类题目。切回全部题型，或导入带这类题目的题包。',
      };
    }
    return {
      title: scoped ? '这本书还没有可练的问答题' : '还没有可练的问答题',
      message: scoped
        ? '这本书的书包里暂时没有这类题目。切回全部题型，或换一本书看看。'
        : '书房的这些书包暂时没有这类题目。切回全部题型，或导入带这类题目的题包。',
    };
  }
  return {
    title: scoped ? '这本书还没有可练的客观题' : '还没有可练的客观题',
    message: scoped
      ? '这本书的书包暂时没有带这类内容。换一本书，或回到全部藏书看看。'
      : '书房的这些书包暂时没有带知识卡或客观 / 判断题。导入题包后，这里就热闹了。',
  };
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
    segments.push('到期错题');
  } else if (input.question.source === 'seed') {
    segments.push('知识卡关联');
  } else if (input.question.source === 'drill') {
    segments.push('练习一遍');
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
    segments.push(`新收进错题本 ${summary.newMistakeCount} 道`);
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
  const stageText = `第 ${item.stage + 1} 次复习（${item.intervalDays} 天后）`;
  if (item.isDue) {
    return `今日到期 · ${stageText}`;
  }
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
    segments.push(`等待复习 ${summary.scheduledCount} 道`);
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

/* ------------------------------------------------------------------ */
/* 「现在练一遍」练习模式（无副作用）                                    */
/* ------------------------------------------------------------------ */

/** 练习模式的一行说明（quiz / 复习 / 小结三处共用，绝不各写一份）。 */
export const DRILL_MODE_BANNER = '练习模式 · 不计分，也不会改动复习计划';

/** 错题卡片的单题主入口文案（常量：全 App 只允许这一种说法）。 */
export const REVIEW_DRILL_ACTION_LABEL = '现在练一遍';

/**
 * 错题卡片动作标签：每张错题卡片都应有一个主入口。
 *
 * - 单题入口恒为「现在练一遍」（未到期 / 已到期 / 已暂停都一样可练）；
 * - 批量入口只在可见错题 > 1 时出现；
 * - 非整数 / <=0 的计数一律返回空串（UI 隐藏按钮）。
 */
export function reviewDrillActionLabel(input: {
  readonly itemCount: number;
  readonly dueCount: number;
}): { readonly single: string; readonly batch: string } {
  const count = Number.isInteger(input.itemCount) ? input.itemCount : 0;
  const single = count > 0 ? REVIEW_DRILL_ACTION_LABEL : '';
  const batch = count > 1 ? `${REVIEW_DRILL_ACTION_LABEL}（全部 ${count} 道）` : '';
  return { single, batch };
}

/** 把 `YYYY-MM-DD` 渲染成「12月23日」；非法日期返回空串（调用方走兜底）。 */
export function formatMonthDay(localDate: string | null): string {
  if (localDate === null || !isValidCalendarDate(localDate)) {
    return '';
  }
  const month = Number(localDate.slice(5, 7));
  const day = Number(localDate.slice(8, 10));
  return `${month}月${day}日`;
}

/**
 * 小结页错题文案：「错了 N 题，已放进错题本，M月D日提醒你复习」。
 *
 * - `wrongCount <= 0` → 空串（UI 不显示这一行）；
 * - `nextReviewDate` 优先取刷新后的复习队列；拿不到（null / 脏日期）时按新错题
 *   第 1 阶间隔（`@glint/core` 的 `reviewIntervalForStage(0)`）从 `todayLocalDate` 推算；
 * - 连 `todayLocalDate` 都非法时只说「已放进错题本」，不编造日期。
 */
export function summaryMistakeLine(input: {
  readonly wrongCount: number;
  readonly nextReviewDate?: string | null;
  readonly todayLocalDate?: string | null;
}): string {
  const count = Number.isFinite(input.wrongCount) ? Math.trunc(input.wrongCount) : 0;
  if (count <= 0) {
    return '';
  }
  const head = `错了 ${count} 题，已放进错题本`;
  const known = formatMonthDay(input.nextReviewDate ?? null);
  if (known.length > 0) {
    return `${head}，${known}提醒你复习`;
  }
  const today = input.todayLocalDate ?? null;
  if (today !== null && isValidCalendarDate(today)) {
    const fallback = formatMonthDay(
      addCalendarDays(today, reviewIntervalForStage(0)),
    );
    if (fallback.length > 0) {
      return `${head}，${fallback}提醒你复习`;
    }
  }
  return head;
}

/**
 * 小结页「现在练一遍」入口文案：练这一轮答错的题。
 *
 * `wrongCount <= 0` 时返回空串（UI 不给死入口）。
 */
export function summaryDrillActionLabel(wrongCount: number): string {
  const count = Number.isFinite(wrongCount) ? Math.trunc(wrongCount) : 0;
  if (count <= 0) {
    return '';
  }
  return count > 1 ? `${REVIEW_DRILL_ACTION_LABEL}（这 ${count} 道错题）` : REVIEW_DRILL_ACTION_LABEL;
}

/**
 * 取本轮答错的题（按快照题序保序、去重），供「现在练一遍」直接点名开练。
 *
 * 练习模式只练点名的题，因此这里必须给出精确的作用域键列表。
 */
export function wrongQuestionKeys(
  snapshot: PracticeSessionSnapshot,
): readonly PracticeQuestionKey[] {
  const keys: PracticeQuestionKey[] = [];
  for (const item of snapshot.items) {
    const answer = snapshot.answers[practiceAnswerKey(item.bookId, item.questionId)];
    if (answer !== undefined && !answer.isCorrect) {
      keys.push({ bookId: item.bookId, questionId: item.questionId });
    }
  }
  return keys;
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
    return '小测';
  }
  if (mode === 'roleplay') {
    return '情境对练';
  }
  return dueCount > 0 ? `错题本 · ${dueCount}` : '错题本';
}

/* ------------------------------------------------------------------ */
/* 情境对练文案（VAN-246）                                              */
/* ------------------------------------------------------------------ */

/** 轮次进度文案：「第 1 / 3 轮」..「第 3 / 3 轮」；非法轮次收敛到合法区间。 */
export function roleplayRoundLabel(round: number): string {
  const bounded = Number.isFinite(round)
    ? Math.min(ROLEPLAY_TOTAL_ROUNDS, Math.max(1, Math.trunc(round)))
    : 1;
  return `第 ${bounded} / ${ROLEPLAY_TOTAL_ROUNDS} 轮`;
}

/** 对练输入框占位文案（按轮次给出不同的引导口吻）。 */
export function roleplayInputPlaceholder(round: number): string {
  if (round >= ROLEPLAY_TOTAL_ROUNDS) {
    return '最后一句：把立场说完整，也给出一个可落地的做法…';
  }
  return round === 1
    ? '回应对方这句开场白，把你的立场说清楚…'
    : '接着对方的话往下说，别只讲道理…';
}

/** 提交按钮文案（按进行中 / 请求中区分）。 */
export function roleplaySubmitLabel(options: {
  readonly round: number;
  readonly pending: boolean;
}): string {
  if (options.pending) {
    return '正在等对方回应…';
  }
  return options.round >= ROLEPLAY_TOTAL_ROUNDS ? '提交并看复盘' : '发送这一轮';
}

/** 终局复盘分数文案：「8 / 10 分」；非整数或越界返回空串（UI 隐藏分数）。 */
export function roleplayScoreLabel(score: number | null): string {
  if (score === null || !Number.isInteger(score) || score < 0 || score > 10) {
    return '';
  }
  return `${score} / 10 分`;
}

/** 终局复盘头部文案：「本场对练完成 · 第 3 / 3 轮」。 */
export function roleplaySummaryHeadline(): string {
  return `本场对练完成 · ${roleplayRoundLabel(ROLEPLAY_TOTAL_ROUNDS)}`;
}

/** 复盘记录标题：「《书名》· 情境名」；缺任一段都只渲染已有部分。 */
export function roleplayHistoryTitle(input: {
  readonly bookTitle: string | null;
  readonly scenarioTitle: string | null;
}): string {
  const book = input.bookTitle?.trim() ?? '';
  const scenario = input.scenarioTitle?.trim() ?? '';
  if (book.length > 0 && scenario.length > 0) {
    return `《${book}》· ${scenario}`;
  }
  if (scenario.length > 0) {
    return scenario;
  }
  if (book.length > 0) {
    return `《${book}》`;
  }
  return '已归档的对练情境';
}

/** 复盘记录副标题：「2026-12-14 · 8 / 10 分」；无分数只留日期。 */
export function roleplayHistoryMeta(input: {
  readonly localDate: string;
  readonly score: number | null;
}): string {
  const scoreText = roleplayScoreLabel(input.score);
  return scoreText.length > 0 ? `${input.localDate} · ${scoreText}` : input.localDate;
}

/**
 * 对练输入区状态（纯函数，UI 直接按此渲染）：
 * - `key_missing`：未配置 Key，只展示温和单行引导，绝不发请求；
 * - `probing`：正在探测 Key 配置；
 * - `ready`：可输入；
 * - `complete`：已完成 3 轮，切换到终局复盘卡。
 */
export type RoleplayInputState = 'key_missing' | 'probing' | 'ready' | 'complete';

/** 解析输入区状态：完成态优先，其次按 Key 探测结果。 */
export function resolveRoleplayInputState(input: {
  readonly hasAiKey: boolean | null;
  readonly completed: boolean;
}): RoleplayInputState {
  if (input.completed) {
    return 'complete';
  }
  if (input.hasAiKey === true) {
    return 'ready';
  }
  return input.hasAiKey === false ? 'key_missing' : 'probing';
}

/** 无 AI Key 时的克制的单行引导（语义来自 `getErrorCopy('ai.key_missing')`）。 */
export const ROLEPLAY_KEY_MISSING_HINT =
  '尚未配置 AI 密钥，前往设置页填写后即可开启三轮对练。';

/** 未接入设置页时的温和胶囊提示。 */
export const ROLEPLAY_OPEN_SETTINGS_UNAVAILABLE = '设置页稍后开放，这里先看看情境与历史复盘。';

/**
 * 对话卡上的说话人标签：
 * - 首条对手消息固定为「对手 · 开场」；
 * - 其余对手消息为「对手」；用户消息为「我」。
 */
export function roleplaySpeakerLabel(input: {
  readonly role: 'user' | 'opponent';
  readonly isOpening: boolean;
}): string {
  if (input.role === 'user') {
    return '我';
  }
  return input.isOpening ? '对手 · 开场' : '对手';
}

/** 情境 Chip 标签：「《书名》· 情境名」。 */
export function roleplayScenarioChipLabel(scenario: {
  readonly bookTitle: string;
  readonly title: string;
}): string {
  const book = scenario.bookTitle.trim();
  const title = scenario.title.trim();
  if (book.length > 0 && title.length > 0) {
    return `《${book}》· ${title}`;
  }
  return title.length > 0 ? title : book;
}

/** 情境来源的克制标记：知识卡兜底的情境需要让用户知道它从哪来。 */
export function roleplayScenarioSourceLabel(
  source: 'pack' | 'card_fallback',
): string {
  return source === 'pack' ? '书包剧本' : '由知识卡生成';
}

/** 复盘卡里的「最大亮点」/「一条改进话术」小标题。 */
export const ROLEPLAY_HIGHLIGHT_LABEL = '最大亮点';
export const ROLEPLAY_IMPROVEMENT_LABEL = '一条改进话术';

/**
 * 一轮 AI 回包应触发的动作（纯决策，控制器与单测共用同一份逻辑）。
 *
 * 这是「只在第 3 轮完成后原子落库」的核心不变量所在：
 * - 回包已不属于当前这局（迟到 / 已切情境）→ `ignore`；
 * - 第 1 / 2 轮拿到进行中结果 → 只把对话推进到下一轮，**绝不落库**；
 * - 第 3 轮拿到终局复盘 → 才允许 `persist_terminal`；
 * - 形状与请求轮次不符、或同一场已保存过 → `ignore`（绝不再写一次）。
 */
export type RoleplayTurnEffect =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'append_ongoing'; readonly nextRound: 2 | 3 }
  | { readonly kind: 'persist_terminal' };

/** 解析一轮 AI 回包该做什么（见 `RoleplayTurnEffect` 的规则说明）。 */
export function resolveRoleplayTurnEffect(input: {
  readonly requestedRound: 1 | 2 | 3;
  readonly outcomeCompleted: boolean;
  readonly stillOwner: boolean;
  readonly attemptAlreadySaved: boolean;
}): RoleplayTurnEffect {
  if (!input.stillOwner) {
    return { kind: 'ignore' };
  }
  if (input.requestedRound === 3) {
    if (!input.outcomeCompleted) {
      return { kind: 'ignore' };
    }
    return input.attemptAlreadySaved ? { kind: 'ignore' } : { kind: 'persist_terminal' };
  }
  if (input.outcomeCompleted) {
    // 第 1 / 2 轮却收到终局复盘：形状不符，丢弃（核心 schema 已拦截）。
    return { kind: 'ignore' };
  }
  return {
    kind: 'append_ongoing',
    nextRound: input.requestedRound === 1 ? 2 : 3,
  };
}

/** 历史复盘区的标题与空状态文案。 */
export const ROLEPLAY_HISTORY_TITLE = '往期复盘';
export const ROLEPLAY_HISTORY_EMPTY = '还没有完成过的对练，跑完三轮后会自动留档。';

/* ------------------------------------------------------------------ */
/* 目录刷新时的会话校验决策（M3.5-D / C-M01, C-M02）                     */
/* ------------------------------------------------------------------ */

/**
 * 目录刷新校验前是否跳过：无会话或本轮已完成都必须是零副作用。
 *
 * C-M01：答完 5 题停在本轮小结页时，去书房粘贴长文 / 导入书触发 `refreshCatalog`
 * 绝不能被当成「题包失效」重开新卷。
 */
export function shouldSkipSessionRevalidation(session: PracticeSession | null): boolean {
  return session === null || session.snapshot.completed;
}

/** 目录刷新后会话校验的纯决策结果。 */
export type PracticeRevalidationDecision =
  | { readonly kind: 'discard' }
  | { readonly kind: 'recover' }
  | { readonly kind: 'apply'; readonly session: PracticeSession };

/**
 * 解析目录刷新后的会话校验决策（纯函数，无 React / 无 SQLite）。
 *
 * - 期间会话已完成 / 已切走 / 开了新一轮 → `discard`（绝不重开也不覆盖）；
 * - 持久化恢复返回 null → `recover`（温和提示后重抽）；
 * - 恢复出的快照属于同一会话 → `apply`，且必须用恢复出的 `questions` 覆盖
 *   展示视图（C-M02：题包只润色解析 / 引文时，当前题目要即时拿到新文案）；
 *   若当前内存快照 `revision` 更高，保留内存快照但仍替换最新题目视图。
 */
export function resolvePracticeRevalidation(input: {
  /** 发起校验时那一轮会话 id。 */
  readonly expectedSessionId: string;
  /** `restorePracticeSession` 返回后的最新内存会话（期间可能已变）。 */
  readonly latest: PracticeSession | null;
  /** `restorePracticeSession` 的返回结果（null = 题包失效）。 */
  readonly restored: PracticeSession | null;
}): PracticeRevalidationDecision {
  const { latest, restored } = input;
  if (
    latest === null ||
    latest.snapshot.completed ||
    latest.snapshot.sessionId !== input.expectedSessionId
  ) {
    return { kind: 'discard' };
  }
  if (restored === null) {
    return { kind: 'recover' };
  }
  if (restored.snapshot.sessionId !== latest.snapshot.sessionId) {
    return { kind: 'discard' };
  }
  if ((restored.snapshot.revision ?? 0) >= (latest.snapshot.revision ?? 0)) {
    return {
      kind: 'apply',
      session: {
        snapshot: restored.snapshot,
        questions: restored.questions,
        resumed: latest.resumed,
      },
    };
  }
  return {
    kind: 'apply',
    session: {
      ...latest,
      questions: restored.questions,
    },
  };
}
export const ROLEPLAY_SCENARIO_EMPTY = '当前范围还没有可对练的情境。';
export const ROLEPLAY_DIALOGUE_TITLE = '本场对话';

// ---------------------------------------------------------------------------
// 退出错题练习（UX-02）
// ---------------------------------------------------------------------------

/** 退出错题练习后读库失败时的温和提示（绝不触发新开普通练习）。 */
export const DRILL_EXIT_READ_ERROR_COPY = '暂时没读到上次练习进度，再点一次试试';

/** 退出练习后的下一步动作。 */
export type DrillExitNextStep = 'noop' | 'start_ordinary' | 'notify_read_error';

/**
 * 退出练习后的决策：
 * - `empty` 才允许新开普通练习；
 * - `error`（读库失败）只提示重试，绝不调用 `ensureSession` 覆盖磁盘快照；
 * - `restored` / `cancelled` 静默结束。
 */
export function resolveDrillExitNextStep(
  status: ExitDrillSessionOutcome['status'],
): DrillExitNextStep {
  if (status === 'empty') {
    return 'start_ordinary';
  }
  if (status === 'error') {
    return 'notify_read_error';
  }
  return 'noop';
}

/** `performLeaveDrillForOrdinary` 的可注入依赖（便于单测异常分支）。 */
export interface LeaveDrillForOrdinaryDeps {
  readonly forceNewWhenMissing: boolean;
  readonly scopeBookId: string | null;
  /** 当前小测题型筛选（VAN-323）；省略时保持旧行为（不向 ensureSession 传该字段）。 */
  readonly scopeQuestionType?: PracticeQuestionType | null;
  readonly exitDrillSession: () => Promise<ExitDrillSessionOutcome>;
  readonly ensureSession: (options: {
    readonly bookId: string | null;
    readonly forceNew: boolean;
    readonly scopeQuestionType?: PracticeQuestionType | null;
  }) => Promise<unknown>;
  readonly showToast: (toast: { readonly message: string; readonly kind: 'poke' }) => void;
}

/**
 * 执行「离开练习并恢复普通练习」：
 *
 * - `restored` → 已恢复磁盘快照（含原 `currentIndex`），结束；
 * - `empty` → 确实没有快照，按调用方意图 `ensureSession`；
 * - `error` → 读库失败，绝不 `ensureSession`，弹温和重试提示并保持原状；
 * - `cancelled` → 静默返回；
 * - 注入函数抛错同样按 `error` 处理，绝不误开新练习。
 */
export async function performLeaveDrillForOrdinary(
  deps: LeaveDrillForOrdinaryDeps,
): Promise<void> {
  let outcome: ExitDrillSessionOutcome;
  try {
    outcome = await deps.exitDrillSession();
  } catch {
    outcome = { status: 'error' };
  }
  const step = resolveDrillExitNextStep(outcome.status);
  if (step === 'start_ordinary') {
    await deps.ensureSession({
      bookId: deps.scopeBookId,
      forceNew: deps.forceNewWhenMissing,
      ...(deps.scopeQuestionType === undefined
        ? {}
        : { scopeQuestionType: deps.scopeQuestionType }),
    });
    return;
  }
  if (step === 'notify_read_error') {
    deps.showToast({ message: DRILL_EXIT_READ_ERROR_COPY, kind: 'poke' });
  }
}
