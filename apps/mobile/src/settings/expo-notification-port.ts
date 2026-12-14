/**
 * `expo-notifications` 适配（VAN-247）。
 *
 * 平台红线：本文件是全仓库唯一接触 `expo-notifications` / `Linking` 的设置侧文件；
 * 模块顶层不调用任何原生 API（只在函数体内），保证 Metro 打包安全、Node 测试不误触。
 *
 * 能力边界（刻意不做的事）：
 * - 不申请精确闹钟、不读 / 不注册推送 token（`getExpoPushTokenAsync` / FCM 一律不碰）；
 * - 只排定**非精确**的每日本地通知（`DAILY` 触发器），提醒完全在本机触发。
 */
import * as Notifications from 'expo-notifications';
import { Linking, Platform } from 'react-native';

import {
  REMINDER_CHANNEL_ID,
  REMINDER_NOTIFICATION_BODY,
  REMINDER_NOTIFICATION_TITLE,
} from './reminder-service';
import type { NotificationSchedulerPort, ReminderPermissionStatus } from './reminder-service';

/** 把系统权限响应归一成三态（`granted` 优先，其次 `undetermined`，其余按拒绝处理）。 */
function toPermissionStatus(response: {
  readonly granted: boolean;
  readonly status: string;
}): ReminderPermissionStatus {
  if (response.granted === true) {
    return 'granted';
  }
  if (response.status === 'undetermined') {
    return 'undetermined';
  }
  return 'denied';
}

/** 基于 `expo-notifications` 的默认调度口。 */
export function createExpoNotificationScheduler(): NotificationSchedulerPort {
  return {
    async ensureChannel(): Promise<void> {
      if (Platform.OS !== 'android') {
        return;
      }
      await Notifications.setNotificationChannelAsync(REMINDER_CHANNEL_ID, {
        name: '每日轻读提醒',
        importance: Notifications.AndroidImportance.DEFAULT,
      });
    },

    async getPermissionStatus(): Promise<ReminderPermissionStatus> {
      return toPermissionStatus(await Notifications.getPermissionsAsync());
    },

    async requestPermission(): Promise<ReminderPermissionStatus> {
      return toPermissionStatus(await Notifications.requestPermissionsAsync());
    },

    async scheduleDailyReminder(input: {
      readonly hour: number;
      readonly minute: number;
    }): Promise<string> {
      const trigger: Notifications.DailyTriggerInput = {
        type: Notifications.SchedulableTriggerInputTypes.DAILY,
        hour: input.hour,
        minute: input.minute,
        ...(Platform.OS === 'android' ? { channelId: REMINDER_CHANNEL_ID } : {}),
      };
      return Notifications.scheduleNotificationAsync({
        content: {
          title: REMINDER_NOTIFICATION_TITLE,
          body: REMINDER_NOTIFICATION_BODY,
        },
        trigger,
      });
    },

    async cancelScheduledReminder(notificationId: string): Promise<void> {
      await Notifications.cancelScheduledNotificationAsync(notificationId);
    },

    async openSystemSettings(): Promise<void> {
      await Linking.openSettings();
    },
  };
}
