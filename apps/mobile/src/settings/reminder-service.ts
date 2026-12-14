/**
 * 本机每日非精确学习提醒（VAN-247）。
 *
 * 责任边界：
 * - 只做「读 / 写一份 `app_meta.daily_reminder_config` JSON + 调用注入的通知调度口」；
 * - 平台无关：本文件不 import 任何原生模块，唯一 I/O 是 `SqliteDriver` 与
 *   `NotificationSchedulerPort`，可在 Node Vitest 下用真实 `node:sqlite` + 桩端口跑通；
 * - 绝不写密钥 / 推送 token / FCM：只落 `{ enabled, hour, minute, scheduledNotificationId }`
 *   四个非敏感字段，权限本身仍由系统管理；
 * - 所有对外函数「不抛异常」：权限被拒、调度失败、系统设置打不开都收敛为返回值，
 *   由 UI 决定温和提示，绝不让设置页崩溃。
 *
 * 提醒是**非精确**的每日触发（`DAILY` 触发器），不使用精确闹钟，也不申请额外权限。
 */
import type { SqliteDriver } from '../db/driver';
import { APP_META_KEYS, readAppMeta, writeAppMeta } from '../db/app-meta';

/** Android 通知渠道 id（iOS 忽略渠道概念）。 */
export const REMINDER_CHANNEL_ID = 'daily-study-reminder';

/** 提醒标题。 */
export const REMINDER_NOTIFICATION_TITLE = '今日轻读';

/** 提醒正文。 */
export const REMINDER_NOTIFICATION_BODY = '留三分钟，读一段书见的句子。';

/** 每日提醒配置（持久化形态）。 */
export interface DailyReminderConfig {
  readonly enabled: boolean;
  /** 0..23。 */
  readonly hour: number;
  /** 0..59。 */
  readonly minute: number;
  /** 已排定的系统通知 id；未排定 / 已关闭为 null。 */
  readonly scheduledNotificationId: string | null;
}

/** 默认配置：关闭，20:30。 */
export const DEFAULT_DAILY_REMINDER_CONFIG: DailyReminderConfig = Object.freeze({
  enabled: false,
  hour: 20,
  minute: 30,
  scheduledNotificationId: null,
});

/** 通知权限三态（与系统 `PermissionStatus` 对齐，但保持平台无关）。 */
export type ReminderPermissionStatus = 'granted' | 'denied' | 'undetermined';

/** 通知调度端口：唯一由原生适配层实现的能力集合。 */
export interface NotificationSchedulerPort {
  /** 幂等创建 Android 通知渠道；iOS 直接 resolve。 */
  ensureChannel(): Promise<void>;
  getPermissionStatus(): Promise<ReminderPermissionStatus>;
  requestPermission(): Promise<ReminderPermissionStatus>;
  /** 排定每日提醒，返回系统通知 id。 */
  scheduleDailyReminder(input: { readonly hour: number; readonly minute: number }): Promise<string>;
  /** 取消指定系统通知（已失效 id 会 reject，调用方负责吞掉）。 */
  cancelScheduledReminder(notificationId: string): Promise<void>;
  /** 打开系统通知设置页。 */
  openSystemSettings(): Promise<void>;
}

/** 服务依赖。 */
export interface ReminderServiceDeps {
  readonly driver: SqliteDriver;
  readonly port: NotificationSchedulerPort;
  readonly nowMs?: number;
}

/** 开启结果。 */
export type EnableDailyReminderResult =
  | { readonly kind: 'scheduled'; readonly config: DailyReminderConfig }
  | { readonly kind: 'permission_denied'; readonly config: DailyReminderConfig }
  | { readonly kind: 'failed'; readonly config: DailyReminderConfig; readonly message: string };

function isValidHour(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23;
}

function isValidMinute(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 59;
}

/** 把任意时钟输入归一：非整数 / 越界一律回落默认 20:30。 */
function normalizeClock(hour: unknown, minute: unknown): { readonly hour: number; readonly minute: number } {
  if (isValidHour(hour) && isValidMinute(minute)) {
    return { hour, minute };
  }
  return {
    hour: DEFAULT_DAILY_REMINDER_CONFIG.hour,
    minute: DEFAULT_DAILY_REMINDER_CONFIG.minute,
  };
}

