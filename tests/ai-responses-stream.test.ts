/**
 * ai-responses-stream.test.ts — responses 协议流式（callAi onEvent）单测。
 *
 * 覆盖 responses 协议 provider 侧契约（18 项对照中项 1/5/6 的 responses 协议互补面）：
 * - reasoning_delta 先于 text_delta；reasoning block 结束（*.done）→ reasoning_end 且连续 done 不重复发
 * - response.completed 权威载荷组装 AiResponse（与非流式同构复用）
 * - 无 completed 帧 → STREAM_CLOSED_WITHOUT_TERMINAL（项 6 的 responses 面）
 * - 流式 error/failed/incomplete/content_filter → 拒绝，绝不把半截文本当成功
 * - 无 onEvent → 保持非流式；上游不支持流式（返回 JSON）→ 不回调任何事件
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { callAi, AiClientError, type AiStreamEvent } from '../backend/src/modules/ai/client.js';

const CONFIG = { url: 'https://unused.test/v1', apiKey: 'key', model: 'fixture', protocol: 'responses' } as const;

/** 构造一个 SSE fetch Response mock：chunks 按序作为独立网络 chunk 送达 */
function sseResponse(chunks: string[], contentType = 'text/event-stream') {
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
            if (index >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: encoder.encode(chunks[index++]) };
          },
        };
      },
    },
  };
}

const jsonBodyResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
  json: async () => body,
});

const frame = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

