/**
 * 书院纯视图模型（T-M4-B4，无 React / RN / DB 依赖）。
 *
 * 全部为纯函数：文案、错误映射、院长管理页视图模型都在这里确定性生成，
 * 供 UI 层直接消费并在 Node 测试环境 100% 覆盖。
 */
import { degreesToPosterHue } from './avatar-hue';
import type { PosterHue } from '@glint/core';

// ---------------------------------------------------------------------------
// 兑换限流锁
// ---------------------------------------------------------------------------

/** 兑换限流锁描述。 */
export interface RateLockView {
  readonly locked: boolean;
  readonly remainingMs: number;
  readonly remainingMinutes: number;
  readonly message: string;
}

const UNLOCKED: RateLockView = {
  locked: false,
  remainingMs: 0,
  remainingMinutes: 0,
  message: '',
};

function isFiniteMs(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * 兑换限流锁状态：未锁定 / 已过期 / 无效输入一律返回未锁定视图。
 *
 * `remainingMinutes` 至少为 1，避免「还剩 0 分钟」的歧义。
 */
export function describeRateLock(
  lockedUntilMs: number | null | undefined,
  nowMs: number,
): RateLockView {
  if (!isFiniteMs(lockedUntilMs) || !isFiniteMs(nowMs) || lockedUntilMs <= nowMs) {
    return UNLOCKED;
  }
  const remainingMs = lockedUntilMs - nowMs;
  const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  return {
    locked: true,
    remainingMs,
    remainingMinutes,
    message: `兑换通道已暂时锁定，约 ${remainingMinutes} 分钟后恢复，请稍后再试或联系院长`,
  };
}

// ---------------------------------------------------------------------------
// 加入书院文案
// ---------------------------------------------------------------------------

/** 加入书院前对本地待同步记录的安抚文案。 */
export function describeJoinQueueCopy(pendingOutboxCount: number): string {
  const pending =
    typeof pendingOutboxCount === 'number' &&
    Number.isSafeInteger(pendingOutboxCount) &&
    pendingOutboxCount > 0
      ? pendingOutboxCount
      : 0;
  return pending > 0
    ? `${pending} 条本地学习记录已妥善保存，加入书院后自动无损同步`
    : '本机暂无待同步记录，加入书院后会自动与云端对齐';
}

// ---------------------------------------------------------------------------
// 统一错误文案
// ---------------------------------------------------------------------------

/** 书院 API 错误的最小结构化输入。 */
export interface ClubErrorLike {
  readonly kind: string;
  readonly errorCode: string | null;
  readonly message: string;
  readonly lockedUntilMs?: number | null;
}

/** 错误码 → 温和文案的兜底。 */
const FALLBACK_ERROR_MESSAGE = '操作没有成功，请稍后重试';

/** 频控兜底文案。 */
const RATE_LIMIT_FALLBACK_MESSAGE = '操作太频繁，请稍后再试';

/**
 * 书院 API 错误 → 统一温和中文文案。
 *
 * 结构化错误码优先，`kind` 兜底，最后回落到后端 message；
 * 频控类错误若 `lockedUntilMs` 仍有效则展示剩余分钟。
 */
export function describeClubApiError(error: ClubErrorLike, nowMs: number): string {
  const code = error.errorCode;
  if (code === 'auth.temp_locked') {
    return isFiniteMs(error.lockedUntilMs) && error.lockedUntilMs > nowMs
      ? describeRateLock(error.lockedUntilMs, nowMs).message
      : error.message.trim() || RATE_LIMIT_FALLBACK_MESSAGE;
  }
  if (error.kind === 'http' && isFiniteMs(error.lockedUntilMs) && error.lockedUntilMs > nowMs) {
    return describeRateLock(error.lockedUntilMs, nowMs).message;
  }
  if (error.kind === 'network') {
    return '网络未连通，请稍后重试';
  }
  if (error.kind === 'timeout') {
    return '请求超时，请稍后重试';
  }
  if (code === 'auth.invite_invalid') {
    return '邀请码无效或已过期，请向院长确认';
  }
  if (code === 'auth.transfer_invalid') {
    return '换机码无效或已过期，请重新生成';
  }
  if (code === 'auth.bootstrap_forbidden') {
    return '建院密钥不正确，或书院已经创建';
  }
  if (code === 'auth.session_ended' || error.kind === 'unauthorized') {
    return '会话已失效，请重新加入书院';
  }
  if (code === 'auth.not_bound' || error.kind === 'not_bound') {
    return '当前尚未加入书院';
  }
  if (code === 'auth.member_mismatch') {
    return '本机已绑定旧书友身份，找回老号请用换机码；确需换新身份请再次确认。';
  }
  if (code === 'club.poke_daily_limit') {
    return '今天已经拍过这位书友啦，明天再来打招呼吧。';
  }
  if (code === 'import.pack_version_downgrade') {
    return '云端已有更高版本的书包，不能降级上传';
  }
  if (code === 'import.pack_id_mismatch') {
    return '书包编号与目标不一致，请重新选择文件';
  }
  if (code === 'import.corrupted_file') {
    return '书架文件不完整，请重新获取';
  }
  return error.message.trim() || FALLBACK_ERROR_MESSAGE;
}

// ---------------------------------------------------------------------------
// 到期文案
// ---------------------------------------------------------------------------

/** 邀请码到期提示。 */
export function formatInviteExpiry(expiresAtMs: number, nowMs: number): string {
  if (!isFiniteMs(expiresAtMs) || !isFiniteMs(nowMs) || expiresAtMs <= nowMs) {
    return '已过期';
  }
  const remainingMs = expiresAtMs - nowMs;
  if (remainingMs >= 3_600_000) {
    const hours = Math.max(1, Math.ceil(remainingMs / 3_600_000));
    return `剩余 ${hours} 小时`;
  }
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  return `剩余 ${minutes} 分钟`;
}

/** 换机码输入提示。 */
export function formatTransferCodeHint(expiresAtMs: number, nowMs: number): string {
  if (!isFiniteMs(expiresAtMs) || !isFiniteMs(nowMs) || expiresAtMs <= nowMs) {
    return '换机码已过期，请重新生成';
  }
  const minutes = Math.max(1, Math.ceil((expiresAtMs - nowMs) / 60_000));
  return `${minutes} 分钟内有效，请在新设备切到“换机码恢复”输入`;
}

// ---------------------------------------------------------------------------
// 院长管理视图模型
// ---------------------------------------------------------------------------

/** 书院成员上限。 */
export const CLUB_MEMBER_LIMIT = 10;

/** 行内二次确认的复位窗口（毫秒）。 */
export const INLINE_CONFIRM_RESET_MS = 3000;

/** 成员角色中文标签。 */
export type ClubMemberRoleLabel = '院长' | '书友';

/** 院长管理页成员输入。 */
export interface ClubAdminMemberInput {
  readonly id: string;
  readonly displayName: string;
  readonly role: string;
  readonly avatarHue: number;
  readonly status: string;
  readonly activeSessions: number;
}

/** 院长管理页邀请码输入。 */
export interface ClubAdminInviteInput {
  readonly id: string;
  readonly note: string | null;
  readonly createdByMemberId: string;
  readonly expiresAtMs: number;
  readonly createdAtMs: number;
}

/** 院长管理页总览输入。 */
export interface ClubAdminOverviewInput {
  readonly members: readonly ClubAdminMemberInput[];
  readonly invites: readonly ClubAdminInviteInput[];
  readonly rateLimit: {
    readonly redeemLockedUntilMs: number;
    readonly windowFailureCount: number;
  };
}

/** 成员行视图。 */
export interface ClubAdminMemberView {
  readonly id: string;
  readonly displayName: string;
  readonly hue: PosterHue;
  readonly roleLabel: ClubMemberRoleLabel;
  readonly isSelf: boolean;
  readonly isAdmin: boolean;
  readonly activeSessions: number;
  readonly sessionLabel: string;
  readonly removable: boolean;
  readonly transferable: boolean;
}

/** 邀请码行视图。 */
export interface ClubAdminInviteView {
  readonly id: string;
  readonly note: string;
  readonly noteLabel: string;
  readonly expiresAtMs: number;
  readonly expiryLabel: string;
  readonly createdByMemberId: string;
}

/** 院长管理页总览视图。 */
export interface ClubAdminOverviewView {
  readonly activeCount: number;
  readonly memberLimit: number;
  readonly memberQuotaLabel: string;
  readonly windowFailureCount: number;
  readonly lock: RateLockView;
  readonly activeMembers: readonly ClubAdminMemberView[];
  readonly invites: readonly ClubAdminInviteView[];
}

/** 角色码 → 中文标签。 */
export function describeMemberRole(role: string): ClubMemberRoleLabel {
  return role === 'admin' ? '院长' : '书友';
}

function safeHueDegrees(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function safeSessionCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * 院长管理页总览视图模型：过滤非 active 成员、生成行视图与配额文案。
 *
 * 成员只保留 `status === 'active'`；自身不可移出也不可转让；
 * 邀请码备注空值统一显示「未备注」。
 */
export function buildClubAdminOverviewView(
  overview: ClubAdminOverviewInput,
  options: { readonly selfMemberId: string; readonly nowMs: number },
): ClubAdminOverviewView {
  const nowMs = options.nowMs;
  const memberViews: ClubAdminMemberView[] = [];
  for (const member of overview.members) {
    if (member.status !== 'active') {
      continue;
    }
    const isSelf = member.id === options.selfMemberId;
    const isAdmin = member.role === 'admin';
    memberViews.push({
      id: member.id,
      displayName: member.displayName,
      hue: degreesToPosterHue(safeHueDegrees(member.avatarHue)),
      roleLabel: describeMemberRole(member.role),
      isSelf,
      isAdmin,
      activeSessions: safeSessionCount(member.activeSessions),
      sessionLabel: `${safeSessionCount(member.activeSessions)} 台设备`,
      removable: !isSelf,
      transferable: !isSelf && !isAdmin,
    });
  }

  const inviteViews: ClubAdminInviteView[] = overview.invites.map((invite) => {
    const note = typeof invite.note === 'string' ? invite.note.trim() : '';
    return {
      id: invite.id,
      note,
      noteLabel: note || '未备注',
      expiresAtMs: invite.expiresAtMs,
      expiryLabel: formatInviteExpiry(invite.expiresAtMs, nowMs),
      createdByMemberId: invite.createdByMemberId,
    };
  });

  const activeCount = memberViews.length;
  return {
    activeCount,
    memberLimit: CLUB_MEMBER_LIMIT,
    memberQuotaLabel: `${activeCount} / ${CLUB_MEMBER_LIMIT}`,
    windowFailureCount: safeSessionCount(overview.rateLimit.windowFailureCount),
    lock: describeRateLock(overview.rateLimit.redeemLockedUntilMs, nowMs),
    activeMembers: memberViews,
    invites: inviteViews,
  };
}

/** 行内确认按钮文案。 */
export function describeInlineConfirmLabel(kind: 'remove' | 'transfer', pending: boolean): string {
  if (kind === 'remove') {
    return pending ? '确认移出？' : '移出书院';
  }
  return pending ? '确认转让院长？' : '转让院长';
}

/** 「退出全部设备」按钮文案。 */
export function describeLogoutAllLabel(confirming: boolean): string {
  return confirming ? '再次点击确认退出全部设备' : '退出我的全部设备';
}

/** 设备短码：安装 id 前 8 位；空值回落「本机设备」。 */
export function formatDeviceShortCode(clientInstallId: string): string {
  const trimmed = typeof clientInstallId === 'string' ? clientInstallId.trim() : '';
  return trimmed.length > 0 ? trimmed.slice(0, 8) : '本机设备';
}

