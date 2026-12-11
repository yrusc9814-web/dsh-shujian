/**
 * 可选轻量 AI HTTP 客户端 — 平台无关类型层（VAN-232 / T-008）。
 *
 * 用途：
 * - 定义 `AiClientError`（唯一错误载体）、平台无关 fetch / 取消信号类型、
 *   `resolveAiConfig` 配置解析，以及 3 个按需轻 AI 场景（段落伴读 / 主观题评分 /
 *   3 轮线性对练）的输入输出类型与 Zod Schema。
 *
 * 安全红线：
 * - `AiClientError` 只有 `code` / `provider` / `statusCode?` / `retryable` / `message` 五个字段；
 *   `message` 只能来自下方静态中文安全表，绝不拼接上游响应、headers、body、apiKey 等任何内容；
 *   绝不保留 `cause`，绝不附加 `response` / `request` / `rawText` 等附加字段；
 *   构造函数不接收底层错误对象。
 * - Zod issue 文本一律不得进入 `AiClientError`（由调用方转成静态 message 的 `ai.parse_failed`）。
 *
 * 平台红线：
 * - 本文件不触碰 `node:*`、`Buffer`、`process`、`TextDecoder`、`window`、`document`、
 *   `Headers`、`AbortController` 等平台专属 API 与 DOM / Node 类型；
 * - 定时器 / fetch 等宿主能力一律从 `globalThis` 惰性读取（用内联结构类型断言），
 *   不在模块加载时捕获，保证 `vi.useFakeTimers()` 能生效。
 * - 所有提示词 / 常量中的弯引号一律使用 `\uXXXX` 转义书写（对齐 `src/evidence` 约定）。
 */
import { z } from 'zod';
import type { ErrorCode } from '../copy';

/* ------------------------------------------------------------------ */
/* 1.1 核心错误类型（安全红线）                                          */
/* ------------------------------------------------------------------ */

/** AI 客户端允许出现的 6 个错误码（固定顺序，只读）。 */
export const AI_ERROR_CODES = [
  'ai.key_missing',
  'ai.auth_expired',
  'ai.too_busy',
  'ai.timeout',
  'ai.network',
  'ai.parse_failed',
] as const;

/**
 * AI 客户端错误码类型：从总表 `ErrorCode` 中 Extract 出 ai 分组的 6 个值，
 * 保证与 `src/copy` 的错误码总表永远一致。
 */
export type AiErrorCode = Extract<
  ErrorCode,
  (typeof AI_ERROR_CODES)[number]
>;

/** AI 厂商：OpenAI 兼容协议 / Google Gemini / Anthropic。 */
export const AI_PROVIDERS = ['openai_compatible', 'gemini', 'anthropic'] as const;

/** AI 厂商类型。 */
export type AiProvider = (typeof AI_PROVIDERS)[number];

/** `AiClientError` 的可选构造参数。 */
export interface AiClientErrorOptions {
  /** 上游 HTTP 状态码（仅 100..599 的整数会被采纳，其余静默忽略）。 */
  readonly statusCode?: number;
}

/** 静态中文安全 message 表：`message` 只能从这里取，绝不动态拼接。 */
const AI_ERROR_MESSAGES: Readonly<Record<AiErrorCode, string>> = {
  'ai.key_missing': 'AI 密钥未填写，已在发出请求前停止。',
  'ai.auth_expired': 'AI 授权已失效，请重新填写密钥。',
  'ai.too_busy': 'AI 服务繁忙，请稍后再试。',
  'ai.timeout': 'AI 请求超时或已取消。',
  'ai.network': 'AI 网络请求失败或上游返回异常状态。',
  'ai.parse_failed': 'AI 返回内容无法解析为约定的 JSON 结构。',
};

/**
 * `AiClientError` 的类型侧声明（接口合并）。
 *
 * 刻意不用类内 `declare readonly statusCode?: number;`：`declare` 类字段需要
 * `@babel/plugin-transform-typescript` + Babel 8 才被擦除，Expo Metro 的
 * flow-strip-types / TS 预设链路无法擦除它，会在打包时原样保留成非法 JS。
 * 接口合并只留在类型层，零运行时发射，行为完全等价。
 */
export interface AiClientError {
  /** 上游 HTTP 状态码（仅在传入 100..599 合法整数时定义自有属性，否则实例上不存在该键）。 */
  readonly statusCode?: number;
}

/**
 * AI 客户端唯一错误类型（安全红线）。
 *
 * - `message` 只能来自静态中文安全表；
 * - `retryable`：`ai.key_missing` / `ai.auth_expired` 为 `false`，其余为 `true`；
 * - `statusCode` 仅在传入合法值（100..599 整数）时才定义该属性，否则属性不存在；
 * - 绝不保留 `cause` / 上游响应 / 请求内容；`toJSON()` 只输出 6 个固定键。
 */
