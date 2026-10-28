import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CredentialStore, type CredentialApiType } from './store.js';
import { joinApiEndpoint } from './endpoint.js';
import { fetchWithTimeout, probeChatCompletions, probeResponses, rejectAnthropicMessages, type ResolvedAi } from './connection-probe.js';
import type { AiProviderProfileService } from '../ai-profiles/service.js';

const bodySchema = z.object({ enabled: z.boolean(), apiUrl: z.string().url().max(500), model: z.string().trim().min(1).max(160), apiType: z.enum(['chat-completions', 'responses']).optional(), apiKey: z.string().trim().max(2000).optional() });
const testSchema = z.object({ apiUrl: z.string().url().max(500), model: z.string().trim().min(1).max(160), apiType: z.enum(['chat-completions', 'responses']).optional(), apiKey: z.string().trim().max(2000).optional() });
const modelsSchema = z.object({ apiUrl: z.string().url().max(500), apiKey: z.string().trim().max(2000).optional() });
const chatSchema = z.object({ apiUrl: z.string().url().max(500), model: z.string().trim().min(1).max(160), apiType: z.enum(['chat-completions', 'responses']).optional(), messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().max(12000) })).min(1).max(30) });

function requestError(message: string, statusCode: number) {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

function allowedOrigin(request: { headers: Record<string, unknown> }, originAllowlist: ReadonlySet<string>) {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || !originAllowlist.has(origin)) throw requestError('不允许的网页来源', 403);
  return origin;
}

function requireJsonContentType(request: { headers: Record<string, unknown> }) {
  const contentType = request.headers['content-type'];
  const mediaType = typeof contentType === 'string' ? contentType.split(';', 1)[0].trim().toLowerCase() : '';
  if (mediaType !== 'application/json') throw requestError('请求格式无效', 400);
}

function guard(request: { headers: Record<string, unknown>; method: string }, originAllowlist: ReadonlySet<string>) {
  const origin = allowedOrigin(request, originAllowlist);
  if (request.method !== 'GET') requireJsonContentType(request);
  return origin;
}

/**
 * Phase B-1 Wave 2 — 旧 /v1/credentials* 成为 Profile Service compatibility adapter：
 *
 * - profiles（AiProviderProfileService）注入时（app.ts 在生产默认路径构造，Vault 与
 *   CredentialStore 同一凭据文件/DPAPI 派生）：GET/POST/DELETE 全部经 service（设备级写锁），
 *   不再直写 CredentialStore——旧端点不再是独立配置事实源。
 * - legacy GET 投影选择由 service 决定：default → legacy draft → 未配置，禁止 findFirst。
 * - 旧 CredentialStore 的 learning 元数据（rememberLearningAi last-known-good，仍由 v1 凭据
 *   文件承载）在 GET/DELETE 响应中按旧形状合并（仅当存在时），主体字段以 Profile service 为准，
 *   hasKey/keyTail 永远来自 Vault，绝不让完整 key 进入响应。
 * - test/models/chat 的临时参数（apiUrl/apiKey/model/apiType）只读：只经
 *   legacyResolveTemporaryKey 纯读解析，不写 Profile/catalog/pointer/catalogFetchedAt。
 * - profiles 未注入时（注入式测试环境无法安全派生共享 Vault，见 app.ts）：保持旧 store 直连。
 */
