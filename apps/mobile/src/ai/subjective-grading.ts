/**
 * 主观题 AI 简评调用封装（VAN-245）。
 *
 * 职责边界：
 * - 读配置 → 未配置 Key 直接短路（**0 次网络请求**）；
 * - 输入前置校验：题干 / 原书引文 / 用户作答 trim 后为空时无法评分，
 *   直接走失败分支返回脱敏 `ai.parse_failed`（同样 **0 次网络请求**）；
 * - 评分细则兜底：去空白后若为空，回退参考答案 → 题干 → 静态文案，
 *   保证至少 1 条非空，绝不触发核心 `z.array(nonEmptyTrimmed).min(1)`；
 * - 配置齐全时调 `@glint/core` 的 `createAiClient(...).gradeSubjectiveAnswer(...)`；
 * - 失败统一映射成 `getErrorCopy(code)` 的脱敏中文，绝不把上游 / URL / Header / Key
 *   拼进任何返回值或日志。
 *
 * 红线：
 * - `passed` 一律复用 `@glint/core` 的 `isAnswerCorrect` 判定（与 SRS / 积分同一真源，
 *   绝不在多处硬编码阈值）；
 * - 日志出口只有 `formatSafeAiErrorLog`，绝不 `console.error(error)`；
 * - 本文件平台无关（不 import 原生模块），`fetch` / `signal` 全部由调用方注入。
 */
import {
  AiClientError,
  createAiClient,
  formatSafeAiErrorLog,
  getErrorCopy,
  isAnswerCorrect,
} from '@glint/core';
import type {
  AiAbortSignal,
  AiErrorCode,
  AiFetchLike,
  ErrorCopyEntry,
} from '@glint/core';

import type { SqliteDriver } from '../db/driver';
import type { SecretKeyValueStore } from './ai-config-store';
import { readAiSettings } from './ai-config-store';

/** rubric 全空且参考答案 / 题干也全空时的最终兜底评分细则。 */
const FALLBACK_RUBRIC_ITEM = '对照原书引文讲清楚自己的理解';

/** 未配置密钥 / 调用失败时暴露给 UI 的结构化状态。 */
export interface GradeSubjectiveFailure {
  readonly ok: false;
  readonly kind: 'key_missing' | 'error';
  readonly errorCode: AiErrorCode;
  readonly copy: ErrorCopyEntry;
  readonly retryable: boolean;
}

/** 简评成功结果。 */
export interface GradeSubjectiveSuccess {
  readonly ok: true;
  /** 0..10 整数分。 */
  readonly score: number;
  /** 与核心 `isAnswerCorrect` 完全同一判定口径（AI 分达到门槛即通过）。 */
  readonly passed: boolean;
  readonly feedback: string;
  readonly strengths: readonly string[];
  readonly gaps: readonly string[];
}

/** 简评调用结果。 */
export type GradeSubjectiveOutcome = GradeSubjectiveSuccess | GradeSubjectiveFailure;

/** `gradeReaderSubjectiveAnswer` 入参。 */
export interface GradeReaderSubjectiveAnswerOptions {
  readonly driver: SqliteDriver;
  readonly secretStore: SecretKeyValueStore;
  /** 题干；trim 后为空无法评分，直接失败短路。 */
  readonly questionPrompt: string;
  /** 参考答案；同时是空 rubric 的第一兜底。 */
  readonly referenceAnswer: string;
  /** 评分细则；条目去空白过滤，全空时按参考答案 → 题干 → 静态文案兜底。 */
  readonly rubric: readonly string[];
  /** 原书引文；trim 后为空无法评分，直接失败短路。 */
  readonly evidenceQuote: string;
  /** 用户作答；trim 后为空无法评分，直接失败短路。 */
  readonly userAnswer: string;
  /** 注入式 fetch（生产传宿主 fetch，测试传 spy）。 */
  readonly fetch: AiFetchLike;
  /** 外部取消信号（UI 关闭 / 返回键）。 */
  readonly signal?: AiAbortSignal;
  /** 可选超时覆盖（毫秒）。 */
  readonly timeoutMs?: number;
  /** 可选诊断日志出口；默认丢弃，避免生产环境噪音。 */
  readonly logWarn?: (message: string) => void;
}

