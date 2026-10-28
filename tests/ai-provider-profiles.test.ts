import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialVaultV2, LEGACY_CREDENTIAL_REF } from '../backend/src/modules/credentials/vault.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import type { CredentialProtector } from '../backend/src/modules/credentials/dpapi.js';
import { AiProviderProfileService, DEVICE_STATE_ID, LEGACY_COMPAT_PROFILE_ID, type ProfileKeyVault } from '../backend/src/modules/ai-profiles/service.js';
import { aiProfileRoutes } from '../backend/src/modules/ai-profiles/routes.js';
import errorHandler from '../backend/src/plugins/error-handler.js';

/**
 * Phase B-1 Wave 1 — Profile 域专项测试（合同第十一节 Profile/Legacy 清单）。
 * 全部使用临时 SQLite（迁移部署到临时 DB）+ fake protector + fake/fault-injection vault。
 * 不访问正式 workbench.sqlite、正式 DPAPI 凭据、真实上游。
 */

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const keyA = 'fixture-profile-key-AAAA';
const keyB = 'fixture-profile-key-BBBB';
const keyC = 'fixture-profile-key-CCCC';
const keyD = 'fixture-profile-key-DDDD';
const legacyKey = 'fixture-profile-legacy-key-CCCC';

class TestProtector implements CredentialProtector {
  protect(plaintext: string): string {
    return Buffer.from(plaintext, 'utf8').toString('base64url');
  }

  unprotect(ciphertext: string): string {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

/** deleteKey/writeKey 可注入故障的 vault：用于补偿 fail-closed 验证；setFailures 支持按阶段切换故障。 */
class FaultInjectionVault implements ProfileKeyVault {
  private readonly keys = new Map<string, string>();

  constructor(private failDelete: boolean, private failWrite: boolean) {}

  setFailures(failDelete: boolean, failWrite: boolean): void {
    this.failDelete = failDelete;
    this.failWrite = failWrite;
  }

  readKey(credentialRef: string): string {
    return this.keys.get(credentialRef) ?? '';
  }

  readStatus(credentialRef: string): { hasKey: boolean; keyTail: string; updatedAt: string | null } {
    const key = this.keys.get(credentialRef) ?? '';
    return { hasKey: !!key, keyTail: key.slice(-4), updatedAt: key ? 'fixture' : null };
  }

  async writeKey(credentialRef: string, apiKey: string): Promise<{ hasKey: boolean; keyTail: string; updatedAt: string | null }> {
    if (this.failWrite) throw new Error('vault write down');
    this.keys.set(credentialRef, apiKey);
    return { hasKey: true, keyTail: apiKey.slice(-4), updatedAt: 'fixture' };
  }

  async deleteKey(credentialRef: string): Promise<{ hasKey: boolean; keyTail: string; updatedAt: string | null }> {
    if (this.failDelete) throw new Error('vault delete down');
    this.keys.delete(credentialRef);
    return { hasKey: false, keyTail: '', updatedAt: null };
  }

  /** 现有 ref 列表（断言「无孤立 secret」用）。 */
  listRefs(): string[] {
    return [...this.keys.keys()].sort();
  }
}

/**
 * 基础设施级 DB 写失败注入：代理 PrismaClient，只让【交互式事务内】的
 * aiProviderProfile.update 抛出原始错误（触发事务回滚），根 client 读/写不受影响。
 * 用于验证「DB 事务失败 + Vault 清理也失败」的双故障终态。
 */
function withFailingTransactionProfileUpdate(client: PrismaClient, message = 'db write down'): PrismaClient {
  const failInsideTx = (tx: unknown) =>
    new Proxy(tx as Record<string | symbol, unknown>, {
      get(t, prop) {
        if (prop === 'aiProviderProfile') {
          return new Proxy(t.aiProviderProfile as Record<string | symbol, unknown>, {
            get(p, key) {
              if (key === 'update') return async () => { throw new Error(message); };
              return Reflect.get(p, key);
            },
          });
        }
        return Reflect.get(t, prop);
      },
    });
  return new Proxy(client, {
    get(t, prop) {
      if (prop === '$transaction') {
        return async (arg: unknown) => (t as unknown as { $transaction: (a: unknown) => Promise<unknown> }).$transaction(typeof arg === 'function' ? (tx: unknown) => (arg as (tx: unknown) => unknown)(failInsideTx(tx)) : arg);
      }
      return Reflect.get(t, prop);
    },
  }) as PrismaClient;
}

/** 读取某 Profile 行当前 credentialRef 指向的 Vault key（staged 切换后的权威「Runtime 将用哪个 Key」判定）。 */
async function currentKeyOfRow(fixture: { prisma: PrismaClient; vault: ProfileKeyVault | CredentialVaultV2 | FaultInjectionVault }, profileId: string): Promise<string> {
  const row = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profileId } });
  if (!row) return '';
  return (fixture.vault as ProfileKeyVault).readKey(row.credentialRef);
}

const roots: string[] = [];
const clients: PrismaClient[] = [];

type Fixture = {
  root: string;
  prisma: PrismaClient;
  vault: CredentialVaultV2 | FaultInjectionVault;
  service: AiProviderProfileService;
};

async function makeFixture(vaultOverride?: ProfileKeyVault): Promise<Fixture> {
  const root = join(tmpdir(), `sheep-ai-profiles-${randomUUID()}`);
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
  const vault = vaultOverride ?? new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector: new TestProtector() });
  const service = new AiProviderProfileService({ prisma, vault });
  return { root, prisma, vault, service };
}

async function makeRouteApp(service: AiProviderProfileService) {
  const app = Fastify({ logger: false });
  app.register(errorHandler);
  app.register(async (instance) => aiProfileRoutes(instance, service, ['http://127.0.0.1:4174']));
  await app.ready();
  return app;
}

const originHeaders = { origin: 'http://127.0.0.1:4174', 'content-type': 'application/json' };

