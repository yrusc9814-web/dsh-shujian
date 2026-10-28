/**
 * 统一 AI Client - 支持 chat-completions 和 responses 双协议
 * Phase B: 重构 Learning 模块的 AI 调用层
 */

import { isAnthropicMessagesEndpoint, joinApiEndpoint } from '../credentials/endpoint.js';
import { resolveReasoningCapability, type ThinkingLevel } from './model-capabilities.js';
import type { ThinkingLevelSource } from '../ai-profiles/schema.js';
import { isRetiredAiModel } from './model-admission.js';
import { applyNativeReasoningWireFix } from '../ai-assistant/pi-adapter/reasoning-wire.js';

export type AiProtocol = 'chat-completions' | 'responses';

export interface AiConfig {
  url: string;
  apiKey: string;
  model: string;
  protocol: AiProtocol;
  profileId?: string;
}

/** OpenAI function calling 工具清单项（chat-completions 协议专属） */
export type OpenAiToolSpec = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

/** 模型返回的 tool_calls 原始结构（原样透传，不做解析） */
export type ToolCallRaw = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};

/** 可直接进入 chat/completions messages 数组的消息（含 tool 回传消息） */
export type OutboundMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCallRaw[];
  tool_call_id?: string;
};

export interface AiRequest {
  purpose: string;
  thinkingLevel?: ThinkingLevel;
  thinkingLevelSource?: ThinkingLevelSource;
  reasoningCapability?: import('./model-capabilities.js').FrozenReasoningCapability;
  systemPrompt?: string;
  userPrompt: string;
  temperature?: number;
  jsonMode?: boolean;
  /** Backward-compatible alias for totalTimeout. */
  timeout?: number;
  connectTimeout?: number;
  idleTimeout?: number;
  totalTimeout?: number;
  signal?: AbortSignal;
  /** Optional metadata-only trace hook. */
  onTrace?: (layer: 'provider' | 'adapter', type: string, metadata?: { status?: string; length?: number }) => void;
  /** chat-completions 协议专属：function calling 工具清单；responses 协议忽略 */
  tools?: OpenAiToolSpec[];
  /** chat-completions 协议专属：追加在自动构造的 [system?, user] 之后的消息（assistant tool_calls / tool 结果）；responses 协议忽略 */
  extraMessages?: OutboundMessage[];
  /**
   * 流式增量回调（可选）。提供时上游以 stream:true 发起流式请求，
   * provider 真实增量逐事件回调；不提供时保持非流式单次请求。
   */
  onEvent?: (event: AiStreamEvent) => void;
}

/** provider 真实流式增量事件（responses 协议 SSE）。字段与上游事件逐字对应，绝不伪造。 */
export type AiStreamEvent =
  | { type: 'reasoning_start' }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'reasoning_end' }
  | { type: 'text_start' }
  | { type: 'text_delta'; delta: string }
  | { type: 'text_end' };

export interface AiResponse {
  text: string;
  finishReason: string;
  /**
   * 模型请求的工具调用（chat-completions 协议专属），无工具轮时不携带
   */
  toolCalls?: ToolCallRaw[];
  /**
   * provider 真实返回的 reasoning 文本（仅真实映射，绝不伪造）：
   * - chat-completions：message.reasoning_content / message.reasoning / message.reasoning_text（首个非空字段）
   * - responses：output[].type==='reasoning' 项的 content[].text 累积
   * 未返回时缺省（undefined），业务层一律归 null。
   */
  reasoning?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
  };
}

export const AI_TIMEOUTS = {
  trainingUnitExtraction: 60_000,
  questionGeneration: 45_000,
  grading: 30_000,
  inspiration: 45_000,
  monthlyAnalysis: 60_000,
} as const;

export class AiClientError extends Error {
  readonly code: string;
  readonly upstreamStatus: number | null;
  readonly retryable: boolean;
  readonly provider: string | null;
  readonly model: string | null;

