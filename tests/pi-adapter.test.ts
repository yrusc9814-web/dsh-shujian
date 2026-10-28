import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildPiModelBackend, deriveProviderId, piChatCompletionsBaseUrl, lookupModelReasoningCapability } from '../backend/src/modules/ai-assistant/pi-adapter/model-backend.js';
import { PiAdapterUnsupportedProtocolError, type WorkbenchAiRuntimeConfig } from '../backend/src/modules/ai-assistant/pi-adapter/types.js';
import { joinApiEndpoint } from '../backend/src/modules/credentials/endpoint.js';

const syntheticConfig = (overrides: Partial<WorkbenchAiRuntimeConfig> = {}): WorkbenchAiRuntimeConfig => ({
  url: 'https://unit-test.example.invalid/v1',
  apiKey: 'unit-test-key',
  model: 'unit-test-model',
  protocol: 'chat-completions',
  ...overrides,
});

/**
 * 走真实 wire 捕获最终 fetch URL：
 * buildPiModelBackend + models.streamSimple + 注入假 fetch，返回第一个请求的绝对 URL。
 * 用最小 SSE 响应体让流正常收尾（finish_reason + [DONE]），全程零真实网络。
 */
const SSE_CHUNKS = [
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}',
  '',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: [DONE]',
  '',
].join('\n');

