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
  /** 客观题数（single_choice / true_false）；旧服务端 / 旧书包可能缺失。 */
  readonly objectiveQuestionCount?: number;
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

/** 书院排行榜条目（GET /club/overview）。 */
export interface ClubLeaderboardEntry {
  readonly rank: number;
  readonly memberId: string;
  readonly displayName: string;
  readonly avatarHue: number;
  readonly role: string;
  readonly dailyPoints: number;
  readonly sprintBonusPoints: number;
  readonly totalPoints: number;
  readonly studyDayCount: number;
  readonly latestReading: {
    readonly bookKey: string;
    readonly title: string | null;
    readonly resetEpoch: number;
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
    readonly updatedAtMs: number;
  } | null;
  readonly pokedTodayByMe: boolean;
}

/** 书院打卡动态条目（GET /club/overview）。 */
export interface ClubFeedItem {
  readonly checkinId: string;
  readonly memberId: string;
  readonly displayName: string;
  readonly avatarHue: number;
  readonly actionId: string;
  readonly bookId: string | null;
  readonly title: string | null;
  readonly note: string | null;
  readonly scoringDate: string;
  readonly createdAtMs: number;
  readonly likeCount: number;
  readonly likedByMe: boolean;
}

/** 书院未读拍一拍条目。 */
export interface ClubUnreadPoke {
  readonly pokeId: string;
  readonly fromMemberId: string;
  readonly displayName: string;
  readonly avatarHue: number;
  readonly pokeDate: string;
  readonly createdAtMs: number;
}

/** `GET /api/v1/club/overview` 响应。 */
export interface ClubOverviewData {
  readonly ok: true;
  readonly clubName: string | null;
  readonly weekStart: string;
  readonly isFrozen: boolean;
  readonly serverNowMs: number;
  readonly shanghaiDate: string;
  readonly leaderboard: readonly ClubLeaderboardEntry[];
  readonly feed: readonly ClubFeedItem[];
  readonly unreadPokes: readonly ClubUnreadPoke[];
  readonly unreadPokeCount: number;
}

/** 同书院共享划线条目（GET /club/books/:packId/highlights）。 */
export interface ClubPeerHighlight {
  readonly highlightId: string;
  readonly memberId: string;
  readonly displayName: string;
  readonly avatarHue: number;
  readonly packId: string;
  readonly packVersion: number | null;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly chapterContentHash: string;
  readonly quote: string;
  readonly userNote: string | null;
  readonly updatedAtMs: number;
}

/** 冲榜赛事件摘要。 */
export interface SprintEventSummary {
  readonly id: string;
  readonly title: string;
  readonly packId: string;
  readonly packVersion: number;
  readonly bookTitle: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly awardWeekStart: string;
  readonly settledAtMs: number | null;
  readonly createdAtMs: number;
}

/** 冲榜赛题目（未交卷无判分字段，已交卷附带）。 */
export interface SprintQuestion {
  readonly id: string;
  readonly type: 'single_choice' | 'true_false';
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly chapterIndex?: number | null;
  readonly correctOptionIndex?: number;
  readonly correctBoolean?: boolean;
  readonly referenceAnswer?: string;
  readonly explanation?: string;
  readonly evidenceQuote?: string;
}

/** 冲榜赛榜单条目。 */
export interface SprintLeaderboardEntry {
  readonly rank: number;
  readonly memberId: string;
  readonly displayName: string;
  readonly avatarHue: number;
  readonly score: number;
  readonly correctCount: number;
  readonly effectiveElapsedSec: number;
  readonly bonusPoints: number;
}

/** 冲榜赛已交卷成绩。 */
export interface SprintSubmissionView {
  readonly answeredAtMs: number;
  readonly answers: readonly Record<string, unknown>[];
  readonly correctCount: number;
  readonly effectiveElapsedSec: number;
  readonly score: number;
  readonly eligibleForLeaderboard: boolean;
  readonly rank: number | null;
  readonly bonusPoints: number;
  readonly questions: readonly SprintQuestion[];
}

/** 成员参赛态。 */
export type SprintMemberState = 'not_started' | 'in_progress' | 'submitted' | 'missed';

