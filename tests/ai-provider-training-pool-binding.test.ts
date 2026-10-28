/**
 * tests/ai-provider-training-pool-binding.test.ts — Phase B-1 Wave 2 Reviewer MAJOR 定向回归。
 *
 * 被修复的缺陷：buildApp 在 options.trainingPoolService 已注入时无条件复用该实例；若外部实例
 * 未绑定 runtimeResolver，训练池就会自行回落到 legacy CredentialStore，等于在同一进程里对
 * "runtime 唯一来源 = AiProviderState(device).defaultProfileId" 偷偷开了第二个事实源。
 *
 * 本文件验证修复后的注入契约（全部用真实实现，不用 mock 版 app/Profile service）：
 * 1. 默认 buildApp（生产路径，不注入任何资源）：训练池绑定的是本 app 自行创建的同一个
 *    AiProviderProfileService 实例，来源为 'profile-resolver'；默认资源全部落在临时目录。
 * 2. 注入未绑定 resolver 的 TrainingPoolService：buildApp 显式受控绑定到本 app 的 Profile
 *    service（结构化审计日志），任务读 defaultProfileId 快照，且绝不调用
 *    CredentialStore.resolveLearningAi()。
 * 3. 注入已绑定同一 resolver 的实例：幂等复用，不重复绑定、不产生额外绑定日志。
 * 4. 注入已绑定其它 resolver（含同库不同 Profile service 实例）的实例：fail fast 抛错，
 *    且不改写调用方实例。
 * 5. 既有 legacy fixture 路径不被破坏：显式注入 credentialStore（整 app 走 legacy 消费者）时
 *    buildApp 不伪造 Profile 绑定；实例首次真正使用 runtime 配置时才物化 legacy 兼容桥，
 *    并打印显式来源告警（source=legacy-credential-store），同样不调用 resolveLearningAi()。
 *
 * 隔离：临时 SQLite + 临时凭据文件 + fake ProfileKeyVault（无正式 DB / 正式凭据 / 真实上游；
 * 默认路径派生的 CREDENTIAL_FILE_PATH / DATABASE_URL / 导入目录全部指向本次临时目录）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const root = join(tmpdir(), `sheep-pool-binding-${randomUUID()}`);
const defaultDatabaseUrl = `file:${join(root, 'default-app.sqlite').replaceAll('\\', '/')}`;
const credentialFile = join(root, 'ai-config.json');

// 必须在任何 backend 模块（config.ts / db/prisma.ts）被加载之前改写这些环境变量：
// 默认生产路径会从 config 派生共享 Vault 与 prisma 单例，这里全部指向临时目录，
// 保证测试既不读正式 DB，也不读正式凭据文件。
process.env.DATABASE_URL = defaultDatabaseUrl;
process.env.CREDENTIAL_FILE_PATH = credentialFile;
process.env.IMPORT_STORAGE_DIR = join(root, 'imports');

type Backend = {
  app: typeof import('../backend/src/app.js');
  config: typeof import('../backend/src/config.js');
  credentials: typeof import('../backend/src/modules/credentials/store.js');
  aiProfiles: typeof import('../backend/src/modules/ai-profiles/service.js');
  trainingPool: { TrainingPoolService: typeof import('../backend/src/modules/learning/standalone-training-pool.js').StandaloneTrainingPoolService };
  aiClient: typeof import('../backend/src/modules/learning/ai-http-client.js');
  learningService: typeof import('../backend/src/modules/learning/service.js');
};

const LEGACY = { url: 'https://legacy.invalid/v1', model: 'legacy-model', key: 'legacy-key' };
const PROFILE_A = { url: 'https://profile-a.invalid/v1', model: 'model-a', key: 'key-a', apiType: 'chat-completions' as const };

let backend: Backend;
/** 默认 buildApp 路径使用的 prisma 单例：必须在清理临时目录前断开，否则 Windows 上 sqlite 句柄会锁住目录。 */
let singletonPrisma: PrismaClient | null = null;
const clients: PrismaClient[] = [];
const consoleLines: string[] = [];

function migrate(databaseUrl: string) {
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
}

