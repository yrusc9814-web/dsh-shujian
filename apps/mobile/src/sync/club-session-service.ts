/**
 * 书院鉴权 / 成员会话 / 院长管理编排层（T-M4-B4）。
 *
 * 统一约定（所有函数）：
 * - 先读 `readClubServerUrl` + `readClubSessionToken`，缺任一返回
 *   `kind: 'not_bound'` 错误（errorCode `auth.not_bound`）；
 * - 响应 `kind === 'unauthorized'` 时清安全存储里的 Token（异常吞掉），
 *   **绝不动 SQLite 学习数据**，再原样返回错误；
 * - 任何函数都不 throw：内部异常收敛为错误返回；
 * - 绝不在返回值 / 错误消息中输出明文 Token；
 * - URL 参数一律 `encodeURIComponent`。
 */
import type { SecretKeyValueStore } from '../ai/ai-config-store';
import type { SqliteDriver } from '../db/driver';
import {
  bindClubSession,
  clearClubSessionToken,
  ClubAccountSwitchRequiredError,
  readClubMemberProfile,
  readClubServerUrl,
  readClubSessionToken,
  readClubSyncStatus,
  syncClubMemberProfileRole,
  updateClubMemberProfileRole,
  type ClubMemberProfile,
} from './club-config-store';
import {
  ClubApiClient,
  type ClubAdminOverviewResponse,
  type ClubApiError,
  type ClubApiResult,
  type CloudPackManifestEntry,
  type ClubFeedItem,
  type ClubLeaderboardEntry,
  type ClubOverviewData,
  type ClubPeerHighlight,
  type ClubUnreadPoke,
  type CreateAdminSprintInput,
  type SprintAnswerInput,
  type SprintCurrentResponse,
  type SprintEventSummary,
  type SprintStartResponse,
  type SprintSubmitResponse,
  type TransferCodeResponse,
} from './club-api-client';
import {
  readClubOverviewCache,
  readClubPeerHighlightsCache,
  saveClubOverviewCache,
  saveClubPeerHighlightsCache,
} from './club-cache';
import { SyncEngine, type SyncNowResult } from './sync-engine';

/** 服务层可注入选项。 */
export interface ClubServiceOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly deviceLabel?: string;
}

/** 鉴权成功（加入 / 换机 / 建院）：绑定完成后已自动同步一轮。 */
export interface ClubAuthSuccess {
  readonly ok: true;
  readonly profile: ClubMemberProfile;
  readonly sync: SyncNowResult;
}

/** 鉴权编排结果。 */
export type ClubAuthOutcome = ClubAuthSuccess | ClubApiError;

/** F-01：把换绑拦截错误收敛为温和 ClubApiError（`auth.member_mismatch`）。 */
function accountSwitchError(error: unknown): ClubApiError | null {
  if (error instanceof ClubAccountSwitchRequiredError) {
    return {
      ok: false,
      kind: 'http',
      status: 409,
      errorCode: 'auth.member_mismatch',
      message: '本机已绑定旧书友身份，找回老号请用换机码；确需换新身份请再次确认。',
      lockedUntilMs: null,
    };
  }
  return null;
}

/** 本机登出成功。 */
export interface LogoutSuccess {
  readonly ok: true;
  readonly localTokenCleared: boolean;
  readonly serverConfirmed: boolean;
}

/** 本机登出结果（失败时保留服务端错误并附上本地清理状态）。 */
export type LogoutOutcome =
  | LogoutSuccess
  | (ClubApiError & { readonly localTokenCleared: boolean });

/** `auth.not_bound` 统一错误。 */
function notBoundError(): ClubApiError {
  return {
    ok: false,
    kind: 'not_bound',
    status: null,
    errorCode: 'auth.not_bound',
    message: '当前尚未加入书院',
    lockedUntilMs: null,
  };
}

/** 内部异常收敛为温和错误。 */
function internalError(message: string): ClubApiError {
  return {
    ok: false,
    kind: 'invalid_response',
    status: null,
    errorCode: 'sync.failed_retry',
    message,
    lockedUntilMs: null,
  };
}

/**
 * 受鉴权调用统一入口：解析 url + token，401 时清 Token（吞异常）。
 * 返回 null 表示缺 url/token（调用方返回 not_bound）。
 */
