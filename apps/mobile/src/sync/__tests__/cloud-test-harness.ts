/**
 * 端到端契约测试共享辅助（T-M4-B4）。
 *
 * 运行时动态加载真实云端 createCloudApp 与 D1/R2 测试替身，
 * 让移动端 Vitest 直接验证真实 Worker 路由与真实 SQLite。
 */
import type { SqliteDriver } from '../../db/driver';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { MemorySecretStore } from './helpers';

export const CLOUD_TEST_BOOTSTRAP_SECRET = 'test-bootstrap-secret';
export const CLOUD_TEST_SERVER_URL = 'https://cloud.test';
/** 2026-12-16 12:00 上海时间（周三）对应的 UTC 毫秒。 */
export const CLOUD_TEST_NOW_MS = Date.UTC(2026, 11, 16, 4, 0, 0);

/** 云端 Hono 应用最小请求面。 */
export interface CloudAppLike {
  request(input: Request | string, init?: RequestInit, env?: unknown): Promise<Response>;
}

/** D1 测试替身最小语句面（同步实现，await 兼容）。 */
export interface CloudD1StatementLike {
  bind(...params: unknown[]): CloudD1StatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ readonly results: readonly T[] }>;
  run(): Promise<{ readonly success: boolean; readonly meta?: { readonly changes?: number } }>;
}

export interface CloudD1Like {
  prepare(sql: string): CloudD1StatementLike;
  close(): void;
}

export interface CloudR2Like {
  readonly [key: string]: unknown;
}

export interface CloudModules {
  createCloudApp(options?: { readonly now?: () => number }): CloudAppLike;
  D1Stub: new (path: string, options?: { readonly migrationSql?: string }) => CloudD1Like;
  R2Stub: new () => CloudR2Like;
}

export interface CloudTestClock {
  nowMs: number;
}

export interface CloudTestDevice {
  readonly label: string;
  readonly driver: SqliteDriver;
  readonly secrets: MemorySecretStore;
  readonly fetchImpl: typeof fetch;
}

export interface CloudTestEnv {
  readonly clock: CloudTestClock;
  readonly app: CloudAppLike;
  readonly db: CloudD1Like;
  readonly bucket: CloudR2Like;
  readonly env: {
    readonly DB: CloudD1Like;
    readonly BOOK_PACKS: CloudR2Like;
    readonly BOOTSTRAP_ADMIN_SECRET: string;
  };
  createDevice(label: string): Promise<CloudTestDevice>;
  close(): Promise<void>;
}

interface ProcessWithBuiltins {
  readonly getBuiltinModule?: (id: string) => unknown;
}

interface NodeFsModule {
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string, options: { encoding: 'utf8' }): string[];
}

interface NodePathModule {
  dirname(path: string): string;
  resolve(...parts: string[]): string;
}

interface NodeUrlModule {
  fileURLToPath(url: string): string;
}

function loadBuiltin<T>(id: string): T {
  const processLike = (globalThis as { readonly process?: ProcessWithBuiltins }).process;
  const getBuiltinModule = processLike?.getBuiltinModule;
  if (typeof getBuiltinModule !== 'function') {
    throw new Error(`当前运行时无法加载内置模块 ${id}`);
  }
  const loaded = getBuiltinModule.call(processLike, id);
  if (loaded === undefined || loaded === null) {
    throw new Error(`当前运行时缺少内置模块 ${id}`);
  }
  return loaded as T;
}

function readCloudMigrationSql(): string {
  const fs = loadBuiltin<NodeFsModule>('node:fs');
  const path = loadBuiltin<NodePathModule>('node:path');
  const url = loadBuiltin<NodeUrlModule>('node:url');
  const here = url.fileURLToPath(import.meta.url);
  const migrationsDir = path.resolve(path.dirname(here), '../../../../cloud/migrations');
  // 按文件名顺序加载全部迁移（新增迁移无需改这里，避免漏加载）。
  return fs
    .readdirSync(migrationsDir, { encoding: 'utf8' })
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => fs.readFileSync(path.resolve(migrationsDir, file), 'utf8'))
    .join('\n');
}

let cloudModulesPromise: Promise<CloudModules> | null = null;