beforeAll(async () => {
  mkdirSync(join(root, 'imports'), { recursive: true });
  // 收集结构化日志用于断言「显式标记」，不隐藏其它用例的日志语义（只在本文件内生效）。
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { consoleLines.push(args.map((arg) => String(arg)).join(' ')); });
  migrate(defaultDatabaseUrl);
  backend = {
    app: await import('../backend/src/app.js'),
    config: await import('../backend/src/config.js'),
    credentials: await import('../backend/src/modules/credentials/store.js'),
    aiProfiles: await import('../backend/src/modules/ai-profiles/service.js'),
    trainingPool: { TrainingPoolService: (await import('../backend/src/modules/learning/standalone-training-pool.js')).StandaloneTrainingPoolService },
    aiClient: await import('../backend/src/modules/learning/ai-http-client.js'),
    learningService: await import('../backend/src/modules/learning/service.js'),
  };
  singletonPrisma = (await import('../backend/src/db/prisma.js')).prisma;
});

afterAll(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.$disconnect();
  // 默认路径的 app 会用到 prisma 单例（健康检查 / 启动恢复），断开后才能删除临时目录。
  if (singletonPrisma) await singletonPrisma.$disconnect();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function markLogs(): number {
  return consoleLines.length;
}

function newLogs(mark: number): string[] {
  return consoleLines.slice(mark);
}

/** 每个用例独立的临时 SQLite（互不继承 Profile / default pointer / 池状态）。 */
async function freshClient(): Promise<PrismaClient> {
  const directory = join(root, `db-${randomUUID()}`);
  mkdirSync(directory, { recursive: true });
  const url = `file:${join(directory, 'binding.sqlite').replaceAll('\\', '/')}`;
  migrate(url);
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  return client;
}

/** 旧事实源：与 Profile 完全不同的 url/model/key，用于证明 runtime 不读它。 */
async function legacyStore(): Promise<InstanceType<Backend['credentials']['CredentialStore']>> {
  const credentials = new backend.credentials.CredentialStore(credentialFile);
  await credentials.save({ enabled: true, apiUrl: LEGACY.url, model: LEGACY.model, apiKey: LEGACY.key, apiType: 'chat-completions' });
  return credentials;
}

/** fake Profile Vault：按 credentialRef 隔离保存 key，不触碰 DPAPI / 正式凭据文件。 */
function createFakeVault() {
  const keys = new Map<string, string>();
  const status = (credentialRef: string) => ({ hasKey: keys.has(credentialRef), keyTail: (keys.get(credentialRef) ?? '').slice(-4), updatedAt: keys.has(credentialRef) ? new Date().toISOString() : null });
  const vault: import('../backend/src/modules/ai-profiles/service.js').ProfileKeyVault = {
    readKey: (credentialRef) => keys.get(credentialRef) ?? '',
    readStatus: status,
    writeKey: async (credentialRef, apiKey) => { keys.set(credentialRef, apiKey); return status(credentialRef); },
    deleteKey: async (credentialRef) => { keys.delete(credentialRef); return status(credentialRef); },
  };
  return { keys, vault };
}

/** 真实 AiProviderProfileService + fake Vault；默认 Profile = PROFILE_A（defaultModel/key 齐备）。 */
async function createProfileService(client: PrismaClient) {
  const { vault } = createFakeVault();
  const service = new backend.aiProfiles.AiProviderProfileService({ prisma: client, vault });
  const profile = await service.createProfile({ name: `绑定测试 ${randomUUID().slice(0, 8)}`, apiUrl: PROFILE_A.url, apiType: PROFILE_A.apiType, defaultModel: PROFILE_A.model });
  await service.setProfileKey(profile.id, PROFILE_A.key);
  await service.setDefaultProfile(profile.id);
  return { service, profileId: profile.id };
}

/** 可出题书（type=local → 具备可学习证据）。书在 buildApp 之后创建，避免启动恢复路径抢先入队。 */
async function seedEligibleBook(client: PrismaClient, userName: string) {
  const user = await backend.learningService.practiceUser(client, userName);
  const title = `绑定测试书 ${randomUUID().slice(0, 8)}`;
  const content = `当对方开始沉默或暴力应对时，你需要营造安全感。${'这是用于验证出题引文是否命中原文证据的本地填充文本。'.repeat(12)}`;
  const book = await client.book.create({ data: { title, normalizedTitle: title, authors: '["作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'local', url: `https://fixture.test/${randomUUID()}`, provider: 'fixture', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified', metadata: '{}' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content, contentHash: randomUUID().replaceAll('-', '').padEnd(64, 'f').slice(0, 64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: Array.from(content).length } });
  return { user, book };
}

/** 捕获训练池实际使用的 AI 配置（不访问真实上游：捕获后立即抛错）。
 * Step 4 批 1 起 shared 生成走 LearningAiClient；standalone client 的 call 底层仍是
 * backend.aiClient.callAi，所以在该层捕获实际发出的 URL/model/key 快照。 */
function captureGenerateStructured() {
  const captured: Array<{ url: string; model: string; apiKey: string; protocol: string }> = [];
  const spy = vi.spyOn(backend.aiClient, 'callAi').mockImplementation(async (request: { config: { url: string; model: string; apiKey: string; protocol: string } }) => {
    captured.push(request.config);
    throw new Error('capture-only');
  });
  return { captured, spy };
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('等待条件超时');
}

describe('Wave 2 training-pool 注入契约：runtime 唯一来源 = defaultProfileId', () => {
  it('默认 buildApp（生产路径）：训练池与本 app 的 AiProviderProfileService 是同一实例，来源为 profile-resolver', async () => {
    // 隔离自检：默认路径派生的一切资源都在本次临时目录内，绝不指向正式 DB / 正式凭据。
    expect(backend.config.config.databaseUrl).toBe(defaultDatabaseUrl);
    expect(backend.config.config.credentialFilePath).toBe(credentialFile);
    const bindings = backend.app.resolveRuntimeBindings({ trainingPoolEnabled: true });
    expect(bindings.aiProfileService).toBeInstanceOf(backend.aiProfiles.AiProviderProfileService);
    expect(bindings.trainingPool).toBeInstanceOf(backend.trainingPool.TrainingPoolService);
    // 同一实例 = 同一 SoT：训练池不可能再去读 legacy CredentialStore。
    expect(bindings.trainingPool!.boundRuntimeResolver).toBe(bindings.aiProfileService);
    expect(bindings.trainingPool!.runtimeSourceKind).toBe('profile-resolver');

    // 未开启训练池时不构造训练池（不额外引入 runtime 消费者）。
    expect(backend.app.resolveRuntimeBindings({}).trainingPool).toBeNull();

    // server.ts 同构的默认入口能正常启动，且启动过程没有 legacy 回落告警。
    const mark = markLogs();
    const app = backend.app.buildApp({ trainingPoolEnabled: true });
    await app.ready();
    try {
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
    expect(newLogs(mark).some((line) => line.includes('legacy-credential-store'))).toBe(false);
  });

  it('注入未绑定 resolver 的 TrainingPoolService：显式受控绑定到当前 Profile service，任务读 defaultProfileId 且不调用 resolveLearningAi', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    const { service, profileId } = await createProfileService(client);
    const pool = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2 });
    expect(pool.runtimeSourceKind).toBe('unbound');
    expect(pool.boundRuntimeResolver).toBeNull();

    const mark = markLogs();
    const app = backend.app.buildApp({ prismaClient: client, aiProfileService: service, trainingPoolService: pool });
    // 受控绑定：没有静默 legacy 回落，也没有第二事实源。
    expect(pool.boundRuntimeResolver).toBe(service);
    expect(pool.runtimeSourceKind).toBe('profile-resolver');
    expect(newLogs(mark).some((line) => line.includes('"scope":"training-pool"') && line.includes('"source":"profile-resolver"'))).toBe(true);

    const legacySpy = vi.spyOn(credentials, 'resolveLearningAi');
    const resolveSpy = vi.spyOn(service, 'resolveRuntimeSnapshot');
    const { captured } = captureGenerateStructured();

    const { user, book } = await seedEligibleBook(client, 'PoolBindingUser');
    await pool.enqueue(user.id, book.id);
    await waitFor(() => captured.length > 0);

    expect(captured[0]).toMatchObject({ url: PROFILE_A.url, model: PROFILE_A.model, apiKey: PROFILE_A.key });
    expect(captured[0]!.url).not.toBe(LEGACY.url);
    expect(await service.getDefaultProfileId()).toBe(profileId);
    // 用的是本 app 的 Profile service，且旧 resolveLearningAi 记忆完全未被调用。
    expect(resolveSpy).toHaveBeenCalled();
    expect(legacySpy).not.toHaveBeenCalled();
    expect(credentials.status().model).toBe(LEGACY.model);
    await app.close();
  });

  it('注入已绑定同一 resolver 的 TrainingPoolService：幂等复用，不重复绑定、不产生额外审计日志', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    const { service } = await createProfileService(client);
    const pool = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2 }, service);

    const mark = markLogs();
    const app = backend.app.buildApp({ prismaClient: client, aiProfileService: service, trainingPoolService: pool });
    expect(pool.boundRuntimeResolver).toBe(service);
    expect(pool.runtimeSourceKind).toBe('profile-resolver');
    expect(newLogs(mark).some((line) => line.includes('"scope":"training-pool"'))).toBe(false);
    await app.close();
  });

  it('注入已绑定其它 resolver 的 TrainingPoolService：fail fast，且不改写调用方实例', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    const { service } = await createProfileService(client);
    // 同库但不同实例的 Profile service（等价于"另一个 runtime 事实源"）。
    const foreignService = new backend.aiProfiles.AiProviderProfileService({ prisma: client, vault: createFakeVault().vault });
    const stubResolver: import('../backend/src/modules/ai-assistant/pi-adapter/types.js').ProfileRuntimeResolver = { resolveRuntimeSnapshot: async () => null };

    const stubBound = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2 }, stubResolver);
    expect(() => backend.app.buildApp({ prismaClient: client, aiProfileService: service, trainingPoolService: stubBound })).toThrow(/注入契约违反/);
    expect(() => backend.app.buildApp({ prismaClient: client, aiProfileService: service, trainingPoolService: stubBound })).toThrow(/defaultProfileId/);
    expect(stubBound.boundRuntimeResolver).toBe(stubResolver);

    const foreignBound = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2 }, foreignService);
    expect(() => backend.app.buildApp({ prismaClient: client, aiProfileService: service, trainingPoolService: foreignBound })).toThrow(/注入契约违反/);
    // 失败的注入不得偷偷改写外部实例的 runtime 来源。
    expect(foreignBound.boundRuntimeResolver).toBe(foreignService);
  });

  it('legacy fixture 路径不被破坏：不伪造 Profile 绑定，首次使用时显式物化 legacy 桥且不调用 resolveLearningAi', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    const pool = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2 });

    const mark = markLogs();
    // 显式注入 credentialStore（整 app 走 legacy 消费者）→ 允许该 fixture 的 legacy 语义。
    const app = backend.app.buildApp({ prismaClient: client, credentialStore: credentials, trainingPoolService: pool });
    expect(pool.boundRuntimeResolver).toBeNull();
    expect(pool.runtimeSourceKind).toBe('unbound');

    const legacySpy = vi.spyOn(credentials, 'resolveLearningAi');
    const { captured } = captureGenerateStructured();

    const { user, book } = await seedEligibleBook(client, 'PoolLegacyFixtureUser');
    await pool.enqueue(user.id, book.id);
    await waitFor(() => captured.length > 0);

    expect(captured[0]).toMatchObject({ url: LEGACY.url, model: LEGACY.model, apiKey: LEGACY.key });
    // legacy 来源被显式标记（可观测），并且不经过 resolveLearningAi 这条第二来源记忆。
    expect(pool.runtimeSourceKind).toBe('legacy-bridge');
    expect(legacySpy).not.toHaveBeenCalled();
    expect(newLogs(mark).some((line) => line.includes('"source":"legacy-credential-store"') && line.includes('"scope":"learning"'))).toBe(true);
    await app.close();
  });
});

