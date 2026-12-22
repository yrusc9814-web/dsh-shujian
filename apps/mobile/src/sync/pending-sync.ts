/**
 * 离线待同步事件的自动补传调度（T-M5-UX1-FIX-A-round2 / 高频-3）。
 *
 * 背景：
 * - 今日页打卡（`useToday.writeCheckin`）离线落库后只写 `action_checkins` +
 *   `sync_outbox`，本地显示「本周还有 N 条积分在本机等确认」；
 * - 应用内没有网络状态依赖（不新增 npm 依赖），关闭飞行模式时拿不到系统事件；
 * - 因此只要 `sync_outbox` 里还有 pending 的本地事件，就在前台轻量轮询 +
 *   AppState 回前台 / 打卡后立即触发一轮补传；推送确认后由调用方刷新今日页快照，
 *   待同步提示随之消失。
 *
 * 红线：
 * - 全程不 `DELETE sync_outbox` / `DELETE sync_acked_events`（只由服务端 ACK 置 acked）；
 * - 任何同步失败（离线 / 超时）都静默吞掉，等待下一次 tick，不影响前台操作；
 * - 同一 Driver 的同步请求单飞合并，避免「今日页 + 书院页」同时触发多个引擎并发；
 * - 仅当前台（`isActive()`）时轮询，后台不耗电。
 */
import type { SecretKeyValueStore } from '../ai/ai-config-store';
import type { SqliteDriver } from '../db/driver';
import { countPendingSyncOutbox } from '../db/outbox';
import { syncClubNow, type ClubServiceOptions } from './club-session-service';
import type { SyncNowResult } from './sync-engine';

/** 前台轮询间隔：保证关掉飞行模式后 2 分钟内自动补传，又不过度耗电。 */
export const DEFAULT_PENDING_SYNC_INTERVAL_MS = 20_000;

/** 纯调度器配置（平台无关，测试可注入定时器与同步实现）。 */
export interface PendingSyncSchedulerOptions {
  /** 当前是否仍有待推送的本地事件。 */
  readonly hasPending: () => Promise<boolean>;
  /** 执行一轮同步（失败应返回 offline 而不是抛错；抛错也会被吞掉）。 */
  readonly syncOnce: () => Promise<SyncNowResult>;
  /** 一轮同步 `status === 'synced'` 后回调（调用方据此刷新页面快照）。 */
  readonly onSynced?: (result: SyncNowResult) => void | Promise<void>;
  /** 轮询间隔（毫秒，默认 {@link DEFAULT_PENDING_SYNC_INTERVAL_MS}）。 */
  readonly intervalMs?: number;
  /** App 是否在前台；后台不发起同步。缺省视为始终前台。 */
  readonly isActive?: () => boolean;
  readonly setIntervalImpl?: typeof setInterval;
  readonly clearIntervalImpl?: typeof clearInterval;
}

/** 待同步补传调度器。 */
export interface PendingSyncScheduler {
  /** 启动轮询：立即检查一次，之后按 `intervalMs` 检查。重复调用幂等。 */
  start(): void;
  /** 停止轮询（不取消已发起的那一轮）。 */
  stop(): void;
  /**
   * 立即检查并补传（单飞）：重复 / 并发调用共享同一轮结果。
   * 后台或没有 pending 时返回 null，绝不抛错。
   */
  triggerNow(): Promise<SyncNowResult | null>;
  /** 非阻塞触发（供 UI 回调使用，不产生未处理异常）。 */
  readonly triggerNowSafe: () => void;
  /** 是否处于启动状态。 */
  isStarted(): boolean;
}

function positiveInterval(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_PENDING_SYNC_INTERVAL_MS;
}

