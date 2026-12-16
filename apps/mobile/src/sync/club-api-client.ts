/**
 * 书院鉴权 / 成员会话 / 院长管理 / R2 云书包 HTTP 客户端（T-M4-B4）。
 *
 * 与 `http-client.ts`（同步协议专用）互补：
 * - 覆盖 `/api/v1/auth/*`、`/api/v1/admin/*`、`/api/v1/packs/*` 全量接口；
 * - 错误统一归一为 `ClubApiError`（保留服务端 errorCode / lockedUntilMs；message 经脱敏，
 *   剔除可能混入的 Token / 邀请码 / 换机码 / 建院密钥，401 一律使用固定本地文案）；
 * - 401 一律归一为 `kind: 'unauthorized'` + `auth.session_ended`，由上层清 Token 降级；
 * - `downloadPack` 不 JSON.parse 整包，返回原始文本与响应头（etag / x-glint-pack-version）；
 * - 绝不在任何返回值 / 错误消息中输出明文 Token；不 import 任何 Node 专属模块。
 */

/** 书院 API 错误类别。 */
export type ClubApiErrorKind =
  | 'network'
  | 'timeout'
  | 'http'
  | 'unauthorized'
  | 'invalid_response'
  | 'not_bound';

/** 统一错误结构（ok: false）。 */
export interface ClubApiError {
  readonly ok: false;
  readonly kind: ClubApiErrorKind;
  readonly status: number | null;
  readonly errorCode: string | null;
  readonly message: string;
  readonly lockedUntilMs: number | null;
}

/** 统一成功 / 失败结果。 */
export type ClubApiResult<T> =
  | { readonly ok: true; readonly status: number; readonly data: T }
  | ClubApiError;

/** 成员公开资料（bootstrap / redeem 响应里的 member）。 */
export interface ClubAuthMember {
  readonly id: string;
  readonly displayName: string;
  readonly role: string;
  readonly avatarHue: number;
  readonly status: string;
}

/** 成员完整资料（`/auth/me`）。 */
export interface ClubMemberDetail extends ClubAuthMember {
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** 转移码 / 邀请码签发响应。 */
export interface TransferCodeResponse {
  readonly ok: true;
  readonly code: string;
  readonly id: string;
  readonly expiresAtMs: number;
}

/** 云书包 manifest 单条目。 */
export interface CloudPackManifestEntry {
  readonly packId: string;
  readonly packVersion: number;
  readonly title: string;
  readonly author: string;
  readonly kind: string;
  readonly subtitle: string | null;
  readonly summary: string | null;
  readonly cover: Record<string, unknown>;
  readonly questionCount: number;
  readonly chapterCount: number;
  readonly cardCount: number;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly updatedAtMs: number;
}

/** 云书包 manifest 响应。 */
export interface CloudPackManifest {
  readonly ok: true;
  readonly updatedAtMs: number | null;
  readonly packs: readonly CloudPackManifestEntry[];
}

/** 院长总览里的成员行。 */
export interface ClubAdminMemberRecord {
  readonly id: string;
  readonly displayName: string;
  readonly role: string;
  readonly avatarHue: number;
  readonly status: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly removedAtMs: number | null;
  readonly activeSessions: number;
}

/** 院长总览里的邀请码行（不含明文码与哈希）。 */
export interface ClubAdminInviteRecord {
  readonly id: string;
  readonly note: string | null;
  readonly createdByMemberId: string;
  readonly expiresAtMs: number;
  readonly createdAtMs: number;
}

/** 院长总览里的限流状态。 */
export interface ClubAdminRateLimit {
  readonly redeemLockedUntilMs: number;
  readonly windowFailureCount: number;
}

/** `GET /admin/overview` 响应。 */
export interface ClubAdminOverviewResponse {
  readonly ok: true;
  readonly members: readonly ClubAdminMemberRecord[];
  readonly invites: readonly ClubAdminInviteRecord[];
  readonly rateLimit: ClubAdminRateLimit;
}

/** `ClubApiClient` 选项。 */
export interface ClubApiClientOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/** 默认请求超时（毫秒）。 */
export const DEFAULT_CLUB_API_TIMEOUT_MS = 15_000;

const UNAUTHORIZED_MESSAGE = '会话已失效，请重新加入书院';
const NETWORK_MESSAGE = '网络未连通，请稍后重试';
const TIMEOUT_MESSAGE = '请求超时，请稍后重试';

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/u, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 有限数字兜底。 */
function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** 有限非负整数兜底（null 允许通过）。 */
function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** 校验鉴权 member 结构（bootstrap / redeem / me 共用）。 */
function isClubAuthMember(value: unknown): value is ClubAuthMember {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.displayName === 'string' &&
    typeof value.role === 'string' &&
    typeof value.avatarHue === 'number' &&
    Number.isFinite(value.avatarHue) &&
    typeof value.status === 'string'
  );
}

