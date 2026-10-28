import { isAnthropicMessagesEndpoint, joinApiEndpoint } from './endpoint.js';

/**
 * 共享 Provider 连接 Probe 能力（B-1「测试连接」抽取；唯一 ownership：credentials 模块）。
 *
 * 职责边界：
 * - legacy /v1/credentials/test 与新 Profile connection-test 都只经本模块发起上游 Probe，
 *   禁止两套 probe 实现漂移。
 * - probe 是纯读操作：只发一次上游请求并校验响应形状，绝不写任何持久状态、绝不回传
 *   upstream 原始 body、绝不在 message/log 中包含 API Key。
 * - 上游异常安全归一化：网络层/DNS/连接错误与 HTTP 状态码都不是 Secret，可作为用户级
 *   message；响应 body 不可透传（可能含内部细节）。
 *
 * 三种 probe 的验证边界（必须向用户如实区分，不得虚假宣称）：
 * - probeChatCompletions / probeResponses（legacy）：带 model 的真实 1-token 生成请求，
 *   验证 URL 可达 + Key 鉴权 + 协议 wire（chat-completions / responses）+ 响应形状。
 *   legacy 响应合同冻结为 { ok, message }（credentials-api 等回归逐字段断言），实现保持原样；
 *   分类化的等价能力见 probeGeneration（新端点用，不回改 legacy 路径）。
 * - probeModelsConnectivity（新 connection-test）：GET /models 鉴权探测（与
 *   /v1/credentials/models、defaultModelCatalogFetcher 同一已验证方法）。验证 URL 可达 +
 *   Key 鉴权 + Provider 正常返回 OpenAI 兼容模型列表；【不能】验证任何具体模型能否通过
 *   chat-completions / responses 生成，apiType 仅做请求字段校验，不被本 probe 验证。
 * - probeGeneration（新 generation-test）：带 model 的真实 1-token 生成请求，验证边界与
 *   legacy 两个 probe 相同（URL + Key + wire + 响应形状），但结果按稳定错误类别分类，
 *   供 B-1「保存前深验证」使用。
 */

export type ResolvedAi = { url: string; model: string; apiKey: string };

function probeRequestError(message: string, statusCode: number) {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

export type ApiTypeWire = 'chat-completions' | 'responses';

/**
 * 诚实区分「不支持」vs「静默映射」（与 ai/client、ai-assistant/service 同口径）：
 * Anthropic 原生 Messages（/v1/messages，或裸 anthropic.com 根地址）不是本端实现的 wire，
 * 绝不能把它静默映射成 openai responses / chat-completions 请求发出——否则会拼出
 * /v1/messages/responses、/v1/messages/chat/completions 这类错误 endpoint。
 * 命中即 422 fail-fast（不发起任何上游 fetch）；已带 OpenAI 兼容路径
 * （/responses、/chat/completions）的 Anthropic 端点 / 网关由 helper 语义放行。
 */
export function rejectAnthropicMessages(apiUrl: string) {
  if (isAnthropicMessagesEndpoint(apiUrl)) {
    throw probeRequestError('不支持 Anthropic Messages 协议（/v1/messages）及其 thinking 输出：无法用当前 openai-completions/openai-responses 通话。请改用 OpenAI 兼容的 /v1/responses 或 /v1/chat/completions 接口地址。', 422);
  }
}

export async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = 45000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export type TestProbeResult = { ok: boolean; message: string };

function upstreamTestErrorMessage(error: unknown) {
  if (error instanceof Error && error.name === 'AbortError') return '请求超时';
  return '无法连接模型服务，请检查 API 地址与网络';
}

/**
 * 连接测试（legacy /v1/credentials/test）：按协议构造真实请求并做真实响应校验。
 * 只校验真实协议响应结构（不伪造任何 reasoning / 产品逻辑）：
 * 上游非 2xx、网络错误、以及 2xx 但响应体不是对应协议形状都视为连接失败，
 * 返回 `{ ok, message }` 交给前端展示。
 */
export async function probeChatCompletions(resolved: ResolvedAi): Promise<TestProbeResult> {
  const endpoint = joinApiEndpoint(resolved.url, 'chat-completions');
  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resolved.apiKey}` }, body: JSON.stringify({ model: resolved.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }) });
  } catch (error) {
    return { ok: false, message: upstreamTestErrorMessage(error) };
  }
  const payload = await response.json().catch(() => null) as { choices?: unknown } | null;
  if (!response.ok) return { ok: false, message: `连接失败（HTTP ${response.status}）` };
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    return { ok: false, message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址' };
  }
  return { ok: true, message: '连接成功' };
}

export async function probeResponses(resolved: ResolvedAi): Promise<TestProbeResult> {
  const endpoint = joinApiEndpoint(resolved.url, 'responses');
  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resolved.apiKey}` }, body: JSON.stringify({ model: resolved.model, input: [{ role: 'user', content: 'ping' }], max_output_tokens: 1 }) });
  } catch (error) {
    return { ok: false, message: upstreamTestErrorMessage(error) };
  }
  const payload = await response.json().catch(() => null) as { id?: unknown; status?: unknown; output?: unknown } | null;
  if (!response.ok) return { ok: false, message: `连接失败（HTTP ${response.status}）` };
  // 真实 Responses 响应一定带 status / output / id（object: response），据此识别协议形状。
  const looksLikeResponse = !!payload && typeof payload === 'object' && (typeof payload.status === 'string' || Array.isArray(payload.output) || typeof payload.id === 'string');
  if (!looksLikeResponse) return { ok: false, message: '响应格式不是 Responses API，请检查接口类型与 API 地址' };
  return { ok: true, message: '连接成功' };
}

