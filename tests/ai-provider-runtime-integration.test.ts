/**
 * tests/ai-provider-runtime-integration.test.ts — Phase B-1 Wave 2：runtime consumer 接入 Profile 唯一事实源。
 *
 * Assistant 产品层剥离后保留的共享契约（真实实现，不用 mock 版 Profile service）：
 * 1. Learning：临时 ai:{url,model,protocol} 语义兼容（url/model 仍以请求体为准），apiKey 只来自
 *    runtime 快照；不写 Profile/Vault/catalog/pointer；无 default Profile → 502 fail closed，
 *    不回落到旧 CredentialStore。
 * 2. 在途请求冻结（合同第九/十节）：default Profile 快照在请求开始时解析一次 —— 解析后切 default、
 *    改 URL/model、轮换 Key 都不影响在途请求；下一请求读新值。legacyCredentialsProfileId 绝不参与。
 * 3. Training Pool：后台任务使用注入 resolver 的 default Profile 快照，绝不调用
 *    CredentialStore.resolveLearningAi()（第二事实源），也不持久化完整 key；resolver 返回 null
 *    → 池任务 failed 明确报「尚未配置 AI」。
 * 4. secret 不泄漏：API 响应/错误体绝不携带任何完整 Key（Profile key / legacy key）。
 *
 * 隔离：临时 SQLite + 临时凭据文件 + fake ProfileKeyVault（无 DPAPI、无正式 DB/正式凭据/真实上游）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { AiProviderProfileService, type ProfileKeyVault } from '../backend/src/modules/ai-profiles/service.js';
import type { ProfileRuntimeResolver } from '../backend/src/modules/ai-assistant/pi-adapter/types.js';
import { resolveLearningAiConfig } from '../backend/src/modules/learning/training-pool/ai-config.js';
import { learningRoutes } from '../backend/src/modules/learning/routes.js';
import { createStandaloneLearningAiSeam } from '../backend/src/modules/learning/standalone-ai.js';
import { practiceUser, type LearningAiMonthlyAnalyzer } from '../backend/src/modules/learning/service.js';
import type { ResolvedAiConfig } from '../backend/src/modules/learning/schema.js';
import { StandaloneTrainingPoolService as TrainingPoolService } from '../backend/src/modules/learning/standalone-training-pool.js';
import * as learningAiClient from '../backend/src/modules/learning/ai-http-client.js';

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const roots: string[] = [];
const clients: PrismaClient[] = [];
const apps: Array<{ close(): Promise<void> }> = [];

const LEGACY = { url: 'https://legacy.invalid/v1', model: 'legacy-model', key: 'legacy-key' };
const PROFILE_A = { url: 'https://profile-a.invalid/v1', model: 'model-a', key: 'key-a', apiType: 'chat-completions' as const };
const PROFILE_B = { url: 'https://profile-b.invalid/v1', model: 'gpt-5.6-terra', key: 'key-b', apiType: 'responses' as const };

afterEach(async () => {
  // 失败路径安全网：先释放所有挂起 gate（HTTP 请求 / 池任务），再 await 已登记的
  // pending work（真实 request/job 结算 promise，池任务用 status 轮询到终态）真正完成，
  // 然后才恢复 mock / 关 app / 断连 / 删库 —— 不用固定 sleep 当结算保证。
  for (const release of [...activeReleases]) release();
  activeReleases.clear();
  await Promise.allSettled([...pendingWork]);
  pendingWork.clear();
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** fake Profile Vault：按 credentialRef 隔离保存 key，不触碰 DPAPI / 正式凭据文件。 */
function createFakeVault() {
  const keys = new Map<string, string>();
  const status = (credentialRef: string) => ({ hasKey: keys.has(credentialRef), keyTail: (keys.get(credentialRef) ?? '').slice(-4), updatedAt: keys.has(credentialRef) ? new Date().toISOString() : null });
  const vault: ProfileKeyVault = {
    readKey: (credentialRef) => keys.get(credentialRef) ?? '',
    readStatus: status,
    writeKey: async (credentialRef, apiKey) => { keys.set(credentialRef, apiKey); return status(credentialRef); },
    deleteKey: async (credentialRef) => { keys.delete(credentialRef); return status(credentialRef); },
  };
  return { keys, vault };
}

type FixtureOptions = { withBook?: boolean; monthlyHold?: boolean };

