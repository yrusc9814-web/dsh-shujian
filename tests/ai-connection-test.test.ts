import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore, type CredentialProtector } from '../backend/src/modules/credentials/store.js';
import { CredentialVaultV2 } from '../backend/src/modules/credentials/vault.js';
import { joinApiEndpoint } from '../backend/src/modules/credentials/endpoint.js';
import { probeModelsConnectivity, type ConnectionProbe, type ConnectionProbeCode, type ConnectionProbeInput, type GenerationProbe, type GenerationProbeInput } from '../backend/src/modules/credentials/connection-probe.js';
import { AiProviderProfileService, type ProfileKeyVault } from '../backend/src/modules/ai-profiles/service.js';
import { aiProfileRoutes } from '../backend/src/modules/ai-profiles/routes.js';
import { buildApp } from '../backend/src/app.js';
import errorHandler from '../backend/src/plugins/error-handler.js';

/**
 * B-1「测试连接」专项测试（统一 POST /v1/ai/provider-profiles/connection-test + 共享 probe 模块）。
 *
 * 覆盖：
 * - 场景 A 未保存配置：apiUrl/apiKey(/apiType) 直接测试；不创建 Profile、不写 Vault、不写 Catalog。
 * - 场景 B 已有 Profile：仅 profileId → saved URL/type/Vault key。
 * - 场景 C 已有 Profile + 临时 override：URL/apiType/Key override 仅本次生效，成败都不持久化。
 * - 零副作用：defaultProfileId / catalogFetchedAt / catalogStale / models 行在成败两种结果下
 *   全部保持原样（DB 行逐字段 deep-equal）。
 * - 错误分类：真实 probeModelsConnectivity + controlled fetch（401/403 → AUTH_FAILED、
 *   AbortError → TIMEOUT、fetch 抛错 → UNREACHABLE、其他非 2xx → UPSTREAM_ERROR、
 *   2xx 非 OpenAI 形状 → PROBE_FAILED）。
 * - Secret 边界：Key 不进 response / error / console.log；上游 body 不透传。
 * - legacy /v1/credentials/test 回归：抽共享模块后成功/失败响应形状逐字段不变。
 *
 * 隔离：临时 SQLite（prisma migrate deploy）+ 内存 fake vault + 注入 fake probe / controlled
 * fetch；不访问正式 workbench.sqlite、正式 DPAPI 凭据、真实上游。
 */

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const ORIGIN = 'http://127.0.0.1:4274';
const JSON_HEADERS = { origin: ORIGIN, 'content-type': 'application/json' };
const KEY = 'connection-test-secret-key-AAAA';
const OVERRIDE_KEY = 'connection-test-override-key-BBBB';

const roots: string[] = [];
const clients: PrismaClient[] = [];

class MemoryVault implements ProfileKeyVault {
  readonly keys = new Map<string, string>();

  readKey(credentialRef: string): string {
    return this.keys.get(credentialRef) ?? '';
  }

  readStatus(credentialRef: string): { hasKey: boolean; keyTail: string; updatedAt: string | null } {
    const key = this.keys.get(credentialRef) ?? '';
    return { hasKey: !!key, keyTail: key.slice(-4), updatedAt: key ? 'fixture' : null };
  }

  async writeKey(credentialRef: string, apiKey: string): Promise<{ hasKey: boolean; keyTail: string; updatedAt: string | null }> {
    this.keys.set(credentialRef, apiKey);
    return this.readStatus(credentialRef);
  }

  async deleteKey(credentialRef: string): Promise<{ hasKey: boolean; keyTail: string; updatedAt: string | null }> {
    this.keys.delete(credentialRef);
    return { hasKey: false, keyTail: '', updatedAt: null };
  }
}

/** 注入式 fake probe：记录每次调用并返回可切换的固定结果；绝不发真实网络请求。 */
function makeFakeProbe(result: { ok: boolean; code: ConnectionProbeCode; message: string } = { ok: true, code: 'CONNECTED', message: '连接成功' }) {
  const calls: ConnectionProbeInput[] = [];
  const probe: ConnectionProbe = async (input) => {
    calls.push({ ...input });
    return { ...result };
  };
  return { probe, calls };
}

async function makeFixture(options: { probe?: ConnectionProbe; generationProbe?: GenerationProbe; fetcher?: (input: { apiUrl: string; apiKey: string }) => Promise<string[]> } = {}) {
  const root = join(tmpdir(), `sheep-conn-test-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const databaseUrl = `file:${join(root, 'conn-test.sqlite').replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy', '--schema', join(process.cwd(), 'prisma', 'schema.prisma')], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'pipe',
  });
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  clients.push(prisma);
  const vault = new MemoryVault();
  const service = new AiProviderProfileService({ prisma, vault, connectionProbe: options.probe, generationProbe: options.generationProbe, fetcher: options.fetcher });
  return { prisma, vault, service };
}