async function readyProfile(fixture: Fixture, overrides: { name?: string; apiUrl?: string; model?: string; key?: string; enabled?: boolean; id?: string } = {}) {
  const profile = await fixture.service.createProfile({
    name: overrides.name ?? '主力',
    apiUrl: overrides.apiUrl ?? 'https://fixture.test/v1/chat/completions',
    apiType: 'chat-completions',
    defaultModel: overrides.model === undefined ? null : overrides.model,
    enabled: overrides.enabled ?? true,
  });
  if (overrides.key !== undefined) await fixture.service.setProfileKey(profile.id, overrides.key);
  return profile;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('explicit model retirement admission', () => {
  it('filters preview/refresh/persisted catalog, blocks manual/old runtime/default, preserves Step5 and unknown models', async () => {
    const fixture = await makeFixture();
    const generationProbe = vi.fn(async () => ({ ok: true, code: 'OK', message: 'ok', httpStatus: 200 }));
    const service = new AiProviderProfileService({ prisma: fixture.prisma, vault: fixture.vault, fetcher: async () => ['step-3.7-flash', 'step-5-preview', 'unknown-model'], generationProbe });
    const profile = await readyProfile(fixture, { model: 'step-5-preview', key: keyA });
    expect((await service.previewProfileModels({ profileId: profile.id })).models.map(m => m.modelId)).toEqual(['step-5-preview', 'unknown-model']);
    expect((await service.refreshProfileModels(profile.id)).models.map(m => m.modelId)).toEqual(['step-5-preview', 'unknown-model']);
    await fixture.prisma.aiProviderModel.create({ data: { profileId: profile.id, modelId: 'step-3.7-flash', position: 3, available: true, firstSeenAt: new Date(), lastSeenAt: new Date() } });
    expect((await service.listProfileModels(profile.id))!.models.map(m => m.modelId)).not.toContain('step-3.7-flash');
    expect(await service.testGeneration({ profileId: profile.id, model: ' STEP-3.7-FLASH ' })).toMatchObject({ ok: false, code: 'AI_MODEL_NOT_AVAILABLE' });
    expect(generationProbe).not.toHaveBeenCalled();
    await expect(service.updateProfile(profile.id, { defaultModel: 'step-3.7-flash' })).rejects.toMatchObject({ aiCode: 'AI_MODEL_NOT_AVAILABLE' });
    await service.setDefaultProfile(profile.id);
    await fixture.prisma.aiProviderProfile.update({ where: { id: profile.id }, data: { defaultModel: 'step-3.7-flash' } });
    await expect(service.resolveRuntimeSnapshot()).rejects.toMatchObject({ aiCode: 'AI_MODEL_NOT_AVAILABLE' });
    await fixture.prisma.aiProviderProfile.update({ where: { id: profile.id }, data: { defaultModel: 'step-5-preview' } });
    expect((await service.resolveRuntimeSnapshot())!.model).toBe('step-5-preview');
    expect(await service.testGeneration({ profileId: profile.id, model: 'unknown-model' })).toMatchObject({ ok: true });
    await service.refreshProfileModels(profile.id);
    expect((await fixture.prisma.aiProviderModel.findUnique({ where: { profileId_modelId: { profileId: profile.id, modelId: 'step-3.7-flash' } } }))!.available).toBe(false);
  });
});

describe('ai provider profiles — draft / readiness / default pointer', () => {
  it('创建 draft：defaultModel=null、首 Profile 不自动 default、响应绝不泄露 credentialRef/完整 key', async () => {
    const fixture = await makeFixture();
    const created = await fixture.service.createProfile({ name: 'Draft', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions' });
    expect(created.defaultModel).toBeNull();
    expect(created.enabled).toBe(true);
    expect(created.hasKey).toBe(false);
    expect(created.keyTail).toBe('');
    expect(created.catalogState).toBe('never-fetched');
    expect(JSON.stringify(created)).not.toContain('credentialRef');
    expect((await fixture.service.getDefaultProfileId())).toBeNull();

    // defaultModel 规范化：非空 trim / blank → null / undefined → 不改
    const updatedTrim = await fixture.service.updateProfile(created.id, { defaultModel: '  gpt-fixture  ' });
    expect(updatedTrim.defaultModel).toBe('gpt-fixture');
    const untouched = await fixture.service.updateProfile(created.id, { apiUrl: 'https://fixture2.test/v1/chat/completions' });
    expect(untouched.defaultModel).toBe('gpt-fixture');
    const cleared = await fixture.service.updateProfile(created.id, { defaultModel: '   ' });
    expect(cleared.defaultModel).toBeNull();
  });

  it('readiness：设默认要求存在/enabled/hasKey/defaultModel 非空；取消默认不自动选择其他 Profile', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { model: 'm-a', key: keyA });

    const missing = fixture.service.setDefaultProfile('no-such-id');
    await expect(missing).rejects.toMatchObject({ statusCode: 404 });

    const noModel = await fixture.service.createProfile({ name: '无模型', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions' });
    await fixture.service.setProfileKey(noModel.id, keyB);
    await expect(fixture.service.setDefaultProfile(noModel.id)).rejects.toMatchObject({ statusCode: 409 });

    const disabled = await fixture.service.createProfile({ name: '停用', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm', enabled: false });
    await fixture.service.setProfileKey(disabled.id, keyB);
    await expect(fixture.service.setDefaultProfile(disabled.id)).rejects.toMatchObject({ statusCode: 409 });

    const noKey = await fixture.service.createProfile({ name: '无Key', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm' });
    await expect(fixture.service.setDefaultProfile(noKey.id)).rejects.toMatchObject({ statusCode: 409 });

    await fixture.service.setDefaultProfile(profile.id);
    expect(await fixture.service.getDefaultProfileId()).toBe(profile.id);
    await fixture.service.clearDefaultProfile();
    expect(await fixture.service.getDefaultProfileId()).toBeNull();
    // 不自动选择其他 Profile
    expect(await fixture.service.resolveRuntimeSnapshot()).toBeNull();
  });

  it('当前 default 的破坏性操作全部 409 且整次原子失败（PATCH 不允许部分字段提交）', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: '默认位', model: 'm-a', key: keyA });
    await fixture.service.setDefaultProfile(profile.id);

    await expect(fixture.service.updateProfile(profile.id, { enabled: false })).rejects.toMatchObject({ statusCode: 409 });
    await expect(fixture.service.updateProfile(profile.id, { defaultModel: null })).rejects.toMatchObject({ statusCode: 409 });
    await expect(fixture.service.updateProfile(profile.id, { defaultModel: '   ' })).rejects.toMatchObject({ statusCode: 409 });
    await expect(fixture.service.deleteProfileKey(profile.id)).rejects.toMatchObject({ statusCode: 409 });
    await expect(fixture.service.deleteProfile(profile.id)).rejects.toMatchObject({ statusCode: 409 });

    // 整次原子失败：合法字段（name）与非法字段（清 model）同 PATCH → 409 且 name 不变
    await expect(fixture.service.updateProfile(profile.id, { name: '改名尝试', defaultModel: null })).rejects.toMatchObject({ statusCode: 409 });
    const after = await fixture.service.getProfile(profile.id);
    expect(after?.name).toBe('默认位');
    expect(after?.enabled).toBe(true);
    expect(after?.defaultModel).toBe('m-a');
    expect(after?.hasKey).toBe(true);
    expect(await fixture.service.getDefaultProfileId()).toBe(profile.id);

    // 非默认 profile 不受限
    const other = await readyProfile(fixture, { name: '备用', model: 'm-b', key: keyB });
    await fixture.service.updateProfile(other.id, { enabled: false });
    await fixture.service.updateProfile(other.id, { defaultModel: null });
    await fixture.service.deleteProfileKey(other.id);
    await fixture.service.deleteProfile(other.id);
  });

  it('default switch 切换 + 重启持久化 + runtime resolver 唯一读取 defaultProfileId（绝不读 legacy 指针）', async () => {
    const fixture = await makeFixture();
    const a = await readyProfile(fixture, { name: 'A', model: 'm-a', key: keyA });
    const b = await readyProfile(fixture, { name: 'B', model: 'm-b', key: keyB });
    await fixture.service.setDefaultProfile(a.id);

    const snapshotA = await fixture.service.resolveRuntimeSnapshot();
    expect(snapshotA).toMatchObject({ profileId: a.id, apiUrl: 'https://fixture.test/v1/chat/completions', apiKey: keyA, apiType: 'chat-completions', model: 'm-a' });

    await fixture.service.setDefaultProfile(b.id);
    const snapshotB = await fixture.service.resolveRuntimeSnapshot();
    expect(snapshotB?.profileId).toBe(b.id);
    expect(snapshotB?.apiKey).toBe(keyB);

    // legacy pointer（draft）绝不能成为 runtime 来源：清 default、留 legacy pointer → resolver null
    await fixture.service.clearDefaultProfile();
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: b.id } });
    expect(await fixture.service.resolveRuntimeSnapshot()).toBeNull();

    // 重启持久化：新 service 实例（同 DB/Vault）读取一致
    const restarted = new AiProviderProfileService({ prisma: fixture.prisma, vault: fixture.vault });
    expect(await restarted.getProfile(b.id)).toMatchObject({ defaultModel: 'm-b', hasKey: true });
    await restarted.setDefaultProfile(b.id);
    expect((await restarted.resolveRuntimeSnapshot())?.profileId).toBe(b.id);
  });

  it('并发 default 读写与破坏性操作：设备级写锁串行化，readiness 不变量始终成立', async () => {
    const fixture = await makeFixture();
    const a = await readyProfile(fixture, { name: '并发A', model: 'm-a', key: keyA });
    const b = await readyProfile(fixture, { name: '并发B', model: 'm-b', key: keyB });
    await fixture.service.setDefaultProfile(a.id);

    // 并发：对 default 的 disable/清 model/删 key（409）+ 合法换 model + 设 B 为 default，全部同时发起
    const results = await Promise.allSettled([
      fixture.service.updateProfile(a.id, { enabled: false }),
      fixture.service.updateProfile(a.id, { defaultModel: null }),
      fixture.service.deleteProfileKey(a.id),
      fixture.service.updateProfile(a.id, { defaultModel: 'm-a2' }),
      fixture.service.setDefaultProfile(b.id),
    ]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected', 'fulfilled', 'fulfilled']);
    const finalDefault = await fixture.service.getDefaultProfileId();
    expect(finalDefault).toBe(b.id);
    const snapshot = await fixture.service.resolveRuntimeSnapshot();
    expect(snapshot).toMatchObject({ profileId: b.id, apiKey: keyB, model: 'm-b' });
    // A 的合法更新已生效（串行中完成），A 仍保有 key 与非空 model（未被破坏）
    const aAfter = await fixture.service.getProfile(a.id);
    expect(aAfter).toMatchObject({ defaultModel: 'm-a2', enabled: true, hasKey: true });
  });

  it('同名 Profile 冲突 409；删除非默认 Profile 后指针由 FK SetNull 归 null', async () => {
    const fixture = await makeFixture();
    await readyProfile(fixture, { name: 'Alpha', model: 'm-a', key: keyA });
    await expect(fixture.service.createProfile({ name: '  alpha ', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions' })).rejects.toMatchObject({ statusCode: 409 });

    const b = await readyProfile(fixture, { name: 'Beta', model: 'm-b', key: keyB });
    await fixture.service.setDefaultProfile(b.id);
    await fixture.service.clearDefaultProfile();
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: b.id } });
    await fixture.service.deleteProfile(b.id);
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.legacyCredentialsProfileId).toBeNull();
  });
});

describe('ai provider profiles — legacy compatibility service 操作', () => {
  it('legacySave：无 Profile → 创建/复用稳定 legacy-compat；满足 readiness → 设 default；enabled=false → 保留 legacy draft', async () => {
    const fixture = await makeFixture();
    const saved = await fixture.service.legacySave({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', apiKey: legacyKey });
    expect(saved).toMatchObject({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', hasKey: true, keyTail: legacyKey.slice(-4) });
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.defaultProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);
    expect(state?.legacyCredentialsProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);

    // enabled=false 保存 → readiness 不满足 → default=null、legacyPointer 指向
    const draft = await fixture.service.legacySave({ enabled: false, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model' });
    expect(draft.enabled).toBe(false);
    const state2 = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state2?.defaultProfileId).toBeNull();
    expect(state2?.legacyCredentialsProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);

    // 复用同一 draft：不传 key 复用 vault 已有 key
    const reused = await fixture.service.legacySave({ enabled: true, apiUrl: 'https://legacy2.test/v1/chat/completions', model: 'legacy-model-2' });
    expect(reused).toMatchObject({ hasKey: true, apiUrl: 'https://legacy2.test/v1/chat/completions', model: 'legacy-model-2' });
    const state3 = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state3?.defaultProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);
  });

  it('legacySave：无新 Key 且 Vault 无可复用 Key → 保存失败（409），不扩大为无 Key 也能保存', async () => {
    const fixture = await makeFixture(new FaultInjectionVault(false, false));
    await expect(fixture.service.legacySave({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'm' })).rejects.toMatchObject({ statusCode: 409 });
    const profiles = await fixture.service.listProfiles();
    expect(profiles).toHaveLength(0);
  });

  it('legacySave 首次保存：Vault 写失败 → 无半创建 Profile，State 与 Vault 完全未改变', async () => {
    const vault = new FaultInjectionVault(false, true); // failWrite=true
    const fixture = await makeFixture(vault);
    const stateBefore = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });

    await expect(fixture.service.legacySave({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', apiKey: legacyKey }))
      .rejects.toThrow('vault write down');

    // 不存在半创建 Profile（旧实现在 Vault 写之前就 create，失败后会残留 legacy-compat 行）
    expect(await fixture.service.listProfiles()).toHaveLength(0);
    expect(await fixture.prisma.aiProviderProfile.count()).toBe(0);
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } })).toBeNull();
    // State 未写入；Vault 无残留 key；legacy 投影保持未配置；runtime fail-closed
    expect(await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } })).toEqual(stateBefore);
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe('');
    expect(await fixture.service.legacyGetStatus()).toEqual({ enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' });
    expect(await fixture.service.resolveRuntimeSnapshot()).toBeNull();
  });

  it('legacySave 首次保存：DB 事务失败 → 新建 legacy-compat Profile 随事务回滚，State 未写入、Vault 恢复原状', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fixture = await makeFixture(vault);
    // 预置 legacy 兜底 key（v1 bootstrap 语义），验证失败后 Vault 恢复到“写入前”的原 key 而不是清空
    const previousKey = 'fixture-legacy-prev-key-ZZZZ';
    await vault.writeKey(LEGACY_CREDENTIAL_REF, previousKey);
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(previousKey);

    const failingPrisma = new Proxy(fixture.prisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') return async () => { throw new Error('db transaction down'); };
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;
    const failing = new AiProviderProfileService({ prisma: failingPrisma, vault: fixture.vault });

    await expect(failing.legacySave({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', apiKey: legacyKey }))
      .rejects.toThrow('db transaction down');

    // 新建 Profile 必须不存在（不得残留半创建 Profile）
    expect(await fixture.service.listProfiles()).toHaveLength(0);
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } })).toBeNull();
    // State 指针不得写入（不得出现 pointer 指向无 key / 无 Profile）
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.defaultProfileId ?? null).toBeNull();
    expect(state?.legacyCredentialsProfileId ?? null).toBeNull();
    // Vault 补偿回写入前的原 key（fixture 读路径用的是同一 vault 实例）
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(previousKey);
    expect(await fixture.service.legacyGetStatus()).toEqual({ enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' });
  });

  it('legacySave 首次保存：Profile 创建必须与 state 更新同事务（根 client 上的 create 被拦截 → 不得发生）', async () => {
    const fixture = await makeFixture(new FaultInjectionVault(false, false));
    // 结构不变量：首次 Profile 创建不得走根 client（事务外 create 正是“失败后残留半创建 Profile”的根因）。
    const guardedPrisma = new Proxy(fixture.prisma, {
      get(target, prop, receiver) {
        if (prop === 'aiProviderProfile') {
          const delegate = Reflect.get(target, prop, receiver) as object;
          return new Proxy(delegate, {
            get(inner, innerProp, innerReceiver) {
              if (innerProp === 'create') return async () => { throw new Error('profile create outside transaction'); };
              return Reflect.get(inner, innerProp, innerReceiver);
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;
    const guarded = new AiProviderProfileService({ prisma: guardedPrisma, vault: fixture.vault });

    const saved = await guarded.legacySave({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', apiKey: legacyKey });
    expect(saved).toMatchObject({ enabled: true, model: 'legacy-model', hasKey: true, keyTail: legacyKey.slice(-4) });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } })).not.toBeNull();
    expect((await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } }))?.defaultProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);
  });

  it('legacyDeleteKey（目标是 default）：同一锁内 legacyPointer=current、default=null、删 Key、metadata 保留、runtime fail-closed', async () => {
    const fixture = await makeFixture();
    await readyProfile(fixture, { name: '主', model: 'm-a', key: keyA });
    const saved = await fixture.service.legacySave({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', apiKey: legacyKey });
    expect(await fixture.service.getDefaultProfileId()).toBe(LEGACY_COMPAT_PROFILE_ID);

    const after = await fixture.service.legacyDeleteKey();
    expect(after).toMatchObject({ enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', hasKey: false, keyTail: '' });
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.defaultProfileId).toBeNull();
    expect(state?.legacyCredentialsProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);
    const profile = await fixture.service.getProfile(LEGACY_COMPAT_PROFILE_ID);
    expect(profile?.defaultModel).toBe('legacy-model');
    expect(await fixture.service.resolveRuntimeSnapshot()).toBeNull();
    expect(saved).toBeDefined();
  });

  it('legacyDeleteKey：Vault 删除失败 → 补偿恢复原指针（fail-closed，绝不留下 default 指向无 key Profile）', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: 'Vault故障位', model: 'm-a' });
    // deleteKey 故障的 vault：DB 指针更新先成功，Vault 删除失败必须补偿恢复指针
    const vault = new FaultInjectionVault(true, false);
    const failing = new AiProviderProfileService({ prisma: fixture.prisma, vault });
    await failing.setProfileKey(profile.id, keyA);
    await failing.setDefaultProfile(profile.id);
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';
    const before = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(before?.defaultProfileId).toBe(profile.id);
    expect(before?.legacyCredentialsProfileId).toBeNull();

    await expect(failing.legacyDeleteKey()).rejects.toThrow('vault delete down');
    const after = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(after?.defaultProfileId).toBe(profile.id);
    expect(after?.legacyCredentialsProfileId).toBe(before?.legacyCredentialsProfileId ?? null);
    expect(vault.readKey(ref)).toBe(keyA);
  });

  it('legacyGetStatus 三态选择：default 优先 → legacy draft 次之 → 未配置形状；legacyResolveTemporaryKey 纯读', async () => {
    const fixture = await makeFixture();
    expect(await fixture.service.legacyGetStatus()).toEqual({ enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' });

    const legacyDraft = await readyProfile(fixture, { name: 'draft位', model: 'm-d', key: keyB });
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: legacyDraft.id } });
    // draft 存在但 default 为空 → 投影 draft
    expect(await fixture.service.legacyGetStatus()).toMatchObject({ enabled: true, apiUrl: legacyDraft.apiUrl, model: 'm-d', hasKey: true });

    const runtime = await readyProfile(fixture, { name: '运行位', model: 'm-r', key: keyA });
    await fixture.service.setDefaultProfile(runtime.id);
    // default 优先于 draft
    expect(await fixture.service.legacyGetStatus()).toMatchObject({ apiUrl: runtime.apiUrl, model: 'm-r', hasKey: true });

    // legacyResolveTemporaryKey：临时 key 优先；其次投影 key；不产生任何写
    expect(await fixture.service.legacyResolveTemporaryKey('  temp-key  ')).toEqual({ apiKey: 'temp-key', apiType: null });
    expect(await fixture.service.legacyResolveTemporaryKey()).toEqual({ apiKey: keyA, apiType: 'chat-completions' });
    const stateBefore = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    await fixture.service.legacyResolveTemporaryKey();
    const stateAfter = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(stateAfter).toEqual(stateBefore);
  });

  it('legacySave：DB 事务失败 → Vault 补偿恢复 previousKey（fail-closed，无跨系统半状态）', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: '补偿位', model: 'm-a', key: keyA });
    await fixture.service.setDefaultProfile(profile.id);
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';
    expect(fixture.vault.readKey(ref)).toBe(keyA);

    // $transaction 注入失败 → key rotation 已写 vault → 补偿恢复 keyA
    const failingPrisma = new Proxy(fixture.prisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') return async () => { throw new Error('db transaction down'); };
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;
    const failing = new AiProviderProfileService({ prisma: failingPrisma, vault: fixture.vault });
    await expect(failing.legacySave({ enabled: true, apiUrl: 'https://rotated.test/v1/chat/completions', model: 'm-a', apiKey: 'fixture-rotated-key-DDDD' })).rejects.toThrow('db transaction down');
    expect(fixture.vault.readKey(ref)).toBe(keyA);
    const unchanged = await fixture.service.getProfile(profile.id);
    expect(unchanged?.apiUrl).toBe('https://fixture.test/v1/chat/completions');
  });
});