/** 创建纯调度器（不直接触碰 SQLite / 网络）。 */
export function createPendingSyncScheduler(
  options: PendingSyncSchedulerOptions,
): PendingSyncScheduler {
  const intervalMs = positiveInterval(options.intervalMs);
  const isActive = options.isActive ?? ((): boolean => true);
  const setIntervalImpl = options.setIntervalImpl ?? setInterval;
  const clearIntervalImpl = options.clearIntervalImpl ?? clearInterval;

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let inFlight: Promise<SyncNowResult | null> | null = null;

  const run = (): Promise<SyncNowResult | null> => {
    if (inFlight !== null) {
      return inFlight;
    }
    const task = (async (): Promise<SyncNowResult | null> => {
      try {
        if (!isActive()) {
          return null;
        }
        if (!(await options.hasPending())) {
          return null;
        }
        const result = await options.syncOnce();
        if (result.status === 'synced') {
          await options.onSynced?.(result);
        }
        return result;
      } catch {
        return null;
      }
    })().finally(() => {
      if (inFlight === task) {
        inFlight = null;
      }
    });
    inFlight = task;
    return task;
  };

  return {
    start(): void {
      if (running) {
        return;
      }
      running = true;
      void run();
      timer = setIntervalImpl(() => {
        if (!running) {
          return;
        }
        void run();
      }, intervalMs);
    },
    stop(): void {
      running = false;
      if (timer !== null) {
        clearIntervalImpl(timer);
        timer = null;
      }
    },
    triggerNow: run,
    triggerNowSafe: (): void => {
      void run();
    },
    isStarted: (): boolean => running,
  };
}

/** 同一 Driver 上的补传请求单飞合并：避免多个调度器同时各造一个 SyncEngine。 */
const inFlightByDriver = new WeakMap<SqliteDriver, Promise<SyncNowResult>>();

/**
 * 立即触发一轮书院同步（共享单飞）。
 *
 * 注意：即使当前没有 pending，调用也安全（`syncNow` 会走 Bootstrap/Pull）；
 * 需要「只补传」语义时请先通过调度器 / `countPendingSyncOutbox` 判断。
 */
export function flushPendingSyncOnce(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options: ClubServiceOptions = {},
): Promise<SyncNowResult> {
  const existing = inFlightByDriver.get(driver);
  if (existing !== undefined) {
    return existing;
  }
  const run = syncClubNow(driver, secretStore, options).finally(() => {
    if (inFlightByDriver.get(driver) === run) {
      inFlightByDriver.delete(driver);
    }
  });
  inFlightByDriver.set(driver, run);
  return run;
}

/** Driver 级调度器配置。 */
export interface DriverPendingSyncOptions extends ClubServiceOptions {
  readonly driver: SqliteDriver;
  readonly secretStore: SecretKeyValueStore;
  readonly intervalMs?: number;
  readonly isActive?: () => boolean;
  readonly onSynced?: (result: SyncNowResult) => void | Promise<void>;
  readonly setIntervalImpl?: typeof setInterval;
  readonly clearIntervalImpl?: typeof clearInterval;
}

/** 创建绑定真实 Driver 的补传调度器（`sync_outbox` 有待推事件时才同步）。 */
export function createDriverPendingSyncScheduler(
  options: DriverPendingSyncOptions,
): PendingSyncScheduler {
  const serviceOptions: ClubServiceOptions = {
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.deviceLabel !== undefined ? { deviceLabel: options.deviceLabel } : {}),
  };
  return createPendingSyncScheduler({
    hasPending: async (): Promise<boolean> => (await countPendingSyncOutbox(options.driver)) > 0,
    syncOnce: (): Promise<SyncNowResult> =>
      flushPendingSyncOnce(options.driver, options.secretStore, serviceOptions),
    ...(options.onSynced !== undefined ? { onSynced: options.onSynced } : {}),
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    ...(options.isActive !== undefined ? { isActive: options.isActive } : {}),
    ...(options.setIntervalImpl !== undefined ? { setIntervalImpl: options.setIntervalImpl } : {}),
    ...(options.clearIntervalImpl !== undefined
      ? { clearIntervalImpl: options.clearIntervalImpl }
      : {}),
  });
}