async function makeRouteApp(service: AiProviderProfileService) {
  const app = Fastify({ logger: false });
  app.register(errorHandler);
  app.register(async (instance) => aiProfileRoutes(instance, service, [ORIGIN]));
  await app.ready();
  return app;
}

async function readyProfile(fixture: Awaited<ReturnType<typeof makeFixture>>, overrides: { apiUrl?: string; apiType?: 'chat-completions' | 'responses'; model?: string | null; key?: string; name?: string } = {}) {
  const profile = await fixture.service.createProfile({
    name: overrides.name ?? '主力',
    apiUrl: overrides.apiUrl ?? 'https://saved.test/v1',
    apiType: overrides.apiType ?? 'chat-completions',
    defaultModel: overrides.model === undefined ? null : overrides.model,
  });
  if (overrides.key !== undefined) await fixture.service.setProfileKey(profile.id, overrides.key);
  return profile;
}

const post = (app: Awaited<ReturnType<typeof makeRouteApp>>, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/v1/ai/provider-profiles/connection-test', headers: JSON_HEADERS, payload });

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('connection-test — 场景 A：未保存配置（无 Profile / 无 Vault 写入）', () => {
  it('apiUrl+apiType+apiKey 直接测试成功：probe 收到有效配置，响应只含 ok/code/message', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const app = await makeRouteApp(fixture.service);
    const response = await post(app, { apiUrl: 'https://unsaved.test/v1', apiType: 'responses', apiKey: KEY });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, code: 'CONNECTED', message: '连接成功' });
    expect(calls).toEqual([{ apiUrl: 'https://unsaved.test/v1', apiKey: KEY, apiType: 'responses' }]);
    await app.close();
  });

  it('apiType 缺省 → 与 legacy 同口径默认 chat-completions', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const app = await makeRouteApp(fixture.service);
    const response = await post(app, { apiUrl: 'https://unsaved.test/v1', apiKey: KEY });
    expect(response.statusCode).toBe(200);
    expect(calls[0]?.apiType).toBe('chat-completions');
    await app.close();
  });

  it('未保存测试零副作用：不创建 Profile、不写 Vault、不改 Catalog/State（device 行仅 migration seed）', async () => {
    const { probe } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const app = await makeRouteApp(fixture.service);
    const response = await post(app, { apiUrl: 'https://unsaved.test/v1', apiKey: KEY });
    expect(response.json()).toMatchObject({ ok: true });
    expect(await fixture.prisma.aiProviderProfile.count()).toBe(0);
    expect(await fixture.prisma.aiProviderModel.count()).toBe(0);
    // device 状态行由 migration seed 预建（两个指针均为 null）：测试后必须原样未被改动。
    expect(await fixture.prisma.aiProviderState.count()).toBe(1);
    const state = await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state?.defaultProfileId).toBeNull();
    expect(state?.legacyCredentialsProfileId).toBeNull();
    expect(fixture.vault.keys.size).toBe(0);
    await app.close();
  });

  it('输入校验：缺 apiUrl / 缺 apiKey → 400；非法 apiType / 未知字段 → 400；probe 不被调用', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const app = await makeRouteApp(fixture.service);
    const missingUrl = await post(app, { apiKey: KEY });
    expect(missingUrl.statusCode).toBe(400);
    expect(missingUrl.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '请先填写 API 地址' } });
    const missingKey = await post(app, { apiUrl: 'https://unsaved.test/v1' });
    expect(missingKey.statusCode).toBe(400);
    expect(missingKey.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '请先填写 API Key' } });
    const badType = await post(app, { apiUrl: 'https://unsaved.test/v1', apiKey: KEY, apiType: 'messages' });
    expect(badType.statusCode).toBe(400);
    expect(badType.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    const unknownField = await post(app, { apiUrl: 'https://unsaved.test/v1', apiKey: KEY, credentialRef: 'p-x' });
    expect(unknownField.statusCode).toBe(400);
    expect(unknownField.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(calls).toEqual([]);
    await app.close();
  });
});