export function credentialRoutes(app: FastifyInstance, store: CredentialStore, origins: readonly string[], profiles?: AiProviderProfileService) {
  const originAllowlist = new Set(origins);
  const withAllowedOrigin = (request: { headers: Record<string, unknown>; method: string }, reply: { header: (name: string, value: string) => unknown }) => {
    const origin = guard(request, originAllowlist);
    reply.header('Access-Control-Allow-Origin', origin);
  };
  // learning 附属字段合并：仅当 v1 凭据文件存在 last-known-good learning 时附加，保持旧响应形状。
  const withLegacyLearning = async (status: Awaited<ReturnType<AiProviderProfileService['legacyGetStatus']>>) => {
    const { learning } = store.status();
    return learning ? { ...status, learning } : status;
  };
  app.get('/v1/credentials', async (request, reply) => {
    withAllowedOrigin(request, reply);
    if (!profiles) return reply.send(store.status());
    return reply.send(await withLegacyLearning(await profiles.legacyGetStatus()));
  });
  app.post('/v1/credentials', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const input = bodySchema.parse(request.body);
    if (!profiles) return reply.send(await store.save(input));
    // 旧 store.save 返回 status()（含 learning 附属字段）：adapter 保持旧响应形状。
    return reply.send(await withLegacyLearning(await profiles.legacySave(input)));
  });
  app.delete('/v1/credentials/key', async (request, reply) => {
    withAllowedOrigin(request, reply);
    if (!profiles) return reply.send(await store.removeKey());
    return reply.send(await withLegacyLearning(await profiles.legacyDeleteKey()));
  });
  app.post('/v1/credentials/chat', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const resolveStartedAt = Date.now();
    const input = chatSchema.parse(request.body);
    rejectAnthropicMessages(input.apiUrl);
    // adapter 模式：legacyResolveTemporaryKey 纯读（legacy 投影 Profile key → 'legacy' ref），
    // 不写 Profile/catalog/pointer；apiType 仍按旧合同取请求体显式值 / 缺省 chat-completions。
    let resolved: ResolvedAi | null;
    try {
      resolved = profiles
        ? await (async () => { const temporary = await profiles.legacyResolveTemporaryKey(); return temporary ? { url: input.apiUrl, model: input.model, apiKey: temporary.apiKey } : null; })()
        : store.resolve(input.apiUrl, input.model, true);
    } finally {
      console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'credentials-chat', phase: 'resolve', durationMs: Date.now() - resolveStartedAt }));
    }
    if (!resolved) throw new Error('尚未配置 API Key');
    const apiType: CredentialApiType = input.apiType ?? 'chat-completions';
    const fetchStartedAt = Date.now();
    try {
      const content = apiType === 'responses' ? await callResponses(resolved, input.messages) : await callChatCompletions(resolved, input.messages);
      console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'credentials-chat', phase: 'fetch', durationMs: Date.now() - fetchStartedAt }));
      return reply.send({ content });
    } catch (error) {
      const fetchMs = Date.now() - fetchStartedAt;
      console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'credentials-chat', phase: 'fetch', durationMs: fetchMs, errorClass: error instanceof Error && error.name === 'AbortError' ? 'timeout' : 'connect', errorMessage: error instanceof Error ? error.message : String(error) }));
      if ((error as { status?: number; statusCode?: number }).status || (error as { statusCode?: number }).statusCode) {
        const status = (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode: number }).statusCode;
        return reply.code(status).send({ error: { message: (error as Error).message } });
      }
      if (error instanceof Error && error.name === 'AbortError') return reply.code(504).send({ error: { message: '请求超时' } });
      return reply.code(502).send({ error: { message: '上游连接失败' } });
    }
  });
  app.post('/v1/credentials/models', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const input = modelsSchema.parse(request.body);
    // adapter 模式：临时/已存 key 纯读解析（临时 key → legacy 投影 Profile key → 'legacy' ref），
    // 与旧 resolve 的 key 优先级一致；不写 Profile/catalog/pointer。
    const temporary = profiles ? await profiles.legacyResolveTemporaryKey(input.apiKey) : null;
    const resolved: ResolvedAi | null = profiles
      ? (temporary ? { url: input.apiUrl, model: 'models', apiKey: temporary.apiKey } : null)
      : store.resolve(input.apiUrl, 'models', true, input.apiKey);
    if (!resolved) throw new Error('尚未配置 API Key');
    const endpoint = joinApiEndpoint(input.apiUrl, 'models');
    let response: Response;
    try {
      response = await fetchWithTimeout(endpoint, { method: 'GET', headers: { Authorization: `Bearer ${resolved.apiKey}` } });
    } catch {
      return reply.code(502).send({ error: { message: '无法连接模型服务，请检查 API 地址与网络' } });
    }
    const data = await response.json().catch(() => null) as { data?: unknown } | null;
    if (!response.ok) return reply.code(response.status).send({ error: { message: `获取模型失败（HTTP ${response.status}）` } });
    const models = Array.isArray(data?.data) ? data.data.map((item) => { if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') return (item as { id: string }).id; return String(item); }).filter(Boolean) : [];
    return reply.send({ models });
  });
  app.post('/v1/credentials/test', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const input = testSchema.parse(request.body);
    rejectAnthropicMessages(input.apiUrl);
    // 无凭据：既没有临时 key、也没有已保存 key 时不发起上游请求，直接给可读的 400。
    // adapter 模式：legacyResolveTemporaryKey 纯读（临时 key → legacy 投影 Profile key → 'legacy' ref），
    // 与旧 hasKey/resolve 的 key 优先级一致；不写 Profile/catalog/pointer。
    const temporary = profiles ? await profiles.legacyResolveTemporaryKey(input.apiKey) : null;
    if (profiles ? !temporary : !(!!input.apiKey?.trim() || store.status().hasKey)) throw requestError('尚未配置 API Key', 400);
    // 协议选择与 /v1/credentials/chat 同口径：请求体显式 apiType 优先；
    // 缺省保持既有 chat-completions 兼容，不擅自改走 saved apiType / URL 检测。
    // probe 实现已抽至共享模块 credentials/connection-probe（新 Profile connection-test 同源复用）。
    const apiType: CredentialApiType = input.apiType ?? 'chat-completions';
    const resolved: ResolvedAi | null = profiles
      ? (temporary ? { url: input.apiUrl, model: input.model, apiKey: temporary.apiKey } : null)
      : store.resolve(input.apiUrl, input.model, true, input.apiKey, apiType);
    if (!resolved) throw requestError('尚未配置 API Key', 400);
    const probe = apiType === 'responses' ? probeResponses : probeChatCompletions;
    return reply.send(await probe(resolved));
  });
}

type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

async function callChatCompletions(resolved: ResolvedAi, messages: ChatMessage[]) {
  const endpoint = joinApiEndpoint(resolved.url, 'chat-completions');
  const response = await fetchWithTimeout(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resolved.apiKey}` }, body: JSON.stringify({ model: resolved.model, messages, max_tokens: 800 }) });
  const data = await response.json().catch(() => null) as { choices?: Array<{ message?: { content?: string } }> } | null;
  if (!response.ok) { const error = new Error(`连接失败（HTTP ${response.status}）`) as Error & { status: number }; error.status = response.status; throw error; }
  return data?.choices?.[0]?.message?.content || '';
}

async function callResponses(resolved: ResolvedAi, messages: ChatMessage[]) {
  const endpoint = joinApiEndpoint(resolved.url, 'responses');
  const response = await fetchWithTimeout(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resolved.apiKey}` }, body: JSON.stringify({ model: resolved.model, input: messages.map((message) => ({ role: message.role, content: message.content })), max_output_tokens: 800 }) });
  const data = await response.json().catch(() => null) as { output?: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> } | null;
  if (!response.ok) { const error = new Error(`连接失败（HTTP ${response.status}）`) as Error & { status: number }; error.status = response.status; throw error; }
  const parts = (data?.output || []).filter((item) => item.type === 'message').flatMap((item) => (item.content || []).filter((part) => part.type === 'output_text').map((part) => part.text || '').filter(Boolean));
  return parts.join('');
}