  constructor(message: string, readonly statusCode: number, options: { code?: string; upstreamStatus?: number | null; retryable?: boolean; provider?: string | null; model?: string | null } = {}) {
    super(message);
    this.name = 'AiClientError';
    this.code = options.code ?? (statusCode === 504 ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR');
    this.upstreamStatus = options.upstreamStatus ?? null;
    this.retryable = options.retryable ?? (statusCode === 408 || statusCode === 429 || statusCode >= 500);
    this.provider = options.provider ?? null;
    this.model = options.model ?? null;
  }
}

export type AiErrorEnvelope = {
  code: string;
  status: number;
  upstreamStatus: number | null;
  userMessage: string;
  retryable: boolean;
  provider: string | null;
  model: string | null;
  traceId: string | null;
  localFallbackAvailable: boolean;
};

type AiDiagnostic = {
  purpose: string;
  url: string;
  model: string;
  durationMs: number;
  httpStatus?: number;
  errorClass?: 'timeout' | 'dns' | 'connect' | 'abort' | 'http4xx' | 'http5xx' | 'invalid-response';
  message?: string;
};

function diagnosticUrl(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return `${url.host}${url.pathname}`;
  } catch {
    return endpoint.split(/[?#]/, 1)[0];
  }
}

function diagnosticMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function networkErrorClass(error: unknown): 'dns' | 'connect' {
  const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof causeCode === 'string' && ['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA'].includes(causeCode)) return 'dns';
  return 'connect';
}

function logDiagnostic(diagnostic: AiDiagnostic) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...diagnostic }));
}

function errorClassFor(error: unknown, timedOut: boolean, httpStatus?: number, externallyAborted = false): AiDiagnostic['errorClass'] {
  if (httpStatus !== undefined) {
    if (httpStatus >= 500) return 'http5xx';
    if (httpStatus >= 400) return 'http4xx';
    return 'invalid-response';
  }
  if (timedOut) return 'timeout';
  if (externallyAborted || (error instanceof Error && error.name === 'AbortError')) return 'abort';
  if (error instanceof TypeError || (error instanceof Error && /fetch failed|network|dns|connect/i.test(error.message))) return networkErrorClass(error);
  return 'invalid-response';
}

function normalizeError(error: unknown, timedOut: boolean, externallyAborted: boolean, config: AiConfig) {
  if (error instanceof AiClientError) return error;
  const statusCode = timedOut || externallyAborted || (error instanceof Error && error.name === 'AbortError') ? 504 : 502;
  return new AiClientError(diagnosticMessage(error), statusCode, {
    code: timedOut ? 'UPSTREAM_TIMEOUT' : externallyAborted ? 'CLIENT_ABORTED' : 'BACKEND_UNREACHABLE',
    retryable: true,
    model: config.model,
  });
}

function upstreamStatusCode(status: number): number {
  if (status === 503 || status === 504) return status;
  if (status >= 500) return 502;
  // 400/422 是请求方问题（请求参数/模型/端点配置错误），统一归一为 422，
  // 绝不伪装成「后端掉线」或笼统上游失败（原始 upstreamStatus 仍单独透传供诊断）。
  // 401/402/403/404/429 保留自身语义（认证/付费/权限/不存在/限流），由 code 与 retryable 区分。
  if (status === 400 || status === 422) return 422;
  return status;
}

/** 非 2xx 的诊断 message：请求方问题（400/422）给可行动文案，不再笼统「AI 服务请求失败」。 */
function upstreamRequestFailureMessage(status: number): string {
  if (status === 400 || status === 422) return `AI 服务拒绝了请求（HTTP ${status}）：请求参数/模型/端点配置有误，请检查 AI 设置。`;
  return `AI 服务请求失败（HTTP ${status}）`;
}

function upstreamErrorCode(status: number): string {
  if (status === 503) return 'UPSTREAM_UNAVAILABLE';
  if (status === 504) return 'UPSTREAM_TIMEOUT';
  if (status >= 500) return 'UPSTREAM_INVALID_RESPONSE';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 402) return 'PAYMENT_REQUIRED';
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  return 'UPSTREAM_REQUEST_ERROR';
}

function logRequestError(config: AiConfig, request: AiRequest, endpoint: string, startedAt: number, error: unknown, timedOut: boolean, externallyAborted: boolean, httpStatus?: number) {
  logDiagnostic({
    purpose: request.purpose,
    url: diagnosticUrl(endpoint),
    model: config.model,
    durationMs: Date.now() - startedAt,
    httpStatus,
    errorClass: errorClassFor(error, timedOut, httpStatus, externallyAborted),
    message: diagnosticMessage(error),
  });
}

/**
 * 统一 AI 调用入口
 */
