/**
 * pi-reasoning-wire.test.ts — 原生推理协议修正的定向 wire 测试（阶段 2a）。
 *
 * harness（runtime.ts 删除后的等价最小组合，不复制 runtime 的链式转发）：
 *   buildPiModelBackend → 真实 pi-ai SDK（models.streamSimple → openai-completions buildParams
 *   → onPayload → 序列化）+ 假 fetch 捕获**最终序列化请求 body**；onPayload 直接复用保留的
 *   applyNativeReasoningWireFix（与已删 runtime 相同的修正组合：修正层在 SDK 发送前应用）。
 * 全程离线，零真实网络。
 *
 * 边界声明：本文件验证「保留的 model-backend / reasoning-wire → SDK → 最终 request body」
 * 的 wire 语义，不是真实上游 E2E。
 */
import { describe, expect, it } from 'vitest';
import { buildPiModelBackend } from '../backend/src/modules/ai-assistant/pi-adapter/model-backend.js';
import { applyNativeReasoningWireFix } from '../backend/src/modules/ai-assistant/pi-adapter/reasoning-wire.js';
import type { WorkbenchAiRuntimeConfig } from '../backend/src/modules/ai-assistant/pi-adapter/types.js';

/** 与 pi-adapter.test.ts 同款最小 SSE 收尾响应（零真实网络）。 */
const SSE_CHUNKS = [
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":null}]}',
  '',
  'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: [DONE]',
  '',
].join('\n');

