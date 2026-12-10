/**
 * 可选轻量 AI HTTP 客户端 — 三厂商请求适配器（VAN-232 / T-008）。
 *
 * 用途：
 * - 按 `openai_compatible` / `gemini` / `anthropic` 三种协议构造请求（URL / headers / body）；
 * - 从各厂商响应结构中安全提取回复文本；
 * - `performAiRequest` 负责传输、超时、外部取消与状态码到安全错误码的映射。
 *
 * 安全红线：
 * - Gemini 密钥只能走 `x-goog-api-key` 请求头，URL 与 body 中绝不能出现密钥或 `key=`；
 * - 缺 Key（trim 后为空）在任何 fetch 之前抛 `AiClientError('ai.key_missing')`；
 * - 任何 fetch reject（无论错误消息内容是什么）都转成静态 message 的
 *   `AiClientError('ai.network')`，绝不保留 `cause`，绝不把上游 / 请求内容拼进错误。
 *
 * 平台红线：
 * - 不触碰 `node:*`、`Buffer`、`process`、`TextDecoder`、`window`、`document`、
 *   `Headers`、`AbortController`；定时器从 `globalThis` 惰性读取（内联结构类型断言），
 *   不在模块加载时捕获，保证 `vi.useFakeTimers()` 能生效。
 */
import { AiClientError } from './types';
import type {
  AiAbortSignal,
  AiErrorCode,
  AiFetchLike,
  AiFetchResponse,
  AiProvider,
  ResolvedAiConfig,
} from './types';

/** 构造请求前的完整请求描述。 */
export interface AiHttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** 场景提示词对：系统提示 + 用户提示。 */
export interface AiPromptPair {
  readonly system: string;
  readonly user: string;
}

/** 宿主定时器句柄（平台无关：只当作不透明值使用）。 */
type HostTimeoutHandle = unknown;

/** 从 `globalThis` 惰性读取的 `setTimeout` 内联结构类型。 */
type HostSetTimeout = (handler: () => void, ms?: number) => HostTimeoutHandle;

/** 从 `globalThis` 惰性读取的 `clearTimeout` 内联结构类型。 */
type HostClearTimeout = (handle: HostTimeoutHandle) => void;

/** 全局作用域的最小结构视图（避免引用 DOM `Window` / Node `Global` 类型）。 */
type HostGlobal = {
  setTimeout?: HostSetTimeout;
  clearTimeout?: HostClearTimeout;
  fetch?: unknown;
};

/**
 * 惰性读取宿主 `setTimeout`：
 * - 每次调用时从 `globalThis` 重新读取（不在模块加载时捕获），
 *   保证 `vi.useFakeTimers()` 注入的假定时器能生效；
 * - 不存在或不是函数 → 返回 `null`（调用方转成 `ai.network`）。
 */
function readHostSetTimeout(): HostSetTimeout | null {
  const candidate = (globalThis as HostGlobal).setTimeout;
  return typeof candidate === 'function' ? candidate : null;
}

/** 惰性读取宿主 `clearTimeout`；不存在或不是函数 → 返回 `null`。 */
function readHostClearTimeout(): HostClearTimeout | null {
  const candidate = (globalThis as HostGlobal).clearTimeout;
  return typeof candidate === 'function' ? candidate : null;
}

/**
 * 惰性解析宿主 `fetch`：未注入配置时从 `globalThis` 读取；
 * 不存在或不是函数 → `null`（调用方抛 `ai.network`）。绝不引用 DOM 的 fetch 类型。
 */
export function resolveHostAiFetch(): AiFetchLike | null {
  const candidate = (globalThis as HostGlobal).fetch;
  return typeof candidate === 'function' ? (candidate as AiFetchLike) : null;
}

/* ------------------------------------------------------------------ */
/* 2.1 认证与 URL（安全红线）                                            */
/* ------------------------------------------------------------------ */

/**
 * 构造三厂商请求：
 * - openai_compatible：`POST {baseUrl}/chat/completions`，
 *   `authorization: Bearer <key>` + `content-type: application/json`；
 * - gemini：`POST {baseUrl}/models/{model}:generateContent`，
 *   密钥只放 `x-goog-api-key` 请求头，URL 与 body 绝不携带密钥；
 * - anthropic：`POST {baseUrl}/v1/messages`，
 *   `x-api-key` + `anthropic-version: 2023-06-01` + `content-type: application/json`。
 *
 * 缺 Key（trim 后为空）在任何 fetch 之前抛 `AiClientError('ai.key_missing')`；
 * provider 运行时非法（switch default）→ `AiClientError('ai.network')`。
 * header 键一律小写；`JSON.stringify` 的字面量键序固定，body 具备确定性。
 */
