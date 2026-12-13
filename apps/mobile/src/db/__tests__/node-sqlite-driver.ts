/**
 * 集成测试专用：Node 24 内置 `node:sqlite` 驱动包装（VAN-239）。
 *
 * 为什么这样写：
 * - `apps/mobile/tsconfig.json` 不引入 `@types/node`，因此不能用
 *   `import { DatabaseSync } from 'node:sqlite'`（会污染类型环境）；
 * - 这里通过 `process.getBuiltinModule('node:sqlite')` 在**运行时**取模块，
 *   再用本地最小接口描述 `DatabaseSync`，`tsc --noEmit` 100% 干净；
 * - Expo 的 Metro 只打包 app 入口可达模块，且测试文件在 `__tests__` 下，
 *   `expo export` 不会包含本文件。
 *
 * 注意：本文件只允许被 `__tests__` 引用，业务代码不得依赖它。
 */
import type {
  SqliteBindValue,
  SqliteDriver,
  SqliteRawConnection,
  SqliteRunResult,
} from '../driver';
import { createSerializedDriver } from '../serialized-driver';

/** `node:sqlite` 语句对象的最小接口。 */
interface NodeSqliteStatement {
  run(...params: readonly (string | number | null)[]): {
    readonly changes: number | bigint;
    readonly lastInsertRowid: number | bigint;
  };
  get(...params: readonly (string | number | null)[]): Record<string, unknown> | undefined;
  all(...params: readonly (string | number | null)[]): Record<string, unknown>[];
}

/** `node:sqlite` 数据库连接的最小接口。 */
interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

/** `node:sqlite` 模块的最小接口。 */
interface NodeSqliteModule {
  DatabaseSync: new (path: string) => NodeSqliteDatabase;
}

/** 测试期可由宿主注入的 `process` 形状（避免引用 @types/node）。 */
interface ProcessLike {
  readonly getBuiltinModule?: (id: string) => unknown;
}

function loadNodeSqlite(): NodeSqliteModule {
  const processLike = (globalThis as { process?: ProcessLike }).process;
  const getBuiltinModule = processLike?.getBuiltinModule;
  if (typeof getBuiltinModule !== 'function') {
    throw new Error(
      '当前运行时没有 process.getBuiltinModule，无法加载 node:sqlite（需要 Node >= 22.3）',
    );
  }
  const module = getBuiltinModule.call(processLike, 'node:sqlite') as
    | Partial<NodeSqliteModule>
    | undefined;
  if (module === undefined || typeof module.DatabaseSync !== 'function') {
    throw new Error('node:sqlite 不可用：当前 Node 版本未内置 DatabaseSync');
  }
  return module as NodeSqliteModule;
}

/** `bigint | number` → 安全 `number`（node:sqlite 默认返回 number，仍做兜底）。 */
function toNumber(value: number | bigint, label: string): number {
  const numeric = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(numeric)) {
    throw new Error(`${label} 不是安全整数：${String(value)}`);
  }
  return numeric;
}

/** 把 `DatabaseSync` 包装成 `SqliteRawConnection`（单次调用原语）。 */
function wrapDatabase(db: NodeSqliteDatabase): SqliteRawConnection {
  return {
    async exec(sql: string): Promise<void> {
      db.exec(sql);
    },
    async run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
      const statement = db.prepare(sql);
      const result =
        params === undefined ? statement.run() : statement.run(...(params as SqliteBindValue[]));
      return {
        changes: toNumber(result.changes, 'changes'),
        lastInsertRowId: toNumber(result.lastInsertRowid, 'lastInsertRowid'),
      };
    },
    async getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null> {
      const statement = db.prepare(sql);
      const row =
        params === undefined ? statement.get() : statement.get(...(params as SqliteBindValue[]));
      return row === undefined ? null : (row as T);
    },
    async getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]> {
      const statement = db.prepare(sql);
      const rows =
        params === undefined ? statement.all() : statement.all(...(params as SqliteBindValue[]));
      return rows as T[];
    },
    async close(): Promise<void> {
      db.close();
    },
  };
}

/** 打开测试库（`:memory:` 或临时文件路径）并返回串行化驱动。 */
export function openNodeSqliteDriver(path: string = ':memory:'): SqliteDriver {
  const { DatabaseSync } = loadNodeSqlite();
  return createSerializedDriver(wrapDatabase(new DatabaseSync(path)));
}

/**
 * 打开测试库并启用与真机一致的 PRAGMA：
 * 文件库校验 WAL 生效；`:memory:` 库的 journal_mode 恒为 memory，
 * 因此内存库只校验 `synchronous` / `foreign_keys`。
 */
export async function openNodeSqliteTestDriver(path: string = ':memory:'): Promise<SqliteDriver> {
  const driver = openNodeSqliteDriver(path);
  if (path !== ':memory:') {
    const journal = await driver.getFirst<{ journal_mode?: string }>('PRAGMA journal_mode = WAL;');
    const mode = journal?.journal_mode?.toLowerCase();
    if (mode !== 'wal') {
      await driver.close();
      throw new Error(`测试库 WAL 开启失败：${String(mode)}`);
    }
  }
  await driver.exec('PRAGMA synchronous = NORMAL;');
  await driver.exec('PRAGMA foreign_keys = ON;');
  const fk = await driver.getFirst<{ foreign_keys?: number }>('PRAGMA foreign_keys;');
  if (Number(fk?.foreign_keys) !== 1) {
    await driver.close();
    throw new Error(`测试库 foreign_keys 开启失败：${String(fk?.foreign_keys)}`);
  }
  return driver;
}

/** 取 `node:fs`（同样避开 @types/node，仅供测试清理临时文件）。 */
export function loadNodeFs(): {
  rmSync(path: string, options?: { readonly force?: boolean }): void;
  existsSync(path: string): boolean;
} {
  const processLike = (globalThis as { process?: ProcessLike }).process;
  const getBuiltinModule = processLike?.getBuiltinModule;
  if (typeof getBuiltinModule !== 'function') {
    throw new Error('当前运行时没有 process.getBuiltinModule，无法加载 node:fs');
  }
  return getBuiltinModule.call(processLike, 'node:fs') as ReturnType<typeof loadNodeFs>;
}

/** 取 `node:os`（仅供测试生成临时目录）。 */
export function loadNodeOs(): { tmpdir(): string } {
  const processLike = (globalThis as { process?: ProcessLike }).process;
  const getBuiltinModule = processLike?.getBuiltinModule;
  if (typeof getBuiltinModule !== 'function') {
    throw new Error('当前运行时没有 process.getBuiltinModule，无法加载 node:os');
  }
  return getBuiltinModule.call(processLike, 'node:os') as ReturnType<typeof loadNodeOs>;
}

/** 当前进程 pid（用于临时文件名去重，避免引用 @types/node 的 process）。 */
export function currentPid(): number {
  const processLike = (globalThis as { process?: { readonly pid?: number } }).process;
  return processLike?.pid ?? 0;
}
