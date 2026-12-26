/**
 * 本地库单例初始化（VAN-239）。
 *
 * `init.ts` 依赖 `expo-sqlite` 的原生模块，无法在 Node 测试里真实打开。
 * 这里通过 `vi.mock` 把它替换成 `node:sqlite` 驱动，验证：
 * - 并发调用共享同一个 Promise（只打开一次库）；
 * - 成功 / 失败都被收敛成结果对象，永不 reject（保证不阻塞 UI）；
 * - 拿到驱动后可以直接读库验证引导真的跑完。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SqliteDriver } from '../driver';

const holders = vi.hoisted(() => ({
  open: null as null | (() => Promise<SqliteDriver>),
  calls: 0,
}));

const bootstrapHolders = vi.hoisted(() => ({
  impl: null as null | ((driver: SqliteDriver) => Promise<unknown>),
}));

vi.mock('../bootstrap', async () => {
  const actual = await vi.importActual<typeof import('../bootstrap')>('../bootstrap');
  return {
    ...actual,
    bootstrapLocalDatabaseSafe: async (driver: SqliteDriver) => {
      if (bootstrapHolders.impl !== null) {
        return bootstrapHolders.impl(driver);
      }
      return actual.bootstrapLocalDatabaseSafe(driver);
    },
  };
});

vi.mock('../expo-driver', () => ({
  GLINT_DB_NAME: 'glint.db',
  openExpoSqliteDriver: async (): Promise<SqliteDriver> => {
    holders.calls += 1;
    if (holders.open === null) {
      throw new Error('测试未注入 open 实现');
    }
    return holders.open();
  },
}));

const {
  getBootstrapResult,
  getMobileDatabase,
  getMobileDatabaseInitResult,
  initMobileLocalDatabase,
  resetMobileDatabaseSingletonForTest,
} = await import('../init');
const { openNodeSqliteTestDriver, currentPid, loadNodeFs, loadNodeOs } = await import(
  './node-sqlite-driver'
);

afterEach(() => {
  resetMobileDatabaseSingletonForTest();
  holders.open = null;
  holders.calls = 0;
  bootstrapHolders.impl = null;
});

function tempDbPath(): string {
  return `${loadNodeOs().tmpdir()}/glint-init-test-${currentPid()}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}.db`;
}

describe('initMobileLocalDatabase', () => {
  it('并发调用只打开一次库，全部拿到同一驱动与同一快照', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    try {
      const [a, b, c] = await Promise.all([
        initMobileLocalDatabase(),
        initMobileLocalDatabase(),
        initMobileLocalDatabase(),
      ]);
      expect(holders.calls).toBe(1);
      expect(a.ok).toBe(true);
      expect(b).toBe(a);
      expect(c).toBe(a);
      if (!a.ok) {
        throw new Error(`初始化失败：${a.error}`);
      }
      expect(a.snapshot.seededBookCount).toBe(4);
      expect(a.snapshot.schemaVersion).toBe(4);
      expect(getMobileDatabase()).toBe(driver);
      expect(getMobileDatabaseInitResult()).toBe(a);
      const boot = getBootstrapResult();
      expect(boot?.ok).toBe(true);
      // 驱动真的可用：能查到 4 本书。
      const books = await driver.getAll<{ id: string }>('SELECT id FROM books ORDER BY id');
      expect(books).toHaveLength(4);
    } finally {
      await driver.close();
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('打开库失败时返回 ok:false，不抛错、不缓存成功状态', async () => {
    holders.open = async () => {
      throw new Error('原生模块不可用');
    };
    const first = await initMobileLocalDatabase();
    expect(first).toEqual({ ok: false, error: 'Error: 原生模块不可用' });
    expect(holders.calls).toBe(1);
    expect(getMobileDatabase()).toBeNull();
    expect(getBootstrapResult()).toBeNull();
    // 已缓存的失败结果再次调用不重复打开。
    expect(await initMobileLocalDatabase()).toBe(first);
    expect(holders.calls).toBe(1);
  });

  it('引导失败（迁移损坏）时关闭驱动、不挂单例，并允许后续重试', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    // 预置冲突表让 V1 迁移失败。
    await driver.exec('CREATE TABLE books (id TEXT PRIMARY KEY NOT NULL);');
    holders.open = async () => driver;
    try {
      const result = await initMobileLocalDatabase();
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error).toContain('already exists');
      // M-18 红线：半成品驱动绝不挂单例，连接必须被安全关闭。
      expect(getMobileDatabase()).toBeNull();
      const boot = getBootstrapResult();
      expect(boot?.ok).toBe(false);
      // 驱动已关闭：任何 SQL 都会明确报错，而不是在残缺 schema 上继续写。
      await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
      // 单例已复位：再次调用会重新打开一个新连接并重新尝试引导。
      const second = await initMobileLocalDatabase();
      expect(second.ok).toBe(false);
      expect(holders.calls).toBe(2);
      expect(getMobileDatabase()).toBeNull();
    } finally {
      await driver.close().catch(() => undefined);
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('bootstrap 意外 reject 时也收敛为 ok:false，且不挂半成品驱动', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    // 用 user_version 高于支持版本触发拒绝降级（走真实 bootstrap 失败路径）。
    await driver.exec('PRAGMA user_version = 99;');
    try {
      const result = await initMobileLocalDatabase();
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error).toContain('拒绝降级');
      expect(getMobileDatabase()).toBeNull();
      await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
    } finally {
      await driver.close().catch(() => undefined);
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('bootstrap 意外 reject 时也收敛为 ok:false 且关闭驱动（M-18 兜底）', async () => {
    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    bootstrapHolders.impl = async () => {
      throw new Error('引导过程中的意外崩溃');
    };
    try {
      const result = await initMobileLocalDatabase();
      // 永不 reject：调用方可以安全 void。
      expect(result).toEqual({ ok: false, error: 'Error: 引导过程中的意外崩溃' });
      expect(getMobileDatabase()).toBeNull();
      await expect(driver.getFirst('SELECT 1')).rejects.toThrow(/已关闭/);
      // initPromise 已复位：再次调用会重新打开并重试。
      holders.open = async () => {
        throw new Error('第二次也不再打开');
      };
      const retry = await initMobileLocalDatabase();
      expect(retry.ok).toBe(false);
      expect(holders.calls).toBe(2);
    } finally {
      await driver.close().catch(() => undefined);
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });

  it('reset 后可重新初始化（如用户手动重试）', async () => {    const path = tempDbPath();
    const driver = await openNodeSqliteTestDriver(path);
    holders.open = async () => driver;
    try {
      const first = await initMobileLocalDatabase();
      expect(first.ok).toBe(true);
      resetMobileDatabaseSingletonForTest();
      expect(getMobileDatabase()).toBeNull();
      const second = await initMobileLocalDatabase();
      expect(second.ok).toBe(true);
      expect(holders.calls).toBe(2);
      if (!first.ok || !second.ok) {
        throw new Error('初始化失败');
      }
      // 第二次是幂等冷启：不再新导入。
      expect(second.snapshot.clientInstallId).toBe(first.snapshot.clientInstallId);
      expect(second.snapshot.seededBookCount).toBe(0);
    } finally {
      await driver.close();
      loadNodeFs().rmSync(path, { force: true });
      loadNodeFs().rmSync(`${path}-wal`, { force: true });
      loadNodeFs().rmSync(`${path}-shm`, { force: true });
    }
  });
});
