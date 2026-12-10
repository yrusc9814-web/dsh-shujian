/**
 * 可选轻量 AI HTTP 客户端回归测试（VAN-232 / T-008）。
 *
 * 只从 `../index` 导入全部公开 API，确保对外出口完整。
 * 覆盖：配置解析与缺 Key、3 厂商 × 3 场景成功路径、容错 JSON 围栏、评分一致性、
 * 3 轮对练、超时 / 取消 / 状态码 / 网络，以及安全红线专项（假密钥绝不外泄）。
 * 所有中文弯引号一律使用 `\uXXXX` 转义书写（对齐 `src/evidence` 测试约定）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AI_ERROR_CODES,
  AI_PROVIDERS,
  DEFAULT_AI_BASE_URLS,
  DEFAULT_AI_MODELS,
  DEFAULT_AI_TIMEOUT_MS,
  MAX_AI_TIMEOUT_MS,
  MAX_ROLEPLAY_ROUNDS,
  passageCompanionInputSchema,
  passageCompanionResultSchema,
  resolveAiConfig,
  roleplayTurnInputSchema,
  roleplayTurnResultSchema,
  subjectiveGradeInputSchema,
  subjectiveGradeResultSchema,
  buildAiRequest,
  extractAiResponseText,
  performAiRequest,
  resolveHostAiFetch,
  createAiClient,
  extractAiJsonPayload,
  formatSafeAiErrorLog,
  AiClientError,
  type AiAbortSignal,
  type AiClient,
  type AiClientConfig,
  type AiFetchLike,
  type AiFetchRequestInit,
  type AiFetchResponse,
  type PassageCompanionInput,
  type RoleplayRound,
  type RoleplayTurnInput,
  type SubjectiveGradeInput,
} from '../index';

/** 假密钥占位符（安全专项专用，绝不使用真实密钥）。 */
const SECRET = 'sk-secret-test-9999';

/** 三个厂商的测试配置（key 均为假密钥占位符）。 */

/** 构造 200 响应（text 返回给定字符串）。 */
function okResponse(text: string): AiFetchResponse {
  return { status: 200, text: async () => text };
}

/** 构造固定状态码响应。 */
function statusResponse(status: number, body = ''): AiFetchResponse {
  return { status, text: async () => body };
}

/** 把 vi.fn 包装成可注入的 AiFetchLike。 */
function asFetchLike(fn: ReturnType<typeof vi.fn>): AiFetchLike {
  return fn as unknown as AiFetchLike;
}

/** 段落伴读合法输入。 */
function passageInput(): PassageCompanionInput {
  return {
    bookTitle: '《围城》',
    chapterTitle: '第三章',
    selectedPassage: '围在城里的人想逃出来，城外的人想冲进去。',
    question: '这句话想表达什么？',
    surroundingContext: '方鸿渐与朋友闲谈时的感慨。',
  };
}

/** 主观题评分合法输入。 */
function gradeInput(): SubjectiveGradeInput {
  return {
    questionPrompt: '结合原文分析作者的比喻手法。',
    referenceAnswer: '作者用围城比喻婚姻与职业困境。',
    rubric: ['指出围城比喻', '结合原文', '有自己的理解'],
    evidenceQuote: '围在城里的人想逃出来。',
    userAnswer: '作者把婚姻比作围城，城内外的人互相羡慕。',
  };
}

/** 对练回合合法输入。 */
function roleplayInput(round: RoleplayRound, history: RoleplayTurnInput['history'] = []): RoleplayTurnInput {
  return {
    bookTitle: '《三国演义》',
    scenarioTitle: '舌战群儒',
    scenarioContext: '诸葛亮出使东吴，面对群儒质疑。',
    goal: '说服孙权联刘抗曹',
    rubric: ['观点明确', '引用原文'],
    history,
    userMessage: '曹操虽强，但北方士兵不习水战。',
    round,
  };
}

/** 期望的段落伴读结果。 */
const PASSAGE_RESULT = { answer: '这句话讲的是人对处境的不满与互相羡慕。', keyTakeaway: '处境围城。' };

/** 期望的评分结果。 */
const GRADE_RESULT = {
  score: 8,
  passed: true,
  feedback: '比喻指认准确，理解到位。',
  strengths: ['点出围城比喻'],
  gaps: ['可再引用原文'],
};

/** 期望的进行中对练结果。 */
const ROLEPLAY_ONGOING = { completed: false, round: 1, opponentReply: '水军虽弱，荆州可练。' };

/** 期望的终局复盘结果。 */
const ROLEPLAY_FINAL = {
  completed: true,
  round: 3,
  score: 7,
  highlight: '抓住北方士兵不习水战的弱点。',
  improvement: '可补充联盟的具体利益。',
};

/** 用厂商信封包裹模型文本。 */
function envelopeFor(provider: AiClientConfig['provider'], modelText: string): string {
  if (provider === 'openai_compatible') {
    return JSON.stringify({ choices: [{ message: { content: modelText } }] });
  }
  if (provider === 'gemini') {
    return JSON.stringify({
      candidates: [{ content: { parts: [{ text: modelText }] } }],
    });
  }
  return JSON.stringify({ content: [{ type: 'text', text: modelText }] });
}

/** 断言 promise 被拒绝并返回 AiClientError。 */
async function expectAiError(promise: Promise<unknown>): Promise<AiClientError> {
  return (await promise.then(
    () => {
      throw new Error('expected the promise to reject');
    },
    (error: unknown) => error as AiClientError,
  )) as AiClientError;
}

describe('AI_ERROR_CODES / AI_PROVIDERS / 常量', () => {
  it('AI_ERROR_CODES 固定顺序包含 6 个 ai 错误码', () => {
    expect([...AI_ERROR_CODES]).toEqual([
      'ai.key_missing',
      'ai.auth_expired',
      'ai.too_busy',
      'ai.timeout',
      'ai.network',
      'ai.parse_failed',
    ]);
  });

  it('AI_PROVIDERS 固定顺序包含 3 个厂商', () => {
    expect([...AI_PROVIDERS]).toEqual(['openai_compatible', 'gemini', 'anthropic']);
  });

  it('默认模型 / 基础 URL / 超时 / 轮数上限符合契约', () => {
    expect(DEFAULT_AI_MODELS).toEqual({
      openai_compatible: 'gpt-4o-mini',
      gemini: 'gemini-2.5-flash',
      anthropic: 'claude-sonnet-4-5',
    });
    expect(DEFAULT_AI_BASE_URLS).toEqual({
      openai_compatible: 'https://api.openai.com/v1',
      gemini: 'https://generativelanguage.googleapis.com/v1beta',
      anthropic: 'https://api.anthropic.com',
    });
    expect(DEFAULT_AI_TIMEOUT_MS).toBe(20_000);
    expect(MAX_AI_TIMEOUT_MS).toBe(120_000);
    expect(MAX_ROLEPLAY_ROUNDS).toBe(3);
  });
});

