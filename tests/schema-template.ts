import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// learning 家族测试（daily-practice / review-learning / daily-inspiration / evidence / monthly-report）
// 此前每个用例各自 execFileSync 冷启动 Prisma CLI 对全新 temp SQLite 跑 `migrate deploy`：
// 热态实测 ~3.4s，冷态/负载下可达 19s+（vitest.config.ts 全局 60s 的注释即为此测得 ~27s），
// 完整 suite 顺序执行时哪个文件撞上冷窗口，哪个文件的 15s pin 就超时（flake 在同族文件间漂移，
// 实测一次落在 daily-practice、一次落在 review-learning）。
// 改为按 schema+迁移内容指纹缓存一份已迁移模板库，每个用例 copyFileSync 得到自己的私有全新副本
// （隔离语义不变：仍是独立 temp SQLite，零共享）。模板只含 schema，不含数据/凭据；
// 指纹覆盖 schema.prisma 与全部迁移 SQL，schema 一变即换新模板。
// 模板先写入 staging 再 rename 落位，保证读到的模板一定来自一次完整成功的 migrate。

type MigrationRow = {
  migration_name: unknown;
  finished_at: unknown;
  rolled_back_at: unknown;
};

type SqliteDatabase = {
  prepare(sql: string): { all(...parameters: unknown[]): unknown[]; get(...parameters: unknown[]): unknown };
  close(): void;
};

type SqliteDatabaseConstructor = new (path: string, options?: { readOnly?: boolean; timeout?: number }) => SqliteDatabase;

const migrationNamesFor = (workspaceDir: string): string[] => {
  const migrationsDir = join(workspaceDir, 'prisma', 'migrations');
  return readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => {
      // Reading each SQL file here keeps the fingerprint and validation input in lockstep.
      readFileSync(join(migrationsDir, entry.name, 'migration.sql'));
      return entry.name;
    });
};

export const schemaFingerprint = (workspaceDir = process.cwd()): string => {
  const hash = createHash('sha256');
  hash.update(readFileSync(join(workspaceDir, 'prisma', 'schema.prisma')));
  const migrationsDir = join(workspaceDir, 'prisma', 'migrations');
  for (const entry of readdirSync(migrationsDir, { withFileTypes: true })
    .filter((item) => item.isDirectory())
    .sort((left, right) => left.name.localeCompare(right.name))) {
    hash.update(entry.name);
    hash.update(readFileSync(join(migrationsDir, entry.name, 'migration.sql')));
  }
  return hash.digest('hex').slice(0, 16);
};

function validateWithNativeSqlite(databasePath: string, expectedMigrations: readonly string[]): boolean | null {
  let DatabaseSync: SqliteDatabaseConstructor;
  try {
    ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: SqliteDatabaseConstructor });
  } catch {
    // Node 20 does not ship node:sqlite; use the Prisma fallback below there.
    return null;
  }

  let database: SqliteDatabase | undefined;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true, timeout: 1_000 });
    const integrity = database.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown };
    if (integrity?.integrity_check !== 'ok') return false;
    const migrationTable = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'").get();
    if (!migrationTable) return false;
    const rows = database.prepare('SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations').all() as MigrationRow[];
    return migrationRowsAreComplete(rows, expectedMigrations);
  } catch {
    return false;
  } finally {
    database?.close();
  }
}

function validateWithPrisma(databasePath: string, expectedMigrations: readonly string[]): boolean {
  const probe = [
    "import { PrismaClient } from '@prisma/client';",
    'const client = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });',
    'try {',
    "  const integrity = await client.\u0024queryRawUnsafe('PRAGMA integrity_check');",
    "  const table = await client.\u0024queryRawUnsafe(\"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'\");",
    "  const rows = await client.\u0024queryRawUnsafe('SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations');",
    '  process.stdout.write(JSON.stringify({ integrity, table, rows }));',
    '} finally { await client.\u0024disconnect(); }',
  ].join('\n');
  try {
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: `file:${databasePath.replaceAll('\\', '/')}` },
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    const result = JSON.parse(output) as { integrity?: Array<{ integrity_check?: unknown }>; table?: unknown[]; rows?: MigrationRow[] };
    return result.integrity?.[0]?.integrity_check === 'ok'
      && Boolean(result.table?.length)
      && migrationRowsAreComplete(result.rows ?? [], expectedMigrations);
  } catch {
    return false;
  }
}

