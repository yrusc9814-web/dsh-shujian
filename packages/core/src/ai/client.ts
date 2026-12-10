/**
 * 可选轻量 AI HTTP 客户端 — 场景客户端（VAN-232 / T-008）。
 *
 * 用途：
 * - `createAiClient`：解析配置快照并返回冻结的客户端（无状态、不缓存，不在此抛错）；
 * - 3 个按需轻 AI 场景：段落伴读 / 主观题评分 / 3 轮线性对练；
 * - `formatSafeAiErrorLog`：日志安全出口，非 `AiClientError` 一律返回固定字符串。
 *
 * 解析管线（三场景共用）：
 * 输入 schema 校验（失败 → `ai.parse_failed`，fetch 0 次）→ `buildAiRequest` →
 * `performAiRequest` → `extractAiJsonPayload`（null → `ai.parse_failed`）→
 * 结果 schema `safeParse`（失败 → `ai.parse_failed`）。
 *
 * 安全红线：
 * - `formatSafeAiErrorLog` 对任何非 `AiClientError` 输入（Error / string / null /
 *   带敏感 message 的对象）返回固定字符串，不反射任何输入内容；
 * - Zod issue 文本只进本地变量并立即丢弃，绝不进入 `AiClientError` 或日志。
 *
 * 平台红线：不触碰 `node:*` / `Buffer` / `process` / DOM / Node 类型。
 */
import { buildAiRequest, extractAiResponseText, performAiRequest } from './adapters';
import type { AiPromptPair } from './adapters';
import {
  passageCompanionResultSchema,
  passageCompanionInputSchema,
  roleplayTurnInputSchema,
  roleplayTurnResultSchema,
  subjectiveGradeInputSchema,
  subjectiveGradeResultSchema,
  resolveAiConfig,
  AiClientError,
} from './types';
import type {
  AiClientConfig,
  AiClientPublicConfig,
  PassageCompanionInput,
  PassageCompanionResult,
  ResolvedAiConfig,
  RoleplayTurnInput,
  RoleplayTurnResult,
  SubjectiveGradeInput,
  SubjectiveGradeResult,
} from './types';

/** AI 客户端：只读配置快照 + 3 个按需场景方法。 */
export interface AiClient {
  /**
   * 只读配置快照（**不含 `apiKey` / `fetch` / `signal`**）。
   *
   * 安全红线：`JSON.stringify(client)`、日志、错误上报与 UI 调试面板都可能
   * 整体序列化客户端对象，因此公开配置里绝不保留明文密钥或请求注入句柄；
   * 密钥只存在于闭包内部的 `ResolvedAiConfig`，仅供适配器加签名。
   */
  readonly config: AiClientPublicConfig;
  /** 段落伴读：围绕选中段落回答一个具体问题。 */
  askPassageCompanion(input: PassageCompanionInput): Promise<PassageCompanionResult>;
  /** 主观题评分：按参考答案与评分细则给 0..10 分。 */
  gradeSubjectiveAnswer(input: SubjectiveGradeInput): Promise<SubjectiveGradeResult>;
  /** 3 轮线性对练：round 1/2 返回对手回复，round 3 返回终局复盘。 */
  runRoleplayTurn(input: RoleplayTurnInput): Promise<RoleplayTurnResult>;
}

/** 场景请求所需的提示词对（复用适配器类型）。 */
type PromptPair = AiPromptPair;

/**
 * 从模型原始回复中容错提取 JSON 载荷：
 * 1. trim 后为空 → `null`；
 * 2. 存在 ```json ... ``` 或 ``` ... ``` 围栏 → 取第一个围栏内文本；
 * 3. 否则取第一个 `{` 到最后一个 `}`（找不到 → `null`）；
 * 4. `JSON.parse` 成功返回解析值，失败 → `null`（绝不抛）。
 */
export function extractAiJsonPayload(rawText: string): unknown | null {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const fenced = extractFirstFence(trimmed);
  const candidate = fenced ?? extractJsonSpan(trimmed);
  if (candidate === null) {
    return null;
  }

  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return null;
  }
}

