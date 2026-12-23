/**
 * 两段式书院凭证与元数据存储（T-M4-B3 / VAN-251 / VAN-252）。
 *
 * 红线：
 * - 90 天 Bearer Token 只允许写入 `SecretKeyValueStore`（键名
 *   `glint.club.session_token`），绝不进入 `app_meta` 或任何 SQLite 表，
 *   绝不出现在错误消息 / 日志 / 返回值以外的持久层；
 * - 读取安全存储失败一律降级为「无 Token」，不抛给调用方；
 * - `401` 降级只清理安全存储里的 Token，**绝不动 SQLite 里的任何学习数据**；
 * - 本文件平台无关（只面向 `ai-config-store.ts` 的纯接口），Node Vitest 可跑。
 */
import {
  assertSecureStoreKey,
  type SecretKeyValueStore,
} from '../ai/ai-config-store';
import { readSyncCursor } from '../db/app-meta';
import type { SqliteDriver, SqliteTransactionExecutor } from '../db/driver';
import { countPendingSyncOutbox } from '../db/outbox';

/** 安全存储里的书院会话 Token 键名（仅允许 `[A-Za-z0-9._-]`）。 */
export const CLUB_SESSION_TOKEN_SECRET = 'glint.club.session_token';

/** 书院成员公开资料（非敏感，落 `app_meta.club_member_profile`）。 */
export interface ClubMemberProfile {
  readonly memberId: string;
  readonly displayName: string;
  readonly role: string;
  readonly avatarHue: number;
  readonly clubName: string | null;
  readonly expiresAtMs: number | null;
}

/** Bootstrap 封印状态（落 `app_meta.club_bootstrap_state`）。 */
export interface ClubBootstrapState {
  readonly memberId: string;
  readonly deviceId: string | null;
  readonly cutoffLocalSeq: number | null;
  readonly sealed: boolean;
  readonly sealedAtMs: number | null;
}

/** `bindClubSession` 入参。 */
export interface BindClubSessionInput {
  readonly serverUrl: string;
  readonly token: string;
  readonly member: ClubMemberProfile;
  readonly nowMs?: number;
  /**
   * F-01 轻量防呆：本机已绑定旧身份时是否允许换绑为新 memberId。
   *
   * 缺省 `false`：若 `previousProfile.memberId !== profile.memberId` 且本机已有
   * 旧成员资料，则拦截并抛出 `ClubAccountSwitchRequiredError`，避免亲友登出后
   * 误用邀请码建新号而非换机码恢复。显式确认后传 `true` 才允许换绑，
   * 并在同一事务内归零同步游标与书院缓存（绝不删除本机书籍 / 笔记 / outbox）。
   */
  readonly allowAccountSwitch?: boolean;
}

/** F-01：换绑新成员需要二次确认时抛出的受控错误。 */
export class ClubAccountSwitchRequiredError extends Error {
  readonly errorCode = 'auth.member_mismatch' as const;
  readonly previousMemberId: string;
  readonly nextMemberId: string;
  constructor(previousMemberId: string, nextMemberId: string) {
    super('本机已绑定旧书友身份，找回老号请用换机码；确需换新身份请再次确认。');
    this.name = 'ClubAccountSwitchRequiredError';
    this.previousMemberId = previousMemberId;
    this.nextMemberId = nextMemberId;
  }
}

/** 同步连接状态摘要（供设置页 / 诊断消费，不含明文 Token）。 */
export interface ClubSyncStatus {
  readonly configured: boolean;
  readonly serverUrl: string | null;
  readonly member: ClubMemberProfile | null;
  readonly hasToken: boolean;
  readonly bootstrapSealed: boolean;
  readonly pendingOutboxCount: number;
  readonly lastServerSeq: number;
  readonly clientInstallId: string;
}

const META_SERVER_URL = 'club_server_url';
const META_MEMBER_PROFILE = 'club_member_profile';
const META_BOOTSTRAP_STATE = 'club_bootstrap_state';