describe('connection-test — 场景 B：已有 Profile 用已保存配置', () => {
  it('仅 profileId：probe 使用 saved apiUrl/apiType/Vault key；Profile/DB 行保持原样', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const profile = await readyProfile(fixture, { apiUrl: 'https://saved.test/v1', apiType: 'responses', key: KEY, model: 'saved-model' });
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const app = await makeRouteApp(fixture.service);
    const response = await post(app, { profileId: profile.id });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, code: 'CONNECTED', message: '连接成功' });
    expect(calls).toEqual([{ apiUrl: 'https://saved.test/v1', apiKey: KEY, apiType: 'responses' }]);
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(before);
    await app.close();
  });

  it('profileId 不存在 → 404，probe 不被调用；Profile 无 Key 且无 override → 400 不发上游', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const noKeyProfile = await readyProfile(fixture);
    const app = await makeRouteApp(fixture.service);
    const missing = await post(app, { profileId: 'no-such-profile' });
    expect(missing.statusCode).toBe(404);
    const noKey = await post(app, { profileId: noKeyProfile.id });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '该 Profile 尚未配置 API Key，无法测试连接' } });
    expect(calls).toEqual([]);
    await app.close();
  });
});

describe('connection-test — 场景 C：临时 override 只影响本次，绝不持久化', () => {
  it('override apiUrl：probe 用新 URL；Profile 行逐字段不变', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const profile = await readyProfile(fixture, { apiUrl: 'https://saved.test/v1', key: KEY });
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const app = await makeRouteApp(fixture.service);
    const response = await post(app, { profileId: profile.id, apiUrl: 'https://edited.test/v1' });
    expect(response.json()).toMatchObject({ ok: true });
    expect(calls).toEqual([{ apiUrl: 'https://edited.test/v1', apiKey: KEY, apiType: 'chat-completions' }]);
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(before);
    await app.close();
  });

  it('override apiType：probe 用新类型；Profile 行逐字段不变', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const profile = await readyProfile(fixture, { apiType: 'chat-completions', key: KEY });
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const app = await makeRouteApp(fixture.service);
    const response = await post(app, { profileId: profile.id, apiType: 'responses' });
    expect(response.json()).toMatchObject({ ok: true });
    expect(calls[0]?.apiType).toBe('responses');
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(before);
    await app.close();
  });

  it('override apiKey：probe 用临时 Key；Vault 已存 Key 与 Profile 行不变', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const profile = await readyProfile(fixture, { key: KEY });
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const app = await makeRouteApp(fixture.service);
    const response = await post(app, { profileId: profile.id, apiKey: OVERRIDE_KEY });
    expect(response.json()).toMatchObject({ ok: true });
    expect(calls[0]?.apiKey).toBe(OVERRIDE_KEY);
    expect(fixture.vault.keys.get(before?.credentialRef ?? '')).toBe(KEY);
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(before);
    await app.close();
  });

  it('三 override 组合与失败结果同样零持久化；空白字符串 override 回退已保存值', async () => {
    const { probe, calls } = makeFakeProbe({ ok: false, code: 'UPSTREAM_ERROR', message: '连接失败（HTTP 500）' });
    const fixture = await makeFixture({ probe });
    const profile = await readyProfile(fixture, { apiUrl: 'https://saved.test/v1', apiType: 'responses', key: KEY });
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const app = await makeRouteApp(fixture.service);
    const failed = await post(app, { profileId: profile.id, apiUrl: 'https://edited.test/v1', apiType: 'chat-completions', apiKey: OVERRIDE_KEY });
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toEqual({ ok: false, code: 'UPSTREAM_ERROR', message: '连接失败（HTTP 500）' });
    expect(calls).toEqual([{ apiUrl: 'https://edited.test/v1', apiKey: OVERRIDE_KEY, apiType: 'chat-completions' }]);
    expect(fixture.vault.keys.get(before?.credentialRef ?? '')).toBe(KEY);
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(before);

    const blank = await post(app, { profileId: profile.id, apiUrl: '   ', apiKey: '' });
    expect(blank.json()).toMatchObject({ ok: false });
    expect(calls[1]).toEqual({ apiUrl: 'https://saved.test/v1', apiKey: KEY, apiType: 'responses' });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(before);
    await app.close();
  });
});