/** 活跃 fixture 的在途 gate 清理表：失败路径也保证释放挂起请求/任务后再断连/删库。 */
const activeReleases = new Set<() => void>();
/** 在途工作跟踪表：afterEach 在关闭 app / 断连前必须 await 这些 promise 真正结算，不靠固定等待。 */
const pendingWork = new Set<Promise<unknown>>();
function track<T>(promise: T): T {
  if (promise && typeof (promise as { then?: unknown }).then === 'function') {
    const item = promise as unknown as Promise<unknown>;
    pendingWork.add(item);
    void item.then(() => pendingWork.delete(item), () => pendingWork.delete(item));
  }
  return promise;
}

/** 轮询到池任务进入终态（failed/ready/partial）后返回该行；超期仍在途必须显式抛错，不静默返回掩盖 cleanup 失败。 */
function poolSettled(client: PrismaClient, id: string) {
  return (async () => {
    let row = await client.bookTrainingPool.findUnique({ where: { id } });
    for (let index = 0; index < 250 && !(row && (row.status === 'failed' || row.status === 'ready' || row.status === 'partial')); index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      row = await client.bookTrainingPool.findUnique({ where: { id } });
    }
    if (!row || (row.status !== 'failed' && row.status !== 'ready' && row.status !== 'partial')) {
      throw new Error(`poolSettled 超期：pool ${id} 未进入终态（当前 status=${row?.status ?? 'missing'}），cleanup/barrier 失败`);
    }
    return row;
  })();
}

async function fixture(options: FixtureOptions = {}) {
  const root = join(tmpdir(), `sheep-ai-runtime-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const databaseUrl = `file:${join(root, 'runtime.sqlite').replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  clients.push(client);

  // 旧事实源（必须证明 runtime 完全不依赖它）：legacy store 里放与 Profile 不同的 url/model/key。
  const credentials = new CredentialStore(join(root, 'ai-config.json'));
  await credentials.save({ enabled: true, apiUrl: LEGACY.url, model: LEGACY.model, apiKey: LEGACY.key, apiType: 'chat-completions' });

  // 生产实现：真实 AiProviderProfileService（defaultProfileId → Profile → Vault）+ fake Vault。
  const { keys, vault } = createFakeVault();
  const service = new AiProviderProfileService({ prisma: client, vault });
  const profileA = await service.createProfile({ name: 'Runtime A', apiUrl: PROFILE_A.url, apiType: PROFILE_A.apiType, defaultModel: PROFILE_A.model });
  await service.setProfileKey(profileA.id, PROFILE_A.key);
  const profileB = await service.createProfile({ name: 'Runtime B', apiUrl: PROFILE_B.url, apiType: PROFILE_B.apiType, defaultModel: PROFILE_B.model });
  await service.setProfileKey(profileB.id, PROFILE_B.key);
  await service.setDefaultProfile(profileA.id);
  // legacyCredentialsProfileId 只服务旧 /v1/credentials 设置页兼容；runtime 绝不能读它。
  await client.aiProviderState.upsert({ where: { id: 'device' }, create: { id: 'device', legacyCredentialsProfileId: profileB.id }, update: { legacyCredentialsProfileId: profileB.id } });

  const monthlyAnalyses: ResolvedAiConfig[] = [];
  /** 只挂起首个 analyzer 调用（模拟唯一一条在途请求持有旧快照）；后续请求立即完成。 */
  let monthlyHoldPending = options.monthlyHold === true;
  let releaseMonthly: (() => void) | null = null;
  const releaseMonthlyGate = () => { releaseMonthly?.(); releaseMonthly = null; };
  activeReleases.add(releaseMonthlyGate);
  let markMonthlyEntered!: () => void;
  const monthlyEntered = new Promise<void>((resolve) => { markMonthlyEntered = resolve; });
  const monthlyAnalyzer: LearningAiMonthlyAnalyzer = async ({ config }) => {
    monthlyAnalyses.push(config);
    markMonthlyEntered();
    if (monthlyHoldPending) {
      monthlyHoldPending = false;
      await new Promise<void>((resolve) => { releaseMonthly = resolve; });
    }
    return {
      progress: '进度',
      stableAbility: '稳定能力',
      weakPoint: '薄弱点',
      errorPattern: '错误模式',
      nextMonthFocus: '下月重点',
      bookSuggestion: '书目建议',
      practiceSuggestion: '练习建议',
      plan: { focus: ['重点'], weeklyQuestionCount: 5, difficulty: 'easy' },
    };
  };

  const app = Fastify();
  await app.register(async (instance) => learningRoutes(instance, client, credentials, undefined, undefined, undefined, undefined, monthlyAnalyzer, undefined, createStandaloneLearningAiSeam(credentials, service)));
  await app.ready();
  apps.push(app);

  let bookId: string | null = null;
  if (options.withBook) {
    const book = await client.book.create({ data: { title: '运行时测试书', normalizedTitle: '运行时测试书', authors: '["作者"]', language: 'zh-CN' } });
    const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
    const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'local', url: 'https://fixture.test/runtime', provider: 'fixture', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified', metadata: '{}' } });
    const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
    await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: `${'证'.repeat(599)}。`, contentHash: 'f'.repeat(64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: 600 } });
    bookId = book.id;
  }

  return { app, client, credentials, service, keys, monthlyAnalyses, monthlyEntered, releaseMonthly: releaseMonthlyGate, profileA, profileB, bookId };
}

