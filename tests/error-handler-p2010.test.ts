/**
 * tests/error-handler-p2010.test.ts — 锁定决策：error-handler **有意不映射** Prisma P2010。
 *
 * 背景：P2010 是 Prisma 对 raw SQL 执行失败的通用码，实测同一码混装多种成因
 * （no such table / no such column / SQL syntax error / UNIQUE constraint failed）。
 * 把它无条件映射成 503 DB_NEEDS_MIGRATION 会把「SQL 写错」与「唯一键冲突」误报成「请运行 db:migrate」。
 * 本文件是这条决策的可执行证据，任何一条失败都意味着有人改动了映射或 raw SQL 的失败路径。
 *
 * 覆盖：
 * A. 负向：三条 message 各异的 P2010（含 message 就是缺表的那条）经生产同款 error-handler 后
 *    **都不得**是 DB_NEEDS_MIGRATION；同一 app 上的 P2021/P2022 对照仍必须是 DB_NEEDS_MIGRATION
 *    （排除「测试根本没走到 error-handler」这一替代解释）。
 * B. 正向：`_prisma_migrations` 表存在但缺 `migration_name` 列 → helper 抛 P2010（真实引擎报错），
 *    由 /health /ready 就地 catch：/ready → 503 + DB_UNAVAILABLE（不是 error-handler 的 envelope）。
 * C. 正向：migration 未就绪在 model 层就是 P2021 → POST /learning/legacy-reading/import 仍得 503 DB_NEEDS_MIGRATION。
 *
 * 隔离：全部临时 SQLite（空库 / 手工建残缺表，不跑 migrate deploy）+ buildApp 注入 prismaClient；
 * 凭据 / 导入目录 env 全部指向 tmpdir（同 tests/schema-readiness.test.ts），
 * 正式 prisma/workbench.sqlite 与 %APPDATA%\SheepWorkbench 零读零写。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// 必须在任何 backend 模块（config.ts / db/prisma.ts）加载之前改写环境变量：
// buildApp 生产默认路径会派生 CredentialStore / 导入目录，全部指向临时目录。
const envRoot = join(tmpdir(), `sheep-error-handler-p2010-env-${randomUUID()}`);
process.env.CREDENTIAL_FILE_PATH = join(envRoot, 'ai-config.json');
process.env.IMPORT_STORAGE_DIR = join(envRoot, 'imports');
process.env.CORS_ORIGIN = 'http://127.0.0.1:4174';
process.env.LOG_LEVEL = 'warn';

/** error-handler 里迁移未就绪的映射码：本文件反复断言「不是它」。 */
const MIGRATION_CODE = 'DB_NEEDS_MIGRATION';

type ThrownCase = { name: string; code: string; message: string; expectMigration: boolean };

/**
 * message 取自真实 Prisma/SQLite 报错形状：`Raw query failed. Code: `1`. Message: `…``
 * （见本文件 B 用例对残缺 _prisma_migrations 的实测 message），只替换内层 SQLite 文案。
 */
const rawFail = (sqliteMessage: string) =>
  `\nInvalid \`prisma.$queryRaw()\` invocation:\n\n\nRaw query failed. Code: \`1\`. Message: \`${sqliteMessage}\``;

const CASES: ThrownCase[] = [
  { name: 'unique-constraint', code: 'P2010', message: rawFail('UNIQUE constraint failed: daily_reviews.id'), expectMigration: false },
  { name: 'syntax-error', code: 'P2010', message: rawFail('near "SELEKT": syntax error'), expectMigration: false },
  // 关键：即使 message 就是「缺表」，P2010 也不做无条件映射——因为同一码无法区分真实成因。
  { name: 'no-such-table', code: 'P2010', message: rawFail('no such table: daily_reviews'), expectMigration: false },
  // 对照：同一条路由、同一个 error-handler，P2021/P2022 必须仍映射为迁移未就绪。
  { name: 'p2021-table-missing', code: 'P2021', message: 'The table `main.daily_reviews` does not exist on this connection.', expectMigration: true },
  { name: 'p2022-column-missing', code: 'P2022', message: 'The column `daily_reviews.how` does not exist on the connected database.', expectMigration: true },
];

const FIXTURE_ROUTE = '/__fixture__/throw-prisma-error';

const root = mkdtempSync(join(tmpdir(), `sheep-error-handler-p2010-${randomUUID()}`));
mkdirSync(join(envRoot, 'imports'), { recursive: true });
const clients: PrismaClient[] = [];

function makeClient(fileName: string): PrismaClient {
  const url = `file:${join(root, fileName).replaceAll('\\', '/')}`;
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  return client;
}

let backend: typeof import('../backend/src/app.js');
let schemaReadiness: typeof import('../backend/src/db/schema-readiness.js');
/** A 组共用：throw 路由不碰数据库，因此一个空连接的 client 足够（全程不建立连接）。 */
let bareClient: PrismaClient;
let throwingApp: ReturnType<typeof backend.buildApp>;