describe('ai provider profiles — deleteProfile 跨存储一致性（Vault key 清理）', () => {
  it('成功删除带 key 的非默认 Profile：catalog 清除、Vault 无孤立 ref（listRefs/readKey 均无 key）', async () => {
    const fixture = await makeFixture();
    // 受控 fetcher 产生持久 catalog 记录（绝不触网）
    const service = new AiProviderProfileService({ prisma: fixture.prisma, vault: fixture.vault, fetcher: async () => ['m-1', 'm-2'] });
    const profile = await service.createProfile({ name: '删除位', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-1' });
    await service.setProfileKey(profile.id, keyA);
    expect((await service.refreshProfileModels(profile.id)).models).toHaveLength(2);

    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';
    expect(ref).not.toBe('');
    expect(fixture.vault.readKey(ref)).toBe(keyA);
    expect((fixture.vault as CredentialVaultV2).listRefs()).toContain(ref);

    await service.deleteProfile(profile.id);

    expect(await service.getProfile(profile.id)).toBeNull();
    expect(await service.listProfileModels(profile.id)).toBeNull();
    expect(await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id } })).toHaveLength(0);
    expect((fixture.vault as CredentialVaultV2).listRefs()).not.toContain(ref);
    expect(fixture.vault.readKey(ref)).toBe('');
  });

  it('无 key 的非默认 Profile 删除：成功且不产生/残留任何 Vault ref（回归保护）', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: '无Key删除位' });
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';
    expect(fixture.vault.readKey(ref)).toBe('');

    await fixture.service.deleteProfile(profile.id);

    expect(await fixture.service.getProfile(profile.id)).toBeNull();
    expect((fixture.vault as CredentialVaultV2).listRefs()).not.toContain(ref);
    expect(fixture.vault.readKey(ref)).toBe('');
  });

  it('legacy pointer 指向的带 key Profile 成功删除：指针 SetNull 且 Vault key 一并清除', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: 'Draft带Key', model: 'm-d', key: keyB });
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: profile.id } });
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';

    await fixture.service.deleteProfile(profile.id);

    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.legacyCredentialsProfileId).toBeNull();
    expect((fixture.vault as CredentialVaultV2).listRefs()).not.toContain(ref);
    expect(fixture.vault.readKey(ref)).toBe('');
  });

  it('Vault 删除失败（fail-first）：DB 从未触碰、原始错误抛出、Profile/Models/legacy 指针/key 全部原状（无孤立 key、无 pointer 指向无 key）', async () => {
    const fixture = await makeFixture();
    const service = new AiProviderProfileService({ prisma: fixture.prisma, vault: fixture.vault, fetcher: async () => ['m-1'] });
    const profile = await service.createProfile({ name: '补偿删除位', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-1' });
    await service.setProfileKey(profile.id, keyA);
    const refreshed = await service.refreshProfileModels(profile.id);
    const firstSeen = refreshed.models[0]?.firstSeenAt ?? '';
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: profile.id } });
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';

    // deleteKey 注入故障的 fake vault：先删 Vault 策略下 DB 尚未触碰即失败 → 一切原状并抛出原始错误
    const vault = new FaultInjectionVault(true, false);
    const failing = new AiProviderProfileService({ prisma: fixture.prisma, vault });
    await expect(failing.deleteProfile(profile.id)).rejects.toThrow('vault delete down');

    const restored = await fixture.service.getProfile(profile.id);
    expect(restored).toMatchObject({ name: '补偿删除位', apiUrl: 'https://fixture.test/v1/chat/completions', defaultModel: 'm-1', enabled: true, hasKey: true });
    const restoredModels = await service.listProfileModels(profile.id);
    expect(restoredModels?.models).toHaveLength(1);
    expect(restoredModels?.models[0]).toMatchObject({ modelId: 'm-1', available: true, firstSeenAt: firstSeen });
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.legacyCredentialsProfileId).toBe(profile.id);
    // Vault key 未被误删（指针仍指向有 key 的 Profile；key 删不掉时 Profile 必然还在，绝不孤立）
    expect(fixture.vault.readKey(ref)).toBe(keyA);
    expect((fixture.vault as CredentialVaultV2).listRefs()).toContain(ref);
  });

  it('Vault 删除成功 + DB 事务删除失败：自动恢复 API Key 回原状、抛原始 DB 错误（终态 = 删除前原状，无 key 丢失）', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: 'DB故障删除位', model: 'm-a', key: keyA });
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: profile.id } });
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';
    expect(fixture.vault.readKey(ref)).toBe(keyA);

    // $transaction 永久故障 → Vault key 已删后 DB 删除失败 → 补偿恢复 key → 原状 + 原始错误
    const failingPrisma = new Proxy(fixture.prisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') return async () => { throw new Error('db transaction down'); };
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;
    const failing = new AiProviderProfileService({ prisma: failingPrisma, vault: fixture.vault });
    await expect(failing.deleteProfile(profile.id)).rejects.toThrow('db transaction down');

    const restored = await fixture.service.getProfile(profile.id);
    expect(restored).toMatchObject({ name: 'DB故障删除位', enabled: true, hasKey: true, defaultModel: 'm-a' });
    expect(fixture.vault.readKey(ref)).toBe(keyA);
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.legacyCredentialsProfileId).toBe(profile.id);
    expect((fixture.vault as CredentialVaultV2).listRefs()).toContain(ref);
  });

  it('双重补偿失败（DB 删除失败 + key 恢复失败 + 重试删除失败）：Profile 保留、key 丢失 fail-closed、绝无孤立 Vault key、复合错误抛出', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: '双故障删除位', model: 'm-a' });
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: profile.id } });

    // deleteKey 可用 / writeKey 故障（setup 后开启）+ $transaction 永久故障：
    // 阶段1 key 删除成功 → DB 删除失败 → key 恢复失败 → 重试删除也失败 → 复合错误
    const vault = new FaultInjectionVault(false, false);
    const failingPrisma = new Proxy(fixture.prisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') return async () => { throw new Error('db transaction down'); };
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;
    const failing = new AiProviderProfileService({ prisma: failingPrisma, vault });
    await failing.setProfileKey(profile.id, keyA);
    expect(vault.readKey(ref)).toBe(keyA);
    vault.setFailures(false, true);

    await expect(failing.deleteProfile(profile.id)).rejects.toThrow('自动补偿未完成');

    // 终态：Profile 行仍在（credentialRef 仍被 DB 引用 → 绝无“可被遗忘的孤立 Vault key”），
    // key 已丢失（hasKey=false，runtime/legacy 全部 fail-closed），legacy 指针保留。
    const kept = await fixture.service.getProfile(profile.id);
    expect(kept).toMatchObject({ name: '双故障删除位', enabled: true, hasKey: false });
    expect(kept?.id).toBe(profile.id);
    expect(vault.readKey(ref)).toBe('');
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.legacyCredentialsProfileId).toBe(profile.id);
  });

  it('DB 删除失败 + key 恢复失败但重试删除成功：干净删除终态（无孤立 key）且复合错误抛出（不可静默成功）', async () => {
    const fixture = await makeFixture();
    const profile = await readyProfile(fixture, { name: '重试删除位', model: 'm-a' });
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))?.credentialRef ?? '';
    await fixture.prisma.aiProviderState.update({ where: { id: DEVICE_STATE_ID }, data: { legacyCredentialsProfileId: profile.id } });

    // 第一次 $transaction 失败、重试成功；writeKey 故障（setup 后开启）→ 走到重试路径且最终删除完成
    const vault = new FaultInjectionVault(false, false);
    let txCalls = 0;
    const flakyPrisma = new Proxy(fixture.prisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          return async (arg: unknown) => {
            txCalls += 1;
            if (txCalls === 1) throw new Error('db transaction down');
            return (target as { $transaction: (a: unknown) => Promise<unknown> }).$transaction(arg);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;
    const failing = new AiProviderProfileService({ prisma: flakyPrisma, vault });
    await failing.setProfileKey(profile.id, keyA);
    vault.setFailures(false, true);

    await expect(failing.deleteProfile(profile.id)).rejects.toThrow('已完成删除');
    expect(txCalls).toBe(2);

    // 终态 = 干净删除：DB 无记录 + Vault 无 key（无孤立 key），legacy 指针 SetNull。
    expect(await fixture.service.getProfile(profile.id)).toBeNull();
    expect(await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id } })).toHaveLength(0);
    expect(vault.readKey(ref)).toBe('');
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.legacyCredentialsProfileId).toBeNull();
  });
});