/** 冲榜计时状态（已开赛未交卷时存在）。 */
export interface SprintTimerInfo {
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly remainingMs: number;
}

/** `GET /api/v1/sprints/current` 响应。 */
export interface SprintCurrentResponse {
  readonly ok: true;
  readonly serverNowMs: number;
  readonly sprint: SprintEventSummary | null;
  readonly memberState: SprintMemberState | null;
  readonly submission: SprintSubmissionView | null;
  readonly questions: readonly SprintQuestion[];
  readonly timer: SprintTimerInfo | null;
  readonly leaderboard: readonly SprintLeaderboardEntry[];
  readonly rewards: { readonly first: number; readonly second: number; readonly third: number };
  readonly rules: { readonly questionCount: number; readonly baseSeconds: number; readonly graceSeconds: number };
}

/** `POST /api/v1/sprints/:id/start` 响应。 */
export interface SprintStartResponse {
  readonly ok: true;
  readonly alreadySubmitted: boolean;
  readonly serverNowMs: number;
  readonly sprint: SprintEventSummary;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly remainingMs: number;
  readonly questions: readonly SprintQuestion[];
  readonly submission?: SprintSubmissionView | null;
}

/** `POST /api/v1/sprints/:id/submit` 响应。 */
export interface SprintSubmitResponse {
  readonly ok: true;
  readonly alreadySubmitted: boolean;
  readonly serverNowMs: number;
  readonly sprint: SprintEventSummary;
  readonly submission: SprintSubmissionView | null;
  readonly leaderboard: readonly SprintLeaderboardEntry[];
}

/** 冲榜提交答案项。 */
export interface SprintAnswerInput {
  readonly questionId: string;
  readonly selectedOptionIndex?: number;
  readonly selectedBoolean?: boolean;
}

/** 院长发起冲榜赛入参。 */
export interface CreateAdminSprintInput {
  readonly packId: string;
  readonly title?: string;
  readonly windowStartMs?: number;
  readonly windowEndMs?: number;
  readonly questionIds?: readonly string[];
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
  const objectiveQuestionCount =
    typeof value.objectiveQuestionCount === 'number' &&
    Number.isFinite(value.objectiveQuestionCount) &&
    value.objectiveQuestionCount >= 0
      ? value.objectiveQuestionCount
      : undefined;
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
    ...(objectiveQuestionCount !== undefined ? { objectiveQuestionCount } : {}),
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

  /* ------------------------------------------------------------------ */
  /* 书院总览 / 拍一拍 / 点赞 / 亲友划线 / 周末冲榜赛（T-M4-B5a）          */
  /* ------------------------------------------------------------------ */

  /** `GET /api/v1/club/overview`。 */
  async clubOverview(
    token: string,
    weekStart?: string,
  ): Promise<ClubApiResult<ClubOverviewData>> {
    const query =
      weekStart !== undefined && weekStart.length > 0
        ? `?weekStart=${encodeURIComponent(weekStart)}`
        : '';
    const result = await this.requestJson(`/api/v1/club/overview${query}`, 'GET', token);
    if (!result.ok) {
      return result;
    }
    const parsed = parseClubOverview(result.status, result.data);
    return parsed ?? INVALID_RESPONSE('书院总览响应结构不合法');
  }

  /** `POST /api/v1/club/pokes`。 */
  async sendPoke(
    token: string,
    toMemberId: string,
  ): Promise<ClubApiResult<{ ok: true; pokeId: string; pokeDate: string }>> {
    const result = await this.requestJson('/api/v1/club/pokes', 'POST', token, {
      jsonBody: { toMemberId },
    });
    if (!result.ok) {
      return result;
    }
    if (!isRecord(result.data)) {
      return INVALID_RESPONSE('拍一拍响应结构不合法');
    }
    const pokeId = typeof result.data.pokeId === 'string' ? result.data.pokeId : '';
    const pokeDate = typeof result.data.pokeDate === 'string' ? result.data.pokeDate : '';
    if (pokeId.length === 0 || pokeDate.length === 0) {
      return INVALID_RESPONSE('拍一拍响应结构不合法');
    }
    return { ok: true, status: result.status, data: { ok: true, pokeId, pokeDate } };
  }