// ---------------------------------------------------------------------------
// 新 connection-test（无 model 的低副作用鉴权探测）
// ---------------------------------------------------------------------------

/**
 * 稳定错误类别（仅对能可靠判断的情况分类；判断依据是 HTTP 语义与网络层异常类型，
 * 禁止对响应 body / 错误文本做脆弱字符串猜测）：
 * - CONNECTED：上游 2xx 且响应是 OpenAI 兼容模型列表形状。
 * - AUTH_FAILED：HTTP 401/403（语义级可靠）。
 * - TIMEOUT：请求超时被本地 abort（AbortError）。
 * - UNREACHABLE：网络层失败（DNS / 连接 / TLS，fetch 抛错）。
 * - UPSTREAM_ERROR：上游返回其他非 2xx（无法可靠细分时保持通用）。
 * - PROBE_FAILED：2xx 但响应不是 OpenAI 兼容模型列表形状（provider 可达但不兼容）。
 * 请求配置本身不合法（缺 URL / 缺 Key / 非法 apiType / Profile 不存在）不进入 probe，
 * 由 service/route 层按既有 error-handler 风格直接 400/404/422。
 */
export type ConnectionProbeCode = 'CONNECTED' | 'AUTH_FAILED' | 'TIMEOUT' | 'UNREACHABLE' | 'UPSTREAM_ERROR' | 'PROBE_FAILED';

export type ConnectionProbeResult = { ok: boolean; code: ConnectionProbeCode; message: string };

/** probe 输入 = 解析后的有效连接配置（含 apiType；当前 /models probe 不验证协议 wire，仅供 probe 实现知悉）。 */
export type ConnectionProbeInput = { apiUrl: string; apiKey: string; apiType: ApiTypeWire };

export type ConnectionProbe = (input: ConnectionProbeInput) => Promise<ConnectionProbeResult>;

/**
 * GET {apiUrl}/models + Bearer 鉴权探测（与 /v1/credentials/models、defaultModelCatalogFetcher
 * 同一已验证方法）：证明 URL 可达、Key 通过鉴权、Provider 正常返回 OpenAI 兼容模型列表——
 * 恰好是「测试连接 → 成功后获取模型」流程的下一步所依赖的全部能力。
 * 副作用：一次 GET、零生成成本；不校验模型列表内容（数量为 0 也算连通）。
 */
export async function probeModelsConnectivity({ apiUrl, apiKey }: ConnectionProbeInput): Promise<ConnectionProbeResult> {
  const endpoint = joinApiEndpoint(apiUrl, 'models');
  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return { ok: false, code: 'TIMEOUT', message: '请求超时' };
    return { ok: false, code: 'UNREACHABLE', message: '无法连接模型服务，请检查 API 地址与网络' };
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) return { ok: false, code: 'AUTH_FAILED', message: `鉴权失败（HTTP ${response.status}），请检查 API Key 是否正确` };
    return { ok: false, code: 'UPSTREAM_ERROR', message: `连接失败（HTTP ${response.status}）` };
  }
  const payload = await response.json().catch(() => null) as { data?: unknown } | null;
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.data)) {
    return { ok: false, code: 'PROBE_FAILED', message: '响应格式不是 OpenAI 兼容模型列表，请检查 API 地址' };
  }
  return { ok: true, code: 'CONNECTED', message: '连接成功' };
}