describe('ai provider profiles — HTTP API（routes 仅定义接口，未接线 app.ts）', () => {
  it('完整 API 流：创建/列表/单个/PATCH/PUT key/PUT default/DELETE default + strict 400 + origin 403 + 404', async () => {
    const fixture = await makeFixture();
    const app = await makeRouteApp(fixture.service);

    const created = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: originHeaders, payload: { name: 'API位', apiUrl: 'https://api.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: '  m-api  ' } });
    expect(created.statusCode).toBe(200);
    const createdBody = created.json();
    expect(createdBody).toMatchObject({ name: 'API位', defaultModel: 'm-api', hasKey: false, catalogState: 'never-fetched' });
    expect(JSON.stringify(createdBody)).not.toContain('credentialRef');

    // strict schema：未知字段 400（apiKey 以外的字段仍严格拒绝）
    const strict = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: originHeaders, payload: { name: 'x', apiUrl: 'https://api.test/v1/chat/completions', apiType: 'chat-completions', credentialRef: 'should-not-pass' } });
    expect(strict.statusCode).toBe(400);

    // B-1 收口：apiKey 是合法字段并与创建同一次原子写落库（响应绝不含完整 key）
    const keyedCreate = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: originHeaders, payload: { name: '原子位', apiUrl: 'https://api.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-atomic', apiKey: keyB } });
    expect(keyedCreate.statusCode).toBe(200);
    expect(keyedCreate.json()).toMatchObject({ hasKey: true, keyTail: keyB.slice(-4) });
    expect(keyedCreate.body).not.toContain(keyB);

    // origin guard
    const forbidden = await app.inject({ method: 'GET', url: '/v1/ai/provider-profiles' });
    expect(forbidden.statusCode).toBe(403);

    // 列表 + 单个 + 404
    const list = await app.inject({ method: 'GET', url: '/v1/ai/provider-profiles', headers: { origin: 'http://127.0.0.1:4174' } });
    expect(list.statusCode).toBe(200);
    expect(list.json().profiles).toHaveLength(2);
    const single = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${createdBody.id}`, headers: { origin: 'http://127.0.0.1:4174' } });
    expect(single.statusCode).toBe(200);
    const missing = await app.inject({ method: 'GET', url: '/v1/ai/provider-profiles/no-such', headers: { origin: 'http://127.0.0.1:4174' } });
    expect(missing.statusCode).toBe(404);

    // PUT key → hasKey/keyTail；响应无完整 key
    const keyed = await app.inject({ method: 'PUT', url: `/v1/ai/provider-profiles/${createdBody.id}/key`, headers: originHeaders, payload: { apiKey: keyA } });
    expect(keyed.statusCode).toBe(200);
    expect(keyed.json()).toMatchObject({ hasKey: true, keyTail: keyA.slice(-4) });
    expect(keyed.body).not.toContain(keyA);

    // PUT default → 200；再次 PUT default 到不满足 readiness 的 profile → 409
    const def = await app.inject({ method: 'PUT', url: '/v1/ai/provider-default', headers: originHeaders, payload: { profileId: createdBody.id } });
    expect(def.statusCode).toBe(200);
    const bad = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: originHeaders, payload: { name: '弱位', apiUrl: 'https://api.test/v1/chat/completions', apiType: 'chat-completions' } });
    const badDefault = await app.inject({ method: 'PUT', url: '/v1/ai/provider-default', headers: originHeaders, payload: { profileId: bad.json().id } });
    expect(badDefault.statusCode).toBe(409);

    // DELETE default → null（与旧 /v1/credentials/key 一致：DELETE 带 JSON content-type 时必须携带 JSON body）
    const cleared = await app.inject({ method: 'DELETE', url: '/v1/ai/provider-default', headers: originHeaders, payload: {} });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ defaultProfileId: null });

    // DELETE key + DELETE profile
    const keyDeleted = await app.inject({ method: 'DELETE', url: `/v1/ai/provider-profiles/${createdBody.id}/key`, headers: originHeaders, payload: {} });
    expect(keyDeleted.statusCode).toBe(200);
    expect(keyDeleted.json()).toMatchObject({ hasKey: false, keyTail: '' });
    const deleted = await app.inject({ method: 'DELETE', url: `/v1/ai/provider-profiles/${createdBody.id}`, headers: originHeaders, payload: {} });
    expect(deleted.statusCode).toBe(200);
    const afterDelete = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${createdBody.id}`, headers: { origin: 'http://127.0.0.1:4174' } });
    expect(afterDelete.statusCode).toBe(404);
    await app.close();
  });

  it('只读 default 指针：GET 精确返回 null → id → null（绝不静默选第一项）+ CORS/JSON 与既有 GET 一致', async () => {
    const fixture = await makeFixture();
    const app = await makeRouteApp(fixture.service);
    const readHeaders = { origin: 'http://127.0.0.1:4174' };

    // 初始未配置：明确 null（前端据此显示“未设置”，不得推断列表第一项）
    const empty = await app.inject({ method: 'GET', url: '/v1/ai/provider-default', headers: readHeaders });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ defaultProfileId: null });
    expect(empty.headers['access-control-allow-origin']).toBe('http://127.0.0.1:4174');

    // 创建 draft（不自动 default）→ 仍为 null
    const draft = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: originHeaders, payload: { name: '只读草稿', apiUrl: 'https://readonly.test/v1/chat/completions', apiType: 'chat-completions' } });
    const draftId = draft.json().id as string;
    const afterCreate = await app.inject({ method: 'GET', url: '/v1/ai/provider-default', headers: readHeaders });
    expect(afterCreate.json()).toEqual({ defaultProfileId: null });

    // PUT default → GET 精确回该 Profile id
    const created = await readyProfile(fixture, { name: '只读主力', model: 'm-readonly', key: keyA });
    const set = await app.inject({ method: 'PUT', url: '/v1/ai/provider-default', headers: originHeaders, payload: { profileId: created.id } });
    expect(set.statusCode).toBe(200);
    const afterSet = await app.inject({ method: 'GET', url: '/v1/ai/provider-default', headers: readHeaders });
    expect(afterSet.json()).toEqual({ defaultProfileId: created.id });

    // 取消默认 → null；即使存在其他满足 readiness 的 Profile 也不自动选择
    await readyProfile(fixture, { name: '只读备选', model: 'm-readonly-2', key: keyB });
    const clearedDefault = await app.inject({ method: 'DELETE', url: '/v1/ai/provider-default', headers: originHeaders, payload: {} });
    expect(clearedDefault.statusCode).toBe(200);
    const afterClear = await app.inject({ method: 'GET', url: '/v1/ai/provider-default', headers: readHeaders });
    expect(afterClear.json()).toEqual({ defaultProfileId: null });
    // 只读：指针未被读取动作改写（draft 仍然存在且非默认）
    expect((await fixture.service.getDefaultProfileId())).toBeNull();
    expect((await fixture.service.getProfile(draftId))?.defaultModel).toBeNull();

    // origin guard 与既有 GET 完全一致（无 origin → 403）
    const forbidden = await app.inject({ method: 'GET', url: '/v1/ai/provider-default' });
    expect(forbidden.statusCode).toBe(403);
    await app.close();
  });

  it('只读目录：GET :id/models 与 refresh 同构（{profile, models}）、GET :id 携带 models、404 当 Profile 不存在、不泄漏 credentialRef/key', async () => {
    const fixture = await makeFixture();
    const app = await makeRouteApp(fixture.service);
    const readHeaders = { origin: 'http://127.0.0.1:4174' };

    const created = await readyProfile(fixture, { name: '目录位', model: 'm-catalog', key: keyA });
    await fixture.prisma.aiProviderModel.create({ data: { profileId: created.id, modelId: 'm-catalog', position: 0, available: false, firstSeenAt: new Date('2026-01-01T00:00:00.000Z'), lastSeenAt: new Date('2026-01-02T00:00:00.000Z') } });

    const catalog = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${created.id}/models`, headers: readHeaders });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().profile).toMatchObject({ id: created.id, name: '目录位', catalogState: 'never-fetched' });
    expect(catalog.json().models).toEqual([{ modelId: 'm-catalog', position: 0, available: false, firstSeenAt: '2026-01-01T00:00:00.000Z', lastSeenAt: '2026-01-02T00:00:00.000Z' }]);
    // 公开响应不含 credentialRef / 完整 key，也不含任何 capability 推断字段
    expect(catalog.body).not.toContain('credentialRef');
    expect(catalog.body).not.toContain(keyA);
    expect(catalog.body).not.toContain('contextWindow');
    expect(catalog.body).not.toContain('capability');

    // 详情响应携带同一持久目录（前端 reload 恢复目录的零改动路径）
    const detail = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${created.id}`, headers: readHeaders });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().models).toEqual(catalog.json().models);
    expect(detail.json().catalogState).toBe('never-fetched');
    expect(detail.body).not.toContain(keyA);

    // 404 / origin 403
    const missingCatalog = await app.inject({ method: 'GET', url: '/v1/ai/provider-profiles/no-such/models', headers: readHeaders });
    expect(missingCatalog.statusCode).toBe(404);
    const forbiddenCatalog = await app.inject({ method: 'GET', url: `/v1/ai/provider-profiles/${created.id}/models` });
    expect(forbiddenCatalog.statusCode).toBe(403);

    // 纯读：目录内容与 Profile 状态零变化
    const rows = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: created.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.available).toBe(false);
    expect((await fixture.service.getProfile(created.id))?.catalogState).toBe('never-fetched');
    await app.close();
  });
});