/** 运行时加载真实云端模块（带缓存）。 */
export async function loadCloudModules(): Promise<CloudModules> {
  if (cloudModulesPromise === null) {
    cloudModulesPromise = (async () => {
      const cloudUrl = new URL('../../../../cloud/src/index.ts', import.meta.url).href;
      const d1Url = new URL('../../../../cloud/tests/helpers/d1-stub.mjs', import.meta.url).href;
      const r2Url = new URL('../../../../cloud/tests/helpers/r2-stub.mjs', import.meta.url).href;
      const cloudMod = (await import(/* @vite-ignore */ cloudUrl)) as {
        createCloudApp: (options?: { readonly now?: () => number }) => CloudAppLike;
      };
      const d1Mod = (await import(/* @vite-ignore */ d1Url)) as {
        D1Stub: new (path: string, options?: { readonly migrationSql?: string }) => CloudD1Like;
      };
      const r2Mod = (await import(/* @vite-ignore */ r2Url)) as {
        R2Stub: new () => CloudR2Like;
      };
      return {
        createCloudApp: cloudMod.createCloudApp,
        D1Stub: d1Mod.D1Stub,
        R2Stub: r2Mod.R2Stub,
      };
    })();
  }
  return cloudModulesPromise;
}

/** 把设备 fetch 调用转成真实云端 app.request。 */
function createDeviceFetch(
  app: CloudAppLike,
  env: CloudTestEnv['env'],
): typeof fetch {
  const fetchImpl = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = init?.method ?? 'GET';
    const headers = init?.headers as Record<string, string> | undefined;
    const body = init?.body;
    const requestInit: RequestInit = {
      method,
      ...(headers !== undefined ? { headers } : {}),
      ...(body !== undefined && body !== null ? { body: body as BodyInit } : {}),
    };
    const request = new Request(url, requestInit);
    return app.request(request, undefined, env);
  };
  return fetchImpl as typeof fetch;
}

/** 新建一套端到端测试环境：真实云端 + 内存 D1 + 内存 R2 + 可推进时钟。 */
export async function createCloudTestEnv(): Promise<CloudTestEnv> {
  const mods = await loadCloudModules();
  const clock: CloudTestClock = { nowMs: CLOUD_TEST_NOW_MS };
  const app = mods.createCloudApp({ now: () => clock.nowMs });
  const db = new mods.D1Stub(':memory:', { migrationSql: readCloudMigrationSql() });
  const bucket = new mods.R2Stub();
  const env = {
    DB: db,
    BOOK_PACKS: bucket,
    BOOTSTRAP_ADMIN_SECRET: CLOUD_TEST_BOOTSTRAP_SECRET,
  };
  const devices: CloudTestDevice[] = [];

  const createDevice = async (label: string): Promise<CloudTestDevice> => {
    const driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
    const secrets = new MemorySecretStore();
    const fetchImpl = createDeviceFetch(app, env);
    const device: CloudTestDevice = { label, driver, secrets, fetchImpl };
    devices.push(device);
    return device;
  };

  const close = async (): Promise<void> => {
    for (const device of devices) {
      try {
        await device.driver.close();
      } catch {
        // 忽略重复关闭。
      }
    }
    devices.length = 0;
    try {
      db.close();
    } catch {
      // 忽略重复关闭。
    }
  };

  return { clock, app, db, bucket, env, createDevice, close };
}

/** 扫描整库所有表所有单元格文本。 */
export async function dumpSqliteCells(driver: SqliteDriver): Promise<string[]> {
  const tables = await driver.getAll<{ readonly name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  const cells: string[] = [];
  for (const table of tables) {
    const quoted = `"${table.name.replaceAll('"', '""')}"`;
    const rows = await driver.getAll<Record<string, unknown>>(`SELECT * FROM ${quoted}`);
    for (const row of rows) {
      for (const value of Object.values(row)) {
        if (value === null || value === undefined) {
          continue;
        }
        cells.push(String(value));
      }
    }
  }
  return cells;
}

/** 全库任意单元格是否包含指定明文（例如会话 Token）。 */
export async function containsPlaintextToken(
  driver: SqliteDriver,
  token: string,
): Promise<boolean> {
  if (token.length === 0) {
    return false;
  }
  const cells = await dumpSqliteCells(driver);
  return cells.some((cell) => cell.includes(token));
}

/** 统计某表行数。 */
export async function countTableRows(
  driver: SqliteDriver,
  table: string,
): Promise<number> {
  const row = await driver.getFirst<{ readonly n: number }>(
    `SELECT COUNT(*) AS n FROM "${table.replaceAll('"', '""')}"`,
  );
  return row?.n ?? 0;
}

/** 读取云端 D1 单行。 */
export async function cloudFirst<T>(
  db: CloudD1Like,
  sql: string,
  params: readonly unknown[] = [],
): Promise<T | null> {
  let stmt = db.prepare(sql);
  if (params.length > 0) {
    stmt = stmt.bind(...params);
  }
  return stmt.first<T>();
}
