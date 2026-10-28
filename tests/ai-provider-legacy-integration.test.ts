/**
 * tests/ai-provider-legacy-integration.test.ts — Phase B-1 Wave 2：真实 buildApp 中的
 * legacy /v1/credentials* compatibility adapter 与新 Profile 路由集成。
 *
 * 覆盖（真实实现，不用 mock 版 Profile service）：
 * 1. 真实 buildApp（显式注入 prismaClient + credentialStore + aiProfileService，三者共享同一
 *    临时凭据目录：v1 凭据文件 + vault-v2 目录 + 同一 protector 语义）中新 Profile 路由已注册，
 *    非 GET JSON/CORS 校验保持。
 * 2. legacy GET 投影选择：defaultProfileId → legacyCredentialsProfileId → 未配置（禁止 findFirst）。
 * 3. legacy POST：无 default/无 draft → 创建/复用稳定 legacy-compat Profile，满足 readiness 时设为
 *    runtime default；无新 Key 复用 Vault 已有 Key；无 Key 且无可复用 → 409 失败。
 * 4. legacy DELETE key：default 目标在设备写锁内 default→null、legacy pointer 保留、Key 删除、
 *    URL/model/apiType 元数据保留、不自动选择其他 Profile（runtime fail closed）；升级用户
 *    （v1 单例仍持有 key）必须同时写 v1 清除事实 + 删 v2，重启不复活，且清 Key 后重新保存新
 *    Key 仍可用（v1 镜像）。
 * 5. legacy DELETE key 故障注入：v1 清除写入失败 → 回滚 v2、500、一切原状；v2 删除失败 →
 *    v1 未被触碰、500、一切原状；v1 文件不可读 → 拒绝清除（fail-closed，不删 v2）。
 * 6. test/models/chat 临时参数只读：不写 Profile/catalog/pointer/catalogFetchedAt、不改 v1/v2
 *    凭据文件；Key 优先级（临时 key → Vault 已存 key）与旧 resolve 一致。
 * 7. Anthropic Messages endpoint 校验保持（422，不发起上游请求）。
 * 8. learning 附属字段按旧响应形状合并且不泄漏完整 key（v1 凭据文件承载 last-known-good）。
 *
 * 隔离：临时 SQLite（prisma migrate deploy）+ 临时凭据目录 + 真实 CredentialVaultV2 +
 * base64url fake protector（无 DPAPI）+ controlled fetch（无真实上游）。
 * 生产默认路径（无 credentialStore 注入、从 config.credentialFilePath 派生共享 Vault）会触碰
 * 正式凭据目录，禁止在测试中触发；其正确性由 app.ts 派生构造与 CredentialStore 默认构造的
 * 同构性（同 directory/legacyFilePath/protector 语义）+ typecheck 保证。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { CredentialStore, type CredentialProtector } from '../backend/src/modules/credentials/store.js';
import { CredentialVaultV2, LEGACY_CREDENTIAL_REF } from '../backend/src/modules/credentials/vault.js';
import { joinApiEndpoint } from '../backend/src/modules/credentials/endpoint.js';
import { AiProviderProfileService } from '../backend/src/modules/ai-profiles/service.js';

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const ORIGIN = 'http://127.0.0.1:4274';
const JSON_HEADERS = { origin: ORIGIN, 'content-type': 'application/json' };
const KEY = 'legacy-integration-secret-key';
const LEGACY_INPUT = { enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture-model' };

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

/** 把注入故障限制在“v1 清除事实写入”上：载荷 apiKey 为空（即清除/镜像前状态）时拒绝加密。 */
class LegacyClearFailingProtector extends TestProtector {
  override protect(plaintext: string) {
    const parsed = JSON.parse(plaintext) as { apiKey?: unknown };
    if (typeof parsed.apiKey === 'string' && parsed.apiKey === '') throw new Error('injected v1 clear write failure');
    return super.protect(plaintext);
  }
}

/**
 * 真实 buildApp + 共享凭据目录：credentialStore 与 service 的 Vault 都指向
 * <root>/vault-v2 + 同一 v1 凭据文件 + 同一 protector 语义（生产默认路径的同构缩小版）。
 * protector / patchVault 用于定向注入 Vault 内部故障（清除补偿与 fail-closed 验证）。
 */