  /** `POST /api/v1/club/pokes/read`。 */
  async markPokesRead(
    token: string,
    upToCreatedAtMs?: number,
  ): Promise<ClubApiResult<{ ok: true; markedCount: number }>> {
    const body: Record<string, number> =
      upToCreatedAtMs !== undefined ? { upToCreatedAtMs } : {};
    const result = await this.requestJson('/api/v1/club/pokes/read', 'POST', token, {
      jsonBody: body,
    });
    if (!result.ok) {
      return result;
    }
    if (!isRecord(result.data)) {
      return INVALID_RESPONSE('拍一拍已读响应结构不合法');
    }
    const markedCount =
      typeof result.data.markedCount === 'number' && Number.isFinite(result.data.markedCount)
        ? result.data.markedCount
        : 0;
    return { ok: true, status: result.status, data: { ok: true, markedCount } };
  }

  /** `POST /api/v1/club/checkins/:checkinId/like`。 */
  async toggleCheckinLike(
    token: string,
    checkinId: string,
    liked: boolean,
  ): Promise<ClubApiResult<{ ok: true; checkinId: string; liked: boolean; likeCount: number }>> {
    const result = await this.requestJson(
      `/api/v1/club/checkins/${encodeURIComponent(checkinId)}/like`,
      'POST',
      token,
      { jsonBody: { liked } },
    );
    if (!result.ok) {
      return result;
    }
    if (!isRecord(result.data)) {
      return INVALID_RESPONSE('打卡点赞响应结构不合法');
    }
    const returnedId = typeof result.data.checkinId === 'string' ? result.data.checkinId : checkinId;
    const returnedLiked = result.data.liked === true;
    const likeCount =
      typeof result.data.likeCount === 'number' && Number.isFinite(result.data.likeCount)
        ? result.data.likeCount
        : 0;
    return {
      ok: true,
      status: result.status,
      data: { ok: true, checkinId: returnedId, liked: returnedLiked, likeCount },
    };
  }

  /** `GET /api/v1/club/books/:packId/highlights`。 */
  async bookPeerHighlights(
    token: string,
    packId: string,
  ): Promise<
    ClubApiResult<{ ok: true; packId: string; highlights: readonly ClubPeerHighlight[] }>
  > {
    const result = await this.requestJson(
      `/api/v1/club/books/${encodeURIComponent(packId)}/highlights`,
      'GET',
      token,
    );
    if (!result.ok) {
      return result;
    }
    if (!isRecord(result.data) || !Array.isArray(result.data.highlights)) {
      return INVALID_RESPONSE('亲友划线响应结构不合法');
    }
    const highlights: ClubPeerHighlight[] = [];
    for (const raw of result.data.highlights) {
      const item = parsePeerHighlight(raw);
      if (item === null) {
        return INVALID_RESPONSE('亲友划线响应结构不合法');
      }
      highlights.push(item);
    }
    return {
      ok: true,
      status: result.status,
      data: {
        ok: true,
        packId: typeof result.data.packId === 'string' ? result.data.packId : packId,
        highlights,
      },
    };
  }

  /** `POST /api/v1/admin/sprints`（院长发起周末冲榜赛）。 */
  async createAdminSprint(
    token: string,
    input: CreateAdminSprintInput,
  ): Promise<ClubApiResult<{ ok: true; sprint: SprintEventSummary }>> {
    const body: Record<string, unknown> = { packId: input.packId };
    if (input.title !== undefined) body.title = input.title;
    if (input.windowStartMs !== undefined) body.windowStartMs = input.windowStartMs;
    if (input.windowEndMs !== undefined) body.windowEndMs = input.windowEndMs;
    if (input.questionIds !== undefined) body.questionIds = [...input.questionIds];
    const result = await this.requestJson('/api/v1/admin/sprints', 'POST', token, {
      jsonBody: body,
    });
    if (!result.ok) {
      return result;
    }
    if (!isRecord(result.data)) {
      return INVALID_RESPONSE('发起答题赛响应结构不合法');
    }
    const sprint = parseSprintEvent(result.data.sprint);
    if (sprint === null) {
      return INVALID_RESPONSE('发起答题赛响应结构不合法');
    }
    return { ok: true, status: result.status, data: { ok: true, sprint } };
  }