/**
 * 主观题简评主入口。
 *
 * 流程：读配置 → 未配置 Key 短路（fetch 0 次）→ 输入前置校验（空题干 /
 * 空引文 / 空作答短路，fetch 0 次）→ 组装兜底后的评分细则 → 调核心客户端 →
 * 成功返回五字段（`passed` 复用核心 `isAnswerCorrect` 判定），失败映射成脱敏 copy。
 */
export async function gradeReaderSubjectiveAnswer(
  options: GradeReaderSubjectiveAnswerOptions,
): Promise<GradeSubjectiveOutcome> {
  const settings = await readAiSettings(options.driver, options.secretStore);
  if (!settings.hasApiKey || settings.apiKey.trim().length === 0) {
    // 铁律：未配置 Key 时绝不调用 fetch。
    return failure('key_missing', 'ai.key_missing');
  }

  const questionPrompt = options.questionPrompt.trim();
  const evidenceQuote = options.evidenceQuote.trim();
  const userAnswer = options.userAnswer.trim();
  // 关键：核心输入 schema 的 nonEmptyTrimmed 会把空串判成 ai.parse_failed，
  // 而空题干 / 空引文 / 空作答本来就无法评分，这里前置短路（fetch 0 次）。
  if (questionPrompt.length === 0 || evidenceQuote.length === 0 || userAnswer.length === 0) {
    return failure('error', 'ai.parse_failed');
  }

  // 评分细则兜底链：去空白条目 → 参考答案 → 题干 → 静态文案，保证至少 1 条非空。
  const rawReferenceAnswer = options.referenceAnswer.trim();
  let effectiveRubric = options.rubric
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (effectiveRubric.length === 0) {
    effectiveRubric =
      rawReferenceAnswer.length > 0
        ? [rawReferenceAnswer]
        : questionPrompt.length > 0
          ? [questionPrompt]
          : [FALLBACK_RUBRIC_ITEM];
  }
  // 参考答案兜底：外部题包可能把 `reference_answer` 写成空白串（DB 列是 NOT NULL
  // 但不保证非空）。核心 schema 的 `referenceAnswer: nonEmptyTrimmed` 会直接判
  // `ai.parse_failed`，所以这里也用同一条链补齐，绝不把空串递给核心客户端。
  const referenceAnswer =
    rawReferenceAnswer.length > 0
      ? rawReferenceAnswer
      : (effectiveRubric[0] ?? FALLBACK_RUBRIC_ITEM);

  const client = createAiClient({
    provider: settings.provider,
    apiKey: settings.apiKey,
    model: settings.model,
    baseUrl: settings.baseUrl,
    fetch: options.fetch,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });

  try {
    const result = await client.gradeSubjectiveAnswer({
      questionPrompt,
      referenceAnswer,
      rubric: effectiveRubric,
      evidenceQuote,
      userAnswer,
    });
    // 本地再兜一层：passed 与 `@glint/core` 的 `isAnswerCorrect` 完全同一口径
    // （AI 分达到门槛即通过），绝不在多处硬编码阈值。
    const passed = isAnswerCorrect({
      questionId: 'subjective-answer',
      questionType: 'subjective',
      status: 'graded',
      isCorrect: false,
      aiScore: result.score,
      selfRatedMastered: false,
    });
    return {
      ok: true,
      score: result.score,
      passed,
      feedback: result.feedback,
      strengths: result.strengths,
      gaps: result.gaps,
    };
  } catch (error) {
    const code: AiErrorCode = error instanceof AiClientError ? error.code : 'ai.network';
    options.logWarn?.(formatSafeAiErrorLog(error));
    return failure('error', code);
  }
}

/** 构造失败结果（copy 直接取全局唯一文案表；kind 区分缺 Key 与一般失败）。 */
function failure(kind: 'key_missing' | 'error', code: AiErrorCode): GradeSubjectiveFailure {
  return {
    ok: false,
    kind,
    errorCode: code,
    copy: getErrorCopy(code),
    retryable: code !== 'ai.key_missing' && code !== 'ai.auth_expired',
  };
}
