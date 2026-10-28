/**
 * tests/ai-provider-delete-learning-race.test.ts — legacy Key 删除 × learning 元数据写 的定向竞态回归。
 *
 * BLOCKER（Independent Reviewer 终审）：CredentialStore.rememberLearningAi 读取完整
 * CredentialRecord（含 apiKey）再 atomicWrite 整条记录回 v1 单例，而它既不在 Profile service 的
 * 设备级写锁内，也不在 Vault 写队列内。于是「learning 取得含旧 Key 的快照 → legacy DELETE
 * 成功清除 v1/v2 → learning 延迟写回旧快照」会让已删除的 Key 复活：
 * 下一次读取走 v1→v2 bootstrap 把 Key 重新写回 v2，重启后 hasKey=true。
 *
 * 覆盖（全部真实实现：CredentialStore / CredentialVaultV2 / AiProviderProfileService / buildApp）：
 * 1. DELETE 先完成、learning 写后到（旧快照/旧缓存）：v1 清除事实保持、v2 无 key 残留、
 *    重启 hasKey=false，learning url/model 元数据保留。
 * 2. 同一不变量在“两个独立 Vault 实例/两条独立写队列”的最坏情况下同样成立。
 * 3. learning 先写、DELETE 后到：hasKey=false 且 learning 元数据保留。
 * 4. learning 写与 DELETE 同时发起（共享设备写锁）：串行落盘，最终磁盘/重启 hasKey=false。
 * 5. 生产接线：app.ts 把 CredentialStore 的设备 Vault 实例交给 Profile service
 *    （同一设备级写锁，而不是各写各的队列）。
 * 6. 对外形状不变：GET /v1/credentials 仍按旧形状合并 learning 字段，且绝不回显完整 Key。
 *
 * 隔离：临时目录 + 迁移模板复制出的临时 SQLite + base64url fake protector（无 DPAPI）+
 * 无真实上游请求。测试不触碰正式凭据目录（Vault/Store 都指向临时路径）。
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp, resolveRuntimeBindings } from '../backend/src/app.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import type { CredentialProtector } from '../backend/src/modules/credentials/dpapi.js';
import { CredentialVaultV2, LEGACY_CREDENTIAL_REF } from '../backend/src/modules/credentials/vault.js';
import { AiProviderProfileService } from '../backend/src/modules/ai-profiles/service.js';

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const ORIGIN = 'http://127.0.0.1:4274';
const KEY = 'delete-learning-race-secret-key';
const LEGACY_INPUT = { enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture-model' };

const roots: string[] = [];
const clients: PrismaClient[] = [];
let templateDb = '';

class TestProtector implements CredentialProtector {
  protect(plaintext: string) {
    return Buffer.from(plaintext, 'utf8').toString('base64url');
  }

  unprotect(ciphertext: string) {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

/** 迁移只跑一次（模板），每个用例复制模板文件，避免每个用例 20s+ 的 migrate deploy 成本。 */
beforeAll(() => {
  const templateRoot = join(tmpdir(), `sheep-delete-learning-template-${randomUUID()}`);
  mkdirSync(templateRoot, { recursive: true });
  roots.push(templateRoot);
  templateDb = join(templateRoot, 'template.sqlite');
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: `file:${templateDb.replaceAll('\\', '/')}` },
    stdio: 'pipe',
  });
}, 180_000);

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.$disconnect();
});

/** 读出 v1 单例文件的明文凭据记录（测试专用）。 */
function readLegacyV1Record(protector: CredentialProtector, filePath: string) {
  const envelope = JSON.parse(readFileSync(filePath, 'utf8')) as { format?: string; protectedData?: string };
  expect(envelope.format).toBe('windows-dpapi-current-user-v1');
  return JSON.parse(protector.unprotect(envelope.protectedData as string)) as Record<string, unknown>;
}