describe('AiClientError 安全红线', () => {
  it('message 只能来自静态中文安全表，六个错误码逐一对应', () => {
    const expectedMessages: Record<string, string> = {
      'ai.key_missing': 'AI 密钥未填写，已在发出请求前停止。',
      'ai.auth_expired': 'AI 授权已失效，请重新填写密钥。',
      'ai.too_busy': 'AI 服务繁忙，请稍后再试。',
      'ai.timeout': 'AI 请求超时或已取消。',
      'ai.network': 'AI 网络请求失败或上游返回异常状态。',
      'ai.parse_failed': 'AI 返回内容无法解析为约定的 JSON 结构。',
    };
    for (const code of AI_ERROR_CODES) {
      const error = new AiClientError(code, 'openai_compatible');
      expect(error.message).toBe(expectedMessages[code]);
      expect(error.name).toBe('AiClientError');
      expect(error.code).toBe(code);
      expect(error.retryable).toBe(code === 'ai.key_missing' || code === 'ai.auth_expired' ? false : true);
      expect(error.statusCode).toBeUndefined();
      expect(error instanceof Error).toBe(true);
    }
  });

  it('statusCode 仅在 100..599 整数时定义，非法值静默忽略（两侧分支）', () => {
    const withStatus = new AiClientError('ai.too_busy', 'gemini', { statusCode: 429 });
    expect(withStatus.statusCode).toBe(429);
    const invalidTooHigh = new AiClientError('ai.too_busy', 'gemini', { statusCode: 600 });
    expect(invalidTooHigh.statusCode).toBeUndefined();
    const invalidFraction = new AiClientError('ai.too_busy', 'gemini', { statusCode: 404.5 });
    expect(invalidFraction.statusCode).toBeUndefined();
    const invalidZero = new AiClientError('ai.too_busy', 'gemini', { statusCode: 99 });
    expect(invalidZero.statusCode).toBeUndefined();
    const withoutOptions = new AiClientError('ai.too_busy', 'gemini');
    expect(withoutOptions.statusCode).toBeUndefined();
    const undefinedStatus = new AiClientError('ai.too_busy', 'gemini', { statusCode: undefined });
    expect(undefinedStatus.statusCode).toBeUndefined();
  });

  it('toJSON() 固定 6 键且 statusCode 缺省时为 null', () => {
    const plain = new AiClientError('ai.timeout', 'anthropic');
    expect(plain.toJSON()).toEqual({
      name: 'AiClientError',
      code: 'ai.timeout',
      provider: 'anthropic',
      statusCode: null,
      retryable: true,
      message: 'AI 请求超时或已取消。',
    });
    const withStatus = new AiClientError('ai.auth_expired', 'anthropic', { statusCode: 403 });
    expect(withStatus.toJSON()).toEqual({
      name: 'AiClientError',
      code: 'ai.auth_expired',
      provider: 'anthropic',
      statusCode: 403,
      retryable: false,
      message: 'AI 授权已失效，请重新填写密钥。',
    });
    expect(Object.keys(withStatus.toJSON())).toHaveLength(6);
  });

  it('实例上只有 code/provider/retryable（statusCode 合法时才有）且没有 cause', () => {
    const plain = new AiClientError('ai.network', 'openai_compatible');
    expect(Object.keys(plain).sort()).toEqual(['code', 'provider', 'retryable']);
    expect(Object.hasOwn(plain, 'cause')).toBe(false);
    expect((plain as { cause?: unknown }).cause).toBeUndefined();
    const withStatus = new AiClientError('ai.network', 'openai_compatible', { statusCode: 502 });
    expect(Object.keys(withStatus).sort()).toEqual(['code', 'provider', 'retryable', 'statusCode']);
  });
});

describe('resolveAiConfig 配置解析', () => {
  it('缺省 model / baseUrl / timeoutMs 时使用厂商默认值', () => {
    for (const provider of AI_PROVIDERS) {
      const resolved = resolveAiConfig({ provider, apiKey: SECRET });
      expect(resolved.model).toBe(DEFAULT_AI_MODELS[provider]);
      expect(resolved.baseUrl).toBe(DEFAULT_AI_BASE_URLS[provider]);
      expect(resolved.timeoutMs).toBe(DEFAULT_AI_TIMEOUT_MS);
      expect(resolved.fetch).toBeUndefined();
      expect(resolved.signal).toBeUndefined();
    }
  });

  it('自定义 model / baseUrl / timeoutMs 生效：model 与 baseUrl 保存 trim 后的值', () => {
    const resolved = resolveAiConfig({
      provider: 'openai_compatible',
      apiKey: SECRET,
      model: ' my-model ',
      baseUrl: 'https://proxy.example.com/v1///',
      timeoutMs: 5_000,
    });
    expect(resolved.model).toBe('my-model');
    expect(resolved.baseUrl).toBe('https://proxy.example.com/v1');
    expect(resolved.timeoutMs).toBe(5_000);
  });

  it('带首尾空白的 model / baseUrl 被 trim（含末尾斜杠剥离）', () => {
    const resolved = resolveAiConfig({
      provider: 'openai_compatible',
      apiKey: SECRET,
      model: '  gpt-4o-mini  ',
      baseUrl: '  https://proxy.example.com/v1/  ',
    });
    expect(resolved.model).toBe('gpt-4o-mini');
    expect(resolved.baseUrl).toBe('https://proxy.example.com/v1');
  });

  it('model / baseUrl 空白回落默认，apiKey 原样保留不 trim', () => {
    const rawKey = '  spaced-key  ';
    const resolved = resolveAiConfig({
      provider: 'gemini',
      apiKey: rawKey,
      model: '   ',
      baseUrl: '\n\t',
    });
    expect(resolved.model).toBe(DEFAULT_AI_MODELS.gemini);
    expect(resolved.baseUrl).toBe(DEFAULT_AI_BASE_URLS.gemini);
    expect(resolved.apiKey).toBe(rawKey);
  });

  it('timeoutMs 为 0 / 负数 / 小数 / 超上限 / NaN 都回落默认', () => {
    for (const bad of [0, -1, 1.5, 120_001, Number.NaN]) {
      const resolved = resolveAiConfig({ provider: 'anthropic', apiKey: SECRET, timeoutMs: bad });
      expect(resolved.timeoutMs).toBe(DEFAULT_AI_TIMEOUT_MS);
    }
    expect(
      resolveAiConfig({ provider: 'anthropic', apiKey: SECRET, timeoutMs: 120_000 }).timeoutMs,
    ).toBe(120_000);
    expect(
      resolveAiConfig({ provider: 'anthropic', apiKey: SECRET, timeoutMs: 1 }).timeoutMs,
    ).toBe(1);
  });

  it('fetch 与 signal 注入后进入快照', () => {
    const fetchLike = asFetchLike(vi.fn());
    const signal: AiAbortSignal = { aborted: false };
    const resolved = resolveAiConfig({
      provider: 'openai_compatible',
      apiKey: SECRET,
      fetch: fetchLike,
      signal,
    });
    expect(resolved.fetch).toBe(fetchLike);
    expect(resolved.signal).toBe(signal);
  });
});