/** 真实网关事件形状（抓包自 opencode /responses stream:true） */
const COMPLETED_PAYLOAD = {
  status: 'completed',
  output: [
    { type: 'reasoning', content: [{ type: 'reasoning_text', text: '先想清楚再答' }], summary: [] },
    { type: 'message', content: [{ type: 'output_text', text: '答案是 42。' }] },
  ],
  usage: { input_tokens: 93, output_tokens: 14, total_tokens: 107 },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('callAi responses 流式（onEvent）', () => {
  it('reasoning_delta 先于 text_delta，reasoning_end 在 block 结束时到达，最终响应来自 completed 权威载荷', async () => {
    const frames = [
      frame('response.created', { response: { status: 'in_progress' } }),
      frame('response.reasoning_text.delta', { delta: '先想' }),
      frame('response.reasoning_text.delta', { delta: '清楚再答' }),
      frame('response.reasoning_text.done', {}),
      frame('response.output_text.delta', { delta: '答案是' }),
      frame('response.output_text.delta', { delta: ' 42。' }),
      frame('response.completed', { response: COMPLETED_PAYLOAD }),
    ];
    const fetchMock = vi.fn(async () => sseResponse([frames.join('')]));
    vi.stubGlobal('fetch', fetchMock);

    const events: AiStreamEvent[] = [];
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) });

    // 请求体带 stream:true
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(body.stream).toBe(true);
    // 事件顺序：reasoning_delta ×2 → reasoning_end → text_delta ×2
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_delta', 'reasoning_end', 'text_start', 'text_delta', 'text_delta', 'text_end']);
    expect(events[1]).toEqual({ type: 'reasoning_delta', delta: '先想' });
    expect(events[5]).toEqual({ type: 'text_delta', delta: '答案是' });
    // 最终响应以 completed 权威载荷为准（与非流式契约同构）
    expect(result.text).toBe('答案是 42。');
    expect(result.reasoning).toBe('先想清楚再答');
    expect(result.finishReason).toBe('completed');
    expect(result.usage).toEqual({ promptTokens: 93, completionTokens: 14 });
  });

  it('SSE 帧跨 chunk 截断时正确缓冲分帧（reasoning-first 顺序不受网络分片影响）', async () => {
    const payload = [
      frame('response.reasoning_text.delta', { delta: '思考中' }),
      frame('response.reasoning_text.done', {}),
      frame('response.output_text.delta', { delta: '正文' }),
      frame('response.completed', { response: COMPLETED_PAYLOAD }),
    ].join('');
    // 在帧中间切两刀（含 \r\n 行尾混用）
    const cut1 = payload.indexOf('data:') + 8;
    const cut2 = payload.indexOf('output_text');
    const mixed = payload.replace('\n\n', '\r\n\r\n');
    const fetchMock = vi.fn(async () => sseResponse([mixed.slice(0, cut1), mixed.slice(cut1, cut2), mixed.slice(cut2)]));
    vi.stubGlobal('fetch', fetchMock);

    const events: AiStreamEvent[] = [];
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) });
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_end', 'text_start', 'text_delta', 'text_end']);
    expect(result.text).toBe('答案是 42。');
  });

  it('连续 *.done 只发一次 reasoning_end；done 后新 delta 重新激活（多段 thinking 语义）', async () => {
    const frames = [
      frame('response.reasoning_text.delta', { delta: '第一段' }),
      frame('response.reasoning_text.done', {}),
      frame('response.reasoning_text.done', {}), // 重复 done：不重复发 end
      frame('response.reasoning_summary_text.delta', { delta: '第二段' }),
      frame('response.reasoning_summary_text.done', {}),
      frame('response.output_text.delta', { delta: '答' }),
      frame('response.completed', { response: COMPLETED_PAYLOAD }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    const events: AiStreamEvent[] = [];
    await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) });
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_end', 'reasoning_start', 'reasoning_delta', 'reasoning_end', 'text_start', 'text_delta', 'text_end']);
  });

  it('无 completed 帧：抛出 STREAM_CLOSED_WITHOUT_TERMINAL 协议错误（reasoning 无 done 时收尾补发 reasoning_end）', async () => {
    const frames = [
      frame('response.reasoning_text.delta', { delta: '思考被掐断' }),
      frame('response.output_text.delta', { delta: '半截正文' }),
      // 上游异常：没有 *.done 也没有 response.completed
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])))
    const events: AiStreamEvent[] = [];
    const error = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) })
      .then(() => null, (err: unknown) => err);
    expect(events[0].type).toBe('reasoning_start');
    expect(events[1]).toEqual({ type: 'reasoning_delta', delta: '思考被掐断' });
    // 收尾补发 reasoning_end（前端计时冻结），已开始的正文随后补发 text_end
    expect(events.at(-2)).toEqual({ type: 'reasoning_end' });
    expect(events.at(-1)).toEqual({ type: 'text_end' });
    expect(error).toBeInstanceOf(AiClientError);
    expect((error as AiClientError).message).toBe('STREAM_CLOSED_WITHOUT_TERMINAL');
    expect((error as AiClientError).statusCode).toBe(502);
  });


  it('reasoning-only 流式（无任何 output_text）：正文为空且不抛错，reasoning 透传', async () => {
    const frames = [
      frame('response.reasoning_text.delta', { delta: '只思考' }),
      frame('response.reasoning_text.done', {}),
      frame('response.completed', {
        response: { status: 'completed', output: [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: '只思考' }], summary: [] }] },
      }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    const events: AiStreamEvent[] = [];
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) });
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'reasoning_end']);
    expect(result.text).toBe('');
    expect(result.reasoning).toBe('只思考');
  });

  it('无 onEvent：保持非流式（body 不带 stream:true），返回 JSON 解析', async () => {
    const fetchMock = vi.fn(async () => jsonBodyResponse({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '普通回复' }] }],
      usage: { input_tokens: 5, output_tokens: 2 },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q' });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(body.stream).toBeUndefined();
    expect(result.text).toBe('普通回复');
    expect(result.reasoning).toBeUndefined();
  });

  it('请求流式但上游返回 JSON（不支持流式）：不回调任何事件，按非流式解析', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonBodyResponse({
      status: 'completed',
      output: [
        { type: 'reasoning', content: [{ type: 'reasoning_text', text: '一次性思考' }], summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: '一次性正文' }] },
      ],
    })));
    const events: AiStreamEvent[] = [];
    const result = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) });
    expect(events).toEqual([]);
    expect(result.text).toBe('一次性正文');
    expect(result.reasoning).toBe('一次性思考');
  });

  it('流式全程为空（无 completed 无增量）：维持 502 未返回内容', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frame('response.created', { response: {} })])));
    const events: AiStreamEvent[] = [];
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
    expect(events).toEqual([]);
  });
});