beforeAll(async () => {
  backend = await import('../backend/src/app.js');
  schemaReadiness = await import('../backend/src/db/schema-readiness.js');
  bareClient = makeClient('bare.sqlite');
  throwingApp = backend.buildApp({ prismaClient: bareClient });
  // 生产 app 组合（app.ts 里 app.register(errorHandler)）之上加一条固定抛错的只读路由。
  throwingApp.register(async (instance) => {
    instance.get(FIXTURE_ROUTE, async (request) => {
      const target = CASES.find((item) => item.name === (request.query as { name?: string }).name);
      if (!target) throw new Error(`unknown fixture case`);
      const error = new Error(target.message) as Error & { code?: string; meta?: Record<string, string> };
      error.code = target.code;
      if (target.code === 'P2021') error.meta = { table: 'main.daily_reviews' };
      if (target.code === 'P2022') error.meta = { column: 'daily_reviews.how' };
      throw error;
    });
  });
  await throwingApp.ready();
}, 120_000);

afterAll(async () => {
  await throwingApp?.close().catch(() => undefined);
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  rmSync(envRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('A. error-handler 不把 P2010 映射为 DB_NEEDS_MIGRATION', () => {
  for (const target of CASES) {
    it(`${target.code} / ${target.name} → ${target.expectMigration ? MIGRATION_CODE : '非 ' + MIGRATION_CODE}`, async () => {
      const res = await throwingApp.inject({ method: 'GET', url: `${FIXTURE_ROUTE}?name=${target.name}` });
      const body = res.json();
      expect(typeof body.error?.code).toBe('string');
      if (target.expectMigration) {
        expect(res.statusCode).toBe(503);
        expect(body.error.code).toBe(MIGRATION_CODE);
        expect(body.error.retryable).toBe(false);
        expect(body.error.message).toContain('npm run db:migrate');
      } else {
        // P2010 落到通用分支：500 INTERNAL_ERROR，不给出误导性的 db:migrate 建议。
        expect(body.error.code).not.toBe(MIGRATION_CODE);
        expect(body.error.code).toBe('INTERNAL_ERROR');
        expect(res.statusCode).toBe(500);
        expect(body.error.message).not.toContain('db:migrate');
      }
    });
  }
});

describe('B. 残缺 _prisma_migrations（缺 migration_name 列）：P2010 由 /health /ready 就地消化', () => {
  it('helper 确实抛出 P2010（no such column），而不是 P2021/P2022', async () => {
    const client = makeClient('partial-migrations-table.sqlite');
    // 手工建残缺迁移表：不跑 migrate deploy，因此 Prisma 不会补全列。
    await client.$executeRawUnsafe(`CREATE TABLE "_prisma_migrations" ("id" INTEGER NOT NULL)`);
    const error = await schemaReadiness.checkSchemaReadiness(client as unknown as PrismaClient).then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe('P2010');
    expect((error as Error).message).toContain('no such column: migration_name');
  });

  it('同库 GET /ready → 503 + DB_UNAVAILABLE（route catch，不是 error-handler 的 envelope）', async () => {
    const client = new PrismaClient({ datasources: { db: { url: `file:${join(root, 'partial-migrations-table-route.sqlite').replaceAll('\\', '/')}` } } });
    clients.push(client);
    await client.$executeRawUnsafe(`CREATE TABLE "_prisma_migrations" ("id" INTEGER NOT NULL)`);
    const app = backend.buildApp({ prismaClient: client });
    await app.ready();
    try {
      const res = await app.inject({ method: 'GET', url: '/ready' });
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.code).toBe('DB_UNAVAILABLE');
      expect(body.code).not.toBe(MIGRATION_CODE);
      // error-handler 的 JSON envelope 形如 { error: { code, ... } }；此处由 route 自己 send，无该包装。
      expect(body.error).toBeUndefined();
      expect(body.database.status).toBe('error');
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(503);
      expect(health.json().database.status).toBe('error');
      expect(health.json().error).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});

describe('C. migration 未就绪走 model 层：P2021 → 503 DB_NEEDS_MIGRATION', () => {
  it('空库 POST /learning/legacy-reading/import → 503 + DB_NEEDS_MIGRATION（不是 500 INTERNAL_ERROR）', async () => {
    // 未应用任何 migration 的库：model 层 user.upsert（practiceUser）直接 P2021。
    const client = makeClient('empty.sqlite');
    const app = backend.buildApp({ prismaClient: client });
    await app.ready();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/learning/legacy-reading/import',
        headers: { 'content-type': 'application/json' },
        payload: { userName: '迁移用户' },
      });
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.error.code).toBe(MIGRATION_CODE);
      expect(body.error.message).toContain('npm run db:migrate');
    } finally {
      await app.close();
    }
  });
});
