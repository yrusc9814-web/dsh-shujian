import { describe, expect, it } from 'vitest';
import { buildPiModelBackend } from '../backend/src/modules/ai-assistant/pi-adapter/model-backend.js';
import type { WorkbenchAiRuntimeConfig } from '../backend/src/modules/ai-assistant/pi-adapter/types.js';

const syntheticConfig = (overrides: Partial<WorkbenchAiRuntimeConfig> = {}): WorkbenchAiRuntimeConfig => ({
  url: 'https://unit-test.example.invalid/v1',
  apiKey: 'unit-test-key',
  model: 'unit-test-model',
  protocol: 'chat-completions',
  ...overrides,
});

describe('D / wire 层 Provider fatal 归因（离线 fetch 注入）', () => {
  const SSE_DONE = [
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}',
    '',
    'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');

  async function wireStopReason(fetchImpl: (input: unknown) => Promise<unknown>): Promise<{ stopReason?: string; errorMessage?: string }> {
    const backend = buildPiModelBackend(syntheticConfig());
    const stream = backend.models.streamSimple(
      backend.model as never,
      { systemPrompt: 's', messages: [{ role: 'user', content: 'hi' }] } as never,
      { fetch: fetchImpl as never, apiKey: 'unit-test-key' } as never,
    );
    return (await stream.result()) as { stopReason?: string; errorMessage?: string };
  }

  it('Provider 5xx → stopReason=error（绝不被归因为 aborted / 工具上限）', async () => {
    const msg = await wireStopReason(async () => new Response(JSON.stringify({ error: { message: 'boom', type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json' } }));
    expect(msg.stopReason).toBe('error');
  });

  it('Provider 4xx → stopReason=error', async () => {
    const msg = await wireStopReason(async () => new Response(JSON.stringify({ error: { message: 'bad request', type: 'invalid_request_error' } }), { status: 400, headers: { 'content-type': 'application/json' } }));
    expect(msg.stopReason).toBe('error');
  });

  it('网络拒绝（fetch rejects）→ stopReason=error', async () => {
    const msg = await wireStopReason(async () => { throw new TypeError('fetch failed'); });
    expect(msg.stopReason).toBe('error');
  });

  it('SSE fatal：流在无 finish_reason 下结束 → stopReason=error', async () => {
    const sseNoFinish = [
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"},"finish_reason":null}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const msg = await wireStopReason(async () => new Response(sseNoFinish, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    expect(msg.stopReason).toBe('error');
  });

  it('正常 SSE（finish_reason=stop）→ stopReason=stop（对照组，证明上述不是误报）', async () => {
    const msg = await wireStopReason(async () => new Response(SSE_DONE, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    expect(msg.stopReason).toBe('stop');
  });
});