/** 允许的最大时钟前向偏移：迁移记录只可能是「已发生」的时间点，超过当前时间 +24h 视为无效。 */
const FINISHED_AT_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * 把 `_prisma_migrations.finished_at` 归一成 epoch 毫秒。
 * 读取通道不同，同一列可能是 integer（node:sqlite 原生返回）、Date / ISO 字符串（Prisma 映射）
 * 或数字字符串；除此之外的形状（null / boolean / 对象 / 非法字符串）一律无法归一。
 */
function toTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isFinite(asNumber) ? asNumber : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^[+-]?\d+$/.test(trimmed)) {
      const asNumber = Number(trimmed);
      return Number.isFinite(asNumber) ? asNumber : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * finished_at 必须是「一个真实有效的时间点」：仅判断 != null 会让
 * `finished_at = 'not-a-valid-timestamp'`（或 0 / NaN / 未来时间）这类损坏元数据被当成健康模板。
 */
function isValidFinishedAt(value: unknown): boolean {
  const milliseconds = toTimestampMs(value);
  if (milliseconds === null) return false;
  return milliseconds > 0 && milliseconds <= Date.now() + FINISHED_AT_FUTURE_SKEW_MS;
}

function migrationRowsAreComplete(rows: readonly MigrationRow[], expectedMigrations: readonly string[]): boolean {
  if (rows.length !== expectedMigrations.length) return false;
  const expected = new Set(expectedMigrations);
  const actual = new Set<string>();
  for (const row of rows) {
    if (typeof row.migration_name !== 'string' || !expected.has(row.migration_name) || actual.has(row.migration_name)) return false;
    if (!isValidFinishedAt(row.finished_at) || row.rolled_back_at != null) return false;
    actual.add(row.migration_name);
  }
  return actual.size === expected.size;
}

export function validateSchemaTemplate(databasePath: string, workspaceDir = process.cwd()): boolean {
  let expectedMigrations: string[];
  try {
    expectedMigrations = migrationNamesFor(workspaceDir);
  } catch {
    return false;
  }
  return validateWithNativeSqlite(databasePath, expectedMigrations) ?? validateWithPrisma(databasePath, expectedMigrations);
}

function isDestinationAlreadyExists(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && ((error as { code?: unknown }).code === 'EEXIST' || (error as { code?: unknown }).code === 'ENOTEMPTY');
}

export type StagingCleanupFailure = { path: string; code: string; message: string };

/** staging 主库 + SQLite 附属文件：清理时一律四种后缀都尽力尝试，不因单个失败提前退出。 */
const STAGING_SUFFIXES = ['', '-journal', '-wal', '-shm'] as const;

/**
 * best-effort 清理 staging（含 journal / wal / shm）。
 *
 * 合同（MINOR-2）：本函数**绝不抛错**。Windows 上文件可能被短暂锁定（EPERM / EBUSY / ENOTEMPTY），
 * 早前实现让 rmSync 的异常从 finally 里逃出，把真正的迁移失败（例如 CORE_MIGRATION_FAILURE）
 * 替换成清理异常，导致根因不可见。这里改为：收集失败信息返回给调用方附加/记录，原始异常保持原样。
 */
/** 清理单文件的可注入形态（默认即 fs.rmSync；测试注入锁定失败）。 */
type RemoveStagingFile = (path: string, options?: { force?: boolean; maxRetries?: number; retryDelay?: number }) => void;

function cleanupStaging(staging: string, removeFile: RemoveStagingFile = rmSync): StagingCleanupFailure[] {
  const failures: StagingCleanupFailure[] = [];
  for (const suffix of STAGING_SUFFIXES) {
    const path = `${staging}${suffix}`;
    try {
      // maxRetries/retryDelay 专门消化 Windows 上的瞬时文件锁定；force 让「本就不存在」不是失败。
      removeFile(path, { force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      failures.push({
        path,
        code: typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : 'UNKNOWN',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return failures;
}

export type SchemaTemplateBuilderOptions = {
  workspaceDir?: string;
  renameFile?: typeof renameSync;
  rmFile?: RemoveStagingFile;
  runMigrations?: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: 'pipe' }) => void;
};

export function buildSchemaTemplate(finalPath: string, options: SchemaTemplateBuilderOptions = {}): string {
  const workspaceDir = options.workspaceDir ?? process.cwd();
  const renameFile = options.renameFile ?? renameSync;
  const removeFile = options.rmFile ?? rmSync;
  const runMigrations = options.runMigrations ?? ((file, args, runOptions) => execFileSync(file, args, runOptions));
  const expectedMigrations = migrationNamesFor(workspaceDir);
  mkdirSync(join(finalPath, '..'), { recursive: true });
  const staging = join(join(finalPath, '..'), `template-${process.pid}-${randomUUID()}.sqlite`);
  const migrationCli = join(workspaceDir, 'node_modules', 'prisma', 'build', 'index.js');
  const url = `file:${staging.replaceAll('\\', '/')}`;

  // MINOR-2：核心失败必须在整个收尾过程中保持原样（含 finally 里的清理），
  // 清理异常最多作为附加诊断信息，绝不替代原始失败。
  let coreError: unknown = null;
  try {
    runMigrations(process.execPath, [migrationCli, 'migrate', 'deploy'], {
      cwd: workspaceDir,
      env: { ...process.env, DATABASE_URL: url },
      stdio: 'pipe',
    });
    try {
      renameFile(staging, finalPath);
    } catch (error) {
      if (!isDestinationAlreadyExists(error) || !existsSync(finalPath) || !validateSchemaTemplate(finalPath, workspaceDir)) throw error;
    }
    if (!existsSync(finalPath) || !validateSchemaTemplate(finalPath, workspaceDir)) throw new Error(`schema template failed validation: ${finalPath}`);
    return finalPath;
  } catch (error) {
    coreError = error;
    throw error;
  } finally {
    const cleanupFailures = cleanupStaging(staging, removeFile);
    if (cleanupFailures.length) {
      if (coreError !== null) attachCleanupDiagnostics(coreError, cleanupFailures);
      console.log(JSON.stringify({
        ts: new Date().toISOString(),
        purpose: 'schema-template-staging-cleanup-failed',
        finalPath,
        staging,
        coreError: coreError instanceof Error ? coreError.message : coreError ? String(coreError) : null,
        cleanupFailures,
      }));
    }
  }
}

/** 清理失败信息挂到原始错误对象上（可诊断），不改变错误的类型、message 与抛出路径。 */
function attachCleanupDiagnostics(error: unknown, failures: StagingCleanupFailure[]): void {
  if (typeof error !== 'object' || error === null) return;
  try {
    (error as { schemaTemplateStagingCleanup?: StagingCleanupFailure[] }).schemaTemplateStagingCleanup = failures;
  } catch {
    // 冻结的错误对象等极端情况下附加失败也无妨：信息仍已写入结构化日志。
  }
}

let schemaTemplate: string | null = null;

export function schemaTemplateDatabase(): string {
  if (schemaTemplate && validateSchemaTemplate(schemaTemplate)) return schemaTemplate;
  const workspaceDir = process.cwd();
  const dir = join(tmpdir(), `sheep-test-schema-${schemaFingerprint(workspaceDir)}`);
  const finalPath = join(dir, 'template.sqlite');
  if (existsSync(finalPath) && validateSchemaTemplate(finalPath, workspaceDir)) {
    schemaTemplate = finalPath;
    return schemaTemplate;
  }
  if (existsSync(finalPath)) rmSync(finalPath, { force: true, recursive: true });
  schemaTemplate = buildSchemaTemplate(finalPath, { workspaceDir });
  return schemaTemplate;
}

export function copySchemaTemplateTo(databasePath: string): void {
  copyFileSync(schemaTemplateDatabase(), databasePath);
}