function reasoningPayload(config: AiConfig, request: AiRequest): Record<string, unknown> {
  if (request.thinkingLevelSource !== undefined && request.thinkingLevelSource !== 'explicit') return {};
  if (request.thinkingLevel === undefined && request.thinkingLevelSource !== 'explicit') return {};
  const capability = request.reasoningCapability ?? resolveReasoningCapability(config.model, config.profileId);
  const level = request.thinkingLevel;
  const mapped = level === undefined ? undefined : capability.wireMapping[level];
  // 未知/显式非推理的 off-only fallback 是已准入的无操作关闭，不发明 wire 参数。
  // 有真实 off 映射仍必须发送；任何非 off 或不在 supported 的输入继续 fail-closed。
  if (level === 'off' && capability.supported.includes('off') && typeof mapped !== 'string') return {};
  if (level === undefined || !capability.supported.includes(level) || typeof mapped !== 'string') {
    throw new AiClientError(`模型 ${config.model} 不支持显式推理档位 ${String(level)}`, 409, { code: 'AI_THINKING_LEVEL_UNSUPPORTED', model: config.model });
  }
  if (config.protocol === 'responses') return { reasoning: { effort: mapped } };
  const payload = { reasoning_effort: mapped };
  // Reuse the already verified Pi native mapping; do not maintain a second GLM/MiMo contract.
  return applyNativeReasoningWireFix({ modelId: config.model, thinkingLevel: level, thinkingLevelSource: 'explicit', thinkingLevelMap: capability.wireMapping, modelReasoning: true }, payload) ?? payload;
}

export async function callAi(config: AiConfig, request: AiRequest): Promise<AiResponse> {
  if (isRetiredAiModel(config.model)) throw new AiClientError('该模型已退役，请选择其他模型', 409, { code: 'AI_MODEL_NOT_AVAILABLE', model: config.model });
  // Validate before opening any transport (all stream/tool/non-stream paths share this boundary).
  reasoningPayload(config, request);
  // 诚实区分「不支持」vs「静默映射」：Anthropic 原生 Messages（/v1/messages）不是本应用
  // 实现的 wire（含其 thinking 输出），绝不能把它静默映射成 OpenAI responses / chat-completions
  // 请求发出。命中即抛明确 unsupported（不发任何上游请求）。
  if (isAnthropicMessagesEndpoint(config.url)) {
    throw new AiClientError(
      '不支持 Anthropic Messages 协议（/v1/messages）及其 thinking 输出：无法用当前 openai-completions/openai-responses 通话。请改用 OpenAI 兼容的 /v1/responses 或 /v1/chat/completions 地址。',
      422
    );
  }
  if (config.protocol === 'responses') {
    return callResponses(config, request);
  }
  return callChatCompletions(config, request);
}

/**
 * tool_calls 运行时校验与归一化：
 * - 不是数组（畸形字段/字符串/对象）→ 忽略，视为无 toolCalls；
 * - 是数组 → 逐条归一化为 {id, type:'function', function:{name, arguments}}，
 *   字段缺失或类型不对的置空字符串但不丢弃条目——每个 tool_call_id 都必须能得到 tool result，
 *   否则部分供应商会因 tool 消息数量与 tool_calls 不匹配而返回 400。
 */
function normalizeToolCalls(value: unknown): ToolCallRaw[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const fn = (record.function ?? {}) as Record<string, unknown>;
    return {
      id: typeof record.id === 'string' ? record.id : '',
      type: 'function' as const,
      function: {
        name: typeof fn.name === 'string' ? fn.name : '',
        arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
      },
    };
  });
}

