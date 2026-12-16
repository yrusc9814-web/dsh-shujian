/**
 * 书院同步 HTTP 传输层（T-M4-B3 / VAN-251 / VAN-252）。
 *
 * - 基于可注入 `fetchImpl`（默认 `globalThis.fetch`），支持超时控制；
 * - Push / Pull 响应一律经 `@glint/core` 的 `syncPushResponseSchema` /
 *   `syncPullResponseSchema` 严格校验；
 * - 任何接口返回 `401` 统一归一为 `{ kind: 'unauthorized' }`，由引擎清 Token 降级；
 * - 不 import 任何 Node 专属模块，不输出任何 Token 明文。
 */
import {
  bootstrapCompleteRequestSchema,
  SYNC_SCHEMA_VERSION,
  syncPullResponseSchema,
  syncPushResponseSchema,
  type BootstrapCompleteRequest,
  type SyncPullResponse,
  type SyncPushRequest,
  type SyncPushResponse,
} from '@glint/core';

/** 默认请求超时（毫秒）。 */
export const DEFAULT_SYNC_REQUEST_TIMEOUT_MS = 15_000;

/** 统一的 HTTP 结果类型。 */
export type SyncHttpResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | { readonly ok: false; readonly kind: 'unauthorized'; readonly status: 401; readonly errorCode: 'auth.session_ended' }
  | { readonly ok: false; readonly kind: 'http'; readonly status: number; readonly errorCode: string | null }
  | { readonly ok: false; readonly kind: 'network'; readonly message: string }
  | { readonly ok: false; readonly kind: 'invalid_response'; readonly message: string };

/** `GET /api/v1/sync/bootstrap/status` 响应。 */
export interface BootstrapStatusResponse {
  readonly ok: true;
  readonly deviceId: string;
  readonly sealed: boolean;
  readonly completedAtMs: number | null;
}

/** `POST /api/v1/sync/bootstrap/complete` 成功 / 已封印响应。 */
export interface BootstrapCompleteResponse {
  readonly sealed: boolean;
  readonly alreadySealed: boolean;
  readonly completedAtMs: number | null;
}

/** `GET /api/v1/club/overview` 响应（宽松校验，缓存层按需读取）。 */
export interface ClubOverviewResponse {
  readonly ok: true;
  readonly clubName: string | null;
  readonly weekStart: string;
  readonly isFrozen: boolean;
  readonly serverNowMs: number;
  readonly shanghaiDate: string;
  readonly leaderboard: readonly unknown[];
  readonly feed: readonly unknown[];
  readonly unreadPokes: readonly unknown[];
  readonly unreadPokeCount: number;
}

/** `GET /api/v1/club/books/:packId/highlights` 响应。 */
export interface ClubHighlightsResponse {
  readonly ok: true;
  readonly packId: string;
  readonly highlights: readonly unknown[];
}

/** `SyncHttpClient` 选项。 */
export interface SyncHttpClientOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readErrorCode(body: unknown): string | null {
  if (isRecord(body) && typeof body.errorCode === 'string' && body.errorCode.length > 0) {
    return body.errorCode;
  }
  return null;
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * 书院同步 HTTP 客户端。
 */
export class SyncHttpClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly timeoutMs: number;

  constructor(options: SyncHttpClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    if (this.baseUrl.length === 0) {
      throw new Error('书院服务地址不能为空');
    }
    const globalFetch = (globalThis as { fetch?: typeof fetch }).fetch;
    const impl = options.fetchImpl ?? globalFetch;
    this.fetchImpl = typeof impl === 'function' ? impl : null;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_SYNC_REQUEST_TIMEOUT_MS;
  }

