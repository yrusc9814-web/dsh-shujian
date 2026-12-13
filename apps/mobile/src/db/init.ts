/**
 * 本地数据库单例引导（VAN-239）。
 *
 * `_layout.tsx` 在首帧后 fire-and-forget 调用 `initMobileLocalDatabase()`：
 * - 进程内只打开一次 `glint.db`，并发调用共享同一个 Promise；
 * - 打开 → 冷启引导（迁移 + install id + 示范书包）→ 返回诊断快照；
 * - 任何失败都收敛为失败快照，绝不向 UI 抛出、绝不影响 SplashScreen 收起。
 *
 * 后续业务页面（VAN-240 / VAN-241）通过 `getMobileDatabase()` 取同一个驱动。
 */
import type { SqliteDriver } from './driver';
import { bootstrapLocalDatabaseSafe, type BootstrapResult } from './bootstrap';
import { openExpoSqliteDriver } from './expo-driver';

/** 初始化结果：成功携带驱动与快照，失败携带可读原因。 */
export type MobileDatabaseInitResult =
  | {
      readonly ok: true;
      readonly driver: SqliteDriver;
      readonly snapshot: Extract<BootstrapResult, { ok: true }>['snapshot'];
    }
  | { readonly ok: false; readonly error: string };

let initPromise: Promise<MobileDatabaseInitResult> | null = null;
let activeDriver: SqliteDriver | null = null;
let lastResult: MobileDatabaseInitResult | null = null;
let bootstrapResult: BootstrapResult | null = null;

async function runInit(): Promise<MobileDatabaseInitResult> {
  let driver: SqliteDriver;
  try {
    driver = await openExpoSqliteDriver();
  } catch (error) {
    const result: MobileDatabaseInitResult = {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
    lastResult = result;
    return result;
  }
  const boot = await bootstrapLocalDatabaseSafe(driver);
  bootstrapResult = boot;
  if (!boot.ok) {
    // 引导失败时保留已打开的驱动：迁移失败通常可重试，连接本身仍然可用。
    activeDriver = driver;
    const result: MobileDatabaseInitResult = { ok: false, error: boot.error };
    lastResult = result;
    return result;
  }
  activeDriver = driver;
  const result: MobileDatabaseInitResult = {
    ok: true,
    driver,
    snapshot: boot.snapshot,
  };
  lastResult = result;
  return result;
}

/**
 * 启动本地库初始化（幂等）。
 *
 * 返回的 Promise 永不 reject：调用方可以安全 `void` 掉它。
 */
export function initMobileLocalDatabase(): Promise<MobileDatabaseInitResult> {
  if (initPromise === null) {
    initPromise = runInit();
  }
  return initPromise;
}

/** 取已初始化的驱动；尚未初始化完成返回 null（UI 用它做非阻塞降级）。 */
export function getMobileDatabase(): SqliteDriver | null {
  return activeDriver;
}

/** 读取最近一次初始化结果（诊断面板 / 测试用）。 */
export function getMobileDatabaseInitResult(): MobileDatabaseInitResult | null {
  return lastResult;
}

/** 读取最近一次冷启引导的原始结果（含耗时 / 种子版本）。 */
export function getBootstrapResult(): BootstrapResult | null {
  return bootstrapResult;
}

/** 仅供测试 / 探针：重置单例状态（不会关闭已打开连接）。 */
export function resetMobileDatabaseSingletonForTest(): void {
  initPromise = null;
  activeDriver = null;
  lastResult = null;
  bootstrapResult = null;
}