describe('输入与结果 Schema', () => {
  it('passageCompanionInputSchema 接受合法输入并拒绝多余字段', () => {
    expect(passageCompanionInputSchema.safeParse(passageInput()).success).toBe(true);
    const extra = { ...passageInput(), surprise: 1 };
    expect(passageCompanionInputSchema.safeParse(extra).success).toBe(false);
    expect(
      passageCompanionInputSchema.safeParse({ ...passageInput(), question: '   ' }).success,
    ).toBe(false);
  });

  it('passageCompanionResultSchema 要求 answer 非空并拒绝多余字段', () => {
    expect(passageCompanionResultSchema.safeParse(PASSAGE_RESULT).success).toBe(true);
    expect(
      passageCompanionResultSchema.safeParse({ answer: '', keyTakeaway: 'x' }).success,
    ).toBe(false);
    expect(
      passageCompanionResultSchema.safeParse({ ...PASSAGE_RESULT, extra: 1 }).success,
    ).toBe(false);
  });

  it('subjectiveGradeInputSchema 要求 rubric 至少 1 项', () => {
    expect(subjectiveGradeInputSchema.safeParse(gradeInput()).success).toBe(true);
    expect(
      subjectiveGradeInputSchema.safeParse({ ...gradeInput(), rubric: [] }).success,
    ).toBe(false);
    expect(
      subjectiveGradeInputSchema.safeParse({ ...gradeInput(), rubric: ['  '] }).success,
    ).toBe(false);
  });

  it('subjectiveGradeResultSchema 的 superRefine 强制 passed === (score >= 7)', () => {
    expect(subjectiveGradeResultSchema.safeParse(GRADE_RESULT).success).toBe(true);
    expect(
      subjectiveGradeResultSchema.safeParse({ ...GRADE_RESULT, score: 6, passed: true }).success,
    ).toBe(false);
    expect(
      subjectiveGradeResultSchema.safeParse({ ...GRADE_RESULT, score: 8, passed: false }).success,
    ).toBe(false);
  });

  it('roleplayTurnInputSchema 校验 round 与 history 结构', () => {
    expect(roleplayTurnInputSchema.safeParse(roleplayInput(1)).success).toBe(true);
    expect(roleplayTurnInputSchema.safeParse(roleplayInput(4 as RoleplayRound)).success).toBe(false);
    expect(
      roleplayTurnInputSchema.safeParse({
        ...roleplayInput(1),
        history: [{ role: 'king', content: 'x' }],
      }).success,
    ).toBe(false);
    expect(
      roleplayTurnInputSchema.safeParse({ ...roleplayInput(1), userMessage: '' }).success,
    ).toBe(false);
  });

  it('roleplayTurnResultSchema 按入参 round 生成字面量校验', () => {
    expect(roleplayTurnResultSchema(1).safeParse(ROLEPLAY_ONGOING).success).toBe(true);
    expect(
      roleplayTurnResultSchema(2).safeParse({ ...ROLEPLAY_ONGOING, round: 1 }).success,
    ).toBe(false);
    expect(roleplayTurnResultSchema(2).safeParse(ROLEPLAY_FINAL).success).toBe(false);
    expect(roleplayTurnResultSchema(3).safeParse(ROLEPLAY_FINAL).success).toBe(true);
    expect(roleplayTurnResultSchema(3).safeParse(ROLEPLAY_ONGOING).success).toBe(false);
    expect(
      roleplayTurnResultSchema(3).safeParse({ ...ROLEPLAY_FINAL, score: 7.5 }).success,
    ).toBe(false);
    expect(
      roleplayTurnResultSchema(3).safeParse({ ...ROLEPLAY_FINAL, score: 11 }).success,
    ).toBe(false);
  });
});

describe('buildAiRequest 三厂商认证与 URL（安全红线）', () => {
  it('openai_compatible：Bearer 头 + chat/completions + json_object', () => {
    const resolved = resolveAiConfig({ provider: 'openai_compatible', apiKey: SECRET });
    const request = buildAiRequest(resolved, { system: 'sys', user: 'usr' });
    expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(request.headers['content-type']).toBe('application/json');
    expect(Object.keys(request.headers)).toEqual(['authorization', 'content-type']);
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body.model).toBe('gpt-4o-mini');
    expect(body.messages).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'usr' },
    ]);
    expect(body.temperature).toBe(0.4);
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('gemini：密钥只进 x-goog-api-key 头，URL 与 body 绝不出现密钥或 key=', () => {
    const resolved = resolveAiConfig({ provider: 'gemini', apiKey: SECRET });
    const request = buildAiRequest(resolved, { system: 'sys', user: 'usr' });
    expect(request.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(request.headers['x-goog-api-key']).toBe(SECRET);
    expect(request.headers['content-type']).toBe('application/json');
    expect(request.url.includes(SECRET)).toBe(false);
    expect(request.url.includes('key=')).toBe(false);
    expect(request.url.includes('apiKey')).toBe(false);
    expect(request.body.includes(SECRET)).toBe(false);
    expect(request.body.toLowerCase().includes('key=')).toBe(false);
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body.generationConfig).toEqual({
      temperature: 0.4,
      responseMimeType: 'application/json',
    });
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'sys' }] });
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'usr' }] }]);
  });

  it('gemini：model 特殊字符会被 encodeURIComponent，密钥仍不出 URL', () => {
    const resolved = resolveAiConfig({ provider: 'gemini', apiKey: SECRET, model: 'a b/c' });
    const request = buildAiRequest(resolved, { system: 'sys', user: 'usr' });
    expect(request.url.includes('a%20b%2Fc')).toBe(true);
    expect(request.url.includes(SECRET)).toBe(false);
  });

  it('anthropic：x-api-key + anthropic-version + /v1/messages + max_tokens', () => {
    const resolved = resolveAiConfig({ provider: 'anthropic', apiKey: SECRET });
    const request = buildAiRequest(resolved, { system: 'sys', user: 'usr' });
    expect(request.url).toBe('https://api.anthropic.com/v1/messages');
    expect(request.headers['x-api-key']).toBe(SECRET);
    expect(request.headers['anthropic-version']).toBe('2023-06-01');
    expect(request.headers['content-type']).toBe('application/json');
    expect(Object.keys(request.headers)).toEqual(['x-api-key', 'anthropic-version', 'content-type']);
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body.max_tokens).toBe(1024);
    expect(body.temperature).toBe(0.4);
    expect(body.system).toBe('sys');
    expect(body.messages).toEqual([{ role: 'user', content: 'usr' }]);
  });

  it('缺 Key（空 / 全空白）在任何 fetch 之前抛 ai.key_missing', () => {
    for (const badKey of ['', '   ', '\n\t']) {
      const resolved = resolveAiConfig({ provider: 'gemini', apiKey: badKey });
      expect(() => buildAiRequest(resolved, { system: 's', user: 'u' })).toThrowError(AiClientError);
      try {
        buildAiRequest(resolved, { system: 's', user: 'u' });
        expect.unreachable('should have thrown');
      } catch (error) {
        expect((error as AiClientError).code).toBe('ai.key_missing');
        expect((error as AiClientError).provider).toBe('gemini');
        expect((error as AiClientError).retryable).toBe(false);
        expect((error as AiClientError).message).toBe('AI 密钥未填写，已在发出请求前停止。');
      }
    }
  });

  it('provider 运行时坏值走 switch default 抛 ai.network', () => {
    const resolved = resolveAiConfig({ provider: 'openai_compatible', apiKey: SECRET });
    const broken = { ...resolved, provider: 'made_up' as AiClientConfig['provider'] };
    expect(() => buildAiRequest(broken, { system: 's', user: 'u' })).toThrowError(AiClientError);
    try {
      buildAiRequest(broken, { system: 's', user: 'u' });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as AiClientError).code).toBe('ai.network');
      expect((error as AiClientError).provider).toBe('made_up');
    }
  });
});

