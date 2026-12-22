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
  describeJoinError,
  formatInviteExpiry,
  formatTransferCodeHint,
  CLUB_MEMBER_LIMIT,
  INLINE_CONFIRM_RESET_MS,
  describeMemberRole,
  buildClubAdminOverviewView,
  describeInlineConfirmLabel,
  describeLogoutAllLabel,
  CLUB_LOGOUT_BUTTON_LABEL,
  CLUB_LOGOUT_IMPACT_COPY,
  CLUB_LOGOUT_ALL_OPTION_LABEL,
  CLUB_LOGOUT_CONFIRM_TITLE,
  CLUB_LOGOUT_CONFIRM_ACTION_LABEL,
  CLUB_LOGOUT_CANCEL_LABEL,
  CLUB_OFFLINE_BANNER_COPY,
  formatDeviceShortCode,
  shouldRenderDevProbe,
  buildSprintInProgressCopy,
} from './view-model';

export type {
  RateLockView,
  ClubErrorLike,
  JoinErrorField,
  JoinErrorView,
  ClubMemberRoleLabel,
  ClubAdminMemberInput,
  ClubAdminInviteInput,
  ClubAdminOverviewInput,
  ClubAdminMemberView,
  ClubAdminInviteView,
  ClubAdminOverviewView,
  SprintInProgressCopy,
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

// T-M4-B5a：真实书院页 / 周末冲榜赛 / 亲友划线分桶。
export { ClubTabView } from './ClubTabView';
export type { ClubTabViewProps } from './ClubTabView';
export { useClubTab, readLocalCheckinDates, resolveClubDriver } from './use-club-tab';
export {
  buildCalendarModel,
  CALENDAR_CHECKED_LEGEND_COPY,
  describeCalendarDayTap,
} from './calendar-view-model';
export type { ClubCalendarModel } from './calendar-view-model';
export type {
  ClubTabController,
  UseClubTabOptions,
} from './use-club-tab';
export { SprintQuizOverlay } from './SprintQuizOverlay';
export type { SprintQuizOverlayHandle, SprintQuizOverlayProps } from './SprintQuizOverlay';
export {
  buildSprintCardView,
  buildSprintQuestionOptions,
  computeSprintRemainingSeconds,
  countAnsweredQuestions,
  describeSprintWindow,
  formatShanghaiDateTime,
  formatSprintCountdown,
  readMonotonicNowMs,
  isSprintOptionSelected,
  isSprintTimerExpired,
  shouldShowSprintBadge,
  sprintScoreLabel,
  SPRINT_UI_MS,
} from './sprint-view-model';
export type { SprintCardView, SprintPhase, SprintQuizOptionView } from './sprint-view-model';
export { bucketPeerChapterHighlights, describePeerHighlightNote } from './peer-highlights';
export type { PeerHighlightBucketInput, PeerHighlightBuckets } from './peer-highlights';