  /** `GET /api/v1/sprints/current`。 */
  async currentSprint(token: string): Promise<ClubApiResult<SprintCurrentResponse>> {
    const result = await this.requestJson('/api/v1/sprints/current', 'GET', token);
    if (!result.ok) {
      return result;
    }
    const parsed = parseSprintCurrent(result.status, result.data);
    return parsed ?? INVALID_RESPONSE('答题赛响应结构不合法');
  }

  /** `POST /api/v1/sprints/:sprintId/start`。 */
  async startSprint(
    token: string,
    sprintId: string,
  ): Promise<ClubApiResult<SprintStartResponse>> {
    const result = await this.requestJson(
      `/api/v1/sprints/${encodeURIComponent(sprintId)}/start`,
      'POST',
      token,
      { jsonBody: {} },
    );
    if (!result.ok) {
      return result;
    }
    const parsed = parseSprintStart(result.status, result.data);
    return parsed ?? INVALID_RESPONSE('开启答题赛响应结构不合法');
  }

  /** `POST /api/v1/sprints/:sprintId/submit`。 */
  async submitSprint(
    token: string,
    sprintId: string,
    input: { readonly answers: readonly SprintAnswerInput[]; readonly clientElapsedSeconds?: number },
  ): Promise<ClubApiResult<SprintSubmitResponse>> {
    const body: Record<string, unknown> = { answers: input.answers };
    if (input.clientElapsedSeconds !== undefined) {
      body.clientElapsedSeconds = input.clientElapsedSeconds;
    }
    const result = await this.requestJson(
      `/api/v1/sprints/${encodeURIComponent(sprintId)}/submit`,
      'POST',
      token,
      { jsonBody: body },
    );
    if (!result.ok) {
      return result;
    }
    const parsed = parseSprintSubmit(result.status, result.data);
    return parsed ?? INVALID_RESPONSE('交卷响应结构不合法');
  }
}

/* ------------------------------------------------------------------ */
/* 新增响应的宽容解析                                                  */
/* ------------------------------------------------------------------ */

function finiteNumberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseClubLeaderboardEntry(raw: unknown): ClubLeaderboardEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.memberId !== 'string' ||
    raw.memberId.length === 0 ||
    typeof raw.displayName !== 'string'
  ) {
    return null;
  }
  const latestRaw = raw.latestReading;
  let latestReading: ClubLeaderboardEntry['latestReading'] = null;
  if (isRecord(latestRaw) && typeof latestRaw.bookKey === 'string') {
    latestReading = {
      bookKey: latestRaw.bookKey,
      title: typeof latestRaw.title === 'string' ? latestRaw.title : null,
      resetEpoch: finiteNumberOrZero(latestRaw.resetEpoch),
      chapterIndex: finiteNumberOrZero(latestRaw.chapterIndex),
      paragraphIndex: finiteNumberOrZero(latestRaw.paragraphIndex),
      updatedAtMs: finiteNumberOrZero(latestRaw.updatedAtMs),
    };
  }
  return {
    rank: finiteNumberOrZero(raw.rank),
    memberId: raw.memberId,
    displayName: raw.displayName,
    avatarHue: finiteNumberOrZero(raw.avatarHue),
    role: typeof raw.role === 'string' ? raw.role : 'member',
    dailyPoints: finiteNumberOrZero(raw.dailyPoints),
    sprintBonusPoints: finiteNumberOrZero(raw.sprintBonusPoints),
    totalPoints: finiteNumberOrZero(raw.totalPoints),
    studyDayCount: finiteNumberOrZero(raw.studyDayCount),
    latestReading,
    pokedTodayByMe: raw.pokedTodayByMe === true,
  };
}