export class AiClientError extends Error {
  /** 类名（ES2022 静态初始化块定义到原型上，实例无自有 `name` 属性）。 */
  static {
    this.prototype.name = 'AiClientError';
  }
  /** 静态安全表中的错误码。 */
  readonly code: AiErrorCode;
  /** 出错厂商。 */
  readonly provider: AiProvider;
  /** 是否值得重试：`key_missing` / `auth_expired` 为 false，其余 true。 */
  readonly retryable: boolean;

  constructor(code: AiErrorCode, provider: AiProvider, options?: AiClientErrorOptions) {
    super(AI_ERROR_MESSAGES[code]);

    // `target` 由 tsconfig.base 的 ES2022 target 提供，仅用于正确设置原型链。
    const target = new.target;
    Object.setPrototypeOf(this, target.prototype);

    this.code = code;
    this.provider = provider;
    if (
      options?.statusCode !== undefined &&
      Number.isInteger(options.statusCode) &&
      options.statusCode >= 100 &&
      options.statusCode <= 599
    ) {
      // 接口合并的属性是 `readonly`，这里通过显式可变视图写入，
      // 仍保持「只有合法值才创建可枚举自有属性」的原行为。
      (this as { statusCode?: number }).statusCode = options.statusCode;
    }
    this.retryable = code === 'ai.key_missing' || code === 'ai.auth_expired' ? false : true;
  }

  /** 序列化输出：固定 6 键，绝不包含任何请求 / 上游内容。 */
  toJSON(): {
    readonly name: 'AiClientError';
    readonly code: AiErrorCode;
    readonly provider: AiProvider;
    readonly statusCode: number | null;
    readonly retryable: boolean;
    readonly message: string;
  } {
    return {
      name: 'AiClientError',
      code: this.code,
      provider: this.provider,
      statusCode: this.statusCode ?? null,
      retryable: this.retryable,
      message: this.message,
    };
  }
}

/* ------------------------------------------------------------------ */
/* 1.2 平台无关 fetch / 取消                                            */
/* ------------------------------------------------------------------ */

/** 平台无关的取消信号：仅依赖 `aborted` 与可选的监听注册 / 移除。 */
export interface AiAbortSignal {
  readonly aborted: boolean;
  readonly addEventListener?: (type: 'abort', listener: () => void) => void;
  readonly removeEventListener?: (type: 'abort', listener: () => void) => void;
}

/** 平台无关的 fetch 请求描述。 */
export interface AiFetchRequestInit {
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal?: AiAbortSignal;
}

/** 平台无关的 fetch 响应：只需要状态码与文本体。 */
export interface AiFetchResponse {
  readonly status: number;
  text(): Promise<string>;
}

/** 平台无关的 fetch 函数形状（由配置注入或从宿主惰性解析）。 */
export type AiFetchLike = (url: string, init: AiFetchRequestInit) => Promise<AiFetchResponse>;

/* ------------------------------------------------------------------ */
/* 1.3 配置                                                             */
/* ------------------------------------------------------------------ */

/** `createAiClient` 接受的原始配置。 */
export interface AiClientConfig {
  /** AI 厂商。 */
  readonly provider: AiProvider;
  /** API 密钥（空 / 全空白视为缺 Key）。 */
  readonly apiKey: string;
  /** 模型名，trim 后为空则用厂商默认模型。 */
  readonly model?: string;
  /** 基础 URL，trim 后为空则用厂商默认；末尾 `/` 会被剥离。 */
  readonly baseUrl?: string;
  /** 超时毫秒数；默认 20000，范围 1..120000，越界 / 非整数回落默认。 */
  readonly timeoutMs?: number;
  /** 可注入的 fetch 实现（测试注入 / 平台适配）；未注入时惰性回退宿主 fetch。 */
  readonly fetch?: AiFetchLike;
  /** 可注入的取消信号（外部取消）。 */
  readonly signal?: AiAbortSignal;
}

/** `resolveAiConfig` 产出的只读快照。 */
export interface ResolvedAiConfig {
  readonly provider: AiProvider;
  /** 原样保存，仅供适配器加签名；绝不外泄到日志 / 错误。 */
  readonly apiKey: string;
  readonly model: string;
  /** 已去掉末尾全部 `/`。 */
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly fetch?: AiFetchLike;
  readonly signal?: AiAbortSignal;
}

/**
 * 可安全公开的配置视图：`AiClient.config` 与任何日志 / 调试面板只能看到它。
 *
 * 刻意不包含 `apiKey`（明文密钥绝不进入可被 `JSON.stringify` 的对象）、
 * 也不包含 `fetch` / `signal`（请求注入句柄与取消信号属于内部实现细节）。
 */
