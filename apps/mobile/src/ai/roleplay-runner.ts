/**
 * 3 轮线性情境对练 AI 调用封装（VAN-246 / T-M3-6）。
 *
 * 职责边界：
 * - 读配置 → 未配置 Key 直接短路（**0 次网络请求**）；
 * - 输入前置校验：用户发言 / 历史条目 / 书目 / 情境标题 / 情境背景 / 目标
 *   trim 后为空、history 角色非法、round 非 1|2|3 整数时直接走失败分支，
 *   返回脱敏 `ai.parse_failed`（同样 **0 次网络请求**），绝不把空串递给
 *   核心 `z.strictObject` 的 `nonEmptyTrimmed`；
 * - 评分参考清洗：trim + 去空白条目 + 去重保序；清洗后为空数组时**不传
 *   `rubric` 字段**（条件展开），绝不传 `rubric: []` 或含空白项的数组；
 * - 配置齐全时调 `@glint/core` 的 `createAiClient(...).runRoleplayTurn(...)`；
 * - 失败统一映射成 `getErrorCopy(code)` 的脱敏中文，绝不把上游 / URL /
 *   Header / Key 拼进任何返回值或日志。
 *
 * 红线：
 * - 结果形状与入参 round 不符（核心 schema 已拦截）一律收敛为
 *   `ai.parse_failed`，绝不 throw 给调用方；
 * - 日志出口只有 `formatSafeAiErrorLog`，绝不 `console.*`；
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
  RoleplayMessage,
  RoleplayRound,
} from '@glint/core';

import type { SqliteDriver } from '../db/driver';
import type { SecretKeyValueStore } from './ai-config-store';
import { readAiSettings } from './ai-config-store';

/** 未配置密钥 / 调用失败时暴露给 UI 的结构化状态。 */
export interface RoleplayTurnFailure {
  readonly ok: false;
  readonly kind: 'key_missing' | 'error';
  readonly errorCode: AiErrorCode;
  readonly copy: ErrorCopyEntry;
  readonly retryable: boolean;
}

/** 对练进行中回合（round 1 / 2）：只含对手回复。 */
export interface RoleplayOngoingSuccess {
  readonly ok: true;
  readonly completed: false;
  readonly round: 1 | 2;
  readonly opponentReply: string;
}

/** 对练终局复盘（round 3）：含 0..10 整数分与亮点 / 改进点。 */
export interface RoleplayFinalSuccess {
  readonly ok: true;
  readonly completed: true;
  readonly round: 3;
  readonly score: number;
  readonly highlight: string;
  readonly improvement: string;
}

/** 对练回合成功结果（进行中或终局复盘）。 */
export type RoleplayTurnSuccess = RoleplayOngoingSuccess | RoleplayFinalSuccess;

/** 对练回合调用结果。 */
export type RoleplayTurnOutcome = RoleplayTurnSuccess | RoleplayTurnFailure;

/** `runReaderRoleplayTurn` 入参。 */
export interface RunReaderRoleplayTurnOptions {
  readonly driver: SqliteDriver;
  readonly secretStore: SecretKeyValueStore;
  /** 书目名；trim 后为空直接失败短路。 */
  readonly bookTitle: string;
  /** 情境标题；trim 后为空直接失败短路。 */
  readonly scenarioTitle: string;
  /** 情境背景；trim 后为空直接失败短路。 */
  readonly scenarioContext: string;
  /** 己方目标；trim 后为空直接失败短路。 */
  readonly goal: string;
  /** 可选评分参考；trim + 去重保序，清洗后为空则不传该字段。 */
  readonly rubric?: readonly string[];
  /** 已发生的对话历史；任一条目 content 为空或 role 非法则直接失败短路。 */
  readonly history: readonly RoleplayMessage[];
  /** 用户本轮发言；trim 后为空直接失败短路。 */
  readonly userMessage: string;
  /** 当前轮次 1|2|3；非法则直接失败短路。 */
  readonly round: RoleplayRound;
  /** 注入式 fetch（生产传宿主 fetch，测试传 spy）。 */
  readonly fetch: AiFetchLike;
  /** 外部取消信号（UI 关闭 / 返回键）。 */
  readonly signal?: AiAbortSignal;
  /** 可选超时覆盖（毫秒）。 */
  readonly timeoutMs?: number;
  /** 可选诊断日志出口；默认丢弃，避免生产环境噪音。 */
  readonly logWarn?: (message: string) => void;
}

