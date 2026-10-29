export type AiProtocol = 'responses' | 'chat-completions' | 'dsh';

export interface LearningModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface LearningAiRequest {
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  /** Standalone composition may request the transport's JSON mode. */
  jsonMode?: boolean;
  timeout?: number;
  signal?: AbortSignal;
  kind?: 'objective' | 'generation' | 'knowledge';
}

export interface LearningAiResponse {
  content: string;
  protocol: AiProtocol;
  selection?: LearningModelSelection;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface StructuredAiRequest<T> extends LearningAiRequest {
  schema: { parse: (data: unknown) => T };
}

export interface LearningAiClient {
  call: (request: LearningAiRequest) => Promise<LearningAiResponse>;
  generateStructured: <T>(request: StructuredAiRequest<T>) => Promise<T>;
  /** Optional non-sensitive model label for persisted audit fields. */
  readonly modelName?: string | null;
}

/**
 * Composition supplies the transport. Shared learning code never builds a
 * client, so a host that already owns a model transport (DSH) can hand its own
 * client in, and the standalone app keeps its HTTP composition unchanged.
 */
export type LearningAiClientSeam = {
  resolveTemporary: (temporary: { url: string; model: string; protocol?: 'chat-completions' | 'responses' }) => Promise<LearningAiClient>;
  resolveRuntime: () => Promise<LearningAiClient | null>;
};

const errors = {
  AI_NOTICE_REQUIRED: ['请先确认 AI 数据外发告知，再使用 AI 功能。', 409, 'waiting_disclosure'],
  AI_NOTICE_UNAVAILABLE: ['暂时无法保存 AI 告知确认，请稍后重试。', 503, 'configuration_required'],
  AI_SERVICE_UNAVAILABLE: ['宿主 AI 服务暂不可用，书架和导入仍可使用。', 503, 'waiting_model'],
  AI_MODEL_MISSING: ['请在 DSH 中选择默认模型，再重试。', 503, 'waiting_model'],
  AI_CREDENTIAL_MISSING: ['所选模型缺少凭据，请在 DSH 中配置后重试。', 503, 'configuration_required'],
  AI_AUTH_FAILED: ['模型服务未接受凭据，请在 DSH 中检查授权后重试。', 503, 'configuration_required'],
  AI_RATE_LIMITED: ['模型服务暂时限流，请稍后重试。', 503, 'retryable'],
  AI_REQUEST_REJECTED: ['模型服务拒绝了请求，请检查 DSH 模型配置后重试。', 422, 'configuration_required'],
  AI_NETWORK_ERROR: ['暂时无法连接模型服务，请稍后重试。', 502, 'retryable'],
  AI_TIMEOUT: ['模型响应超时，请稍后重试。', 504, 'retryable'],
  AI_CANCELLED: ['AI 请求已取消，可重新发起。', 409, 'cancelled'],
  AI_STOPPED: ['书见正在停止，AI 请求已取消。', 503, 'stopped'],
  AI_TRUNCATED: ['模型输出被截断，本次结果未采用，请重试。', 502, 'retryable'],
  AI_INVALID_JSON: ['模型没有返回有效 JSON，本次结果未采用，请重试。', 502, 'retryable'],
  AI_SCHEMA_INVALID: ['模型返回的数据格式不符合要求，本次结果未采用，请重试。', 502, 'retryable'],
  AI_EMPTY_RESPONSE: ['模型没有返回正文，请重试。', 502, 'retryable'],
  AI_INCOMPLETE_RESPONSE: ['模型响应未正常结束，本次结果未采用，请重试。', 502, 'retryable'],
  AI_UNEXPECTED_RESPONSE: ['模型返回了不支持的响应，本次结果未采用，请重试。', 502, 'retryable'],
  AI_UPSTREAM_ERROR: ['模型服务暂时不可用，请稍后重试。', 502, 'retryable'],
} as const;

export type LearningAiErrorCode = keyof typeof errors;

/** Provider messages may contain book text or credentials; only fixed messages cross this boundary. */
export class LearningAiError extends Error {
  readonly statusCode: number;
  readonly state: string;

  constructor(readonly code: LearningAiErrorCode) {
    const [message, status, state] = errors[code];
    super(message);
    this.name = 'LearningAiError';
    this.statusCode = status;
    this.state = state;
  }
}

/** Accept the same Markdown JSON fences as the standalone learning system. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const jsonMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  return JSON.parse(jsonMatch ? jsonMatch[1] : trimmed);
}

export function parseStructured<T>(content: string, schema: StructuredAiRequest<T>['schema']): T {
  let parsed: unknown;
  try { parsed = extractJson(content); } catch { throw new LearningAiError('AI_INVALID_JSON'); }
  try { return schema.parse(parsed); } catch { throw new LearningAiError('AI_SCHEMA_INVALID'); }
}

/** Composition must supply a transport; shared learning code never discovers credentials. */
export function createLearningAiClient(call: LearningAiClient['call'], modelName?: string | null): LearningAiClient {
  return {
    call,
    modelName: modelName ?? null,
    async generateStructured<T>(request: StructuredAiRequest<T>): Promise<T> {
      const { schema, ...input } = request;
      const response = await call({ ...input, jsonMode: true });
      return parseStructured(response.content, schema);
    },
  };
}
