/**
 * 训练场共享类型契约（VAN-244 / VAN-245）。
 *
 * 为什么单列一个文件：
 * - 持久化服务层（`src/db/practice-store.ts`）与 UI 层（`src/practice/*` +
 *   `app/index.tsx`）共享同一套纯类型，避免两处各写一份导致契约漂移；
 * - 这里只放类型、常量与纯函数（答案键编码 / 解码），不含任何 SQL、
 *   React 或宿主 API，可被 Node 单测直接引用；
 * - `VAN-245` 已放开主观简答（`subjective`）并新增错题复习队列视图类型；
 *   复习间隔等受保护规则一律从 `@glint/core` 引用，本文件绝不重复定义。
 */
import type { CardProgressStatus } from '@glint/core';

import type { LibraryBookKind } from '../db/library-store';

/** 训练页三种模式：扇形知识卡组 / 随堂问答 / 错题复习队列。 */
export type PracticeMode = 'deck' | 'quiz' | 'review';

/** 题型（与 `@glint/core` 的同步协议完全一致）。 */
export type PracticeQuestionType = 'single_choice' | 'true_false' | 'subjective';

/** 本单微练开放的题型（主观题已放开）。 */
export const PRACTICE_QUIZ_TYPES = ['single_choice', 'true_false', 'subjective'] as const;

/** 微练出题优先级来源（决定眉题标签与小结口径）。 */
export type PracticeQuestionSource = 'seed' | 'due' | 'new' | 'extra';

/** 题目 / 知识卡的「原书依据」落点（只读查阅层的入参）。 */
export interface PracticeEvidenceAnchor {
  readonly bookId: string;
  readonly bookTitle: string;
  /** 已校验存在于活跃章节集合内的章号。 */
  readonly chapterIndex: number;
  /** 已校验落在该章段落范围内的段号。 */
  readonly paragraphIndex: number;
  /** 引文（题目 / 知识卡自带，逐字来自原书）。 */
  readonly quote: string;
}

/** 跨书题目作用域键：`bookId` + `questionId` 才唯一。 */
export interface PracticeQuestionKey {
  readonly bookId: string;
  readonly questionId: string;
}

/**
 * 答案键分隔符：不可打印字符，正常 id 不可能包含；
 * 与 SRS 重放的跨书复合键同源，避免 `::` 类可见分隔符与业务 id 撞车。
 */
const ANSWER_KEY_SEPARATOR = '\u0000';

/**
 * 答案键：`${bookId}\u0000${questionId}`。
 *
 * 只用于 `PracticeSessionSnapshot.answers` / `sources` 的本地记录键，
 * 绝不写进 SQLite 业务列或同步事件（那里必须传独立的 bookId / questionId）。
 */
export function practiceAnswerKey(bookId: string, questionId: string): string {
  return `${bookId}${ANSWER_KEY_SEPARATOR}${questionId}`;
}

/** 解码答案键；形状不符或 id 含分隔符返回 null（脏快照按缺失处理）。 */
export function parsePracticeAnswerKey(key: string): PracticeQuestionKey | null {
  const parts = key.split(ANSWER_KEY_SEPARATOR);
  if (parts.length !== 2) {
    return null;
  }
  const bookId = parts[0] ?? '';
  const questionId = parts[1] ?? '';
  if (bookId.trim().length === 0 || questionId.trim().length === 0) {
    return null;
  }
  return { bookId, questionId };
}

/** id 是否可作为答案键的组成部分（非空且不含分隔符）。 */
export function isAnswerKeyPart(value: string): boolean {
  return value.length > 0 && !value.includes(ANSWER_KEY_SEPARATOR);
}

/** 知识卡组中的一张真实卡（SQLite 读取 + 进度合并后的完整视图）。 */
export interface PracticeCardItem {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly bookAuthor: string;
  /** 文学人文 / 阅读方法论：决定扇形卡面双模排版。 */
  readonly bookKind: LibraryBookKind;
  readonly cardId: string;
  readonly sortOrder: number;
  readonly title: string;
  readonly frontTrigger: string;
  readonly backInsight: string;
  readonly commonPitfall: string | null;
  readonly actionStep: string | null;
  /** 当前卡进度（缺失按 `unseen`）。 */
  readonly status: CardProgressStatus;
  /** 该卡 `relatedQuestionIds` 中当前仍可练的题 id（单选 / 判断 / 简答，保持卡内顺序）。 */
  readonly relatedObjectiveQuestionIds: readonly string[];
  /** 与上一字段一一对应的作用域键，点「练关联题」直达。 */
  readonly relatedQuestions: readonly PracticeQuestionKey[];
  /** 原书依据；无活跃章节或落点越界时为 null（绝不提供越界跳转）。 */
  readonly evidence: PracticeEvidenceAnchor | null;
}

/** 微练中的一道题（判分与展示所需的完整快照）。 */
export interface PracticeQuestionItem {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly questionId: string;
  readonly type: PracticeQuestionType;
  readonly prompt: string;
  /**
   * 选项文本。判断题固定为 `['正确', '错误']`，让 UI 用同一套选项渲染；
   * 写库时仍按协议写 `selected_boolean`。
   */
  readonly options: readonly string[];
  /** 正确项下标（判断题 0 = 正确，1 = 错误）；主观题为 null。 */
  readonly correctOptionIndex: number | null;
  readonly explanation: string;
  /** 题目自带原书引文。 */
  readonly evidenceQuote: string;
  /** 主观题参考答案；客观 / 判断题为空串。 */
  readonly referenceAnswer: string;
  /** 主观题评分细则（已 trim、去空、去重、保序）；客观题为空数组。 */
  readonly rubric: readonly string[];
  readonly source: PracticeQuestionSource;
  /** 题包内容已更新（`questions.stale = 1`）时的温和标记。 */
  readonly stale: boolean;
  /** 原书依据；无活跃正文 / 落点越界时为 null。 */
  readonly evidence: PracticeEvidenceAnchor | null;
}