function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error('书院服务地址不能为空');
  }
  return trimmed.replace(/\/+$/u, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMemberProfile(raw: string | null): ClubMemberProfile | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }
    const memberId = parsed.memberId;
    const displayName = parsed.displayName;
    if (typeof memberId !== 'string' || memberId.trim().length === 0) {
      return null;
    }
    if (typeof displayName !== 'string') {
      return null;
    }
    const role = typeof parsed.role === 'string' ? parsed.role : 'member';
    const avatarHue =
      typeof parsed.avatarHue === 'number' && Number.isFinite(parsed.avatarHue)
        ? Math.trunc(parsed.avatarHue)
        : 200;
    const clubName = typeof parsed.clubName === 'string' ? parsed.clubName : null;
    const expiresAtMs =
      typeof parsed.expiresAtMs === 'number' && Number.isFinite(parsed.expiresAtMs)
        ? Math.trunc(parsed.expiresAtMs)
        : null;
    return {
      memberId,
      displayName,
      role,
      avatarHue,
      clubName,
      expiresAtMs,
    };
  } catch {
    return null;
  }
}

function parseBootstrapState(raw: string | null): ClubBootstrapState | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }
    if (typeof parsed.memberId !== 'string' || parsed.memberId.trim().length === 0) {
      return null;
    }
    const deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId : null;
    const cutoffLocalSeq =
      typeof parsed.cutoffLocalSeq === 'number' &&
      Number.isSafeInteger(parsed.cutoffLocalSeq) &&
      parsed.cutoffLocalSeq >= 0
        ? parsed.cutoffLocalSeq
        : null;
    const sealed = parsed.sealed === true;
    const sealedAtMs =
      typeof parsed.sealedAtMs === 'number' &&
      Number.isFinite(parsed.sealedAtMs) &&
      parsed.sealedAtMs >= 0
        ? Math.trunc(parsed.sealedAtMs)
        : null;
    return { memberId: parsed.memberId, deviceId, cutoffLocalSeq, sealed, sealedAtMs };
  } catch {
    return null;
  }
}

async function readMetaString(
  executor: SqliteTransactionExecutor,
  key: string,
): Promise<string | null> {
  const row = await executor.getFirst<{ readonly value: string }>(
    'SELECT value FROM app_meta WHERE key = ?',
    [key],
  );
  return row?.value ?? null;
}