/** 提取第一个代码围栏（```json ... ``` 或 ``` ... ```）内的文本；无围栏 → `null`。 */
function extractFirstFence(text: string): string | null {
  const fenceStart = text.indexOf('```');
  if (fenceStart === -1) {
    return null;
  }
  // 信息行（```json 之类）到第一个换行为止整体跳过；无换行则是单行围栏。
  const newlineIndex = text.indexOf('\n', fenceStart);
  const contentStart = newlineIndex === -1 ? fenceStart + 3 : newlineIndex + 1;
  const fenceEnd = text.indexOf('```', contentStart);
  if (fenceEnd === -1) {
    return null;
  }
  let inner = text.slice(contentStart, fenceEnd).trim();
  if (inner.length === 0) {
    return null;
  }
  // 单行围栏可能把语言标记和正文挤在一行（如 ```json{"a":1}```）：剥离开头标记。
  if (newlineIndex === -1) {
    const tokenMatch = /^[A-Za-z0-9_-]+(?=\s*[{[])/u.exec(inner);
    if (tokenMatch !== null) {
      // 前瞻保证剩余部分以 { 或 [ 开头，trim 后不可能为空。
      inner = inner.slice(tokenMatch[0].length).trim();
    }
  }
  return inner;
}

/** 提取第一个 `{` 到最后一个 `}` 之间的文本；找不到成对花括号 → `null`。 */
function extractBraceSpan(text: string): string | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    return null;
  }
  return text.slice(start, end + 1);
}

/**
 * 从模型回复文本中提取 JSON 载荷的兜底片段：
 * - 优先取第一个 `{` 到最后一个 `}`（对象）；
 * - 无花括号时取第一个 `[` 到最后一个 `]`（JSON 数组，契约 §4.3 要求支持）；
 * - 两者都找不到 → `null`。
 */
function extractJsonSpan(text: string): string | null {
  const braceSpan = extractBraceSpan(text);
  if (braceSpan !== null) {
    return braceSpan;
  }
  const arrayStart = text.indexOf('[');
  const arrayEnd = text.lastIndexOf(']');
  if (arrayStart === -1 || arrayEnd === -1 || arrayEnd <= arrayStart) {
    return null;
  }
  return text.slice(arrayStart, arrayEnd + 1);
}

/**
 * 日志安全出口：
 * - `AiClientError` → `[ai] provider=... code=... status=... retryable=...`；
 * - 其它任何值（Error / string / null / 带敏感 message 的对象）→ 固定字符串，
 *   **不反射任何输入内容**。
 */
export function formatSafeAiErrorLog(error: unknown): string {
  if (error instanceof AiClientError) {
    const status = error.statusCode === undefined ? '-' : String(error.statusCode);
    return `[ai] provider=${error.provider} code=${error.code} status=${status} retryable=${error.retryable}`;
  }
  return '[ai] provider=unknown code=ai.network status=- retryable=false';
}

/* ------------------------------------------------------------------ */
/* 提示词构造（私有，纯字符串拼接；弯引号一律 \uXXXX 转义）               */
/* ------------------------------------------------------------------ */

/** 统一结尾要求：只输出一个 JSON 对象，不要任何额外解释或围栏说明。 */
const JSON_ONLY_SUFFIX = '\n\n只输出一个 JSON 对象，不要输出任何额外解释、前后缀或代码围栏。';

/** 构造段落伴读提示词。 */
function buildPassageCompanionPrompt(input: PassageCompanionInput): PromptPair {
  const chapterLine = input.chapterTitle === undefined ? '' : `章节：《${input.chapterTitle}》\n`;
  const contextLine =
    input.surroundingContext === undefined
      ? ''
      : `上下文：${input.surroundingContext}\n`;
  const system =
    '你是陪读者，用简体中文回答读书时对选中段落的疑问。' +
    '回答要紧扣原文，给出一句关键收获。';
  const user =
    `书目：《${input.bookTitle}》\n` +
    chapterLine +
    contextLine +
    `选中段落：${input.selectedPassage}\n` +
    `我的问题：${input.question}\n` +
    '请输出 JSON：{"answer": "回答", "keyTakeaway": "一句关键收获（可省略）"}。' +
    JSON_ONLY_SUFFIX;
  return { system, user };
}