/** MINOR-3：异步条件等待（状态需读库，谓词本身是 async）。 */
async function waitForAsync(predicate: () => Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('MINOR-3：claim 后 Runtime/Vault 配置读取异常必须进入明确失败状态', () => {
  it('resolver 抛错（Vault 损坏等价场景）→ 池 failed + 可诊断 lastError，不停留 generating，不静默无限重试', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    let resolverCalls = 0;
    const failingResolver: import('../backend/src/modules/ai-assistant/pi-adapter/types.js').ProfileRuntimeResolver = {
      async resolveRuntimeSnapshot() {
        resolverCalls += 1;
        throw new Error('Vault v2 凭据已损坏（fixture-ref）');
      },
    };
    const pool = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2 }, failingResolver);
    const { user, book } = await seedEligibleBook(client, 'PoolConfigFailureUser');
    const created = await pool.enqueue(user.id, book.id);

    await waitForAsync(async () => (await client.bookTrainingPool.findUnique({ where: { id: created.id } }))?.status === 'failed');
    const failedRow = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
    expect(failedRow?.status).toBe('failed');
    // 可诊断：原始失败原因进入 lastError（并带阶段标识），不是空、也不是「尚未配置 AI」这种误导性文案。
    expect(failedRow?.lastError).toContain('Vault v2 凭据已损坏');
    expect(failedRow?.lastError).toContain('AI 配置读取失败');
    // 明确终态：claim 已释放、heartbeat 清空，绝不留在 generating。
    expect(failedRow?.claimToken).toBeNull();
    expect(failedRow?.heartbeatAt).toBeNull();
    expect(failedRow?.completedAt).not.toBeNull();
    expect(resolverCalls).toBe(1);

    // stale recovery 与启动补池都不能把它重新拖回静默重试循环。
    await pool.recoverStalePools();
    await pool.recoverStalePools();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
    expect(after?.status).toBe('failed');
    expect(after?.attempt).toBe(1);
    expect(resolverCalls).toBe(1);
  });

  it('配置读取成功后、生成前的前置读库异常同样进入 failed（不留 generating，drain 不吞掉终态）', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    const { service } = await createProfileService(client);
    const { user, book } = await seedEligibleBook(client, 'PoolSetupReadFailureUser');
    // claim 成功之后，第一次读池行即抛错（模拟 SQLite/连接层在配置阶段之后失败）。
    let failRead = false;
    const failingClient = new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'bookTrainingPool') {
          const delegate = Reflect.get(target, prop, receiver) as Record<string, unknown>;
          return new Proxy(delegate, {
            get(inner, innerProp, innerReceiver) {
              if (innerProp === 'findUnique') {
                return async () => {
                  if (failRead) throw new Error('SETUP_READ_FAILURE');
                  return Reflect.get(inner, innerProp, innerReceiver) as unknown;
                };
              }
              return Reflect.get(inner, innerProp, innerReceiver) as unknown;
            },
          });
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    }) as PrismaClient;
    const pool = new backend.trainingPool.TrainingPoolService(failingClient, credentials, { targetCount: 2 }, service);
    // 直接构造 queued 池 + 显式 processTask：没有后台 drain 参与，失败点完全确定。
    const created = await client.bookTrainingPool.create({ data: { userId: user.id, bookId: book.id, status: 'queued', targetCount: 2 } });
    failRead = true;
    await pool.processTask(created.id);

    const row = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
    expect(row?.status).toBe('failed');
    expect(row?.lastError).toContain('SETUP_READ_FAILURE');
    expect(row?.claimToken).toBeNull();
    expect(row?.heartbeatAt).toBeNull();
  });

  it('无可用 default Profile（resolver 返回 null）→ 仍进入 failed 并写明「尚未配置 AI」（回归保护）', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    const emptyResolver: import('../backend/src/modules/ai-assistant/pi-adapter/types.js').ProfileRuntimeResolver = { resolveRuntimeSnapshot: async () => null };
    const pool = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2 }, emptyResolver);
    const { user, book } = await seedEligibleBook(client, 'PoolNoAiUser');
    const created = await pool.enqueue(user.id, book.id);

    await waitForAsync(async () => (await client.bookTrainingPool.findUnique({ where: { id: created.id } }))?.status === 'failed');
    const row = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
    expect(row?.lastError).toContain('尚未配置 AI');
    expect(row?.claimToken).toBeNull();
  });

  it('正常 stale recovery 行为保留：heartbeat 过期的 generating 任务仍回到 queued 并被重新调度', async () => {
    const client = await freshClient();
    const credentials = await legacyStore();
    const { service } = await createProfileService(client);
    const { user, book } = await seedEligibleBook(client, 'PoolStaleRecoveryUser');
    const pool = new backend.trainingPool.TrainingPoolService(client, credentials, { targetCount: 2, claimTtlMs: 50 }, service);
    // 造一个「generating 且 heartbeat 已过期」的崩溃残留（模拟进程在 claim 后死掉），不经队列路径。
    const created = await client.bookTrainingPool.create({
      data: {
        userId: user.id,
        bookId: book.id,
        status: 'generating',
        targetCount: 2,
        claimToken: 'dead-worker:token',
        claimedAt: new Date(Date.now() - 10_000),
        heartbeatAt: new Date(Date.now() - 10_000),
      },
    });
    const { captured, spy } = captureGenerateStructured();
    try {
      await pool.recoverStalePools();
      await waitForAsync(async () => {
        if (captured.length === 0) return false;
        const row = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
        return row?.status === 'generating' || row?.status === 'partial' || row?.status === 'failed' || row?.status === 'ready';
      });
      const row = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
      expect(row?.status).not.toBe('queued');
      expect(captured.length).toBeGreaterThan(0);
      expect(captured[0]).toMatchObject({ url: PROFILE_A.url, model: PROFILE_A.model });
    } finally {
      spy.mockRestore();
    }
  });
});