async function writeMetaString(
  executor: SqliteTransactionExecutor,
  key: string,
  value: string,
  nowMs: number,
): Promise<void> {
  await executor.run(
    `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    [key, value, nowMs],
  );
}

/** 读取书院服务地址（未配置返回 null）。 */
export async function readClubServerUrl(driver: SqliteDriver): Promise<string | null> {
  const raw = await readMetaString(driver, META_SERVER_URL);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.replace(/\/+$/u, '') : null;
}

/** 读取书院成员资料（未配置 / 坏 JSON 返回 null）。 */
export async function readClubMemberProfile(
  driver: SqliteDriver,
): Promise<ClubMemberProfile | null> {
  return parseMemberProfile(await readMetaString(driver, META_MEMBER_PROFILE));
}

/** 读取 Bootstrap 封印状态（未配置 / 坏 JSON 返回 null）。 */
export async function readClubBootstrapState(
  driver: SqliteDriver,
): Promise<ClubBootstrapState | null> {
  return parseBootstrapState(await readMetaString(driver, META_BOOTSTRAP_STATE));
}

/** 在事务内写入 Bootstrap 封印状态。 */
export async function writeClubBootstrapState(
  executor: SqliteTransactionExecutor,
  state: ClubBootstrapState,
  nowMs: number = Date.now(),
): Promise<void> {
  const normalized: ClubBootstrapState = {
    memberId: state.memberId,
    deviceId: state.deviceId,
    cutoffLocalSeq: state.cutoffLocalSeq,
    sealed: state.sealed,
    sealedAtMs: state.sealedAtMs,
  };
  await writeMetaString(executor, META_BOOTSTRAP_STATE, JSON.stringify(normalized), nowMs);
}

/**
 * 读取书院会话 Token（只读安全存储）。
 *
 * 任何读取异常（Keystore 被清 / 系统异常 / 键名非法）一律降级返回 null，
 * 绝不把异常抛给调用方，也绝不把明文打进错误消息。
 */
export async function readClubSessionToken(
  secretStore: SecretKeyValueStore,
): Promise<string | null> {
  try {
    const key = assertSecureStoreKey(CLUB_SESSION_TOKEN_SECRET);
    const token = await secretStore.getSecret(key);
    if (typeof token !== 'string') {
      return null;
    }
    const trimmed = token.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * 绑定书院会话：写入服务地址 + 成员资料（`app_meta`）+ Token（安全存储）。
 *
 * 写入顺序：先写安全存储、再写 `app_meta` 事务；元数据写入失败时回滚 Token。
 * 切换了 `memberId` 时重置 `club_bootstrap_state`（新成员需重新走历史封印）。
 */
export async function bindClubSession(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  input: BindClubSessionInput,
): Promise<ClubMemberProfile> {
  const serverUrl = normalizeServerUrl(input.serverUrl);
  const token = input.token.trim();
  if (token.length === 0) {
    throw new Error('书院会话令牌不能为空');
  }
  const memberId = input.member.memberId.trim();
  if (memberId.length === 0) {
    throw new Error('书院成员标识不能为空');
  }
  const nowMs = input.nowMs ?? Date.now();
  const profile: ClubMemberProfile = {
    memberId,
    displayName: input.member.displayName,
    role: input.member.role,
    avatarHue: input.member.avatarHue,
    clubName: input.member.clubName,
    expiresAtMs: input.member.expiresAtMs,
  };
  // F-01 轻量防呆：在写安全存储之前先做身份预检，被拦截时零副作用。
  const preexistingProfile = await readClubMemberProfile(driver);
  const preexistingServerUrl = await readClubServerUrl(driver);
  const accountChanged =
    preexistingProfile !== null && preexistingProfile.memberId !== profile.memberId;
  if (accountChanged && input.allowAccountSwitch !== true) {
    throw new ClubAccountSwitchRequiredError(preexistingProfile.memberId, profile.memberId);
  }
  const serverChanged =
    preexistingServerUrl !== null && preexistingServerUrl !== serverUrl;
  const shouldResetCursorAndCache =
    accountChanged || serverChanged || input.allowAccountSwitch === true;
  const key = assertSecureStoreKey(CLUB_SESSION_TOKEN_SECRET);
  let previousToken: string | null = null;
  try {
    previousToken = await secretStore.getSecret(key);
  } catch {
    previousToken = null;
  }
  await secretStore.setSecret(key, token);

  try {
    await driver.withTransaction(async (tx) => {
      await writeMetaString(tx, META_SERVER_URL, serverUrl, nowMs);
      await writeMetaString(tx, META_MEMBER_PROFILE, JSON.stringify(profile), nowMs);
      if (shouldResetCursorAndCache) {
        // 换服 / 显式确认换绑新成员：同一事务内清封印状态、归零同步游标并清书院缓存。
        // 绝不删除本机书籍、章节、划线、错题或 sync_outbox / sync_acked_events 学习记录。
        await tx.run('DELETE FROM app_meta WHERE key = ?', [META_BOOTSTRAP_STATE]);
        await tx.run(
          'INSERT INTO sync_cursor (id, last_server_seq, updated_at_ms) VALUES (1, 0, ?) '
            + 'ON CONFLICT(id) DO UPDATE SET last_server_seq = 0, updated_at_ms = excluded.updated_at_ms',
          [nowMs],
        );
        await tx.run('DELETE FROM club_overview_cache');
        await tx.run('DELETE FROM club_peer_highlights_cache');
        await tx.run('DELETE FROM sync_deferred_book_states');
      }
    });
  } catch (error) {
    // 元数据事务失败：尝试回滚安全存储里的 Token，再抛出原始错误。
    try {
      if (previousToken !== null && previousToken.length > 0) {
        await secretStore.setSecret(key, previousToken);
      } else {
        await secretStore.deleteSecret(key);
      }
    } catch {
      // 回滚失败：吞掉，保留原始错误。
    }
    throw error;
  }
  return profile;
}

/**
 * 清除书院会话 Token（`401` 降级专用）。
 *
 * 仅删除安全存储里的 Token；**不触碰任何 SQLite 学习表 / 账本表**。
 */
export async function clearClubSessionToken(
  secretStore: SecretKeyValueStore,
): Promise<void> {
  const key = assertSecureStoreKey(CLUB_SESSION_TOKEN_SECRET);
  await secretStore.deleteSecret(key);
}

/**
 * 更新本地成员资料里的角色（院长移交 / 被移除降级后调用）。
 *
 * 只改 `app_meta.club_member_profile` 的 `role` 字段，其余字段原样保留；
 * 未加入书院（无资料）返回 null，绝不抛错、绝不动 Token 与学习数据。
 */
export async function updateClubMemberProfileRole(
  driver: SqliteDriver,
  role: string,
  nowMs: number = Date.now(),
): Promise<ClubMemberProfile | null> {
  return driver.withTransaction(async (tx) => {
    const profile = parseMemberProfile(await readMetaString(tx, META_MEMBER_PROFILE));
    if (profile === null) {
      return null;
    }
    const next: ClubMemberProfile = { ...profile, role };
    await writeMetaString(tx, META_MEMBER_PROFILE, JSON.stringify(next), nowMs);
    return next;
  });
}

/** 成员角色同步结果（UX-04：院长移交 / 被移除后自动降级）。 */
export interface ClubRoleSyncResult {
  readonly profile: ClubMemberProfile | null;
  readonly previousRole: string | null;
  readonly changed: boolean;
}

/**
 * 按服务端最新角色同步本地成员资料（UX-04：院长移交 / 被移除后自动降级）。
 *
 * - 无本地资料返回 `profile: null, changed: false`；
 * - 角色为空串或与本地一致时不写 SQLite，返回 `changed: false`；
 * - 仅在角色变化时更新 `app_meta.club_member_profile.role`，其余字段原样保留，
 *   绝不触碰 Token 与学习数据、绝不抛错。
 */
export async function syncClubMemberProfileRole(
  driver: SqliteDriver,
  role: string,
  nowMs: number = Date.now(),
): Promise<ClubRoleSyncResult> {
  const normalized = typeof role === 'string' ? role.trim() : '';
  return driver.withTransaction(async (tx) => {
    const profile = parseMemberProfile(await readMetaString(tx, META_MEMBER_PROFILE));
    if (profile === null) {
      return { profile: null, previousRole: null, changed: false };
    }
    if (normalized.length === 0 || profile.role === normalized) {
      return { profile, previousRole: profile.role, changed: false };
    }
    const next: ClubMemberProfile = { ...profile, role: normalized };
    await writeMetaString(tx, META_MEMBER_PROFILE, JSON.stringify(next), nowMs);
    return { profile: next, previousRole: profile.role, changed: true };
  });
}

/**
 * 读取同步连接状态摘要（供设置页 / 诊断消费，不含明文 Token）。
 */
export async function readClubSyncStatus(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
): Promise<ClubSyncStatus> {
  const serverUrl = await readClubServerUrl(driver);
  const member = await readClubMemberProfile(driver);
  const bootstrap = await readClubBootstrapState(driver);
  const token = await readClubSessionToken(secretStore);
  const pendingOutboxCount = await countPendingSyncOutbox(driver);
  const lastServerSeq = await readSyncCursor(driver);
  const installRow = await readMetaString(driver, 'client_install_id');
  return {
    configured: serverUrl !== null && member !== null,
    serverUrl,
    member,
    hasToken: token !== null,
    bootstrapSealed: bootstrap?.sealed === true,
    pendingOutboxCount,
    lastServerSeq,
    clientInstallId: installRow ?? '',
  };
}