/** 单题作答记录（与 `quiz_attempts` 同事务落盘）。 */
export interface PracticeSessionAnswer {
  readonly selectedOptionIndex: number | null;
  readonly selectedBoolean: boolean | null;
  readonly isCorrect: boolean;
  readonly clientEventId: string;
  readonly answeredAtMs: number;
  /** 是否本轮首次把这道题送进错题复习（此前从未答错）。 */
  readonly isNewMistake: boolean;
  /** 主观题用户作答原文；客观题为 null。 */
  readonly userAnswerText: string | null;
  /** 主观题 AI 分数 0..10 整数；自评 / 客观题为 null。 */
  readonly aiScore: number | null;
  /** 主观题 AI 点评（feedback + 亮点 + 待补足的干净文本）；自评 / 客观题为 null。 */
  readonly aiFeedback: string | null;
  /** 主观题自评「已掌握」为 true / 「需复习」为 false；AI 判分与客观题为 null。 */
  readonly selfRatedMastered: boolean | null;
}

/** 断点续练会话快照（`app_meta.practice_active_session` 的 JSON 形状）。 */
export interface PracticeSessionSnapshot {
  readonly sessionId: string;
  /** null = 全部藏书；否则限定单书。 */
  readonly scopeBookId: string | null;
  /** 本轮题序（跨书唯一）。 */
  readonly items: readonly PracticeQuestionKey[];
  /** 当前停靠题号；最后一题答完仍指向末题，另有 `completed`。 */
  readonly currentIndex: number;
  readonly completed: boolean;
  readonly answers: Readonly<Record<string, PracticeSessionAnswer>>;
  /** 每题的出题来源（键同 `answers`），用于恢复眉题标签。 */
  readonly sources: Readonly<Record<string, PracticeQuestionSource>>;
  /** 未提交判分的草稿文本（键同 answers，仅主观题使用）；缺省 / 无不表示无草稿。 */
  readonly draftTexts?: Readonly<Record<string, string>>;
  readonly updatedAtMs: number;
}

/** 恢复 / 新开一轮微练的结果。 */
export interface PracticeSession {
  readonly snapshot: PracticeSessionSnapshot;
  /** 按快照题序解析出的题目视图（全部仍在 SQLite 中有效）。 */
  readonly questions: readonly PracticeQuestionItem[];
  /** true = 从上次未完成会话原样恢复（含游标与作答记录）。 */
  readonly resumed: boolean;
}

/** 一次客观题提交的结果。 */
export interface PracticeSubmitResult {
  readonly answer: PracticeSessionAnswer;
  /** true = 该题本轮已作答过，本次是幂等命中，未产生新事件。 */
  readonly alreadyAnswered: boolean;
  readonly snapshot: PracticeSessionSnapshot;
  readonly question: PracticeQuestionItem;
}

/** 本轮小结的纯数据（UI 直接消费，不写库）。 */
export interface PracticeSessionSummary {
  readonly questionCount: number;
  readonly answeredCount: number;
  readonly correctCount: number;
  readonly wrongCount: number;
  readonly newMistakeCount: number;
  /** 到期错题来源的题数（用于「复习了 N 道到期错题」文案）。 */
  readonly dueCount: number;
  readonly completed: boolean;
}

/** 一轮会话里的一道题 + 它的作答（UI 列表化渲染用）。 */
export interface PracticeQuestionAnswerPair {
  readonly question: PracticeQuestionItem;
  readonly answer: PracticeSessionAnswer | null;
}

/* ------------------------------------------------------------------ */
/* 错题复习队列（VAN-245）                                              */
/* ------------------------------------------------------------------ */

/** 错题复习队列项的复习状态（与 `@glint/core` 的 `ReviewItemStatus` 同值域）。 */
export type PracticeReviewStatus = 'active' | 'paused' | 'mastered';

/**
 * 错题复习队列中的一项。
 *
 * 只描述「当前仍可练的题」：题已归档 / 书已归档 / 题包失配的复习状态
 * 一律不出现在队列里（服务层直接跳过），避免给用户一个点不进去的入口。
 */
export interface PracticeReviewQueueItem {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly questionId: string;
  readonly questionType: PracticeQuestionType;
  readonly prompt: string;
  /** 0..4，达到 4 即 mastered。 */
  readonly stage: number;
  readonly status: PracticeReviewStatus;
  /** status==='active' 且 nextReviewDate <= asOfLocalDate。 */
  readonly isDue: boolean;
  /** mastered / 异常时 null。 */
  readonly nextReviewDate: string | null;
  readonly wrongCount: number;
  /** 题包内容已更新（questions.stale === 1）。 */
  readonly stale: boolean;
  /** 当前阶段对应的复习间隔天数（来自 @glint/core 的复习间隔规则）。 */
  readonly intervalDays: number;
}

/** 错题复习队列的计数摘要（UI Chip / 空状态文案直接消费）。 */
export interface PracticeReviewQueueSummary {
  readonly dueCount: number;
  readonly scheduledCount: number;
  readonly pausedCount: number;
  readonly masteredCount: number;
}

/** 错题复习队列（确定性排序后的完整视图）。 */
export interface PracticeReviewQueue {
  readonly asOfLocalDate: string;
  readonly items: readonly PracticeReviewQueueItem[];
  readonly summary: PracticeReviewQueueSummary;
}
