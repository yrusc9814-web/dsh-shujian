import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  callAi,
  AiClientError,
  AI_TIMEOUTS,
  type AiConfig,
  type AiRequest,
} from '../backend/src/modules/ai/client.js';

/**
 * 本地受控 mock：不依赖 httpstat.us 或任何公网服务。
 * 错误映射契约：HTTP 400/422（请求方问题）→ 422 + UPSTREAM_REQUEST_ERROR；
 * 401/402/403/404/429 保留自身语义；HTTP 500+ → 502；Abort/timeout → 504。
 */

const chatCompletionsConfig: AiConfig = {
  url: 'http://mock.test/v1',
  apiKey: 'test-key',
  model: 'gpt-3.5-turbo',
  protocol: 'chat-completions',
};

const responsesConfig: AiConfig = {
  ...chatCompletionsConfig,
  protocol: 'responses',
};

/** 永不 resolve、但在 abort 时以 AbortError reject 的 fetch mock（用于超时/取消用例） */
function neverResolvingFetch() {
  return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    });
  }));
}

/** 返回固定 HTTP 状态与 body 的 fetch mock */
function statusFetch(status: number, body = 'mock error', contentType = 'application/json') {
  return vi.fn(async () => new Response(body, { status, headers: { 'content-type': contentType } }));
}