/** 解析鉴权响应公共部分（token + expiresAtMs + member）。 */
function parseAuthSuccess(
  data: unknown,
): { token: string; expiresAtMs: number; member: ClubAuthMember } | null {
  if (!isRecord(data)) {
    return null;
  }
  if (typeof data.token !== 'string' || data.token.length === 0) {
    return null;
  }
  if (typeof data.expiresAtMs !== 'number' || !Number.isFinite(data.expiresAtMs)) {
    return null;
  }
  if (!isClubAuthMember(data.member)) {
    return null;
  }
  return {
    token: data.token,
    expiresAtMs: data.expiresAtMs,
    member: {
      id: data.member.id,
      displayName: data.member.displayName,
      role: data.member.role,
      avatarHue: data.member.avatarHue,
      status: data.member.status,
    },
  };
}

/** 解析签发码响应（转移码 / 邀请码共用）。 */
function parseCodeResponse(data: unknown): TransferCodeResponse | null {
  if (!isRecord(data)) {
    return null;
  }
  if (
    typeof data.code !== 'string' ||
    data.code.length === 0 ||
    typeof data.id !== 'string' ||
    data.id.length === 0 ||
    typeof data.expiresAtMs !== 'number' ||
    !Number.isFinite(data.expiresAtMs)
  ) {
    return null;
  }
  return { ok: true, code: data.code, id: data.id, expiresAtMs: data.expiresAtMs };
}

/** 解析 manifest 单条目（宽容：数字字段兜底 0）。 */
function parseManifestEntry(value: unknown): CloudPackManifestEntry | null {
  if (!isRecord(value)) {
    return null;
  }
  if (typeof value.packId !== 'string' || value.packId.length === 0) {
    return null;
  }
  return {
    packId: value.packId,
    packVersion: finiteNumber(value.packVersion, 0),
    title: typeof value.title === 'string' ? value.title : '',
    author: typeof value.author === 'string' ? value.author : '',
    kind: typeof value.kind === 'string' ? value.kind : '',
    subtitle: typeof value.subtitle === 'string' ? value.subtitle : null,
    summary: typeof value.summary === 'string' ? value.summary : null,
    cover: isRecord(value.cover) ? { ...value.cover } : {},
    questionCount: finiteNumber(value.questionCount, 0),
    chapterCount: finiteNumber(value.chapterCount, 0),
    cardCount: finiteNumber(value.cardCount, 0),
    sizeBytes: finiteNumber(value.sizeBytes, 0),
    sha256: typeof value.sha256 === 'string' ? value.sha256 : '',
    updatedAtMs: finiteNumber(value.updatedAtMs, 0),
  };
}