async function readStreamChunk(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AiClientError('UPSTREAM_TIMEOUT', 504, { code: 'UPSTREAM_TIMEOUT' })), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function consumeChatCompletionsStream(response: Response, request: AiRequest, context: { endpoint: string; startedAt: number; httpStatus: number; model: string; idleTimeout: number }): Promise<AiResponse> {
  const reader = response.body?.getReader?.();
  if (!reader) throw new AiClientError('AI 服务流式响应不可读', 502, { code: 'UPSTREAM_ERROR', upstreamStatus: context.httpStatus });
  const streamed = { text: '', reasoning: '', finishReason: null as string | null, terminal: false, sawFinishReason: false, reasoningActive: false, textActive: false, usage: undefined as { promptTokens: number; completionTokens: number } | undefined };
  const emit = request.onEvent!;
  const handle = (block: string) => {
    const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return;
    if (data === '[DONE]') { streamed.terminal = streamed.sawFinishReason; return; }
    let payload: any;
    try { payload = JSON.parse(data); } catch { return; }
    request.onTrace?.('provider', payload?.choices?.[0]?.object || payload?.object || 'chat.completion.chunk');
    const choice = payload?.choices?.[0];
    const delta = choice?.delta ?? {};
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : typeof delta.reasoning_text === 'string' ? delta.reasoning_text : '';
    const text = typeof delta.content === 'string' ? delta.content : '';
    if (reasoning) {
      streamed.reasoning += reasoning;
      if (!streamed.reasoningActive) emit({ type: 'reasoning_start' });
      streamed.reasoningActive = true;
      emit({ type: 'reasoning_delta', delta: reasoning });
    }
    if (text) {
      if (streamed.reasoningActive) { streamed.reasoningActive = false; emit({ type: 'reasoning_end' }); }
      if (!streamed.textActive) { streamed.textActive = true; emit({ type: 'text_start' }); }
      streamed.text += text;
      emit({ type: 'text_delta', delta: text });
    }
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
      streamed.finishReason = choice.finish_reason;
      streamed.sawFinishReason = true;
      streamed.terminal = true;
    }
    if (payload?.usage && typeof payload.usage === 'object') {
      // provider 真实 usage chunk（流式终点帧）：归一化透传，与非流式契约一致，绝不估算
      const usage = payload.usage as { prompt_tokens?: unknown; completion_tokens?: unknown };
      streamed.usage = { promptTokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0, completionTokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0 };
      request.onTrace?.('adapter', 'usage', { status: 'received' });
    }
  };
  const decoder = new TextDecoder();
  let buffer = '';
  // 错误中途掐断（idle timeout / 连接 reset）也要先补发 reasoning_end/text_end 再抛：
  // 与 Pi 路径（runtime.ts M3 补发）同语义，前端计时器才能冻结；finally 保证两条路径都收尾。
  try {
    for (;;) {
      const { done, value } = await readStreamChunk(reader, context.idleTimeout);
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      let index;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, index); buffer = buffer.slice(index + 2); handle(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handle(buffer);
  } finally {
    if (streamed.reasoningActive) { streamed.reasoningActive = false; emit({ type: 'reasoning_end' }); }
    if (streamed.text) emit({ type: 'text_end' });
  }
  if (!streamed.terminal) throw new AiClientError('STREAM_CLOSED_WITHOUT_TERMINAL', 502, { code: 'STREAM_CLOSED_WITHOUT_TERMINAL', upstreamStatus: context.httpStatus });
  if (!streamed.text && !streamed.reasoning) throw new AiClientError('AI 服务未返回内容', 502, { code: 'EMPTY_UPSTREAM_RESPONSE', upstreamStatus: context.httpStatus });
  return {
    text: streamed.text,
    finishReason: streamed.finishReason ?? 'stop',
    ...(streamed.reasoning ? { reasoning: streamed.reasoning } : {}),
    ...(streamed.usage ? { usage: streamed.usage } : {}),
  };
}

/**
 * chat-completions 协议适配器
 */
