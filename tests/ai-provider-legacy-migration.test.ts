import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { CredentialStore, type CredentialProtector } from '../backend/src/modules/credentials/store.js';
import { CredentialVaultV2, LEGACY_CREDENTIAL_REF } from '../backend/src/modules/credentials/vault.js';
import { AiProviderProfileService, LEGACY_COMPAT_PROFILE_ID } from '../backend/src/modules/ai-profiles/service.js';

/**
 * MAJOR-2（B-1 最终技术 Gate）：已有 legacy Vault 用户的升级兼容迁移专项测试。
 *
 * 复现的真实用户场景：API Key 早已迁入 DPAPI / vault-v2（v1 凭据记录 + credentialRef='legacy'），
 * 但浏览器里没有 localStorage 明文 Key、DB 里也没有任何 AiProviderProfile ⇒ 升级后「AI 服务」
 * 列表为空，旧 /v1/credentials 投影也显示未配置，用户被迫重新输入 Key。
 *
 * 合同：一次性 + 幂等；复用服务端已有 secret/credentialRef（不新增 Key 副本）；完整 Key 永不
 * 返回浏览器；迁移 ≠ 自动设为默认（defaultProfileId 保持为空）；不破坏 /v1/credentials* 兼容。
 *
 * 隔离：临时 SQLite（prisma migrate deploy）+ 临时凭据目录 + 真实 CredentialVaultV2 +
 * base64url fake protector（无 DPAPI）+ buildApp 注入式接线。绝不触碰正式 DB / 正式凭据。
 */

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const ORIGIN = 'http://127.0.0.1:4274';
const JSON_HEADERS = { origin: ORIGIN, 'content-type': 'application/json' };
const KEY = 'legacy-migration-secret-key';

const roots: string[] = [];
const clients: PrismaClient[] = [];

class TestProtector implements CredentialProtector {
  protect(plaintext: string) {
    return Buffer.from(plaintext, 'utf8').toString('base64url');
  }