  private async request(
    path: string,
    method: 'GET' | 'POST',
    token: string,
    body?: unknown,
  ): Promise<SyncHttpResult<unknown>> {
    if (this.fetchImpl === null) {
      return { ok: false, kind: 'network', message: '当前运行时没有可用的 fetch 实现' };
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    if (controller !== null) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.timeoutMs);
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        ...(controller === null ? {} : { signal: controller.signal }),
      });
    } catch (error) {
      if (timer !== null) {
        clearTimeout(timer);
      }
      const message = timedOut
        ? `请求超时（${this.timeoutMs}ms）`
        : error instanceof Error
          ? error.message
          : '网络请求失败';
      return { ok: false, kind: 'network', message };
    }
    if (timer !== null) {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => '');
    const parsed = text.length > 0 ? parseJsonSafe(text) : null;
    if (response.status === 401) {
      return { ok: false, kind: 'unauthorized', status: 401, errorCode: 'auth.session_ended' };
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        ok: false,
        kind: 'http',
        status: response.status,
        errorCode: readErrorCode(parsed),
      };
    }
    return { ok: true, status: response.status, data: parsed };
  }

  /** `POST /api/v1/sync/push`。 */
  async push(
    token: string,
    request: SyncPushRequest,
  ): Promise<SyncHttpResult<SyncPushResponse>> {
    const result = await this.request('/api/v1/sync/push', 'POST', token, request);
    if (!result.ok) {
      return result;
    }
    const parsed = syncPushResponseSchema.safeParse(result.data);
    if (!parsed.success) {
      return { ok: false, kind: 'invalid_response', message: 'push 响应结构不符合同步协议' };
    }
    return { ok: true, status: result.status, data: parsed.data };
  }

  /** `GET /api/v1/sync/pull?since=&limit=`。 */
  async pull(
    token: string,
    since: number,
    limit: number,
  ): Promise<SyncHttpResult<SyncPullResponse>> {
    const safeSince = Number.isSafeInteger(since) && since > 0 ? since : 0;
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
    const result = await this.request(
      `/api/v1/sync/pull?since=${safeSince}&limit=${safeLimit}`,
      'GET',
      token,
    );
    if (!result.ok) {
      return result;
    }
    const parsed = syncPullResponseSchema.safeParse(result.data);
    if (!parsed.success) {
      return { ok: false, kind: 'invalid_response', message: 'pull 响应结构不符合同步协议' };
    }
    return { ok: true, status: result.status, data: parsed.data };
  }

  /** `GET /api/v1/sync/bootstrap/status?deviceId=`。 */
  async bootstrapStatus(
    token: string,
    deviceId: string,
  ): Promise<SyncHttpResult<BootstrapStatusResponse>> {
    const result = await this.request(
      `/api/v1/sync/bootstrap/status?deviceId=${encodeURIComponent(deviceId)}`,
      'GET',
      token,
    );
    if (!result.ok) {
      return result;
    }
    const data = result.data;
    if (
      !isRecord(data) ||
      typeof data.sealed !== 'boolean' ||
      typeof data.deviceId !== 'string' ||
      (data.completedAtMs !== null && typeof data.completedAtMs !== 'number')
    ) {
      return { ok: false, kind: 'invalid_response', message: 'bootstrap status 响应结构不合法' };
    }
    return {
      ok: true,
      status: result.status,
      data: {
        ok: true,
        deviceId: data.deviceId,
        sealed: data.sealed,
        completedAtMs:
          typeof data.completedAtMs === 'number' && Number.isFinite(data.completedAtMs)
            ? data.completedAtMs
            : null,
      },
    };
  }

  /**
   * `POST /api/v1/sync/bootstrap/complete`。
   *
   * `200` 与 `409`（已封印，`alreadySealed: true`）均视为成功；
   * 其他 4xx / 5xx 归一为失败。
   */
  async bootstrapComplete(
    token: string,
    body: BootstrapCompleteRequest,
  ): Promise<SyncHttpResult<BootstrapCompleteResponse>> {
    const validated = bootstrapCompleteRequestSchema.parse(body);
    const result = await this.request('/api/v1/sync/bootstrap/complete', 'POST', token, validated);
    if (!result.ok) {
      if (result.kind === 'http' && result.status === 409) {
        return {
          ok: true,
          status: 409,
          data: { sealed: true, alreadySealed: true, completedAtMs: null },
        };
      }
      return result;
    }
    const data = result.data;
    if (!isRecord(data)) {
      return { ok: false, kind: 'invalid_response', message: 'bootstrap complete 响应结构不合法' };
    }
    const alreadySealed = data.alreadySealed === true;
    return {
      ok: true,
      status: result.status,
      data: {
        sealed: true,
        alreadySealed,
        completedAtMs:
          typeof data.completedAtMs === 'number' && Number.isFinite(data.completedAtMs)
            ? data.completedAtMs
            : null,
      },
    };
  }

  /** `GET /api/v1/club/overview`（可选 `weekStart`）。 */
  async clubOverview(
    token: string,
    weekStart?: string,
  ): Promise<SyncHttpResult<ClubOverviewResponse>> {
    const query =
      weekStart !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(weekStart)
        ? `?weekStart=${weekStart}`
        : '';
    const result = await this.request(`/api/v1/club/overview${query}`, 'GET', token);
    if (!result.ok) {
      return result;
    }
    const data = result.data;
    if (
      !isRecord(data) ||
      typeof data.weekStart !== 'string' ||
      typeof data.isFrozen !== 'boolean' ||
      typeof data.serverNowMs !== 'number' ||
      typeof data.shanghaiDate !== 'string'
    ) {
      return { ok: false, kind: 'invalid_response', message: 'club overview 响应结构不合法' };
    }
    return {
      ok: true,
      status: result.status,
      data: {
        ok: true,
        clubName: typeof data.clubName === 'string' ? data.clubName : null,
        weekStart: data.weekStart,
        isFrozen: data.isFrozen,
        serverNowMs: data.serverNowMs,
        shanghaiDate: data.shanghaiDate,
        leaderboard: Array.isArray(data.leaderboard) ? data.leaderboard : [],
        feed: Array.isArray(data.feed) ? data.feed : [],
        unreadPokes: Array.isArray(data.unreadPokes) ? data.unreadPokes : [],
        unreadPokeCount:
          typeof data.unreadPokeCount === 'number' && Number.isFinite(data.unreadPokeCount)
            ? data.unreadPokeCount
            : 0,
      },
    };
  }

  /** `GET /api/v1/club/books/:packId/highlights`。 */
  async clubPackHighlights(
    token: string,
    packId: string,
  ): Promise<SyncHttpResult<ClubHighlightsResponse>> {
    const result = await this.request(
      `/api/v1/club/books/${encodeURIComponent(packId)}/highlights`,
      'GET',
      token,
    );
    if (!result.ok) {
      return result;
    }
    const data = result.data;
    if (!isRecord(data) || typeof data.packId !== 'string' || !Array.isArray(data.highlights)) {
      return { ok: false, kind: 'invalid_response', message: 'club highlights 响应结构不合法' };
    }
    return {
      ok: true,
      status: result.status,
      data: { ok: true, packId: data.packId, highlights: data.highlights },
    };
  }
}

/** 当前协议版本（供引擎组装 Push 请求）。 */
export const CURRENT_SYNC_SCHEMA_VERSION = SYNC_SCHEMA_VERSION;