describe('extractAiResponseText 响应文本提取', () => {
  const resolvedFor = (provider: AiClientConfig['provider']) =>
    resolveAiConfig({ provider, apiKey: SECRET });

  it('openai：choices[0].message.content', () => {
    const payload = JSON.parse(envelopeFor('openai_compatible', '{"a":1}')) as unknown;
    expect(extractAiResponseText(resolvedFor('openai_compatible'), payload)).toBe('{"a":1}');
  });

  it('openai：缺 choices / 空数组 / content 非字符串或空白 → null', () => {
    expect(extractAiResponseText(resolvedFor('openai_compatible'), {})).toBeNull();
    expect(extractAiResponseText(resolvedFor('openai_compatible'), { choices: [] })).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('openai_compatible'), { choices: [{ message: {} }] }),
    ).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('openai_compatible'), {
        choices: [{ message: { content: '   ' } }],
      }),
    ).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('openai_compatible'), { choices: [{ message: 5 }] }),
    ).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('openai_compatible'), { choices: 'nope' }),
    ).toBeNull();
  });

  it('gemini：candidates[0].content.parts 的 text 片段按序拼接', () => {
    const payload = {
      candidates: [{ content: { parts: [{ text: '{"a":' }, { text: '1}' }, { other: true }] } }],
    };
    expect(extractAiResponseText(resolvedFor('gemini'), payload)).toBe('{"a":1}');
  });

  it('gemini：缺 candidates / 空 parts / parts 非数组 → null', () => {
    expect(extractAiResponseText(resolvedFor('gemini'), {})).toBeNull();
    expect(extractAiResponseText(resolvedFor('gemini'), { candidates: [] })).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('gemini'), { candidates: [{ content: {} }] }),
    ).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('gemini'), { candidates: [{ content: { parts: [] } }] }),
    ).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('gemini'), { candidates: [{ content: { parts: 7 } }] }),
    ).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('gemini'), { candidates: [{ content: 3 }] }),
    ).toBeNull();
    expect(extractAiResponseText(resolvedFor('gemini'), { candidates: 9 })).toBeNull();
  });

  it('anthropic：content[] 中 type=text 的片段拼接（保留纯空白分段）', () => {
    const payload = {
      content: [
        { type: 'text', text: '{"a":' },
        { type: 'tool_use', text: '不应出现' },
        { type: 'text', text: '1}' },
        { type: 'text', text: '   ' },
      ],
    };
    expect(extractAiResponseText(resolvedFor('anthropic'), payload)).toBe('{"a":1}   ');
  });

  it('anthropic / gemini：多块含空格片段拼接后保留块间空白', () => {
    const anthropicPayload = {
      content: [
        { type: 'text', text: 'Hello' },
        { type: 'text', text: ' ' },
        { type: 'text', text: 'world' },
      ],
    };
    expect(extractAiResponseText(resolvedFor('anthropic'), anthropicPayload)).toBe('Hello world');

    const geminiPayload = {
      candidates: [
        {
          content: {
            parts: [{ text: ' 你好' }, { text: '\n' }, { text: '世界 ' }],
          },
        },
      ],
    };
    expect(extractAiResponseText(resolvedFor('gemini'), geminiPayload)).toBe(' 你好\n世界 ');
  });

  it('gemini：纯空白分段拼接后 trim 为空仍判 null', () => {
    const payload = {
      candidates: [{ content: { parts: [{ text: ' ' }, { text: '\n' }, { text: '  ' }] } }],
    };
    expect(extractAiResponseText(resolvedFor('gemini'), payload)).toBeNull();
  });

  it('anthropic：缺 content / content 非数组 / 无文本片段 → null', () => {
    expect(extractAiResponseText(resolvedFor('anthropic'), {})).toBeNull();
    expect(extractAiResponseText(resolvedFor('anthropic'), { content: 4 })).toBeNull();
    expect(extractAiResponseText(resolvedFor('anthropic'), { content: [] })).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('anthropic'), { content: [{ type: 'text', text: ' ' }] }),
    ).toBeNull();
    expect(
      extractAiResponseText(resolvedFor('anthropic'), { content: [{ type: 'text' }] }),
    ).toBeNull();
  });

  it('provider 运行时坏值 → null（不抛）', () => {
    const broken = { ...resolvedFor('openai_compatible'), provider: 'x' as AiClientConfig['provider'] };
    expect(extractAiResponseText(broken, { choices: [{ message: { content: 't' } }] })).toBeNull();
  });
});

describe('createAiClient 三厂商 × 三场景成功路径', () => {
  type Scenario = 'passage' | 'grade' | 'roleplay';

  /** 调用对应场景方法。 */
  function callScenario(client: AiClient, scenario: Scenario, round: RoleplayRound = 1): Promise<unknown> {
    if (scenario === 'passage') {
      return client.askPassageCompanion(passageInput());
    }
    if (scenario === 'grade') {
      return client.gradeSubjectiveAnswer(gradeInput());
    }
    return client.runRoleplayTurn(roleplayInput(round));
  }

  /** 场景期望结果与断言（含 prompt 关键词断言）。 */
  async function expectScenarioSuccess(
    provider: AiClientConfig['provider'],
    scenario: Scenario,
    round: RoleplayRound = 1,
  ): Promise<void> {
    const fetchFn = vi.fn(async (_url: string, _init: AiFetchRequestInit) =>
      okResponse(envelopeFor(provider, JSON.stringify(scenario === 'passage'
        ? PASSAGE_RESULT
        : scenario === 'grade'
          ? GRADE_RESULT
          : round === 3
            ? ROLEPLAY_FINAL
            : ROLEPLAY_ONGOING))),
    );
    const client = createAiClient({ provider, apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const result = (await callScenario(client, scenario, round)) as Record<string, unknown>;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, AiFetchRequestInit];

    if (provider === 'openai_compatible') {
      expect(url).toBe('https://api.openai.com/v1/chat/completions');
      expect(init.headers.authorization).toBe(`Bearer ${SECRET}`);
      const body = JSON.parse(init.body) as { messages: { content: string }[] };
      expect(body.messages[1]!.content.length).toBeGreaterThan(0);
    } else if (provider === 'gemini') {
      expect(url).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
      );
      expect(init.headers['x-goog-api-key']).toBe(SECRET);
      expect(url.includes(SECRET)).toBe(false);
      expect(url.includes('key=')).toBe(false);
      expect(init.body.includes(SECRET)).toBe(false);
    } else {
      expect(url).toBe('https://api.anthropic.com/v1/messages');
      expect(init.headers['x-api-key']).toBe(SECRET);
      expect(init.headers['anthropic-version']).toBe('2023-06-01');
      const body = JSON.parse(init.body) as { system: string; max_tokens: number };
      expect(body.max_tokens).toBe(1024);
      expect(body.system.length).toBeGreaterThan(0);
    }

    if (scenario === 'passage') {
      expect(result).toEqual(PASSAGE_RESULT);
    } else if (scenario === 'grade') {
      expect(result).toEqual(GRADE_RESULT);
    } else if (round === 3) {
      expect(result).toEqual(ROLEPLAY_FINAL);
    } else {
      expect(result).toEqual({ completed: false, round, opponentReply: '水军虽弱，荆州可练。' });
    }
  }

  it('矩阵 3×3：九个成功用例（URL / headers / body / 结果严格相等）', async () => {
    for (const provider of AI_PROVIDERS) {
      await expectScenarioSuccess(provider, 'passage');
      await expectScenarioSuccess(provider, 'grade');
      await expectScenarioSuccess(provider, 'roleplay', 1);
    }
  });

  it('对练 round 3 返回终局复盘', async () => {
    await expectScenarioSuccess('openai_compatible', 'roleplay', 3);
  });

  it('场景 prompt 包含书目 / 情境 / 目标与最近一轮 userMessage', async () => {
    const fetchFn = vi.fn(async () =>
      okResponse(
        envelopeFor(
          'openai_compatible',
          JSON.stringify({ completed: false, round: 2, opponentReply: '继续。' }),
        ),
      ),
    );
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    await client.runRoleplayTurn(
      roleplayInput(2, [
        { role: 'user', content: '第一轮发言' },
        { role: 'opponent', content: '第一轮对手回复' },
      ]),
    );
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, AiFetchRequestInit];
    const body = JSON.parse(init.body) as { messages: { content: string }[] };
    const userPrompt = body.messages[1]!.content;
    expect(userPrompt).toContain('舌战群儒');
    expect(userPrompt).toContain('说服孙权联刘抗曹');
    expect(userPrompt).toContain('曹操虽强，但北方士兵不习水战。');
    expect(userPrompt).toContain('第一轮对手回复');
    expect(userPrompt).toContain('观点明确');
  });

  it('返回对象被 Object.freeze 冻结，且公开配置不含明文密钥', () => {
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET });
    expect(Object.isFrozen(client)).toBe(true);
    expect(Object.isFrozen(client.config)).toBe(true);
    expect(client.config.provider).toBe('openai_compatible');
    expect(client.config.model.length).toBeGreaterThan(0);
    expect(client.config.timeoutMs).toBe(20_000);
    // 安全红线：公开配置 / 整体序列化都不许出现明文密钥。
    expect(Object.keys(client.config).sort()).toEqual(['baseUrl', 'model', 'provider', 'timeoutMs']);
    expect('apiKey' in (client.config as unknown as Record<string, unknown>)).toBe(false);
    expect(JSON.stringify(client.config)).not.toContain(SECRET);
    expect(JSON.stringify(client)).not.toContain(SECRET);
  });
});

