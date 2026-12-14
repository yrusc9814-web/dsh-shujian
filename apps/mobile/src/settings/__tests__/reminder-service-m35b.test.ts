/**
 * M3.5-B / M-17：每日提醒串行队列与权限回收清理。
 *
 * 覆盖：
 * - 并发调用严格串行（第二笔在第一笔落盘后才开始调度）；
 * - 权限被收回（`denied`）时先取消旧 `scheduledNotificationId`，再落盘关闭态；
 * - 快速「开 → 关」交错绝不留孤儿通知（系统里最多一条有效通知）。
 */
import { describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../../db/driver';
import { APP_META_KEYS } from '../../db/app-meta';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  disableDailyReminder,
  enableDailyReminder,
  readDailyReminderConfig,
} from '../reminder-service';
import type { NotificationSchedulerPort, ReminderPermissionStatus } from '../reminder-service';

/** 记录调用顺序的可观测端口。 */
interface OrderedStub {
  readonly port: NotificationSchedulerPort;
  readonly log: string[];
  readonly cancelCalls: string[];
  readonly scheduleCalls: { hour: number; minute: number }[];
}

function createOrderedStub(options: {
  readonly permission: ReminderPermissionStatus;
  readonly cancelError?: Error;
  /** 每次调度的人为延迟（毫秒），用来暴露并发交错。 */
  readonly scheduleDelayMs?: number;
}): OrderedStub {
  const log: string[] = [];
  const cancelCalls: string[] = [];
  const scheduleCalls: { hour: number; minute: number }[] = [];
  let index = 0;
  const port: NotificationSchedulerPort = {
    async ensureChannel(): Promise<void> {
      log.push('ensureChannel');
    },
    async getPermissionStatus(): Promise<ReminderPermissionStatus> {
      log.push('getPermissionStatus');
      return options.permission;
    },
    async requestPermission(): Promise<ReminderPermissionStatus> {
      log.push('requestPermission');
      return options.permission;
    },
    async scheduleDailyReminder(input): Promise<string> {
      log.push(`schedule:${input.hour}:${input.minute}`);
      scheduleCalls.push({ hour: input.hour, minute: input.minute });
      if (options.scheduleDelayMs !== undefined && options.scheduleDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.scheduleDelayMs));
      }
      index += 1;
      return `notif-${index}`;
    },
    async cancelScheduledReminder(notificationId: string): Promise<void> {
      log.push(`cancel:${notificationId}`);
      cancelCalls.push(notificationId);
      if (options.cancelError !== undefined) {
        throw options.cancelError;
      }
    },
    async openSystemSettings(): Promise<void> {
      log.push('openSystemSettings');
    },
  };
  return { port, log, cancelCalls, scheduleCalls };
}

async function openDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

async function seedExistingReminder(driver: SqliteDriver): Promise<void> {
  await driver.run(`INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)`, [
    APP_META_KEYS.dailyReminderConfig,
    JSON.stringify({
      enabled: true,
      hour: 21,
      minute: 15,
      scheduledNotificationId: 'orphan-1',
    }),
  ]);
}

