/**
 * tests/users-identity-probe.test.ts — VAN-62 批次 4：最小 users 模块的只读身份探测契约。
 *
 * 覆盖：空历史零写入 / profile-only 持久负例（不依赖 Task 等已删域模型）/ 单用户书见数据计数与兼容键 /
 * 多用户 split / 非 local:user: 前缀排除。
 *
 * 隔离：临时 SQLite（schema-template 副本）+ 临时凭据与导入目录；env 在 backend 动态 import 之前钉住、
 * afterAll 恢复原值并断开 globalPrisma；BookImportService 注入真实实例但周期恢复 noop（无定时器轮询临时库）。
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { copySchemaTemplateTo } from './schema-template.js';

// 必须在任何 backend 模块（config.ts / db/prisma.ts）加载之前钉住环境变量；原值在 afterAll 恢复。
const previousEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  CREDENTIAL_FILE_PATH: process.env.CREDENTIAL_FILE_PATH,
  IMPORT_STORAGE_DIR: process.env.IMPORT_STORAGE_DIR,
  CORS_ORIGIN: process.env.CORS_ORIGIN,
  LOG_LEVEL: process.env.LOG_LEVEL,
};
const envRoot = join(tmpdir(), `users-identity-env-${randomUUID()}`);
mkdirSync(envRoot, { recursive: true });
process.env.DATABASE_URL = `file:${join(envRoot, 'env.sqlite').replaceAll('\\', '/')}`;
process.env.CREDENTIAL_FILE_PATH = join(envRoot, 'ai-config.json');
process.env.IMPORT_STORAGE_DIR = join(envRoot, 'imports');
process.env.CORS_ORIGIN = 'http://127.0.0.1:4274';
process.env.LOG_LEVEL = 'warn';

type Backend = {
  buildApp: typeof import('../backend/src/app.js').buildApp;
  BookImportService: typeof import('../backend/src/modules/book-import/service.js').BookImportService;
  CredentialStore: typeof import('../backend/src/modules/credentials/store.js').CredentialStore;
};
let backend: Backend;
/** 本文件加载 app.js 时按 envRoot 创建的全局 prisma 单例，必须在清理前断开。 */
let globalPrisma: PrismaClient | null = null;

/** 与 CredentialProtector 结构一致（不引 backend 模块，避免提前触发 config 求值）。 */
class TestProtector {
  protect(plaintext: string) { return Buffer.from(plaintext, 'utf8').toString('base64url'); }
  unprotect(ciphertext: string) { return Buffer.from(ciphertext, 'base64url').toString('utf8'); }
}

const roots: string[] = [];
const clients: PrismaClient[] = [];
const apps: Array<{ close: () => Promise<void> }> = [];

beforeAll(async () => {
  // env 就位后才加载 backend：config.ts 在此刻首次求值。
  backend = {
    buildApp: (await import('../backend/src/app.js')).buildApp,
    BookImportService: (await import('../backend/src/modules/book-import/service.js')).BookImportService,
    CredentialStore: (await import('../backend/src/modules/credentials/store.js')).CredentialStore,
  };
  globalPrisma = (await import('../backend/src/db/prisma.js')).prisma;
}, 120_000);

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

