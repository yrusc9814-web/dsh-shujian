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
    ? `${pending} 条学习记录已保存在本机，加入书院后会自动同步`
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
  readonly status?: number | null;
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
  // 结构化错误码都不认识时，再按 HTTP 状态兜底（404/405 多为地址打不开）。
  if (error.kind === 'http' && typeof error.status === 'number' && Number.isFinite(error.status)) {
    if (error.status === 404 || error.status === 405) {
      return '书院地址打不开，请核对亲友发来的地址';
    }
    if (error.status >= 500 && error.status <= 599) {
      return '书院服务暂时不可用，请稍后再试';
    }
    return '请求没有成功，请稍后再试';
  }
  if (error.kind === 'invalid_response') {
    return '书院地址打不开，请核对亲友发来的地址';
  }
  return error.message.trim() || FALLBACK_ERROR_MESSAGE;
}

/** 加入书院错误的归属字段。 */
export type JoinErrorField = 'serverUrl' | 'inviteCode' | 'nickname' | 'general';

/** `describeJoinError` 的返回：错误落在哪个框 + 人话文案。 */
export interface JoinErrorView {
  readonly field: JoinErrorField;
  readonly message: string;
}

/** HTTP 状态 → 加入表单字段的归属判定（404/405 视为地址打不开）。 */
function joinFieldForHttpError(error: ClubErrorLike): JoinErrorView {
  const status = typeof error.status === 'number' && Number.isFinite(error.status) ? error.status : null;
  if (status === 404 || status === 405 || error.kind === 'invalid_response') {
    return { field: 'serverUrl', message: '书院地址打不开，请核对亲友发来的地址' };
  }
  if (status !== null && status >= 500 && status <= 599) {
    return { field: 'general', message: '书院服务暂时不可用，请稍后再试' };
  }
  return { field: 'general', message: '请求没有成功，请稍后再试' };
}

/**
 * 加入书院失败 → 归属字段 + 人话文案。
 *
 * 结构化错误码优先；网络 / 超时归为 general；HTTP 404/405、invalid_response
 * 归为 serverUrl；5xx 归为 general；`auth.member_mismatch` 保留二次确认文案；
 * 其余回落 `describeClubApiError`（general）。
 */
