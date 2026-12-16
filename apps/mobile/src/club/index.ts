/**
 * 书院模块公开出口（T-M4-B4）。
 *
 * 显式具名 re-export，不用 `export *`；
 * 当前阶段只有纯函数与视图模型，UI 组件由后续任务追加。
 */
export {
  POSTER_HUE_CHOICES,
  posterHueToDegrees,
  degreesToPosterHue,
  normalizeAvatarHueDegrees,
  describeAvatarHueLabel,
} from './avatar-hue';

export {
  CLUB_CODE_ALPHABET,
  CLUB_CODE_LENGTH,
  normalizeClubCode,
  formatClubCode,
  isClubCodeComplete,
} from './invite-code';

export {
  describeRateLock,
  describeJoinQueueCopy,
  describeClubApiError,
  formatInviteExpiry,
  formatTransferCodeHint,
  CLUB_MEMBER_LIMIT,
  INLINE_CONFIRM_RESET_MS,
  describeMemberRole,
  buildClubAdminOverviewView,
  describeInlineConfirmLabel,
  describeLogoutAllLabel,
  formatDeviceShortCode,
} from './view-model';

export type {
  RateLockView,
  ClubErrorLike,
  ClubMemberRoleLabel,
  ClubAdminMemberInput,
  ClubAdminInviteInput,
  ClubAdminOverviewInput,
  ClubAdminMemberView,
  ClubAdminInviteView,
  ClubAdminOverviewView,
} from './view-model';

export {
  resolveAdminError,
  parseAdminUploadPack,
  describeAdminUploadSuccess,
} from './admin-view-model';
export type {
  AdminErrorInput,
  AdminErrorDecision,
  AdminUploadPackMeta,
} from './admin-view-model';

export { ClubAdminOverlay } from './ClubAdminOverlay';
export type { ClubAdminOverlayProps } from './ClubAdminOverlay';
