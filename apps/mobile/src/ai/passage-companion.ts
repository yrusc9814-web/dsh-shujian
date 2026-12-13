/**
 * 段落伴读调用封装（VAN-243）。
 *
 * 职责边界：
 * - 读配置 → 未配置 Key 直接短路（**0 次网络请求**）；
 * - 配置齐全时调 `@glint/core` 的 `createAiClient(...).askPassageCompanion(...)`；
 * - 失败统一映射成 `getErrorCopy(code)` 的脱敏中文，绝不把上游 / URL / Header / Key
 *   拼进任何返回值或日志。
 *
 * 红线：
 * - 上下文裁剪后若为空，**必须省略 `surroundingContext` 属性**（`strictObject` +
 *   `nonEmptyTrimmed` 会直接把空串判成 `ai.parse_failed`）；
 * - 同理 `chapterTitle` trim 后为空时也省略；
 * - 日志出口只有 `formatSafeAiErrorLog`，绝不 `console.error(error)`。
 * - 本文件平台无关（不 import 原生模块），`fetch` / `signal` 全部由调用方注入。
 */
import {
  AiClientError,
  createAiClient,
  formatSafeAiErrorLog,
  getErrorCopy,
} from '@glint/core';
import type {
  AiAbortSignal,
  AiErrorCode,
  AiFetchLike,
  ErrorCopyEntry,
  PassageCompanionResult,
} from '@glint/core';

import type { SqliteDriver } from '../db/driver';
import type { SecretKeyValueStore } from './ai-config-store';
import { readAiSettings } from './ai-config-store';

/** 相邻上下文的默认字符预算。 */
export const DEFAULT_SURROUNDING_CONTEXT_CHARS = 600;

/** 未配置密钥时暴露给 UI 的结构化状态。 */
export interface AiCompanionFailure {
  readonly ok: false;
  readonly errorCode: AiErrorCode;
  readonly copy: ErrorCopyEntry;
  readonly retryable: boolean;
}

/** 伴读成功结果。 */
export interface AiCompanionSuccess {
  readonly ok: true;
  readonly answer: string;
  readonly keyTakeaway?: string;
}

/** 伴读调用结果。 */
export type AiCompanionOutcome = AiCompanionSuccess | AiCompanionFailure;

/**
 * 取选中段落的前后相邻段，拼成干净上下文。
 *
 * - 越界索引 / 空白段自动过滤；
 * - 只有一段时返回 `undefined`（调用方据此省略 `surroundingContext`）；
 * - 超长时按「前段优先、后段截断」安全截断到 `maxChars`，绝不切出半个代理对。
 */
export function buildSurroundingContext(
  paragraphs: readonly string[],
  paragraphIndex: number,
  maxChars: number = DEFAULT_SURROUNDING_CONTEXT_CHARS,
): string | undefined {
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return undefined;
  }
  const previous = normalizeContextParagraph(paragraphs[paragraphIndex - 1]);
  const next = normalizeContextParagraph(paragraphs[paragraphIndex + 1]);
  const parts = [previous, next].filter((part): part is string => part !== undefined);
  if (parts.length === 0) {
    return undefined;
  }
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_SURROUNDING_CONTEXT_CHARS;
  const joined = parts.join('\n');
  if (joined.length <= limit) {
    return joined;
  }
  return truncateWithoutSplittingSurrogatePair(joined, limit);
}

function normalizeContextParagraph(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** 按码点安全截断：绝不把 UTF-16 代理对切成两半（否则会渲染成乱码方块）。 */
function truncateWithoutSplittingSurrogatePair(value: string, limit: number): string {
  let sliced = value.slice(0, limit);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    sliced = sliced.slice(0, -1);
  }
  return sliced.trimEnd();
}

/** `askReaderPassageCompanion` 入参。 */
export interface AskReaderPassageCompanionOptions {
  readonly driver: SqliteDriver;
  readonly secretStore: SecretKeyValueStore;
  readonly bookTitle: string;
  /** 章节标题；trim 后为空会被省略，绝不传空串。 */
  readonly chapterTitle?: string;
  readonly selectedPassage: string;
  readonly question: string;
  readonly surroundingContext?: string;
  /** 注入式 fetch（生产传宿主 fetch，测试传 spy）。 */
  readonly fetch: AiFetchLike;
  /** 外部取消信号（抽屉收起 / 返回键）。 */
  readonly signal?: AiAbortSignal;
  /** 可选超时覆盖（毫秒）。 */
  readonly timeoutMs?: number;
  /** 可选诊断日志出口；默认丢弃，避免生产环境噪音。 */
  readonly logWarn?: (message: string) => void;
}

/**
 * 段落伴读主入口。
 *
 * 流程：读配置 → 未配置 Key 短路（fetch 0 次）→ 组装入参（空字段省略）→
 * 调核心客户端 → 成功返回 `answer` / `keyTakeaway`，失败映射成脱敏 copy。
 */
export async function askReaderPassageCompanion(
  options: AskReaderPassageCompanionOptions,
): Promise<AiCompanionOutcome> {
  const settings = await readAiSettings(options.driver, options.secretStore);
  if (!settings.hasApiKey || settings.apiKey.trim().length === 0) {
    // 铁律：未配置 Key 时绝不调用 fetch。
    return failure('ai.key_missing');
  }

  const chapterTitle = options.chapterTitle?.trim() ?? '';
  const surroundingContext = options.surroundingContext?.trim() ?? '';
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
    const result = await client.askPassageCompanion({
      bookTitle: options.bookTitle.trim(),
      // 关键：空串会让 `nonEmptyTrimmed` 直接判 parse_failed，必须整条属性省略。
      ...(chapterTitle.length > 0 ? { chapterTitle } : {}),
      selectedPassage: options.selectedPassage.trim(),
      question: options.question.trim(),
      ...(surroundingContext.length > 0 ? { surroundingContext } : {}),
    });
    const success: AiCompanionSuccess =
      result.keyTakeaway === undefined
        ? { ok: true, answer: result.answer }
        : { ok: true, answer: result.answer, keyTakeaway: result.keyTakeaway };
    return success;
  } catch (error) {
    const code: AiErrorCode = error instanceof AiClientError ? error.code : 'ai.network';
    options.logWarn?.(formatSafeAiErrorLog(error));
    return failure(code);
  }
}

/** 构造失败结果（copy 直接取全局唯一文案表）。 */
function failure(code: AiErrorCode): AiCompanionFailure {
  return {
    ok: false,
    errorCode: code,
    copy: getErrorCopy(code),
    retryable: code !== 'ai.key_missing' && code !== 'ai.auth_expired',
  };
}

/**
 * 伴读结果 → 可一键收藏的「本章想法」正文。
 *
 * 结构刻意保持三行以内、无 Markdown 标记：问题（可选）→ 回答 → 关键收获（可选）。
 */
export function formatCompanionNoteBody(
  result: PassageCompanionResult | AiCompanionSuccess,
  question?: string,
): string {
  const lines: string[] = [];
  const trimmedQuestion = question?.trim() ?? '';
  if (trimmedQuestion.length > 0) {
    lines.push(`问：${trimmedQuestion}`);
  }
  lines.push(`伴读：${result.answer.trim()}`);
  const takeaway = result.keyTakeaway?.trim() ?? '';
  if (takeaway.length > 0) {
    lines.push(`关键收获：${takeaway}`);
  }
  return lines.join('\n');
}