async function fixture(options: { protector?: TestProtector; patchVault?: (vault: CredentialVaultV2) => void } = {}) {
  const root = join(tmpdir(), `sheep-legacy-int-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const databaseUrl = `file:${join(root, 'legacy-integration.sqlite').replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  clients.push(client);

  const credentialFilePath = join(root, 'ai-config.json');
  const protector = options.protector ?? new TestProtector();
  const credentialStore = new CredentialStore(credentialFilePath, protector);
  const vault = new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector, legacyFilePath: credentialFilePath });
  options.patchVault?.(vault);
  const service = new AiProviderProfileService({ prisma: client, vault });

  const app = buildApp({ prismaClient: client, credentialStore, aiProfileService: service });
  return { app, client, credentialStore, service, vault, root, credentialFilePath, protector };
}

/** 读出 v1 单例文件的明文凭据记录（测试专用）。 */
function readLegacyV1Record(protector: CredentialProtector, filePath: string) {
  const envelope = JSON.parse(readFileSync(filePath, 'utf8')) as { format?: string; protectedData?: string };
  expect(envelope.format).toBe('windows-dpapi-current-user-v1');
  return JSON.parse(protector.unprotect(envelope.protectedData as string)) as Record<string, unknown>;
}

const get = (app: Awaited<ReturnType<typeof fixture>>['app'], url: string) => app.inject({ method: 'GET', url, headers: { origin: ORIGIN } });