export function describeJoinError(error: ClubErrorLike, nowMs: number): JoinErrorView {
  if (error.errorCode === 'auth.invite_invalid') {
    return { field: 'inviteCode', message: '邀请码不对或已过期，请找院长要一个新的' };
  }
  if (error.errorCode === 'auth.member_mismatch') {
    return {
      field: 'general',
      message: describeClubApiError(error, nowMs),
    };
  }
  if (error.kind === 'network') {
    return { field: 'general', message: '连不上网络，请检查网络后再试' };
  }
  if (error.kind === 'timeout') {
    return { field: 'general', message: '网络有点慢，请稍后再试' };
  }
  if (error.kind === 'http' || error.kind === 'invalid_response') {
    return joinFieldForHttpError(error);
  }
  return { field: 'general', message: describeClubApiError(error, nowMs) };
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

/** 合并后的「退出书院」按钮文案。 */
export const CLUB_LOGOUT_BUTTON_LABEL = '退出书院';

/** 退出书院二次确认的影响说明。 */
export const CLUB_LOGOUT_IMPACT_COPY =
  '本机的书和记录会保留，不再和书友同步；如需在其它手机上也退出，勾选『同时退出我所有设备』';

/** 退出书院确认框里的「同时退出我所有设备」选项文案。 */
export const CLUB_LOGOUT_ALL_OPTION_LABEL = '同时退出我所有设备';

/** 退出书院确认框的标题与按钮文案。 */
export const CLUB_LOGOUT_CONFIRM_TITLE = '退出书院';
export const CLUB_LOGOUT_CONFIRM_ACTION_LABEL = '确认退出';
export const CLUB_LOGOUT_CANCEL_LABEL = '取消';

/** 书院页离线提示（仅在展示缓存数据时出现）。 */
export const CLUB_OFFLINE_BANNER_COPY = '离线中，显示的是上次的数据';

/** 无缓存且离线时的空态文案（新绑定断网不渲染 0 人 / 0 分与空动态墙）。 */
export const CLUB_OFFLINE_EMPTY_COPY = '离线中，暂无缓存数据';

/** 无缓存且服务端异常（如 HTTP 503）时的空态文案。 */
export const CLUB_SERVER_EMPTY_COPY = '书院暂时连不上，请稍后重试';

/** 无缓存且登录失效（HTTP 401）时的空态文案。 */
export const CLUB_UNAUTHORIZED_EMPTY_COPY = '登录已失效，请到设置里重新加入';

/** 手动刷新提示文案。 */
export const CLUB_MANUAL_REFRESH_SYNCED_COPY = '已与书院同步';
export const CLUB_MANUAL_REFRESH_OFFLINE_COPY = '当前离线，联网后会自动同步';
export const CLUB_MANUAL_REFRESH_UNAUTHORIZED_COPY = '登录已失效，请到设置里重新加入';
export const CLUB_MANUAL_REFRESH_SERVER_COPY = '书院暂时连不上，请稍后重试';

/** `syncClubNow` 状态口径。 */
export type ClubSyncStatusKind = 'synced' | 'unauthorized' | 'offline' | 'not_configured';

/** 总览在线拉取失败口径（`none` 表示在线成功）。 */
export type ClubOverviewFetchFailure = 'none' | 'unauthorized' | 'offline' | 'error';

/** `useClubTab` 暴露的总览失败状态（区分离线 / 服务端异常 / 登录失效；在线成功归 `none`）。 */
export type ClubOverviewFailureState = 'none' | 'offline' | 'server' | 'unauthorized';

/** 手动刷新胶囊提示。 */
export interface ManualRefreshFeedback {
  readonly message: string;
  readonly tone: 'checkin' | 'poke';
  readonly ok: boolean;
}

/**
 * 手动刷新结果 → 胶囊提示（成功 / 离线失败 / 401 三分支）。
 *
 * 只有同步与总览都在线成功才提示「已与书院同步」；任一 401 优先提示重新加入；
 * 其余（网络失败 / 离线 / 服务端失败）一律不假报已同步。
 */
export function describeManualRefreshFeedback(input: {
  readonly syncStatus: ClubSyncStatusKind;
  readonly overviewFailure: ClubOverviewFetchFailure;
}): ManualRefreshFeedback {
  if (input.syncStatus === 'unauthorized' || input.overviewFailure === 'unauthorized') {
    return { message: CLUB_MANUAL_REFRESH_UNAUTHORIZED_COPY, tone: 'poke', ok: false };
  }
  if (input.syncStatus === 'synced' && input.overviewFailure === 'none') {
    return { message: CLUB_MANUAL_REFRESH_SYNCED_COPY, tone: 'checkin', ok: true };
  }
  // 5xx 服务端异常不是离线：明确提示书院暂时连不上，避免误报「当前离线」。
  if (input.overviewFailure === 'error') {
    return { message: CLUB_MANUAL_REFRESH_SERVER_COPY, tone: 'poke', ok: false };
  }
  return { message: CLUB_MANUAL_REFRESH_OFFLINE_COPY, tone: 'poke', ok: false };
}

/** 是否展示「离线中，暂无缓存数据」空态（无总览且处于离线）。 */
export function shouldShowClubOfflineEmptyState(input: {
  readonly hasOverview: boolean;
  readonly offline: boolean;
}): boolean {
  return input.offline && !input.hasOverview;
}

/** 首次无缓存失败空态种类。 */
export type ClubOverviewEmptyKind = 'offline' | 'server' | 'unauthorized';

/** 首次无缓存失败空态视图。 */
export interface ClubOverviewEmptyState {
  readonly kind: ClubOverviewEmptyKind | null;
  readonly copy: string | null;
  readonly showSettingsAction: boolean;
}

/**
 * 首次无缓存失败时的空态判定（UX-19）：
 * - 已有总览：不进入空态；
 * - 401 unauthorized：登录已失效空态 + 去设置；
 * - 5xx / 服务端异常 server：独立「暂时连不上」空态；
 * - 离线 offline：离线暂无缓存空态；
 * - 其余（尚未加载 / 在线成功）：不进入空态。
 */
export function resolveClubOverviewEmptyState(input: {
  readonly hasOverview: boolean;
  readonly offline: boolean;
  readonly overviewFailure: ClubOverviewFailureState;
}): ClubOverviewEmptyState {
  if (input.hasOverview) {
    return { kind: null, copy: null, showSettingsAction: false };
  }
  if (input.overviewFailure === 'unauthorized') {
    return {
      kind: 'unauthorized',
      copy: CLUB_UNAUTHORIZED_EMPTY_COPY,
      showSettingsAction: true,
    };
  }
  if (input.overviewFailure === 'server') {
    return { kind: 'server', copy: CLUB_SERVER_EMPTY_COPY, showSettingsAction: false };
  }
  if (input.overviewFailure === 'offline' || input.offline) {
    return { kind: 'offline', copy: CLUB_OFFLINE_EMPTY_COPY, showSettingsAction: false };
  }
  return { kind: null, copy: null, showSettingsAction: false };
}

/** 顶部状态 Chip 文案：首次无缓存失败时区分连接异常 / 登录失效 / 离线。 */
export function resolveClubStatusChipLabel(input: {
  readonly isAdmin: boolean;
  readonly hasOverview: boolean;
  readonly leaderCount: number;
  readonly offline: boolean;
  readonly overviewFailure: ClubOverviewFailureState;
}): string {
  if (input.isAdmin) {
    return '院长';
  }
  if (input.hasOverview) {
    return `${input.leaderCount} 人`;
  }
  if (input.overviewFailure === 'server') {
    return '连接异常';
  }
  if (input.overviewFailure === 'unauthorized') {
    return '登录失效';
  }
  if (input.offline) {
    return '离线';
  }
  return '同步中';
}

/** 设备短码：安装 id 前 8 位；空值返回空串（不展示任何设备标识）。 */
export function formatDeviceShortCode(clientInstallId: string): string {
  const trimmed = typeof clientInstallId === 'string' ? clientInstallId.trim() : '';
  return trimmed.length > 0 ? trimmed.slice(0, 8) : '';
}

// ---------------------------------------------------------------------------
// 展台调试与探针门禁（可用性修复 阻断-3）
// ---------------------------------------------------------------------------

/**
 * 展台调试与探针只在开发构建渲染：正式包整块不出现。
 *
 * `dev` 传 `__DEV__`；false（release）时欢迎态与绑定态都渲染 null。
 */
export function shouldRenderDevProbe(dev: boolean): boolean {
  return dev === true;
}

// ---------------------------------------------------------------------------
// 冲榜赛进行中卡片文案（可用性修复 阻断-1 文案部分）
// ---------------------------------------------------------------------------

/** 冲榜赛进行中卡片文案：明确倒计时不会暂停，引导回去接着答。 */
export interface SprintInProgressCopy {
  readonly statusLine: string;
  readonly buttonLabel: string;
}

/**
 * 进行中冲榜赛卡片文案：`remainingSeconds` 传**已经扣除宽限期的展示秒数**
 * （`use-club-tab` 用 `computeSprintDisplayRemainingSeconds` 统一口径）。
 * 宽限期只用于判定、不展示；这里再钳制到 0..300，避免任何调用方误传总剩余
 * 时把 05:30 / 05:15 露给用户。非法值一律显示 00:00。
 */
export function buildSprintInProgressCopy(remainingSeconds: number): SprintInProgressCopy {
  const total =
    typeof remainingSeconds === 'number' && Number.isFinite(remainingSeconds)
      ? Math.max(0, Math.floor(remainingSeconds))
      : 0;
  const safe = Math.min(300, total);
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  const countdown = `${`${minutes}`.padStart(2, '0')}:${`${seconds}`.padStart(2, '0')}`;
  return {
    statusLine: `倒计时进行中 · 剩余 ${countdown} · 回去接着答`,
    buttonLabel: '回去接着答',
  };
}