describe('extractAiJsonPayload 容错解析', () => {
  it('纯 JSON 对象 / 嵌套对象 / JSON 数组直接解析', () => {
    expect(extractAiJsonPayload('{"a":1}')).toEqual({ a: 1 });
    expect(extractAiJsonPayload('{"a":{"b":[1,2]}}')).toEqual({ a: { b: [1, 2] } });
    expect(extractAiJsonPayload('[1,2,3]')).toEqual([1, 2, 3]);
  });

  it('```json 围栏 / 无语言围栏 / 前后有解释文字均取第一个围栏内文本', () => {
    expect(extractAiJsonPayload('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractAiJsonPayload('```\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(extractAiJsonPayload('说明文字\n```json\n{"a":3}\n```\n尾注')).toEqual({ a: 3 });
  });

  it('空串 / 无花括号 / 非法 JSON / 只有尾括号 → null（绝不抛）', () => {
    expect(extractAiJsonPayload('')).toBeNull();
    expect(extractAiJsonPayload('   \n\t ')).toBeNull();
    expect(extractAiJsonPayload('没有任何花括号的普通文本')).toBeNull();
    expect(extractAiJsonPayload('{"a":1')).toBeNull();
    expect(extractAiJsonPayload('{"a":,}')).toBeNull();
    expect(extractAiJsonPayload('只有}没有{')).toBeNull();
  });

  it('围栏内坏 JSON → null；场景层面围栏内坏 JSON → ai.parse_failed', async () => {
    expect(extractAiJsonPayload('```json\n{bad json}\n```')).toBeNull();
    const fetchFn = vi.fn(async () =>
      okResponse(envelopeFor('openai_compatible', '```json\n{bad json}\n```')),
    );
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.gradeSubjectiveAnswer(gradeInput()));
    expect(error.code).toBe('ai.parse_failed');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('场景层面：```json 围栏包裹的评分 JSON 也能成功', async () => {
    const fenced = '```json\n' + JSON.stringify(GRADE_RESULT) + '\n```';
    const fetchFn = vi.fn(async () => okResponse(envelopeFor('openai_compatible', fenced)));
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const result = await client.gradeSubjectiveAnswer(gradeInput());
    expect(result).toEqual(GRADE_RESULT);
  });

  it('多余字段（strictObject）与缺字段 → ai.parse_failed', async () => {
    const withExtra = { ...GRADE_RESULT, bonus: 1 };
    const fetchExtra = vi.fn(async () =>
      okResponse(envelopeFor('openai_compatible', JSON.stringify(withExtra))),
    );
    const clientExtra = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchExtra) });
    const errorExtra = await expectAiError(clientExtra.gradeSubjectiveAnswer(gradeInput()));
    expect(errorExtra.code).toBe('ai.parse_failed');

    const missing = { score: 8, passed: true, feedback: 'x', strengths: [] };
    const fetchMissing = vi.fn(async () =>
      okResponse(envelopeFor('openai_compatible', JSON.stringify(missing))),
    );
    const clientMissing = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchMissing) });
    const errorMissing = await expectAiError(clientMissing.gradeSubjectiveAnswer(gradeInput()));
    expect(errorMissing.code).toBe('ai.parse_failed');
  });

  it('上游信封本身是畸形 JSON（含密钥也不外泄）→ ai.parse_failed', async () => {
    const fetchFn = vi.fn(async () =>
      okResponse(`{"choices": broken ${SECRET} no json`),
    );
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.askPassageCompanion(passageInput()));
    expect(error.code).toBe('ai.parse_failed');
    expect(error.message.includes(SECRET)).toBe(false);
    expect(error.message.includes('choices')).toBe(false);
  });

  it('上游信封合法但无模型文本 → ai.parse_failed', async () => {
    const fetchFn = vi.fn(async () => okResponse(JSON.stringify({ unexpected: true })));
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.askPassageCompanion(passageInput()));
    expect(error.code).toBe('ai.parse_failed');
  });
});