// ---------------------------------------------------------------------------
// 新 generation probe（带 model 的真实 1-token 生成探测；B-1「保存前深验证」）
// ---------------------------------------------------------------------------

/**
 * 稳定错误类别（与 probeModelsConnectivity 同一分类口径；判断依据是 HTTP 语义与网络层
 * 异常类型，禁止对响应 body / 错误文本做脆弱字符串猜测）：
 * - CONNECTED：上游 2xx 且响应符合对应协议（chat-completions / responses）形状。
 * - AUTH_FAILED：HTTP 401/403（语义级可靠）。
 * - TIMEOUT：请求超时被本地 abort（AbortError）。
 * - UNREACHABLE：网络层失败（DNS / 连接 / TLS，fetch 抛错）。
 * - UPSTREAM_ERROR：上游返回其他非 2xx。
 * - PROBE_FAILED：2xx 但响应不是对应协议形状（URL/Key 可用但 apiType 或模型不可用）。
 * httpStatus / wire 是内部字段：供 legacy 兼容包装重建冻结的 { ok, message } 形状；
 * 新端点的公开响应只取 { ok, code, message }，绝不外传这两个字段。
 */
export type GenerationProbeCode = 'CONNECTED' | 'AUTH_FAILED' | 'TIMEOUT' | 'UNREACHABLE' | 'UPSTREAM_ERROR' | 'PROBE_FAILED';

export type GenerationProbeResult = { ok: boolean; code: GenerationProbeCode; message: string; httpStatus?: number; wire?: ApiTypeWire };

export type GenerationProbeInput = { apiUrl: string; apiKey: string; apiType: ApiTypeWire; model: string };

export type GenerationProbe = (input: GenerationProbeInput) => Promise<GenerationProbeResult>;

function generationHttpStatusResult(status: number): GenerationProbeResult {
  if (status === 401 || status === 403) return { ok: false, code: 'AUTH_FAILED', message: `鉴权失败（HTTP ${status}），请检查 API Key 是否正确`, httpStatus: status };
  return { ok: false, code: 'UPSTREAM_ERROR', message: `连接失败（HTTP ${status}）`, httpStatus: status };
}

function generationNetworkResult(error: unknown): GenerationProbeResult {
  if (error instanceof Error && error.name === 'AbortError') return { ok: false, code: 'TIMEOUT', message: '请求超时' };
  return { ok: false, code: 'UNREACHABLE', message: '无法连接模型服务，请检查 API 地址与网络' };
}

/**
 * 真实 1-token 生成探测（请求构造与 legacy probeChatCompletions/probeResponses 同一方法：
 * POST {model, messages/input, max_tokens=1} + Bearer；只校验协议响应形状，不透传 upstream body）。
 * 与 legacy 的差异仅在结果形态：稳定错误类别 code（供新端点/前端集中映射），message 为用户级中文。
 */
export async function probeGeneration({ apiUrl, apiKey, apiType, model }: GenerationProbeInput): Promise<GenerationProbeResult> {
  if (apiType === 'responses') {
    const endpoint = joinApiEndpoint(apiUrl, 'responses');
    let response: Response;
    try {
      response = await fetchWithTimeout(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model, input: [{ role: 'user', content: 'ping' }], max_output_tokens: 1 }) });
    } catch (error) {
      return generationNetworkResult(error);
    }
    const payload = await response.json().catch(() => null) as { id?: unknown; status?: unknown; output?: unknown } | null;
    if (!response.ok) return generationHttpStatusResult(response.status);
    // 真实 Responses 响应一定带 status / output / id（object: response），据此识别协议形状。
    const looksLikeResponse = !!payload && typeof payload === 'object' && (typeof payload.status === 'string' || Array.isArray(payload.output) || typeof payload.id === 'string');
    if (!looksLikeResponse) return { ok: false, code: 'PROBE_FAILED', message: '响应格式不是 Responses API，请检查接口类型与 API 地址', wire: 'responses' };
    return { ok: true, code: 'CONNECTED', message: '连接成功' };
  }
  const endpoint = joinApiEndpoint(apiUrl, 'chat-completions');
  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }) });
  } catch (error) {
    return generationNetworkResult(error);
  }
  const payload = await response.json().catch(() => null) as { choices?: unknown } | null;
  if (!response.ok) return generationHttpStatusResult(response.status);
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.choices) || payload.choices.length === 0) {
    return { ok: false, code: 'PROBE_FAILED', message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址', wire: 'chat-completions' };
  }
  return { ok: true, code: 'CONNECTED', message: '连接成功' };
}