describe('connection-test — default 指针与 Model Catalog 零副作用', () => {
  it('测试成功/失败都不修改 defaultProfileId 与 Profile/State 行', async () => {
    const okProbe = makeFakeProbe({ ok: true, code: 'CONNECTED', message: '连接成功' });
    const failProbe = makeFakeProbe({ ok: false, code: 'AUTH_FAILED', message: '鉴权失败（HTTP 401），请检查 API Key 是否正确' });
    const fixture = await makeFixture({ probe: okProbe.probe, fetcher: async () => ['m1', 'm2'] });
    const profile = await readyProfile(fixture, { key: KEY, model: 'saved-model' });
    await fixture.service.refreshProfileModels(profile.id);
    await fixture.service.setDefaultProfile(profile.id);
    const beforeProfile = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const beforeState = await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(beforeState?.defaultProfileId).toBe(profile.id);

    const successApp = await makeRouteApp(fixture.service);
    expect((await post(successApp, { profileId: profile.id })).json()).toMatchObject({ ok: true });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(beforeProfile);
    expect(await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } })).toEqual(beforeState);
    await successApp.close();

    const failFixtureService = new AiProviderProfileService({ prisma: fixture.prisma, vault: fixture.vault, connectionProbe: failProbe.probe });
    const failApp = await makeRouteApp(failFixtureService);
    expect((await post(failApp, { profileId: profile.id })).json()).toMatchObject({ ok: false, code: 'AUTH_FAILED' });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(beforeProfile);
    expect(await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } })).toEqual(beforeState);
    await failApp.close();
  });

  it('测试成功/失败都不修改 catalogFetchedAt/catalogStale 与 models 行（不把测试变成 refresh）', async () => {
    const okProbe = makeFakeProbe();
    const failProbe = makeFakeProbe({ ok: false, code: 'TIMEOUT', message: '请求超时' });
    const fixture = await makeFixture({ probe: okProbe.probe, fetcher: async () => ['m1', 'm2'] });
    const profile = await readyProfile(fixture, { key: KEY, model: 'saved-model' });
    await fixture.service.refreshProfileModels(profile.id);
    const beforeProfile = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const beforeModels = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } });
    expect(beforeProfile?.catalogFetchedAt).not.toBeNull();
    expect(beforeProfile?.catalogStale).toBe(false);
    expect(beforeModels).toHaveLength(2);

    const successApp = await makeRouteApp(fixture.service);
    expect((await post(successApp, { profileId: profile.id })).json()).toMatchObject({ ok: true });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(beforeProfile);
    expect(await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } })).toEqual(beforeModels);
    await successApp.close();

    const failService = new AiProviderProfileService({ prisma: fixture.prisma, vault: fixture.vault, connectionProbe: failProbe.probe });
    const failApp = await makeRouteApp(failService);
    expect((await post(failApp, { profileId: profile.id })).json()).toMatchObject({ ok: false, code: 'TIMEOUT' });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(beforeProfile);
    expect(await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } })).toEqual(beforeModels);
    await failApp.close();
  });
});

describe('probeModelsConnectivity — 错误分类与 Secret 边界（controlled fetch）', () => {
  const stubFetch = (impl: (input: unknown, init?: RequestInit) => Promise<Response>) => {
    const seen: { url: string; method: string; authorization: string }[] = [];
    const fetchFn = async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), method: String(init?.method ?? 'GET'), authorization: new Headers(init?.headers).get('authorization') ?? '' });
      return impl(input, init);
    };
    vi.stubGlobal('fetch', vi.fn(fetchFn));
    return seen;
  };

  it('2xx + OpenAI 模型列表形状 → CONNECTED；GET joined /models + Bearer key', async () => {
    const seen = stubFetch(async () => new Response(JSON.stringify({ object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await probeModelsConnectivity({ apiUrl: 'https://x.test/v1', apiKey: KEY, apiType: 'chat-completions' });
    expect(result).toEqual({ ok: true, code: 'CONNECTED', message: '连接成功' });
    expect(seen).toEqual([{ url: joinApiEndpoint('https://x.test/v1', 'models'), method: 'GET', authorization: `Bearer ${KEY}` }]);
  });

  it('401/403 → AUTH_FAILED；message 不含 Key', async () => {
    stubFetch(async () => new Response(JSON.stringify({ error: { message: `bad key ${KEY}` } }), { status: 401 }));
    for (const status of [401, 403]) {
      stubFetch(async () => new Response('{}', { status }));
      const result = await probeModelsConnectivity({ apiUrl: 'https://x.test/v1', apiKey: KEY, apiType: 'responses' });
      expect(result).toEqual({ ok: false, code: 'AUTH_FAILED', message: `鉴权失败（HTTP ${status}），请检查 API Key 是否正确` });
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
  });

  it('AbortError → TIMEOUT；fetch 抛网络错误 → UNREACHABLE；其他非 2xx → UPSTREAM_ERROR', async () => {
    stubFetch(async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }); });
    expect(await probeModelsConnectivity({ apiUrl: 'https://x.test/v1', apiKey: KEY, apiType: 'chat-completions' })).toEqual({ ok: false, code: 'TIMEOUT', message: '请求超时' });
    stubFetch(async () => { throw new TypeError('fetch failed'); });
    expect(await probeModelsConnectivity({ apiUrl: 'https://x.test/v1', apiKey: KEY, apiType: 'chat-completions' })).toEqual({ ok: false, code: 'UNREACHABLE', message: '无法连接模型服务，请检查 API 地址与网络' });
    stubFetch(async () => new Response('{"detail":"upstream exploded"}', { status: 502 }));
    expect(await probeModelsConnectivity({ apiUrl: 'https://x.test/v1', apiKey: KEY, apiType: 'chat-completions' })).toEqual({ ok: false, code: 'UPSTREAM_ERROR', message: '连接失败（HTTP 502）' });
  });

  it('2xx 但非 OpenAI 模型列表形状（含非 JSON）→ PROBE_FAILED；上游 body 不透传', async () => {
    const upstreamSecret = 'upstream-internal-secret-MARKER';
    stubFetch(async () => new Response(JSON.stringify({ detail: upstreamSecret }), { status: 200 }));
    const wrongShape = await probeModelsConnectivity({ apiUrl: 'https://x.test/v1', apiKey: KEY, apiType: 'chat-completions' });
    expect(wrongShape).toEqual({ ok: false, code: 'PROBE_FAILED', message: '响应格式不是 OpenAI 兼容模型列表，请检查 API 地址' });
    expect(JSON.stringify(wrongShape)).not.toContain(upstreamSecret);
    stubFetch(async () => new Response('<html>not json</html>', { status: 200 }));
    expect(await probeModelsConnectivity({ apiUrl: 'https://x.test/v1', apiKey: KEY, apiType: 'chat-completions' })).toMatchObject({ ok: false, code: 'PROBE_FAILED' });
  });
});