afterAll(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  if (globalPrisma) await globalPrisma.$disconnect().catch(() => undefined);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(envRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** 临时库 + 真实 BookImportService（周期恢复 noop）+ 生产组合 app。 */
async function makeFixture() {
  const root = join(tmpdir(), `users-identity-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'identity.sqlite');
  copySchemaTemplateTo(database);
  const client = new PrismaClient({ datasources: { db: { url: `file:${database.replaceAll('\\', '/')}` } } });
  clients.push(client);
  const credentials = new backend.CredentialStore(join(root, 'ai-config.json'), new TestProtector());
  const importService = new backend.BookImportService(client, { storage: { root: join(root, 'imports'), tempDir: join(root, 'imports', 'temp'), originalsDir: join(root, 'imports', 'originals'), coversDir: join(root, 'imports', 'covers') } });
  // 后台周期恢复不参与本测试语义：spy 成 noop，避免定时器轮询临时库。
  vi.spyOn(importService, 'startPeriodicRecovery').mockImplementation(() => undefined);
  const app = backend.buildApp({ prismaClient: client, credentialStore: credentials, importService });
  apps.push(app);
  await app.ready();
  return { root, client, app };
}

const probe = (app: { inject: (options: never) => Promise<{ statusCode: number; json: () => never }> }) =>
  app.inject({ method: 'GET', url: '/users/identity-probe' } as never) as never as Promise<{ statusCode: number; json: () => { localUsers: Array<{ externalKey: string; displayName: string; createdAt: string; hasUserData: boolean; counts: Record<string, number> }>; split: boolean } }>;

const DELETED_DOMAIN_KEYS = ['tasks', 'dailyReviews', 'weekReviews', 'waterRecords'] as const;

describe('/users/identity-probe（只读身份探测，书见保留语义）', () => {
  it('空历史：localUsers=[]、split=false，且探测零写入', async () => {
    const { client, app } = await makeFixture();
    const response = await probe(app);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toEqual({ localUsers: [], split: false });
    expect(await client.user.count()).toBe(0);
  }, 120_000);

  it('profile-only 持久负例：practiceUser 自动建的 profile 行不算用户数据（hasUserData=false，兼容键恒 0）', async () => {
    const { client, app } = await makeFixture();
    // 模拟任意书见读写：practiceUser 会 upsert User + learningProfile。
    const user = await client.user.create({ data: { externalKey: 'local:user:profileonly', displayName: 'profileonly', learningProfile: { create: {} }, learningPreferences: { create: { language: 'zh-CN', contentTypes: '[]' } } } });
    const response = await probe(app);
    const entry = response.json().localUsers.find((item) => item.externalKey === 'local:user:profileonly');
    expect(entry).toBeDefined();
    expect(entry!.hasUserData).toBe(false);
    for (const key of DELETED_DOMAIN_KEYS) expect(entry!.counts[key]).toBe(0);
    expect(Object.values(entry!.counts).reduce((a, b) => a + b, 0)).toBe(0);
    expect(await client.user.count()).toBe(1);
    expect(await client.learningProfile.count({ where: { userId: user.id } })).toBe(1);
  }, 120_000);

  it('单用户书见数据：legacy 阅读数据与书籍/导入计数命中，hasUserData=true，兼容键恒 0', async () => {
    const { client, app } = await makeFixture();
    const user = await client.user.create({ data: { externalKey: 'local:user:reader', displayName: 'reader', learningProfile: { create: {} } } });
    const book = await client.book.create({ data: { userId: user.id, title: '保留书', normalizedTitle: '保留书', authors: '[]', language: 'zh-CN' } });
    await client.bookImport.create({ data: { userId: user.id, originalFileName: 'a.txt', fileType: 'txt', fileSize: 10, fileHash: 'h1', internalFilePath: 'originals/a.txt', bookId: book.id, status: 'completed' } });
    const legacy = await client.legacyBook.create({ data: { userId: user.id, legacyId: 'old-1', title: '旧书' } });
    await client.legacyReadingNote.create({ data: { userId: user.id, legacyId: 'n-1', legacyBookId: legacy.id, title: '笔记', content: '内容' } });
    await client.legacyQuote.create({ data: { userId: user.id, legacyId: 'q-1', legacyBookId: legacy.id, text: '金句' } });
    await client.learningDay.create({ data: { userId: user.id, localDate: '2026-10-08', timezone: 'Asia/Shanghai' } });

    const response = await probe(app);
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.split).toBe(false);
    const entry = body.localUsers.find((item) => item.externalKey === 'local:user:reader');
    expect(entry).toMatchObject({ externalKey: 'local:user:reader', displayName: 'reader', hasUserData: true });
    expect(typeof entry!.createdAt).toBe('string');
    expect(entry!.counts).toMatchObject({ books: 1, bookImports: 1, legacyBooks: 1, legacyNotes: 1, legacyQuotes: 1, learningDays: 1 });
    for (const key of DELETED_DOMAIN_KEYS) expect(entry!.counts[key]).toBe(0);
  }, 120_000);

  it('多用户 → split=true；非 local:user: 前缀不计入', async () => {
    const { client, app } = await makeFixture();
    await client.user.create({ data: { externalKey: 'local:user:a', displayName: 'a', learningProfile: { create: {} } } });
    await client.user.create({ data: { externalKey: 'local:user:b', displayName: 'b', learningProfile: { create: {} } } });
    await client.user.create({ data: { externalKey: 'archived:user:c', displayName: 'c' } });
    const response = await probe(app);
    const body = response.json();
    expect(body.split).toBe(true);
    expect(body.localUsers.map((item) => item.externalKey)).toEqual(['local:user:a', 'local:user:b']);
  }, 120_000);
});
