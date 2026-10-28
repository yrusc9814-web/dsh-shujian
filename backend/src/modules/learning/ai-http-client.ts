import { isAnthropicMessagesEndpoint, joinApiEndpoint } from '../credentials/endpoint.js';
import { LearningRequestError } from './errors.js';
import type { ResolvedAiConfig } from './schema.js';
import { extractJson } from './ai-client.js';
export { extractJson } from './ai-client.js';

export type AiProtocol = 'responses' | 'chat-completions';
export interface AiRequest {
  config: ResolvedAiConfig;
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  jsonMode?: boolean;
  timeout?: number;
}
export interface AiResponse { content: string; protocol: AiProtocol }

/** Standalone composition only; the DSH host supplies its own LearningAiClient. */
export function detectProtocol(config: ResolvedAiConfig): AiProtocol {
  if ('protocol' in config && config.protocol) return config.protocol as AiProtocol;
  return config.url.toLowerCase().includes('/responses') ? 'responses' : 'chat-completions';
}

function extractResponsesText(payload: {
  output_text?: string;
  output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
}): string {
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) return payload.output_text;
  return (payload.output || []).filter((item) => item.type === 'message')
    .flatMap((item) => (item.content || []).filter((part) => part.type === 'output_text').map((part) => part.text || '').filter(Boolean)).join('');
}

async function requestHttp(request: AiRequest, protocol: AiProtocol, signal: AbortSignal): Promise<string> {
  const { config, prompt, systemPrompt, temperature = 0.2, jsonMode = false } = request;
  const messages = [
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    { role: 'user', content: prompt },
  ];
  const body = protocol === 'responses'
    ? { model: config.model, temperature, input: systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt }
    : { model: config.model, temperature, messages, ...(jsonMode ? { response_format: { type: 'json_object' } } : {}) };
  const label = protocol === 'responses' ? 'Responses' : 'Chat Completions';
  const response = await fetch(joinApiEndpoint(config.url, protocol === 'responses' ? 'responses' : 'chat-completions'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${config.apiKey}` },
    body: JSON.stringify(body), signal,
  });
  if (!response.ok) {
    if (response.status === 400 || response.status === 422) throw new LearningRequestError(
      `AI 服务拒绝了请求（HTTP ${response.status}）：请求参数/模型/端点配置有误，请检查 AI 设置。`, 422);
    throw new LearningRequestError(`AI ${label} API 请求失败（HTTP ${response.status}）`, 502);
  }
  if (!(response.headers.get('content-type') ?? '').includes('json')) throw new LearningRequestError(`AI ${label} API 未返回 JSON 响应`, 502);
  const payload = await response.json() as Parameters<typeof extractResponsesText>[0] & { choices?: Array<{ message?: { content?: string } }> };
  const content = protocol === 'responses' ? extractResponsesText(payload) : payload.choices?.[0]?.message?.content;
  if (!content) throw new LearningRequestError(`AI ${label} API 未返回内容`, 502);
  return content;
}

export async function callAi(request: AiRequest): Promise<AiResponse> {
  if (isAnthropicMessagesEndpoint(request.config.url)) throw new LearningRequestError(
    '不支持 Anthropic Messages 协议（/v1/messages）及其 thinking 输出：无法用当前 openai-completions/openai-responses 通话。请改用 OpenAI 兼容的 /v1/responses 或 /v1/chat/completions 地址。', 422);
  const protocol = detectProtocol(request.config);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeout ?? 45_000);
  try {
    return { content: await requestHttp(request, protocol, controller.signal), protocol };
  } catch (error) {
    if (error instanceof LearningRequestError) throw error;
    if (error instanceof Error && (error.name === 'AbortError' || error.message.includes('aborted'))) throw new LearningRequestError('AI 服务响应超时', 504);
    throw new LearningRequestError('AI 服务暂时不可用', 502);
  } finally { clearTimeout(timer); }
}

export interface GenerateStructuredRequest<T = unknown> {
  config: ResolvedAiConfig;
  prompt: string;
  systemPrompt?: string;
  schema?: { parse: (data: unknown) => T; description?: string };
  temperature?: number;
  timeout?: number;
}

export async function generateStructured<T = unknown>(request: GenerateStructuredRequest<T>): Promise<T> {
  const response = await callAi({ ...request, jsonMode: true });
  let parsed: unknown;
  try { parsed = extractJson(response.content); } catch {
    throw new LearningRequestError('AI 返回无效 JSON', 502);
  }
  if (!request.schema) return parsed as T;
  try { return request.schema.parse(parsed); } catch {
    throw new LearningRequestError('AI 返回数据不符合 schema', 502);
  }
}
