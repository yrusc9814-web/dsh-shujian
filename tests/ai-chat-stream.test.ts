/**
 * tests/ai-chat-stream.test.ts — chat-completions 协议流式（callAi onEvent）确定性单测。
 *
 * 覆盖 18 项确定性测试对照中的：
 * - 项 1：reasoning_delta（延迟）先到 → text_delta 接续 → 最终完成（finish_reason + [DONE]）
 * - 项 3：同一上游 frame 的 delta.reasoning_content 与 delta.content 分别解析（禁止互斥 else 丢字段）
 * - 项 5：reasoning 后连接 reset → 拒绝且真实增量已回调（不伪造、不回滚）
 * - 项 6：流无 terminal（无 finish_reason 且未 [DONE]）直接关闭 → STREAM_CLOSED_WITHOUT_TERMINAL
 * - 项 7：idle timeout → UPSTREAM_TIMEOUT 504
 * - 项 8：用户 Abort（CLIENT_ABORTED）vs Provider 错误（UPSTREAM_*）code 可区分
 * - 项 18：真实 Provider 事件类型用脱敏 replay fixture 重放（DeepSeek 风格 reasoning_content 流，
 *   端点/模型/Key 全部脱敏），断言事件序列与最终响应逐字对应
 *
 * 全部离线 fetch 注入，零真实网络；不跑 Pi，不落库。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { callAi, AiClientError, type AiStreamEvent } from '../backend/src/modules/ai/client.js';

const CONFIG = { url: 'https://chat-fixture.invalid/v1', apiKey: 'sk-replay-do-not-leak', model: 'sanitized-reasoner', protocol: 'chat-completions' } as const;

type ChunkPlan = Array<{ text?: string; delayMs?: number } | { fail: Error }>;

/** SSE fetch mock：chunks 按序作为独立网络 chunk 送达；delayMs 可注入真实延迟；fail 使该次 read reject（连接 reset）。 */
function sseResponse(chunks: string[], plan?: ChunkPlan, contentType = 'text/event-stream') {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    body: {
      getReader() {
        return {
          read: async () => {
            const step = plan?.[index];
            if (step && 'fail' in step && step.fail) throw step.fail;
            if (step && 'delayMs' in step && step.delayMs) await new Promise((resolve) => setTimeout(resolve, step.delayMs));
            if (index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: encoder.encode(chunks[index++]) };
          },
        };
      },
    },
  };
}