describe('connection-test — Secret 边界（route 级：response / error / log）', () => {
  it('Key 不出现在成功/失败 response、error envelope 与 console.log 中', async () => {
    const { probe } = makeFakeProbe({ ok: false, code: 'UPSTREAM_ERROR', message: '连接失败（HTTP 500）' });
    const fixture = await makeFixture({ probe });
    const profile = await readyProfile(fixture, { key: KEY });
    const logSpy = vi.spyOn(console, 'log');
    const app = await makeRouteApp(fixture.service);
    const failed = await post(app, { profileId: profile.id });
    expect(failed.statusCode).toBe(200);
    expect(Object.keys(failed.json()).sort()).toEqual(['code', 'message', 'ok']);
    const missingProfile = await post(app, { profileId: 'no-such-profile', apiKey: OVERRIDE_KEY });
    expect(missingProfile.statusCode).toBe(404);
    const succeeded = await post(app, { profileId: profile.id });
    expect(succeeded.json()).toMatchObject({ ok: false });
    const serialized = JSON.stringify([failed.json(), missingProfile.json(), succeeded.json()]);
    expect(serialized).not.toContain(KEY);
    expect(serialized).not.toContain(OVERRIDE_KEY);
    const logs = logSpy.mock.calls.map((call) => call.map((item) => String(item)).join(' ')).join('\n');
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain(OVERRIDE_KEY);
    await app.close();
  });
});

describe('connection-test — Anthropic Messages wire 拒绝（与 legacy 同口径 422）', () => {
  it('未保存与已有 Profile 场景均 422 且不发起上游请求', async () => {
    const { probe, calls } = makeFakeProbe();
    const fixture = await makeFixture({ probe });
    const profile = await readyProfile(fixture, { key: KEY });
    const app = await makeRouteApp(fixture.service);
    const unsaved = await post(app, { apiUrl: 'https://api.anthropic.com/v1/messages', apiKey: KEY });
    expect(unsaved.statusCode).toBe(422);
    const existing = await post(app, { profileId: profile.id, apiUrl: 'https://api.anthropic.com/v1/messages' });
    expect(existing.statusCode).toBe(422);
    expect(calls).toEqual([]);
    await app.close();
  });
});