describe('输入校验在 fetch 之前（fetch 0 次）', () => {
  it('缺 Key（空 / 全空白 / 换行制表）→ ai.key_missing 且 fetch 0 次', async () => {
    for (const badKey of ['', '   ', '\n\t']) {
      const fetchFn = vi.fn(async () => okResponse('{}'));
      const client = createAiClient({ provider: 'openai_compatible', apiKey: badKey, fetch: asFetchLike(fetchFn) });
      const error = await expectAiError(client.askPassageCompanion(passageInput()));
      expect(error.code).toBe('ai.key_missing');
      expect(error.retryable).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(0);
    }
  });

  it('非法场景输入（rubric 为空）→ ai.parse_failed 且 fetch 0 次', async () => {
    const fetchFn = vi.fn(async () => okResponse('{}'));
    const client = createAiClient({ provider: 'gemini', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.gradeSubjectiveAnswer({ ...gradeInput(), rubric: [] }));
    expect(error.code).toBe('ai.parse_failed');
    expect(fetchFn).toHaveBeenCalledTimes(0);
  });

  it('伴读输入缺必填字段 → ai.parse_failed 且 fetch 0 次', async () => {
    const fetchFn = vi.fn(async () => okResponse('{}'));
    const client = createAiClient({ provider: 'anthropic', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.askPassageCompanion({ ...passageInput(), question: ' ' }));
    expect(error.code).toBe('ai.parse_failed');
    expect(fetchFn).toHaveBeenCalledTimes(0);
  });

  it('伴读可选字段缺省与提供两种形态都合法（prompt 分支覆盖）', async () => {
    const fetchFn = vi.fn(async () =>
      okResponse(envelopeFor('openai_compatible', JSON.stringify({ answer: '不带可选字段的回答。' }))),
    );
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    // 不带 chapterTitle / surroundingContext。
    const minimal = await client.askPassageCompanion({
      bookTitle: '《活着》',
      selectedPassage: '人是为活着本身而活着的。',
      question: '这句话怎么理解？',
    });
    expect(minimal.answer).toBe('不带可选字段的回答。');
    const body = JSON.parse((fetchFn.mock.calls[0] as unknown as [string, AiFetchRequestInit])[1].body) as {
      messages: { content: string }[];
    };
    expect(body.messages[1]!.content).not.toContain('章节：');
    expect(body.messages[1]!.content).not.toContain('上下文：');
    // 带可选字段（走 3×3 矩阵已覆盖），这里无需重复断言内容。
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('评分一致性（passed === score >= 7）', () => {
  /** 构造返回指定评分结果的场景客户端。 */
  async function gradeWith(result: Record<string, unknown>): Promise<AiClientError | null> {
    const fetchFn = vi.fn(async () => okResponse(envelopeFor('openai_compatible', JSON.stringify(result))));
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    try {
      await client.gradeSubjectiveAnswer(gradeInput());
      return null;
    } catch (error) {
      return error as AiClientError;
    }
  }

  it('score 7 passed true → 成功；score 6 passed true → ai.parse_failed', async () => {
    expect(await gradeWith({ ...GRADE_RESULT, score: 7, passed: true })).toBeNull();
    const error = await gradeWith({ ...GRADE_RESULT, score: 6, passed: true });
    expect(error?.code).toBe('ai.parse_failed');
  });

  it('score 8 passed false → ai.parse_failed', async () => {
    const error = await gradeWith({ ...GRADE_RESULT, score: 8, passed: false });
    expect(error?.code).toBe('ai.parse_failed');
  });

  it('score 11 / -1 / 7.5 → ai.parse_failed', async () => {
    expect((await gradeWith({ ...GRADE_RESULT, score: 11 }))?.code).toBe('ai.parse_failed');
    expect((await gradeWith({ ...GRADE_RESULT, score: -1 }))?.code).toBe('ai.parse_failed');
    expect((await gradeWith({ ...GRADE_RESULT, score: 7.5 }))?.code).toBe('ai.parse_failed');
  });

  it('strengths 非数组 → ai.parse_failed', async () => {
    const error = await gradeWith({ ...GRADE_RESULT, strengths: 'not-array' });
    expect(error?.code).toBe('ai.parse_failed');
  });
});

describe('3 轮线性对练', () => {
  /** 用指定上游文本跑一轮对练。 */
  async function roleplayWith(
    round: RoleplayRound,
    history: RoleplayTurnInput['history'],
    modelText: string,
  ): Promise<{ result?: unknown; error?: AiClientError; calls: number; body?: string }> {
    const fetchFn = vi.fn(async () => okResponse(envelopeFor('openai_compatible', modelText)));
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    try {
      const result = await client.runRoleplayTurn(roleplayInput(round, history));
      return { result, calls: fetchFn.mock.calls.length, body: (fetchFn.mock.calls[0] as unknown as [string, AiFetchRequestInit])[1].body };
    } catch (error) {
      return { error: error as AiClientError, calls: fetchFn.mock.calls.length };
    }
  }

  it('round 1 / 2 返回 completed:false，round 3 返回终局复盘', async () => {
    const round1 = await roleplayWith(1, [], JSON.stringify(ROLEPLAY_ONGOING));
    expect(round1.result).toEqual({ completed: false, round: 1, opponentReply: '水军虽弱，荆州可练。' });
    const round2 = await roleplayWith(2, [], JSON.stringify({ ...ROLEPLAY_ONGOING, round: 2 }));
    expect(round2.result).toEqual({ completed: false, round: 2, opponentReply: '水军虽弱，荆州可练。' });
    const round3 = await roleplayWith(3, [], JSON.stringify(ROLEPLAY_FINAL));
    expect(round3.result).toEqual(ROLEPLAY_FINAL);
  });

  it('round 2 但模型返回 round:1 → ai.parse_failed', async () => {
    const outcome = await roleplayWith(2, [], JSON.stringify(ROLEPLAY_ONGOING));
    expect(outcome.error?.code).toBe('ai.parse_failed');
  });

  it('round 3 但模型返回 completed:false → ai.parse_failed', async () => {
    const outcome = await roleplayWith(3, [], JSON.stringify(ROLEPLAY_ONGOING));
    expect(outcome.error?.code).toBe('ai.parse_failed');
  });

  it('输入 round 为 4 / 0 → ai.parse_failed 且 fetch 0 次', async () => {
    const fetchFn = vi.fn(async () => okResponse('{}'));
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    for (const badRound of [4, 0]) {
      const error = await expectAiError(
        client.runRoleplayTurn({ ...roleplayInput(1), round: badRound as RoleplayRound }),
      );
      expect(error.code).toBe('ai.parse_failed');
    }
    expect(fetchFn).toHaveBeenCalledTimes(0);
  });

  it('请求 body 包含 scenarioTitle / goal / 最近一轮 userMessage', async () => {
    const outcome = await roleplayWith(
      2,
      [{ role: 'opponent', content: '上一轮对手的话' }],
      JSON.stringify({ completed: false, round: 2, opponentReply: '好。' }),
    );
    expect(outcome.error).toBeUndefined();
    expect(outcome.body).toContain('舌战群儒');
    expect(outcome.body).toContain('说服孙权联刘抗曹');
    expect(outcome.body).toContain('曹操虽强，但北方士兵不习水战。');
  });

  it('对练输入不带 rubric / history 为空：prompt 不出现评分参考与历史', async () => {
    const fetchFn = vi.fn(async () =>
      okResponse(envelopeFor('openai_compatible', JSON.stringify(ROLEPLAY_ONGOING))),
    );
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    await client.runRoleplayTurn({
      bookTitle: '《三国演义》',
      scenarioTitle: '舌战群儒',
      scenarioContext: '诸葛亮出使东吴。',
      goal: '联吴抗曹',
      history: [],
      userMessage: '请赐教。',
      round: 1,
    });
    const body = JSON.parse(
      (fetchFn.mock.calls[0] as unknown as [string, AiFetchRequestInit])[1].body,
    ) as { messages: { content: string }[] };
    const userPrompt = body.messages[1]!.content;
    expect(userPrompt).not.toContain('评分参考：');
    expect(userPrompt).toContain('这是第 1 轮');
  });
});

describe('performAiRequest 传输层（超时 / 取消 / 状态码 / 网络）', () => {
  /** 构造带注入 fetch 的解析配置。 */
  function configWith(
    fetchFn: ReturnType<typeof vi.fn>,
    overrides: Partial<Parameters<typeof resolveAiConfig>[0]> = {},
  ) {
    return resolveAiConfig({
      provider: 'openai_compatible',
      apiKey: SECRET,
      fetch: asFetchLike(fetchFn),
      ...overrides,
    });
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('超时：fetch 永不 resolve，推进假定时器 → ai.timeout（retryable、无 statusCode）', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(() => new Promise<AiFetchResponse>(() => undefined));
    const config = configWith(fetchFn);
    const request = { url: 'https://x', headers: {}, body: '{}' };
    const pending = performAiRequest(config, request);
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
      expect(error.retryable).toBe(true);
      expect(error.statusCode).toBeUndefined();
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_AI_TIMEOUT_MS);
    await assertion;
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('自定义 timeoutMs 生效：提前推进只触发一次超时', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(() => new Promise<AiFetchResponse>(() => undefined));
    const config = configWith(fetchFn, { timeoutMs: 3_000 });
    const pending = performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
    });
    await vi.advanceTimersByTimeAsync(2_999);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it('外部 signal 预取消 → ai.timeout 且 fetch 0 次', async () => {
    const fetchFn = vi.fn(async () => okResponse('{}'));
    const config = configWith(fetchFn, { signal: { aborted: true } });
    const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
    expect(error.code).toBe('ai.timeout');
    expect(fetchFn).toHaveBeenCalledTimes(0);
  });

  it('飞行中取消（带 removeEventListener）→ ai.timeout 且清理被调用', async () => {
    let listener: (() => void) | null = null;
    const removeEventListener = vi.fn((type: 'abort', fn: () => void) => {
      expect(type).toBe('abort');
      expect(fn).toBe(listener);
    });
    const signal: AiAbortSignal = {
      get aborted() {
        return listener !== null && (signal as { abortedFlag?: boolean }).abortedFlag === true;
      },
      addEventListener: (type, fn) => {
        expect(type).toBe('abort');
        listener = fn;
      },
      removeEventListener: (type, fn) => removeEventListener(type, fn),
    };
    const fetchFn = vi.fn(() => new Promise<AiFetchResponse>(() => undefined));
    const config = configWith(fetchFn, { signal });
    const pending = performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
      expect(removeEventListener).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    (signal as { abortedFlag?: boolean }).abortedFlag = true;
    listener!();
    await assertion;
  });

  it('飞行中取消（只有 addEventListener，无 remove）→ ai.timeout（覆盖 remove === null 分支）', async () => {
    let listener: (() => void) | null = null;
    const signal = { aborted: false, addEventListener: (_type: 'abort', fn: () => void) => { listener = fn; } };
    const fetchFn = vi.fn(() => new Promise<AiFetchResponse>(() => undefined));
    const config = configWith(fetchFn, { signal: signal as unknown as AiAbortSignal });
    const pending = performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
    });
    await Promise.resolve();
    signal.aborted = true;
    listener!();
    await assertion;
  });

  it('无 addEventListener 的普通 signal（aborted: false）→ 请求正常成功', async () => {
    const fetchFn = vi.fn(async () => okResponse(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })));
    const config = configWith(fetchFn, { signal: { aborted: false } });
    const text = await performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    expect(text).toContain('ok');
  });

  it('响应回来后才取消（aborted 变 true）→ ai.timeout', async () => {
    const signal = { aborted: true } as { aborted: boolean } & Record<string, unknown>;
    // aborted 预检查会先抛 timeout，所以这里覆盖“响应回来后才取消”路径：
    // fetch resolve 之后、text 读取之前翻转 aborted。
    signal.aborted = false;
    let resolveFetch: ((response: AiFetchResponse) => void) | undefined;
    const controlledFetch = vi.fn(
      () =>
        new Promise<AiFetchResponse>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const config2 = configWith(controlledFetch, { signal: signal as unknown as AiAbortSignal });
    const pending = performAiRequest(config2, { url: 'https://x', headers: {}, body: '{}' });
    await Promise.resolve();
    await Promise.resolve();
    resolveFetch!(okResponse('{"late":true}'));
    signal.aborted = true;
    const error = await expectAiError(pending);
    expect(error.code).toBe('ai.timeout');
    expect(controlledFetch).toHaveBeenCalledTimes(1);
  });

  it('状态码映射：401 / 403 → auth_expired，429 → too_busy，408 → timeout，400 → network', async () => {
    const cases: readonly { status: number; code: AiClientError['code']; retryable?: boolean }[] = [
      { status: 401, code: 'ai.auth_expired', retryable: false },
      { status: 403, code: 'ai.auth_expired', retryable: false },
      { status: 429, code: 'ai.too_busy', retryable: true },
      { status: 408, code: 'ai.timeout', retryable: true },
      { status: 400, code: 'ai.network', retryable: true },
      { status: 404, code: 'ai.network', retryable: true },
    ];
    for (const testCase of cases) {
      const fetchFn = vi.fn(async () => statusResponse(testCase.status, ''));
      const config = configWith(fetchFn);
      const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
      expect(error.code).toBe(testCase.code);
      expect(error.statusCode).toBe(testCase.status);
      expect(error.retryable).toBe(testCase.retryable ?? true);
    }
  });

  it('5xx → ai.network（带 statusCode）', async () => {
    for (const status of [500, 503, 599]) {
      const fetchFn = vi.fn(async () => statusResponse(status, ''));
      const config = configWith(fetchFn);
      const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
      expect(error.code).toBe('ai.network');
      expect(error.statusCode).toBe(status);
    }
  });

  it('204 / 200 空 body / 空白 body → ai.parse_failed', async () => {
    for (const response of [statusResponse(204), okResponse(''), okResponse('   \n\t ')]) {
      const fetchFn = vi.fn(async () => response);
      const config = configWith(fetchFn);
      const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
      expect(error.code).toBe('ai.parse_failed');
      expect(error.statusCode).toBeUndefined();
    }
  });

  it('fetch reject（Error 含敏感文本）→ ai.network 且不透传内容', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error(`socket hang up ${SECRET}`);
    });
    const config = configWith(fetchFn);
    const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
    expect(error.code).toBe('ai.network');
    expect(error.message.includes(SECRET)).toBe(false);
    expect(error.message.includes('socket')).toBe(false);
    expect(Object.hasOwn(error, 'cause')).toBe(false);
  });

  it('fetch 同步 throw → ai.network', async () => {
    const fetchFn = vi.fn(() => {
      throw new Error('sync boom');
    });
    const config = configWith(fetchFn);
    const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
    expect(error.code).toBe('ai.network');
    expect(error.message.includes('sync')).toBe(false);
  });

  it('response.text() reject → ai.network', async () => {
    const fetchFn = vi.fn(async (): Promise<AiFetchResponse> => ({
      status: 200,
      text: async () => {
        throw new Error('stream broken');
      },
    }));
    const config = configWith(fetchFn);
    const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
    expect(error.code).toBe('ai.network');
    expect(error.message.includes('stream')).toBe(false);
  });

  it('200 响应头后 text() 挂起 → 超时仍触发 ai.timeout（不挂起）', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(async (): Promise<AiFetchResponse> => ({
      status: 200,
      text: () => new Promise<string>(() => undefined),
    }));
    const config = configWith(fetchFn, { timeoutMs: 4_000 });
    const pending = performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
      expect(error.statusCode).toBeUndefined();
      expect(error.message.includes('stream')).toBe(false);
    });
    await vi.advanceTimersByTimeAsync(4_000);
    await assertion;
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('200 响应头后 text() 挂起期间外部 abort → ai.timeout（清理监听）', async () => {
    let listener: (() => void) | null = null;
    let abortedFlag = false;
    const removeEventListener = vi.fn((_type: 'abort', fn: () => void) => {
      expect(fn).toBe(listener);
    });
    const signal: AiAbortSignal = {
      get aborted() {
        return abortedFlag;
      },
      addEventListener: (type, fn) => {
        expect(type).toBe('abort');
        listener = fn;
      },
      removeEventListener: (type, fn) => removeEventListener(type, fn),
    };
    const fetchFn = vi.fn(async (): Promise<AiFetchResponse> => ({
      status: 200,
      text: () => new Promise<string>(() => undefined),
    }));
    const config = configWith(fetchFn, { signal });
    const pending = performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
      expect(removeEventListener).toHaveBeenCalledTimes(1);
    });
    // 让 fetch 先 resolve、进入 text() 等待，再触发取消。
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
    abortedFlag = true;
    listener!();
    await assertion;
  });

  it('resolveHostAiFetch：node 环境返回函数；stub undefined 后返回 null', async () => {
    expect(typeof resolveHostAiFetch()).toBe('function');
    vi.stubGlobal('fetch', undefined);
    expect(resolveHostAiFetch()).toBeNull();
    vi.unstubAllGlobals();
    // 未注入 fetch 的 client 在宿主 fetch 缺失时 → ai.network。
    vi.stubGlobal('fetch', undefined);
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET });
    const error = await expectAiError(client.askPassageCompanion(passageInput()));
    expect(error.code).toBe('ai.network');
    vi.unstubAllGlobals();
  });

  it('宿主 setTimeout 缺失 → ai.network', async () => {
    vi.stubGlobal('setTimeout', undefined);
    const fetchFn = vi.fn(async () => okResponse('{}'));
    const config = configWith(fetchFn);
    const error = await expectAiError(performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' }));
    expect(error.code).toBe('ai.network');
    expect(fetchFn).toHaveBeenCalledTimes(0);
  });

  it('竞速晚到者被 settled 守卫忽略：超时先到，fetch 后返回不影响结果', async () => {
    vi.useFakeTimers();
    let resolveFetch: ((response: AiFetchResponse) => void) | undefined;
    const fetchFn = vi.fn(
      () =>
        new Promise<AiFetchResponse>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const config = configWith(fetchFn);
    const pending = performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
    });
    // 先推进定时器触发超时，再让 fetch 返回（晚到者应被忽略）。
    await vi.advanceTimersByTimeAsync(DEFAULT_AI_TIMEOUT_MS);
    resolveFetch!(okResponse('{"late":true}'));
    await assertion;
  });

  it('竞速晚到失败被守卫忽略：取消先到，fetch 后 reject 不影响结果', async () => {
    let listener: (() => void) | null = null;
    const signal = { aborted: false, addEventListener: (_type: 'abort', fn: () => void) => { listener = fn; } };
    let rejectFetch: ((reason?: unknown) => void) | undefined;
    const fetchFn = vi.fn(
      () =>
        new Promise<AiFetchResponse>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );
    const config = configWith(fetchFn, { signal: signal as unknown as AiAbortSignal });
    const pending = performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    const assertion = expectAiError(pending).then((error) => {
      expect(error.code).toBe('ai.timeout');
    });
    await Promise.resolve();
    listener!();
    rejectFetch!(new Error('late network failure'));
    await assertion;
  });

  it('clearTimeout 缺失时收尾判空跳过：请求仍成功', async () => {
    vi.stubGlobal('clearTimeout', undefined);
    const fetchFn = vi.fn(async () =>
      okResponse(JSON.stringify({ choices: [{ message: { content: 'no-clear' } }] })),
    );
    const config = configWith(fetchFn);
    const text = await performAiRequest(config, { url: 'https://x', headers: {}, body: '{}' });
    expect(text).toContain('no-clear');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('围栏未闭合（只有开头 ```）→ 走花括号兜底或 null', () => {
    // 围栏未闭合且无花括号 → null。
    expect(extractAiJsonPayload('```json\n没有闭合围栏也没有花括号')).toBeNull();
    // 围栏未闭合但正文本身是 JSON → 兜底解析花括号。
    expect(extractAiJsonPayload('```json\n{"open":true}')).toEqual({ open: true });
  });

  it('单行无换行围栏（```json{"a":1}）→ 正确截取正文', () => {
    expect(extractAiJsonPayload('```json{"a":1}```')).toEqual({ a: 1 });
    expect(extractAiJsonPayload('```{"a":2}```')).toEqual({ a: 2 });
  });

  it('围栏内为空（```json```）→ null', () => {
    expect(extractAiJsonPayload('```json```')).toBeNull();
    expect(extractAiJsonPayload('``````')).toBeNull();
  });
});