const chunkFrame = (delta: Record<string, unknown>, finishReason: string | null = null) =>
  `data: ${JSON.stringify({ id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1757000000, model: CONFIG.model, choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }] })}\n\n`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('callAi chat-completions 流式（onEvent）', () => {
  it('项1：reasoning_delta 延迟先到 → text_delta 接续 → finish_reason+[DONE] 最终完成', async () => {
    const chunks = [
      chunkFrame({ role: 'assistant', content: null, reasoning_content: '先想第一步。' }),
      chunkFrame({ content: null, reasoning_content: '再想第二步。' }),
      chunkFrame({ content: '正文第一句' }),
      chunkFrame({ content: '，第二句。' }),
      chunkFrame({}, 'stop'),
      'data: [DONE]\n\n',
    ];
    // 每个网络 chunk 之间注入真实延迟：reasoning 先于正文的时序在网络分片下依然成立
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(chunks, chunks.map((_, i) => ({ delayMs: i === 0 ? 0 : 8 })))));

    const events: AiStreamEvent[] = [];
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) });

    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_delta', 'reasoning_end', 'text_start', 'text_delta', 'text_delta', 'text_end']);
    expect(events[1]).toEqual({ type: 'reasoning_delta', delta: '先想第一步。' });
    expect(events.at(-2)).toEqual({ type: 'text_delta', delta: '，第二句。' });
    // 最终响应来自累积的真实增量
    expect(result.text).toBe('正文第一句，第二句。');
    expect(result.reasoning).toBe('先想第一步。再想第二步。');
    expect(result.finishReason).toBe('stop');
  });

  it('项3：同一上游 frame 同时携带 reasoning_content 与 content → 分别解析，禁止互斥 else 丢字段', async () => {
    const chunks = [
      // 单帧同时含 thinking 与正文（部分供应商的同帧混排形态）
      chunkFrame({ content: '正文同帧', reasoning_content: '思考同帧' }),
      chunkFrame({}, 'stop'),
      'data: [DONE]\n\n',
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(chunks)));

    const events: AiStreamEvent[] = [];
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) });

    // 同帧两个字段都必须产生事件：reasoning 与 text 各自 start/delta，绝无丢字段
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_end', 'text_start', 'text_delta', 'text_end']);
    expect(events[1]).toEqual({ type: 'reasoning_delta', delta: '思考同帧' });
    expect(events[4]).toEqual({ type: 'text_delta', delta: '正文同帧' });
    expect(result.text).toBe('正文同帧');
    expect(result.reasoning).toBe('思考同帧');
  });

  it('项5：reasoning 后连接 reset → 拒绝（真实增量已回调不回滚），收尾补发 reasoning_end', async () => {
    const chunks = [chunkFrame({ content: null, reasoning_content: '思考到一半。' })];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(chunks, [{ delayMs: 0 }, { fail: new Error('connection reset by peer') }])));

    const events: AiStreamEvent[] = [];
    const error = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) })
      .then(() => null, (err: unknown) => err);

    expect(error).toBeInstanceOf(AiClientError);
    // 连接类失败归一化为 BACKEND_UNREACHABLE 502（与 timeout/abort 区分）
    expect((error as AiClientError).code).toBe('BACKEND_UNREACHABLE');
    expect((error as AiClientError).statusCode).toBe(502);
    // reasoning 真实增量已回调，绝不伪造；掐断后补发 reasoning_end（前端计时冻结）
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_end']);
    expect(events[1]).toEqual({ type: 'reasoning_delta', delta: '思考到一半。' });
  });

  it('项6：流无 terminal（无 finish_reason 且未 [DONE]）直接关闭 → STREAM_CLOSED_WITHOUT_TERMINAL', async () => {
    const chunks = [chunkFrame({ content: '半截正文' })];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(chunks)));

    const events: AiStreamEvent[] = [];
    const error = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) })
      .then(() => null, (err: unknown) => err);

    expect(error).toBeInstanceOf(AiClientError);
    expect((error as AiClientError).code).toBe('STREAM_CLOSED_WITHOUT_TERMINAL');
    expect((error as AiClientError).message).toBe('STREAM_CLOSED_WITHOUT_TERMINAL');
    // 增量照常回调（不回滚），text_end 收尾后整体按协议错误失败
    expect(events.map((e) => e.type)).toEqual(['text_start', 'text_delta', 'text_end']);
  });

  it('项7：Provider 流中途停发（idle timeout）→ UPSTREAM_TIMEOUT 504', async () => {
    const chunks = [chunkFrame({ content: null, reasoning_content: '思考中' })];
    // 第二个 read 永不 resolve → idle timeout 触发
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(chunks, [{ delayMs: 0 }, { delayMs: 60_000 }])));

    const events: AiStreamEvent[] = [];
    const error = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event), idleTimeout: 30 })
      .then(() => null, (err: unknown) => err);

    expect(error).toBeInstanceOf(AiClientError);
    expect((error as AiClientError).code).toBe('UPSTREAM_TIMEOUT');
    expect((error as AiClientError).statusCode).toBe(504);
    // timeout 掐断同样补发 reasoning_end，不伪造正文
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_end']);
  }, 10_000);

  it('项7b：Provider connect timeout（响应头一直未到达）→ UPSTREAM_TIMEOUT 504（明确超时错误）', async () => {
    // fetch 永不 resolve（连接建立后 headers 迟迟不到）→ connectTimer 触发 controller.abort()
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
    })));
    const error = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', connectTimeout: 30 })
      .then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(AiClientError);
    expect((error as AiClientError).code).toBe('UPSTREAM_TIMEOUT');
    expect((error as AiClientError).statusCode).toBe(504);
  }, 10_000);

  it('项8：用户 Abort（CLIENT_ABORTED）与 Provider 错误（UPSTREAM_INVALID_RESPONSE）code 可区分', async () => {
    // 用户主动 abort：code=CLIENT_ABORTED
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }); }));
    const abortError = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', signal: controller.signal })
      .then(() => null, (err: unknown) => err);
    expect(abortError).toBeInstanceOf(AiClientError);
    expect((abortError as AiClientError).code).toBe('CLIENT_ABORTED');
    expect((abortError as AiClientError).statusCode).toBe(504);

    // Provider 5xx：code=UPSTREAM_INVALID_RESPONSE（HTTP 500 → 502 归一化）
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'boom', type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json' } })));
    const providerError = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q' })
      .then(() => null, (err: unknown) => err);
    expect(providerError).toBeInstanceOf(AiClientError);
    expect((providerError as AiClientError).code).toBe('UPSTREAM_INVALID_RESPONSE');
    expect((providerError as AiClientError).statusCode).toBe(502);
    // 两者绝不能共用同一 code（区分用户停止 vs 上游失败）
    expect((abortError as AiClientError).code).not.toBe((providerError as AiClientError).code);
  });

  it('项18：真实 Provider 事件类型用脱敏 replay fixture 重放（DeepSeek 风格 reasoning_content 流）', async () => {
    // 脱敏 replay fixture：抓包形态保留（id/object/created/choices/delta/finish_reason/usage），
    // 端点、模型名、Key、指纹全部替换为假名；不含任何真实内容或秘密。
    const REPLAY_CHUNKS = [
      'data: {"id":"chatcmpl-0000sanitized0000","object":"chat.completion.chunk","created":1757000000,"model":"sanitized-reasoner","system_fingerprint":"fp-sanitized","choices":[{"index":0,"delta":{"role":"assistant","content":null,"reasoning_content":"用户想让我总结这段记录。"},"logprobs":null,"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-0000sanitized0000","object":"chat.completion.chunk","created":1757000000,"model":"sanitized-reasoner","system_fingerprint":"fp-sanitized","choices":[{"index":0,"delta":{"content":null,"reasoning_content":"要点有三条，逐条列出。"},"logprobs":null,"finish_reason":null}]}\n\n',
      ': keep-alive\n\n', // 真实网关会夹带注释型 keep-alive 帧
      'data: {"id":"chatcmpl-0000sanitized0000","object":"chat.completion.chunk","created":1757000000,"model":"sanitized-reasoner","system_fingerprint":"fp-sanitized","choices":[{"index":0,"delta":{"content":"","reasoning_content":null},"logprobs":null,"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-0000sanitized0000","object":"chat.completion.chunk","created":1757000000,"model":"sanitized-reasoner","system_fingerprint":"fp-sanitized","choices":[{"index":0,"delta":{"content":"要点一。"},"logprobs":null,"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-0000sanitized0000","object":"chat.completion.chunk","created":1757000000,"model":"sanitized-reasoner","system_fingerprint":"fp-sanitized","choices":[{"index":0,"delta":{"content":"要点二。"},"logprobs":null,"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-0000sanitized0000","object":"chat.completion.chunk","created":1757000000,"model":"sanitized-reasoner","system_fingerprint":"fp-sanitized","choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}]}\n\n',
      'data: {"id":"chatcmpl-0000sanitized0000","object":"chat.completion.chunk","created":1757000000,"model":"sanitized-reasoner","system_fingerprint":"fp-sanitized","choices":[],"usage":{"prompt_tokens":31,"completion_tokens":17,"total_tokens":48}}\n\n',
      'data: [DONE]\n\n',
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse(REPLAY_CHUNKS)));

    const events: AiStreamEvent[] = [];
    const traces: Array<{ layer: string; type: string; metadata?: { status?: string; length?: number } }> = [];
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event), onTrace: (layer, type, metadata) => traces.push({ layer, type, metadata }) });

    // 事件序列与真实流逐字对应：2 段 reasoning delta → 空 content 帧不产生 text 事件 → 2 段正文 → stop
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_delta', 'reasoning_end', 'text_start', 'text_delta', 'text_delta', 'text_end']);
    expect(events[1]).toEqual({ type: 'reasoning_delta', delta: '用户想让我总结这段记录。' });
    expect(events[2]).toEqual({ type: 'reasoning_delta', delta: '要点有三条，逐条列出。' });
    expect(events[5]).toEqual({ type: 'text_delta', delta: '要点一。' });
    // 终态响应：正文/reasoning/finishReason 来自真实帧；usage 来自真实 usage chunk
    expect(result.text).toBe('要点一。要点二。');
    expect(result.reasoning).toBe('用户想让我总结这段记录。要点有三条，逐条列出。');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ promptTokens: 31, completionTokens: 17 });
    // metadata-only trace：provider 层记 chunk 类型、adapter 层记 usage，绝不含 delta 内容与秘密
    expect(traces.filter((t) => t.layer === 'provider' && t.type === 'chat.completion.chunk').length).toBeGreaterThanOrEqual(6);
    expect(traces).toContainEqual({ layer: 'adapter', type: 'usage', metadata: { status: 'received' } });
    const flattened = JSON.stringify({ events, traces, result });
    expect(flattened).not.toContain('sk-replay-do-not-leak');
  });
});
