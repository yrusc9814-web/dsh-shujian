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
  readClubMemberProfile,
  readClubServerUrl,
  readClubSessionToken,
  updateClubMemberProfileRole,
  type ClubMemberProfile,
} from './club-config-store';
import {
  ClubApiClient,
  type ClubAdminOverviewResponse,
  type ClubApiError,
  type ClubApiResult,
  type CloudPackManifestEntry,
  type TransferCodeResponse,
} from './club-api-client';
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
  input: { readonly serverUrl: string },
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
      ...(options?.now !== undefined ? { nowMs: options.now() } : {}),
    });
  } catch {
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
    { serverUrl: input.serverUrl },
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
    { serverUrl: input.serverUrl },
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
    { serverUrl: input.serverUrl },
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