describe('generation-test — 保存前深验证（与 connection-test 同解析合同 + 必填 model）', () => {
  const postGen = (app: Awaited<ReturnType<typeof makeRouteApp>>, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/v1/ai/provider-profiles/generation-test', headers: JSON_HEADERS, payload });

  function makeFakeGenerationProbe(result: { ok: boolean; code: 'CONNECTED' | 'PROBE_FAILED' | 'AUTH_FAILED'; message: string } = { ok: true, code: 'CONNECTED', message: '连接成功' }) {
    const calls: GenerationProbeInput[] = [];
    const probe: GenerationProbe = async (input) => {
      calls.push({ ...input });
      return { ...result };
    };
    return { probe, calls };
  }

  it('未保存配置：apiUrl+apiKey+model 真实生成探测；响应只含 ok/code/message（httpStatus/wire 不外传）', async () => {
    const { probe, calls } = makeFakeGenerationProbe();
    const fixture = await makeFixture({ generationProbe: probe });
    const app = await makeRouteApp(fixture.service);
    const response = await postGen(app, { apiUrl: 'https://unsaved.test/v1', apiType: 'responses', apiKey: KEY, model: 'gen-model' });
    expect(response.statusCode).toBe(200);
    expect(Object.keys(response.json()).sort()).toEqual(['code', 'message', 'ok']);
    expect(response.json()).toEqual({ ok: true, code: 'CONNECTED', message: '连接成功' });
    expect(calls).toEqual([{ apiUrl: 'https://unsaved.test/v1', apiKey: KEY, apiType: 'responses', model: 'gen-model' }]);
    await app.close();
  });

  it('已有 Profile：仅 profileId+model → saved URL/type/Vault Key 只在服务端解析', async () => {
    const { probe, calls } = makeFakeGenerationProbe();
    const fixture = await makeFixture({ generationProbe: probe });
    const profile = await readyProfile(fixture, { apiUrl: 'https://saved.test/v1', apiType: 'responses', key: KEY, model: 'saved-model' });
    const app = await makeRouteApp(fixture.service);
    const response = await postGen(app, { profileId: profile.id, model: 'gen-model' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true });
    expect(calls).toEqual([{ apiUrl: 'https://saved.test/v1', apiKey: KEY, apiType: 'responses', model: 'gen-model' }]);
    await app.close();
  });

  it('override 子集（URL/协议/Key）仅本次生效；失败结果同样零持久化', async () => {
    const { probe, calls } = makeFakeGenerationProbe({ ok: false, code: 'PROBE_FAILED', message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址' });
    const fixture = await makeFixture({ generationProbe: probe });
    const profile = await readyProfile(fixture, { apiUrl: 'https://saved.test/v1', apiType: 'responses', key: KEY, model: 'saved-model' });
    const before = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const app = await makeRouteApp(fixture.service);
    const failed = await postGen(app, { profileId: profile.id, apiUrl: 'https://edited.test/v1', apiType: 'chat-completions', apiKey: OVERRIDE_KEY, model: 'gen-model' });
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toEqual({ ok: false, code: 'PROBE_FAILED', message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址' });
    expect(calls).toEqual([{ apiUrl: 'https://edited.test/v1', apiKey: OVERRIDE_KEY, apiType: 'chat-completions', model: 'gen-model' }]);
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(before);
    expect(fixture.vault.keys.get(before?.credentialRef ?? '')).toBe(KEY);
    await app.close();
  });

  it('缺 model / 未知字段 → 400 VALIDATION_ERROR；Profile 无 Key → 400；不存在 → 404；均不发上游', async () => {
    const { probe, calls } = makeFakeGenerationProbe();
    const fixture = await makeFixture({ generationProbe: probe });
    const noKeyProfile = await readyProfile(fixture);
    const app = await makeRouteApp(fixture.service);
    const missingModel = await postGen(app, { apiUrl: 'https://unsaved.test/v1', apiKey: KEY });
    expect(missingModel.statusCode).toBe(400);
    expect(missingModel.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    const unknownField = await postGen(app, { apiUrl: 'https://unsaved.test/v1', apiKey: KEY, model: 'm', credentialRef: 'p-x' });
    expect(unknownField.statusCode).toBe(400);
    const noKey = await postGen(app, { profileId: noKeyProfile.id, model: 'm' });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '该 Profile 尚未配置 API Key，无法验证调用' } });
    const missingProfile = await postGen(app, { profileId: 'no-such-profile', model: 'm' });
    expect(missingProfile.statusCode).toBe(404);
    expect(calls).toEqual([]);
    await app.close();
  });

  it('深验证零持久化：default 指针、catalog、Profile/State 行在成败两种结果下逐字段不变', async () => {
    const okProbe = makeFakeGenerationProbe();
    const failProbe = makeFakeGenerationProbe({ ok: false, code: 'PROBE_FAILED', message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址' });
    const fixture = await makeFixture({ generationProbe: okProbe.probe, fetcher: async () => ['m1', 'm2'] });
    const profile = await readyProfile(fixture, { key: KEY, model: 'saved-model' });
    await fixture.service.refreshProfileModels(profile.id);
    await fixture.service.setDefaultProfile(profile.id);
    const beforeProfile = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const beforeState = await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } });
    const beforeModels = await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } });
    expect(beforeState?.defaultProfileId).toBe(profile.id);

    const okApp = await makeRouteApp(fixture.service);
    expect((await postGen(okApp, { profileId: profile.id, model: 'gen-model' })).json()).toMatchObject({ ok: true });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(beforeProfile);
    expect(await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } })).toEqual(beforeState);
    expect(await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } })).toEqual(beforeModels);
    await okApp.close();

    const failService = new AiProviderProfileService({ prisma: fixture.prisma, vault: fixture.vault, generationProbe: failProbe.probe, fetcher: async () => ['m1', 'm2'] });
    const failApp = await makeRouteApp(failService);
    expect((await postGen(failApp, { profileId: profile.id, model: 'gen-model' })).json()).toMatchObject({ ok: false, code: 'PROBE_FAILED' });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(beforeProfile);
    expect(await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } })).toEqual(beforeState);
    expect(await fixture.prisma.aiProviderModel.findMany({ where: { profileId: profile.id }, orderBy: { position: 'asc' } })).toEqual(beforeModels);
    await failApp.close();
  });

  it('Secret 边界：Key 不出现在 response 与 console.log；Anthropic wire 422 不发上游', async () => {
    const { probe } = makeFakeGenerationProbe({ ok: false, code: 'PROBE_FAILED', message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址' });
    const fixture = await makeFixture({ generationProbe: probe });
    const profile = await readyProfile(fixture, { key: KEY });
    const logSpy = vi.spyOn(console, 'log');
    const app = await makeRouteApp(fixture.service);
    const failed = await postGen(app, { profileId: profile.id, model: 'gen-model' });
    expect(failed.statusCode).toBe(200);
    const anthropic = await postGen(app, { profileId: profile.id, model: 'gen-model', apiUrl: 'https://api.anthropic.com/v1/messages' });
    expect(anthropic.statusCode).toBe(422);
    const serialized = JSON.stringify(failed.json()) + JSON.stringify(anthropic.json());
    expect(serialized).not.toContain(KEY);
    const logs = logSpy.mock.calls.map((call) => call.map((item) => String(item)).join(' ')).join('\n');
    expect(logs).not.toContain(KEY);
    await app.close();
  });
});