/** 把 fetch 拒绝原因区分为超时 / 网络。 */
function classifyFetchRejection(error: unknown, timedOut: boolean, timeoutMs: number): ClubApiError {
  if (timedOut) {
    return {
      ok: false,
      kind: 'timeout',
      status: null,
      errorCode: null,
      message: TIMEOUT_MESSAGE,
      lockedUntilMs: null,
    };
  }
  // 某些运行时把 abort 归一为 DOMException name === 'AbortError'。
  const abortName =
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof (error as { name?: unknown }).name === 'string'
      ? (error as { name: string }).name
      : null;
  if (abortName === 'AbortError') {
    return {
      ok: false,
      kind: 'timeout',
      status: null,
      errorCode: null,
      message: `请求超时，请稍后重试（${timeoutMs}ms）`,
      lockedUntilMs: null,
    };
  }
  return {
    ok: false,
    kind: 'network',
    status: null,
    errorCode: null,
    message: NETWORK_MESSAGE,
    lockedUntilMs: null,
  };
}

/** 请求中的敏感值（Token / 邀请码 / 换机码 / 建院密钥）收集。 */
function collectSensitiveValues(token: string | null, jsonBody: unknown): readonly string[] {
  const values = new Set<string>();
  if (typeof token === 'string' && token.trim().length >= 4) {
    values.add(token.trim());
  }
  if (isRecord(jsonBody)) {
    for (const key of ['code', 'bootstrapSecret'] as const) {
      const value = jsonBody[key];
      if (typeof value === 'string' && value.trim().length >= 4) {
        values.add(value.trim());
      }
    }
  }
  return [...values];
}

/**
 * 剔除服务端错误文案里可能混入的敏感值（Token / 邀请码 / 换机码 / 建院密钥），
 * 保证客户端返回的 `ClubApiError.message` 永不携带明文凭证。
 */