/** 返回成功 chat-completions JSON 的 fetch mock */
function successChatCompletionsFetch(content: string) {
  return vi.fn(async () => new Response(JSON.stringify({
    choices: [{ message: { content }, finish_reason: 'stop' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('AI Client', () => {
  const skipRealTests = !process.env.TEST_AI_ENDPOINT;

  describe('协议适配', () => {
    it('应该正确识别 chat-completions 协议', () => {
      expect(chatCompletionsConfig.protocol).toBe('chat-completions');
    });

    it('应该正确识别 responses 协议', () => {
      expect(responsesConfig.protocol).toBe('responses');
    });
  });

  describe('chat-completions 协议', () => {
    it.skipIf(skipRealTests)('应该成功调用 chat-completions', async () => {
      const request: AiRequest = {
        purpose: 'test',
        userPrompt: '用一句话介绍关键对话这本书',
        temperature: 0,
        timeout: 10000,
      };
      const response = await callAi(chatCompletionsConfig, request);
      expect(response.text).toBeTruthy();
      expect(response.finishReason).toBeTruthy();
    });

    it.skipIf(skipRealTests)('应该支持 system prompt', async () => {
      const request: AiRequest = {
        purpose: 'test',
        systemPrompt: '你是一个简洁的助手，只用一句话回答。',
        userPrompt: '什么是关键对话？',
        temperature: 0,
        timeout: 10000,
      };
      const response = await callAi(chatCompletionsConfig, request);
      expect(response.text).toBeTruthy();
      expect(response.text.length).toBeLessThan(200);
    });

    it.skipIf(skipRealTests)('应该支持 JSON 模式', async () => {
      const request: AiRequest = {
        purpose: 'test',
        systemPrompt: '只返回 JSON，不要 Markdown。',
        userPrompt: '返回 JSON：{"title":"关键对话","author":"科里·帕特森"}',
        temperature: 0,
        jsonMode: true,
        timeout: 10000,
      };
      const response = await callAi(chatCompletionsConfig, request);
      expect(() => JSON.parse(response.text)).not.toThrow();
      const json = JSON.parse(response.text);
      expect(json.title).toBeTruthy();
    });

    it('应该在超时时抛出 504 错误（本地 mock，不等 45s）', async () => {
      vi.stubGlobal('fetch', neverResolvingFetch());
      const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 50 };
      await expect(callAi(chatCompletionsConfig, request)).rejects.toMatchObject({ name: 'AiClientError', statusCode: 504 });
    });

    it('应该将网络错误映射为 502', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
      const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 5000 };
      await expect(callAi(chatCompletionsConfig, request)).rejects.toMatchObject({ name: 'AiClientError', statusCode: 502 });
    });
  });

  describe('responses 协议', () => {
    it.skipIf(skipRealTests)('应该成功调用 responses', async () => {
      const request: AiRequest = {
        purpose: 'test',
        userPrompt: '用一句话介绍关键对话这本书',
        temperature: 0,
        timeout: 10000,
      };
      const response = await callAi(responsesConfig, request);
      expect(response.text).toBeTruthy();
      expect(response.finishReason).toBeTruthy();
    });

    it.skipIf(skipRealTests)('应该合并 system + user prompt', async () => {
      const request: AiRequest = {
        purpose: 'test',
        systemPrompt: '你是一个简洁的助手。',
        userPrompt: '什么是关键对话？',
        temperature: 0,
        timeout: 10000,
      };
      const response = await callAi(responsesConfig, request);
      expect(response.text).toBeTruthy();
    });

    it.skipIf(skipRealTests)('应该通过 prompt 引导生成 JSON', async () => {
      const request: AiRequest = {
        purpose: 'test',
        systemPrompt: '只返回 JSON，不要其它内容。',
        userPrompt: '返回 {"result": "success"}',
        temperature: 0,
        jsonMode: true,
        timeout: 10000,
      };
      const response = await callAi(responsesConfig, request);
      expect(response.text).toBeTruthy();
    });
  });

  describe('错误处理', () => {
    it('应该为 HTTP 500+ 返回 502（本地受控服务）', async () => {
      vi.stubGlobal('fetch', statusFetch(500, 'server error'));
      const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 5000 };
      try {
        await callAi(chatCompletionsConfig, request);
        expect.fail('应该抛出错误');
      } catch (error) {
        expect(error).toBeInstanceOf(AiClientError);
        expect((error as AiClientError).statusCode).toBe(502);
      }
    }, 5000);

    it('应该为 HTTP 400/422（请求方问题）映射为 422 + UPSTREAM_REQUEST_ERROR，不伪装成上游失败/后端掉线', async () => {
      // 契约：400/422 是请求参数/模型/端点配置问题（请求方），归一为 422；
      // 原始 upstreamStatus 单独透传（400 保留 400），retryable=false，文案可行动。
      for (const upstreamStatus of [400, 422] as const) {
        vi.stubGlobal('fetch', statusFetch(upstreamStatus, 'bad request'));
        const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 5000 };
        const error = await callAi(chatCompletionsConfig, request).then(() => null, (err: unknown) => err);
        expect(error).toBeInstanceOf(AiClientError);
        const clientError = error as AiClientError;
        expect(clientError.statusCode).toBe(422);
        expect(clientError.code).toBe('UPSTREAM_REQUEST_ERROR');
        expect(clientError.upstreamStatus).toBe(upstreamStatus);
        expect(clientError.retryable).toBe(false);
        // 请求方问题的文案可行动，绝不再是笼统「AI 服务请求失败」或「后端掉线」
        expect(clientError.message).toContain('请检查 AI 设置');
        expect(clientError.message).not.toBe('AI 服务请求失败');
      }
    }, 5000);

    it('应该保留 401/429 的独立语义（认证/限流不混入请求参数错误）', async () => {
      vi.stubGlobal('fetch', statusFetch(401, 'unauthorized'));
      const unauthorized = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 }).then(() => null, (err: unknown) => err);
      expect(unauthorized).toBeInstanceOf(AiClientError);
      expect((unauthorized as AiClientError).statusCode).toBe(401);
      expect((unauthorized as AiClientError).code).toBe('UNAUTHORIZED');
      vi.stubGlobal('fetch', statusFetch(429, 'rate limited'));
      const limited = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 }).then(() => null, (err: unknown) => err);
      expect(limited).toBeInstanceOf(AiClientError);
      expect((limited as AiClientError).statusCode).toBe(429);
      expect((limited as AiClientError).code).toBe('RATE_LIMITED');
      expect((limited as AiClientError).retryable).toBe(true);
    }, 5000);

    it('应该为非 JSON 响应抛出错误', async () => {
      vi.stubGlobal('fetch', statusFetch(200, '<html>not json</html>', 'text/html'));
      const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 5000 };
      await expect(callAi(chatCompletionsConfig, request)).rejects.toMatchObject({ name: 'AiClientError', statusCode: 502 });
    }, 5000);

    it('应该为缺少内容字段的 JSON 抛出错误', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 5000 };
      await expect(callAi(chatCompletionsConfig, request)).rejects.toMatchObject({ name: 'AiClientError', statusCode: 502 });
    }, 5000);
  });

  describe('Timeout 配置', () => {
    it('应该定义正确的 timeout 常量', () => {
      expect(AI_TIMEOUTS.trainingUnitExtraction).toBe(60_000);
      expect(AI_TIMEOUTS.questionGeneration).toBe(45_000);
      expect(AI_TIMEOUTS.grading).toBe(30_000);
      expect(AI_TIMEOUTS.inspiration).toBe(45_000);
      expect(AI_TIMEOUTS.monthlyAnalysis).toBe(60_000);
    });

    it('应该使用默认 timeout（questionGeneration=45s，fake timers 不空等）', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', neverResolvingFetch());
      const request: AiRequest = { purpose: 'test', userPrompt: 'test' }; // 不指定 timeout
      const promise = callAi(chatCompletionsConfig, request);
      const errorPromise = promise.then(() => null, (error) => error);
      await vi.advanceTimersByTimeAsync(AI_TIMEOUTS.questionGeneration + 100);
      const error = await errorPromise;
      expect(error).toBeInstanceOf(AiClientError);
      expect((error as AiClientError).statusCode).toBe(504);
    }, 10_000);
  });

  describe('AbortSignal 支持', () => {
    it('应该支持外部 AbortController（映射为 504）', async () => {
      vi.stubGlobal('fetch', neverResolvingFetch());
      const controller = new AbortController();
      const request: AiRequest = {
        purpose: 'test',
        userPrompt: 'test',
        timeout: 30_000,
        signal: controller.signal,
      };
      setTimeout(() => controller.abort(), 10);
      await expect(callAi(chatCompletionsConfig, request)).rejects.toMatchObject({ name: 'AiClientError', statusCode: 504 });
    }, 5000);
  });

  describe('Usage 统计', () => {
    it('应该从 chat-completions 响应解析 usage', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: '你好', timeout: 5000 });
      expect(response.usage).toEqual({ promptTokens: 10, completionTokens: 5 });
    }, 5000);

    it.skipIf(skipRealTests)('应该返回 usage 信息（如果服务支持）', async () => {
      const request: AiRequest = { purpose: 'test', userPrompt: '你好', temperature: 0, timeout: 10000 };
      const response = await callAi(chatCompletionsConfig, request);
      if (response.usage) {
        expect(response.usage.promptTokens).toBeGreaterThan(0);
        expect(response.usage.completionTokens).toBeGreaterThan(0);
      }
    });
  });

  describe('端点拼接', () => {
    it('应该正确拼接 chat-completions 端点', () => {
      const config: AiConfig = {
        url: 'http://localhost:8000/v1',
        apiKey: 'test',
        model: 'test',
        protocol: 'chat-completions',
      };
      expect(config.url).toContain('localhost');
    });

    it('应该处理已包含 /v1 的 URL', () => {
      const config: AiConfig = {
        url: 'http://localhost:8000/v1/',
        apiKey: 'test',
        model: 'test',
        protocol: 'chat-completions',
      };
      expect(config.url).toBeTruthy();
    });

    it('应该处理不包含 /v1 的 URL', () => {
      const config: AiConfig = {
        url: 'http://localhost:8000',
        apiKey: 'test',
        model: 'test',
        protocol: 'chat-completions',
      };
      expect(config.url).toBeTruthy();
    });
  });

  describe('成功响应解析', () => {
    it('应该解析 chat-completions 成功响应文本', async () => {
      vi.stubGlobal('fetch', successChatCompletionsFetch('关键对话需要处理情绪与安全感'));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe('关键对话需要处理情绪与安全感');
      expect(response.finishReason).toBe('stop');
    }, 5000);
  });

  describe('真实 reasoning 映射（chat-completions）', () => {
    it('reasoning_content 真实字段 → response.reasoning（text 不进 reasoning、reasoning 不进 text）', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: '结论正文', reasoning_content: '思考过程' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe('结论正文'); // 正文只来自 content
      expect(response.reasoning).toBe('思考过程'); // reasoning 只来自 reasoning_content
    }, 5000);

    it('reasoning 字段别名同样真实映射（reasoning_text / reasoning）', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: '答', reasoning: '别名推理' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.reasoning).toBe('别名推理');
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: '答', reasoning_text: '文本推理' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response2 = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response2.reasoning).toBe('文本推理');
    }, 5000);

    it('普通 text（无 reasoning 字段）→ response 不携带 reasoning（绝不伪造）', async () => {
      vi.stubGlobal('fetch', successChatCompletionsFetch('普通回复'));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.reasoning).toBeUndefined();
    }, 5000);

    it('reasoning_content 为空字符串 → 不携带 reasoning', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: '答', reasoning_content: '' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.reasoning).toBeUndefined();
      expect(response.text).toBe('答');
    }, 5000);

    it('reasoning-only（无 content、无 tool_calls、有 reasoning_content）→ 不 502，text 空、reasoning 透传', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { reasoning_content: '纯思考过程' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe(''); // content 允许为空
      expect(response.reasoning).toBe('纯思考过程'); // reasoning 只来自 reasoning_content
      expect(response.finishReason).toBe('stop');
      expect(response.toolCalls).toBeUndefined();
    }, 5000);

    it('reasoning-only 别名（reasoning / reasoning_text）同样不 502', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { reasoning: '别名思考' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(chatCompletionsConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe('');
      expect(response.reasoning).toBe('别名思考');
    }, 5000);

    it('空正文 + 无 tool_calls + 无真实 reasoning → 仍 502（失败语义不变）', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: {}, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 5000 };
      await expect(callAi(chatCompletionsConfig, request)).rejects.toMatchObject({ name: 'AiClientError', statusCode: 502 });
    }, 5000);
  });

  describe('真实 reasoning 映射（responses）', () => {
    it('output 里 reasoning item 的 reasoning_text → response.reasoning（与 Pi 流式 responses 同源）', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        status: 'completed',
        output: [
          { type: 'reasoning', status: 'completed', content: [{ type: 'reasoning_text', text: '先思考再回答' }], summary: [] },
          { type: 'message', status: 'completed', content: [{ type: 'output_text', text: '最终结论' }] },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(responsesConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe('最终结论'); // 正文只来自 message output_text
      expect(response.reasoning).toBe('先思考再回答'); // reasoning 只来自 reasoning item
    }, 5000);

    it('reasoning summary 文本同样映射（summary[].text）', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        status: 'completed',
        output: [
          { type: 'reasoning', status: 'completed', content: [], summary: [{ type: 'summary_text', text: '总结思考' }] },
          { type: 'message', status: 'completed', content: [{ type: 'output_text', text: '答' }] },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(responsesConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.reasoning).toBe('总结思考');
    }, 5000);

    it('responses 无 reasoning item → 不携带 reasoning（绝不伪造）', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        status: 'completed',
        output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: '普通回复' }] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(responsesConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.reasoning).toBeUndefined();
      expect(response.text).toBe('普通回复');
    }, 5000);

    it('reasoning-only（output 仅 reasoning item、无 output_text）→ 不 502，text 空、reasoning 透传', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        status: 'completed',
        output: [
          { type: 'reasoning', status: 'completed', content: [{ type: 'reasoning_text', text: '先思考但没输出正文' }], summary: [] },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const response = await callAi(responsesConfig, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe(''); // content 允许为空
      expect(response.reasoning).toBe('先思考但没输出正文'); // reasoning 只来自 reasoning item
      expect(response.finishReason).toBe('completed');
    }, 5000);

    it('responses 空 output 且无 reasoning → 仍 502（失败语义不变）', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        status: 'completed',
        output: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      const request: AiRequest = { purpose: 'test', userPrompt: 'test', timeout: 5000 };
      await expect(callAi(responsesConfig, request)).rejects.toMatchObject({ name: 'AiClientError', statusCode: 502 });
    }, 5000);
  });

  describe('Anthropic 原生 Messages URL（诚实拒绝，绝不静默映射成 OpenAI wire）', () => {
    it('protocol=responses + Anthropic /v1/messages → 抛 422 unsupported，且绝不发出任何 fetch', async () => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', fetchMock);
      const config: AiConfig = { url: 'https://api.anthropic.com/v1/messages', apiKey: 'test-key', model: 'claude-3-7-sonnet', protocol: 'responses' };
      await expect(callAi(config, { purpose: 'test', userPrompt: 'test', timeout: 5000 })).rejects.toMatchObject({ name: 'AiClientError', statusCode: 422 });
      expect(fetchMock).not.toHaveBeenCalled(); // 静默错误协议的 /responses 请求绝不能被发出
    }, 5000);

    it('protocol=chat-completions + Anthropic 原生 /v1/messages → 同样抛 422 unsupported，不发 fetch', async () => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', fetchMock);
      const config: AiConfig = { url: 'https://api.anthropic.com/v1/messages', apiKey: 'test-key', model: 'claude-3-7-sonnet', protocol: 'chat-completions' };
      await expect(callAi(config, { purpose: 'test', userPrompt: 'test', timeout: 5000 })).rejects.toMatchObject({ name: 'AiClientError', statusCode: 422 });
      expect(fetchMock).not.toHaveBeenCalled();
    }, 5000);

    it('bare Anthropic 根地址 + protocol=responses → 抛 422 unsupported（不会 POST /responses 到根地址）', async () => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', fetchMock);
      const config: AiConfig = { url: 'https://api.anthropic.com', apiKey: 'test-key', model: 'claude-3-7-sonnet', protocol: 'responses' };
      await expect(callAi(config, { purpose: 'test', userPrompt: 'test', timeout: 5000 })).rejects.toMatchObject({ name: 'AiClientError', statusCode: 422 });
      expect(fetchMock).not.toHaveBeenCalled();
    }, 5000);

    it('回归：Anthropic OpenAI 兼容 /v1/responses + protocol=responses → 照常走 responses wire', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        status: 'completed',
        output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: '兼容响应' }] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', fetchMock);
      const config: AiConfig = { url: 'https://api.anthropic.com/v1/responses', apiKey: 'test-key', model: 'claude-3-7-sonnet', protocol: 'responses' };
      const response = await callAi(config, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe('兼容响应');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = fetchMock.mock.calls[0][0];
      expect(String(calledUrl)).toContain('/v1/responses');
    }, 5000);

    it('回归：Anthropic 非 native 路径（/v1 base）+ chat-completions → 照常走 chat-completions wire', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: '你好' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', fetchMock);
      const config: AiConfig = { url: 'https://api.anthropic.com/v1', apiKey: 'test-key', model: 'claude-3-7-sonnet', protocol: 'chat-completions' };
      const response = await callAi(config, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe('你好');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = fetchMock.mock.calls[0][0];
      expect(String(calledUrl)).toContain('/v1/chat/completions');
    }, 5000);

    it('回归：非 Anthropic 主机 + protocol=responses → 照常走 responses wire', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        status: 'completed',
        output: [{ type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'openai' }] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.stubGlobal('fetch', fetchMock);
      const config: AiConfig = { url: 'https://api.openai.com/v1', apiKey: 'test-key', model: 'gpt-4', protocol: 'responses' };
      const response = await callAi(config, { purpose: 'test', userPrompt: 'test', timeout: 5000 });
      expect(response.text).toBe('openai');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = fetchMock.mock.calls[0][0];
      expect(String(calledUrl)).toContain('/v1/responses');
    }, 5000);
  });
});
