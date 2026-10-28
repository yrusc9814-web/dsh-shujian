import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { CredentialVaultV2 } from '../backend/src/modules/credentials/vault.js';
import type { CredentialProtector } from '../backend/src/modules/credentials/dpapi.js';
import { AiProviderProfileService, type ModelCatalogFetcher } from '../backend/src/modules/ai-profiles/service.js';
import { defaultModelCatalogFetcher } from '../backend/src/modules/ai-profiles/service.js';
import { aiProfileRoutes } from '../backend/src/modules/ai-profiles/routes.js';
import errorHandler from '../backend/src/plugins/error-handler.js';

/**
 * Phase B-1 Wave 1 — Model Catalog 专项测试（合同第七/八节 + 第十一节 Catalog 清单）。
 * 全部使用临时 SQLite（迁移部署到临时 DB）+ fake protector + controlled fetcher。
 * 不访问正式 workbench.sqlite、正式 DPAPI 凭据、真实上游。
 */

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const keyA = 'fixture-catalog-key-AAAA';
const keyB = 'fixture-catalog-key-BBBB';

class TestProtector implements CredentialProtector {
  protect(plaintext: string): string {
    return Buffer.from(plaintext, 'utf8').toString('base64url');
  }

  unprotect(ciphertext: string): string {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

const roots: string[] = [];
const clients: PrismaClient[] = [];

function makeControlledFetcher(responses: string[][]) {
  const calls: number[] = [];
  const fetcher: ModelCatalogFetcher = async () => {
    const index = calls.length;
    calls.push(index);
    const next = responses[index];
    if (!next) throw new Error(`unexpected fetch call #${index + 1}`);
    return next;
  };
  return { calls, fetcher };
}

type Fixture = {
  root: string;
  prisma: PrismaClient;
  service: AiProviderProfileService;
  calls: number[];
};

async function makeFixture(fetcher: ModelCatalogFetcher): Promise<Fixture> {
  const root = join(tmpdir(), `sheep-ai-catalog-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'workbench.sqlite');
  const url = `file:${database.replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy', '--schema', join(process.cwd(), 'prisma', 'schema.prisma')], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  clients.push(prisma);
  const vault = new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector: new TestProtector() });
  const service = new AiProviderProfileService({ prisma, vault, fetcher });
  return { root, prisma, service, calls: [] as number[] };
}

/** 拦截 $transaction：把回调中的 tx.aiProviderModel.upsert 替换为抛错版本，触发真实交互式事务回滚。 */
function withFailingTxUpsert(client: PrismaClient): PrismaClient {
  const original = (client as unknown as { $transaction: unknown }).$transaction;
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
          (original as (...args: unknown[]) => unknown).call(target, (tx: unknown) => {
            const proxiedTx = new Proxy(tx, {
              get(tTarget, tProp) {
                if (tProp === 'aiProviderModel') {
                  const model = Reflect.get(tTarget, tProp, tTarget) as Record<string, unknown>;
                  return new Proxy(model, {
                    get(mTarget, mProp) {
                      if (mProp === 'upsert') return async () => { throw new Error('forced transaction failure'); };
                      return Reflect.get(mTarget, mProp, mTarget);
                    },
                  });
                }
                return Reflect.get(tTarget, tProp, tTarget);
              },
            });
            return fn(proxiedTx);
          }, ...rest);
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PrismaClient;
}

async function keyedProfile(fixture: Fixture, name: string, apiKey: string, defaultModel: string | null = 'm1') {
  const profile = await fixture.service.createProfile({ name, apiUrl: `https://${name}.test/v1/chat/completions`, apiType: 'chat-completions', defaultModel });
  await fixture.service.setProfileKey(profile.id, apiKey);
  return profile;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ai provider catalog — refresh 生命周期', () => {
  it('首次 refresh：upsert、position、firstSeen=lastSeen、catalogFetchedAt、catalogState=fresh', async () => {
    const { calls, fetcher } = makeControlledFetcher([['m1', 'm2']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'first', keyA);

    const result = await fixture.service.refreshProfileModels(profile.id);
    expect(result.profile.catalogState).toBe('fresh');
    expect(result.profile.catalogStale).toBe(false);
    expect(result.profile.catalogFetchedAt).not.toBeNull();
    expect(result.models).toHaveLength(2);
    expect(result.models[0]).toMatchObject({ modelId: 'm1', position: 0, available: true });
    expect(result.models[1]).toMatchObject({ modelId: 'm2', position: 1, available: true });
    expect(result.models[0].firstSeenAt).toBe(result.models[0].lastSeenAt);
    expect(calls).toHaveLength(1);
  });

  it('MINOR-4：apiUrl 真正变化 → 同一事务内目录立即降为 stale（绝不残留 fresh）；无关字段变化不影响', async () => {
    const { fetcher } = makeControlledFetcher([['m1', 'm2']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'urlchange', keyA);

    const refreshed = await fixture.service.refreshProfileModels(profile.id);
    expect(refreshed.profile.catalogState).toBe('fresh');
    const fetchedAt = refreshed.profile.catalogFetchedAt;

    // 无关字段（name / defaultModel / enabled=true）变化：不得使目录 stale。
    const renamed = await fixture.service.updateProfile(profile.id, { name: 'urlchange-renamed', defaultModel: 'm1', enabled: true });
    expect(renamed.catalogState).toBe('fresh');
    await fixture.service.updateProfile(profile.id, { apiUrl: 'https://urlchange.test/v1/chat/completions' }); // 与已保存值完全相同
    expect((await fixture.service.getProfile(profile.id))?.catalogState).toBe('fresh');

    // Provider A → Provider B：旧模型属于旧 endpoint，绝对不能再显示 fresh。
    const moved = await fixture.service.updateProfile(profile.id, { apiUrl: 'https://provider-b.test/v1/chat/completions' });
    expect(moved.catalogStale).toBe(true);
    expect(moved.catalogState).toBe('stale');
    // 旧目录仍可显示（保留模型与上次成功时间），只是不再是 fresh。
    expect(moved.catalogFetchedAt).toBe(fetchedAt);
    const persisted = await fixture.service.listProfileModels(profile.id);
    expect(persisted?.models.map((model) => model.modelId)).toEqual(['m1', 'm2']);

    // 原子性：apiUrl 与 catalogStale 在同一次写入里生效（读回即 stale，不存在中间 fresh 窗口）。
    const row = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    expect(row?.apiUrl).toBe('https://provider-b.test/v1/chat/completions');
    expect(row?.catalogStale).toBe(true);
  });

  it('MINOR-4：apiType 单独变化不改目录状态；新 URL 上 refresh 成功后恢复 fresh', async () => {
    const { fetcher } = makeControlledFetcher([['m1', 'm2'], ['m9']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'typeonly', keyA);
    await fixture.service.refreshProfileModels(profile.id);

    const typeChanged = await fixture.service.updateProfile(profile.id, { apiType: 'responses' });
    expect(typeChanged.catalogState).toBe('fresh');

    const moved = await fixture.service.updateProfile(profile.id, { apiUrl: 'https://provider-c.test/v1/chat/completions' });
    expect(moved.catalogState).toBe('stale');
    const refetched = await fixture.service.refreshProfileModels(profile.id);
    expect(refetched.profile.catalogState).toBe('fresh');
  });

  it('消失 → soft unavailable（position/firstSeen/lastSeen 全部不变）；重现 → available=true、firstSeen 保留、lastSeen/position 更新', async () => {
    const { calls, fetcher } = makeControlledFetcher([['m1', 'm2'], ['m2'], ['m1', 'm2']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'lifecycle', keyA);

    await fixture.service.refreshProfileModels(profile.id);
    const afterFirst = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } });

    // 第二次：m1 消失
    await fixture.service.refreshProfileModels(profile.id);
    const rowsAfterSecond = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id } });
    const m1Gone = rowsAfterSecond.find((row) => row.modelId === 'm1');
    const m1First = afterFirst.find((row) => row.modelId === 'm1');
    expect(m1Gone).toMatchObject({ available: false, position: m1First?.position, firstSeenAt: m1First?.firstSeenAt, lastSeenAt: m1First?.lastSeenAt });
    // m2 持续存在：position/lastSeen 更新，available=true
    const m2Second = rowsAfterSecond.find((row) => row.modelId === 'm2');
    expect(m2Second?.available).toBe(true);
    expect(m2Second?.position).toBe(0);

    // 第三次：m1 重现
    await fixture.service.refreshProfileModels(profile.id);
    const rowsAfterThird = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } });
    const m1Back = rowsAfterThird.find((row) => row.modelId === 'm1');
    expect(m1Back).toMatchObject({ available: true, position: 0 });
    expect(m1Back.firstSeenAt).toEqual(m1First?.firstSeenAt); // firstSeenAt 保留
    expect(m1Back.lastSeenAt).not.toEqual(m1First?.lastSeenAt);
    expect(calls).toHaveLength(3);
  });

  it('合法空数组：历史记录全部保留并全部 soft unavailable', async () => {
    const { fetcher } = makeControlledFetcher([['m1', 'm2'], []]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'empty', keyA);

    await fixture.service.refreshProfileModels(profile.id);
    const result = await fixture.service.refreshProfileModels(profile.id);
    expect(result.models).toHaveLength(2);
    expect(result.models.every((model) => !model.available)).toBe(true);
    const count = await fixture.prisma.aiProviderModel.count({ where: { profileId: profile.id } });
    expect(count).toBe(2);
    expect(result.profile.catalogState).toBe('fresh');
  });

  it('refresh 失败：只置 catalogStale=true；所有 model 字段、catalogFetchedAt、availability 保持', async () => {
    const { fetcher } = makeControlledFetcher([['m1', 'm2']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'failure', keyA);
    const first = await fixture.service.refreshProfileModels(profile.id);
    const rowsBefore = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { modelId: 'asc' } });

    // 第二次 refresh：responses 已耗尽 → fetcher 抛错（上游失败路径）
    await expect(fixture.service.refreshProfileModels(profile.id)).rejects.toMatchObject({ statusCode: 502 });

    const profileAfter = await fixture.service.getProfile(profile.id);
    expect(profileAfter?.catalogStale).toBe(true);
    expect(profileAfter?.catalogState).toBe('stale');
    expect(profileAfter?.catalogFetchedAt).toBe(first.profile.catalogFetchedAt);
    const rowsAfter = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { modelId: 'asc' } });
    expect(rowsAfter.map((row) => ({ ...row, firstSeenAt: row.firstSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString() }))).toEqual(
      rowsBefore.map((row) => ({ ...row, firstSeenAt: row.firstSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString() })),
    );
  });

  it('首次 refresh 失败：catalogFetchedAt 保持 null + catalogStale=true → catalogState=failed（持久区分「从未同步」与「第一次失败」，无需新增字段）', async () => {
    const { fetcher } = makeControlledFetcher([]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'first-failure', keyA);
    const before = await fixture.service.getProfile(profile.id);
    expect(before?.catalogState).toBe('never-fetched');

    await expect(fixture.service.refreshProfileModels(profile.id)).rejects.toMatchObject({ statusCode: 502 });

    const profileAfter = await fixture.service.getProfile(profile.id);
    expect(profileAfter?.catalogFetchedAt).toBeNull();
    expect(profileAfter?.catalogStale).toBe(true);
    expect(profileAfter?.catalogState).toBe('failed');
    expect(await fixture.prisma.aiProviderModel.count({ where: { profileId: profile.id } })).toBe(0);
  });

  it('catalogState=failed 经只读路由透出（GET 列表 / GET :id / GET :id/models）', async () => {
    const { fetcher } = makeControlledFetcher([]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'first-failure-routes', keyA);
    await expect(fixture.service.refreshProfileModels(profile.id)).rejects.toMatchObject({ statusCode: 502 });

    const app = Fastify({ logger: false });
    app.register(errorHandler);
    app.register(async (instance) => aiProfileRoutes(instance, fixture.service, ['http://127.0.0.1:4174']));
    await app.ready();
    try {
      const list = await app.inject({ method: 'GET', url: '/v1/ai/provider-profiles', headers: { origin: 'http://127.0.0.1:4174' } });
      expect(list.json().profiles.find((p: { id: string }) => p.id === profile.id)).toMatchObject({ catalogState: 'failed' });
      const detail = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${profile.id}`, headers: { origin: 'http://127.0.0.1:4174' } });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({ id: profile.id, catalogState: 'failed', catalogStale: true });
      const catalog = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${profile.id}/models`, headers: { origin: 'http://127.0.0.1:4174' } });
      expect(catalog.statusCode).toBe(200);
      expect(catalog.json().profile).toMatchObject({ catalogState: 'failed' });
    } finally {
      await app.close();
    }
  });

  it('DB 事务失败：整个事务回滚（models/catalogFetchedAt 保持），随后尽力置 catalogStale', async () => {
    const { fetcher } = makeControlledFetcher([['m1', 'm2'], ['m1']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'rollback', keyA);
    const first = await fixture.service.refreshProfileModels(profile.id);
    const rowsBefore = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id } });

    const failingService = new AiProviderProfileService({ prisma: withFailingTxUpsert(fixture.prisma), vault: new CredentialVaultV2({ directory: join(fixture.root, 'vault-v2'), protector: new TestProtector() }), fetcher });
    await expect(failingService.refreshProfileModels(profile.id)).rejects.toMatchObject({ statusCode: 502 });

    const profileAfter = await fixture.service.getProfile(profile.id);
    expect(profileAfter?.catalogFetchedAt).toBe(first.profile.catalogFetchedAt);
    const rowsAfter = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { modelId: 'asc' } });
    expect(rowsAfter.map((row) => ({ ...row, firstSeenAt: row.firstSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString() }))).toEqual(
      rowsBefore.map((row) => ({ ...row, firstSeenAt: row.firstSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString() })),
    );
    // 回滚后 profile 状态保持事务前的 fresh（catalogFetchedAt 保持），未被半写污染
    expect(profileAfter?.catalogStale).toBe(true);
  });

  it('same-profile refresh 串行：第一个完成前第二个绝不发起上游请求（确定性 barrier）', async () => {
    let releaseFirst!: () => void;
    let notifyFirstFetch!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstFetchStarted = new Promise<void>((resolve) => { notifyFirstFetch = resolve; });
    const calls: number[] = [];
    const responses: string[][] = [['m1'], ['m2']];
    const fetcher: ModelCatalogFetcher = async () => {
      const index = calls.length;
      calls.push(index);
      if (index === 0) {
        notifyFirstFetch();
        await firstGate;
      }
      const next = responses[index];
      if (!next) throw new Error('unexpected fetch');
      return next;
    };
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'serial', keyA);

    const first = fixture.service.refreshProfileModels(profile.id);
    const second = fixture.service.refreshProfileModels(profile.id);
    // 确定性 barrier：第一个 refresh 已进入 fetcher 并挂起；此时第二个仍在写锁队列，绝不能发起 fetch
    await firstFetchStarted;
    expect(calls).toHaveLength(1);
    releaseFirst();
    await first;
    const done = await second;
    expect(calls).toHaveLength(2);
    expect(done.models.find((model) => model.modelId === 'm2')).toMatchObject({ available: true });
    expect(done.models.find((model) => model.modelId === 'm1')).toMatchObject({ available: false });
  });

  it('cross-profile isolation：同 modelId 跨 Profile 完全独立，A refresh 不影响 B 记录', async () => {
    const { fetcher } = makeControlledFetcher([['shared', 'only-a'], ['shared']]);
    const fixture = await makeFixture(fetcher);
    const profileA = await keyedProfile(fixture, 'iso-a', keyA);
    const profileB = await keyedProfile(fixture, 'iso-b', keyB, 'shared');

    await fixture.service.refreshProfileModels(profileA.id);
    await fixture.service.refreshProfileModels(profileB.id);
    const aRows = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profileA.id } });
    const bRows = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profileB.id } });
    const aShared = aRows.find((row) => row.modelId === 'shared');
    const bShared = bRows.find((row) => row.modelId === 'shared');
    expect(aRows).toHaveLength(2);
    expect(bRows).toHaveLength(1);
    // 记录完全独立：各自的 (profileId, modelId) 主键、各自的 firstSeen/lastSeen（A/B refresh 时间不同是正常的）
    expect(aShared?.firstSeenAt).not.toEqual(bShared?.firstSeenAt);
    expect(aShared?.profileId).toBe(profileA.id);
    expect(bShared?.profileId).toBe(profileB.id);
    expect(aShared?.position).toBe(0);
    expect(bShared?.position).toBe(0);
    // B 不存在 only-a
    expect(bRows.some((row) => row.modelId === 'only-a')).toBe(false);
  });

  it('重启持久化：新 service 实例读取同 DB catalog 一致；defaultModel unavailable 保留不清空', async () => {
    const { fetcher } = makeControlledFetcher([['m1', 'm2'], ['m2']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'restart', keyA, 'm1');
    // 首次 refresh 后 m1 消失（第二次 refresh）
    await fixture.service.refreshProfileModels(profile.id);
    await fixture.service.refreshProfileModels(profile.id);
    // 重启前 default 指向该 profile（重启后 runtime 快照可解析）
    await fixture.service.setDefaultProfile(profile.id);
    const before = await fixture.service.getProfile(profile.id);
    const fetchedAtBefore = before?.catalogFetchedAt;
    // 重启：全新 service 实例（新 vault 实例，同目录同 protector）
    const vault = new CredentialVaultV2({ directory: join(fixture.root, 'vault-v2'), protector: new TestProtector() });
    const restarted = new AiProviderProfileService({ prisma: fixture.prisma, vault, fetcher });
    const listed = await restarted.listProfileModels(profile.id);
    // 目录含 unavailable 历史记录：m1 soft unavailable 保留，available 集合为 [m2]
    expect(listed?.models.filter((model) => model.available).map((model) => model.modelId)).toEqual(['m2']);
    expect(listed?.models.find((model) => model.modelId === 'm1')).toMatchObject({ available: false });
    expect(listed?.profile.catalogState).toBe('fresh');
    expect(listed?.profile.catalogFetchedAt).toBe(fetchedAtBefore);
    // defaultModel 暂时 unavailable：保留原 modelId，不清空、不自动改
    expect(listed?.profile.defaultModel).toBe('m1');
    const snapshot = await restarted.resolveRuntimeSnapshot();
    expect(snapshot?.model).toBe('m1');
  });
});