export function buildAiRequest(config: ResolvedAiConfig, prompt: AiPromptPair): AiHttpRequest {
  if (config.apiKey.trim().length === 0) {
    throw new AiClientError('ai.key_missing', config.provider);
  }

  switch (config.provider) {
    case 'openai_compatible': {
      return {
        url: `${config.baseUrl}/chat/completions`,
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: config.model,
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user },
          ],
          temperature: 0.4,
          response_format: { type: 'json_object' },
        }),
      };
    }
    case 'gemini': {
      return {
        url: `${config.baseUrl}/models/${encodeURIComponent(config.model)}:generateContent`,
        headers: {
          'x-goog-api-key': config.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: prompt.system }] },
          contents: [{ role: 'user', parts: [{ text: prompt.user }] }],
          generationConfig: { temperature: 0.4, responseMimeType: 'application/json' },
        }),
      };
    }
    case 'anthropic': {
      return {
        url: `${config.baseUrl}/v1/messages`,
        headers: {
          'x-api-key': config.apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: config.model,
          max_tokens: 1024,
          temperature: 0.4,
          system: prompt.system,
          messages: [{ role: 'user', content: prompt.user }],
        }),
      };
    }
    default: {
      // provider 类型上已限定，这里只兜运行时坏值。
      throw new AiClientError('ai.network', config.provider);
    }
  }
}

/* ------------------------------------------------------------------ */
/* 2.2 响应文本提取                                                     */
/* ------------------------------------------------------------------ */

/** 判断值是否为非数组的普通对象（不信任任何上游形状）。 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 判断值是否为非空（trim 后）字符串。 */
function isNonEmptyTrimmedText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 按序拼接数组元素中所有 string 类型的 `text` 字段；无可拼接内容 → `null`。 */
function joinTextParts(parts: unknown): string | null {
  if (!Array.isArray(parts)) {
    return null;
  }
  const collected: string[] = [];
  for (const part of parts) {
    if (isPlainRecord(part) && isNonEmptyTrimmedText(part.text)) {
      collected.push(part.text);
    }
  }
  const joined = collected.join('');
  return collected.length > 0 ? joined : null;
}

/**
 * 从 `JSON.parse` 后的 `unknown` 中提取回复文本（结构校验，不信任形状）：
 * - openai：`choices[0].message.content`；
 * - gemini：`candidates[0].content.parts[]` 的 string `text` 片段按序拼接；
 * - anthropic：`content[]` 中 `type === 'text'` 且 `text` 为 string 的片段拼接；
 * - 任何一层不是对象 / 数组、或结果 trim 后为空 → `null`；
 * - 非法 provider（运行时坏值）→ `null`（不抛）。
 */