async function fixture(options: { separateVault?: boolean } = {}) {
  const root = join(tmpdir(), `sheep-delete-learning-race-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, 'race.sqlite');
  copyFileSync(templateDb, dbPath);
  const client = new PrismaClient({ datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } } });
  clients.push(client);

  const credentialFilePath = join(root, 'ai-config.json');
  const protector = new TestProtector();
  const store = new CredentialStore(credentialFilePath, protector);
  // 生产 app.ts 接线：Profile service 与 CredentialStore 共享同一个设备 Vault（同一写队列）。
  // separateVault=true 用于复核最坏情况——两个独立 Vault 实例/两条独立写队列也必须满足同一不变量。
  const vault = options.separateVault
    ? new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector, legacyFilePath: credentialFilePath })
    : store.deviceVault;
  const service = new AiProviderProfileService({ prisma: client, vault });

  const app = buildApp({ prismaClient: client, credentialStore: store, aiProfileService: service });
  return { app, client, store, service, vault, root, credentialFilePath, protector };
}

const getLegacy = (app: ReturnType<typeof buildApp>) => app.inject({ method: 'GET', url: '/v1/credentials', headers: { origin: ORIGIN } });

/** 升级用户形态：v1 单例 + v2 都持有 Key，legacy-compat Profile 成为 runtime default。 */
async function seedLegacyKey(context: Awaited<ReturnType<typeof fixture>>) {
  await context.store.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
  await context.store.rememberLearningAi('https://learning.test/v1', 'learning-model');
  const saved = await context.service.legacySave({ ...LEGACY_INPUT, apiType: 'chat-completions', apiKey: KEY });
  expect(saved).toMatchObject({ hasKey: true, keyTail: '-key' });
  // 真实调用序列里 GET /v1/credentials 会读 store.status()，把含 Key 的记录缓存进 CredentialStore
  expect(context.store.status()).toMatchObject({ hasKey: true, keyTail: '-key' });
}

describe('legacy Key 删除 × learning 元数据写（BLOCKER 回归）', () => {
  it('DELETE 完成后到达的 learning 写：旧 Key 不复活（v1 清除事实 + v2 无残留），重启 hasKey=false', async () => {
    const context = await fixture();
    const { app, service, store, root, credentialFilePath, protector, vault } = context;
    await seedLegacyKey(context);

    // barrier：legacy DELETE 先完整完成（DB 指针清空 + 清 v1 清除事实 + 删 v2）
    const deleted = await service.legacyDeleteKey();
    expect(deleted).toMatchObject({ hasKey: false, keyTail: '' });

    // 删除之后到达的 learning 写：修复前这里会把删除前快照（含旧 Key）整条写回 v1
    await store.rememberLearningAi('https://learning-after-delete.test/v1', 'learning-model-after');

    // v1：清除事实保持，磁盘上不得出现旧 Key
    expect(readLegacyV1Record(protector, credentialFilePath)).toMatchObject({ apiKey: '' });
    expect(readFileSync(credentialFilePath, 'utf8')).not.toContain(KEY);
    // v2：不得出现 legacy 残留（残留会在下一次读取时 bootstrap 复活旧 Key）
    expect(readdirSync(join(root, 'vault-v2')).filter((name) => name.endsWith('.json'))).toEqual([]);
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe('');

    // 进程内状态与新磁盘事实一致：不得继续提供已删除的 Key
    expect(store.status()).toMatchObject({ hasKey: false, keyTail: '', learning: { url: 'https://learning-after-delete.test/v1', model: 'learning-model-after' } });
    expect(store.resolveLearningAi()).toBeNull();
    expect(() => store.resolve('https://v1.test/v1', 'v1-model', true)).toThrow('尚未配置 API Key');

    // 重启（只读磁盘）：hasKey=false，learning 元数据保留
    const restartedStore = new CredentialStore(credentialFilePath, protector);
    const restartedVault = new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector, legacyFilePath: credentialFilePath });
    expect(restartedVault.readStatus(LEGACY_CREDENTIAL_REF)).toMatchObject({ hasKey: false, keyTail: '' });
    expect(restartedStore.status()).toMatchObject({ hasKey: false, learning: { url: 'https://learning-after-delete.test/v1', model: 'learning-model-after' } });

    // 对外形状不变：GET /v1/credentials 合并 learning，hasKey=false，不回显完整 Key
    const legacy = await getLegacy(app);
    expect(legacy.json()).toMatchObject({
      enabled: true,
      apiUrl: LEGACY_INPUT.apiUrl,
      model: 'fixture-model',
      apiType: 'chat-completions',
      hasKey: false,
      keyTail: '',
      learning: { url: 'https://learning-after-delete.test/v1', model: 'learning-model-after' },
    });
    expect(JSON.stringify(legacy.json())).not.toContain(KEY);
    await app.close();
  });

  it('同一不变量在两个独立 Vault 实例（两条写队列，BLOCKER 原始形态）下同样成立', async () => {
    const context = await fixture({ separateVault: true });
    const { service, store, root, credentialFilePath, protector, vault } = context;
    await seedLegacyKey(context);

    const deleted = await service.legacyDeleteKey();
    expect(deleted).toMatchObject({ hasKey: false });
    await store.rememberLearningAi('https://learning-after-delete.test/v1', 'learning-model-after');

    expect(readLegacyV1Record(protector, credentialFilePath)).toMatchObject({ apiKey: '' });
    expect(readFileSync(credentialFilePath, 'utf8')).not.toContain(KEY);
    expect(readdirSync(join(root, 'vault-v2')).filter((name) => name.endsWith('.json'))).toEqual([]);
    expect(vault.readStatus(LEGACY_CREDENTIAL_REF)).toMatchObject({ hasKey: false, keyTail: '' });
    expect(store.status()).toMatchObject({ hasKey: false, keyTail: '' });

    const restarted = new CredentialStore(credentialFilePath, protector);
    expect(restarted.status()).toMatchObject({ hasKey: false, learning: { url: 'https://learning-after-delete.test/v1', model: 'learning-model-after' } });
    expect(restarted.resolveLearningAi()).toBeNull();
  });

  it('learning 先写、DELETE 后到：hasKey=false，learning 元数据保留（顺序无关不变量）', async () => {
    const context = await fixture();
    const { app, service, store, root, credentialFilePath, protector } = context;
    await seedLegacyKey(context);

    await store.rememberLearningAi('https://learning-race.test/v1', 'race-model');
    const deleted = await service.legacyDeleteKey();
    expect(deleted).toMatchObject({ hasKey: false });

    expect(readLegacyV1Record(protector, credentialFilePath)).toMatchObject({ apiKey: '' });
    expect(readdirSync(join(root, 'vault-v2')).filter((name) => name.endsWith('.json'))).toEqual([]);
    expect(store.status()).toMatchObject({ hasKey: false, learning: { url: 'https://learning-race.test/v1', model: 'race-model' } });
    // 删除经共享设备写锁推进世代：内存缓存不得再提供已删除的 Key
    expect(store.resolveLearningAi()).toBeNull();
    expect(() => store.resolve('https://v1.test/v1', 'v1-model', true)).toThrow('尚未配置 API Key');

    const restarted = new CredentialStore(credentialFilePath, protector);
    expect(restarted.status()).toMatchObject({ hasKey: false, learning: { url: 'https://learning-race.test/v1', model: 'race-model' } });
    expect(restarted.resolveLearningAi()).toBeNull();
    expect((await getLegacy(app)).json()).toMatchObject({ hasKey: false, learning: { url: 'https://learning-race.test/v1' } });
    await app.close();
  });

  it('learning 写与 DELETE 同时发起（不 await 中间态）：最终磁盘与重启都 hasKey=false', async () => {
    const context = await fixture();
    const { app, service, store, root, credentialFilePath, protector } = context;
    await seedLegacyKey(context);

    const learning = store.rememberLearningAi('https://learning-race.test/v1', 'race-model');
    const deleted = service.legacyDeleteKey();
    await Promise.all([learning, deleted]);

    expect(readLegacyV1Record(protector, credentialFilePath)).toMatchObject({ apiKey: '' });
    expect(readFileSync(credentialFilePath, 'utf8')).not.toContain(KEY);
    expect(readdirSync(join(root, 'vault-v2')).filter((name) => name.endsWith('.json'))).toEqual([]);

    const restarted = new CredentialStore(credentialFilePath, protector);
    expect(restarted.status()).toMatchObject({ hasKey: false, learning: { url: 'https://learning-race.test/v1', model: 'race-model' } });
    expect((await getLegacy(app)).json()).toMatchObject({ hasKey: false, keyTail: '' });
    await app.close();
  });

  it('生产接线：app.ts 把 CredentialStore 的设备 Vault 交给 Profile service（同一设备级写锁）', async () => {
    const fakePrisma = {
      aiProviderState: { findUnique: async () => null },
      // 退役 orphan 门禁的只读行扫描（零 Profile 行 → 保持 bootstrap 兜底）：
      aiProviderProfile: { findUnique: async () => null, findMany: async () => [] },
    } as unknown as PrismaClient;
    const bindings = resolveRuntimeBindings({ prismaClient: fakePrisma });
    expect(bindings.aiProfileService).not.toBeNull();
    // 实例级 spy（非 prototype 级）：只有 service 真的持有 store 的设备 Vault 才会命中
    const readKeySpy = vi.spyOn(bindings.credentials.deviceVault, 'readKey').mockReturnValue('');
    await bindings.aiProfileService!.legacyResolveTemporaryKey();
    expect(readKeySpy).toHaveBeenCalledWith(LEGACY_CREDENTIAL_REF);
  });
});
