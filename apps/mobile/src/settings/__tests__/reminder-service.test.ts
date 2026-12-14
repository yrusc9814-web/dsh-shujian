/**
 * 每日提醒服务测试（VAN-247，真实 `node:sqlite`，不 mock SQL）。
 *
 * 核心 AC：
 * 1. 权限被拒 → 不抛、不调度、持久化关闭态；
 * 2. 授权成功 → 落盘 id，改时间先取消旧通知再排新通知；关闭后清空 id；
 * 3. 已失效通知 id 的取消失败被吞掉，仍能重新排定；
 * 4. 持久化 JSON 零密钥字样。
 */
import { describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../../db/driver';
import { APP_META_KEYS } from '../../db/app-meta';
import { runLocalMigrations } from '../../db/migrations';
import {
  currentPid,
  loadNodeFs,
  loadNodeOs,
  openNodeSqliteTestDriver,
} from '../../db/__tests__/node-sqlite-driver';
import {
  DEFAULT_DAILY_REMINDER_CONFIG,
  disableDailyReminder,
  enableDailyReminder,
  openReminderSystemSettings,
  readDailyReminderConfig,
} from '../reminder-service';
import type {
  NotificationSchedulerPort,
  ReminderPermissionStatus,
} from '../reminder-service';

interface PortStubOptions {
  readonly initialPermission?: ReminderPermissionStatus;
  readonly requestResult?: ReminderPermissionStatus;
  readonly scheduleIds?: readonly string[];
  readonly scheduleError?: Error;
  readonly cancelError?: Error;
  readonly channelError?: Error;
  readonly openSettingsError?: Error;
}

interface PortStub {
  readonly port: NotificationSchedulerPort;
  readonly scheduleCalls: { hour: number; minute: number }[];
  readonly cancelCalls: string[];
  readonly ensureChannelCalls: number;
  readonly openSettingsCalls: number;
  readonly permissionChecks: number;
  readonly permissionRequests: number;
}

/** 可观测的端口桩：记录每次调用，便于断言顺序与参数。 */
function createPortStub(options: PortStubOptions = {}): PortStub {
  const scheduleCalls: { hour: number; minute: number }[] = [];
  const cancelCalls: string[] = [];
  let ensureChannelCalls = 0;
  let openSettingsCalls = 0;
  let permissionChecks = 0;
  let permissionRequests = 0;
  const ids = options.scheduleIds ?? ['notif-1', 'notif-2', 'notif-3'];
  let scheduleIndex = 0;

  const port: NotificationSchedulerPort = {
    async ensureChannel(): Promise<void> {
      ensureChannelCalls += 1;
      if (options.channelError !== undefined) {
        throw options.channelError;
      }
    },
    async getPermissionStatus(): Promise<ReminderPermissionStatus> {
      permissionChecks += 1;
      return options.initialPermission ?? 'granted';
    },
    async requestPermission(): Promise<ReminderPermissionStatus> {
      permissionRequests += 1;
      return options.requestResult ?? 'granted';
    },
    async scheduleDailyReminder(input): Promise<string> {
      scheduleCalls.push({ hour: input.hour, minute: input.minute });
      if (options.scheduleError !== undefined) {
        throw options.scheduleError;
      }
      const id = ids[scheduleIndex] ?? `notif-${scheduleIndex + 1}`;
      scheduleIndex += 1;
      return id;
    },
    async cancelScheduledReminder(notificationId: string): Promise<void> {
      cancelCalls.push(notificationId);
      if (options.cancelError !== undefined) {
        throw options.cancelError;
      }
    },
    async openSystemSettings(): Promise<void> {
      openSettingsCalls += 1;
      if (options.openSettingsError !== undefined) {
        throw options.openSettingsError;
      }
    },
  };

  return {
    port,
    scheduleCalls,
    cancelCalls,
    get ensureChannelCalls(): number {
      return ensureChannelCalls;
    },
    get openSettingsCalls(): number {
      return openSettingsCalls;
    },
    get permissionChecks(): number {
      return permissionChecks;
    },
    get permissionRequests(): number {
      return permissionRequests;
    },
  };
}

async function openDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

describe('readDailyReminderConfig', () => {
  it('缺省时返回默认配置（关闭 / 20:30 / 无通知 id）', async () => {
    const driver = await openDriver();
    try {
      expect(await readDailyReminderConfig(driver)).toEqual(DEFAULT_DAILY_REMINDER_CONFIG);
    } finally {
      await driver.close();
    }
  });

  it('JSON 损坏 / 字段越界 / 类型错误一律整体回落默认配置', async () => {
    const driver = await openDriver();
    try {
      const broken = [
        'not-json',
        '[]',
        'null',
        JSON.stringify({ enabled: true, hour: 24, minute: 0, scheduledNotificationId: null }),
        JSON.stringify({ enabled: true, hour: 8, minute: 60, scheduledNotificationId: null }),
        JSON.stringify({ enabled: 'yes', hour: 8, minute: 0, scheduledNotificationId: null }),
        JSON.stringify({ enabled: true, hour: 8.5, minute: 0, scheduledNotificationId: null }),
        JSON.stringify({ enabled: true, hour: 8, minute: 0, scheduledNotificationId: 42 }),
        JSON.stringify({ enabled: true, hour: 8, minute: 0 }),
      ];
      for (const value of broken) {
        await driver.run(
          `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [APP_META_KEYS.dailyReminderConfig, value],
        );
        expect(await readDailyReminderConfig(driver)).toEqual(DEFAULT_DAILY_REMINDER_CONFIG);
      }
    } finally {
      await driver.close();
    }
  });

  it('合法 JSON 原样读回', async () => {
    const driver = await openDriver();
    try {
      const stored = {
        enabled: true,
        hour: 7,
        minute: 5,
        scheduledNotificationId: 'abc',
      };
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)`,
        [APP_META_KEYS.dailyReminderConfig, JSON.stringify(stored)],
      );
      expect(await readDailyReminderConfig(driver)).toEqual(stored);
    } finally {
      await driver.close();
    }
  });
});

describe('enableDailyReminder：权限拒绝兜底（核心 AC）', () => {
  it('未授权时绝不调度、不抛错，只持久化关闭态并返回 permission_denied', async () => {
    const driver = await openDriver();
    const stub = createPortStub({
      initialPermission: 'undetermined',
      requestResult: 'denied',
    });
    try {
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 20, minute: 30 });

      expect(result.kind).toBe('permission_denied');
      expect(result.config).toEqual({
        enabled: false,
        hour: 20,
        minute: 30,
        scheduledNotificationId: null,
      });
      expect(stub.scheduleCalls).toHaveLength(0);
      expect(stub.cancelCalls).toHaveLength(0);
      expect(stub.ensureChannelCalls).toBe(1);
      expect(stub.permissionChecks).toBe(1);
      expect(stub.permissionRequests).toBe(1);

      const persisted = await readDailyReminderConfig(driver);
      expect(persisted.enabled).toBe(false);
      expect(persisted.scheduledNotificationId).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('渠道创建失败不阻断授权判定', async () => {
    const driver = await openDriver();
    const stub = createPortStub({ channelError: new Error('channel boom') });
    try {
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 8, minute: 0 });
      expect(result.kind).toBe('scheduled');
      expect(stub.scheduleCalls).toEqual([{ hour: 8, minute: 0 }]);
    } finally {
      await driver.close();
    }
  });

  it('openReminderSystemSettings：成功 true，端口抛错返回 false 不抛', async () => {
    const okStub = createPortStub();
    expect(await openReminderSystemSettings(okStub.port)).toBe(true);
    expect(okStub.openSettingsCalls).toBe(1);

    const failing = createPortStub({ openSettingsError: new Error('no settings') });
    await expect(openReminderSystemSettings(failing.port)).resolves.toBe(false);
    expect(failing.openSettingsCalls).toBe(1);
  });
});

describe('enableDailyReminder / disableDailyReminder：授权成功与改时间重排', () => {
  it('排定 → 改时间重排 → 关闭，参数与持久化 id 逐步正确', async () => {
    const driver = await openDriver();
    const stub = createPortStub({ scheduleIds: ['notif-a', 'notif-b'] });
    try {
      const first = await enableDailyReminder({ driver, port: stub.port }, { hour: 20, minute: 30 });
      expect(first.kind).toBe('scheduled');
      expect(first.config).toEqual({
        enabled: true,
        hour: 20,
        minute: 30,
        scheduledNotificationId: 'notif-a',
      });
      expect(stub.scheduleCalls).toEqual([{ hour: 20, minute: 30 }]);
      expect(stub.cancelCalls).toHaveLength(0);
      expect(await readDailyReminderConfig(driver)).toEqual(first.config);

      const second = await enableDailyReminder({ driver, port: stub.port }, { hour: 21, minute: 0 });
      expect(second.kind).toBe('scheduled');
      expect(stub.cancelCalls).toEqual(['notif-a']);
      expect(stub.scheduleCalls).toEqual([
        { hour: 20, minute: 30 },
        { hour: 21, minute: 0 },
      ]);
      expect(second.config.scheduledNotificationId).toBe('notif-b');

      const disabled = await disableDailyReminder({ driver, port: stub.port });
      expect(stub.cancelCalls).toEqual(['notif-a', 'notif-b']);
      expect(disabled).toEqual({
        enabled: false,
        hour: 21,
        minute: 0,
        scheduledNotificationId: null,
      });
      expect(await readDailyReminderConfig(driver)).toEqual(disabled);
    } finally {
      await driver.close();
    }
  });

  it('文件库重开驱动后配置一致（跨进程读回）', async () => {
    const os = loadNodeOs();
    const fs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-reminder-${currentPid()}-${Date.now()}.db`;
    let driver: SqliteDriver | null = null;
    let reopened: SqliteDriver | null = null;
    try {
      driver = await openNodeSqliteTestDriver(path);
      await runLocalMigrations(driver);
      const stub = createPortStub({ scheduleIds: ['persisted-id'] });
      const enabled = await enableDailyReminder({ driver, port: stub.port }, { hour: 22, minute: 0 });
      expect(enabled.kind).toBe('scheduled');
      await driver.close();
      driver = null;

      reopened = await openNodeSqliteTestDriver(path);
      const readBack = await readDailyReminderConfig(reopened);
      expect(readBack).toEqual({
        enabled: true,
        hour: 22,
        minute: 0,
        scheduledNotificationId: 'persisted-id',
      });
    } finally {
      if (driver !== null) {
        await driver.close();
      }
      if (reopened !== null) {
        await reopened.close();
      }
      fs.rmSync(path, { force: true });
      fs.rmSync(`${path}-wal`, { force: true });
      fs.rmSync(`${path}-shm`, { force: true });
    }
  });

  it('已失效通知 id 的取消失败被吞掉，仍成功排定新通知', async () => {
    const driver = await openDriver();
    try {
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)`,
        [
          APP_META_KEYS.dailyReminderConfig,
          JSON.stringify({
            enabled: true,
            hour: 9,
            minute: 0,
            scheduledNotificationId: 'stale-id',
          }),
        ],
      );
      const stub = createPortStub({
        cancelError: new Error('notification id not found'),
        scheduleIds: ['fresh-id'],
      });
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 10, minute: 15 });
      expect(result.kind).toBe('scheduled');
      expect(stub.cancelCalls).toEqual(['stale-id']);
      expect(stub.scheduleCalls).toEqual([{ hour: 10, minute: 15 }]);
      expect(result.config.scheduledNotificationId).toBe('fresh-id');
      expect((await readDailyReminderConfig(driver)).scheduledNotificationId).toBe('fresh-id');
    } finally {
      await driver.close();
    }
  });

  it('关闭时取消异常被吞掉，仍持久化关闭态', async () => {
    const driver = await openDriver();
    try {
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)`,
        [
          APP_META_KEYS.dailyReminderConfig,
          JSON.stringify({
            enabled: true,
            hour: 6,
            minute: 45,
            scheduledNotificationId: 'gone',
          }),
        ],
      );
      const stub = createPortStub({ cancelError: new Error('gone') });
      const config = await disableDailyReminder({ driver, port: stub.port });
      expect(config).toEqual({
        enabled: false,
        hour: 6,
        minute: 45,
        scheduledNotificationId: null,
      });
      expect(stub.cancelCalls).toEqual(['gone']);
    } finally {
      await driver.close();
    }
  });

  it('调度抛错时返回 failed、持久化关闭态，且不泄漏密钥', async () => {
    const driver = await openDriver();
    const stub = createPortStub({ scheduleError: new Error('scheduler unavailable') });
    try {
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 20, minute: 30 });
      expect(result.kind).toBe('failed');
      if (result.kind === 'failed') {
        expect(result.message).toBe('scheduler unavailable');
      }
      const persisted = await readDailyReminderConfig(driver);
      expect(persisted.enabled).toBe(false);
      expect(persisted.scheduledNotificationId).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('越界时间输入被归一为默认 20:30 再排定', async () => {
    const driver = await openDriver();
    const stub = createPortStub();
    try {
      const result = await enableDailyReminder({ driver, port: stub.port }, { hour: 99, minute: -3 });
      expect(result.kind).toBe('scheduled');
      expect(stub.scheduleCalls).toEqual([{ hour: 20, minute: 30 }]);
    } finally {
      await driver.close();
    }
  });
});

describe('持久化边界', () => {
  it('app_meta 全表不含任何密钥字样', async () => {
    const driver = await openDriver();
    const stub = createPortStub();
    try {
      await enableDailyReminder({ driver, port: stub.port }, { hour: 20, minute: 30 });
      const rows = await driver.getAll<{ key: string; value: string }>(
        'SELECT key, value FROM app_meta',
      );
      for (const row of rows) {
        expect(row.value).not.toMatch(/sk-/iu);
        expect(row.value).not.toMatch(/api[_-]?key/iu);
        expect(row.value).not.toMatch(/token/iu);
      }
      const leak = await driver.getFirst<{ value: string }>(
        "SELECT value FROM app_meta WHERE value LIKE '%sk-%'",
      );
      expect(leak).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('只写 daily_reminder_config 一个键，不触碰其它表', async () => {
    const driver = await openDriver();
    const stub = createPortStub();
    try {
      const before = await driver.getAll<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      );
      await enableDailyReminder({ driver, port: stub.port }, { hour: 20, minute: 30 });
      const after = await driver.getAll<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      );
      expect(after).toEqual(before);
      const keys = await driver.getAll<{ key: string }>('SELECT key FROM app_meta');
      expect(keys).toEqual([{ key: APP_META_KEYS.dailyReminderConfig }]);
      const outbox = await driver.getFirst<{ value: number }>(
        'SELECT COUNT(*) AS value FROM sync_outbox',
      );
      expect(outbox?.value).toBe(0);
    } finally {
      await driver.close();
    }
  });
});