export function extractAiResponseText(config: ResolvedAiConfig, payload: unknown): string | null {
  switch (config.provider) {
    case 'openai_compatible': {
      if (
        !isPlainRecord(payload) ||
        !Array.isArray(payload.choices) ||
        payload.choices.length === 0
      ) {
        return null;
      }
      const firstChoice = payload.choices[0];
      if (!isPlainRecord(firstChoice) || !isPlainRecord(firstChoice.message)) {
        return null;
      }
      return isNonEmptyTrimmedText(firstChoice.message.content)
        ? firstChoice.message.content
        : null;
    }
    case 'gemini': {
      if (
        !isPlainRecord(payload) ||
        !Array.isArray(payload.candidates) ||
        payload.candidates.length === 0
      ) {
        return null;
      }
      const firstCandidate = payload.candidates[0];
      if (!isPlainRecord(firstCandidate) || !isPlainRecord(firstCandidate.content)) {
        return null;
      }
      return joinTextParts(firstCandidate.content.parts);
    }
    case 'anthropic': {
      if (!isPlainRecord(payload) || !Array.isArray(payload.content)) {
        return null;
      }
      const collected: string[] = [];
      for (const block of payload.content) {
        if (isPlainRecord(block) && block.type === 'text' && isNonEmptyTrimmedText(block.text)) {
          collected.push(block.text);
        }
      }
      const joined = collected.join('');
      return collected.length > 0 ? joined : null;
    }
    default: {
      // 非法 provider：静默返回 null，不抛。
      return null;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 2.3 传输、超时、取消与状态码映射                                       */
/* ------------------------------------------------------------------ */

/** 状态码 → 安全错误码映射（2xx 由调用方先行放行，不会进入本函数）。 */
function mapStatusToErrorCode(status: number): AiErrorCode {
  if (status === 401 || status === 403) {
    return 'ai.auth_expired';
  }
  if (status === 429) {
    return 'ai.too_busy';
  }
  if (status === 408) {
    return 'ai.timeout';
  }
  return 'ai.network';
}

/** 读取外部取消状态（用函数间接读取，避免 TS 对 readonly 属性的跨 await 收窄）。 */
function isSignalAborted(signal: AiAbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

/**
 * 执行一次 AI HTTP 请求（单发，无重试）：
 * 1. 解析 fetch 实现（配置注入优先，否则惰性回退宿主 fetch），缺失 → `ai.network`；
 * 2. 外部 signal 已取消 → `ai.timeout`（fetch 0 次）；
 * 3. 定时器（惰性 `globalThis.setTimeout`）与 abort 监听竞速；fetch 的同步抛错经
 *    `Promise.resolve().then(...)` 转为 `ai.network`；
 * 4. 非 2xx 按映射抛：401/403 → `ai.auth_expired`；429 → `ai.too_busy`；
 *    408 → `ai.timeout`；5xx / 其它 → `ai.network`（均带 statusCode）；
 * 5. `text()` 失败 → `ai.network`；空 / 全空白 → `ai.parse_failed`；
 * 6. 响应回来后再查一次 `signal.aborted` → `ai.timeout`（响应后才取消也算取消）。
 */
export async function performAiRequest(
  config: ResolvedAiConfig,
  request: AiHttpRequest,
): Promise<string> {
  const fetchImpl = config.fetch ?? resolveHostAiFetch();
  if (fetchImpl === null) {
    throw new AiClientError('ai.network', config.provider);
  }

  const signal: AiAbortSignal | undefined = config.signal;
  if (isSignalAborted(signal)) {
    // 预取消：尚未发出任何请求。
    throw new AiClientError('ai.timeout', config.provider);
  }

  const response = await raceAiFetch(config, request, fetchImpl, signal);

  if (response.status < 200 || response.status > 299) {
    const code = mapStatusToErrorCode(response.status);
    throw new AiClientError(code, config.provider, { statusCode: response.status });
  }

  let rawText: string;
  try {
    rawText = await response.text();
  } catch {
    // 响应体读取失败按网络错误处理（不透传任何底层信息）。
    throw new AiClientError('ai.network', config.provider);
  }

  if (rawText.trim().length === 0) {
    // 空 / 全空白响应体无法解析（契约步骤 7）。
    throw new AiClientError('ai.parse_failed', config.provider);
  }

  if (isSignalAborted(signal)) {
    // 响应回来后才取消也算取消（契约步骤 8）。
    throw new AiClientError('ai.timeout', config.provider);
  }

  return rawText;
}

/** 竞速收尾：清定时器 + 移除已登记的 abort 监听（均需判空，保证分支可覆盖）。 */
function teardownRace(
  clearTimeoutFn: HostClearTimeout | null,
  timer: HostTimeoutHandle,
  removeAbortListener: (() => void) | null,
): void {
  if (clearTimeoutFn !== null) {
    clearTimeoutFn(timer);
  }
  if (removeAbortListener !== null) {
    removeAbortListener();
  }
}

/**
 * fetch 竞速：定时器 / abort 监听 / fetch 三方竞速，收尾时清定时器并移除监听。
 * - fetch reject（任何原因）→ `ai.network`（绝不保留 cause）；
 * - 定时器或 abort 监听先到 → `ai.timeout`；
 * - `setTimeout` 缺失 → `ai.network`。
 */
function raceAiFetch(
  config: ResolvedAiConfig,
  request: AiHttpRequest,
  fetchImpl: AiFetchLike,
  signal: AiAbortSignal | undefined,
): Promise<AiFetchResponse> {
  return new Promise<AiFetchResponse>((resolve, reject) => {
    const provider = config.provider;
    const setTimeoutFn = readHostSetTimeout();
    if (setTimeoutFn === null) {
      reject(new AiClientError('ai.network', provider));
      return;
    }
    const clearTimeoutFn = readHostClearTimeout();

    let timer: HostTimeoutHandle = null;
    let removeAbortListener: (() => void) | null = null;
    let settled = false;

    /** 先到者胜：收尾后把结果转交给外层 Promise。 */
    const finishWith = (outcome: Promise<AiFetchResponse>): void => {
      if (settled) {
        return;
      }
      settled = true;
      teardownRace(clearTimeoutFn, timer, removeAbortListener);
      outcome.then(resolve, reject);
    };

    /** 先到者胜（失败路径）：收尾后 reject（错误必须是安全表内的静态错误）。 */
    const finishWithFailure = (error: AiClientError): void => {
      if (settled) {
        return;
      }
      settled = true;
      teardownRace(clearTimeoutFn, timer, removeAbortListener);
      reject(error);
    };

    timer = setTimeoutFn(() => {
      finishWithFailure(new AiClientError('ai.timeout', provider));
    }, config.timeoutMs);

    if (signal !== undefined && typeof signal.addEventListener === 'function') {
      const listener = (): void => {
        finishWithFailure(new AiClientError('ai.timeout', provider));
      };
      signal.addEventListener('abort', listener);
      if (typeof signal.removeEventListener === 'function') {
        removeAbortListener = () => {
          signal.removeEventListener!('abort', listener);
        };
      }
    }

    // fetch 的同步抛错必须转成 `ai.network`：用微任务包一层。
    const init: AiFetchRequestInitLike = {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      ...(signal !== undefined ? { signal } : {}),
    };
    void Promise.resolve()
      .then(() => fetchImpl(request.url, init))
      .then(
        (response) => {
          finishWith(Promise.resolve(response));
        },
        () => {
          finishWithFailure(new AiClientError('ai.network', provider));
        },
      );
  });
}

/** `raceAiFetch` 内部构造的请求参数形状（复用平台无关类型，避免引入 DOM Headers）。 */
type AiFetchRequestInitLike = {
  readonly method: 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal?: AiAbortSignal;
};

/** 供类型消费者引用的 provider 别名（保持导出面稳定，无运行时行为）。 */
export type { AiProvider, ResolvedAiConfig };