describe('ai provider catalog — 默认 fetcher 形状验证与 HTTP API', () => {
  it('defaultModelCatalogFetcher 只提取 data[].id：capability/contextWindow 等额外字段绝不进入目录', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'm1', context_window: 99999, capability: { reasoning: true } }, { object: 'model' }, 'raw-id', { id: 'm1' }] }), { status: 200 })) as typeof fetch;
    try {
      const ids = await defaultModelCatalogFetcher({ apiUrl: 'https://fixture.test/v1/chat/completions', apiKey: keyA });
      expect(ids).toEqual(['m1', 'raw-id']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('HTTP refresh：body 临时覆盖 apiUrl/apiKey/credentialRef 直接 400 且绝不调用上游；空 body 正常；无 key 409', async () => {
    const { calls, fetcher } = makeControlledFetcher([['m1']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'api', keyA);

    const app = Fastify({ logger: false });
    app.register(errorHandler);
    app.register(async (instance) => aiProfileRoutes(instance, fixture.service, ['http://127.0.0.1:4174']));
    await app.ready();
    const headers = { origin: 'http://127.0.0.1:4174', 'content-type': 'application/json' };

    // 临时覆盖 → 400 且不调用上游（fetcher 调用数保持 0）
    const override = await app.inject({ method: 'POST', url: `/v1/ai/provider-profiles/${profile.id}/models/refresh`, headers, payload: { apiUrl: 'https://evil.test/v1', apiKey: keyB } });
    expect(override.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
    const overrideRef = await app.inject({ method: 'POST', url: `/v1/ai/provider-profiles/${profile.id}/models/refresh`, headers, payload: { credentialRef: 'evil' } });
    expect(overrideRef.statusCode).toBe(400);
    expect(calls).toHaveLength(0);

    // 无 key profile → 409，不调用上游
    const noKey = await fixture.service.createProfile({ name: '无Key位', apiUrl: 'https://nokey.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm' });
    const noKeyResult = await app.inject({ method: 'POST', url: `/v1/ai/provider-profiles/${noKey.id}/models/refresh`, headers, payload: {} });
    expect(noKeyResult.statusCode).toBe(409);
    expect(calls).toHaveLength(0);

    // 正常 refresh：空 body（显式 {}）
    const ok = await app.inject({ method: 'POST', url: `/v1/ai/provider-profiles/${profile.id}/models/refresh`, headers, payload: {} });
    expect(ok.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(ok.json().profile.catalogState).toBe('fresh');
    expect(ok.json().models[0]).toMatchObject({ modelId: 'm1', available: true });
    // 响应绝不包含 credentialRef / 完整 key
    expect(ok.body).not.toContain('credentialRef');
    expect(ok.body).not.toContain(keyA);

    // 只读目录（reload 精确渲染）：GET :id/models 与 refresh 同构；GET :id 也携带同一目录。
    const callsAfterRefresh = calls.length;
    const catalog = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${profile.id}/models`, headers: { origin: 'http://127.0.0.1:4174' } });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().models).toEqual(ok.json().models);
    expect(catalog.json().profile.catalogState).toBe('fresh');
    expect(catalog.body).not.toContain('credentialRef');
    expect(catalog.body).not.toContain(keyA);
    const detail = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${profile.id}`, headers: { origin: 'http://127.0.0.1:4174' } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().models).toEqual(ok.json().models);
    expect(detail.json().catalogState).toBe('fresh');
    expect(detail.body).not.toContain(keyA);
    // 纯读：不调用上游、不改 catalog 状态
    expect(calls).toHaveLength(callsAfterRefresh);

    // 404 / origin 403 与既有 GET 一致
    const missingCatalog = await app.inject({ method: 'GET', url: '/v1/ai/provider-profiles/no-such/models', headers: { origin: 'http://127.0.0.1:4174' } });
    expect(missingCatalog.statusCode).toBe(404);
    const forbiddenCatalog = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${profile.id}/models` });
    expect(forbiddenCatalog.statusCode).toBe(403);

    const missing = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles/no-such/models/refresh', headers, payload: {} });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('HTTP 只读目录：refresh 失败后 GET :id/models 仅反映 catalogStale，availability/catalogFetchedAt 保留且不新增上游调用', async () => {
    const { calls, fetcher } = makeControlledFetcher([['m1', 'm2']]);
    const fixture = await makeFixture(fetcher);
    const profile = await keyedProfile(fixture, 'api-readonly', keyA);
    const app = Fastify({ logger: false });
    app.register(errorHandler);
    app.register(async (instance) => aiProfileRoutes(instance, fixture.service, ['http://127.0.0.1:4174']));
    await app.ready();
    const readHeaders = { origin: 'http://127.0.0.1:4174' };
    const writeHeaders = { ...readHeaders, 'content-type': 'application/json' };

    await app.inject({ method: 'POST', url: `/v1/ai/provider-profiles/${profile.id}/models/refresh`, headers: writeHeaders, payload: {} });
    expect(calls).toHaveLength(1);
    const fresh = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${profile.id}/models`, headers: readHeaders });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json().profile.catalogState).toBe('fresh');
    expect(fresh.json().models.map((model: { modelId: string }) => model.modelId)).toEqual(['m1', 'm2']);

    // 上游失败 → 502；只读目录必须只反映 stale，目录内容与 availability 全部保留
    const failed = await app.inject({ method: 'POST', url: `/v1/ai/provider-profiles/${profile.id}/models/refresh`, headers: writeHeaders, payload: {} });
    expect(failed.statusCode).toBe(502);
    const callsAfterFailure = calls.length;
    const stale = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${profile.id}/models`, headers: readHeaders });
    expect(stale.statusCode).toBe(200);
    expect(stale.json().profile.catalogState).toBe('stale');
    expect(stale.json().profile.catalogFetchedAt).toBe(fresh.json().profile.catalogFetchedAt);
    expect(stale.json().models).toEqual(fresh.json().models);
    expect(calls).toHaveLength(callsAfterFailure);
    await app.close();
  });
});