function parseClubFeedItem(raw: unknown): ClubFeedItem | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.checkinId !== 'string' ||
    raw.checkinId.length === 0 ||
    typeof raw.memberId !== 'string' ||
    raw.memberId.length === 0
  ) {
    return null;
  }
  return {
    checkinId: raw.checkinId,
    memberId: raw.memberId,
    displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
    avatarHue: finiteNumberOrZero(raw.avatarHue),
    actionId: typeof raw.actionId === 'string' ? raw.actionId : '',
    bookId: typeof raw.bookId === 'string' ? raw.bookId : null,
    title: typeof raw.title === 'string' ? raw.title : null,
    note: typeof raw.note === 'string' ? raw.note : null,
    scoringDate: typeof raw.scoringDate === 'string' ? raw.scoringDate : '',
    createdAtMs: finiteNumberOrZero(raw.createdAtMs),
    likeCount: finiteNumberOrZero(raw.likeCount),
    likedByMe: raw.likedByMe === true,
  };
}

function parseClubUnreadPoke(raw: unknown): ClubUnreadPoke | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.pokeId !== 'string' || typeof raw.fromMemberId !== 'string') {
    return null;
  }
  return {
    pokeId: raw.pokeId,
    fromMemberId: raw.fromMemberId,
    displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
    avatarHue: finiteNumberOrZero(raw.avatarHue),
    pokeDate: typeof raw.pokeDate === 'string' ? raw.pokeDate : '',
    createdAtMs: finiteNumberOrZero(raw.createdAtMs),
  };
}

function parseClubOverview(status: number, data: unknown): ClubApiResult<ClubOverviewData> | null {
  if (!isRecord(data) || !Array.isArray(data.leaderboard) || !Array.isArray(data.feed)) {
    return null;
  }
  const leaderboard: ClubLeaderboardEntry[] = [];
  for (const raw of data.leaderboard) {
    const entry = parseClubLeaderboardEntry(raw);
    if (entry === null) {
      return null;
    }
    leaderboard.push(entry);
  }
  const feed: ClubFeedItem[] = [];
  for (const raw of data.feed) {
    const item = parseClubFeedItem(raw);
    if (item === null) {
      return null;
    }
    feed.push(item);
  }
  const unreadPokes: ClubUnreadPoke[] = [];
  if (Array.isArray(data.unreadPokes)) {
    for (const raw of data.unreadPokes) {
      const poke = parseClubUnreadPoke(raw);
      if (poke === null) {
        return null;
      }
      unreadPokes.push(poke);
    }
  }
  return {
    ok: true,
    status,
    data: {
      ok: true,
      clubName: typeof data.clubName === 'string' ? data.clubName : null,
      weekStart: typeof data.weekStart === 'string' ? data.weekStart : '',
      isFrozen: data.isFrozen === true,
      serverNowMs: finiteNumberOrZero(data.serverNowMs),
      shanghaiDate: typeof data.shanghaiDate === 'string' ? data.shanghaiDate : '',
      leaderboard,
      feed,
      unreadPokes,
      unreadPokeCount: finiteNumberOrZero(data.unreadPokeCount),
    },
  };
}

function parsePeerHighlight(raw: unknown): ClubPeerHighlight | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.highlightId !== 'string' ||
    raw.highlightId.length === 0 ||
    typeof raw.memberId !== 'string' ||
    raw.memberId.length === 0 ||
    typeof raw.chapterContentHash !== 'string'
  ) {
    return null;
  }
  return {
    highlightId: raw.highlightId,
    memberId: raw.memberId,
    displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
    avatarHue: finiteNumberOrZero(raw.avatarHue),
    packId: typeof raw.packId === 'string' ? raw.packId : '',
    packVersion:
      typeof raw.packVersion === 'number' && Number.isFinite(raw.packVersion)
        ? raw.packVersion
        : null,
    chapterIndex: finiteNumberOrZero(raw.chapterIndex),
    paragraphIndex: finiteNumberOrZero(raw.paragraphIndex),
    chapterContentHash: raw.chapterContentHash,
    quote: typeof raw.quote === 'string' ? raw.quote : '',
    userNote: typeof raw.userNote === 'string' ? raw.userNote : null,
    updatedAtMs: finiteNumberOrZero(raw.updatedAtMs),
  };
}