describe('models-preview — 编辑 override 的纯读模型预览（零持久化）', () => {
  const postPreview = (app: Awaited<ReturnType<typeof makeRouteApp>>, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/v1/ai/provider-profiles/models-preview', headers: JSON_HEADERS, payload });

  it('profileId + apiUrl override：catalog fetcher 收到 override URL + saved Key；响应 {models:[{modelId}]}', async () => {
    const seen: { apiUrl: string; apiKey: string }[] = [];
    const fixture = await makeFixture({ fetcher: async (input) => { seen.push({ ...input }); return ['m1', 'm2']; } });
    const profile = await readyProfile(fixture, { apiUrl: 'https://saved.test/v1', key: KEY });
    const app = await makeRouteApp(fixture.service);
    const response = await postPreview(app, { profileId: profile.id, apiUrl: 'https://edited.test/v1' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ models: [{ modelId: 'm1' }, { modelId: 'm2' }] });
    expect(seen).toEqual([{ apiUrl: 'https://edited.test/v1', apiKey: KEY }]);
    await app.close();
  });

  it('未保存配置：apiUrl+apiKey 直接预览；apiType 缺省校验通过', async () => {
    const seen: { apiUrl: string; apiKey: string }[] = [];
    const fixture = await makeFixture({ fetcher: async (input) => { seen.push({ ...input }); return ['solo']; } });
    const app = await makeRouteApp(fixture.service);
    const response = await postPreview(app, { apiUrl: 'https://unsaved.test/v1', apiKey: OVERRIDE_KEY });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ models: [{ modelId: 'solo' }] });
    expect(seen).toEqual([{ apiUrl: 'https://unsaved.test/v1', apiKey: OVERRIDE_KEY }]);
    await app.close();
  });

  it('零持久化：不写 AiProviderModel / catalogFetchedAt / catalogStale / Profile / State / Vault', async () => {
    const fixture = await makeFixture({ fetcher: async () => ['m1', 'm2'] });
    const profile = await readyProfile(fixture, { key: KEY, model: 'saved-model' });
    const beforeProfile = await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } });
    const beforeState = await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } });
    const app = await makeRouteApp(fixture.service);
    const response = await postPreview(app, { profileId: profile.id, apiUrl: 'https://edited.test/v1' });
    expect(response.json()).toEqual({ models: [{ modelId: 'm1' }, { modelId: 'm2' }] });
    expect(await fixture.prisma.aiProviderProfile.findUnique({ where: { id: profile.id } })).toEqual(beforeProfile);
    expect(await fixture.prisma.aiProviderState.findUnique({ where: { id: 'device' } })).toEqual(beforeState);
    expect(await fixture.prisma.aiProviderModel.count({ where: { profileId: profile.id } })).toBe(0);
    expect(fixture.vault.keys.get(beforeProfile?.credentialRef ?? '')).toBe(KEY);
    await app.close();
  });

  it('fetcher 失败 → 502 透出用户级 message；model 字段被 strict 拒绝；Profile 不存在 → 404', async () => {
    const fixture = await makeFixture({ fetcher: async () => { throw new Error('无法连接模型服务，请检查 API 地址与网络'); } });
    const app = await makeRouteApp(fixture.service);
    const failed = await postPreview(app, { apiUrl: 'https://unsaved.test/v1', apiKey: OVERRIDE_KEY });
    expect(failed.statusCode).toBe(502);
    expect(failed.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '无法连接模型服务，请检查 API 地址与网络' } });
    const withModel = await postPreview(app, { apiUrl: 'https://unsaved.test/v1', apiKey: OVERRIDE_KEY, model: 'm' });
    expect(withModel.statusCode).toBe(400);
    const missing = await postPreview(app, { profileId: 'no-such-profile' });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });
});