async function callChatCompletions(config: AiConfig, request: AiRequest): Promise<AiResponse> {
  const endpoint = joinApiEndpoint(config.url, 'chat-completions');
  const controller = new AbortController();
  const timeout = request.totalTimeout ?? request.timeout ?? AI_TIMEOUTS.questionGeneration;
  const connectTimeout = request.connectTimeout ?? timeout;
  const idleTimeout = request.idleTimeout ?? timeout;
  let timedOut = false;
  let externallyAborted = false;
  let httpStatus: number | undefined;
  const connectTimer = setTimeout(() => { timedOut = true; controller.abort(); }, connectTimeout);
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  const onExternalAbort = () => { externallyAborted = true; controller.abort(request.signal?.reason); };
  request.signal?.addEventListener('abort', onExternalAbort, { once: true });
  if (request.signal?.aborted) onExternalAbort();
  const startedAt = Date.now();

  try {
    const messages: OutboundMessage[] = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    messages.push({ role: 'user', content: request.userPrompt });
    if (request.extraMessages?.length) {
      messages.push(...request.extraMessages);
    }

    const body: Record<string, unknown> = {
      model: config.model,
      ...reasoningPayload(config, request),
      messages,
      temperature: request.temperature ?? 0.2,
      ...(request.onEvent ? { stream: true } : {}),
    };

    if (request.tools?.length) {
      body.tools = request.tools;
    }

    if (request.jsonMode) {
      body.response_format = { type: 'json_object' };
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(connectTimer);
    httpStatus = response.status;

    if (!response.ok) {
      throw new AiClientError(
        upstreamRequestFailureMessage(response.status),
        upstreamStatusCode(response.status),
        { code: upstreamErrorCode(response.status), upstreamStatus: response.status, retryable: response.status === 429 || response.status >= 500, model: config.model },
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (request.onEvent && contentType.includes('text/event-stream')) {
      return await consumeChatCompletionsStream(response, request, { endpoint, startedAt, httpStatus: response.status, model: config.model, idleTimeout });
    }
    if (!contentType.includes('json')) {
      throw new AiClientError('AI 服务未返回 JSON 响应', 502);
    }

    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string; reasoning?: string; reasoning_text?: string; tool_calls?: unknown }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const message = payload.choices?.[0]?.message;
    const content = message?.content;
    const rawToolCalls = message?.tool_calls;
    const toolCalls = normalizeToolCalls(rawToolCalls);
    // 真实 reasoning 映射：与 Pi 流式路径（openai-completions 的
    // reasoning_content/reasoning/reasoning_text delta）同源，取首个非空字段。
    // 只做真实字段透传，绝不伪造。
    const reasoning =
      [message?.reasoning_content, message?.reasoning, message?.reasoning_text].find((value) => typeof value === 'string' && value.length > 0) ?? undefined;
    // content 为空但请求了工具（tool_calls 非空）属正常 tool-calls 轮，不再视为"未返回内容"；
    // tool_calls 字段存在但畸形（非数组、非空）同样按"请求了工具"放行，由上层结构化兜底而不是直接 502。
    // content 为空但 provider 返回了真实 reasoning（reasoning-only 轮）也放行：正文可为 ''，
    // reasoning 已在上方解析透传（绝不伪造），由上层决定展示/落库。
    // 三者全缺（无 content、无 tool_calls、无真实 reasoning）才维持旧行为抛 502。
    const hasMalformedToolCalls = rawToolCalls != null && !Array.isArray(rawToolCalls);
    if (!content && !toolCalls.length && !hasMalformedToolCalls && reasoning === undefined) {
      throw new AiClientError('AI 服务未返回内容', 502, { code: 'EMPTY_UPSTREAM_RESPONSE', upstreamStatus: httpStatus ?? null });
    }

    const result = {
      text: content ?? '',
      finishReason: payload.choices?.[0]?.finish_reason ?? 'stop',
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      usage: payload.usage
        ? {
            promptTokens: payload.usage.prompt_tokens ?? 0,
            completionTokens: payload.usage.completion_tokens ?? 0,
          }
        : undefined,
    };
    logDiagnostic({ purpose: request.purpose, url: diagnosticUrl(endpoint), model: config.model, durationMs: Date.now() - startedAt, httpStatus: response.status });
    return result;
  } catch (error) {
    logRequestError(config, request, endpoint, startedAt, error, timedOut, externallyAborted, httpStatus);
    throw normalizeError(error, timedOut, externallyAborted, config);
  } finally {
    clearTimeout(timer);
    clearTimeout(connectTimer);
    request.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * responses 协议适配器
 */
async function callResponses(config: AiConfig, request: AiRequest): Promise<AiResponse> {
  const endpoint = joinApiEndpoint(config.url, 'responses');
  const controller = new AbortController();
  const timeout = request.totalTimeout ?? request.timeout ?? AI_TIMEOUTS.questionGeneration;
  const connectTimeout = request.connectTimeout ?? timeout;
  const idleTimeout = request.idleTimeout ?? timeout;
  let timedOut = false;
  let externallyAborted = false;
  let httpStatus: number | undefined;
  const connectTimer = setTimeout(() => { timedOut = true; controller.abort(); }, connectTimeout);
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  const onExternalAbort = () => { externallyAborted = true; controller.abort(request.signal?.reason); };
  request.signal?.addEventListener('abort', onExternalAbort, { once: true });
  if (request.signal?.aborted) onExternalAbort();
  const startedAt = Date.now();

  try {
    // tools / extraMessages 为 chat-completions 协议专属（function calling + tool 消息回传），
    // responses 协议暂不支持工具调用，此处直接忽略这两个字段。
    const wantsStream = typeof request.onEvent === 'function';
    const body: Record<string, unknown> = {
      model: config.model,
      ...reasoningPayload(config, request),
      temperature: request.temperature ?? 0.2,
      input: request.systemPrompt ? `${request.systemPrompt}\n\n${request.userPrompt}` : request.userPrompt,
    };
    // 流式增量回调存在 → 上游 stream:true（provider 真实增量经 onEvent 即时回调）；
    // 上游不支持流式而返回 JSON 时按非流式解析（不回调任何事件，行为与不请求流式一致）。
    if (wantsStream) body.stream = true;

    // responses 不支持 response_format，通过 prompt 引导
    // jsonMode 在调用层通过 prompt 明确要求

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(connectTimer);
    httpStatus = response.status;

    if (!response.ok) {
      throw new AiClientError(
        upstreamRequestFailureMessage(response.status),
        upstreamStatusCode(response.status),
        { code: upstreamErrorCode(response.status), upstreamStatus: response.status, retryable: response.status === 429 || response.status >= 500, model: config.model },
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (wantsStream && contentType.includes('text/event-stream')) {
      return await consumeResponsesStream(response, request, { endpoint, startedAt, httpStatus: response.status, model: config.model, idleTimeout });
    }
    if (!contentType.includes('json')) {
      throw new AiClientError('AI 服务未返回 JSON 响应', 502);
    }

    const payload = (await response.json()) as ResponsesPayload;
    const parsed = parseResponsesPayload(payload);

    // 无正文且无真实 reasoning 才维持旧行为抛 502。
    if (!parsed.text && parsed.reasoning === undefined) {
      throw new AiClientError('AI 服务未返回内容', 502, { code: 'EMPTY_UPSTREAM_RESPONSE', upstreamStatus: httpStatus ?? null });
    }

    logDiagnostic({ purpose: request.purpose, url: diagnosticUrl(endpoint), model: config.model, durationMs: Date.now() - startedAt, httpStatus: response.status });
    return {
      text: parsed.text,
      finishReason: payload.stop_reason ?? payload.status ?? 'stop',
      ...(parsed.reasoning !== undefined ? { reasoning: parsed.reasoning } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
  } catch (error) {
    logRequestError(config, request, endpoint, startedAt, error, timedOut, externallyAborted, httpStatus);
    throw normalizeError(error, timedOut, externallyAborted, config);
  } finally {
    clearTimeout(timer);
    clearTimeout(connectTimer);
    request.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/** responses 协议（流式与非流式同构）响应载荷 */
type ResponsesPayload = {
  output_text?: string;
  stop_reason?: string;
  status?: string;
  error?: { code?: string; message?: string; type?: string; param?: unknown };
  output?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
    summary?: Array<{ type?: string; text?: string }>;
  }>;
  usage?: { input_tokens?: number; output_tokens?: number };
};

/**
 * responses 终态失败归一化：status=failed|incomplete、stop_reason=content_filter|refusal
 * 一律视为失败并返回可抛错误，健康载荷返回 null。
 * 错误 message 只进入 server 侧诊断日志（service.describeUpstreamError），用户可见 message
 * 由 service 层按 status/code 归一化为具体安全文案，绝不透传 raw body。
 */
function responsesTerminalFailure(payload: ResponsesPayload): AiClientError | null {
  const status = payload.status;
  if (status === 'failed' || status === 'incomplete') {
    const code = typeof payload.error?.code === 'string' && payload.error.code ? payload.error.code : undefined;
    return new AiClientError(`AI 上游响应未正常完成（status: ${status}${code ? `, code: ${code}` : ''}）`, 502);
  }
  const stopReason = payload.stop_reason;
  if (stopReason === 'content_filter' || stopReason === 'refusal') {
    return new AiClientError(`AI 上游内容被拦截（stop_reason: ${stopReason}）`, 502);
  }
  return null;
}

/** responses SSE 单帧失败信号：data.type=error|response.failed 或任何携带 failed|incomplete 终态的 response 对象。 */
function responsesFrameFailure(payload: unknown): AiClientError | null {
  if (payload == null || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  // created / in_progress / completed / failed 等帧都可能夹带 response 对象：只认失败/未完成终态，绝不误伤 in_progress
  if (record.response != null && typeof record.response === 'object') {
    const terminal = responsesTerminalFailure(record.response as ResponsesPayload);
    if (terminal) return terminal;
  }
  if (record.type === 'error' || record.type === 'response.failed') {
    return new AiClientError('AI 上游流式响应返回 error 事件', 502);
  }
  return null;
}

/** responses 载荷解析（流式与非流式共用同一映射，保证两条路径返回契约逐字一致）。
 *  入口先做终态健康校验：status=failed|incomplete / stop_reason=content_filter|refusal 直接抛错，
 *  绝不把半截内容当成功返回。 */
function parseResponsesPayload(payload: ResponsesPayload): {
  text: string;
  reasoning?: string;
  usage?: { promptTokens: number; completionTokens: number };
} {
  const failure = responsesTerminalFailure(payload);
  if (failure) throw failure;
  const nested = (payload.output || [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => (item.content || []).filter((part) => part.type === 'output_text').map((part) => part.text || '').filter(Boolean))
    .join('');
  const content = (typeof payload.output_text === 'string' && payload.output_text.trim() ? payload.output_text : nested);

  // 真实 reasoning 映射（与 Pi 流式 responses 路径同源，见 openai-responses-shared.js：
  // response.reasoning_text.delta / reasoning item content/summary）。只透传 provider
  // 真实返回的 reasoning 文本，绝不伪造。
  // 必须先于空正文检查解析：真实 reasoning-only 响应（output 仅 reasoning item、
  // 无任何 output_text）不是"未返回内容"——正文可为 ''，reasoning 照常透传。
  const reasoningParts: string[] = [];
  for (const item of payload.output ?? []) {
    if (item.type !== 'reasoning') continue;
    for (const part of [...(item.content ?? []), ...(item.summary ?? [])]) {
      const text = typeof part.text === 'string' ? part.text.trim() : '';
      if (text.length > 0) reasoningParts.push(text);
    }
  }
  const reasoning = reasoningParts.length > 0 ? reasoningParts.join('\n') : undefined;

  return {
    text: content,
    ...(reasoning !== undefined ? { reasoning } : {}),
    usage: payload.usage
      ? {
          promptTokens: payload.usage.input_tokens ?? 0,
          completionTokens: payload.usage.output_tokens ?? 0,
        }
      : undefined,
  };
}

/**
 * responses 协议上游 SSE 消费（仅 stream:true 分支调用）。
 *
 * 事件映射（只映射 provider 真实增量，其余上游事件一律忽略）：
 * - response.reasoning_text.delta / response.reasoning_summary_text.delta → reasoning_delta
 * - response.reasoning_text.done / response.reasoning_summary_text.done   → reasoning_end（本 thinking block 结束）
 * - response.output_text.delta                                            → text_delta
 * - response.completed                                                    → 权威收尾载荷（与非流式 JSON 同构，复用同一解析）
 *
 * 失败终态归一化（provider 中途失败掐断时绝不当成功返回）：
 * - error 事件 / data.type=error|response.failed / response.status=failed|incomplete → 立即抛 AiClientError
 *   （用户可见 message 由 service 层归一化，不泄漏 raw body / API key）；
 * - 已经回调出去的真实增量不回滚（它们是 provider 真实输出），但整体结果按失败结束，service 层不落库。
 *
 * 收尾语义：优先用 response.completed 的权威 output/usage 组装 AiResponse（与非流式契约一致）；
 * 没有 completed 帧即视为协议错误 STREAM_CLOSED_WITHOUT_TERMINAL，绝不把本流增量伪装成最终响应。reasoning block
 * 若只有增量而无 done（上游异常掐断），循环结束后补发一次 reasoning_end，前端计时才能冻结。
 */
async function consumeResponsesStream(
  response: Response,
  request: AiRequest,
  context: { endpoint: string; startedAt: number; httpStatus: number; model: string; idleTimeout: number },
): Promise<AiResponse> {
  const onEvent = request.onEvent;
  if (!onEvent) throw new AiClientError('流式回调缺失', 502);
  const reader = response.body?.getReader?.();
  if (!reader) throw new AiClientError('AI 服务流式响应不可读', 502);

  // 属性 holder：回调内赋值，闭包外读取（避免 TS 对 let 跨闭包收尾的窄化误判）
  const state = {
    completed: null as ResponsesPayload | null,
    streamedText: '',
    streamedReasoning: '',
    reasoningActive: false, // 已见 reasoning 增量且本 block 尚未收到 done
  };

  const handleFrame = (block: string) => {
    let name = 'message';
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      if (rawLine === '' || rawLine.charAt(0) === ':') continue; // 空行 / 注释 keep-alive
      const colon = rawLine.indexOf(':');
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      const value = colon === -1 ? '' : rawLine.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') name = value || 'message';
      else if (field === 'data') dataLines.push(value);
    }
    // 显式 error 事件：provider 已声明失败（无 data / 非 JSON data 同样失败，绝不静默吞掉）
    if (name === 'error') throw new AiClientError('AI 上游流式响应返回 error 事件', 502);
    if (dataLines.length === 0) return;
    let payload: unknown = null;
    try {
      payload = JSON.parse(dataLines.join('\n'));
    } catch {
      return; // 非 JSON data 帧：忽略，等待后续帧
    }
    // 失败终态归一化：data.type=error|response.failed / response.status=failed|incomplete → 抛错，不得当成功
    const failure = responsesFrameFailure(payload);
    if (failure) throw failure;
    const frame = (payload ?? {}) as { delta?: unknown; response?: ResponsesPayload };
    const delta = typeof frame?.delta === 'string' ? frame.delta : '';
    switch (name) {
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta': {
        if (!delta) return;
        if (!state.reasoningActive) onEvent({ type: 'reasoning_start' });
        state.streamedReasoning += delta;
        state.reasoningActive = true;
        onEvent({ type: 'reasoning_delta', delta });
        return;
      }
      case 'response.reasoning_text.done':
      case 'response.reasoning_summary_text.done': {
        // 每个 thinking block 结束一次；连续 done / 无增量的 done 不重复发（前端按 block 累计时长）
        if (state.reasoningActive) {
          state.reasoningActive = false;
          onEvent({ type: 'reasoning_end' });
        }
        return;
      }
      case 'response.output_text.delta': {
        if (!delta) return;
        if (!state.streamedText) onEvent({ type: 'text_start' });
        state.streamedText += delta;
        onEvent({ type: 'text_delta', delta });
        return;
      }
      case 'response.completed': {
        state.completed = frame?.response ?? null;
        return;
      }
      default:
        return; // created / in_progress / item.* / output_item.done 等不进回调
    }
  };

  const decoder = new TextDecoder();
  let buffer = '';
  // 错误中途掐断（error 帧 / idle timeout / 连接 reset）也要先补发 reasoning_end/text_end 再抛：
  // 已回调出去的真实增量不回滚，但事件流必须让前端计时器冻结（与 Pi 路径 M3 补发同语义）。
  try {
    for (;;) {
      const { done, value } = await readStreamChunk(reader, context.idleTimeout);
      if (done) break;
      // 行尾统一（CRLF/裸 \r → \n），帧以 \n\n 分隔；跨 chunk 截断由缓冲处理
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      let index;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleFrame(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleFrame(buffer); // 协议上不应出现的无 \n\n 残余块：消费掉避免丢尾部事件
  } finally {
    if (state.reasoningActive) onEvent({ type: 'reasoning_end' }); // 兜底：有增量无 done（上游异常收尾）也补发 end
    if (state.streamedText) onEvent({ type: 'text_end' });
  }

  const completed = state.completed;
  if (!completed) {
    throw new AiClientError('STREAM_CLOSED_WITHOUT_TERMINAL', 502, { code: 'STREAM_CLOSED_WITHOUT_TERMINAL', upstreamStatus: context.httpStatus });
  }
  const parsed = parseResponsesPayload(completed);
  // 正文/推理以 completed 权威载荷为准；载荷缺失或为空时保持 reasoning-only 响应语义
  const text = parsed.text;
  const reasoning = parsed.reasoning;

  if (!text && reasoning === undefined) {
    throw new AiClientError('AI 服务未返回内容', 502, { code: 'EMPTY_UPSTREAM_RESPONSE', upstreamStatus: context.httpStatus });
  }

  logDiagnostic({ purpose: request.purpose, url: diagnosticUrl(context.endpoint), model: context.model, durationMs: Date.now() - context.startedAt, httpStatus: context.httpStatus });
  return {
    text,
    finishReason: completed?.stop_reason ?? completed?.status ?? 'stop',
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(parsed?.usage ? { usage: parsed.usage } : {}),
  };
}