function parseSprintEvent(raw: unknown): SprintEventSummary | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    return null;
  }
  return {
    id: raw.id,
    title: typeof raw.title === 'string' ? raw.title : '',
    packId: typeof raw.packId === 'string' ? raw.packId : '',
    packVersion: finiteNumberOrZero(raw.packVersion),
    bookTitle: typeof raw.bookTitle === 'string' ? raw.bookTitle : '',
    windowStartMs: finiteNumberOrZero(raw.windowStartMs),
    windowEndMs: finiteNumberOrZero(raw.windowEndMs),
    awardWeekStart: typeof raw.awardWeekStart === 'string' ? raw.awardWeekStart : '',
    settledAtMs:
      typeof raw.settledAtMs === 'number' && Number.isFinite(raw.settledAtMs)
        ? raw.settledAtMs
        : null,
    createdAtMs: finiteNumberOrZero(raw.createdAtMs),
  };
}

function parseSprintQuestion(raw: unknown): SprintQuestion | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    typeof raw.id !== 'string' ||
    raw.id.length === 0 ||
    (raw.type !== 'single_choice' && raw.type !== 'true_false') ||
    typeof raw.prompt !== 'string'
  ) {
    return null;
  }
  const question: {
    id: string;
    type: 'single_choice' | 'true_false';
    prompt: string;
    options?: readonly string[];
    chapterIndex?: number | null;
    correctOptionIndex?: number;
    correctBoolean?: boolean;
    referenceAnswer?: string;
    explanation?: string;
    evidenceQuote?: string;
  } = {
    id: raw.id,
    type: raw.type,
    prompt: raw.prompt,
  };
  if (Array.isArray(raw.options) && raw.options.every((item) => typeof item === 'string')) {
    question.options = raw.options as string[];
  }
  if (typeof raw.chapterIndex === 'number' && Number.isFinite(raw.chapterIndex)) {
    question.chapterIndex = raw.chapterIndex;
  } else if (raw.chapterIndex === null) {
    question.chapterIndex = null;
  }
  if (typeof raw.correctOptionIndex === 'number' && Number.isFinite(raw.correctOptionIndex)) {
    question.correctOptionIndex = raw.correctOptionIndex;
  }
  if (typeof raw.correctBoolean === 'boolean') {
    question.correctBoolean = raw.correctBoolean;
  }
  if (typeof raw.referenceAnswer === 'string') question.referenceAnswer = raw.referenceAnswer;
  if (typeof raw.explanation === 'string') question.explanation = raw.explanation;
  if (typeof raw.evidenceQuote === 'string') question.evidenceQuote = raw.evidenceQuote;
  return question;
}

function parseSprintSubmission(raw: unknown): SprintSubmissionView | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (!isRecord(raw)) {
    return null;
  }
  const questions: SprintQuestion[] = [];
  if (Array.isArray(raw.questions)) {
    for (const q of raw.questions) {
      const parsed = parseSprintQuestion(q);
      if (parsed === null) {
        return null;
      }
      questions.push(parsed);
    }
  }
  return {
    answeredAtMs: finiteNumberOrZero(raw.answeredAtMs),
    answers: Array.isArray(raw.answers)
      ? raw.answers.filter((item): item is Record<string, unknown> => isRecord(item))
      : [],
    correctCount: finiteNumberOrZero(raw.correctCount),
    effectiveElapsedSec: finiteNumberOrZero(raw.effectiveElapsedSec),
    score: finiteNumberOrZero(raw.score),
    eligibleForLeaderboard: raw.eligibleForLeaderboard === true,
    rank: typeof raw.rank === 'number' && Number.isFinite(raw.rank) ? raw.rank : null,
    bonusPoints: finiteNumberOrZero(raw.bonusPoints),
    questions,
  };
}

function parseSprintLeaderboard(raw: unknown): SprintLeaderboardEntry[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const entries: SprintLeaderboardEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.memberId !== 'string') {
      return null;
    }
    entries.push({
      rank: finiteNumberOrZero(item.rank),
      memberId: item.memberId,
      displayName: typeof item.displayName === 'string' ? item.displayName : '',
      avatarHue: finiteNumberOrZero(item.avatarHue),
      score: finiteNumberOrZero(item.score),
      correctCount: finiteNumberOrZero(item.correctCount),
      effectiveElapsedSec: finiteNumberOrZero(item.effectiveElapsedSec),
      bonusPoints: finiteNumberOrZero(item.bonusPoints),
    });
  }
  return entries;
}