/** 构造主观题评分提示词。 */
function buildSubjectiveGradePrompt(input: SubjectiveGradeInput): PromptPair {
  const rubricLines = input.rubric.map((item, index) => `${index + 1}. ${item}`).join('\n');
  const system =
    '你是阅读理解主观题评分员，只依据参考答案与评分细则给分。' +
    'score 为 0 到 10 的整数；score 大于等于 7 时 passed 必须为 true，否则必须为 false。';
  const user =
    `题目：${input.questionPrompt}\n` +
    `参考答案：${input.referenceAnswer}\n` +
    `评分细则：\n${rubricLines}\n` +
    `原文依据：${input.evidenceQuote}\n` +
    `作答：${input.userAnswer}\n` +
    '请输出 JSON：{"score": 整数0到10, "passed": 布尔, "feedback": "点评", ' +
    '"strengths": ["亮点"], "gaps": ["不足"]}。' +
    JSON_ONLY_SUFFIX;
  return { system, user };
}

/** 构造对练回合提示词。 */
function buildRoleplayTurnPrompt(input: RoleplayTurnInput): PromptPair {
  const rubricLine =
    input.rubric === undefined ? '' : `评分参考：${input.rubric.join('；')}\n`;
  const historyLines =
    input.history.length === 0
      ? ''
      : `${input.history
          .map((message) => `${message.role === 'user' ? '我' : '对手'}：${message.content}`)
          .join('\n')}\n`;
  const goalLine =
    input.round === 3
      ? `这是第 3 轮（最后一轮），请以考官身份给出终局复盘：按 0..10 整数打分，指出最大亮点与最需改进之处。`
      : `这是第 ${input.round} 轮（共 3 轮），请扮演对手用一句话回击。`;
  const system =
    '你是读书对练对手，围绕书目情境与目标进行 3 轮线性对练，只在最后一轮转为考官复盘。';
  const user =
    `书目：《${input.bookTitle}》\n` +
    `情境：《${input.scenarioTitle}》${input.scenarioContext}\n` +
    `我的目标：${input.goal}\n` +
    rubricLine +
    historyLines +
    `我这一轮的说法：${input.userMessage}\n` +
    `${goalLine}\n` +
    (input.round === 3
      ? '请输出 JSON：{"completed": true, "round": 3, "score": 整数0到10, "highlight": "最大亮点", "improvement": "最需改进之处"}。'
      : '请输出 JSON：{"completed": false, "round": ' +
        `${input.round}` +
        ', "opponentReply": "对手回复"}。') +
    JSON_ONLY_SUFFIX;
  return { system, user };
}

/* ------------------------------------------------------------------ */
/* 共用解析管线（私有）                                                  */
/* ------------------------------------------------------------------ */

/** 场景执行上下文：解析后的配置快照。 */
interface ScenarioContext {
  readonly config: ResolvedAiConfig;
}

/** Zod schema 的最小结构视图（避免在 client.ts 直接依赖 zod 泛型签名）。 */
interface SafeParseLike {
  safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: unknown };
}

/** 输入校验失败：fetch 0 次直接抛 `ai.parse_failed`（Zod issue 文本丢弃）。 */
function parseInputOrThrow(
  schema: SafeParseLike,
  input: unknown,
  provider: ResolvedAiConfig['provider'],
): unknown {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    // Zod issue 文本只进本地变量并立即丢弃，绝不进入错误或日志。
    void parsed.error;
    throw new AiClientError('ai.parse_failed', provider);
  }
  return parsed.data;
}

/**
 * 单发请求 + 响应文本提取：
 * 1. `buildAiRequest` 构造请求（缺 Key 在此抛 `ai.key_missing`）；
 * 2. `performAiRequest` 完成传输并返回**厂商信封原文**；
 * 3. `JSON.parse` 信封（失败 → `ai.parse_failed`，敏感内容不外泄）；
 * 4. `extractAiResponseText` 按厂商结构取出模型回复文本（null → `ai.parse_failed`）。
 */
async function requestResponseText(
  context: ScenarioContext,
  prompt: PromptPair,
): Promise<string> {
  const request = buildAiRequest(context.config, prompt);
  const envelopeText = await performAiRequest(context.config, request);

  let envelope: unknown;
  try {
    envelope = JSON.parse(envelopeText) as unknown;
  } catch {
    throw new AiClientError('ai.parse_failed', context.config.provider);
  }

  const responseText = extractAiResponseText(context.config, envelope);
  if (responseText === null) {
    throw new AiClientError('ai.parse_failed', context.config.provider);
  }
  return responseText;
}