describe('Wave 2 runtime：Learning', () => {
  it('临时 ai:{url,model,protocol} 语义兼容，apiKey 只来自 Profile 快照；不写 Profile/Vault/catalog/pointer', async () => {
    const { app, client, credentials, monthlyAnalyses, keys, profileA, profileB } = await fixture();
    const beforeState = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    const beforeProfiles = await client.aiProviderProfile.findMany({ orderBy: { name: 'asc' } });

    const response = await app.inject({
      method: 'POST',
      url: '/learning/monthly-report/analysis',
      payload: { userName: 'RuntimeLearningUser', month: '2026-09', ai: { url: 'https://temp.invalid/v1', model: 'temp-model', protocol: 'responses' } },
    });
    expect(response.statusCode).toBe(200);
    expect(monthlyAnalyses).toHaveLength(1);
    // 旧语义保留：临时 url/model/protocol 生效；Key 来自 default Profile 的 Vault ref（不是 legacy key）。
    expect(monthlyAnalyses[0]).toEqual({ url: 'https://temp.invalid/v1', model: 'temp-model', apiKey: PROFILE_A.key, protocol: 'responses' });
    expect(JSON.stringify(response.json())).not.toContain(PROFILE_A.key);
    expect(JSON.stringify(response.json())).not.toContain(LEGACY.key);

    // 临时参数不持久化到任何配置事实源：Profile 行 / Vault ref / catalog / pointer 全部不变。
    expect(await client.aiProviderProfile.findMany({ orderBy: { name: 'asc' } })).toMatchObject(beforeProfiles);
    expect(await client.aiProviderState.findUnique({ where: { id: 'device' } })).toMatchObject({ defaultProfileId: beforeState!.defaultProfileId, legacyCredentialsProfileId: profileB.id });
    const credentialRefs = (await client.aiProviderProfile.findMany({ select: { credentialRef: true } })).map((profile) => profile.credentialRef).sort();
    expect([...keys.keys()].sort()).toEqual(credentialRefs);
    expect(await client.aiProviderModel.count()).toBe(0);
    // 旧 CredentialStore 的 runtime 相关字段保持原样（learning last-known-good 记忆与 runtime 无关）。
    expect(credentials.status()).toMatchObject({ apiUrl: LEGACY.url, model: LEGACY.model, hasKey: true });
    await app.close();
  });

  it('无 default Profile → 502 明确错误，绝不回落到旧 CredentialStore（即使它有可用 url/model/key）', async () => {
    const { app, credentials, service, monthlyAnalyses } = await fixture();
    expect(credentials.status()).toMatchObject({ apiUrl: LEGACY.url, model: LEGACY.model, hasKey: true });

    await service.clearDefaultProfile();
    const response = await app.inject({
      method: 'POST',
      url: '/learning/monthly-report/analysis',
      payload: { userName: 'RuntimeLearningUser', month: '2026-09', ai: { url: 'https://temp.invalid/v1', model: 'temp-model' } },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json().message).toContain('尚未配置 AI');
    expect(monthlyAnalyses).toHaveLength(0);
    expect(JSON.stringify(response.json())).not.toContain(LEGACY.key);
    await app.close();
  });

  it('在途请求冻结（真实 HTTP 消费者）：挂起旧请求 → 切 default / 改 URL/model / 换 Key → 旧请求仍用旧快照完成，下一请求用新配置', async () => {
    const { app, credentials, service, monthlyAnalyses, monthlyEntered, releaseMonthly, profileA, profileB } = await fixture({ monthlyHold: true });

    // 在途请求 1：真实 POST 进入 monthlyAnalyzer 后挂起（此刻 runtime 快照已解析并冻结）。
    const firstResponse = track(app.inject({
      method: 'POST',
      url: '/learning/monthly-report/analysis',
      payload: { userName: 'RuntimeFreezeUser', month: '2026-09', ai: { url: 'https://temp.invalid/v1', model: 'temp-model', protocol: 'responses' } },
    }));
    await monthlyEntered;
    expect(monthlyAnalyses).toHaveLength(1);
    expect(monthlyAnalyses[0]).toEqual({ url: 'https://temp.invalid/v1', model: 'temp-model', apiKey: PROFILE_A.key, protocol: 'responses' });

    // 在途期间三件事同时发生：切 default、改 Profile A 的 URL/model、轮换 A 的 Key。
    await service.setDefaultProfile(profileB.id);
    await service.updateProfile(profileA.id, { apiUrl: 'https://profile-a2.invalid/v1', defaultModel: 'model-a2' });
    await service.setProfileKey(profileA.id, 'key-a2');

    // 释放挂起请求：已冻结的配置绝不随之变化（response 完成后旧快照仍原样）。
    releaseMonthly();
    const first = await firstResponse;
    expect(first.statusCode).toBe(200);
    expect(monthlyAnalyses[0]).toEqual({ url: 'https://temp.invalid/v1', model: 'temp-model', apiKey: PROFILE_A.key, protocol: 'responses' });
    expect(JSON.stringify(first.json())).not.toContain(PROFILE_A.key);

    // 下一请求读新 default（B）——url/model 仍按临时参数，Key/protocol 来自新快照；legacy 指针不参与。
    const second = await app.inject({
      method: 'POST',
      url: '/learning/monthly-report/analysis',
      payload: { userName: 'RuntimeFreezeUser', month: '2026-10', ai: { url: 'https://temp.invalid/v1', model: 'temp-model' } },
    });
    expect(second.statusCode).toBe(200);
    expect(monthlyAnalyses[1]).toEqual({ url: 'https://temp.invalid/v1', model: 'temp-model', apiKey: PROFILE_B.key, protocol: PROFILE_B.apiType });
    expect(JSON.stringify(second.json())).not.toContain(LEGACY.key);
    expect(credentials.status()).toMatchObject({ apiUrl: LEGACY.url, model: LEGACY.model });
    await app.close();
  });

  it('无 default Profile → resolveLearningAiConfig 返回 null（fail closed，绝不回落 legacy store）', async () => {
    const { app, credentials, service } = await fixture();
    await service.clearDefaultProfile();
    expect(await resolveLearningAiConfig(service)).toBeNull();
    // legacy store 仍有完整可用配置，但返回 null 证明它绝不作为第二事实源。
    expect(credentials.status()).toMatchObject({ apiUrl: LEGACY.url, model: LEGACY.model, hasKey: true });
    await app.close();
  });
});

describe('Wave 2 runtime：Training Pool 后台任务', () => {
  it('使用注入 resolver 的 default Profile 快照，不调用 CredentialStore.resolveLearningAi()', async () => {
    const { app, client, credentials, service, bookId } = await fixture({ withBook: true });
    const captured: ResolvedAiConfig[] = [];
    const generateStructuredSpy = vi.spyOn(learningAiClient, 'callAi').mockImplementation(async (request: { config: ResolvedAiConfig }) => {
      captured.push(request.config);
      throw new Error('capture-only');
    });
    const resolveLearningAiSpy = vi.spyOn(credentials, 'resolveLearningAi');

    const user = await practiceUser(client, 'RuntimePoolUser');
    const pool = new TrainingPoolService(client, credentials, { targetCount: 2 }, service);
    const created = await pool.enqueue(user.id, bookId!);

    // barrier：任务真正结算（failed）后才恢复 spy / 断开连接；同时登记给 afterEach 兜底。
    const settled = track(poolSettled(client, created.id));
    const settledRow = await settled;
    expect(settledRow?.status).toBe('failed');
    generateStructuredSpy.mockRestore();

    expect(captured.length).toBeGreaterThan(0);
    expect(captured[0]).toMatchObject({ url: PROFILE_A.url, model: PROFILE_A.model, apiKey: PROFILE_A.key });
    expect(captured[0].url).not.toBe(LEGACY.url);
    expect(resolveLearningAiSpy).not.toHaveBeenCalled();
    await app.close();
  });

  it('后台任务在途冻结：旧 job 保持任务开始时的快照，结算后下一真实 pool task 用新 default', async () => {
    const { app, client, credentials, service, profileB, bookId } = await fixture({ withBook: true });
    const captured: ResolvedAiConfig[] = [];
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    activeReleases.add(release); // 失败路径安全网：断言抛出时也会释放 job 并等它结算
    let call = 0;
    const generateStructuredSpy = vi.spyOn(learningAiClient, 'callAi').mockImplementation(async (request: { config: ResolvedAiConfig }) => {
      call += 1;
      captured.push(request.config);
      if (call === 1) {
        // 首个 job 带着冻结快照进入生成并挂起，等待外部完成 default 切换后才释放。
        markEntered();
        await held;
      }
      throw new Error('capture-only');
    });

    const user = await practiceUser(client, 'RuntimePoolFreezeUser');
    const pool = new TrainingPoolService(client, credentials, { targetCount: 2 }, service);
    const first = await pool.enqueue(user.id, bookId!);
    // 结算 promise 必须在 enqueue 返回后立刻登记（先于任何 await/断言）：这样任何早期失败
    // 都留下 pending 记录，afterEach 释放 gate 后会 await 到该 job 真正终态。
    const firstSettledPromise = track(poolSettled(client, first.id));

    // barrier 1：job 已进入生成（快照已冻结）。
    await entered;
    expect(captured[0]).toMatchObject({ url: PROFILE_A.url, model: PROFILE_A.model, apiKey: PROFILE_A.key });
    // 在途期间切 default 到 B（真正提交后才继续）。
    await service.setDefaultProfile(profileB.id);
    release();

    // barrier 2：首个 job 真正结算（failed）后才继续下一任务。
    const firstSettled = await firstSettledPromise;
    expect(firstSettled?.status).toBe('failed');
    // 旧 job 捕获的配置仍是任务开始时的 default（A），绝不是期间切换的 B。
    expect(captured[0]).toMatchObject({ url: PROFILE_A.url, model: PROFILE_A.model, apiKey: PROFILE_A.key });

    // 启动下一真实 pool task：捕获到的是新 default（B）；同样立刻登记结算。
    const second = await pool.enqueue(user.id, bookId!);
    const secondSettled = await track(poolSettled(client, second.id));
    generateStructuredSpy.mockRestore();
    expect(secondSettled?.status).toBe('failed');
    expect(captured[1]).toMatchObject({ url: PROFILE_B.url, model: PROFILE_B.model, apiKey: PROFILE_B.key });
    await app.close();
  });

  it('resolver 返回 null → 池任务 failed（明确「尚未配置 AI」），不回落到 legacy CredentialStore', async () => {
    const { app, client, credentials, bookId } = await fixture({ withBook: true });
    const resolveLearningAiSpy = vi.spyOn(credentials, 'resolveLearningAi');
    const nullResolver: ProfileRuntimeResolver = { resolveRuntimeSnapshot: async () => null };

    const user = await practiceUser(client, 'RuntimePoolUser');
    const pool = new TrainingPoolService(client, credentials, { targetCount: 2 }, nullResolver);
    const created = await pool.enqueue(user.id, bookId!);

    let settled = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
    for (let index = 0; index < 250 && settled?.status !== 'failed'; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      settled = await client.bookTrainingPool.findUnique({ where: { id: created.id } });
    }
    expect(settled?.status).toBe('failed');
    expect(settled?.lastError).toContain('尚未配置 AI');
    // legacy store 里有可用 url/model/key，但注入 resolver 后绝不回落到它。
    expect(credentials.status()).toMatchObject({ apiUrl: LEGACY.url, model: LEGACY.model, hasKey: true });
    expect(resolveLearningAiSpy).not.toHaveBeenCalled();
    await app.close();
  });
});
