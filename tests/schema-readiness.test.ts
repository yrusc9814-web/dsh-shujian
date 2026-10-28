/**
 * tests/schema-readiness.test.ts — Human Acceptance / Deployment Readiness 防线。
 *
 * 覆盖：
 * 1. schema-readiness helper：空库（无 _prisma_migrations）→ pending=全部目录；
 *    旧库（只 deploy 到 20260904000000）→ pending=该时间点之后的全部 migrations；
 *    全量 migrate 后的库 → ok。
 * 2. /health：缺表库仍 200（liveness 不因缺表挂掉），JSON 明确 needs_migration。
 * 3. /ready：缺表库 → 503 + DB_NEEDS_MIGRATION；已迁移库 → 200 + READY。
 * 4. error-handler / credentials 路径：缺 ai_provider_state 的库 POST /v1/credentials
 *    （生产默认 Profile service，不注入旧 credentialStore）→ 503 DB_NEEDS_MIGRATION，
 *    而不是 500 INTERNAL_ERROR。
 * 5. database-url 纯函数：相对 file URL 按 schema 目录解析成绝对路径、Windows 绝对形式不带 `file:///`、
 *    sqlitePathsEqual 忽略斜杠/大小写差异（防 split-brain 的比较基础）。
 *
 * 隔离：全部用临时 SQLite + migrate deploy（旧库用过滤后的临时 migrations 副本），
 * 正式 prisma/workbench.sqlite 零写入（database-url 只做纯字符串计算，不打开任何连接）。
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveSqliteDatabaseUrl, sqlitePathsEqual } from '../backend/src/db/database-url.js';

const toPosix = (value: string) => value.replaceAll('\\', '/');

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const repoMigrations = join(process.cwd(), 'prisma', 'migrations');
const schemaFile = join(process.cwd(), 'prisma', 'schema.prisma');
const TARGET_MIGRATION = '20260910000000_add_ai_provider_profiles';
const pendingFromTarget = () => readdirSync(repoMigrations, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && entry.name >= TARGET_MIGRATION)
  .map((entry) => entry.name)
  .sort();

// 必须在任何 backend 模块（config.ts / db/prisma.ts）加载之前改写环境变量：
// buildApp 生产默认路径会从 config 派生共享 Vault / 导入目录，全部指向临时目录，
// 保证测试既不读正式 DB、不碰正式凭据文件、不写仓库 data/imports。
const envRoot = join(tmpdir(), `sheep-schema-readiness-env-${randomUUID()}`);
process.env.CREDENTIAL_FILE_PATH = join(envRoot, 'ai-config.json');
process.env.IMPORT_STORAGE_DIR = join(envRoot, 'imports');
process.env.CORS_ORIGIN = 'http://127.0.0.1:4174';

type Backend = {
  app: typeof import('../backend/src/app.js');
  schemaReadiness: typeof import('../backend/src/db/schema-readiness.js');
};

const roots: string[] = [];
const clients: PrismaClient[] = [];
let backend: Backend;

function deploy(schema: string, url: string) {
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy', '--schema', schema], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
}

function makeClient(url: string): PrismaClient {
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  return client;
}

type Fixture = {
  root: string;
  emptyUrl: string;
  oldUrl: string;
  fullUrl: string;
  empty: PrismaClient;
  old: PrismaClient;
  full: PrismaClient;
};

let fixture: Fixture;

beforeAll(async () => {
  mkdirSync(join(envRoot, 'imports'), { recursive: true });
  const root = join(tmpdir(), `sheep-schema-readiness-${randomUUID()}`);
  roots.push(root);

  // 空库：全新 sqlite 文件，不跑任何迁移（连接时由 sqlite 创建空文件）。
  const emptyUrl = `file:${join(root, 'empty.sqlite').replaceAll('\\', '/')}`;

  // 旧库：复制 migrations（过滤掉目标 migration 及之后）+ schema 到同一临时目录再 deploy。
  // Prisma 只认 <schema 所在目录>/migrations，目录名必须是 migrations，否则 deploy 静默成功却什么都不应用。
  const oldMigrations = join(root, 'migrations');
  mkdirSync(oldMigrations, { recursive: true });
  for (const entry of readdirSync(repoMigrations, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name >= TARGET_MIGRATION) continue;
    cpSync(join(repoMigrations, entry.name), join(oldMigrations, entry.name), { recursive: true });
  }
  cpSync(schemaFile, join(root, 'schema.prisma'));
  const oldUrl = `file:${join(root, 'old.sqlite').replaceAll('\\', '/')}`;
  deploy(join(root, 'schema.prisma'), oldUrl);

  // 全量库：deploy 仓库完整 migrations。
  const fullUrl = `file:${join(root, 'full.sqlite').replaceAll('\\', '/')}`;
  deploy(schemaFile, fullUrl);

  fixture = {
    root,
    emptyUrl,
    oldUrl,
    fullUrl,
    empty: makeClient(emptyUrl),
    old: makeClient(oldUrl),
    full: makeClient(fullUrl),
  };

  backend = {
    app: await import('../backend/src/app.js'),
    schemaReadiness: await import('../backend/src/db/schema-readiness.js'),
  };
}, 120_000);

afterAll(async () => {
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('schema-readiness helper', () => {
  it('空库（无 _prisma_migrations）→ DB_NEEDS_MIGRATION，pending = 全部 migrations 目录', async () => {
    const expected = readdirSync(repoMigrations, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(expected.length).toBeGreaterThan(1);
    const result = await backend.schemaReadiness.checkSchemaReadiness(fixture.empty);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('DB_NEEDS_MIGRATION');
      expect(result.pending).toEqual(expected);
      expect(result.message).toContain('npm run db:migrate');
      expect(result.message).toContain('不会自动迁移');
    }
  });

  it('旧库（只 deploy 到 20260904000000）→ pending = 之后的全部 migrations', async () => {
    const result = await backend.schemaReadiness.checkSchemaReadiness(fixture.old);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('DB_NEEDS_MIGRATION');
      expect(result.pending).toEqual(pendingFromTarget());
    }
  });

  it('全量 migrate 后的库 → ok', async () => {
    const result = await backend.schemaReadiness.checkSchemaReadiness(fixture.full);
    expect(result).toEqual({ ok: true });
  });

  it('migrations 目录不存在 → fail fast 抛错（不误判为就绪）', async () => {
    await expect(backend.schemaReadiness.checkSchemaReadiness(fixture.full, join(fixture.root, 'no-such-migrations'))).rejects.toThrow();
  });
});

describe('health / ready / credentials 在缺表库的运行时诊断', () => {
  it('/health 缺表库：liveness 仍 200，JSON 明确 needs_migration', async () => {
    const app = backend.app.buildApp({ prismaClient: fixture.old });
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('degraded');
      expect(body.database.status).toBe('needs_migration');
      expect(body.database.schema.status).toBe('needs_migration');
      expect(body.database.schema.pendingMigrations).toEqual(pendingFromTarget());
      // 只读诊断字段：连接实际打开的 sqlite 文件（不写死绝对路径值，只要求非空且指向 fixture 库）。
      expect(typeof body.database.file).toBe('string');
      expect(body.database.file.length).toBeGreaterThan(0);
      expect(sqlitePathsEqual(body.database.file, fixture.oldUrl)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('/ready 缺表库：503 + DB_NEEDS_MIGRATION', async () => {
    const app = backend.app.buildApp({ prismaClient: fixture.old });
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/ready' });
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.code).toBe('DB_NEEDS_MIGRATION');
      expect(body.database.schema.pendingMigrations).toEqual(pendingFromTarget());
      expect(body.message).toContain('npm run db:migrate');
      expect(typeof body.database.file).toBe('string');
      expect(sqlitePathsEqual(body.database.file, fixture.oldUrl)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('/ready 已迁移库：200 + READY', async () => {
    const app = backend.app.buildApp({ prismaClient: fixture.full });
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/ready' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.code).toBe('READY');
      expect(body.database.schema.pendingMigrations).toEqual([]);
      expect(typeof body.database.file).toBe('string');
      expect(sqlitePathsEqual(body.database.file, fixture.fullUrl)).toBe(true);
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json().database.schema.status).toBe('ok');
    } finally {
      await app.close();
    }
  });

  it('POST /v1/credentials 缺表库（生产默认 Profile service）→ 503 DB_NEEDS_MIGRATION，不是 500 INTERNAL_ERROR', async () => {
    // 不注入 credentialStore：走生产默认路径（AiProviderProfileService 由 buildApp 派生）。
    const app = backend.app.buildApp({ prismaClient: fixture.old });
    await app.ready();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/credentials',
        headers: { origin: 'http://127.0.0.1:4174', 'content-type': 'application/json' },
        payload: { enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture-model', apiKey: 'fixture-key' },
      });
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.error.code).toBe('DB_NEEDS_MIGRATION');
      expect(body.error.status).toBe(503);
      expect(body.error.message).toContain('npm run db:migrate');
    } finally {
      await app.close();
    }
  });
});

describe('database-url 解析（纯函数，不打开任何连接）', () => {
  const isWin = process.platform === 'win32';
  const schemaDir = join(process.cwd(), 'prisma');

  it('相对 file URL 相对 schema 目录解析，输出 file: + 正斜杠绝对路径（无三斜杠）', () => {
    const resolved = resolveSqliteDatabaseUrl('file:./workbench.sqlite', schemaDir);
    expect(resolved.startsWith('file:')).toBe(true);
    expect(resolved.startsWith('file:///')).toBe(false);
    expect(resolved.includes('//')).toBe(false);
    expect(resolved.replaceAll('\\', '/')).toBe(`file:${toPosix(join(schemaDir, 'workbench.sqlite'))}`);
    // 关键：不再跟 generate 目录走——换个 schemaDir 就换目标库。
    const other = resolveSqliteDatabaseUrl('file:./workbench.sqlite', join(process.cwd(), 'somewhere', 'else'));
    expect(other).not.toBe(resolved);
    expect(other.replaceAll('\\', '/')).toContain('/somewhere/else/workbench.sqlite');
  });

  it('../ 相对片段按 schema 目录展开', () => {
    const resolved = resolveSqliteDatabaseUrl('file:../data/x.sqlite', join(process.cwd(), 'prisma'));
    expect(resolved.replaceAll('\\', '/')).toBe(`file:${toPosix(join(process.cwd(), 'data', 'x.sqlite'))}`);
  });

  it('已是绝对路径时不改盘符语义；file:///C:/x → file:C:/x（无三斜杠）', () => {
    if (!isWin) return; // 盘符绝对路径是 Windows 语义
    expect(resolveSqliteDatabaseUrl('file:///C:/tmp/x.sqlite', join(process.cwd(), 'prisma'))).toBe('file:C:/tmp/x.sqlite');
    expect(resolveSqliteDatabaseUrl('file:C:/tmp/x.sqlite', 'C:/ignored')).toBe('file:C:/tmp/x.sqlite');
    expect(resolveSqliteDatabaseUrl('file:C:\\tmp\\x.sqlite', 'C:/ignored')).toBe('file:C:/tmp/x.sqlite');
    expect(resolveSqliteDatabaseUrl('file:/C:/tmp/x.sqlite', 'C:/ignored')).toBe('file:C:/tmp/x.sqlite');
  });

  it('POSIX 绝对路径保持单前导斜杠', () => {
    expect(resolveSqliteDatabaseUrl('file:/var/tmp/x.sqlite', '/ignored')).toBe('file:/var/tmp/x.sqlite');
  });

  it('查询串保留，非 file: 与内存库原样返回', () => {
    expect(resolveSqliteDatabaseUrl('file:./x.sqlite?mode=ro', schemaDir)).toBe(
      `file:${toPosix(join(schemaDir, 'x.sqlite'))}?mode=ro`,
    );
    expect(resolveSqliteDatabaseUrl('file::memory:', schemaDir)).toBe('file::memory:');
    expect(resolveSqliteDatabaseUrl('mysql://user:pass@host/db', schemaDir)).toBe('mysql://user:pass@host/db');
  });

  it('sqlitePathsEqual 忽略斜杠、大小写、file: 前缀与盘符前导斜杠差异', () => {
    const a = 'file:D:/Vanta-pro/workbench.sqlite';
    const b = 'D:\\VANTA-PRO\\WORKBENCH.SQLITE';
    expect(sqlitePathsEqual(a, b)).toBe(isWin); // 大小写不敏感只在 Windows 语义下成立
    expect(sqlitePathsEqual('file:D:/a/b.sqlite', 'D:/a/b.sqlite')).toBe(true);
    expect(sqlitePathsEqual('/D:/a/b.sqlite', 'D:/a/b.sqlite')).toBe(true);
    expect(sqlitePathsEqual('file:D:/a/b.sqlite', 'file:///D:/a/b.sqlite')).toBe(true);
    expect(sqlitePathsEqual('file:D:/a/b.sqlite', 'file:D:/a/c.sqlite')).toBe(false);
    expect(sqlitePathsEqual('file:D:/a/b.sqlite', 'file:C:/a/b.sqlite')).toBe(false);
  });

  it('同一真实文件的两种写法（含 .. 段）视为相等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sheep-dburl-'));
    try {
      const real = join(dir, 'x.sqlite');
      writeFileSync(real, '');
      const indirect = join(dir, 'sub', '..', 'x.sqlite');
      expect(sqlitePathsEqual(`file:${toPosix(real)}`, indirect)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