async function withAuthedClient<T>(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options: ClubServiceOptions | undefined,
  run: (client: ClubApiClient, token: string, serverUrl: string) => Promise<ClubApiResult<T>>,
): Promise<ClubApiResult<T> | null> {
  const serverUrl = await readClubServerUrl(driver);
  const token = await readClubSessionToken(secretStore);
  if (serverUrl === null || token === null) {
    return null;
  }
  let client: ClubApiClient;
  try {
    client = new ClubApiClient({
      baseUrl: serverUrl,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch {
    return null;
  }
  const result = await run(client, token, serverUrl);
  if (!result.ok && result.kind === 'unauthorized') {
    try {
      await clearClubSessionToken(secretStore);
    } catch {
      // 清 Token 失败也绝不抛、绝不动 SQLite 学习数据。
    }
  }
  return result;
}

/**
 * 尝试清除安全存储里的 Token；返回是否确实清理完成（异常吞掉、返回 false）。
 */
async function tryClearClubSessionToken(secretStore: SecretKeyValueStore): Promise<boolean> {
  try {
    await clearClubSessionToken(secretStore);
    return true;
  } catch {
    return false;
  }
}

/** 绑定后立即同步一轮（SyncEngine 401 自清 Token）。 */
async function runInitialSync(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options: ClubServiceOptions | undefined,
): Promise<SyncNowResult> {
  try {
    const engine = new SyncEngine({
      driver,
      secretStore,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { requestTimeoutMs: options.timeoutMs } : {}),
      ...(options?.now !== undefined ? { now: options.now } : {}),
    });
    return await engine.syncNow();
  } catch {
    return { status: 'offline', errorCode: 'sync.failed_retry' };
  }
}

/**
 * 尝试补 clubName：me 成功取服务端值；失败容忍，兜底旧本地 profile 或 null。
 */
async function resolveClubName(
  client: ClubApiClient,
  token: string,
  driver: SqliteDriver,
): Promise<string | null> {
  let clubName: string | null = null;
  try {
    const meResult = await client.me(token);
    if (meResult.ok) {
      clubName = meResult.data.clubName;
    }
  } catch {
    // 容忍 me 失败。
  }
  if (clubName !== null) {
    return clubName;
  }
  try {
    const previous = await readClubMemberProfile(driver);
    return previous?.clubName ?? null;
  } catch {
    return null;
  }
}

/** 鉴权成功 + 绑定 + 自动同步的公共尾部（绝不 throw，失败转为温和错误返回）。 */
async function finalizeAuth(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: { readonly serverUrl: string; readonly allowAccountSwitch?: boolean },
  token: string,
  expiresAtMs: number,
  member: { readonly id: string; readonly displayName: string; readonly role: string; readonly avatarHue: number },
  clubName: string | null,
  options: ClubServiceOptions | undefined,
): Promise<ClubAuthOutcome> {
  let profile: ClubMemberProfile;
  try {
    profile = await bindClubSession(driver, secretStore, {
      serverUrl: input.serverUrl,
      token,
      member: {
        memberId: member.id,
        displayName: member.displayName,
        role: member.role,
        avatarHue: member.avatarHue,
        clubName,
        expiresAtMs,
      },
      ...(input.allowAccountSwitch !== undefined ? { allowAccountSwitch: input.allowAccountSwitch } : {}),
      ...(options?.now !== undefined ? { nowMs: options.now() } : {}),
    });
  } catch (error) {
    const mismatch = accountSwitchError(error);
    if (mismatch !== null) {
      return mismatch;
    }
    // 绑定失败（极端：安全存储不可用）收敛为温和错误，绝不把 Token 写进错误文本。
    return internalError('书院会话绑定失败，请稍后重试');
  }
  const sync = await runInitialSync(driver, secretStore, options);
  return { ok: true, profile, sync };
}

/**
 * 邀请码加入书院：redeem → bind → 自动 syncNow。
 *
 * 兑换失败不绑定任何本地状态。
 */
export async function joinClubWithInvite(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: {
    serverUrl: string;
    code: string;
    displayName: string;
    avatarHue?: number;
    deviceLabel?: string;
    /** F-01：本机已有旧身份时，显式确认后才允许换绑为新成员。 */
    allowAccountSwitch?: boolean;
  },
  options?: ClubServiceOptions,
): Promise<ClubAuthOutcome> {
  // F-01 预检：邀请码永远创建新身份；本机已绑定旧身份且未显式确认时，
  // 在调用云端之前就拦截，绝不白烧邀请码、零副作用。
  if (input.allowAccountSwitch !== true) {
    try {
      const previous = await readClubMemberProfile(driver);
      if (previous !== null) {
        return {
          ok: false,
          kind: 'http',
          status: 409,
          errorCode: 'auth.member_mismatch',
          message: '本机已绑定旧书友身份，找回老号请用换机码；确需换新身份请再次确认。',
          lockedUntilMs: null,
        };
      }
    } catch {
      // 读取失败不拦截，交给后续 bindClubSession 的权威校验兜底。
    }
  }
  let client: ClubApiClient;
  try {
    client = new ClubApiClient({
      baseUrl: input.serverUrl,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch {
    return notBoundError();
  }
  const deviceLabel = input.deviceLabel ?? options?.deviceLabel;
  const redeem = await client.redeemInvite({
    code: input.code,
    displayName: input.displayName,
    ...(input.avatarHue !== undefined ? { avatarHue: input.avatarHue } : {}),
    ...(deviceLabel !== undefined ? { deviceLabel } : {}),
  });
  if (!redeem.ok) {
    return redeem;
  }
  const clubName = await resolveClubName(client, redeem.data.token, driver);
  return finalizeAuth(
    driver,
    secretStore,
    {
      serverUrl: input.serverUrl,
      ...(input.allowAccountSwitch !== undefined ? { allowAccountSwitch: input.allowAccountSwitch } : {}),
    },
    redeem.data.token,
    redeem.data.expiresAtMs,
    redeem.data.member,
    clubName,
    options,
  );
}

/**
 * 转移码换机恢复：redeem → bind → 自动 syncNow。
 *
 * 兑换失败不绑定任何本地状态。
 */
export async function recoverClubWithTransferCode(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: {
    serverUrl: string;
    code: string;
    revokeOtherSessions?: boolean;
    deviceLabel?: string;
    /** F-01：本机已有旧身份时，显式确认后才允许换绑为新成员。 */
    allowAccountSwitch?: boolean;
  },
  options?: ClubServiceOptions,
): Promise<ClubAuthOutcome> {
  let client: ClubApiClient;
  try {
    client = new ClubApiClient({
      baseUrl: input.serverUrl,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch {
    return notBoundError();
  }
  const deviceLabel = input.deviceLabel ?? options?.deviceLabel;
  const redeem = await client.redeemTransfer({
    code: input.code,
    ...(input.revokeOtherSessions !== undefined ? { revokeOtherSessions: input.revokeOtherSessions } : {}),
    ...(deviceLabel !== undefined ? { deviceLabel } : {}),
  });
  if (!redeem.ok) {
    return redeem;
  }
  const clubName = await resolveClubName(client, redeem.data.token, driver);
  return finalizeAuth(
    driver,
    secretStore,
    {
      serverUrl: input.serverUrl,
      ...(input.allowAccountSwitch !== undefined ? { allowAccountSwitch: input.allowAccountSwitch } : {}),
    },
    redeem.data.token,
    redeem.data.expiresAtMs,
    redeem.data.member,
    clubName,
    options,
  );
}

/**
 * 建院（bootstrap）：bootstrap → bind → 自动 syncNow。
 *
 * clubName 直接以 `input.clubName` 为准。
 */
export async function bootstrapNewClub(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: {
    serverUrl: string;
    bootstrapSecret: string;
    clubName: string;
    adminDisplayName: string;
    avatarHue?: number;
    deviceLabel?: string;
    /** F-01：本机已有旧身份时，显式确认后才允许换绑为新成员。 */
    allowAccountSwitch?: boolean;
  },
  options?: ClubServiceOptions,
): Promise<ClubAuthOutcome> {
  // F-01 预检：建院永远创建新院长身份；本机已绑定旧身份且未显式确认时直接拦截。
  if (input.allowAccountSwitch !== true) {
    try {
      const previous = await readClubMemberProfile(driver);
      if (previous !== null) {
        return {
          ok: false,
          kind: 'http',
          status: 409,
          errorCode: 'auth.member_mismatch',
          message: '本机已绑定旧书友身份，找回老号请用换机码；确需换新身份请再次确认。',
          lockedUntilMs: null,
        };
      }
    } catch {
      // 读取失败不拦截，交给后续 bindClubSession 的权威校验兜底。
    }
  }
  let client: ClubApiClient;
  try {
    client = new ClubApiClient({
      baseUrl: input.serverUrl,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch {
    return notBoundError();
  }
  const deviceLabel = input.deviceLabel ?? options?.deviceLabel;
  const bootstrap = await client.bootstrap({
    bootstrapSecret: input.bootstrapSecret,
    clubName: input.clubName,
    adminDisplayName: input.adminDisplayName,
    ...(input.avatarHue !== undefined ? { avatarHue: input.avatarHue } : {}),
    ...(deviceLabel !== undefined ? { deviceLabel } : {}),
  });
  if (!bootstrap.ok) {
    return bootstrap;
  }
  return finalizeAuth(
    driver,
    secretStore,
    {
      serverUrl: input.serverUrl,
      ...(input.allowAccountSwitch !== undefined ? { allowAccountSwitch: input.allowAccountSwitch } : {}),
    },
    bootstrap.data.token,
    bootstrap.data.expiresAtMs,
    bootstrap.data.member,
    input.clubName,
    options,
  );
}

/**
 * 手动触发一轮书院同步（不抛错；异常收敛为 offline）。
 */
export async function syncClubNow(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<SyncNowResult> {
  return runInitialSync(driver, secretStore, options);
}

/**
 * 注销当前设备：尽力通知服务端，无论如何清本地 Token。
 *
 * 绝不删 SQLite 学习数据；服务端不可达也视为本地已登出。
 */
export async function logoutCurrentDevice(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<LogoutOutcome> {
  const serverUrl = await readClubServerUrl(driver);
  const token = await readClubSessionToken(secretStore);
  let serverConfirmed = false;
  if (serverUrl !== null && token !== null) {
    try {
      const client = new ClubApiClient({
        baseUrl: serverUrl,
        ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      const result = await client.logout(token);
      serverConfirmed = result.ok;
    } catch {
      // 尽力通知：任何异常都吞掉。
    }
  }
  // 清 Token 失败也绝不抛；但返回的 localTokenCleared 必须如实反映清理结果。
  const localTokenCleared = await tryClearClubSessionToken(secretStore);
  return { ok: true, localTokenCleared, serverConfirmed };
}

/**
 * 注销本人全部设备：服务端确认成功（或会话已失效）才清本地 Token。
 *
 * 网络不通 / 服务端错误时**不清 Token**，避免误以为远端已吊销。
 */
export async function logoutAllMyDevices(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<LogoutOutcome> {
  const serverUrl = await readClubServerUrl(driver);
  const token = await readClubSessionToken(secretStore);
  if (serverUrl === null || token === null) {
    return { ...notBoundError(), localTokenCleared: false };
  }
  let result: ClubApiResult<{ ok: true }>;
  try {
    const client = new ClubApiClient({
      baseUrl: serverUrl,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    result = await client.logoutAll(token);
  } catch {
    return { ...internalError('注销全部设备时遇到问题，请稍后重试'), localTokenCleared: false };
  }
  if (result.ok) {
    const localTokenCleared = await tryClearClubSessionToken(secretStore);
    return { ok: true, localTokenCleared, serverConfirmed: true };
  }
  if (result.kind === 'unauthorized') {
    const localTokenCleared = await tryClearClubSessionToken(secretStore);
    return { ...result, localTokenCleared };
  }
  // network / timeout / http 等失败：不清 token（远端未确认吊销）。
  return { ...result, localTokenCleared: false };
}

/** 本人签发换机转移码。 */
export async function generateMyTransferCode(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<TransferCodeResponse>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.createTransferCode(token),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 院长总览。 */
export async function fetchAdminOverview(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<ClubAdminOverviewResponse>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.adminOverview(token),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 院长签发邀请码。 */
export async function createAdminInvite(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: { note?: string },
  options?: ClubServiceOptions,
): Promise<ClubApiResult<TransferCodeResponse>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.createInvite(token, input.note !== undefined ? { note: input.note } : undefined),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 院长作废邀请码。 */
export async function revokeAdminInvite(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  inviteId: string,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.revokeInvite(token, inviteId),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 院长解除限流。 */
export async function resetAdminRateLimit(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input?: { revokeOpenInvites?: boolean },
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.resetRateLimit(token, input),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 院长为成员代发转移码。 */
export async function issueMemberTransferCode(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  memberId: string,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<TransferCodeResponse>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.issueMemberTransferCode(token, memberId),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 院长移除成员。 */
export async function removeClubMember(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  memberId: string,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.removeMember(token, memberId),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/**
 * 院长移交所有权：服务端成功后把本地 profile 角色降为 `member`
 * （忽略本地更新异常，服务端结果为准）。
 */
export async function transferClubOwnership(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  toMemberId: string,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.transferOwnership(token, toMemberId),
  );
  if (outcome === null) {
    return notBoundError();
  }
  if (outcome.ok) {
    try {
      const nowMs = options?.now?.() ?? Date.now();
      await updateClubMemberProfileRole(driver, 'member', nowMs);
    } catch {
      // 本地降级失败不影响移交结果。
    }
  }
  return outcome;
}

/** 院长上传云书包（原始 `.glint.json` 文本直传）。 */
export async function uploadPackToClub(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: { packId: string; rawText: string },
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true; entry: CloudPackManifestEntry }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.uploadPack(token, input.packId, input.rawText),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/* ------------------------------------------------------------------ */
/* 书院总览 / 拍一拍 / 点赞 / 亲友划线（T-M4-B5a）                          */
/* ------------------------------------------------------------------ */

/** 书院总览结果（成功时附带数据来源：online 或 offline 缓存）。 */
export interface ClubOverviewOutcome {
  readonly ok: true;
  readonly status: number;
  readonly source: 'online' | 'cache';
  readonly data: ClubOverviewData;
  /**
   * 当前成员的最新角色（UX-04）：优先取在线总览 leaderboard 里本人行的 role，
   * 已写回本地 `club_member_profile`；回退缓存时取本地资料角色。
   */
  readonly selfRole: string | null;
}

/** 从总览 leaderboard 中解析本人最新角色并写回本地资料（失败静默，不阻塞总览）。 */
async function syncSelfRoleFromLeaderboard(
  driver: SqliteDriver,
  data: ClubOverviewData,
  nowMs: number,
): Promise<string | null> {
  try {
    const localProfile = await readClubMemberProfile(driver);
    if (localProfile === null) {
      return null;
    }
    const selfEntry = data.leaderboard.find((entry) => entry.memberId === localProfile.memberId) ?? null;
    if (selfEntry === null || typeof selfEntry.role !== 'string' || selfEntry.role.trim().length === 0) {
      return localProfile.role;
    }
    const synced = await syncClubMemberProfileRole(driver, selfEntry.role, nowMs);
    return synced.profile?.role ?? selfEntry.role;
  } catch {
    return null;
  }
}

/** 读取当前周书院总览：在线写穿缓存，断网回退 `club_overview_cache`。 */
export async function fetchClubOverview(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions & { readonly weekStart?: string },
): Promise<ClubOverviewOutcome | ClubApiError> {
  const weekStartInput = options?.weekStart;
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.clubOverview(token, weekStartInput),
  );
  if (outcome !== null && outcome.ok) {
    const data = outcome.data;
    const nowMs = options?.now?.() ?? Date.now();
    // UX-04：每次在线拉到最新总览，都核对本人在 leaderboard 中的最新 role 并写回本地。
    const selfRole = await syncSelfRoleFromLeaderboard(driver, data, nowMs);
    try {
      const weekStart = data.weekStart.length > 0 ? data.weekStart : (weekStartInput ?? '');
      if (weekStart.length > 0) {
        await saveClubOverviewCache(driver, {
          weekStart,
          clubName: data.clubName,
          isFrozen: data.isFrozen,
          serverNowMs: data.serverNowMs,
          shanghaiDate: data.shanghaiDate,
          leaderboard: data.leaderboard,
          feed: data.feed,
          unreadPokes: data.unreadPokes,
          unreadPokeCount: data.unreadPokeCount,
          updatedAtMs: nowMs,
        });
      }
    } catch {
      // 缓存写失败不影响在线结果。
    }
    return { ok: true, status: outcome.status, source: 'online', data, selfRole };
  }
  // 在线失败：断网 / 超时 / 5xx 回退缓存（401 不回退）。
  if (outcome !== null && outcome.kind !== 'network' && outcome.kind !== 'timeout' && outcome.kind !== 'http') {
    return outcome;
  }
  const cached = await readFallbackOverviewCache(driver, secretStore, weekStartInput);
  if (cached !== null) {
    let selfRole: string | null = null;
    try {
      selfRole = (await readClubMemberProfile(driver))?.role ?? null;
    } catch {
      selfRole = null;
    }
    return { ok: true, status: 200, source: 'cache', data: cached, selfRole };
  }
  if (outcome !== null) {
    return outcome;
  }
  return notBoundError();
}

/** 刷新当前成员角色的结果（UX-04）。 */
export interface ClubSelfRoleRefreshSuccess {
  readonly ok: true;
  readonly role: string;
  readonly changed: boolean;
  readonly profile: ClubMemberProfile | null;
}

/** 刷新当前成员角色结果 / 错误。 */
export type ClubSelfRoleRefreshOutcome = ClubSelfRoleRefreshSuccess | ClubApiError;

/**
 * 用 `/api/v1/auth/me` 核对当前成员最新 role 并写回本地（设置页刷新 / 立即同步时调用）。
 *
 * 401 清 Token（绝不动 SQLite 学习数据）；网络失败原样返回；绝不抛错。
 */
export async function refreshClubSelfRole(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<ClubSelfRoleRefreshOutcome> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.me(token),
  );
  if (outcome === null) {
    return notBoundError();
  }
  if (!outcome.ok) {
    return outcome;
  }
  const role = outcome.data.member.role;
  try {
    const nowMs = options?.now?.() ?? Date.now();
    const synced = await syncClubMemberProfileRole(driver, role, nowMs);
    return {
      ok: true,
      role: synced.profile?.role ?? role,
      changed: synced.changed,
      profile: synced.profile,
    };
  } catch {
    return internalError('书院成员角色同步失败，请稍后重试');
  }
}

/** 断网回退：读取 `club_overview_cache`（按指定 weekStart 或最新一周）。 */
async function readFallbackOverviewCache(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  weekStartInput?: string,
): Promise<ClubOverviewData | null> {
  try {
    const status = await readClubSyncStatus(driver, secretStore);
    if (status.member === null) {
      return null;
    }
    const record = await readOverviewCacheByWeek(driver, weekStartInput);
    if (record === null) {
      return null;
    }
    const leaderboard = record.leaderboard as readonly ClubLeaderboardEntry[];
    const feed = record.feed as readonly ClubFeedItem[];
    const unreadPokes = record.unreadPokes as readonly ClubUnreadPoke[];
    return {
      ok: true,
      clubName: record.clubName,
      weekStart: record.weekStart,
      isFrozen: record.isFrozen,
      serverNowMs: record.serverNowMs,
      shanghaiDate: record.shanghaiDate,
      leaderboard,
      feed,
      unreadPokes,
      unreadPokeCount: record.unreadPokeCount,
    };
  } catch {
    return null;
  }
}

/** 读某周缓存；未指定周时取最新一条。 */
async function readOverviewCacheByWeek(
  driver: SqliteDriver,
  weekStartInput?: string,
) {
  if (weekStartInput !== undefined && weekStartInput.length > 0) {
    return readClubOverviewCache(driver, weekStartInput);
  }
  const row = await driver.getFirst<{ readonly week_start: string }>(
    'SELECT week_start FROM club_overview_cache ORDER BY updated_at_ms DESC LIMIT 1',
  );
  if (row === null) {
    return null;
  }
  return readClubOverviewCache(driver, row.week_start);
}

/** 发送一次拍一拍（409 club.poke_daily_limit 已由客户端归一为 ClubApiError）。 */
export async function pokeClubMember(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  toMemberId: string,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true; pokeId: string; pokeDate: string }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.sendPoke(token, toMemberId),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 标记未读拍一拍为已读。 */
export async function markClubPokesRead(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  upToCreatedAtMs?: number,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true; markedCount: number }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.markPokesRead(token, upToCreatedAtMs),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 点赞 / 取消点赞一条书院打卡。 */
export async function toggleClubCheckinLike(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  checkinId: string,
  liked: boolean,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true; checkinId: string; liked: boolean; likeCount: number }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.toggleCheckinLike(token, checkinId, liked),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 读取某书包的同书院亲友共享划线（在线写穿缓存，断网回退缓存）。 */
export async function fetchBookPeerHighlights(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  packId: string,
  options?: ClubServiceOptions,
): Promise<
  ClubApiResult<{ ok: true; packId: string; highlights: readonly ClubPeerHighlight[]; source: 'online' | 'cache' }>
> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.bookPeerHighlights(token, packId),
  );
  if (outcome !== null && outcome.ok) {
    const highlights = outcome.data.highlights;
    try {
      await saveClubPeerHighlightsCache(
        driver,
        packId,
        highlights.map((item) => ({
          packId: item.packId.length > 0 ? item.packId : packId,
          highlightId: item.highlightId,
          memberId: item.memberId,
          displayName: item.displayName,
          avatarHue: item.avatarHue,
          packVersion: item.packVersion,
          chapterIndex: item.chapterIndex,
          paragraphIndex: item.paragraphIndex,
          chapterContentHash: item.chapterContentHash,
          quote: item.quote,
          userNote: item.userNote,
          updatedAtMs: item.updatedAtMs,
        })),
      );
    } catch {
      // 缓存写失败不影响在线结果。
    }
    return {
      ok: true,
      status: outcome.status,
      data: { ok: true, packId: outcome.data.packId, highlights, source: 'online' },
    };
  }
  if (outcome !== null && outcome.kind !== 'network' && outcome.kind !== 'timeout' && outcome.kind !== 'http') {
    return outcome;
  }
  try {
    const cached = await readClubPeerHighlightsCache(driver, packId);
    return {
      ok: true,
      status: 200,
      data: {
        ok: true,
        packId,
        highlights: cached.map((row) => ({
          highlightId: row.highlightId,
          memberId: row.memberId,
          displayName: row.displayName,
          avatarHue: row.avatarHue,
          packId: row.packId,
          packVersion: row.packVersion,
          chapterIndex: row.chapterIndex,
          paragraphIndex: row.paragraphIndex,
          chapterContentHash: row.chapterContentHash,
          quote: row.quote,
          userNote: row.userNote,
          updatedAtMs: row.updatedAtMs,
        })),
        source: 'cache',
      },
    };
  } catch {
    if (outcome !== null) {
      return outcome;
    }
    return notBoundError();
  }
}

/* ------------------------------------------------------------------ */
/* 周末限时冲榜赛（VAN-255）                                             */
/* ------------------------------------------------------------------ */

/** 院长发起周末冲榜赛。 */
export async function createClubSprint(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: CreateAdminSprintInput,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<{ ok: true; sprint: SprintEventSummary }>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.createAdminSprint(token, input),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 读取当前 / 最近一期冲榜赛。 */
export async function fetchCurrentSprint(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<SprintCurrentResponse>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.currentSprint(token),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 开启 / 续答冲榜赛（幂等返回服务端权威计时）。 */
export async function startClubSprint(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  sprintId: string,
  options?: ClubServiceOptions,
): Promise<ClubApiResult<SprintStartResponse>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.startSprint(token, sprintId),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}

/** 交卷冲榜赛（每人每期仅首次有效）。 */
export async function submitClubSprint(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  sprintId: string,
  input: { readonly answers: readonly SprintAnswerInput[]; readonly clientElapsedSeconds?: number },
  options?: ClubServiceOptions,
): Promise<ClubApiResult<SprintSubmitResponse>> {
  const outcome = await withAuthedClient(driver, secretStore, options, (client, token) =>
    client.submitSprint(token, sprintId, input),
  );
  if (outcome === null) {
    return notBoundError();
  }
  return outcome;
}