/** 每个用例独立构建 backend + 走真实 SDK wire，返回最终序列化 body（修正经 native onPayload hook）。 */
async function wireBody(
  config: WorkbenchAiRuntimeConfig,
  thinkingLevel?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max',
  thinkingLevelSource?: 'explicit' | 'provider-default' | 'unspecified',
): Promise<Record<string, unknown>> {
  const backend = buildPiModelBackend(config);
  let bodyRaw: unknown;
  const fakeFetch = async (_input: unknown, init?: { body?: unknown }) => {
    bodyRaw = init?.body;
    return new Response(SSE_CHUNKS, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const stream = backend.models.streamSimple(
    backend.model,
    { messages: [{ role: 'user', content: 'ping' }] } as never,
    {
      fetch: fakeFetch,
      apiKey: 'unit-test-key',
      // 与已删 runtime 同一修正组合：应用层原始档位 + 来源元数据 + Pi model map/reasoning。
      // prior 链式转发属于 runtime，已随其删除，不再在此复制。
      onPayload: (payload: unknown) => typeof payload === 'object' && payload !== null
        ? applyNativeReasoningWireFix(
            {
              modelId: backend.model.id,
              thinkingLevel,
              ...(thinkingLevelSource !== undefined ? { thinkingLevelSource } : {}),
              thinkingLevelMap: backend.model.thinkingLevelMap,
              modelReasoning: backend.model.reasoning,
            },
            payload as Record<string, unknown>,
          )
        : undefined,
    } as never,
  );
  await stream.result();
  if (typeof bodyRaw !== 'string') throw new Error('最终请求 body 未被捕获');
  return JSON.parse(bodyRaw) as Record<string, unknown>;
}

const baseConfig = (model: string, url = 'https://unit-relay.example.invalid/v1'): WorkbenchAiRuntimeConfig => ({
  url,
  apiKey: 'unit-test-key',
  model,
  protocol: 'chat-completions',
});

describe('pi reasoning wire（阶段 2a：原生协议修正，真实 SDK final body）', () => {
  describe('GLM-5.3 / GLM-5.3-Flash：thinking 强制 enabled + reasoning_effort 档位补写（MAJOR-1）', () => {
    it.each([
      ['low', 'low'],
      ['high', 'high'],
      ['max', 'max'],
    ])('glm-5.3 显式 %s → reasoning_effort=%s 且 thinking enabled（relay host 同样正确）', async (level, effort) => {
      const body = await wireBody(baseConfig('glm-5.3'), level as 'low' | 'high' | 'max');
      expect(body.reasoning_effort).toBe(effort);
      expect(body.thinking).toMatchObject({ type: 'enabled' });
    });

    it('Profile 显式 supportsReasoning=false → wire 修正不按 GLM model id 重新强制 enabled', () => {
      const payload = { model: 'glm-5.3', messages: [], thinking: { type: 'disabled' }, reasoning_effort: 'low' };
      const fixed = applyNativeReasoningWireFix({ modelId: 'glm-5.3', thinkingLevel: 'low', thinkingLevelSource: 'explicit', thinkingLevelMap: { off: null }, modelReasoning: false }, payload);
      // 真实 SDK 在 model.reasoning=false 时本不会生成这些字段；本断言锁定 hook 的根因：
      // 上游已判定 false 时必须零动作，不能仅因 model id 命中 GLM 分支改成 enabled。
      expect(fixed).toBeUndefined();
      expect(payload.thinking).toEqual({ type: 'disabled' });
      expect(payload.reasoning_effort).toBe('low');
    });

    it('glm-5.3-Flash 显式 max → reasoning_effort=max（官方 z.ai host，zai compat 分支下 effort 不再丢失）', async () => {
      const body = await wireBody(baseConfig('glm-5.3-flash', 'https://api.z.ai/api/paas/v4'), 'max');
      expect(body.reasoning_effort).toBe('max');
      expect(body.thinking).toMatchObject({ type: 'enabled' });
    });

    // Round2 授权定点：glm-5.3-flashx / glm-5.3-flash-x 与 canonical glm-5.3-flash 的 wire 识别等价。
    // 仅扩展白名单识别；最终 body.model 保持 Provider 原始 ID，不归一化。
    it.each([
      ['glm-5.3-flash'],
      ['glm-5.3-flashx'],
      ['glm-5.3-flash-x'],
    ])('GLM alias 等价（Round2）：%s 显式 low/high/max → reasoning_effort/thinking.type 与 canonical 一致，且 body.model 保留原始 ID', async (model) => {
      for (const level of ['low', 'high', 'max'] as const) {
        const body = await wireBody(baseConfig(model), level);
        expect(body.model).toBe(model);
        expect(body.reasoning_effort).toBe(level);
        expect(body.thinking).toMatchObject({ type: 'enabled' });
      }
    });

    it.each([
      ['glm-5.3-flashx'],
      ['glm-5.3-flash-x'],
    ])('GLM alias 等价（Round2）：%s 未选择 → 与 canonical 相同省略 thinking/effort（防 clamp fake low）', async (model) => {
      const body = await wireBody(baseConfig(model));
      expect(body.model).toBe(model);
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it('glm-5.3 未选择 → 省略 thinking/effort，采用官方默认 enabled/max（防 clamp fake low）', async () => {
      const body = await wireBody(baseConfig('glm-5.3'));
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it.each(['glm-5.3', 'glm-5.3-flash'])('%s provider-default max → 省略 thinking/effort（relay 与官方 host 一致）', async (model) => {
      for (const url of ['https://unit-relay.example.invalid/v1', 'https://api.z.ai/api/paas/v4']) {
        const body = await wireBody(baseConfig(model, url), 'max', 'provider-default');
        expect(body).not.toHaveProperty('thinking');
        expect(body).not.toHaveProperty('reasoning_effort');
      }
    });
  });

  describe('MiMo-V2.6-Pro/Flash：thinking 两态协议，reasoning_effort 全量移除（MAJOR-5）', () => {
    it.each([
      ['mimo-v2.6-pro'],
      ['mimo-v2.6-flash'],
    ])('%s 显式 off → thinking:{type:disabled}，无 reasoning_effort', async (model) => {
      const body = await wireBody(baseConfig(model), 'off');
      expect(body.thinking).toEqual({ type: 'disabled' });
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it.each([
      ['mimo-v2.6-pro'],
      ['mimo-v2.6-flash'],
    ])('%s 显式开启（low）→ thinking:{type:enabled}，无 reasoning_effort（不得伪装档位）', async (model) => {
      const body = await wireBody(baseConfig(model), 'low');
      expect(body.thinking).toEqual({ type: 'enabled' });
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it.each([
      ['mimo-v2.6-pro'],
      ['mimo-v2.6-flash'],
    ])('%s 未选择 → 无 thinking 也无 reasoning_effort（off 哨兵不得伪装成显式 none；provider 默认开启）', async (model) => {
      const body = await wireBody(baseConfig(model));
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
    });
  });

  describe('GPT-6 Astra：显式档位完整保留，未选择零伪造（MAJOR-2）', () => {
    it('显式 high → reasoning_effort=high（不降级）', async () => {
      const body = await wireBody(baseConfig('gpt-6-astra'), 'high');
      expect(body.reasoning_effort).toBe('high');
    });

    it('显式 max → reasoning_effort=max（禁止 silent downgrade）', async () => {
      const body = await wireBody(baseConfig('gpt-6-astra'), 'max');
      expect(body.reasoning_effort).toBe('max');
    });

    it('未选择 → 无 reasoning_effort（防 clamp fake low / off 哨兵默认）', async () => {
      const body = await wireBody(baseConfig('gpt-6-astra'));
      expect(body).not.toHaveProperty('reasoning_effort');
    });
  });

  describe('Step 5 Preview：显式档位保留，未选择不注入默认（MAJOR-3 wire 侧）', () => {
    it('显式 high → reasoning_effort=high', async () => {
      const body = await wireBody(baseConfig('step-5-preview'), 'high');
      expect(body.reasoning_effort).toBe('high');
    });

    it('未选择 → 无 reasoning_effort（不得自动注入 medium/low）', async () => {
      const body = await wireBody(baseConfig('step-5-preview'));
      expect(body).not.toHaveProperty('reasoning_effort');
    });
  });

  describe('thinkingLevelSource 来源元数据（阶段 2a 遗漏3：默认档绝不伪装成用户显选）', () => {
    it.each([
      ['mimo-v2.6-pro'],
      ['mimo-v2.6-flash'],
    ])('%s provider-default（defaultLevel low）→ 无 thinking 也无 reasoning_effort（默认省略参数）', async (model) => {
      // 生产真实路径：未显选时快照仍带解析后的 low，但来源是 provider-default → 必须省略。
      const body = await wireBody(baseConfig(model), 'low', 'provider-default');
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it.each([
      ['mimo-v2.6-pro'],
      ['mimo-v2.6-flash'],
    ])('%s unspecified + explicit 缺失档位 → 同样零参数（防御不一致快照）', async (model) => {
      const body = await wireBody(baseConfig(model), undefined, 'unspecified');
      expect(body).not.toHaveProperty('thinking');
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it.each([
      ['mimo-v2.6-pro'],
      ['mimo-v2.6-flash'],
    ])('%s 用户显选 low（source=explicit）→ thinking:{type:enabled}', async (model) => {
      const body = await wireBody(baseConfig(model), 'low', 'explicit');
      expect(body.thinking).toEqual({ type: 'enabled' });
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it.each([
      ['mimo-v2.6-pro'],
      ['mimo-v2.6-flash'],
    ])('%s 用户显选 off（source=explicit）→ thinking:{type:disabled}', async (model) => {
      const body = await wireBody(baseConfig(model), 'off', 'explicit');
      expect(body.thinking).toEqual({ type: 'disabled' });
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it('gpt-6-astra unspecified（source=unspecified）→ 无 reasoning_effort（来源与 raw 语义一致）', async () => {
      const body = await wireBody(baseConfig('gpt-6-astra'), undefined, 'unspecified');
      expect(body).not.toHaveProperty('reasoning_effort');
    });

    it('gpt-6-astra 用户显选 high（source=explicit）→ reasoning_effort=high', async () => {
      const body = await wireBody(baseConfig('gpt-6-astra'), 'high', 'explicit');
      expect(body.reasoning_effort).toBe('high');
    });
  });

  describe('通用 effort 纠正最小范围（目标外模型零动作）', () => {
    /** 具 effort map 的 qwen（pi-ai 目录 Qwen3.8-27B 同构）与 DeepSeek（deepseek-v4-flash 同构）fixture。 */
    const QWEN_MAP = { off: null, minimal: null, low: 'low', medium: 'medium', high: null, xhigh: 'xhigh', max: null };
    const DEEPSEEK_MAP = { minimal: null, low: 'low', medium: null, high: 'high', max: 'max' };

    it('qwen（具 effort map）显式档位 → 返回 undefined（原样上 wire，绝不强加 reasoning_effort）', () => {
      const payload = { model: 'qwen3.8-27b', messages: [], reasoning_effort: 'low' };
      expect(applyNativeReasoningWireFix({ modelId: 'qwen3.8-27b', thinkingLevel: 'low', thinkingLevelMap: QWEN_MAP }, payload)).toBeUndefined();
      // 同样不删除 SDK 已写的 effort（原样保留语义）。
      expect(applyNativeReasoningWireFix({ modelId: 'qwen3.8-27b', thinkingLevel: 'low', thinkingLevelMap: QWEN_MAP }, { ...payload, reasoning_effort: 'medium' })).toBeUndefined();
    });

    it('DeepSeek（具 effort map）显式档位/off → 返回 undefined（既有 wire 行为不触碰）', () => {
      expect(applyNativeReasoningWireFix({ modelId: 'deepseek-v4-flash', thinkingLevel: 'high', thinkingLevelMap: DEEPSEEK_MAP }, { messages: [], reasoning_effort: 'high' })).toBeUndefined();
      expect(applyNativeReasoningWireFix({ modelId: 'deepseek-v4-flash', thinkingLevel: 'off', thinkingLevelMap: DEEPSEEK_MAP }, { messages: [], reasoning_effort: 'none' })).toBeUndefined();
      expect(applyNativeReasoningWireFix({ modelId: 'deepseek-v4-flash', thinkingLevel: undefined, thinkingLevelMap: DEEPSEEK_MAP }, { messages: [] })).toBeUndefined();
    });

    it('带 source 元数据时目标外模型依旧零动作（provider-default 不引发任何补写）', () => {
      expect(applyNativeReasoningWireFix({ modelId: 'qwen3.8-27b', thinkingLevel: 'low', thinkingLevelSource: 'provider-default', thinkingLevelMap: QWEN_MAP }, { messages: [] })).toBeUndefined();
      expect(applyNativeReasoningWireFix({ modelId: 'deepseek-v4-flash', thinkingLevel: 'high', thinkingLevelSource: 'provider-default', thinkingLevelMap: DEEPSEEK_MAP }, { messages: [] })).toBeUndefined();
    });

    it('gpt-6-astra / step-5-preview 白名单内显式档位仍完整纠正（回归护栏）', () => {
      const payload = { messages: [], reasoning_effort: 'wrong-value' };
      const fixed = applyNativeReasoningWireFix({ modelId: 'gpt-6-astra', thinkingLevel: 'high', thinkingLevelMap: { high: 'high' } }, payload);
      expect(fixed).toMatchObject({ reasoning_effort: 'high' });
      const stepFixed = applyNativeReasoningWireFix({ modelId: 'step-5-preview', thinkingLevel: 'medium', thinkingLevelMap: { medium: 'medium' } }, { messages: [] });
      expect(stepFixed).toMatchObject({ reasoning_effort: 'medium' });
    });
  });
});