function scrubSensitiveMessage(text: string, sensitiveValues: readonly string[]): string {
  if (text.length === 0) {
    return '';
  }
  let out = text;
  for (const raw of sensitiveValues) {
    if (raw.length < 4) {
      continue;
    }
    const candidates = new Set<string>([raw, raw.toUpperCase(), raw.toLowerCase()]);
    const compact = raw.replace(/[\s-]+/gu, '');
    if (compact.length >= 4) {
      candidates.add(compact);
      candidates.add(compact.toUpperCase());
      candidates.add(compact.toLowerCase());
    }
    for (const candidate of candidates) {
      if (candidate.length >= 4) {
        out = out.split(candidate).join('***');
      }
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/giu, 'Bearer ***');
  out = out.replace(/\b[a-f0-9]{32,}\b/giu, '***');
  // 8 位 Crockford Base32 码（含常见横线形态）。
  out = out.replace(/\b[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}\b/gu, '***');
  return out;
}

/** 非 2xx 响应体的统一错误解析（401 固定本地文案，其余文案脱敏）。 */
function parseHttpErrorBody(
  status: number,
  parsedBody: unknown,
  sensitiveValues: readonly string[] = [],
): ClubApiError {
  if (status === 401) {
    return {
      ok: false,
      kind: 'unauthorized',
      status: 401,
      errorCode: 'auth.session_ended',
      message: UNAUTHORIZED_MESSAGE,
      lockedUntilMs: null,
    };
  }
  const errorCode =
    isRecord(parsedBody) && typeof parsedBody.errorCode === 'string' && parsedBody.errorCode.length > 0
      ? parsedBody.errorCode
      : null;
  const rawMessage =
    isRecord(parsedBody) && typeof parsedBody.message === 'string' ? parsedBody.message : '';
  const safeMessage = scrubSensitiveMessage(rawMessage, sensitiveValues);
  const lockedUntilMs =
    isRecord(parsedBody) && typeof parsedBody.lockedUntilMs === 'number' && Number.isFinite(parsedBody.lockedUntilMs)
      ? parsedBody.lockedUntilMs
      : null;
  return {
    ok: false,
    kind: 'http',
    status,
    errorCode,
    message: safeMessage.length > 0 ? safeMessage : `请求没有成功（HTTP ${status}）`,
    lockedUntilMs,
  };
}

const INVALID_RESPONSE = (
  message: string,
): ClubApiError => ({
  ok: false,
  kind: 'invalid_response',
  status: null,
  errorCode: null,
  message,
  lockedUntilMs: null,
});

/**
 * 书院鉴权 / 管理 / 云书包 HTTP 客户端。
 *
 * 所有方法返回 `ClubApiResult<T>`，绝不 throw；401 由上层服务统一清 Token。
 */
export class ClubApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly timeoutMs: number;

  constructor(options: ClubApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    if (this.baseUrl.length === 0) {
      throw new Error('书院服务地址不能为空');
    }
    const globalFetch = (globalThis as { fetch?: typeof fetch }).fetch;
    const impl = options.fetchImpl ?? globalFetch;
    this.fetchImpl = typeof impl === 'function' ? impl : null;
    this.timeoutMs =
      typeof options.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_CLUB_API_TIMEOUT_MS;
  }

  /**
   * 统一 JSON 请求入口。
   *
   * - `token` 传 null 表示公开接口（不带 Authorization 头）；
   * - `jsonBody` 传值时以 `application/json` 发送；`rawTextBody` 原样发送；
   * - 200 但结构不符返回 `invalid_response`。
   */
  private async requestJson(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    token: string | null,
    body?: { readonly jsonBody?: unknown; readonly rawTextBody?: string },
  ): Promise<ClubApiResult<unknown>> {
    if (this.fetchImpl === null) {
      return {
        ok: false,
        kind: 'network',
        status: null,
        errorCode: null,
        message: '当前运行时没有可用的 fetch 实现',
        lockedUntilMs: null,
      };
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (token !== null) {
      headers.Authorization = `Bearer ${token}`;
    }
    let payload: string | undefined;
    if (body?.rawTextBody !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      payload = body.rawTextBody;
    } else if (body?.jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body.jsonBody);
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
      return classifyFetchRejection(error, timedOut, this.timeoutMs);
    }
    if (timer !== null) {
      clearTimeout(timer);
    }

    const text = await response.text().catch(() => '');
    const parsed = text.length > 0 ? parseJsonSafe(text) : null;
    if (response.status < 200 || response.status >= 300) {
      return parseHttpErrorBody(
        response.status,
        parsed,
        collectSensitiveValues(token, body?.jsonBody),
      );
    }
    return { ok: true, status: response.status, data: parsed };
  }

  /** 200 后校验数据非对象即失败的小工具。 */
  private requireRecord(
    status: number,
    data: unknown,
    message: string,
  ): ClubApiResult<Record<string, unknown>> {
    if (!isRecord(data)) {
      return INVALID_RESPONSE(message);
    }
    return { ok: true, status, data };
  }

  /** `GET /api/v1/auth/status`（公开）。 */
  async authStatus(): Promise<ClubApiResult<{ initialized: boolean; clubName: string | null }>> {
    const result = await this.requestJson('/api/v1/auth/status', 'GET', null);
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'auth status 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    const data = checked.data;
    if (typeof data.initialized !== 'boolean') {
      return INVALID_RESPONSE('auth status 响应结构不合法');
    }
    return {
      ok: true,
      status: checked.status,
      data: {
        initialized: data.initialized,
        clubName: typeof data.clubName === 'string' ? data.clubName : null,
      },
    };
  }

  /** `POST /api/v1/auth/bootstrap`（公开，建院）。 */
  async bootstrap(
    input: {
      bootstrapSecret: string;
      clubName: string;
      adminDisplayName: string;
      avatarHue?: number;
      deviceLabel?: string;
    },
  ): Promise<ClubApiResult<{ token: string; expiresAtMs: number; member: ClubAuthMember }>> {
    const payload: Record<string, string | number> = {
      bootstrapSecret: input.bootstrapSecret,
      clubName: input.clubName,
      adminDisplayName: input.adminDisplayName,
    };
    if (input.avatarHue !== undefined) {
      payload.avatarHue = input.avatarHue;
    }
    if (input.deviceLabel !== undefined) {
      payload.deviceLabel = input.deviceLabel;
    }
    const result = await this.requestJson('/api/v1/auth/bootstrap', 'POST', null, {
      jsonBody: payload,
    });
    if (!result.ok) {
      return result;
    }
    const parsed = parseAuthSuccess(result.data);
    if (parsed === null) {
      return INVALID_RESPONSE('bootstrap 响应结构不合法');
    }
    return { ok: true, status: result.status, data: parsed };
  }

  /** `POST /api/v1/auth/redeem-invite`（公开，邀请码加入）。 */
  async redeemInvite(
    input: { code: string; displayName: string; avatarHue?: number; deviceLabel?: string },
  ): Promise<ClubApiResult<{ token: string; expiresAtMs: number; member: ClubAuthMember }>> {
    const payload: Record<string, string | number> = {
      code: input.code,
      displayName: input.displayName,
    };
    if (input.avatarHue !== undefined) {
      payload.avatarHue = input.avatarHue;
    }
    if (input.deviceLabel !== undefined) {
      payload.deviceLabel = input.deviceLabel;
    }
    const result = await this.requestJson('/api/v1/auth/redeem-invite', 'POST', null, {
      jsonBody: payload,
    });
    if (!result.ok) {
      return result;
    }
    const parsed = parseAuthSuccess(result.data);
    if (parsed === null) {
      return INVALID_RESPONSE('redeem invite 响应结构不合法');
    }
    return { ok: true, status: result.status, data: parsed };
  }

  /** `POST /api/v1/auth/redeem-transfer`（公开，转移码换机）。 */
  async redeemTransfer(
    input: { code: string; revokeOtherSessions?: boolean; deviceLabel?: string },
  ): Promise<ClubApiResult<{ token: string; expiresAtMs: number; member: ClubAuthMember }>> {
    const payload: Record<string, string | boolean> = { code: input.code };
    if (input.revokeOtherSessions !== undefined) {
      payload.revokeOtherSessions = input.revokeOtherSessions;
    }
    if (input.deviceLabel !== undefined) {
      payload.deviceLabel = input.deviceLabel;
    }
    const result = await this.requestJson('/api/v1/auth/redeem-transfer', 'POST', null, {
      jsonBody: payload,
    });
    if (!result.ok) {
      return result;
    }
    const parsed = parseAuthSuccess(result.data);
    if (parsed === null) {
      return INVALID_RESPONSE('redeem transfer 响应结构不合法');
    }
    return { ok: true, status: result.status, data: parsed };
  }

  /** `GET /api/v1/auth/me`。 */
  async me(token: string): Promise<
    ClubApiResult<{
      member: ClubMemberDetail;
      clubName: string | null;
      session: { id: string; expiresAtMs: number | null };
    }>
  > {
    const result = await this.requestJson('/api/v1/auth/me', 'GET', token);
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'me 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    const data = checked.data;
    if (!isRecord(data.member) || !isClubAuthMember(data.member)) {
      return INVALID_RESPONSE('me 响应结构不合法');
    }
    const memberRecord = data.member as Record<string, unknown>;
    const createdAtMs = finiteNumberOrNull(memberRecord.createdAtMs);
    const updatedAtMs = finiteNumberOrNull(memberRecord.updatedAtMs);
    if (createdAtMs === null || updatedAtMs === null) {
      return INVALID_RESPONSE('me 响应结构不合法');
    }
    if (!isRecord(data.session) || typeof data.session.id !== 'string') {
      return INVALID_RESPONSE('me 响应结构不合法');
    }
    return {
      ok: true,
      status: checked.status,
      data: {
        member: {
          id: data.member.id,
          displayName: data.member.displayName,
          role: data.member.role,
          avatarHue: data.member.avatarHue,
          status: data.member.status,
          createdAtMs,
          updatedAtMs,
        },
        clubName: typeof data.clubName === 'string' ? data.clubName : null,
        session: {
          id: data.session.id,
          expiresAtMs: finiteNumberOrNull(data.session.expiresAtMs),
        },
      },
    };
  }

  /** `POST /api/v1/auth/logout`（只注销当前会话）。 */
  async logout(token: string): Promise<ClubApiResult<{ ok: true }>> {
    const result = await this.requestJson('/api/v1/auth/logout', 'POST', token, {
      jsonBody: {},
    });
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'logout 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, status: checked.status, data: { ok: true } };
  }

  /** `POST /api/v1/auth/logout-all`（注销本人全部会话）。 */
  async logoutAll(token: string): Promise<ClubApiResult<{ ok: true }>> {
    const result = await this.requestJson('/api/v1/auth/logout-all', 'POST', token, {
      jsonBody: {},
    });
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'logout all 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, status: checked.status, data: { ok: true } };
  }

  /** `POST /api/v1/auth/transfer-codes`（本人签发换机转移码）。 */
  async createTransferCode(token: string): Promise<ClubApiResult<TransferCodeResponse>> {
    const result = await this.requestJson('/api/v1/auth/transfer-codes', 'POST', token, {
      jsonBody: {},
    });
    if (!result.ok) {
      return result;
    }
    const parsed = parseCodeResponse(result.data);
    if (parsed === null) {
      return INVALID_RESPONSE('transfer code 响应结构不合法');
    }
    return { ok: true, status: result.status, data: parsed };
  }

  /** `GET /api/v1/packs/manifest`（宽容解析，数字字段兜底 0）。 */
  async packsManifest(
    token: string,
  ): Promise<ClubApiResult<{ updatedAtMs: number | null; packs: readonly CloudPackManifestEntry[] }>> {
    const result = await this.requestJson('/api/v1/packs/manifest', 'GET', token);
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'packs manifest 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    const data = checked.data;
    if (!Array.isArray(data.packs)) {
      return INVALID_RESPONSE('packs manifest 响应结构不合法');
    }
    const packs: CloudPackManifestEntry[] = [];
    for (const item of data.packs) {
      const entry = parseManifestEntry(item);
      if (entry === null) {
        return INVALID_RESPONSE('packs manifest 响应结构不合法');
      }
      packs.push(entry);
    }
    return {
      ok: true,
      status: checked.status,
      data: {
        updatedAtMs: finiteNumberOrNull(data.updatedAtMs),
        packs,
      },
    };
  }

  /**
   * `GET /api/v1/packs/:packId`。
   *
   * 成功返回原始 UTF-8 JSON 正文（不做 JSON.parse），保留
   * `x-glint-pack-version` / `etag` 响应头；失败走统一错误解析。
   */
  async downloadPack(
    token: string,
    packId: string,
  ): Promise<
    ClubApiResult<{
      packId: string;
      rawText: string;
      packVersionHeader: string | null;
      etag: string | null;
    }>
  > {
    if (this.fetchImpl === null) {
      return {
        ok: false,
        kind: 'network',
        status: null,
        errorCode: null,
        message: '当前运行时没有可用的 fetch 实现',
        lockedUntilMs: null,
      };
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
      response = await this.fetchImpl(`${this.baseUrl}/api/v1/packs/${encodeURIComponent(packId)}`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        ...(controller === null ? {} : { signal: controller.signal }),
      });
    } catch (error) {
      if (timer !== null) {
        clearTimeout(timer);
      }
      return classifyFetchRejection(error, timedOut, this.timeoutMs);
    }
    if (timer !== null) {
      clearTimeout(timer);
    }
    const text = await response.text().catch(() => '');
    if (response.status < 200 || response.status >= 300) {
      return parseHttpErrorBody(response.status, parseJsonSafe(text), [token]);
    }
    const packVersionHeader = response.headers.get('x-glint-pack-version');
    const etag = response.headers.get('etag');
    return {
      ok: true,
      status: response.status,
      data: {
        packId,
        rawText: text,
        packVersionHeader: packVersionHeader !== null && packVersionHeader.length > 0 ? packVersionHeader : null,
        etag: etag !== null && etag.length > 0 ? etag : null,
      },
    };
  }

  /** `GET /api/v1/admin/overview`。 */
  async adminOverview(token: string): Promise<ClubApiResult<ClubAdminOverviewResponse>> {
    const result = await this.requestJson('/api/v1/admin/overview', 'GET', token);
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'admin overview 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    const data = checked.data;
    if (!Array.isArray(data.members) || !Array.isArray(data.invites) || !isRecord(data.rateLimit)) {
      return INVALID_RESPONSE('admin overview 响应结构不合法');
    }
    const members: ClubAdminMemberRecord[] = [];
    for (const raw of data.members) {
      if (!isRecord(raw)) {
        return INVALID_RESPONSE('admin overview 响应结构不合法');
      }
      const createdAtMs = finiteNumberOrNull(raw.createdAtMs);
      const updatedAtMs = finiteNumberOrNull(raw.updatedAtMs);
      if (
        typeof raw.id !== 'string' ||
        typeof raw.displayName !== 'string' ||
        typeof raw.role !== 'string' ||
        typeof raw.avatarHue !== 'number' ||
        !Number.isFinite(raw.avatarHue) ||
        typeof raw.status !== 'string' ||
        createdAtMs === null ||
        updatedAtMs === null
      ) {
        return INVALID_RESPONSE('admin overview 响应结构不合法');
      }
      members.push({
        id: raw.id,
        displayName: raw.displayName,
        role: raw.role,
        avatarHue: raw.avatarHue,
        status: raw.status,
        createdAtMs,
        updatedAtMs,
        removedAtMs: finiteNumberOrNull(raw.removedAtMs),
        activeSessions: finiteNumber(raw.activeSessions, 0),
      });
    }
    const invites: ClubAdminInviteRecord[] = [];
    for (const raw of data.invites) {
      if (!isRecord(raw)) {
        return INVALID_RESPONSE('admin overview 响应结构不合法');
      }
      const expiresAtMs = finiteNumberOrNull(raw.expiresAtMs);
      const createdAtMs = finiteNumberOrNull(raw.createdAtMs);
      if (
        typeof raw.id !== 'string' ||
        typeof raw.createdByMemberId !== 'string' ||
        expiresAtMs === null ||
        createdAtMs === null
      ) {
        return INVALID_RESPONSE('admin overview 响应结构不合法');
      }
      invites.push({
        id: raw.id,
        note: typeof raw.note === 'string' ? raw.note : null,
        createdByMemberId: raw.createdByMemberId,
        expiresAtMs,
        createdAtMs,
      });
    }
    const rateLimitRaw = data.rateLimit;
    const redeemLockedUntilMs = finiteNumberOrNull(rateLimitRaw.redeemLockedUntilMs);
    const windowFailureCount = finiteNumberOrNull(rateLimitRaw.windowFailureCount);
    if (redeemLockedUntilMs === null || windowFailureCount === null) {
      return INVALID_RESPONSE('admin overview 响应结构不合法');
    }
    return {
      ok: true,
      status: checked.status,
      data: {
        ok: true,
        members,
        invites,
        rateLimit: { redeemLockedUntilMs, windowFailureCount },
      },
    };
  }

  /** `POST /api/v1/admin/invites`（签发邀请码）。 */
  async createInvite(
    token: string,
    input?: { note?: string },
  ): Promise<ClubApiResult<TransferCodeResponse>> {
    const body: Record<string, string> =
      input?.note !== undefined ? { note: input.note } : {};
    const result = await this.requestJson('/api/v1/admin/invites', 'POST', token, {
      jsonBody: body,
    });
    if (!result.ok) {
      return result;
    }
    const parsed = parseCodeResponse(result.data);
    if (parsed === null) {
      return INVALID_RESPONSE('invite 响应结构不合法');
    }
    return { ok: true, status: result.status, data: parsed };
  }

  /** `DELETE /api/v1/admin/invites/:inviteId`。 */
  async revokeInvite(token: string, inviteId: string): Promise<ClubApiResult<{ ok: true }>> {
    const result = await this.requestJson(
      `/api/v1/admin/invites/${encodeURIComponent(inviteId)}`,
      'DELETE',
      token,
    );
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'revoke invite 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, status: checked.status, data: { ok: true } };
  }

  /** `POST /api/v1/admin/rate-limit/reset`。 */
  async resetRateLimit(
    token: string,
    input?: { revokeOpenInvites?: boolean },
  ): Promise<ClubApiResult<{ ok: true }>> {
    const body: Record<string, boolean> =
      input?.revokeOpenInvites !== undefined ? { revokeOpenInvites: input.revokeOpenInvites } : {};
    const result = await this.requestJson('/api/v1/admin/rate-limit/reset', 'POST', token, {
      jsonBody: body,
    });
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'rate limit reset 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, status: checked.status, data: { ok: true } };
  }

  /** `POST /api/v1/admin/members/:memberId/transfer-code`（代发转移码）。 */
  async issueMemberTransferCode(
    token: string,
    memberId: string,
  ): Promise<ClubApiResult<TransferCodeResponse>> {
    const result = await this.requestJson(
      `/api/v1/admin/members/${encodeURIComponent(memberId)}/transfer-code`,
      'POST',
      token,
      { jsonBody: {} },
    );
    if (!result.ok) {
      return result;
    }
    const parsed = parseCodeResponse(result.data);
    if (parsed === null) {
      return INVALID_RESPONSE('transfer code 响应结构不合法');
    }
    return { ok: true, status: result.status, data: parsed };
  }

  /** `DELETE /api/v1/admin/members/:memberId`（移除成员）。 */
  async removeMember(token: string, memberId: string): Promise<ClubApiResult<{ ok: true }>> {
    const result = await this.requestJson(
      `/api/v1/admin/members/${encodeURIComponent(memberId)}`,
      'DELETE',
      token,
    );
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'remove member 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, status: checked.status, data: { ok: true } };
  }

  /** `POST /api/v1/admin/transfer-ownership`（移交院长）。 */
  async transferOwnership(
    token: string,
    toMemberId: string,
  ): Promise<ClubApiResult<{ ok: true }>> {
    const result = await this.requestJson('/api/v1/admin/transfer-ownership', 'POST', token, {
      jsonBody: { toMemberId },
    });
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'transfer ownership 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    return { ok: true, status: checked.status, data: { ok: true } };
  }

  /**
   * `PUT /api/v1/admin/packs/:packId`（原始 `.glint.json` 上传）。
   *
   * body 为 rawText 原文（UTF-8）；成功解析 `{ ok: true, entry }` 并校验 entry。
   */
  async uploadPack(
    token: string,
    packId: string,
    rawText: string,
  ): Promise<ClubApiResult<{ ok: true; entry: CloudPackManifestEntry }>> {
    const result = await this.requestJson(
      `/api/v1/admin/packs/${encodeURIComponent(packId)}`,
      'PUT',
      token,
      { rawTextBody: rawText },
    );
    if (!result.ok) {
      return result;
    }
    const checked = this.requireRecord(result.status, result.data, 'upload pack 响应结构不合法');
    if (!checked.ok) {
      return checked;
    }
    const entry = parseManifestEntry(checked.data.entry);
    if (entry === null) {
      return INVALID_RESPONSE('upload pack 响应结构不合法');
    }
    if (entry.packId !== packId) {
      return INVALID_RESPONSE('upload pack 响应结构不合法');
    }
    if (!Number.isFinite(entry.packVersion) || entry.packVersion <= 0) {
      return INVALID_RESPONSE('upload pack 响应结构不合法');
    }
    return { ok: true, status: checked.status, data: { ok: true, entry } };
  }
}