describe('callAi responses 失败终态归一化（MAJOR-1）', () => {
  it('流式 error 事件（event: error）→ 拒绝 502；已发真实增量不回滚，但绝不把半截文本当成功返回', async () => {
    const frames = [
      frame('response.reasoning_text.delta', { delta: '思考到一半' }),
      frame('response.output_text.delta', { delta: '半截正文' }),
      frame('error', { type: 'error', code: 'server_error', message: 'provider exploded' }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    const events: AiStreamEvent[] = [];
    const error = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: (event) => events.push(event) })
      .then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(AiClientError);
    expect((error as AiClientError).statusCode).toBe(502);
    // 真实增量按到达顺序照发（不回滚）；错误掐断后收尾补发 reasoning_end/text_end（计时冻结），整体按失败收尾
    expect(events.map((e) => e.type)).toEqual(['reasoning_start', 'reasoning_delta', 'text_start', 'text_delta', 'reasoning_end', 'text_end']);
    // 错误 message 只含归一化描述，绝不泄漏 raw body / API key
    expect((error as AiClientError).message).not.toContain('provider exploded');
    expect((error as AiClientError).message).not.toContain(CONFIG.apiKey);
  });

  it('data.type=error（默认 message 事件送达的失败帧）→ 同样拒绝 502', async () => {
    const frames = [
      frame('response.output_text.delta', { delta: '部分正文' }),
      frame('message', { type: 'error', code: 'invalid_request_error', message: 'bad prompt' }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: () => undefined })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
  });

  it('response.failed 事件（携带 status=failed 的 response）→ 拒绝 502', async () => {
    const frames = [
      frame('response.output_text.delta', { delta: '半截' }),
      frame('response.failed', { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom' } } }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: () => undefined })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
  });

  it('response.completed status=failed → 拒绝；绝不回退累积文本当成功', async () => {
    const frames = [
      frame('response.reasoning_text.delta', { delta: '想了一半' }),
      frame('response.output_text.delta', { delta: '半截正文' }),
      frame('response.completed', { response: { status: 'failed', error: { code: 'server_error', message: 'boom' }, output: [{ type: 'message', content: [{ type: 'output_text', text: '半截正文' }] }] } }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: () => undefined })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
  });

  it('response.completed status=incomplete → 拒绝', async () => {
    const frames = [
      frame('response.output_text.delta', { delta: '半截正文' }),
      frame('response.completed', { response: { status: 'incomplete' } }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: () => undefined })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
  });

  it('response.completed stop_reason=content_filter → 拒绝（completed 终态 stop_reason 与 status 同构校验）', async () => {
    const frames = [
      frame('response.output_text.delta', { delta: '被过滤的正文' }),
      frame('response.completed', { response: { status: 'completed', stop_reason: 'content_filter' } }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])));
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: () => undefined })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
  });

  it('非流式 JSON status=failed（含部分 output_text/usage）→ 拒绝，不得当成功落库', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonBodyResponse({
      status: 'failed',
      error: { code: 'server_error', message: 'boom' },
      output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: '半截正文' }] }],
      usage: { input_tokens: 5, output_tokens: 3 },
    })));
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q' })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
  });

  it('非流式 JSON status=incomplete → 拒绝', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonBodyResponse({ status: 'incomplete', output_text: '半截' })));
    await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q' })).rejects.toMatchObject({
      constructor: AiClientError,
      statusCode: 502,
    });
  });

  it('非流式 JSON stop_reason=refusal / content_filter → 拒绝', async () => {
    for (const stop_reason of ['refusal', 'content_filter']) {
      vi.stubGlobal('fetch', vi.fn(async () => jsonBodyResponse({ status: 'completed', stop_reason })));
      await expect(callAi(CONFIG, { purpose: 'test', userPrompt: 'q' })).rejects.toMatchObject({
        constructor: AiClientError,
        statusCode: 502,
      });
    }
  });

  it('无 completed 无任何失败信号的纯断流 → 拒绝 STREAM_CLOSED_WITHOUT_TERMINAL', async () => {
    const frames = [
      frame('response.output_text.delta', { delta: '纯断流半截' }),
    ];
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([frames.join('')])))
    const error = await callAi(CONFIG, { purpose: 'test', userPrompt: 'q', onEvent: () => undefined })
      .then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(AiClientError);
    expect((error as AiClientError).message).toBe('STREAM_CLOSED_WITHOUT_TERMINAL');
    expect((error as AiClientError).statusCode).toBe(502);
  });

});
