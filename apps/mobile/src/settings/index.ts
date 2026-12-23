/**
 * 设置模块统一出口（VAN-247）。
 *
 * 只做显式具名 re-export，不用 `export *`：宿主从这里取覆盖层与提醒能力，
 * 不直连内部文件，避免路径散落。
 */
export { SettingsOverlay } from './SettingsOverlay';
export type { SettingsOverlayProps } from './SettingsOverlay';

export {
  DEFAULT_DAILY_REMINDER_CONFIG,
  REMINDER_CHANNEL_ID,
  REMINDER_NOTIFICATION_BODY,
  REMINDER_NOTIFICATION_TITLE,
  disableDailyReminder,
  enableDailyReminder,
  openReminderSystemSettings,
  readDailyReminderConfig,
} from './reminder-service';
export type {
  DailyReminderConfig,
  EnableDailyReminderResult,
  NotificationSchedulerPort,
  ReminderPermissionStatus,
  ReminderServiceDeps,
} from './reminder-service';

export { createExpoNotificationScheduler } from './expo-notification-port';

export {
  REMINDER_TIME_PRESETS,
  buildAiProviderChips,
  describeAiProvider,
  describeClubRoleLabel,
  describeClubSyncStatusLine,
  describeUnboundClubSyncLine,
  formatReminderTime,
  isReminderPresetSelected,
  maskStoredApiKey,
  normalizeJoinCodeInput,
  permissionGuidanceCopy,
  placeholderBaseUrl,
  placeholderModel,
  shiftReminderTime,
  summarizeSyncStatus,
  resolveInitialSectionScrollY,
} from './view-model';
export type {
  ReminderPreset,
  SettingsInitialSection,
  SyncStatusSummary,
} from './view-model';
