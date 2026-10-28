import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DshAi, type DshAiServices, type DshChunk } from '../plugin/src/dsh-ai.js';

const instances: DshAi[] = [];
const schema = z.object({ value: z.number().int() });
function fixture(chunks: DshChunk[] = [{ type: 'text-delta', index: 0, text: '{"value":7}' }, { type: 'finish', reason: { kind: 'stop' } }]) {
  let version = 1;
  const ai = new DshAi({ version: () => version, writable: () => true, acknowledge: async (next) => { version = next; } });
  instances.push(ai);
  const stream = vi.fn(async function* () { yield* chunks; });
  const prepareCall = vi.fn(async (config) => ({ config: { ...config, maxTokens: 512 }, stream }));
  const selection = vi.fn(() => ({ provider: 'host-fixture', model: 'model-a' }));
  const services = { llm: { prepareCall }, agentDefaultModel: { currentSelection: selection } } as DshAiServices;
  const detach = ai.attach(services);
  return { ai, stream, prepareCall, selection, detach, notice: (next: number) => { version = next; } };
}

afterEach(async () => {
  for (const ai of instances.splice(0)) { ai.stop(); await ai.drain(); }
  vi.useRealTimers();
});

describe('Step 4 batch 1 DSH AI seam', () => {
  it('merges interleaved block indexes, replaces deltas with block-end, ignores reasoning, and uses prepared config once', async () => {
    const f = fixture([
      { type: 'text-delta', index: 3, text: '7}' },
      { type: 'reasoning-delta', index: 1, text: 'private reasoning' },
      { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'private reasoning' } },
      { type: 'text-delta', index: 0, text: '{"val' },
      { type: 'text-delta', index: 0, text: 'ue":' },
      { type: 'block-end', index: 3, block: { type: 'text', text: '7}' } },
      { type: 'block-end', index: 0, block: { type: 'text', text: '{"value":' } },
      { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
    expect(await f.ai.client.generateStructured({ prompt: 'fixture', schema })).toEqual({ value: 7 });
    await f.ai.client.call({ prompt: 'fixture' });
    expect(f.prepareCall).toHaveBeenCalledTimes(2);
    expect(f.stream).toHaveBeenCalledTimes(2);
    expect(f.stream.mock.calls[0][0]).toMatchObject({ provider: 'host-fixture', model: 'model-a', maxTokens: 512 });
    expect(f.stream.mock.calls[0][0].signal).toBe(f.prepareCall.mock.calls[0][1]);
  });

  it('has no model calls before durable notice confirmation and does not accept a failed write', async () => {
    const f = fixture(); f.notice(0);
    await expect(f.ai.client.call({ prompt: 'book content' })).rejects.toMatchObject({ code: 'AI_NOTICE_REQUIRED' });
    expect(f.prepareCall).not.toHaveBeenCalled();
    await f.ai.acknowledge(1);
    expect(await f.ai.client.generateStructured({ prompt: 'fixture', schema })).toEqual({ value: 7 });
    const unavailable = new DshAi({ version: () => 0, writable: () => true, acknowledge: async () => { throw new Error('fixture secret'); } });
    instances.push(unavailable);
    await expect(unavailable.acknowledge(1)).rejects.toMatchObject({ code: 'AI_NOTICE_UNAVAILABLE' });
    expect(unavailable.status().notice.acknowledged).toBe(false);
  });

  it.each([
    ['invalid JSON', 'not json', 'AI_INVALID_JSON'],
    ['invalid schema', '{"value":"wrong"}', 'AI_SCHEMA_INVALID'],
    ['valid fence', '```json\n{"value":7}\n```', null],
  ])('%s is parsed and validated', async (_label, text, errorCode) => {
    const f = fixture([{ type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'finish', reason: { kind: 'stop' } }]);
    const result = f.ai.client.generateStructured({ prompt: 'fixture', schema });
    if (errorCode) await expect(result).rejects.toMatchObject({ code: errorCode });
    else expect(await result).toEqual({ value: 7 });
  });

  it.each([
    [{ kind: 'max-tokens' }, 'AI_TRUNCATED'],
    [{ kind: 'aborted' }, 'AI_CANCELLED'],
    [{ kind: 'tool-calls' }, 'AI_UNEXPECTED_RESPONSE'],
    [{ kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } }, 'AI_CREDENTIAL_MISSING'],
    [{ kind: 'error', failure: { code: 'AUTH', status: 401 } }, 'AI_AUTH_FAILED'],
    [{ kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } }, 'AI_RATE_LIMITED'],
    [{ kind: 'error', failure: { code: 'TRANSPORT', status: 503 } }, 'AI_NETWORK_ERROR'],
    [{ kind: 'error', failure: { code: 'NO_ADAPTER' } }, 'AI_MODEL_MISSING'],
    [{ kind: 'error', failure: { code: 'UNKNOWN' } }, 'AI_UPSTREAM_ERROR'],
  ])('maps terminal %j to %s without accepting partial JSON', async (reason, code) => {
    const f = fixture([{ type: 'text-delta', index: 0, text: '{"value":7}' }, { type: 'finish', reason }]);
    await expect(f.ai.client.generateStructured({ prompt: 'fixture', schema })).rejects.toMatchObject({ code });
  });

  it('rejects missing finish, empty text, tool blocks, and data after finish', async () => {
    for (const [chunks, code] of [
      [[{ type: 'text-delta', index: 0, text: 'x' }], 'AI_INCOMPLETE_RESPONSE'],
      [[{ type: 'finish', reason: { kind: 'stop' } }], 'AI_EMPTY_RESPONSE'],
      [[{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'finish', reason: { kind: 'stop' } }], 'AI_UNEXPECTED_RESPONSE'],
      [[{ type: 'finish', reason: { kind: 'stop' } }, { type: 'text-delta', index: 0, text: 'x' }], 'AI_UNEXPECTED_RESPONSE'],
    ] as Array<[DshChunk[], string]>) {
      const f = fixture(chunks);
      await expect(f.ai.client.call({ prompt: 'fixture' })).rejects.toMatchObject({ code });
    }
  });

  it('maps direct prepare/stream throws and never exposes their message', async () => {
    const f = fixture();
    f.prepareCall.mockRejectedValueOnce(Object.assign(new Error('fixture-secret-and-book'), { code: 'AUTH', status: 401 }));
    await expect(f.ai.client.call({ prompt: 'fixture' })).rejects.toMatchObject({ code: 'AI_AUTH_FAILED' });
    f.stream.mockImplementationOnce(async function* () { throw new Error('fixture-secret-and-book'); });
    const error = await f.ai.client.call({ prompt: 'fixture' }).catch((e) => e);
    expect(error.code).toBe('AI_UPSTREAM_ERROR');
    expect(error.message).not.toContain('fixture-secret-and-book');
  });

  const sdkFailureCases = [
    ['UNKNOWN_MODEL', 'AI_MODEL_MISSING', 503, 'waiting_model', '请在 DSH 中选择默认模型，再重试。'],
    ['INVALID_CONFIG', 'AI_REQUEST_REJECTED', 422, 'configuration_required', '模型服务拒绝了请求，请检查 DSH 模型配置后重试。'],
    ['UNSUPPORTED_REASONING_EFFORT', 'AI_REQUEST_REJECTED', 422, 'configuration_required', '模型服务拒绝了请求，请检查 DSH 模型配置后重试。'],
  ] as const;

  it.each(sdkFailureCases)('maps actual DSH %s from prepareCall with a fixed Chinese action', async (sdkCode, expectedCode, statusCode, state, message) => {
    const rawMessage = `sdk-${sdkCode}-provider-model-detail`;
    const f = fixture();
    f.prepareCall.mockRejectedValueOnce(Object.assign(new Error(rawMessage), { code: sdkCode }));
    const error = await f.ai.client.call({ prompt: 'fixture' }).catch((value) => value);
    expect(error).toMatchObject({ code: expectedCode, statusCode, state, message });
    expect(error.message).not.toContain(rawMessage);
  });

  it.each(sdkFailureCases)('maps actual DSH %s from finish.error with a fixed Chinese action', async (sdkCode, expectedCode, statusCode, state, message) => {
    const f = fixture([{ type: 'finish', reason: { kind: 'error', failure: { code: sdkCode } } }]);
    const error = await f.ai.client.call({ prompt: 'fixture' }).catch((value) => value);
    expect(error).toMatchObject({ code: expectedCode, statusCode, state, message });
    expect(error.message).not.toContain(sdkCode);
  });

  it('caps objective requests at 45 seconds and aborts preparation with the same signal', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let signal: AbortSignal | undefined;
    f.prepareCall.mockImplementationOnce((_config, supplied) => {
      signal = supplied;
      return new Promise((_resolve, reject) => supplied!.addEventListener('abort', () => reject(supplied!.reason), { once: true }));
    });
    const result = f.ai.client.call({ prompt: 'fixture', timeout: 100_000, kind: 'objective' }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).code).toBe('AI_TIMEOUT');
    expect(signal?.aborted).toBe(true);
  });

  it.each(['caller', 'stop', 'scope'] as const)('cancels from %s, waits for upstream cleanup, and rejects new work', async (reason) => {
    const f = fixture();
    let release!: () => void;
    let aborted!: () => void;
    const abortSeen = new Promise<void>((resolve) => { aborted = resolve; });
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    f.stream.mockImplementationOnce(async function* (options: any) {
      await new Promise<void>((resolve) => options.signal.addEventListener('abort', () => { aborted(); resolve(); }, { once: true }));
      await cleanup;
      yield { type: 'finish', reason: { kind: 'aborted' } };
    });
    const controller = new AbortController();
    const pending = f.ai.client.call({ prompt: 'fixture', signal: controller.signal }).catch((error) => error);
    await Promise.resolve(); await Promise.resolve();
    let detached: Promise<void> | undefined;
    if (reason === 'caller') controller.abort();
    else if (reason === 'stop') f.ai.stop();
    else detached = f.detach();
    await abortSeen;
    let drained = false;
    const draining = f.ai.drain().then(() => { drained = true; });
    await Promise.resolve(); expect(drained).toBe(false);
    release(); await draining; await detached;
    expect((await pending).code).toBe(reason === 'caller' ? 'AI_CANCELLED' : reason === 'stop' ? 'AI_STOPPED' : 'AI_SERVICE_UNAVAILABLE');
    expect(f.ai.status().activeRequests).toBe(0);
  });

  it('uses a fresh host selection and ignores additional frontend URL/key/model fields', async () => {
    const f = fixture();
    f.selection.mockReturnValueOnce({ provider: 'trusted', model: 'host-model' });
    await f.ai.client.call({ prompt: 'fixture', config: { url: 'https://forged.invalid', apiKey: 'forged-key', model: 'forged' }, model: 'forged' } as any);
    expect(f.prepareCall.mock.calls[0][0]).toEqual({ provider: 'trusted', model: 'host-model' });
    expect(JSON.stringify(f.prepareCall.mock.calls)).not.toContain('forged');
  });

  it('reports missing services and models without network tests in status', async () => {
    const f = fixture();
    await f.detach();
    expect(f.ai.status().code).toBe('AI_SERVICE_UNAVAILABLE');
    await expect(f.ai.client.call({ prompt: 'fixture' })).rejects.toMatchObject({ code: 'AI_SERVICE_UNAVAILABLE' });
    f.ai.attach({ llm: { prepareCall: f.prepareCall }, agentDefaultModel: { currentSelection: () => ({ provider: '', model: '' }) } });
    await expect(f.ai.client.call({ prompt: 'fixture' })).rejects.toMatchObject({ code: 'AI_MODEL_MISSING' });
    expect(f.prepareCall).not.toHaveBeenCalled();
  });
});