describe('ai provider profiles — 保存原子性（B-1 收口：apiKey 与字段写入同一次受控写操作）', () => {
  it('createProfile + apiKey：Key 落 Vault、DB 创建成功；公开响应不含完整 key/credentialRef', async () => {
    const fixture = await makeFixture();
    const created = await fixture.service.createProfile({ name: '原子创建', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-atomic', apiKey: keyA });
    expect(created.hasKey).toBe(true);
    expect(created.keyTail).toBe(keyA.slice(-4));
    const stored = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: created.id } });
    expect(stored).not.toBeNull();
    expect((fixture.vault as CredentialVaultV2).readKey(stored!.credentialRef)).toBe(keyA);
    expect(JSON.stringify(created)).not.toContain(keyA);
    expect(JSON.stringify(created)).not.toContain('credentialRef');
  });

  it('createProfile + apiKey：Vault 写失败 → DB 完全未创建（零半成品）', async () => {
    const vault = new FaultInjectionVault(false, true);
    const fixture = await makeFixture(vault);
    await expect(fixture.service.createProfile({ name: '写失败', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-x', apiKey: keyA })).rejects.toThrow('vault write down');
    expect(await fixture.prisma.aiProviderProfile.count()).toBe(0);
    expect(vault.readKey('legacy')).toBe('');
  });

  it('createProfile + apiKey：DB 创建失败 → 补偿删除刚写入的 Key（绝不留下孤立 secret）', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fakePrisma = {
      aiProviderProfile: {
        findUnique: async () => null,
        create: async () => { throw new Error('db create down'); },
      },
    } as unknown as PrismaClient;
    const service = new AiProviderProfileService({ prisma: fakePrisma, vault });
    await expect(service.createProfile({ name: 'DB失败', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-x', apiKey: keyA })).rejects.toThrow('db create down');
    expect(vault.listRefs()).toEqual([]);
  });

  it('updateProfile + apiKey（staged）：字段与 Key 原子一起生效；credentialRef 切换、旧 secret 被清理', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fixture = await makeFixture(vault);
    const profile = await readyProfile(fixture, { name: '原子更新', model: 'm-old', key: keyA });
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    expect(vault.readKey(before!.credentialRef)).toBe(keyA);

    const updated = await fixture.service.updateProfile(profile.id, { defaultModel: 'm-new', apiKey: keyB });
    expect(updated.defaultModel).toBe('m-new');
    expect(updated.keyTail).toBe(keyB.slice(-4));
    const after = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    // staged 切换：行指向新 ref（≠ 旧 ref），新 ref 持新 Key；旧 secret 已被 best-effort 清理。
    expect(after!.credentialRef).not.toBe(before!.credentialRef);
    expect(vault.readKey(after!.credentialRef)).toBe(keyB);
    expect(vault.readKey(before!.credentialRef)).toBe('');
    expect(vault.listRefs()).toEqual([after!.credentialRef]); // 无 orphan 残留
    expect(await currentKeyOfRow(fixture, profile.id)).toBe(keyB);

    // 失败路径（事务内 409 守卫）：把该 Profile 设为默认后 PATCH enabled=false + 新 Key
    // → Profile 行仍指向切换前的 ref（旧 Key keyB），字段零变化；staged secret 被清理。
    await fixture.service.setDefaultProfile(profile.id);
    await expect(fixture.service.updateProfile(profile.id, { enabled: false, apiKey: keyA })).rejects.toThrow(/当前默认 Profile 禁止停用/);
    expect(await currentKeyOfRow(fixture, profile.id)).toBe(keyB); // Runtime 继续用旧 Key（切换前的 keyB）
    const afterFail = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    expect(afterFail!.enabled).toBe(true); // 字段也未被部分提交
    expect(afterFail!.defaultModel).toBe('m-new');
    expect(afterFail!.credentialRef).toBe(after!.credentialRef); // ref 未变
    expect(vault.listRefs()).toEqual([after!.credentialRef]); // 失败的 staged secret 已清理
  });

  it('updateProfile 双故障：DB 事务失败 + staged secret 清理失败 → Runtime 仍解析旧 Key，字段保持旧值，仅残留无引用 orphan', async () => {
    const vault = new FaultInjectionVault(true, false); // deleteKey 恒失败：模拟 cleanup/rollback 同挂
    const fixture = await makeFixture(vault);
    const profile = await readyProfile(fixture, { name: '双故障', model: 'm-old', key: keyA });
    await fixture.service.setDefaultProfile(profile.id);
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const oldRef = before!.credentialRef;

    const service = new AiProviderProfileService({ prisma: withFailingTransactionProfileUpdate(fixture.prisma), vault });
    await expect(service.updateProfile(profile.id, { apiUrl: 'https://mixed-state.test/v1/chat/completions', defaultModel: 'm-new', apiKey: keyB })).rejects.toThrow('db write down');

    // 终态 1：Profile 行 = 旧字段 + 旧 credentialRef（事务原子回滚，ref 切换从未发生）。
    const after = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    expect(after!.apiUrl).toBe('https://fixture.test/v1/chat/completions');
    expect(after!.defaultModel).toBe('m-old');
    expect(after!.credentialRef).toBe(oldRef);
    // 终态 2：旧 ref 的 Key 从未被覆盖 → Runtime 继续解析旧 Key。
    expect(vault.readKey(oldRef)).toBe(keyA);
    const snapshot = await fixture.service.resolveRuntimeSnapshot();
    expect(snapshot).toMatchObject({ profileId: profile.id, apiUrl: 'https://fixture.test/v1/chat/completions', apiKey: keyA, model: 'm-old' });
    // 终态 3：staged secret 清理失败 → 只留下【无人引用的 orphan】；无任何行指向它，Runtime 不可达。
    const refs = vault.listRefs();
    expect(refs).toContain(oldRef);
    const orphanRef = refs.find((ref) => ref !== oldRef);
    expect(orphanRef).toBeDefined();
    expect(vault.readKey(orphanRef!)).toBe(keyB); // orphan 内容存在，但……
    const holders = await fixture.prisma.aiProviderProfile.findMany({ where: { credentialRef: orphanRef! } });
    expect(holders).toHaveLength(0); // ……没有任何 Profile 引用它
  });

  it('createProfile 双故障：DB create 失败 + cleanup 失败 → 无 Profile 行，orphan secret 无人引用、Runtime 不可使用', async () => {
    const vault = new FaultInjectionVault(true, false); // deleteKey 恒失败
    const fakePrisma = {
      aiProviderProfile: {
        findUnique: async () => null,
        findMany: async () => [],
        create: async () => { throw new Error('db create down'); },
      },
      aiProviderState: {
        findUnique: async () => null,
      },
    } as unknown as PrismaClient;
    const service = new AiProviderProfileService({ prisma: fakePrisma, vault });
    await expect(service.createProfile({ name: '半成品', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-x', apiKey: keyA })).rejects.toThrow('db create down');
    // 无 Profile：cleanup 失败只留下一个未被任何行引用的 orphan ref（staged 写入的 Key）。
    expect(vault.listRefs()).toHaveLength(1);
    // 不存在可使用的半成品 Profile：runtime 解析为 null。
    expect(await service.resolveRuntimeSnapshot()).toBeNull();
  });

  it('updateProfile：DB 成功 + 旧 secret 清理失败 → Runtime 正常用新 Key，仅残留无引用 orphan', async () => {
    const vault = new FaultInjectionVault(true, false); // deleteKey 恒失败（cleanup old 失败）
    const fixture = await makeFixture(vault);
    const profile = await readyProfile(fixture, { name: '清理失败', model: 'm-old', key: keyA });
    await fixture.service.setDefaultProfile(profile.id);
    const oldRef = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } }))!.credentialRef;

    const updated = await fixture.service.updateProfile(profile.id, { defaultModel: 'm-new', apiKey: keyB });
    expect(updated.keyTail).toBe(keyB.slice(-4));
    const row = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    expect(row!.credentialRef).not.toBe(oldRef);
    // 正确性不受影响：新 ref 持新 Key，Runtime 使用「新字段 + 新 Key」。
    expect(await currentKeyOfRow(fixture, profile.id)).toBe(keyB);
    const snapshot = await fixture.service.resolveRuntimeSnapshot();
    expect(snapshot).toMatchObject({ apiKey: keyB, model: 'm-new' });
    // 唯一后果：旧 secret 成为无引用 orphan（清理失败被吞、有结构化日志，不让整个保存失败）。
    expect(vault.readKey(oldRef)).toBe(keyA);
    const holders = await fixture.prisma.aiProviderProfile.findMany({ where: { credentialRef: oldRef } });
    expect(holders).toHaveLength(0);
    expect(vault.listRefs().sort()).toEqual([oldRef, row!.credentialRef].sort());
  });

  it('updateProfile 并发：不同 Profile / 同一 Profile 交错更新 → 不串 Key、不串 Profile，字段与 Key 成对提交', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fixture = await makeFixture(vault);
    const a = await readyProfile(fixture, { name: '并发A', model: 'm-a', key: keyA });
    const b = await readyProfile(fixture, { name: '并发B', model: 'm-b', key: keyB });
    await fixture.service.setDefaultProfile(a.id);

    // 交错换 Key（A→keyB、B→keyA）+ 同一 Profile（B）多笔更新并发；设备写锁按入锁顺序串行。
    await Promise.all([
      fixture.service.updateProfile(a.id, { defaultModel: 'm-a2', apiKey: keyB }),
      fixture.service.updateProfile(b.id, { defaultModel: 'm-b2', apiKey: keyA }),
      fixture.service.updateProfile(b.id, { defaultModel: 'm-c', apiKey: keyC }),
      fixture.service.updateProfile(b.id, { defaultModel: 'm-d', apiKey: keyD }),
    ]);

    const refA = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: a.id } }))!.credentialRef;
    const refB = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: b.id } }))!.credentialRef;
    // 不串：各 Profile 的 ref 指向各自的最终 Key（A 拿到 keyB、B 拿到最后一笔 keyD）。
    expect(refA).not.toBe(refB);
    expect(vault.readKey(refA)).toBe(keyB);
    expect(vault.readKey(refB)).toBe(keyD);
    const viewB = await fixture.service.getProfile(b.id);
    expect(viewB).toMatchObject({ defaultModel: 'm-d', keyTail: keyD.slice(-4) });
    // 成功的每笔都清理了自己的旧 secret：Vault 恰好只剩两行 ref（无 orphan）。
    expect(vault.listRefs().sort()).toEqual([refA, refB].sort());
    // Runtime（default=A）解析到成对组合：A 的字段 + A 的 Key。
    const snapshot = await fixture.service.resolveRuntimeSnapshot();
    expect(snapshot).toMatchObject({ profileId: a.id, apiKey: keyB, model: 'm-a2' });
  });

  it('legacy-compat 晋升双故障（B-1 PATCH）：DB 事务失败 + staged 清理失败 → “legacy” 全程未触碰，Runtime 继续旧 Key，仅留无引用 orphan', async () => {
    const vault = new FaultInjectionVault(true, false); // deleteKey 恒失败（staged 清理也挂）
    const fixture = await makeFixture(vault);
    await fixture.service.legacySave({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyA });
    const row = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } });
    expect(row!.credentialRef).toBe(LEGACY_CREDENTIAL_REF);
    const defaultBefore = (await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } }))?.defaultProfileId;

    const service = new AiProviderProfileService({ prisma: withFailingTransactionProfileUpdate(fixture.prisma), vault });
    await expect(service.updateProfile(LEGACY_COMPAT_PROFILE_ID, { apiUrl: 'https://mixed.test/v1/chat/completions', apiKey: keyB })).rejects.toThrow('db write down');

    // 旧 ref 路径全程未被触碰：行仍指 'legacy' + 旧 Key（staged 只写新 ref，'legacy' 从未覆写）。
    const after = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } });
    expect(after!.credentialRef).toBe(LEGACY_CREDENTIAL_REF);
    expect(after!.apiUrl).toBe('https://fixture.test/v1/chat/completions');
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(keyA);
    const snapshot = await fixture.service.resolveRuntimeSnapshot();
    expect(snapshot).toMatchObject({ profileId: LEGACY_COMPAT_PROFILE_ID, apiUrl: 'https://fixture.test/v1/chat/completions', apiKey: keyA });
    // staged 清理失败 = 无引用 orphan；default 指针未被本次失败改动。
    const orphanRef = vault.listRefs().find((ref) => ref !== LEGACY_CREDENTIAL_REF);
    expect(orphanRef).toBeDefined();
    expect(await fixture.prisma.aiProviderProfile.findMany({ where: { credentialRef: orphanRef! } })).toHaveLength(0);
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.defaultProfileId).toBe(defaultBefore);
  });

  it('legacy-compat 晋升成功（B-1 PATCH，真实 Vault + v1 文件）：行切独立 ref、v2 legacy 删除、v1 写清除事实（元数据保留）、default 不变', async () => {
    const fixture = await makeFixture();
    const credentialFilePath = join(fixture.root, 'ai-config.json');
    const vault = new CredentialVaultV2({ directory: join(fixture.root, 'vault-v2'), protector: new TestProtector(), legacyFilePath: credentialFilePath });
    const store = new CredentialStore(credentialFilePath, new TestProtector());
    await store.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: keyA }); // v1 + 'legacy' v2 双写（旧单例世界）
    const service = new AiProviderProfileService({ prisma: fixture.prisma, vault });
    await service.legacySave({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyA }); // inputKey === 现值 → 不写 Key、不晋升
    const created = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } });
    expect(created!.credentialRef).toBe(LEGACY_CREDENTIAL_REF);
    const defaultBefore = (await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } }))?.defaultProfileId;
    expect(defaultBefore).toBe(LEGACY_COMPAT_PROFILE_ID);

    const updated = await service.updateProfile(LEGACY_COMPAT_PROFILE_ID, { apiUrl: 'https://promoted.test/v1/chat/completions', apiKey: keyB });
    expect(updated.keyTail).toBe(keyB.slice(-4));
    expect(JSON.stringify(updated)).not.toContain(keyB);
    const row = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } });
    // 晋升：行指向独立 p-* ref；Runtime/adapter 均随行解析新 Key。
    expect(row!.credentialRef).not.toBe(LEGACY_CREDENTIAL_REF);
    expect(vault.readKey(row!.credentialRef)).toBe(keyB);
    expect((await service.resolveRuntimeSnapshot())?.apiKey).toBe(keyB);
    expect((await service.legacyGetStatus()).keyTail).toBe(keyB.slice(-4)); // GET /v1/credentials 跟进行当前 ref
    // 退役：v2 legacy.json 消失 + v1 清除事实（apiKey 清空，enabled/apiUrl/model 元数据原样保留）。
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe('');
    expect(readdirSync(join(fixture.root, 'vault-v2'))).toEqual([`${row!.credentialRef}.json`]);
    const v1 = JSON.parse(Buffer.from(JSON.parse(readFileSync(credentialFilePath, 'utf8')).protectedData as string, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(v1.apiKey).toBe('');
    expect(v1.apiUrl).toBe('https://v1.test/v1');
    expect(v1.enabled).toBe(true);
    // defaultProfileId 未被额外改写（仍指向同一行，仅该行自身的 ref 列变化）。
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.defaultProfileId).toBe(defaultBefore);
    // 删 Key 后不复活（legacyDeleteKey 对 default 目标的已验收链路：default=null、指针保留、
    // promoted ref 清除；退役后的 'legacy' 与 v1 清除事实保证无任何复活源）。
    await service.legacyDeleteKey();
    expect(vault.readKey(row!.credentialRef)).toBe('');
    expect(await service.legacyResolveTemporaryKey()).toBeNull();
    const restartedVault = new CredentialVaultV2({ directory: join(fixture.root, 'vault-v2'), protector: new TestProtector(), legacyFilePath: credentialFilePath });
    expect(restartedVault.readKey(LEGACY_CREDENTIAL_REF)).toBe(''); // v1 清除事实生效，无 bootstrap 复活
  });

  it('晋升后退役 orphan 兜底门禁：存在行且无行引用 “legacy” → 绝不回落退役副本；未迁移设备 bootstrap 兜底不变', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fixture = await makeFixture(vault);
    await fixture.service.legacySave({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyA });
    const promoted = await fixture.service.updateProfile(LEGACY_COMPAT_PROFILE_ID, { apiKey: keyB }); // 晋升 + 退役
    expect(promoted.keyTail).toBe(keyB.slice(-4));
    // 模拟「提交成功 + 退役清理失败」残副本：'legacy' 中滞留陈旧 Key。
    await vault.writeKey(LEGACY_CREDENTIAL_REF, keyC);
    // 行当前 ref 清空后，legacy 投影链路的兜底必须被压制（删除/轮换不复活合同）。
    await fixture.service.clearDefaultProfile();
    await fixture.service.deleteProfileKey(LEGACY_COMPAT_PROFILE_ID);
    expect(await fixture.service.legacyResolveTemporaryKey()).toBeNull();
    expect(await fixture.service.legacyResolveTemporaryKey(' temp ')).toEqual({ apiKey: 'temp', apiType: null }); // 临时 Key 合同不变
    // 未迁移设备（零 Profile 行）：'legacy' bootstrap 兜底原样保留（/v1/credentials* 兼容）。
    const fresh = await makeFixture(new FaultInjectionVault(false, false));
    await (fresh.vault as FaultInjectionVault).writeKey(LEGACY_CREDENTIAL_REF, keyD);
    expect(await fresh.service.legacyResolveTemporaryKey()).toEqual({ apiKey: keyD, apiType: null });
    // 未晋升的 legacy-compat（行仍持 'legacy'）：主路径命中，行为与历史一致。
    const held = await makeFixture(new FaultInjectionVault(false, false));
    await held.service.legacySave({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'm-h', apiType: 'chat-completions', apiKey: keyA });
    expect(await held.service.legacyResolveTemporaryKey()).toEqual({ apiKey: keyA, apiType: 'chat-completions' });
  });

  it('legacySave（POST /v1/credentials）已有行 Key 轮换同样 staged：事务失败 “legacy” 未触碰；成功晋升并退役，v2/v1 同步清除', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fixture = await makeFixture(vault);
    await fixture.service.legacySave({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyA });
    const ref = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } }))!.credentialRef;
    expect(ref).toBe(LEGACY_CREDENTIAL_REF);

    // 事务失败：旧 'legacy' Key 全程未写 → 无需任何恢复；staged 清理成功 → 零残留（单故障）。
    const failingPrisma = new Proxy(fixture.prisma, {
      get(target, prop, receiver) {
        if (prop === '$transaction') return async () => { throw new Error('db transaction down'); };
        return Reflect.get(target, prop, receiver);
      },
    }) as PrismaClient;
    const failing = new AiProviderProfileService({ prisma: failingPrisma, vault });
    await expect(failing.legacySave({ enabled: true, apiUrl: 'https://rotated.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyB }))
      .rejects.toThrow('db transaction down');
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(keyA);
    expect(vault.listRefs()).toEqual([LEGACY_CREDENTIAL_REF]); // staged 已清理，无 orphan
    const rowAfterFail = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } });
    expect(rowAfterFail!.credentialRef).toBe(LEGACY_CREDENTIAL_REF);
    expect(rowAfterFail!.apiUrl).toBe('https://fixture.test/v1/chat/completions');

    // 成功轮换 → 晋升到独立 ref；'legacy' 退役清除；再次轮换走纯 p-* staged（链路无残留）。
    const saved = await fixture.service.legacySave({ enabled: true, apiUrl: 'https://rotated.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyB });
    expect(saved.keyTail).toBe(keyB.slice(-4));
    const promotedRef = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } }))!.credentialRef;
    expect(promotedRef).not.toBe(LEGACY_CREDENTIAL_REF);
    expect(vault.listRefs()).toEqual([promotedRef]);
    const resaved = await fixture.service.legacySave({ enabled: true, apiUrl: 'https://rotated.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyC });
    expect(resaved.keyTail).toBe(keyC.slice(-4));
    const finalRef = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } }))!.credentialRef
    expect(vault.listRefs()).toEqual([finalRef]);
    expect(vault.readKey(finalRef)).toBe(keyC);
    // 指针合同不变：ready 保存仍指向 legacy-compat；无半状态、无串位。
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    expect(state?.defaultProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);
    expect((await fixture.service.resolveRuntimeSnapshot())?.apiKey).toBe(keyC);
  });

  it('并发：legacy-compat 晋升与常规 Profile 轮换交错 → 不串 Key，退役后 Vault 只剩各行的当前 ref', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fixture = await makeFixture(vault);
    await fixture.service.legacySave({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'm-legacy', apiType: 'chat-completions', apiKey: keyA });
    const normal = await fixture.service.createProfile({ name: '并发常规', apiUrl: 'https://fixture.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-n', apiKey: keyB });
    await fixture.service.clearDefaultProfile(); // 允许并发轮换 legacy 行（非破坏性字段不动）

    await Promise.all([
      fixture.service.updateProfile(LEGACY_COMPAT_PROFILE_ID, { apiKey: keyC }),
      fixture.service.updateProfile(normal.id, { apiKey: keyD }),
      fixture.service.updateProfile(LEGACY_COMPAT_PROFILE_ID, { apiUrl: 'https://fixture2.test/v1/chat/completions' }),
    ]);

    const legacyRef = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } }))!.credentialRef;
    const normalRef = (await fixture.prisma.aiProviderProfile.findUnique({ where: { id: normal.id } }))!.credentialRef;
    expect(legacyRef).not.toBe(normalRef);
    expect(vault.readKey(legacyRef)).toBe(keyC); // legacy 行最后一笔 Key 写入 = keyC（apiUrl-only PATCH 不动 Key）
    expect(vault.readKey(normalRef)).toBe(keyD);
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(''); // 已退役
    expect(vault.listRefs().sort()).toEqual([legacyRef, normalRef].sort()); // 无 orphan、无串位
    const view = await fixture.service.getProfile(LEGACY_COMPAT_PROFILE_ID);
    expect(view).toMatchObject({ apiUrl: 'https://fixture2.test/v1/chat/completions', keyTail: keyC.slice(-4) });
  });

  it('updateProfile + apiKey：Vault 写失败 → DB 完全未动（旧配置原样可用，无任何 staged 残留）', async () => {
    const vault = new FaultInjectionVault(false, false);
    const fixture = await makeFixture(vault);
    const profile = await readyProfile(fixture, { name: '写失败2', model: 'm-old', key: keyA });
    const stored = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const refsBefore = vault.listRefs();
    vault.setFailures(false, true);
    await expect(fixture.service.updateProfile(profile.id, { defaultModel: 'm-broken', apiKey: keyB })).rejects.toThrow('vault write down');
    const after = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    expect(after!.defaultModel).toBe('m-old');
    expect(after!.credentialRef).toBe(stored!.credentialRef); // staged 未发生切换
    expect(vault.readKey(stored!.credentialRef)).toBe(keyA); // 旧 Key 原样
    expect(vault.listRefs()).toEqual(refsBefore); // 失败的 staged 写入不留任何 ref
  });

  it('updateProfile + apiKey：PATCH 未知字段仍 400；apiKey 为合法字段（HTTP 层）', async () => {
    const fixture = await makeFixture();
    const app = await makeRouteApp(fixture.service);
    const created = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: originHeaders, payload: { name: 'PATCH原子', apiUrl: 'https://api.test/v1/chat/completions', apiType: 'chat-completions', defaultModel: 'm-1' } });
    expect(created.statusCode).toBe(200);
    const id = created.json().id as string;

    const strictPatch = await app.inject({ method: 'PATCH', url: `/v1/ai/provider-profiles/${id}`, headers: originHeaders, payload: { credentialRef: 'nope' } });
    expect(strictPatch.statusCode).toBe(400);

    const keyedPatch = await app.inject({ method: 'PATCH', url: `/v1/ai/provider-profiles/${id}`, headers: originHeaders, payload: { defaultModel: 'm-2', apiKey: keyB } });
    expect(keyedPatch.statusCode).toBe(200);
    expect(keyedPatch.json()).toMatchObject({ defaultModel: 'm-2', hasKey: true, keyTail: keyB.slice(-4) });
    expect(keyedPatch.body).not.toContain(keyB);
    await app.close();
  });

  it('双故障路径完整 Key 零泄漏：不出现在 SQLite 文件、结构化日志与 service 响应（含 orphan 清理失败日志）', async () => {
    const vault = new FaultInjectionVault(true, false); // cleanup 也失败 → 触发双故障 + orphan-cleanup 日志
    const fixture = await makeFixture(vault);
    const profile = await readyProfile(fixture, { name: '泄漏检查', model: 'm-old', key: keyA });
    await fixture.service.setDefaultProfile(profile.id);

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => (typeof arg === 'string' ? arg : (() => { try { return JSON.stringify(arg); } catch { return String(arg); } })())).join(' '));
    });
    let viewJson = '';
    try {
      const service = new AiProviderProfileService({ prisma: withFailingTransactionProfileUpdate(fixture.prisma), vault });
      // 双故障 update：失败 + orphan 清理失败日志。
      await expect(service.updateProfile(profile.id, { defaultModel: 'm-new', apiKey: keyB })).rejects.toThrow('db write down');
      // 成功路径但旧 secret 清理失败：覆盖 orphan-cleanup 结构化日志面。
      const okService = new AiProviderProfileService({ prisma: fixture.prisma, vault });
      const okView = await okService.updateProfile(profile.id, { defaultModel: 'm-new', apiKey: keyB });
      viewJson = JSON.stringify(okView);
    } finally {
      spy.mockRestore();
    }
    const allKeys = [keyA, keyB, keyC, keyD, legacyKey];
    const logText = logs.join('\n');
    for (const key of allKeys) {
      expect(logText).not.toContain(key); // 日志只含 ref/purpose/message
      expect(viewJson).not.toContain(key); // service 响应只含 hasKey/keyTail
    }
    // SQLite 数据库文件（含 WAL/主文件原始字节）绝不出现任何完整 Key。
    for (const suffix of ['', '-wal', '-shm']) {
      const file = join(fixture.root, `workbench.sqlite${suffix}`);
      let raw: string;
      try {
        raw = readFileSync(file).toString('latin1');
      } catch {
        continue; // 文件不存在（无 WAL 残留）= 无泄漏
      }
      for (const key of allKeys) expect(raw).not.toContain(key);
    }
  });
});