const legacyPost = (app: Awaited<ReturnType<typeof fixture>>['app'], payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/v1/credentials', headers: JSON_HEADERS, payload });

const legacyDeleteKey = (app: Awaited<ReturnType<typeof fixture>>['app']) => app.inject({ method: 'DELETE', url: '/v1/credentials/key', headers: JSON_HEADERS, payload: {} });

describe('真实 buildApp：legacy /v1/credentials compatibility adapter', () => {
  it('新 Profile 路由已注册；legacy GET 两者都为空返回旧未配置形状', async () => {
    const { app } = await fixture();
    const profiles = await get(app, '/v1/ai/provider-profiles');
    expect(profiles.statusCode).toBe(200);
    expect(profiles.json()).toEqual({ profiles: [] });
    const legacy = await get(app, '/v1/credentials');
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).toEqual({ enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' });
    await app.close();
  });

  it('新 Profile 路由保持非 GET JSON content-type 与 CORS origin 校验', async () => {
    const { app } = await fixture();
    const created = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: JSON_HEADERS, payload: { name: 'A', apiUrl: 'https://a.test/v1', apiType: 'chat-completions' } });
    expect(created.statusCode).toBe(200);
    const badType = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: { origin: ORIGIN, 'content-type': 'text/plain' }, payload: '{}' });
    expect(badType.statusCode).toBe(400);
    expect(badType.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '请求格式无效' } });
    const badOrigin = await app.inject({ method: 'POST', url: '/v1/ai/provider-profiles', headers: { origin: 'http://evil.test', 'content-type': 'application/json' }, payload: { name: 'A', apiUrl: 'https://a.test/v1', apiType: 'chat-completions' } });
    expect(badOrigin.statusCode).toBe(403);
    await app.close();
  });

  it('legacy POST 无 default/无 draft：创建稳定 legacy-compat Profile，readiness 满足时设为 runtime default；同一 Profile 表可见（无第二 SoT）', async () => {
    const { app, client } = await fixture();
    const saved = await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model', hasKey: true, keyTail: '-key' });
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state?.defaultProfileId).toBe('legacy-compat');
    expect(state?.legacyCredentialsProfileId).toBe('legacy-compat');
    const list = await get(app, '/v1/ai/provider-profiles');
    expect(list.json().profiles).toHaveLength(1);
    expect(list.json().profiles[0]).toMatchObject({ id: 'legacy-compat', apiUrl: LEGACY_INPUT.apiUrl, defaultModel: 'fixture-model', hasKey: true });
    const legacy = await get(app, '/v1/credentials');
    expect(legacy.json()).toMatchObject({ enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model', hasKey: true });
    // 完整 key 绝不进入任何响应
    const serialized = JSON.stringify([saved.json(), list.json(), legacy.json()]);
    expect(serialized).not.toContain(KEY);
    await app.close();
  });

  it('legacy POST：无新 Key 复用 Vault 已有 Key；Key 被清且无可复用时保存失败 409', async () => {
    const { app } = await fixture();
    const first = await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    expect(first.statusCode).toBe(200);
    // 再次保存不带 Key → 复用 Vault 已有 Key（不扩大为“无 Key 也能保存”）
    const reused = await legacyPost(app, { enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model-2' });
    expect(reused.statusCode).toBe(200);
    expect(reused.json()).toMatchObject({ hasKey: true, keyTail: '-key', model: 'fixture-model-2' });
    // 清 Key 后再保存（无新 Key、Vault 无可复用）→ 失败
    const deleted = await legacyDeleteKey(app);
    expect(deleted.statusCode).toBe(200);
    const failed = await legacyPost(app, { enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model' });
    expect(failed.statusCode).toBe(409);
    await app.close();
  });

  it('legacy GET 投影：default 优先于 legacy draft；清 default 后回落 legacy draft', async () => {
    const { app, service } = await fixture();
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    const profileB = await service.createProfile({ name: 'B', apiUrl: 'https://b.test/v1', apiType: 'responses', defaultModel: 'model-b' });
    await service.setProfileKey(profileB.id, 'key-b-1234');
    await service.setDefaultProfile(profileB.id);
    const defaulted = await get(app, '/v1/credentials');
    expect(defaulted.json()).toMatchObject({ enabled: true, apiUrl: 'https://b.test/v1', model: 'model-b', apiType: 'responses', hasKey: true, keyTail: '1234' });
    await app.inject({ method: 'DELETE', url: '/v1/ai/provider-default', headers: JSON_HEADERS, payload: {} });
    const draft = await get(app, '/v1/credentials');
    expect(draft.json()).toMatchObject({ enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model', apiType: 'chat-completions', hasKey: true });
    await app.close();
  });

  it('legacy DELETE key（default 目标）：default 清空、元数据保留、hasKey=false、不自动选择其他 Profile（runtime fail closed）', async () => {
    const { app, client, service } = await fixture();
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    const profileB = await service.createProfile({ name: 'B', apiUrl: 'https://b.test/v1', apiType: 'responses', defaultModel: 'model-b' });
    await service.setProfileKey(profileB.id, 'key-b-1234');
    const deleted = await legacyDeleteKey(app);
    expect(deleted.statusCode).toBe(200);
    // URL/model/apiType 元数据保留；Key 状态清空
    expect(deleted.json()).toMatchObject({ enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model', apiType: 'chat-completions', hasKey: false, keyTail: '' });
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state?.defaultProfileId).toBeNull();
    expect(state?.legacyCredentialsProfileId).toBe('legacy-compat');
    // 不自动选择其他 Profile：即使存在 ready 的 Profile B，runtime 也 fail closed
    const snapshot = await service.resolveRuntimeSnapshot();
    expect(snapshot).toBeNull();
    // 删除后 legacy GET 继续回填 URL/model/apiType（旧客户端行为）
    const legacy = await get(app, '/v1/credentials');
    expect(legacy.json()).toMatchObject({ apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model', apiType: 'chat-completions', hasKey: false });
    await app.close();
  });

  it('legacy test/models/chat 临时参数只读：不写 Profile/catalog/pointer/凭据文件；Key 优先级与旧 resolve 一致', async () => {
    const { app, client, credentialStore, credentialFilePath, root } = await fixture();
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    const beforeProfile = await client.aiProviderProfile.findUnique({ where: { id: 'legacy-compat' } });
    const beforeState = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    const v1Before = readFileSync(credentialFilePath, 'utf8');
    const vaultFilesBefore = readdirSync(join(root, 'vault-v2'));
    const originalFetch = globalThis.fetch;
    const seenAuth = new Map<string, string>();
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      seenAuth.set(url, new Headers(init?.headers).get('authorization') ?? '');
      return new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    };
    try {
      // test：临时 key 优先，真实上游形状校验（401 → ok:false）
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: JSON_HEADERS, payload: { apiUrl: 'https://temp.test/v1/chat/completions', model: 'temp-model', apiKey: 'temp-key' } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toMatchObject({ ok: false, message: '连接失败（HTTP 401）' });
      expect(seenAuth.get(joinApiEndpoint('https://temp.test/v1/chat/completions', 'chat-completions'))).toBe('Bearer temp-key');
      // models：临时 key 透传（401 原样透传）
      const modeled = await app.inject({ method: 'POST', url: '/v1/credentials/models', headers: JSON_HEADERS, payload: { apiUrl: 'https://temp.test/v1', apiKey: 'temp-key' } });
      expect(modeled.statusCode).toBe(401);
      // chat：无临时 key → 使用 Vault 已存 key（不写任何持久状态）
      const chatted = await app.inject({ method: 'POST', url: '/v1/credentials/chat', headers: JSON_HEADERS, payload: { apiUrl: 'https://temp.test/v1/chat/completions', model: 'temp-model', messages: [{ role: 'user', content: 'hi' }] } });
      expect(chatted.statusCode).toBe(401);
      expect(seenAuth.get(joinApiEndpoint('https://temp.test/v1/chat/completions', 'chat-completions'))).toBe(`Bearer ${KEY}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
    const afterProfile = await client.aiProviderProfile.findUnique({ where: { id: 'legacy-compat' } });
    const afterState = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(afterProfile).toEqual(beforeProfile);
    expect(afterState).toEqual(beforeState);
    // 临时参数（含临时 key）绝不落盘：v1 凭据文件与 vault-v2 目录逐字节不变
    expect(readFileSync(credentialFilePath, 'utf8')).toBe(v1Before);
    expect(readdirSync(join(root, 'vault-v2'))).toEqual(vaultFilesBefore);
    await app.close();
  });

  it('adapter 模式保持 Anthropic Messages endpoint 校验（422，不发起上游请求）', async () => {
    const { app } = await fixture();
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    const originalFetch = globalThis.fetch;
    let upstreamCalled = false;
    globalThis.fetch = async () => {
      upstreamCalled = true;
      return new Response('{}', { status: 200 });
    };
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: JSON_HEADERS, payload: { apiUrl: 'https://api.anthropic.com/v1/messages', model: 'claude' } });
      expect(tested.statusCode).toBe(422);
      const chatted = await app.inject({ method: 'POST', url: '/v1/credentials/chat', headers: JSON_HEADERS, payload: { apiUrl: 'https://api.anthropic.com/v1/messages', model: 'claude', messages: [{ role: 'user', content: 'hi' }] } });
      expect(chatted.statusCode).toBe(422);
      expect(upstreamCalled).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
    await app.close();
  });

  it('learning 附属字段按旧响应形状合并且不泄漏完整 key（GET/POST）', async () => {
    const { app, credentialStore } = await fixture();
    // 升级用户场景：v1 凭据文件先承载 learning last-known-good（其 key 经 vault bootstrap 与 adapter 对齐）
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await credentialStore.rememberLearningAi('https://learning.test/v1', 'learning-model');
    const saved = await legacyPost(app, { enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ enabled: true, hasKey: true, keyTail: '-key', learning: { url: 'https://learning.test/v1', model: 'learning-model' } });
    const status = await get(app, '/v1/credentials');
    expect(status.json()).toMatchObject({ enabled: true, hasKey: true, learning: { url: 'https://learning.test/v1' } });
    const serialized = JSON.stringify([saved.json(), status.json()]);
    expect(serialized).not.toContain(KEY);
    await app.close();
  });

  // 升级用户（v1 凭据文件仍持有 key）legacy DELETE key：修复后必须同时清 v2 与 v1 清除事实，
  // 否则下一次读取走 v1→v2 bootstrap 让旧 key 复活（原 BLOCKER）。修复在 credentials/vault.ts
  // 的 legacy 清除事务（v2 删除 + v1 清除事实 + 失败补偿）。
  it('learning 场景 legacy DELETE key：v1 清除事实 + v2 删除，hasKey=false 且 learning 元数据保留', async () => {
    const { app, credentialStore, credentialFilePath, protector } = await fixture();
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await credentialStore.rememberLearningAi('https://learning.test/v1', 'learning-model');
    const v1Before = readLegacyV1Record(protector, credentialFilePath);
    await legacyPost(app, { enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model' });
    const deleted = await legacyDeleteKey(app);
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ hasKey: false, keyTail: '', learning: { url: 'https://learning.test/v1' } });
    expect(JSON.stringify(deleted.json())).not.toContain(KEY);
    // v1 清除事实已落盘：只清敏感字段，元数据/learning 原样保留
    const v1After = readLegacyV1Record(protector, credentialFilePath);
    expect(v1After).toMatchObject({ ...v1Before, apiKey: '' });
    expect(readFileSync(credentialFilePath, 'utf8')).not.toContain(KEY);
    // 二次 GET 不复活（v1 清除事实生效，v2 残留已被删除）
    const status = await get(app, '/v1/credentials');
    expect(status.json()).toMatchObject({ hasKey: false, keyTail: '', learning: { url: 'https://learning.test/v1' } });
    await app.close();
  });

  it('升级用户 legacy DELETE key：v1 元数据保留 + 重启后 hasKey 仍为 false（无 bootstrap 复活）', async () => {
    const { app, client, credentialStore, credentialFilePath, root, protector } = await fixture();
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await credentialStore.rememberLearningAi('https://learning.test/v1', 'learning-model');
    await legacyPost(app, { enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model' });
    const deleted = await legacyDeleteKey(app);
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ enabled: true, apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model', apiType: 'chat-completions', hasKey: false, keyTail: '', learning: { url: 'https://learning.test/v1' } });
    // Profile 元数据（SQLite）保留，pointer 清空且不自动选择其他 Profile
    const profile = await client.aiProviderProfile.findUnique({ where: { id: 'legacy-compat' } });
    expect(profile).toMatchObject({ apiUrl: LEGACY_INPUT.apiUrl, defaultModel: 'fixture-model', enabled: true });
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state).toMatchObject({ defaultProfileId: null, legacyCredentialsProfileId: 'legacy-compat' });
    // 重启语义：同一凭据目录重新构造 Vault/Store，hasKey 仍为 false 且 v1 元数据仍可读
    const restartedVault = new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector, legacyFilePath: credentialFilePath });
    expect(restartedVault.readStatus(LEGACY_CREDENTIAL_REF)).toMatchObject({ hasKey: false, keyTail: '' });
    expect(readdirSync(join(root, 'vault-v2')).filter((name) => name.endsWith('.json'))).toEqual([]);
    const restartedStore = new CredentialStore(credentialFilePath, protector);
    expect(restartedStore.status()).toMatchObject({ hasKey: false, apiUrl: 'https://v1.test/v1', model: 'v1-model', learning: { url: 'https://learning.test/v1' } });
    await app.close();
  });

  it('清 Key 后再次保存新 Key：legacy-compat 原子晋升为独立 p-* ref（staged 轮换），v1 保持清除事实，hasKey=true 正常生效', async () => {
    const NEW_KEY = 'legacy-int-second-key-9999';
    const { app, client, credentialStore, credentialFilePath, root, protector, vault } = await fixture();
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    expect((await legacyDeleteKey(app)).statusCode).toBe(200);
    // 旧客户端重新填写新 Key：不再就地覆写共享 'legacy'，而是 staged 写独立 ref → 事务原子切换。
    // v1 清除事实不再有仲裁力（'legacy' 已退役为空；新 ref 不参与 v1 仲裁）→ 不可能被“残留清除”误删。
    const resaved = await legacyPost(app, { ...LEGACY_INPUT, apiKey: NEW_KEY });
    expect(resaved.statusCode).toBe(200);
    expect(resaved.json()).toMatchObject({ enabled: true, hasKey: true, keyTail: '9999' });
    expect(JSON.stringify(resaved.json())).not.toContain(NEW_KEY);
    const row = await client.aiProviderProfile.findUnique({ where: { id: 'legacy-compat' } });
    expect(row!.credentialRef).not.toBe(LEGACY_CREDENTIAL_REF); // 晋升为独立 p-* ref
    expect(vault.readKey(row!.credentialRef)).toBe(NEW_KEY);
    // v1 保持清除事实（apiKey 清空、元数据保留）：晋升退役不产生第二份活跃 Key。
    expect(readLegacyV1Record(protector, credentialFilePath)).toMatchObject({ apiKey: '' });
    // v2 目录只剩晋升后的当前 ref（'legacy' 已退役删除）。
    expect(readdirSync(join(root, 'vault-v2')).filter((name) => name.endsWith('.json'))).toEqual([`${row!.credentialRef}.json`]);
    const status = await get(app, '/v1/credentials');
    expect(status.json()).toMatchObject({ hasKey: true, keyTail: '9999', apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model' });
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state?.defaultProfileId).toBe('legacy-compat');
    // 删除 Key 后不复活：promoted ref 清除 + 退役 'legacy' 为空 → /v1/credentials/test 明确未配置。
    expect((await legacyDeleteKey(app)).statusCode).toBe(200);
    const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: JSON_HEADERS, payload: { apiUrl: 'https://legacy.test/v1/chat/completions', model: 'fixture-model' } });
    expect(tested.statusCode).toBe(400);
    expect(tested.json().error.message).toContain('尚未配置 API Key');
    await app.close();
  });

  it('v1 清除事实写入失败：回滚 v2，DELETE 返回 500 且 key/元数据/指针全部原状（fail-closed）', async () => {
    const { app, client, credentialStore, credentialFilePath, root, vault } = await fixture({ protector: new LegacyClearFailingProtector() });
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    const v1Before = readFileSync(credentialFilePath, 'utf8');
    const deleted = await legacyDeleteKey(app);
    expect(deleted.statusCode).toBe(500);
    expect(deleted.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    expect(JSON.stringify(deleted.json())).not.toContain(KEY);
    // v1 未被改写；v2 已回滚；key 仍可用（删除失败不等于 key 丢失）
    expect(readFileSync(credentialFilePath, 'utf8')).toBe(v1Before);
    expect(vault.readStatus(LEGACY_CREDENTIAL_REF)).toMatchObject({ hasKey: true, keyTail: '-key' });
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(KEY);
    // DB 指针补偿回删除前状态（default 非空 ⇒ key 必须存在，强不变量）
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state).toMatchObject({ defaultProfileId: 'legacy-compat', legacyCredentialsProfileId: 'legacy-compat' });
    const status = await get(app, '/v1/credentials');
    expect(status.json()).toMatchObject({ hasKey: true, keyTail: '-key', apiUrl: LEGACY_INPUT.apiUrl, model: 'fixture-model' });
    expect(readdirSync(join(root, 'vault-v2')).some((name) => name.includes('.tmp'))).toBe(false);
    await app.close();
  });

  it('v2 删除失败：v1 未被触碰，DELETE 返回 500 且一切原状（不留半清除态）', async () => {
    const { app, client, credentialStore, credentialFilePath, root, vault } = await fixture({
      patchVault: (target) => {
        (target as unknown as { deleteV2FileSync: (ref: string) => void }).deleteV2FileSync = () => {
          throw new Error('injected v2 unlink failure');
        };
      },
    });
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    const v1Before = readFileSync(credentialFilePath, 'utf8');
    const deleted = await legacyDeleteKey(app);
    expect(deleted.statusCode).toBe(500);
    expect(JSON.stringify(deleted.json())).not.toContain(KEY);
    expect(readFileSync(credentialFilePath, 'utf8')).toBe(v1Before);
    expect(readLegacyV1Record(new TestProtector(), credentialFilePath).apiKey).toBe(KEY);
    expect(readdirSync(join(root, 'vault-v2'))).toEqual(['legacy.json']);
    expect(vault.readStatus(LEGACY_CREDENTIAL_REF)).toMatchObject({ hasKey: true, keyTail: '-key' });
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state).toMatchObject({ defaultProfileId: 'legacy-compat' });
    await app.close();
  });

  it('v1 凭据文件不可读：拒绝清除（fail-closed），不删 v2 也不改写 v1', async () => {
    const { app, client, credentialStore, credentialFilePath, root, vault } = await fixture();
    await credentialStore.save({ enabled: true, apiUrl: 'https://v1.test/v1', model: 'v1-model', apiKey: KEY });
    await legacyPost(app, { ...LEGACY_INPUT, apiKey: KEY });
    writeFileSync(credentialFilePath, 'not-json-at-all', 'utf8');
    const deleted = await legacyDeleteKey(app);
    expect(deleted.statusCode).toBe(500);
    // 无法持久化“清除事实”时不删 v2：v1 之后恢复可读也不会让已删 key 复活
    expect(readFileSync(credentialFilePath, 'utf8')).toBe('not-json-at-all');
    expect(readdirSync(join(root, 'vault-v2'))).toEqual(['legacy.json']);
    expect(vault.readStatus(LEGACY_CREDENTIAL_REF)).toMatchObject({ hasKey: true, keyTail: '-key' });
    const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state).toMatchObject({ defaultProfileId: 'legacy-compat', legacyCredentialsProfileId: 'legacy-compat' });
    await app.close();
  });
});
