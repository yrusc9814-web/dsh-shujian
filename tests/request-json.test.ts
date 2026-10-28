import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// 门禁 4：requestJson DELETE 回归（VAN-62：原 Task/Water 专属断言已随工作台业务域移除，
// 保留共享 helper 本身的行为契约——书见所有请求（practiceRequest / credentialRequest /
// aiProfileRequest）共用同一 requestJson 实现）。
// 真实浏览器验收发现：requestJson 原恒设 Content-Type: application/json，导致无 body 的 DELETE 被 Fastify 400。
// 已改为「仅在有请求体时声明 application/json」。以下用页面内真实 requestJson 验证：
//   1) 无 body DELETE 不附加 JSON body/header 且成功；
//   2) 有 JSON body 的 POST/PATCH/PUT 仍发送正确 Content-Type。

const html = readFileSync(join(process.cwd(), 'frontend', 'index.html'), 'utf8');

function extractDecl(start: string): string {
  const idx = html.indexOf(start);
  if (idx < 0) throw new Error('not found: ' + start);
  const openBrace = html.indexOf('{', idx);
  if (openBrace < 0) { const semi = html.indexOf(';', idx); return html.slice(idx, semi + 1); }
  let depth = 0, i = openBrace;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  if (html[i] === ';') i++;
  return html.slice(idx, i);
}

type FetchCall = { url: string; method?: string; headers: Record<string, string>; body?: unknown };
function createRequestSandbox() {
  const calls: FetchCall[] = [];
  const controllers = new Set<AbortController>();
  const fetchMock = async (url: string, options: any) => {
    calls.push({
      url,
      method: options && options.method,
      headers: { ...((options && options.headers) || {}) },
      body: options && options.body,
    });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const context: Record<string, unknown> = {
    fetch: fetchMock,
    AbortController,
    setTimeout,
    clearTimeout,
    controllers,
  };
  context.globalThis = context;
  runInNewContext(extractDecl('async function requestJson('), context);
  return { sb: context as any, calls, controllers };
}

describe('requestJson DELETE 回归（门禁 4）', () => {
  it('无 body DELETE：不附加 Content-Type/json、无 body、成功', async () => {
    const { sb, calls } = createRequestSandbox();
    const controllers = new Set<AbortController>();
    const result = await sb.requestJson('http://127.0.0.1:3000', '/v1/ai/provider-default', { method: 'DELETE' }, controllers);
    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.method).toBe('DELETE');
    expect(call.headers['Content-Type']).toBeUndefined();
    expect(call.headers['content-type']).toBeUndefined();
    expect(call.body).toBeUndefined();
  });

  it('有 JSON body 的 POST/PATCH/PUT 仍发送 Content-Type: application/json 与正确 body', async () => {
    const { sb, calls } = createRequestSandbox();
    const controllers = new Set<AbortController>();
    await sb.requestJson('http://127.0.0.1:3000', '/learning/generate-session', { method: 'POST', body: '{"title":"a"}' }, controllers);
    await sb.requestJson('http://127.0.0.1:3000', '/v1/ai/provider-profiles/p1', { method: 'PATCH', body: '{"done":true}' }, controllers);
    await sb.requestJson('http://127.0.0.1:3000', '/v1/ai/provider-default', { method: 'PUT', body: '{"profileId":"p1"}' }, controllers);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PATCH', 'PUT']);
    for (const call of calls) {
      expect(call.headers['Content-Type']).toBe('application/json');
      expect(typeof call.body).toBe('string');
    }
    expect(calls[0].body).toBe('{"title":"a"}');
    expect(calls[1].body).toBe('{"done":true}');
    expect(calls[2].body).toBe('{"profileId":"p1"}');
  });

  it('书见全部请求家族共享同一 requestJson（practiceRequest / credentialRequest / aiProfileRequest）', () => {
    expect(html).toContain('async function practiceRequest(path,options,timeoutMs){await awaitIdentityReady();return requestJson(practiceApiBase(),path,options,practiceRequestControllers,timeoutMs)}');
    expect(html).toContain('async function credentialRequest(path,options){return requestJson(practiceApiBase(),path,options,credentialRequestControllers)}');
    expect(html).toContain("function aiProfileRequest(path,options){return credentialRequest(path,options)}");
  });
});
