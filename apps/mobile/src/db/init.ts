/**
 * 本地数据库单例引导（VAN-239 / M3.5-A）。
 *
 * `_layout.tsx` 在首帧后 fire-and-forget 调用 `initMobileLocalDatabase()`：
 * - 进程内只打开一次 `glint.db`，并发调用共享同一个 Promise；
 * - 打开 → 冷启引导（迁移 + install id + 示范书包）→ 返回诊断快照；
 * - 任何失败都收敛为失败快照，绝不向 UI 抛出、绝不影响 SplashScreen 收起。
 *
 * 失败隔离红线（M3.5-A / M-18）：
 * 引导失败（迁移失败，或数据库 `user_version` 高于客户端支持版本而被拒绝
 * 降级）时**绝不**把半成品驱动挂上单例：立即安全关闭该连接、保持
 * `activeDriver = null`、并把 `initPromise` 复位为空，让后续调用可以重试
 * 一次全新的冷启。这样 `getMobileDatabase()` 永远只返回「100% 完成迁移
 * 引导的健康驱动」，业务页面绝不会在残缺 schema 上写脏数据。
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

  // `bootstrapLocalDatabaseSafe` 契约上不 reject；这里仍然兜一层 try/catch，
  // 保证任何「安全」函数之外的意外异常也不会把半成品驱动挂上单例、更不会让
  // `initPromise` 永久停在 rejected 状态（那会让后续重试彻底失效）。
  let boot: BootstrapResult;
  try {
    boot = await bootstrapLocalDatabaseSafe(driver);
  } catch (error) {
    boot = {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      elapsedMs: 0,
    };
  }
  bootstrapResult = boot;
  if (!boot.ok) {
    // 迁移失败 / 版本过高被拒绝降级：驱动处于不可信状态，必须关掉，
    // 绝不让任何业务代码拿到只建了一半表的连接。
    activeDriver = null;
    await driver.close().catch(() => undefined);
    const result: MobileDatabaseInitResult = { ok: false, error: boot.error };
    lastResult = result;
    // 复位以便后续调用重试（下次会重新打开库并重跑引导）。
    initPromise = null;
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
 * 引导失败后单例会被复位，再次调用会重新尝试冷启。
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