/**
 * 解析持久化 JSON：任一字段非法 / 越界 / 缺失都整体回落默认配置。
 *
 * 为什么不逐字段拼接：半新半旧的配置（例如 enabled=true 但时间越界）
 * 会让「提醒已开启」与真实调度状态错位，整体回落更安全。
 */
function parseStoredConfig(raw: string | null): DailyReminderConfig {
  if (raw === null) {
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
  if (
    !('enabled' in parsed) ||
    !('hour' in parsed) ||
    !('minute' in parsed) ||
    !('scheduledNotificationId' in parsed)
  ) {
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
  const { enabled, hour, minute, scheduledNotificationId } = parsed;
  if (typeof enabled !== 'boolean') {
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
  if (!isValidHour(hour) || !isValidMinute(minute)) {
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
  if (scheduledNotificationId !== null && typeof scheduledNotificationId !== 'string') {
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
  return { enabled, hour, minute, scheduledNotificationId };
}

/** 读取每日提醒配置；缺省 / 脏数据一律回落默认值，永不抛错。 */
export async function readDailyReminderConfig(driver: SqliteDriver): Promise<DailyReminderConfig> {
  try {
    return parseStoredConfig(await readAppMeta(driver, APP_META_KEYS.dailyReminderConfig));
  } catch {
    // 库尚未就绪 / 表缺失：按「未配置」处理，UI 展示关闭态即可。
    return DEFAULT_DAILY_REMINDER_CONFIG;
  }
}

/** 写单个 `app_meta` 键（JSON）。 */
async function writeDailyReminderConfig(
  driver: SqliteDriver,
  config: DailyReminderConfig,
  nowMs: number,
): Promise<void> {
  await writeAppMeta(
    driver,
    APP_META_KEYS.dailyReminderConfig,
    JSON.stringify({
      enabled: config.enabled,
      hour: config.hour,
      minute: config.minute,
      scheduledNotificationId: config.scheduledNotificationId,
    }),
    nowMs,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 模块级串行队列（M-17）。
 *
 * 为什么必须串行：快速连点开关 / 改完时间立刻退出再进设置页时，两次调度会
 * 并发跑「取消旧通知 → 排新通知 → 落盘」，交错执行就会留下无法管理的孤儿
 * 系统通知（旧 id 已从库里覆盖掉，但系统里仍然挂着）。所有 `enable*` /
 * `disable*` 都走这一条链，前一笔落盘完成后下一笔才开始。
 *
 * 队列本身吞掉异常：某一笔失败也绝不能卡死后续操作（对外函数本就不抛）。
 */
let reminderOpQueue: Promise<unknown> = Promise.resolve();

/** 把一次提醒操作串进行列，返回它自己的结果（异常同样向上保留给本笔调用）。 */
export function enqueueReminderOp<T>(fn: () => Promise<T>): Promise<T> {
  const next = reminderOpQueue.then(fn, fn);
  reminderOpQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** 授权判定：先查现状，非 granted 才请求；查询 / 请求异常都按「未授权」收敛。 */
async function resolvePermission(port: NotificationSchedulerPort): Promise<ReminderPermissionStatus> {
  let status: ReminderPermissionStatus;
  try {
    status = await port.getPermissionStatus();
  } catch {
    status = 'undetermined';
  }
  if (status === 'granted') {
    return status;
  }
  try {
    return await port.requestPermission();
  } catch {
    return 'denied';
  }
}

/**
 * 开启（或改时间重排）每日提醒。
 *
 * 顺序：建渠道 → 判权限 → 取消旧通知 → 排新通知 → 落盘。
 * 权限未授予时**绝不调度**；而且若库里还留着旧的 `scheduledNotificationId`
 * （用户在系统设置里收回了通知权限），必须先尽力取消那条孤儿通知，再持久化
 * 关闭态 —— 否则用户会收到一条自己以为已经关掉的提醒。
 * 调度抛错时持久化关闭态并返回 `failed`。任何分支都不抛异常。
 *
 * M-17：整笔操作串进模块级队列，快速开关 / 重进设置页绝不会并发调度。
 */
export async function enableDailyReminder(
  deps: ReminderServiceDeps,
  input: { readonly hour: number; readonly minute: number },
): Promise<EnableDailyReminderResult> {
  return enqueueReminderOp(() => runEnableDailyReminder(deps, input));
}

async function runEnableDailyReminder(
  deps: ReminderServiceDeps,
  input: { readonly hour: number; readonly minute: number },
): Promise<EnableDailyReminderResult> {
  const nowMs = deps.nowMs ?? Date.now();
  const { hour, minute } = normalizeClock(input.hour, input.minute);

  // 先读既有配置：权限被收回时要用它去清掉旧通知。
  const previous = await readDailyReminderConfig(deps.driver);

  // 渠道创建失败不阻断授权判定：权限状态始终以系统查询 / 请求为准。
  try {
    await deps.port.ensureChannel();
  } catch {
    // 忽略：Android 渠道已存在或系统拒绝时，后续权限查询仍可给出真实状态。
  }

  const status = await resolvePermission(deps.port);
  if (status !== 'granted') {
    // 权限被收回 / 从未授予：先取消旧通知（吞掉失效 id 异常），再落盘关闭态。
    if (previous.scheduledNotificationId !== null) {
      try {
        await deps.port.cancelScheduledReminder(previous.scheduledNotificationId);
      } catch {
        // 已失效 / 已被系统清理：清不掉也不影响写入关闭态。
      }
    }
    const config: DailyReminderConfig = {
      enabled: false,
      hour,
      minute,
      scheduledNotificationId: null,
    };
    try {
      await writeDailyReminderConfig(deps.driver, config, nowMs);
    } catch {
      // 落盘失败也不抛：返回值已表达「未开启」，UI 不会误以为已生效。
    }
    return { kind: 'permission_denied', config };
  }

  if (previous.scheduledNotificationId !== null) {
    try {
      await deps.port.cancelScheduledReminder(previous.scheduledNotificationId);
    } catch {
      // 已失效的通知 id（用户清过系统通知 / 重装）不影响后续重新排定。
    }
  }

  let scheduledNotificationId: string;
  try {
    scheduledNotificationId = await deps.port.scheduleDailyReminder({ hour, minute });
  } catch (error) {
    const config: DailyReminderConfig = {
      enabled: false,
      hour,
      minute,
      scheduledNotificationId: null,
    };
    try {
      await writeDailyReminderConfig(deps.driver, config, nowMs);
    } catch {
      // 同上：调度失败已由返回值表达，落盘异常不额外抛出。
    }
    return { kind: 'failed', config, message: errorMessage(error) };
  }

  const config: DailyReminderConfig = {
    enabled: true,
    hour,
    minute,
    scheduledNotificationId,
  };
  try {
    await writeDailyReminderConfig(deps.driver, config, nowMs);
  } catch (error) {
    // 已排定但无法记录 id：撤掉刚排的通知，避免留下无法管理的孤儿提醒。
    try {
      await deps.port.cancelScheduledReminder(scheduledNotificationId);
    } catch {
      // 取消失败也只能放弃：至少不把「未落盘」的配置当成已开启。
    }
    return {
      kind: 'failed',
      config: { enabled: false, hour, minute, scheduledNotificationId: null },
      message: errorMessage(error),
    };
  }
  return { kind: 'scheduled', config };
}

/**
 * 关闭每日提醒：取消已排定通知（吞掉失效 id 异常），持久化关闭态。
 *
 * M-17：与开启共用同一条串行队列，快速「关→开→关」绝不会交错留下孤儿通知。
 */
export async function disableDailyReminder(deps: ReminderServiceDeps): Promise<DailyReminderConfig> {
  return enqueueReminderOp(() => runDisableDailyReminder(deps));
}

async function runDisableDailyReminder(deps: ReminderServiceDeps): Promise<DailyReminderConfig> {
  const nowMs = deps.nowMs ?? Date.now();
  const current = await readDailyReminderConfig(deps.driver);
  if (current.scheduledNotificationId !== null) {
    try {
      await deps.port.cancelScheduledReminder(current.scheduledNotificationId);
    } catch {
      // 已失效 / 已被系统清理：关闭动作仍然成功。
    }
  }
  const config: DailyReminderConfig = {
    enabled: false,
    hour: current.hour,
    minute: current.minute,
    scheduledNotificationId: null,
  };
  try {
    await writeDailyReminderConfig(deps.driver, config, nowMs);
  } catch {
    // 落盘失败不抛：UI 仍展示关闭态，下次进入设置会重新读库。
  }
  return config;
}

/** 打开系统通知设置：成功 true，异常 false（不抛）。 */
export async function openReminderSystemSettings(port: NotificationSchedulerPort): Promise<boolean> {
  try {
    await port.openSystemSettings();
    return true;
  } catch {
    return false;
  }
}