export interface AiClientPublicConfig {
  readonly provider: AiProvider;
  readonly model: string;
  /** 已去掉末尾全部 `/`。 */
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

/** 默认超时毫秒数。 */
export const DEFAULT_AI_TIMEOUT_MS = 20_000;

/** 超时允许上限毫秒数。 */
export const MAX_AI_TIMEOUT_MS = 120_000;

/** 各厂商默认模型。 */
export const DEFAULT_AI_MODELS: Readonly<Record<AiProvider, string>> = {
  openai_compatible: 'gpt-4o-mini',
  gemini: 'gemini-2.5-flash',
  anthropic: 'claude-sonnet-4-5',
};

/** 各厂商默认基础 URL。 */
export const DEFAULT_AI_BASE_URLS: Readonly<Record<AiProvider, string>> = {
  openai_compatible: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  anthropic: 'https://api.anthropic.com',
};

/**
 * 解析配置快照：
 * - `apiKey` 原样保留（`trim()` 仅用于判空，不改动存储值，避免破坏签名）；
 * - `model` / `baseUrl` trim 后为空回落厂商默认；`model` 保存 trim 后的值，
 *   `baseUrl` 保存 trim 后并去掉末尾全部 `/` 的值；
 * - `timeoutMs` 非整数 / 越界（<1 或 >120000）回落默认 20000；
 * - 不在这里做 provider 运行时校验：`buildAiRequest` / `extractAiResponseText`
 *   的 switch `default` 分支负责兜底（provider 在类型上已限定）。
 */
export function resolveAiConfig(config: AiClientConfig): ResolvedAiConfig {
  const fallbackModel = DEFAULT_AI_MODELS[config.provider];
  const fallbackBaseUrl = DEFAULT_AI_BASE_URLS[config.provider];
  const trimmedModel = config.model === undefined ? '' : config.model.trim();
  const trimmedBaseUrl = config.baseUrl === undefined ? '' : config.baseUrl.trim();
  return {
    provider: config.provider,
    apiKey: config.apiKey,
    // 保存 trim 后的值：`'  gpt-4o-mini  '` 直接拼进 URL / body 会带上空白。
    model: trimmedModel.length === 0 ? fallbackModel : trimmedModel,
    // 先 trim 再剥后缀斜杠：`'  https://proxy.example.com/v1/  '` 必须变成干净 URL。
    baseUrl: trimmedBaseUrl.length === 0 ? fallbackBaseUrl : stripTrailingSlashes(trimmedBaseUrl),
    timeoutMs: resolveTimeoutMs(config.timeoutMs),
    fetch: config.fetch,
    signal: config.signal,
  };
}

/** 去掉字符串末尾的全部 `/`（`baseUrl` 规范化）。 */
function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/u, '');
}

/** 超时校验：非整数 / <1 / >120000 一律回落默认。 */
function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return DEFAULT_AI_TIMEOUT_MS;
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_AI_TIMEOUT_MS) {
    return DEFAULT_AI_TIMEOUT_MS;
  }
  return timeoutMs;
}

/* ------------------------------------------------------------------ */
/* 1.4 三场景类型 + Zod Schema                                          */
/* ------------------------------------------------------------------ */

/** 对练总轮数上限（固定 3 轮线性对练）。 */
export const MAX_ROLEPLAY_ROUNDS = 3;

/** 对练轮次：1 / 2 为进行中，3 为终局复盘。 */
export type RoleplayRound = 1 | 2 | 3;

/** 对练历史消息：`user` 为己方发言，`opponent` 为对手（AI）发言。 */
export interface RoleplayMessage {
  readonly role: 'user' | 'opponent';
  readonly content: string;
}

/* -- 场景 1：段落伴读 -- */

/** 段落伴读输入。 */
export interface PassageCompanionInput {
  readonly bookTitle: string;
  readonly chapterTitle?: string;
  readonly selectedPassage: string;
  readonly question: string;
  readonly surroundingContext?: string;
}

/** 段落伴读结果。 */
export interface PassageCompanionResult {
  readonly answer: string;
  readonly keyTakeaway?: string;
}

/* -- 场景 2：主观题评分 -- */

/** 主观题评分输入。 */
export interface SubjectiveGradeInput {
  readonly questionPrompt: string;
  readonly referenceAnswer: string;
  /** 评分细则，至少 1 项。 */
  readonly rubric: readonly string[];
  readonly evidenceQuote: string;
  readonly userAnswer: string;
}

/** 主观题评分结果：`passed` 必须与 `score >= 7` 一致。 */
export interface SubjectiveGradeResult {
  /** 0..10 整数分。 */
  readonly score: number;
  /** 必须等于 `score >= 7`。 */
  readonly passed: boolean;
  readonly feedback: string;
  readonly strengths: readonly string[];
  readonly gaps: readonly string[];
}