  unprotect(ciphertext: string) {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function fixture() {
  const root = join(tmpdir(), `sheep-legacy-migration-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const databaseUrl = `file:${join(root, 'legacy-migration.sqlite').replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  clients.push(client);

  const credentialFilePath = join(root, 'ai-config.json');
  const protector = new TestProtector();
  const credentialStore = new CredentialStore(credentialFilePath, protector);
  // 与生产默认路径同构：v2 目录 + 同一 v1 文件 + 同一 protector ⇒ app 的 CredentialStore 与
  // Profile service 共享同一份 Vault 事实。
  const vault = new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector, legacyFilePath: credentialFilePath });
  const service = new AiProviderProfileService({ prisma: client, vault });
  const app = buildApp({ prismaClient: client, credentialStore, aiProfileService: service });
  return { app, client, credentialStore, service, vault, root, credentialFilePath };
}

/** 「已迁入 Vault、DB 无任何 Profile」的旧用户状态（只经 legacy store 写，不产生 Profile）。 */
async function legacyVaultOnlyUser() {
  const ctx = await fixture();
  await ctx.credentialStore.save({ enabled: true, apiUrl: 'https://legacy-user.test/v1/chat/completions', model: 'legacy-user-model', apiKey: KEY, apiType: 'chat-completions' });
  expect(await ctx.client.aiProviderProfile.count()).toBe(0);
  expect(ctx.vault.readStatus(LEGACY_CREDENTIAL_REF).hasKey).toBe(true);
  // 迁移前的真实缺陷状态：旧投影读不到任何 Profile（用户以为必须重输 Key）
  expect(await ctx.service.legacyGetStatus()).toMatchObject({ hasKey: false, apiUrl: '', model: '' });
  expect(await ctx.service.resolveRuntimeSnapshot()).toBeNull();
  return ctx;
}

const migrate = (app: Awaited<ReturnType<typeof fixture>>['app'], payload: unknown = {}) =>
  app.inject({ method: 'POST', url: '/v1/ai/provider-profiles/legacy-migration', headers: JSON_HEADERS, payload });

const get = (app: Awaited<ReturnType<typeof fixture>>['app'], url: string) => app.inject({ method: 'GET', url, headers: { origin: ORIGIN } });

describe('MAJOR-2：legacy Vault 用户 → legacy-compat Profile 一次性幂等迁移', () => {
  it('已有 Vault Key（前端无明文 Key）→ 迁移出可管理 Profile，复用同一 credentialRef，不新增 Key 副本', async () => {
    const { app, client, root, vault } = await legacyVaultOnlyUser();
    const result = await migrate(app);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ status: 'migrated', profileId: LEGACY_COMPAT_PROFILE_ID });

    const list = (await get(app, '/v1/ai/provider-profiles')).json().profiles as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: LEGACY_COMPAT_PROFILE_ID,
      name: 'Legacy Credentials',
      apiUrl: 'https://legacy-user.test/v1/chat/completions',
      apiType: 'chat-completions',
      defaultModel: 'legacy-user-model',
      enabled: true,
      hasKey: true,
      keyTail: KEY.slice(-4),
    });
    // 零泄漏：完整 Key 与 credentialRef 绝不进入任何响应
    expect(JSON.stringify(result.json()) + JSON.stringify(list)).not.toContain(KEY);
    expect(JSON.stringify(list)).not.toContain('credentialRef');
    // 复用服务端已有 secret：Vault 目录仍只有 legacy.json（迁移不写第二份 Key）
    expect(readdirSync(join(root, 'vault-v2'))).toEqual(['legacy.json']);
    expect((await client.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } }))?.credentialRef).toBe(LEGACY_CREDENTIAL_REF);
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(KEY);
    await app.close();
  });

  it('迁移 ≠ 自动设为默认：defaultProfileId 保持为空、runtime fail-closed，显式选择后才可用', async () => {
    const { app, client, service } = await legacyVaultOnlyUser();
    expect((await migrate(app)).json()).toEqual({ status: 'migrated', profileId: LEGACY_COMPAT_PROFILE_ID });
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state?.defaultProfileId).toBeNull();
    expect(state?.legacyCredentialsProfileId).toBe(LEGACY_COMPAT_PROFILE_ID);
    expect((await get(app, '/v1/ai/provider-default')).json()).toEqual({ defaultProfileId: null });
    expect(await service.getDefaultProfileId()).toBeNull();
    expect(await service.resolveRuntimeSnapshot()).toBeNull();

    const setDefault = await app.inject({ method: 'PUT', url: '/v1/ai/provider-default', headers: JSON_HEADERS, payload: { profileId: LEGACY_COMPAT_PROFILE_ID } });
    expect(setDefault.statusCode).toBe(200);
    expect(await service.resolveRuntimeSnapshot()).toMatchObject({ profileId: LEGACY_COMPAT_PROFILE_ID, model: 'legacy-user-model' });
    await app.close();
  });

  it('幂等：重复执行只有一条 legacy-compat，且不改写用户后来的编辑与指针', async () => {
    const { app, client } = await legacyVaultOnlyUser();
    expect((await migrate(app)).json().status).toBe('migrated');
    for (let index = 0; index < 2; index += 1) {
      expect((await migrate(app)).json()).toEqual({ status: 'already-migrated', profileId: LEGACY_COMPAT_PROFILE_ID });
    }
    expect(await client.aiProviderProfile.count()).toBe(1);
    expect((await client.aiProviderState.findUnique({ where: { id: 'device' } }))?.defaultProfileId).toBeNull();

    await client.aiProviderProfile.update({ where: { id: LEGACY_COMPAT_PROFILE_ID }, data: { apiUrl: 'https://edited.test/v1' } });
    expect((await migrate(app)).json()).toEqual({ status: 'already-migrated', profileId: LEGACY_COMPAT_PROFILE_ID });
    expect((await client.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } }))?.apiUrl).toBe('https://edited.test/v1');
    await app.close();
  });

  it('并发两次迁移不产生重复 Profile（唯一键冲突回读为已迁移）', async () => {
    const { app, client, service } = await legacyVaultOnlyUser();
    const legacyMetadata = { apiUrl: 'https://legacy-user.test/v1/chat/completions', model: 'legacy-user-model', apiType: 'chat-completions' as const, enabled: true };
    const results = await Promise.all([service.migrateLegacyCredentials(legacyMetadata), service.migrateLegacyCredentials(legacyMetadata), service.migrateLegacyCredentials(legacyMetadata)]);
    expect(results.map((item) => item.status).sort()).toEqual(['already-migrated', 'already-migrated', 'migrated']);
    expect(await client.aiProviderProfile.count()).toBe(1);
    await app.close();
  });

  it('已迁移用户（legacySave 已建 Profile 并被设为默认）不重复迁移，也不抢走用户已选的默认', async () => {
    const { app, client, credentialStore, service } = await fixture();
    await credentialStore.save({ enabled: true, apiUrl: 'https://other.test/v1', model: 'other-model', apiKey: KEY });
    await app.inject({ method: 'POST', url: '/v1/credentials', headers: JSON_HEADERS, payload: { enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture-model', apiKey: KEY } });
    expect(await service.getDefaultProfileId()).toBe(LEGACY_COMPAT_PROFILE_ID);
    expect((await migrate(app)).json()).toEqual({ status: 'already-migrated', profileId: LEGACY_COMPAT_PROFILE_ID });
    expect(await service.getDefaultProfileId()).toBe(LEGACY_COMPAT_PROFILE_ID);
    expect(await client.aiProviderProfile.count()).toBe(1);

    // 用户另选了一个 Profile 作为默认（legacy-compat 仍在）：迁移判定已迁移，且绝不改动 default
    const other = await service.createProfile({ name: 'Other', apiUrl: 'https://other.test/v1', apiType: 'chat-completions', defaultModel: 'other-model' });
    await service.setProfileKey(other.id, 'other-fixture-key');
    await service.setDefaultProfile(other.id);
    expect((await migrate(app)).json()).toEqual({ status: 'already-migrated', profileId: LEGACY_COMPAT_PROFILE_ID });
    expect(await service.getDefaultProfileId()).toBe(other.id);
    expect(await client.aiProviderProfile.count()).toBe(2);
    await app.close();
  });

  it('无 Vault Key（从未配置 / 已清除）→ skipped，零 Profile 创建，绝不伪造可管理服务', async () => {
    const { app, client, credentialStore, service } = await fixture();
    // 从未配置：既无 URL 也无 Key（URL 前置校验给出更早的 skip 原因）
    expect((await migrate(app)).json()).toEqual({ status: 'skipped', profileId: null, reason: 'no-legacy-url' });
    expect(await client.aiProviderProfile.count()).toBe(0);
    expect(await service.getDefaultProfileId()).toBeNull();

    // 曾经配置过、但 Key 已清除：只剩元数据不算合法 legacy 凭据
    await credentialStore.save({ enabled: true, apiUrl: 'https://cleared.test/v1', model: 'cleared-model', apiKey: KEY });
    await credentialStore.removeKey();
    expect((await migrate(app)).json()).toEqual({ status: 'skipped', profileId: null, reason: 'no-legacy-key' });
    expect(await client.aiProviderProfile.count()).toBe(0);
    await app.close();
  });

  it('legacy 元数据缺 URL → skipped；请求体带任何字段 → 400 且不执行迁移', async () => {
    const { app, client, credentialStore } = await fixture();
    await credentialStore.save({ enabled: true, apiUrl: '', model: 'm', apiKey: 'no-url-key' });
    expect((await migrate(app)).json()).toEqual({ status: 'skipped', profileId: null, reason: 'no-legacy-url' });
    expect(await client.aiProviderProfile.count()).toBe(0);

    await credentialStore.save({ enabled: true, apiUrl: 'https://legacy-user.test/v1', model: 'm', apiKey: KEY });
    const rejected = await migrate(app, { apiUrl: 'https://evil.test/v1' });
    expect(rejected.statusCode).toBe(400);
    expect(await client.aiProviderProfile.count()).toBe(0);
    await app.close();
  });

  it('迁移后 legacy /v1/credentials 投影恢复（旧形状不变），POST / DELETE 合同不破坏', async () => {
    const { app, vault } = await legacyVaultOnlyUser();
    await migrate(app);
    const projection = await get(app, '/v1/credentials');
    expect(projection.statusCode).toBe(200);
    expect(projection.json()).toMatchObject({
      enabled: true,
      apiUrl: 'https://legacy-user.test/v1/chat/completions',
      model: 'legacy-user-model',
      apiType: 'chat-completions',
      hasKey: true,
      keyTail: KEY.slice(-4),
    });
    expect(JSON.stringify(projection.json())).not.toContain(KEY);

    const saved = await app.inject({ method: 'POST', url: '/v1/credentials', headers: JSON_HEADERS, payload: { enabled: true, apiUrl: 'https://legacy-user.test/v1', model: 'renamed-model', apiKey: 'rotated-' + KEY } });
    expect(saved.json()).toMatchObject({ model: 'renamed-model', hasKey: true });
    expect(JSON.stringify(saved.json())).not.toContain('rotated-' + KEY);

    const deleted = await app.inject({ method: 'DELETE', url: '/v1/credentials/key', headers: JSON_HEADERS, payload: {} });
    expect(deleted.json()).toMatchObject({ hasKey: false, model: 'renamed-model' });
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe('');
    await app.close();
  });

  it('Vault 读取异常（凭据损坏）→ fail-closed 500，不静默跳过、不创建 Profile', async () => {
    const { app, client, root } = await legacyVaultOnlyUser();
    writeFileSync(join(root, 'vault-v2', 'legacy.json'), '{ "format": "broken" }', 'utf8');
    const failed = await migrate(app);
    expect(failed.statusCode).toBe(500);
    expect(JSON.stringify(failed.json())).not.toContain(KEY);
    // 迁移失败不产生任何 Profile，也不留下 default 指针
    expect(await client.aiProviderProfile.count()).toBe(0);
    expect((await client.aiProviderState.findUnique({ where: { id: 'device' } }))?.defaultProfileId ?? null).toBeNull();
    await app.close();
  });
});