describe('M-17 串行队列', () => {
  it('并发调用 enable 严格串行：第二笔在第一笔落盘之后才调度', async () => {
    const driver = await openDriver();
    const stub = createOrderedStub({ permission: 'granted', scheduleDelayMs: 30 });
    try {
      const first = enableDailyReminder({ driver, port: stub.port }, { hour: 8, minute: 0 });
      const second = enableDailyReminder({ driver, port: stub.port }, { hour: 9, minute: 0 });
      const [a, b] = await Promise.all([first, second]);
      expect(a.kind).toBe('scheduled');
      expect(b.kind).toBe('scheduled');
      // 两次调度按调用顺序执行（队列保证，不是交错）。
      expect(stub.scheduleCalls).toEqual([
        { hour: 8, minute: 0 },
        { hour: 9, minute: 0 },
      ]);
      // 第二笔开始时第一笔已落盘：第二笔取消的必须是第一笔排定的 id。
      expect(stub.cancelCalls).toEqual(['notif-1']);
      const persisted = await readDailyReminderConfig(driver);
      expect(persisted).toEqual({
        enabled: true,
        hour: 9,
        minute: 0,
        scheduledNotificationId: 'notif-2',
      });
    } finally {
      await driver.close();
    }
  });

  it('快速「开 → 关」串行执行：关闭时取消失控的正是最后排定的那条', async () => {
    const driver = await openDriver();
    const stub = createOrderedStub({ permission: 'granted', scheduleDelayMs: 20 });
    try {
      const enable = enableDailyReminder({ driver, port: stub.port }, { hour: 7, minute: 30 });
      const disable = disableDailyReminder({ driver, port: stub.port });
      const [enabled, disabled] = await Promise.all([enable, disable]);
      expect(enabled.kind).toBe('scheduled');
      expect(disabled.scheduledNotificationId).toBeNull();
      // 关闭必须取消「刚刚被开启」的那条通知，而不是旧值（无孤儿通知）。
      expect(stub.cancelCalls).toEqual(['notif-1']);
      const persisted = await readDailyReminderConfig(driver);
      expect(persisted.enabled).toBe(false);
      expect(persisted.scheduledNotificationId).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('某一笔失败不会卡死队列：后续操作照常执行', async () => {
    const driver = await openDriver();
    // 权限 denied：enable 走 permission_denied 分支（不抛），随后 disable 仍可执行。
    const stub = createOrderedStub({ permission: 'denied' });
    try {
      const denied = await enableDailyReminder({ driver, port: stub.port }, { hour: 6, minute: 0 });
      expect(denied.kind).toBe('permission_denied');
      const disabled = await disableDailyReminder({ driver, port: stub.port });
      expect(disabled.enabled).toBe(false);
      expect(stub.scheduleCalls).toEqual([]);
    } finally {
      await driver.close();
    }
  });
});

describe('M-17 权限回收清理', () => {
  it('权限被收回时先取消旧的 scheduledNotificationId，再落盘关闭态', async () => {
    const driver = await openDriver();
    const stub = createOrderedStub({ permission: 'denied' });
    try {
      await seedExistingReminder(driver);
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 19, minute: 0 });
      expect(result.kind).toBe('permission_denied');
      // 顺序：取消旧通知发生在落盘之前（log 里 getPermissionStatus 之后紧跟 cancel）。
      const cancelIndex = stub.log.indexOf('cancel:orphan-1');
      const permissionIndex = stub.log.lastIndexOf('getPermissionStatus');
      expect(cancelIndex).toBeGreaterThan(permissionIndex);
      expect(stub.cancelCalls).toEqual(['orphan-1']);
      expect(stub.scheduleCalls).toEqual([]);

      const persisted = await readDailyReminderConfig(driver);
      expect(persisted).toEqual({
        enabled: false,
        hour: 19,
        minute: 0,
        scheduledNotificationId: null,
      });
    } finally {
      await driver.close();
    }
  });

  it('旧 id 已失效（取消失败）时仍落盘关闭态，不抛错', async () => {
    const driver = await openDriver();
    const stub = createOrderedStub({
      permission: 'denied',
      cancelError: new Error('notification not found'),
    });
    try {
      await seedExistingReminder(driver);
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 19, minute: 0 });
      expect(result.kind).toBe('permission_denied');
      expect(stub.cancelCalls).toEqual(['orphan-1']);
      expect((await readDailyReminderConfig(driver)).scheduledNotificationId).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('从未排定过（id 为 null）时权限被拒不产生多余取消调用', async () => {
    const driver = await openDriver();
    const stub = createOrderedStub({ permission: 'denied' });
    try {
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 19, minute: 0 });
      expect(result.kind).toBe('permission_denied');
      expect(stub.cancelCalls).toEqual([]);
    } finally {
      await driver.close();
    }
  });
});