describe('legacy /v1/credentials/test 回归（抽共享 probe 后行为不变）', () => {
  class TestProtector implements CredentialProtector {
    protect(plaintext: string): string {
      return Buffer.from(plaintext, 'utf8').toString('base64url');
    }

    unprotect(ciphertext: string): string {
      return Buffer.from(ciphertext, 'base64url').toString('utf8');
    }
  }

  async function makeLegacyFixture() {
    const root = join(tmpdir(), `sheep-conn-legacy-${randomUUID()}`);
    mkdirSync(root, { recursive: true });
    roots.push(root);
    const databaseUrl = `file:${join(root, 'legacy.sqlite').replaceAll('\\', '/')}`;
    execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy', '--schema', join(process.cwd(), 'prisma', 'schema.prisma')], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });
    const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    clients.push(prisma);
    const credentialStore = new CredentialStore(join(root, 'ai-config.json'), new TestProtector());
    const vault = new CredentialVaultV2({ directory: join(root, 'vault-v2'), protector: new TestProtector(), legacyFilePath: join(root, 'ai-config.json') });
    const service = new AiProviderProfileService({ prisma, vault });
    const app = buildApp({ prismaClient: prisma, credentialStore, aiProfileService: service });
    return { app, service };
  }

  it('成功路径保持旧响应形状 { ok, message }（chat-completions 真实 1-token probe）', async () => {
    const { app } = await makeLegacyFixture();
    const seen: { url: string; authorization: string; body: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') ?? '', body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    try {
      const response = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: JSON_HEADERS, payload: { apiUrl: 'https://legacy.test/v1', model: 'legacy-model', apiKey: 'legacy-temp-key' } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, message: '连接成功' });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toBe(joinApiEndpoint('https://legacy.test/v1', 'chat-completions'));
      expect(seen[0]?.authorization).toBe('Bearer legacy-temp-key');
      expect(seen[0]?.body).toContain('"model":"legacy-model"');
    } finally {
      await app.close();
    }
  });

  it('失败路径保持旧响应形状：401 → { ok:false, message:"连接失败（HTTP 401）" }；无 Key → 400', async () => {
    const { app } = await makeLegacyFixture();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    try {
      const unauthorized = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: JSON_HEADERS, payload: { apiUrl: 'https://legacy.test/v1', model: 'legacy-model', apiKey: 'legacy-temp-key' } });
      expect(unauthorized.statusCode).toBe(200);
      expect(unauthorized.json()).toEqual({ ok: false, message: '连接失败（HTTP 401）' });
      const noKey = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: JSON_HEADERS, payload: { apiUrl: 'https://legacy.test/v1', model: 'legacy-model' } });
      expect(noKey.statusCode).toBe(400);
      expect(noKey.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '尚未配置 API Key' } });
    } finally {
      await app.close();
    }
  });

  it('responses apiType 走 probeResponses：形状校验成功 → { ok:true, message:"连接成功" }', async () => {
    const { app } = await makeLegacyFixture();
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      seen.push(String(input));
      return new Response(JSON.stringify({ id: 'resp_1', status: 'completed', output: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    try {
      const response = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: JSON_HEADERS, payload: { apiUrl: 'https://legacy.test/v1', model: 'legacy-model', apiType: 'responses', apiKey: 'legacy-temp-key' } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ ok: true, message: '连接成功' });
      expect(seen[0]).toBe(joinApiEndpoint('https://legacy.test/v1', 'responses'));
    } finally {
      await app.close();
    }
  });
});