/** 校验 round 是 1|2|3 的整数（入参类型上限制不住运行时脏值）。 */
function isValidRound(round: unknown): round is RoleplayRound {
  return round === 1 || round === 2 || round === 3;
}

/** 校验 history 条目：role 必须是 'user'|'opponent'，content trim 后非空。 */
function isHistoryValid(history: readonly RoleplayMessage[]): boolean {
  return history.every(
    (message) =>
      (message.role === 'user' || message.role === 'opponent') &&
      typeof message.content === 'string' &&
      message.content.trim().length > 0,
  );
}

/**
 * 对练回合主入口。
 *
 * 流程：读配置 → 未配置 Key 短路（fetch 0 次）→ 输入前置校验（fetch 0 次）→
 * rubric 清洗 → 调核心客户端 → 成功按 completed 映射成进行中 / 终局两态，
 * 失败映射成脱敏 copy。
 */
export async function runReaderRoleplayTurn(
  options: RunReaderRoleplayTurnOptions,
): Promise<RoleplayTurnOutcome> {
  const settings = await readAiSettings(options.driver, options.secretStore);
  if (!settings.hasApiKey || settings.apiKey.trim().length === 0) {
    // 铁律：未配置 Key 时绝不调用 fetch。
    return failure('key_missing', 'ai.key_missing');
  }

  const userMessage = options.userMessage.trim();
  const bookTitle = options.bookTitle.trim();
  const scenarioTitle = options.scenarioTitle.trim();
  const scenarioContext = options.scenarioContext.trim();
  const goal = options.goal.trim();
  // 关键：核心输入 schema 的 nonEmptyTrimmed 会把空串判成 ai.parse_failed，
  // 而这些字段为空本来就无法对练，这里前置短路（fetch 0 次）。
  if (
    userMessage.length === 0 ||
    bookTitle.length === 0 ||
    scenarioTitle.length === 0 ||
    scenarioContext.length === 0 ||
    goal.length === 0
  ) {
    return failure('error', 'ai.parse_failed');
  }
  if (!isHistoryValid(options.history) || !isValidRound(options.round)) {
    return failure('error', 'ai.parse_failed');
  }
  const round: RoleplayRound = options.round;

  // rubric 清洗：trim → 去空白条目 → 去重保序；空数组时绝不传字段。
  const seen = new Set<string>();
  const effectiveRubric: string[] = [];
  for (const item of options.rubric ?? []) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    effectiveRubric.push(trimmed);
  }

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
    const result = await client.runRoleplayTurn({
      bookTitle,
      scenarioTitle,
      scenarioContext,
      goal,
      ...(effectiveRubric.length > 0 ? { rubric: effectiveRubric } : {}),
      history: options.history,
      userMessage,
      round,
    });
    // 本地再兜一层：completed / round 与入参不一致时收敛为 ai.parse_failed
    //（核心 schema 的字面量校验已拦截，这里保证绝不 throw 给调用方）。
    if (round !== 3 && result.completed === false && result.round === round) {
      return {
        ok: true,
        completed: false,
        round: result.round,
        opponentReply: result.opponentReply,
      };
    }
    if (round === 3 && result.completed === true && result.round === 3) {
      return {
        ok: true,
        completed: true,
        round: 3,
        score: result.score,
        highlight: result.highlight,
        improvement: result.improvement,
      };
    }
    return failure('error', 'ai.parse_failed');
  } catch (error) {
    const code: AiErrorCode = error instanceof AiClientError ? error.code : 'ai.network';
    // 调用方主动取消（切情境 / 切书 / 卸载）不是故障：不写诊断日志，
    // 结果由控制器按代数的归属检查静默丢弃，绝不给用户看「超时」假错误。
    if (options.signal?.aborted !== true) {
      options.logWarn?.(formatSafeAiErrorLog(error));
    }
    return failure('error', code);
  }
}

/** 构造失败结果（copy 直接取全局唯一文案表；kind 区分缺 Key 与一般失败）。 */
function failure(kind: 'key_missing' | 'error', code: AiErrorCode): RoleplayTurnFailure {
  return {
    ok: false,
    kind,
    errorCode: code,
    copy: getErrorCopy(code),
    retryable: code !== 'ai.key_missing' && code !== 'ai.auth_expired',
  };
}
