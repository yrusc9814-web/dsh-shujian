/**
 * AI 伴读抽屉的状态判定（VAN-243，纯函数、零原生依赖）。
 *
 * 独立成文件的原因与 `reader-panel-metrics.ts` 一致：`AiCompanionSheet.tsx` 会 import
 * `@gorhom/bottom-sheet` 与 `react-native`，Node 单测环境无法解析；这里只保留
 * 可确定断言的状态机与文案口径，组件与测试共用同一份真源。
 */
import type { ErrorCopyEntry } from '@glint/core';

import type { AiCompanionOutcome } from '../ai/passage-companion';

/** 抽屉状态机。 */
export type CompanionPhase =
  | { readonly kind: 'checking' }
  | { readonly kind: 'key_missing' }
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'asking';
      readonly question: string;
    }
  | {
      readonly kind: 'answer';
      readonly question: string;
      readonly outcome: Extract<AiCompanionOutcome, { ok: true }>;
    }
  | {
      readonly kind: 'error';
      readonly question: string;
      readonly copy: ErrorCopyEntry;
      readonly retryable: boolean;
    };

/** 状态判定入参。 */
export interface CompanionPhaseInput {
  /** `null` = 正在异步读取设置。 */
  readonly hasApiKey: boolean | null;
  readonly asking: boolean;
  /** 最近一次问答结果；`null` = 本次打开还没问过。 */
  readonly outcome: AiCompanionOutcome | null;
  readonly lastQuestion: string;
}

/**
 * 判定当前应渲染哪一屏。
 *
 * 优先级：读设置中 → 请求中 → 有结果（成功 / 失败）→ 未配置 Key 引导 → 空闲输入态。
 *
 * 关键点：未配置 Key 时即使宿主递来旧结果也不会渲染回答（引导卡优先于 idle，
 * 但低于失败态，便于「配置被清空后重新打开」仍能看到上一次的错误说明）。
 */
export function resolveCompanionPhase(input: CompanionPhaseInput): CompanionPhase {
  if (input.hasApiKey === null) {
    return { kind: 'checking' };
  }
  if (input.asking) {
    return { kind: 'asking', question: input.lastQuestion };
  }
  if (input.outcome === null) {
    return input.hasApiKey ? { kind: 'idle' } : { kind: 'key_missing' };
  }
  if (input.outcome.ok) {
    // 未配置 Key 时绝不可能问出结果；这里按回答渲染更稳妥（不会出现空白抽屉）。
    return { kind: 'answer', question: input.lastQuestion, outcome: input.outcome };
  }
  return {
    kind: 'error',
    question: input.lastQuestion,
    copy: input.outcome.copy,
    retryable: input.outcome.retryable,
  };
}

/** 是否允许提交提问：非空、非全空白、且当前没有在飞请求。 */
export function canSubmitCompanionQuestion(question: string, asking: boolean): boolean {
  return !asking && question.trim().length > 0;
}

/** 「发送提问」主键的可用状态（与 `canSubmitCompanionQuestion` 同源，避免文案漂移）。 */
export function resolveSendDisabled(question: string, asking: boolean): boolean {
  return !canSubmitCompanionQuestion(question, asking);
}

/**
 * 收藏按钮文案。
 *
 * - 已收藏：`已收藏到本章想法`（幂等，不再触发写库）；
 * - 写库中：`正在收藏…`；
 * - 默认：`收藏为本章想法`。
 */
export function resolveSaveNoteLabel(input: {
  readonly saved: boolean;
  readonly saving: boolean;
}): string {
  if (input.saved) {
    return '已收藏到本章想法';
  }
  return input.saving ? '正在收藏…' : '收藏为本章想法';
}

/** 失败卡的动作键：可重试时用文案表的动作词（「再试一次」），否则走设置引导（「重新填写」/「去设置」）。 */
export function resolveErrorActionLabel(copy: ErrorCopyEntry, retryable: boolean): string {
  // 两张分支都取全局文案表里的动作词：`retryable` 只决定点击后「重发」还是「去设置」，
  // 绝不在这里另造一套文案，避免与 `getErrorCopy` 漂移。
  void retryable;
  return copy.actionLabel;
}

/** 抽屉吸附点：键盘弹起时也留足输入区高度（360×800 dp 实测口径）。 */
export const COMPANION_SNAP_POINTS = ['58%', '92%'] as const;

/** 关闭抽屉时的兜底提示（宿主未承接「去设置」时使用）。 */
export const COMPANION_SETTINGS_FALLBACK_TOAST =
  '设置页将在今日与设置模块开放密钥填写，当前离线阅读与练习照常可用';

/** 收藏成功提示。 */
export const COMPANION_SAVED_TOAST = '已收藏到本章想法';