describe('formatSafeAiErrorLog 日志安全出口', () => {
  it('AiClientError 输出结构化行（statusCode 缺省为 -）', () => {
    const plain = new AiClientError('ai.too_busy', 'gemini');
    expect(formatSafeAiErrorLog(plain)).toBe('[ai] provider=gemini code=ai.too_busy status=- retryable=true');
    const withStatus = new AiClientError('ai.auth_expired', 'anthropic', { statusCode: 403 });
    expect(formatSafeAiErrorLog(withStatus)).toBe(
      '[ai] provider=anthropic code=ai.auth_expired status=403 retryable=false',
    );
  });

  it('非 AiClientError（Error / string / null / 带敏感 message 的对象）→ 固定字符串', () => {
    const fixed = '[ai] provider=unknown code=ai.network status=- retryable=false';
    expect(formatSafeAiErrorLog(new Error(`${SECRET} leaked message`))).toBe(fixed);
    expect(formatSafeAiErrorLog(SECRET)).toBe(fixed);
    expect(formatSafeAiErrorLog(null)).toBe(fixed);
    expect(formatSafeAiErrorLog(undefined)).toBe(fixed);
    expect(formatSafeAiErrorLog({ message: `Bearer ${SECRET}` })).toBe(fixed);
    expect(formatSafeAiErrorLog(42)).toBe(fixed);
    const err = new Error(`${SECRET} leaked message`);
    expect(formatSafeAiErrorLog(err).includes(SECRET)).toBe(false);
    expect(formatSafeAiErrorLog(err).includes('Bearer')).toBe(false);
  });
});