/** 从回复文本解析 JSON 载荷；失败 → `ai.parse_failed`。 */
function parseJsonPayloadOrThrow(rawText: string, provider: ResolvedAiConfig['provider']): unknown {
  const payload = extractAiJsonPayload(rawText);
  if (payload === null) {
    throw new AiClientError('ai.parse_failed', provider);
  }
  return payload;
}

/** 结果 schema 校验；失败 → `ai.parse_failed`（Zod issue 文本丢弃）。 */
function parseResultOrThrow<TResult>(
  schema: SafeParseLike,
  payload: unknown,
  provider: ResolvedAiConfig['provider'],
): TResult {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    // Zod issue 文本只进本地变量并立即丢弃，绝不进入错误或日志。
    void parsed.error;
    throw new AiClientError('ai.parse_failed', provider);
  }
  return parsed.data as TResult;
}

/* ------------------------------------------------------------------ */
/* 场景实现（私有）                                                      */
/* ------------------------------------------------------------------ */

/** 段落伴读：完整管线。 */
async function runPassageCompanion(
  context: ScenarioContext,
  input: PassageCompanionInput,
): Promise<PassageCompanionResult> {
  const provider = context.config.provider;
  const validated = parseInputOrThrow(passageCompanionInputSchema, input, provider) as PassageCompanionInput;
  const rawText = await requestResponseText(context, buildPassageCompanionPrompt(validated));
  const payload = parseJsonPayloadOrThrow(rawText, provider);
  return parseResultOrThrow<PassageCompanionResult>(passageCompanionResultSchema, payload, provider);
}

/** 主观题评分：完整管线。 */
async function runSubjectiveGrade(
  context: ScenarioContext,
  input: SubjectiveGradeInput,
): Promise<SubjectiveGradeResult> {
  const provider = context.config.provider;
  const validated = parseInputOrThrow(subjectiveGradeInputSchema, input, provider) as SubjectiveGradeInput;
  const rawText = await requestResponseText(context, buildSubjectiveGradePrompt(validated));
  const payload = parseJsonPayloadOrThrow(rawText, provider);
  return parseResultOrThrow<SubjectiveGradeResult>(subjectiveGradeResultSchema, payload, provider);
}

/** 对练回合：完整管线（round 1/2 进行中，round 3 终局复盘）。 */
async function runRoleplayTurn(
  context: ScenarioContext,
  input: RoleplayTurnInput,
): Promise<RoleplayTurnResult> {
  const provider = context.config.provider;
  const validated = parseInputOrThrow(roleplayTurnInputSchema, input, provider) as RoleplayTurnInput;
  const rawText = await requestResponseText(context, buildRoleplayTurnPrompt(validated));
  const payload = parseJsonPayloadOrThrow(rawText, provider);
  return parseResultOrThrow<RoleplayTurnResult>(
    roleplayTurnResultSchema(validated.round),
    payload,
    provider,
  );
}

/* ------------------------------------------------------------------ */
/* createAiClient                                                       */
/* ------------------------------------------------------------------ */

/**
 * 创建 AI 客户端：只做配置快照 + 闭包，不做网络请求、不抛错
 * （缺 Key 在调用场景方法、`buildAiRequest` 内抛）。
 * 返回对象用 `Object.freeze` 冻结；客户端无状态、不缓存，每次调用恰好一次 fetch。
 */
export function createAiClient(config: AiClientConfig): AiClient {
  const resolved = resolveAiConfig(config);
  const context: ScenarioContext = { config: resolved };
  return Object.freeze({
    // 只暴露脱敏视图：明文 apiKey / fetch / signal 留在闭包里。
    config: Object.freeze({
      provider: resolved.provider,
      model: resolved.model,
      baseUrl: resolved.baseUrl,
      timeoutMs: resolved.timeoutMs,
    }),
    askPassageCompanion: (input: PassageCompanionInput) => runPassageCompanion(context, input),
    gradeSubjectiveAnswer: (input: SubjectiveGradeInput) => runSubjectiveGrade(context, input),
    runRoleplayTurn: (input: RoleplayTurnInput) => runRoleplayTurn(context, input),
  });
}