async function runPiStreamCapture(url: string): Promise<string> {
  const backend = buildPiModelBackend(syntheticConfig({ url }));
  let captured = '';
  const fakeFetch = async (input: unknown) => {
    captured = String(input);
    return new Response(SSE_CHUNKS, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  await backend.models
    .streamSimple(backend.model, { messages: [{ role: 'user', content: 'ping' }] } as never, { fetch: fakeFetch, apiKey: 'unit-test-key' } as never)
    .result();
  return captured;
}

/** 不存在的真实凭据硬编码检查对象（与 Spike 的红线词一致） */
const FORBIDDEN_LITERALS = ['gpt-5.6-terra', 'guodongapi.site'];

describe('pi-adapter / model-backend', () => {
  it('credential 映射：provider id 由 URL host 派生，model/baseUrl 动态取自凭据', () => {
    const backend = buildPiModelBackend(syntheticConfig({ url: 'https://example-llm.internal:8443/api', model: 'model-xyz' }));
    expect(backend.providerId).toBe('example-llm-internal');
    expect(backend.model.id).toBe('model-xyz');
    expect(backend.model.name).toBe('model-xyz');
    expect(backend.model.baseUrl).toBe('https://example-llm.internal:8443/api');
    expect(backend.model.provider).toBe('example-llm-internal');
    expect(backend.model.api).toBe('openai-completions');
  });

  it('baseUrl 规范化：root base、/v1 base 原样保留，完整 /chat/completions endpoint 剥掉尾部（wire 侧）', () => {
    // 用户只填 root：Pi SDK 会自行追加 /chat/completions → baseUrl 保持 root
    expect(piChatCompletionsBaseUrl('https://host.example')).toBe('https://host.example');
    // 用户填 /v1 base：同上，/v1 保留
    expect(piChatCompletionsBaseUrl('https://host.example/v1')).toBe('https://host.example/v1');
    // 用户直接填完整 endpoint：剥掉尾部 /chat/completions，防止 Pi SDK 重复拼接
    expect(piChatCompletionsBaseUrl('https://host.example/v1/chat/completions')).toBe('https://host.example/v1');
    // 兼容带尾部斜杠/重复斜杠的完整 endpoint（与 joinApiEndpoint 归一同口径）
    expect(piChatCompletionsBaseUrl('https://host.example/v1/chat/completions/')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example//v1//chat//completions')).toBe('https://host.example/v1');
    // 非空但非 chat-completions 的合法根地址不损坏（追加再剥皮 = 原样）
    expect(piChatCompletionsBaseUrl('https://example-llm.internal:8443/api')).toBe('https://example-llm.internal:8443/api');
    // 空输入透传（上游已用 z.string().url() 约束，这里只保证不崩溃）
    expect(piChatCompletionsBaseUrl('')).toBe('');
  });

  it('baseUrl 规范化：完整 endpoint 大小写变体安全剥离；query/fragment 在 Pi wire baseUrl 上明确忽略', () => {
    // /CHAT/COMPLETIONS：joinApiEndpoint 按大小写不敏感去重后返回原大写串，旧定长剥离若按
    // 尾部子串假设会剥错/剥出残留 —— 现在在 pathname 上做大小写不敏感剥离
    expect(piChatCompletionsBaseUrl('https://host.example/v1/CHAT/COMPLETIONS')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example/v1/Chat/Completions')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example/v1/Chat/Completions/')).toBe('https://host.example/v1');
    // query/fragment 策略：openai SDK buildURL 是 baseURL + '/chat/completions' 纯字符串拼接，
    // baseURL 残留 query 会把追加 path 拼进 query 段（?x=1/chat/completions），残留 fragment
    // 会把追加 path 整体丢弃 —— SDK 无法安全保留 → Pi wire baseUrl 明确忽略 query/fragment
    // （非 Pi 的 joinApiEndpoint 仍保留 query/fragment，见 credentials/endpoint.ts）。
    expect(piChatCompletionsBaseUrl('https://host.example/v1/chat/completions?x=1')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example/v1/CHAT/COMPLETIONS?x=1')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example/v1/chat/completions#frag')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example/v1?x=1')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example/v1?x=1#frag')).toBe('https://host.example/v1');
    expect(piChatCompletionsBaseUrl('https://host.example?cb=/chat/completions')).toBe('https://host.example');
    // pathname 不含完整 endpoint 时原样返回，非 OpenAI-compatible 自定义 path 不被改写
    expect(piChatCompletionsBaseUrl('https://host.example/custom-gateway/v2/openai')).toBe('https://host.example/custom-gateway/v2/openai');
    expect(piChatCompletionsBaseUrl('https://host.example/custom-gateway/v2/openai?x=1')).toBe('https://host.example/custom-gateway/v2/openai');
  });

  it('baseUrl 规范化：大小写完整 endpoint 输入下 Pi 最终请求 URL 恰为单一正确 endpoint（不重复拼接）', async () => {
    // 走真实 wire 拦截最终 fetch URL：Pi 侧统一以规范小写端点请求（与 joinApiEndpoint 的去重判定同口径）
    const captured = await runPiStreamCapture('https://unit-test.example.invalid/v1/CHAT/COMPLETIONS');
    expect(captured).toBe('https://unit-test.example.invalid/v1/chat/completions');
  });

  it('baseUrl 规范化：root / /v1 输入下 model.baseUrl 与 config.url 逐字一致（展示/保存值不被改写）', () => {
    expect(buildPiModelBackend(syntheticConfig({ url: 'https://unit-test.example.invalid/v1' })).model.baseUrl).toBe('https://unit-test.example.invalid/v1');
    expect(buildPiModelBackend(syntheticConfig({ url: 'https://unit-test.example.invalid' })).model.baseUrl).toBe('https://unit-test.example.invalid');
  });

  it('baseUrl 规范化：完整 endpoint 输入下 Pi 最终请求 URL 恰为单一正确 endpoint（不重复拼接）', async () => {
    // 走真实 wire：buildPiModelBackend + models.streamSimple，拦截最终 fetch URL。
    const captured = await runPiStreamCapture('https://unit-test.example.invalid/v1/chat/completions');
    expect(captured).toBe('https://unit-test.example.invalid/v1/chat/completions');
  });

  it('baseUrl 规范化：root base 与 /v1 base 输入下最终请求 URL 与 joinApiEndpoint 语义一致', async () => {
    expect(await runPiStreamCapture('https://unit-test.example.invalid')).toBe(joinApiEndpoint('https://unit-test.example.invalid', 'chat-completions'));
    expect(await runPiStreamCapture('https://unit-test.example.invalid/v1')).toBe(joinApiEndpoint('https://unit-test.example.invalid/v1', 'chat-completions'));
  });

  it('wire：带 query 的 /v1 base 最终只请求 /v1/chat/completions（Pi wire 忽略 query，不错拼进 path）', async () => {
    // 旧行为：baseUrl 保留 ?x=1，openai SDK 字符串拼接 → 请求到 …?x=1/chat/completions。
    // 修复后 baseUrl 只含 origin+pathname，SDK 追加 /chat/completions 即正确 endpoint。
    const captured = await runPiStreamCapture('https://unit-test.example.invalid/v1?x=1');
    expect(captured).toBe('https://unit-test.example.invalid/v1/chat/completions');
    expect(captured).not.toContain('?x=1/chat/completions');
    expect(captured).not.toContain('%2Fchat%2Fcompletions');
  });

  it('wire：完整 endpoint 带 query 不把 /chat/completions 拼进 query 段（回归护栏）', async () => {
    const captured = await runPiStreamCapture('https://unit-test.example.invalid/v1/chat/completions?x=1');
    expect(captured).toBe('https://unit-test.example.invalid/v1/chat/completions');
    expect(captured).not.toContain('?x=1/chat/completions');
    expect(captured).not.toContain('%2Fchat%2Fcompletions');
  });

  it('wire：大小写完整 endpoint 带 query/fragment 仍只请求一次规范 /chat/completions', async () => {
    expect(await runPiStreamCapture('https://unit-test.example.invalid/v1/CHAT/COMPLETIONS?x=1')).toBe('https://unit-test.example.invalid/v1/chat/completions');
    expect(await runPiStreamCapture('https://unit-test.example.invalid/v1/CHAT/COMPLETIONS#frag')).toBe('https://unit-test.example.invalid/v1/chat/completions');
  });

  it('wire：自定义非 OpenAI path（含 query）不被改写，SDK 照常追加一次 /chat/completions', async () => {
    const captured = await runPiStreamCapture('https://unit-test.example.invalid/custom-gateway/v2/openai?x=1');
    expect(captured).toBe('https://unit-test.example.invalid/custom-gateway/v2/openai/chat/completions');
  });

  it('with invalid URL the provider id falls back to "workbench"（不崩溃）', () => {
    expect(deriveProviderId('not-a-url')).toBe('workbench');
  });

  it('adapter 源码零硬编码 provider/host/模型名', () => {
    const dir = join(process.cwd(), 'backend', 'src', 'modules', 'ai-assistant', 'pi-adapter');
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts')) continue;
      const source = readFileSync(join(dir, file), 'utf8');
      for (const literal of FORBIDDEN_LITERALS) {
        expect(source.includes(literal), `${file} 不应包含 ${literal}`).toBe(false);
      }
    }
    // apiKey 也绝不允许出现在源里（抽样式检查：没有任何以 sk- 开头的字符串字面量）
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts')) continue;
      expect(readFileSync(join(dir, file), 'utf8')).not.toMatch(/['"`]sk-[A-Za-z0-9]/);
    }
  });

  it('chat-completions 协议映射到 openai-completions wire', () => {
    const backend = buildPiModelBackend(syntheticConfig({ protocol: 'chat-completions' }));
    // 构建成功即代表 openAICompletionsApi 接线正确（provider/model 注册进 registry）
    const resolved = backend.models.getModel(backend.providerId, backend.model.id);
    expect(resolved?.provider).toBe(backend.providerId);
  });

  it('未验证的协议直接抛 PiAdapterUnsupportedProtocolError，绝不静默映射', () => {
    expect(() => buildPiModelBackend(syntheticConfig({ protocol: 'responses' }))).toThrow(PiAdapterUnsupportedProtocolError);
    expect(() => buildPiModelBackend(syntheticConfig({ protocol: 'anthropic' }))).toThrow(PiAdapterUnsupportedProtocolError);
    expect(() => buildPiModelBackend(syntheticConfig({ protocol: '' }))).toThrow(PiAdapterUnsupportedProtocolError);
  });

  it('getApiKey 闭包返回凭据 key（仅此一条注入路径，不写盘）', () => {
    const backend = buildPiModelBackend(syntheticConfig({ apiKey: 'unit-secret-42' }));
    expect(backend.getApiKey(backend.providerId)).toBe('unit-secret-42');
  });

  it('reasoning 能力与模型一致：未知模型 reasoning=false（不虚构能力）', () => {
    const backend = buildPiModelBackend(syntheticConfig({ model: 'unit-test-model' }));
    expect(backend.model.reasoning).toBe(false);
    const cap = lookupModelReasoningCapability('unit-test-model');
    expect(cap).toEqual({ reasoning: false });
  });

  it('reasoning 能力与模型一致：内置 reasoner 模型声明 true（catalog 真值）', () => {
    // opencode/deepseek-v4-flash 在内置目录声明 reasoning:true（DeepSeek 官方能力）
    const backend = buildPiModelBackend(syntheticConfig({ model: 'deepseek-v4-flash', url: 'https://opencode.example/v1' }));
    expect(backend.model.reasoning).toBe(true);
    const cap = lookupModelReasoningCapability('deepseek-v4-flash');
    expect(cap.reasoning).toBe(true);
  });

  it('reasoning 能力与模型一致：Workbench capability 优先（gpt-5.6-terra 声明 reasoning:true）', () => {
    const cap = lookupModelReasoningCapability('gpt-5.6-terra');
    expect(cap.reasoning).toBe(true);
  });
});