describe('安全红线专项：假密钥绝不外泄', () => {
  /** 汇总错误的一切文本载体并断言假密钥 / 头名不出现。 */
  function assertNoLeak(error: AiClientError): void {
    const haystacks = [
      error.message,
      JSON.stringify(error),
      JSON.stringify(error.toJSON()),
      formatSafeAiErrorLog(error),
      String(error.stack),
    ];
    for (const text of haystacks) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain('Bearer');
      expect(text).not.toContain('x-api-key');
      expect(text).not.toContain('x-goog-api-key');
      expect(text).not.toContain('authorization');
    }
    expect(Object.hasOwn(error, 'cause')).toBe(false);
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  }

  it('401 回显敏感 body：message / toJSON / 日志 / stack 均无密钥与头名', async () => {
    const leakingBody = JSON.stringify({
      error: {
        message: `Incorrect API key provided: ${SECRET}`,
        authorization: `Bearer ${SECRET}`,
      },
    });
    const fetchFn = vi.fn(async () => statusResponse(401, leakingBody));
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.askPassageCompanion(passageInput()));
    expect(error.code).toBe('ai.auth_expired');
    expect(error.statusCode).toBe(401);
    assertNoLeak(error);
  });

  it('fetch reject 的 Error.message 含密钥与头名：全部载体均不外泄', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error(`Authorization: Bearer ${SECRET}; x-api-key: ${SECRET}`);
    });
    const client = createAiClient({ provider: 'gemini', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.gradeSubjectiveAnswer(gradeInput()));
    expect(error.code).toBe('ai.network');
    assertNoLeak(error);
  });

  it('畸形 JSON 响应体里塞密钥：parse_failed 不外泄', async () => {
    const fetchFn = vi.fn(async () => okResponse(`{"candidates": [broken ${SECRET} x-api-key`));
    const client = createAiClient({ provider: 'gemini', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.runRoleplayTurn(roleplayInput(1)));
    expect(error.code).toBe('ai.parse_failed');
    assertNoLeak(error);
  });

  it('缺 Key 抛错：message 固定文案、不含任何请求内容', async () => {
    const fetchFn = vi.fn(async () => okResponse('{}'));
    const client = createAiClient({ provider: 'anthropic', apiKey: '', fetch: asFetchLike(fetchFn) });
    const error = await expectAiError(client.runRoleplayTurn(roleplayInput(3)));
    expect(error.code).toBe('ai.key_missing');
    expect(fetchFn).toHaveBeenCalledTimes(0);
    assertNoLeak(error);
  });

  it('三种厂商错误对象实例键集合均符合红线（statusCode 仅合法时存在）', () => {
    const withStatus = new AiClientError('ai.network', 'openai_compatible', { statusCode: 500 });
    expect(Object.keys(withStatus).sort()).toEqual(['code', 'provider', 'retryable', 'statusCode']);
    const plain = new AiClientError('ai.parse_failed', 'gemini');
    expect(Object.keys(plain).sort()).toEqual(['code', 'provider', 'retryable']);
  });
});

describe('多轮调用互不缓存', () => {
  it('同一 client 连续调用每次恰好一次 fetch（无状态）', async () => {
    const fetchFn = vi.fn(async () =>
      okResponse(envelopeFor('openai_compatible', JSON.stringify(PASSAGE_RESULT))),
    );
    const client = createAiClient({ provider: 'openai_compatible', apiKey: SECRET, fetch: asFetchLike(fetchFn) });
    const first = await client.askPassageCompanion(passageInput());
    const second = await client.askPassageCompanion(passageInput());
    expect(first).toEqual(PASSAGE_RESULT);
    expect(second).toEqual(PASSAGE_RESULT);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
