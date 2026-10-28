import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { WindowsCurrentUserDpapiProtector, type CredentialProtector } from '../backend/src/modules/credentials/dpapi.js';
import { CredentialStore, detectProtocolFromUrl } from '../backend/src/modules/credentials/store.js';
import { isAnthropicMessagesEndpoint, joinApiEndpoint } from '../backend/src/modules/credentials/endpoint.js';

const roots: string[] = [];
const firstKey = 'fixture-secret-key';
const secondKey = 'fixture-replacement-key';

class TestProtector implements CredentialProtector {
  protect(plaintext: string) {
    return Buffer.from(plaintext, 'utf8').toString('base64url');
  }

  unprotect(ciphertext: string) {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

class FailingProtector implements CredentialProtector {
  protect() {
    throw new Error('unavailable');
  }

  unprotect() {
    throw new Error('unavailable');
  }
}

function createRoot() {
  const root = join(tmpdir(), `sheep-credentials-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}

function createStore(root: string, protector: CredentialProtector = new TestProtector()) {
  return new CredentialStore(join(root, 'ai-config.json'), protector);
}

function fixtureInput(apiKey = firstKey) {
  return { enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture', apiKey };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('local credential API', () => {
  it('persists status without returning the full key and supports deletion', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const saved = await app.inject({ method: 'POST', url: '/v1/credentials', headers: { origin: 'http://127.0.0.1:4274', 'content-type': 'application/json' }, payload: fixtureInput() });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture', hasKey: true, keyTail: '-key' });
    expect(JSON.stringify(saved.json())).not.toContain(firstKey);
    const status = await app.inject({ method: 'GET', url: '/v1/credentials', headers: { origin: 'http://127.0.0.1:4274', 'content-type': 'application/json' } });
    expect(status.json()).toMatchObject({ hasKey: true, keyTail: '-key' });
    const deleted = await app.inject({ method: 'DELETE', url: '/v1/credentials/key', headers: { origin: 'http://127.0.0.1:4274', 'content-type': 'application/json' }, payload: {} });
    expect(deleted.json()).toMatchObject({ hasKey: false, keyTail: '' });
    await app.close();
  });

  it('accepts JSON media types with parameters and returns a safe 400 for non-JSON writes', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const saved = await app.inject({ method: 'POST', url: '/v1/credentials', headers: { origin: 'http://127.0.0.1:4274', 'content-type': 'application/json; charset=utf-8' }, payload: fixtureInput() });
    expect(saved.statusCode).toBe(200);
    const contentType = await app.inject({ method: 'POST', url: '/v1/credentials', headers: { origin: 'http://127.0.0.1:4274', 'content-type': 'text/plain' }, payload: '{}' });
    expect(contentType.statusCode).toBe(400);
    expect(contentType.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '请求格式无效' } });
    expect(JSON.stringify(contentType.json())).not.toMatch(/stack|fixture-secret-key|[A-Z]:\\/i);
    await app.close();
  });

  it('tests a temporary key without persisting it and changes the saved key only after an explicit save', async () => {
    const root = createRoot();
    const filePath = join(root, 'ai-config.json');
    const store = createStore(root);
    await store.save(fixtureInput());
    const before = readFileSync(filePath, 'utf8');
    const app = buildApp({ credentialStore: store });
    const originalFetch = globalThis.fetch;
    let usedTemporaryKey = false;
    globalThis.fetch = async (_input, init) => {
      usedTemporaryKey = new Headers(init?.headers).get('authorization') === `Bearer ${secondKey}`;
      return new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    };
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: { origin: 'http://127.0.0.1:4274', 'content-type': 'application/json' }, payload: { apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture', apiKey: secondKey } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toMatchObject({ ok: false, message: '连接失败（HTTP 401）' });
      expect(usedTemporaryKey).toBe(true);
      expect(readFileSync(filePath, 'utf8')).toBe(before);
      expect(store.resolve('https://fixture.test', 'fixture', true)?.apiKey).toBe(firstKey);
      await store.save(fixtureInput(secondKey));
      expect(store.resolve('https://fixture.test', 'fixture', true)?.apiKey).toBe(secondKey);
    } finally {
      globalThis.fetch = originalFetch;
      await app.close();
    }
  });

  it('uses configured origins for credential access and reflects only the matching origin', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root), corsOrigins: ['http://127.0.0.1:4274', 'http://127.0.0.1:5180'] });
    const allowed = await app.inject({ method: 'GET', url: '/v1/credentials', headers: { origin: 'http://127.0.0.1:5180' } });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5180');
    expect(allowed.headers['access-control-allow-origin']).not.toBe('*');
    const defaultOrigin = await app.inject({ method: 'GET', url: '/v1/credentials', headers: { origin: 'http://127.0.0.1:4274' } });
    expect(defaultOrigin.statusCode).toBe(200);
    const missing = await app.inject({ method: 'GET', url: '/v1/credentials' });
    expect(missing.statusCode).toBe(403);
    const origin = await app.inject({ method: 'POST', url: '/v1/credentials', headers: { origin: 'http://localhost:4274', 'content-type': 'application/json' }, payload: fixtureInput() });
    expect(origin.statusCode).toBe(403);
    expect(origin.headers['content-type']).toContain('application/json');
    expect(origin.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '不允许的网页来源' } });
    expect(JSON.stringify(origin.json())).not.toMatch(/stack|fixture-secret-key/i);
    await app.close();
  });
});

describe('credential endpoint join helper', () => {
  it('query/fragment 原样保留：suffix 只拼接/去重在 pathname 上', () => {
    // 回归 MAJOR：旧实现对完整字符串追加 suffix，query/fragment 被 suffix 污染
    expect(joinApiEndpoint('https://host.example/v1/chat/completions?x=1', 'chat-completions')).toBe('https://host.example/v1/chat/completions?x=1');
    expect(joinApiEndpoint('https://host.example/v1/chat/completions#frag', 'chat-completions')).toBe('https://host.example/v1/chat/completions#frag');
    expect(joinApiEndpoint('https://host.example/v1?x=1', 'chat-completions')).toBe('https://host.example/v1/chat/completions?x=1');
    expect(joinApiEndpoint('https://host.example/v1?x=1', 'responses')).toBe('https://host.example/v1/responses?x=1');
    expect(joinApiEndpoint('https://host.example/v1?x=1#frag', 'responses')).toBe('https://host.example/v1/responses?x=1#frag');
    // query 内容恰好含端点串也不误判为已完整（去重只看 pathname）
    expect(joinApiEndpoint('https://host.example?cb=/chat/completions', 'chat-completions')).toBe('https://host.example/chat/completions?cb=/chat/completions');
  });

  it('完整 endpoint 判定大小写不敏感：/CHAT/COMPLETIONS 与 /Chat/Completions 不重复追加、原样保留', () => {
    expect(joinApiEndpoint('https://host.example/v1/CHAT/COMPLETIONS', 'chat-completions')).toBe('https://host.example/v1/CHAT/COMPLETIONS');
    expect(joinApiEndpoint('https://host.example/v1/Chat/Completions', 'chat-completions')).toBe('https://host.example/v1/Chat/Completions');
    expect(joinApiEndpoint('https://host.example/v1/Chat/Completions?x=1', 'chat-completions')).toBe('https://host.example/v1/Chat/Completions?x=1');
    expect(joinApiEndpoint('https://host.example/v1/RESPONSES', 'responses')).toBe('https://host.example/v1/RESPONSES');
    // 大小写变体与目标 suffix 不同（非完整 endpoint）时照常拼接
    expect(joinApiEndpoint('https://host.example/v1/CHAT/COMPLETIONS', 'responses')).toBe('https://host.example/v1/CHAT/COMPLETIONS/responses');
  });

  it('root 与 /v1 行为保持正确（append），已是完整 endpoint 不重复', () => {
    expect(joinApiEndpoint('https://host.example', 'chat-completions')).toBe('https://host.example/chat/completions');
    expect(joinApiEndpoint('https://host.example', 'responses')).toBe('https://host.example/responses');
    expect(joinApiEndpoint('https://host.example/v1', 'chat-completions')).toBe('https://host.example/v1/chat/completions');
    expect(joinApiEndpoint('https://host.example/v1/chat/completions', 'chat-completions')).toBe('https://host.example/v1/chat/completions');
    expect(joinApiEndpoint('https://host.example/v1/chat/completions/', 'chat-completions')).toBe('https://host.example/v1/chat/completions');
    expect(joinApiEndpoint('https://host.example/v1/responses', 'responses')).toBe('https://host.example/v1/responses');
    // 重复斜杠/尾部斜杠只在 pathname 上归一，query 原样保留
    expect(joinApiEndpoint('https://host.example//v1//chat//completions/?x=1', 'chat-completions')).toBe('https://host.example/v1/chat/completions?x=1');
    expect(joinApiEndpoint('https://host.example?next=a//b', 'responses')).toBe('https://host.example/responses?next=a//b');
  });
});

describe('credential protocol detection', () => {
  it('URL 兜底检测只认 OpenAI 兼容路径：/responses 才判 responses，anthropic 主机绝不判成 responses', () => {
    expect(detectProtocolFromUrl('https://api.anthropic.com/v1/messages')).toBe('chat-completions');
    expect(detectProtocolFromUrl('https://api.anthropic.com')).toBe('chat-completions');
    expect(detectProtocolFromUrl('https://api.anthropic.com/v1')).toBe('chat-completions');
    expect(detectProtocolFromUrl('https://api.openai.com/v1')).toBe('chat-completions');
    expect(detectProtocolFromUrl('https://host.example/v1/chat/completions')).toBe('chat-completions');
    // /responses 端点仍是 responses（不回归：真实的 OpenAI Responses / Anthropic OpenAI 兼容端点）
    expect(detectProtocolFromUrl('https://api.anthropic.com/v1/responses')).toBe('responses');
    expect(detectProtocolFromUrl('https://api.openai.com/v1/responses')).toBe('responses');
  });

  it('Anthropic 原生 Messages URL 与 OpenAI 兼容路径边界：native 拒绝、兼容路径放行', () => {
    // Anthropic 原生 Messages（不支持）：
    expect(isAnthropicMessagesEndpoint('https://api.anthropic.com')).toBe(true);
    expect(isAnthropicMessagesEndpoint('https://api.anthropic.com/v1/messages')).toBe(true);
    expect(isAnthropicMessagesEndpoint('https://api.anthropic.com/v1/messages/')).toBe(true);
    expect(isAnthropicMessagesEndpoint('https://api.anthropic.com/v1')).toBe(false); // 放行：交由协议 dispatch 决定 endpoint
    // OpenAI 兼容路径（放行，不误杀）：
    expect(isAnthropicMessagesEndpoint('https://api.anthropic.com/v1/responses')).toBe(false);
    expect(isAnthropicMessagesEndpoint('https://api.anthropic.com/v1/chat/completions')).toBe(false);
    // 非 Anthropic 主机一律放行（路径含 anthropic 的自建代理不误伤）：
    expect(isAnthropicMessagesEndpoint('https://gateway.example/anthropic/v1/chat/completions')).toBe(false);
    expect(isAnthropicMessagesEndpoint('https://openai.com/v1')).toBe(false);
    expect(isAnthropicMessagesEndpoint('')).toBe(false);
  });
});

describe('credential persistence', () => {
  it('stores an opaque record, decrypts it after restart, replaces old keys, and removes keys', async () => {
    const root = createRoot();
    const filePath = join(root, 'ai-config.json');
    const store = createStore(root);
    await store.save(fixtureInput());
    const firstFile = readFileSync(filePath, 'utf8');
    expect(firstFile).not.toContain(firstKey);
    expect(firstFile).not.toContain('"apiKey"');
    expect(JSON.parse(firstFile)).toMatchObject({ format: 'windows-dpapi-current-user-v1' });
    expect(createStore(root).status()).toMatchObject({ hasKey: true, keyTail: '-key' });

    await store.save(fixtureInput(secondKey));
    const secondFile = readFileSync(filePath, 'utf8');
    expect(secondFile).not.toContain(firstKey);
    expect(secondFile).not.toContain(secondKey);
    expect(createStore(root).status()).toMatchObject({ hasKey: true, keyTail: '-key' });

    await store.removeKey();
    const removedFile = readFileSync(filePath, 'utf8');
    expect(removedFile).not.toContain(secondKey);
    expect(createStore(root).status()).toMatchObject({ hasKey: false, keyTail: '' });
  });

  it('never persists a temporary key or leaves temporary plaintext files', async () => {
    const root = createRoot();
    const filePath = join(root, 'ai-config.json');
    const store = createStore(root);
    await store.save(fixtureInput());
    const before = readFileSync(filePath, 'utf8');
    expect(store.resolve('https://fixture.test', 'fixture', true, secondKey)).toMatchObject({ apiKey: secondKey });
    expect(readFileSync(filePath, 'utf8')).toBe(before);
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects corrupt ciphertext with a safe error', () => {
    const root = createRoot();
    writeFileSync(join(root, 'ai-config.json'), JSON.stringify({ format: 'windows-dpapi-current-user-v1', protectedData: 'not-valid-ciphertext' }), 'utf8');
    expect(() => createStore(root).status()).toThrow('本地 AI 配置不可用');
  });

  it('migrates a legacy plaintext file atomically and preserves it when migration cannot protect it', () => {
    const root = createRoot();
    const filePath = join(root, 'ai-config.json');
    const legacy = { enabled: true, apiUrl: 'https://fixture.test', model: 'fixture', apiKey: firstKey, updatedAt: '2026-01-01T00:00:00.000Z' };
    const legacyFile = JSON.stringify(legacy);
    writeFileSync(filePath, legacyFile, 'utf8');
    expect(createStore(root).status()).toMatchObject({ hasKey: true, keyTail: '-key' });
    const migrated = readFileSync(filePath, 'utf8');
    expect(migrated).not.toContain(firstKey);
    expect(migrated).not.toContain('"apiKey"');

    writeFileSync(filePath, legacyFile, 'utf8');
    expect(() => createStore(root, new FailingProtector()).status()).toThrow('本地 AI 配置不可用');
    expect(readFileSync(filePath, 'utf8')).toBe(legacyFile);
    expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('persists a record with Windows CurrentUser DPAPI', async () => {
    const root = createRoot();
    const filePath = join(root, 'ai-config.json');
    const store = new CredentialStore(filePath);
    await store.save(fixtureInput());
    const protectedFile = readFileSync(filePath, 'utf8');
    expect(protectedFile).not.toContain(firstKey);
    expect(protectedFile).not.toContain('"apiKey"');
    expect(JSON.parse(protectedFile)).toMatchObject({ format: 'windows-dpapi-current-user-v1' });
    expect(new CredentialStore(filePath).status()).toMatchObject({ hasKey: true, keyTail: '-key' });
  });

  it.runIf(process.platform === 'win32')('round-trips Windows CurrentUser DPAPI without exposing plaintext', () => {
    const protector = new WindowsCurrentUserDpapiProtector();
    const protectedData = protector.protect(firstKey);
    expect(protectedData).not.toContain(firstKey);
    expect(protector.unprotect(protectedData)).toBe(firstKey);
    // 同一实例重复读取同一 DPAPI 密文走缓存，避免重复同步启动 PowerShell。
    expect(protector.unprotect(protectedData)).toBe(firstKey);
  });
});

describe('credential connection test protocol contract', () => {
  const testOrigin = 'http://127.0.0.1:4274';
  const testHeaders = { origin: testOrigin, 'content-type': 'application/json' };

  function captureFetch(respond: (url: string, body: Record<string, unknown>, authorization: string | null) => Response) {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; body: Record<string, unknown>; authorization: string | null }> = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const authorization = new Headers(init?.headers).get('authorization');
      const parsed = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push({ url, body: parsed, authorization });
      return respond(url, parsed, authorization);
    };
    return {
      calls,
      restore() {
        globalThis.fetch = originalFetch;
      },
    };
  }

  function chatCompletionsResponse() {
    return new Response(JSON.stringify({ choices: [{ message: { content: 'pong' }, finish_reason: 'length' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  function responsesResponse() {
    return new Response(JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  it('probes the chat-completions endpoint/body and accepts a real chat-completions response by default', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => chatCompletionsResponse());
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toEqual({ ok: true, message: '连接成功' });
      expect(capture.calls).toHaveLength(1);
      expect(capture.calls[0].url).toBe('https://fixture.test/v1/chat/completions');
      expect(capture.calls[0].body).toMatchObject({ model: 'fixture', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 });
      expect(capture.calls[0].authorization).toBe(`Bearer ${secondKey}`);
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('probes the responses endpoint/body and accepts a real responses response when apiType=responses', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => responsesResponse());
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey, apiType: 'responses' } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toEqual({ ok: true, message: '连接成功' });
      expect(capture.calls).toHaveLength(1);
      expect(capture.calls[0].url).toBe('https://fixture.test/v1/responses');
      expect(capture.calls[0].body).toMatchObject({ model: 'fixture', max_output_tokens: 1 });
      expect(capture.calls[0].body.input).toEqual([{ role: 'user', content: 'ping' }]);
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('keeps chat-completions as the protocol default even when a responses credential is saved (legacy compatibility)', async () => {
    const root = createRoot();
    const store = createStore(root);
    await store.save({ ...fixtureInput(), apiType: 'responses' });
    const app = buildApp({ credentialStore: store });
    const capture = captureFetch(() => chatCompletionsResponse());
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture' } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toEqual({ ok: true, message: '连接成功' });
      expect(capture.calls[0].url).toBe('https://fixture.test/v1/chat/completions');
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('reports upstream HTTP errors as a failed connection', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } }));
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toEqual({ ok: false, message: '连接失败（HTTP 401）' });
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('rejects a 200 response that is not a real chat-completions payload', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => new Response('not-json', { status: 200 }));
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toEqual({ ok: false, message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址' });
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('rejects a 200 response that is not a real responses payload', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey, apiType: 'responses' } });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toEqual({ ok: false, message: '响应格式不是 Responses API，请检查接口类型与 API 地址' });
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('reports unreachable upstream and upstream timeout as failed connections', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
      const unreachable = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey } });
      expect(unreachable.statusCode).toBe(200);
      expect(unreachable.json()).toEqual({ ok: false, message: '无法连接模型服务，请检查 API 地址与网络' });

      const abortError = new Error('aborted') as Error & { name: 'AbortError' };
      abortError.name = 'AbortError';
      globalThis.fetch = async () => { throw abortError; };
      const timedOut = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey, apiType: 'responses' } });
      expect(timedOut.statusCode).toBe(200);
      expect(timedOut.json()).toEqual({ ok: false, message: '请求超时' });
    } finally {
      globalThis.fetch = originalFetch;
      await app.close();
    }
  });

  it('returns a readable 400 when no API key exists and none is provided', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture' } });
      expect(tested.statusCode).toBe(400);
      expect(tested.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: '尚未配置 API Key' } });
    } finally {
      await app.close();
    }
  });

  it('accepts a temporary key for a probe without any saved credential', async () => {
    const root = createRoot();
    const filePath = join(root, 'ai-config.json');
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => chatCompletionsResponse());
    try {
      const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://fixture.test/v1', model: 'fixture', apiKey: secondKey } });
      expect(tested.json()).toEqual({ ok: true, message: '连接成功' });
      expect(capture.calls[0].authorization).toBe(`Bearer ${secondKey}`);
      expect(() => readFileSync(filePath, 'utf8')).toThrow(); // 临时 key 不落盘
    } finally {
      capture.restore();
      await app.close();
    }
  });
});

describe('credential endpoint honesty: Anthropic native Messages is 422 without any upstream request', () => {
  const testOrigin = 'http://127.0.0.1:4274';
  const testHeaders = { origin: testOrigin, 'content-type': 'application/json' };

  // native Anthropic Messages 形 URL（helper 语义：裸 root / /v1/messages(/）均命中）
  const nativeMessagesUrls = ['https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/messages/', 'https://api.anthropic.com'];

  function captureFetch(respond: (url: string, body: Record<string, unknown>) => Response) {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const parsed = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push({ url, body: parsed });
      return respond(url, parsed);
    };
    return {
      calls,
      restore() {
        globalThis.fetch = originalFetch;
      },
    };
  }

  function chatCompletionsResponse() {
    return new Response(JSON.stringify({ choices: [{ message: { content: 'pong' }, finish_reason: 'length' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  function responsesResponse() {
    return new Response(JSON.stringify({ id: 'resp_1', object: 'response', status: 'completed', output: [{ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  it('rejects a native Messages URL on /test with 422 and no fetch for apiType responses and chat-completions', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => { throw new Error('unexpected fetch'); });
    try {
      for (const apiUrl of nativeMessagesUrls) {
        for (const apiType of ['responses', 'chat-completions'] as const) {
          const tested = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl, model: 'fixture', apiKey: secondKey, apiType } });
          expect(tested.statusCode).toBe(422);
          expect(tested.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: expect.stringContaining('不支持 Anthropic Messages') } });
        }
      }
      expect(capture.calls).toEqual([]);
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('rejects a native Messages URL on /chat with 422 and no fetch for apiType responses and chat-completions', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch(() => { throw new Error('unexpected fetch'); });
    try {
      for (const apiUrl of nativeMessagesUrls) {
        for (const apiType of ['responses', 'chat-completions'] as const) {
          const tested = await app.inject({ method: 'POST', url: '/v1/credentials/chat', headers: testHeaders, payload: { apiUrl, model: 'fixture', apiType, messages: [{ role: 'user', content: 'hi' }] } });
          expect(tested.statusCode).toBe(422);
          expect(tested.json()).toMatchObject({ error: { code: 'REQUEST_ERROR', message: expect.stringContaining('不支持 Anthropic Messages') } });
        }
      }
      expect(capture.calls).toEqual([]);
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('still allows OpenAI-compatible Anthropic URLs on /test without re-suffixing them', async () => {
    const root = createRoot();
    const app = buildApp({ credentialStore: createStore(root) });
    const capture = captureFetch((url) => (url.endsWith('/v1/responses') ? responsesResponse() : chatCompletionsResponse()));
    try {
      const viaResponses = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://api.anthropic.com/v1/responses', model: 'fixture', apiKey: secondKey, apiType: 'responses' } });
      expect(viaResponses.statusCode).toBe(200);
      expect(viaResponses.json()).toEqual({ ok: true, message: '连接成功' });
      const viaChat = await app.inject({ method: 'POST', url: '/v1/credentials/test', headers: testHeaders, payload: { apiUrl: 'https://api.anthropic.com/v1/chat/completions', model: 'fixture', apiKey: secondKey, apiType: 'chat-completions' } });
      expect(viaChat.statusCode).toBe(200);
      expect(viaChat.json()).toEqual({ ok: true, message: '连接成功' });
      expect(capture.calls).toHaveLength(2);
      expect(capture.calls[0].url).toBe('https://api.anthropic.com/v1/responses');
      expect(capture.calls[1].url).toBe('https://api.anthropic.com/v1/chat/completions');
    } finally {
      capture.restore();
      await app.close();
    }
  });

  it('still allows OpenAI-compatible Anthropic URLs on /chat without re-suffixing them', async () => {
    const root = createRoot();
    const store = createStore(root);
    await store.save(fixtureInput());
    const app = buildApp({ credentialStore: store });
    const capture = captureFetch((url) => (url.endsWith('/v1/responses') ? responsesResponse() : chatCompletionsResponse()));
    try {
      const viaResponses = await app.inject({ method: 'POST', url: '/v1/credentials/chat', headers: testHeaders, payload: { apiUrl: 'https://api.anthropic.com/v1/responses', model: 'fixture', apiType: 'responses', messages: [{ role: 'user', content: 'hi' }] } });
      expect(viaResponses.statusCode).toBe(200);
      expect(viaResponses.json()).toEqual({ content: 'pong' });
      const viaChat = await app.inject({ method: 'POST', url: '/v1/credentials/chat', headers: testHeaders, payload: { apiUrl: 'https://api.anthropic.com/v1/chat/completions', model: 'fixture', apiType: 'chat-completions', messages: [{ role: 'user', content: 'hi' }] } });
      expect(viaChat.statusCode).toBe(200);
      expect(viaChat.json()).toEqual({ content: 'pong' });
      expect(capture.calls).toHaveLength(2);
      expect(capture.calls[0].url).toBe('https://api.anthropic.com/v1/responses');
      expect(capture.calls[1].url).toBe('https://api.anthropic.com/v1/chat/completions');
    } finally {
      capture.restore();
      await app.close();
    }
  });
});