function parseSprintCurrent(status: number, data: unknown): ClubApiResult<SprintCurrentResponse> | null {
  if (!isRecord(data) || typeof data.ok !== 'boolean') {
    return null;
  }
  const sprint = data.sprint === null || data.sprint === undefined ? null : parseSprintEvent(data.sprint);
  if (data.sprint !== null && data.sprint !== undefined && sprint === null) {
    return null;
  }
  const questions: SprintQuestion[] = [];
  if (Array.isArray(data.questions)) {
    for (const q of data.questions) {
      const parsed = parseSprintQuestion(q);
      if (parsed === null) {
        return null;
      }
      questions.push(parsed);
    }
  }
  const leaderboard = parseSprintLeaderboard(data.leaderboard ?? []);
  if (leaderboard === null) {
    return null;
  }
  let timer: SprintTimerInfo | null = null;
  if (isRecord(data.timer)) {
    timer = {
      startedAtMs: finiteNumberOrZero(data.timer.startedAtMs),
      deadlineMs: finiteNumberOrZero(data.timer.deadlineMs),
      remainingMs: finiteNumberOrZero(data.timer.remainingMs),
    };
  }
  const stateRaw = data.memberState;
  const memberState: SprintMemberState | null =
    stateRaw === 'not_started' ||
    stateRaw === 'in_progress' ||
    stateRaw === 'submitted' ||
    stateRaw === 'missed'
      ? stateRaw
      : null;
  const rewardsRaw = isRecord(data.rewards) ? data.rewards : {};
  const rulesRaw = isRecord(data.rules) ? data.rules : {};
  return {
    ok: true,
    status,
    data: {
      ok: true,
      serverNowMs: finiteNumberOrZero(data.serverNowMs),
      sprint,
      memberState,
      submission: parseSprintSubmission(data.submission),
      questions,
      timer,
      leaderboard,
      rewards: {
        first: finiteNumberOrZero(rewardsRaw.first),
        second: finiteNumberOrZero(rewardsRaw.second),
        third: finiteNumberOrZero(rewardsRaw.third),
      },
      rules: {
        questionCount: finiteNumberOrZero(rulesRaw.questionCount),
        baseSeconds: finiteNumberOrZero(rulesRaw.baseSeconds),
        graceSeconds: finiteNumberOrZero(rulesRaw.graceSeconds),
      },
    },
  };
}

function parseSprintStart(status: number, data: unknown): ClubApiResult<SprintStartResponse> | null {
  if (!isRecord(data)) {
    return null;
  }
  const sprint = parseSprintEvent(data.sprint);
  if (sprint === null) {
    return null;
  }
  const questions: SprintQuestion[] = [];
  if (Array.isArray(data.questions)) {
    for (const q of data.questions) {
      const parsed = parseSprintQuestion(q);
      if (parsed === null) {
        return null;
      }
      questions.push(parsed);
    }
  }
  return {
    ok: true,
    status,
    data: {
      ok: true,
      alreadySubmitted: data.alreadySubmitted === true,
      serverNowMs: finiteNumberOrZero(data.serverNowMs),
      sprint,
      startedAtMs: finiteNumberOrZero(data.startedAtMs),
      deadlineMs: finiteNumberOrZero(data.deadlineMs),
      remainingMs: finiteNumberOrZero(data.remainingMs),
      questions,
      submission: parseSprintSubmission(data.submission),
    },
  };
}

function parseSprintSubmit(status: number, data: unknown): ClubApiResult<SprintSubmitResponse> | null {
  if (!isRecord(data)) {
    return null;
  }
  const sprint = parseSprintEvent(data.sprint);
  if (sprint === null) {
    return null;
  }
  const leaderboard = parseSprintLeaderboard(data.leaderboard ?? []);
  if (leaderboard === null) {
    return null;
  }
  return {
    ok: true,
    status,
    data: {
      ok: true,
      alreadySubmitted: data.alreadySubmitted === true,
      serverNowMs: finiteNumberOrZero(data.serverNowMs),
      sprint,
      submission: parseSprintSubmission(data.submission),
      leaderboard,
    },
  };
}