/* -- 场景 3：3 轮线性对练 -- */

/** 对练回合输入。 */
export interface RoleplayTurnInput {
  readonly bookTitle: string;
  readonly scenarioTitle: string;
  readonly scenarioContext: string;
  readonly goal: string;
  /** 可选评分细则提示。 */
  readonly rubric?: readonly string[];
  readonly history: readonly RoleplayMessage[];
  readonly userMessage: string;
  readonly round: RoleplayRound;
}

/** 对练进行中回合（round 1 / 2）。 */
export interface RoleplayOngoingTurn {
  readonly completed: false;
  readonly round: 1 | 2;
  readonly opponentReply: string;
}

/** 对练终局复盘（round 3）。 */
export interface RoleplayFinalReview {
  readonly completed: true;
  readonly round: 3;
  /** 0..10 整数分。 */
  readonly score: number;
  readonly highlight: string;
  readonly improvement: string;
}

/** 对练回合结果：进行中或终局复盘。 */
export type RoleplayTurnResult = RoleplayOngoingTurn | RoleplayFinalReview;

/* -- 共享 Zod 构件 -- */

/** trim 后非空字符串（输入侧通用）。 */
const nonEmptyTrimmed = z.string().trim().min(1);

/** 0..10 整数分。 */
const scoreSchema = z.number().int().min(0).max(10);

/** 段落伴读输入 Schema：必填项 trim 后 min 1，可选项 trim 后 min 1 或省略。 */
export const passageCompanionInputSchema = z.strictObject({
  bookTitle: nonEmptyTrimmed,
  chapterTitle: nonEmptyTrimmed.optional(),
  selectedPassage: nonEmptyTrimmed,
  question: nonEmptyTrimmed,
  surroundingContext: nonEmptyTrimmed.optional(),
});

/** 段落伴读结果 Schema：多余字段拒绝（strictObject）。 */
export const passageCompanionResultSchema = z.strictObject({
  answer: nonEmptyTrimmed,
  keyTakeaway: nonEmptyTrimmed.optional(),
});

/** 主观题评分输入 Schema：rubric 至少 1 项且每项 trim 后非空。 */
export const subjectiveGradeInputSchema = z.strictObject({
  questionPrompt: nonEmptyTrimmed,
  referenceAnswer: nonEmptyTrimmed,
  rubric: z.array(nonEmptyTrimmed).min(1),
  evidenceQuote: nonEmptyTrimmed,
  userAnswer: nonEmptyTrimmed,
});

/** 主观题评分结果 Schema：`passed` 必须与 `score >= 7` 一致（superRefine 校验）。 */
export const subjectiveGradeResultSchema = z
  .strictObject({
    score: scoreSchema,
    passed: z.boolean(),
    feedback: nonEmptyTrimmed,
    strengths: z.array(nonEmptyTrimmed),
    gaps: z.array(nonEmptyTrimmed),
  })
  .superRefine((result, ctx) => {
    if (result.passed !== result.score >= 7) {
      ctx.addIssue({
        code: 'custom',
        // 说明文本只进 Zod issue（会被丢弃），绝不进入 AiClientError。
        message: 'passed must equal score >= 7',
      });
    }
  });

/** 对练回合输入 Schema：round 限 1|2|3，history 每项校验 role/content。 */
export const roleplayTurnInputSchema = z.strictObject({
  bookTitle: nonEmptyTrimmed,
  scenarioTitle: nonEmptyTrimmed,
  scenarioContext: nonEmptyTrimmed,
  goal: nonEmptyTrimmed,
  rubric: z.array(nonEmptyTrimmed).optional(),
  history: z.array(
    z.strictObject({
      role: z.enum(['user', 'opponent']),
      content: nonEmptyTrimmed,
    }),
  ),
  userMessage: nonEmptyTrimmed,
  round: z.union([z.literal(1), z.literal(2), z.literal(3)]),
});

/**
 * 构造对练回合结果 Schema：
 * - round 1|2 → `completed:false` + **与入参一致的 round 字面量** + `opponentReply`；
 * - round 3 → `completed:true` + `round:3` + `score` / `highlight` / `improvement`。
 * 模型返回的 `completed` / `round` 与入参不符时被字面量天然拒绝（如 round 2 却返回 round:1）。
 */
export function roleplayTurnResultSchema(round: RoleplayRound): z.ZodType<RoleplayTurnResult> {
  if (round === 3) {
    return z.strictObject({
      completed: z.literal(true),
      round: z.literal(3),
      score: scoreSchema,
      highlight: nonEmptyTrimmed,
      improvement: nonEmptyTrimmed,
    });
  }
  return z.strictObject({
    completed: z.literal(false),
    round: z.literal(round),
    opponentReply: nonEmptyTrimmed,
  });
}
