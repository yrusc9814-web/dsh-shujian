/**
 * pi-reasoning-chain.test.ts — provider matrix + capability freeze 的离线链路测试。
 *
 * chat 模块（routes / service / conversation-runtime）删除后的等价最小链路：
 *   Provider declaration cache（profileId 作用域，DB 行的同步投影）
 *   → resolveReasoningCapability / freezeReasoningCapability（保留 SoT）
 *   → 真实 callAi（保留的统一 client 入口）+ stub fetch 捕获**最终序列化 JSON body**。
 *
 * 覆盖（与原 chain 相同的共享契约结论）：
 *   - GLM / Astra / Step / MiMo / DeepSeek 各自 native map 的 explicit 档位落 wire；
 *   - 同名模型双 Profile 能力隔离（不 first-wins）；
 *   - explicit vs provider-default/unspecified（非显选绝不伪造参数）；
 *   - 声明外/非法档位在 fetch 前 409（零调用）；
 *   - freezeReasoningCapability 冻结后：provider cache 收缩/禁用不改写已冻结请求的 wire，
 *     下一请求按新能力拒绝。
 *
 * 边界：全部证据 = 真实 client 序列化 + 离线 fetch 注入（零真实网络、零真实凭据）。
 * 会话/CAS/revision/消息落库/SSE 的 chat 产品契约随该模块删除，本文件不保（不为测试保 chat code）。
 * Profile runtime snapshot（default 切换 / Key 变更冻结）由其他保留 suites 承接，此处不重复。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callAi, type AiProtocol } from '../backend/src/modules/ai/client.js';
import { freezeReasoningCapability, resolveReasoningCapability, type FrozenReasoningCapability, type ThinkingLevel } from '../backend/src/modules/ai/model-capabilities.js';
import { registerProviderDeclarationCache, setProviderDeclarations } from '../backend/src/modules/ai/providers/provider-declaration-cache.js';

const RELAY_URL = 'https://chain-relay.example.invalid/v1';
const ZAI_URL = 'https://api.z.ai/api/paas/v4';
const TEST_KEY = 'chain-unit-test-key';
const PROFILE = 'chain-profile';
const TWIN_A = 'chain-twin-a';
const TWIN_B = 'chain-twin-b';

type Declaration = { profileId: string; modelId: string; reasoningEfforts: string[] | null; supportsReasoning: boolean | null };

/** DB 行等价投影：写入 provider declaration 同步缓存（缺 profileId/空壳条目会在缓存层被过滤）。 */
function declare(rows: Declaration[]): void {
  setProviderDeclarations(rows.map((row) => ({
    profileId: row.profileId,
    modelId: row.modelId,
    supportsImageInput: null,
    reasoningEfforts: row.reasoningEfforts === null ? null : JSON.stringify(row.reasoningEfforts),
    supportsReasoning: row.supportsReasoning,
  })));
}

/** 假 fetch：记录真实 client 序列化出的请求 body，返回最小合法响应（零真实网络）。 */
function captureFetch(protocol: AiProtocol = 'chat-completions') {
  const bodies: Record<string, unknown>[] = [];
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(protocol === 'responses'
      ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }
      : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetcher);
  return { bodies, fetcher };
}

function aiConfig(model: string, options: { profileId?: string; protocol?: AiProtocol; url?: string } = {}) {
  return {
    url: options.url ?? RELAY_URL,
    apiKey: TEST_KEY,
    model,
    protocol: options.protocol ?? ('chat-completions' as AiProtocol),
    ...(options.profileId ? { profileId: options.profileId } : {}),
  };
}

type RequestIntent = { level?: ThinkingLevel; source?: 'explicit' | 'provider-default' | 'unspecified'; capability?: FrozenReasoningCapability };

function intent({ level, source, capability }: RequestIntent) {
  return {
    purpose: 'chain-fixture',
    userPrompt: 'hi',
    ...(level !== undefined ? { thinkingLevel: level } : {}),
    ...(source !== undefined ? { thinkingLevelSource: source } : {}),
    ...(capability !== undefined ? { reasoningCapability: capability } : {}),
  };
}

/** 非显选来源必须零推理控制（绝不把默认档伪装成用户显选）。 */
function expectNoReasoningControls(body: Record<string, unknown>): void {
  for (const key of ['reasoning', 'reasoning_effort', 'thinking', 'enable_thinking']) expect(body).not.toHaveProperty(key);
}

beforeEach(() => {
  registerProviderDeclarationCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  setProviderDeclarations([]);
});

describe('chain GLM-5.3 / GLM-5.3-Flash：显式档位经真实 client 序列化保留在最终 body（MAJOR-1）', () => {
  it.each([
    ['low', 'low'],
    ['high', 'high'],
    ['max', 'max'],
  ] as const)('glm-5.3 显式 %s → reasoning_effort=%s + thinking enabled（relay host）', async (level, expected) => {
    const { bodies, fetcher } = captureFetch();
    await callAi(aiConfig('glm-5.3'), intent({ level, source: 'explicit' }));
    expect(bodies).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(bodies[0].model).toBe('glm-5.3');
    expect(bodies[0].reasoning_effort).toBe(expected);
    expect(bodies[0].thinking).toMatchObject({ type: 'enabled' });
  });

  it('glm-5.3-flash 官方 z.ai host 显式 max → reasoning_effort=max + thinking enabled（zai compat 下 effort 不丢失）', async () => {
    const { bodies } = captureFetch();
    await callAi(aiConfig('glm-5.3-flash', { url: ZAI_URL }), intent({ level: 'max', source: 'explicit' }));
    expect(bodies[0].reasoning_effort).toBe('max');
    expect(bodies[0].thinking).toMatchObject({ type: 'enabled' });
  });

  it.each([
    ['glm-5.3-flashx'],
    ['glm-5.3-flash-x'],
  ] as const)('GLM alias 等价：%s 显式 low/high/max → 与 canonical 一致，body.model 保留原始 ID', async (model) => {
    for (const level of ['low', 'high', 'max'] as const) {
      const { bodies } = captureFetch();
      await callAi(aiConfig(model), intent({ level, source: 'explicit' }));
      expect(bodies[0].model).toBe(model);
      expect(bodies[0].reasoning_effort).toBe(level);
      expect(bodies[0].thinking).toMatchObject({ type: 'enabled' });
    }
  });

  it('Profile 显式 supportsReasoning=false → off-only 能力保持到最终 wire，不被 GLM model id 放大', async () => {
    declare([{ profileId: PROFILE, modelId: 'glm-5.3', reasoningEfforts: null, supportsReasoning: false }]);
    expect(resolveReasoningCapability('glm-5.3', PROFILE).supported).toEqual(['off']);
    const { bodies, fetcher } = captureFetch();
    // 显式 off 是合法无操作关闭：不发明任何 wire 参数。
    await callAi(aiConfig('glm-5.3', { profileId: PROFILE }), intent({ level: 'off', source: 'explicit' }));
    expectNoReasoningControls(bodies[0]);
    // 非 off 档位在该 Profile 下不被支持 → fetch 零调用。
    await expect(callAi(aiConfig('glm-5.3', { profileId: PROFILE }), intent({ level: 'low', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('chain GPT-6 Astra / Step 5 Preview / MiMo-V2.6：native map 与准入（MAJOR-2/3/5）', () => {
  it.each([
    ['high', 'high'],
    ['max', 'max'],
  ] as const)('gpt-6-astra 显式 %s → reasoning_effort=%s（无 silent downgrade）', async (level, expected) => {
    const { bodies } = captureFetch();
    await callAi(aiConfig('gpt-6-astra'), intent({ level, source: 'explicit' }));
    expect(bodies[0].reasoning_effort).toBe(expected);
  });

  it('gpt-6-astra 声明外 minimal → 409 且 fetch 零调用', async () => {
    const { fetcher } = captureFetch();
    await expect(callAi(aiConfig('gpt-6-astra'), intent({ level: 'minimal', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('step-5-preview（声明三档）未选择 → 无 reasoning_effort（绝不自动 medium）', async () => {
    declare([{ profileId: PROFILE, modelId: 'step-5-preview', reasoningEfforts: ['low', 'medium', 'high'], supportsReasoning: true }]);
    const { bodies } = captureFetch();
    // 生产未选择形态：registry defaultLevel=null → source=unspecified 且无档位。
    await callAi(aiConfig('step-5-preview', { profileId: PROFILE }), intent({ source: 'unspecified' }));
    expectNoReasoningControls(bodies[0]);
  });

  it('step-5-preview 显式 high → reasoning_effort=high；超声明 max → 409 且 fetch 零调用', async () => {
    declare([{ profileId: PROFILE, modelId: 'step-5-preview', reasoningEfforts: ['low', 'medium', 'high'], supportsReasoning: true }]);
    const { bodies, fetcher } = captureFetch();
    await callAi(aiConfig('step-5-preview', { profileId: PROFILE }), intent({ level: 'high', source: 'explicit' }));
    expect(bodies[0].reasoning_effort).toBe('high');
    await expect(callAi(aiConfig('step-5-preview', { profileId: PROFILE }), intent({ level: 'max', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['mimo-v2.6-pro'],
    ['mimo-v2.6-flash'],
  ] as const)('%s 两态协议：显式 low → thinking enabled；off → disabled；均无 reasoning_effort', async (model) => {
    const { bodies } = captureFetch();
    await callAi(aiConfig(model), intent({ level: 'low', source: 'explicit' }));
    expect(bodies[0].thinking).toEqual({ type: 'enabled' });
    expect(bodies[0]).not.toHaveProperty('reasoning_effort');
    await callAi(aiConfig(model), intent({ level: 'off', source: 'explicit' }));
    expect(bodies[1].thinking).toEqual({ type: 'disabled' });
    expect(bodies[1]).not.toHaveProperty('reasoning_effort');
  });

  it('mimo-v2.6-pro 未选择（provider default low，source=provider-default）→ 无 thinking 也无 reasoning_effort', async () => {
    const { bodies } = captureFetch();
    await callAi(aiConfig('mimo-v2.6-pro'), intent({ level: 'low', source: 'provider-default' }));
    expectNoReasoningControls(bodies[0]);
  });

  it('mimo-v2.6-pro 声明外 high → 409 且 fetch 零调用（只有开启/关闭两态）', async () => {
    const { fetcher } = captureFetch();
    await expect(callAi(aiConfig('mimo-v2.6-pro'), intent({ level: 'high', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('chain DeepSeek V4.1 Flash aliases：native reasoning_effort 协议原样保留', () => {
  it.each([
    ['deepseek-v4.1-flash'],
    ['deepseek-flash'],
    ['deepseek-v4-flash'],
  ] as const)('%s 显式 low → reasoning_effort=low（native 保留）', async (model) => {
    const { bodies } = captureFetch();
    await callAi(aiConfig(model), intent({ level: 'low', source: 'explicit' }));
    expect(bodies[0].model).toBe(model);
    expect(bodies[0].reasoning_effort).toBe('low');
    expect(bodies[0]).not.toHaveProperty('thinking');
  });

  it('deepseek-v4.1-flash 显式 high/max/off → high/max/none（off=none 为真实显式关闭；零 hook 改写）', async () => {
    const { bodies } = captureFetch();
    for (const [level, expected] of [['high', 'high'], ['max', 'max'], ['off', 'none']] as const) {
      await callAi(aiConfig('deepseek-v4.1-flash'), intent({ level, source: 'explicit' }));
      const body = bodies.at(-1)!;
      expect(body.reasoning_effort).toBe(expected);
      expect(body).not.toHaveProperty('thinking');
    }
  });

  it('deepseek-v4.1-flash 声明外 medium → 409 且 fetch 零调用', async () => {
    const { fetcher } = captureFetch();
    await expect(callAi(aiConfig('deepseek-v4.1-flash'), intent({ level: 'medium', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('chain 同名模型双 Profile：request 各自 map 隔离、不 first-wins（MAJOR-4）', () => {
  const SHARED = 'chain-shared-model';

  function twinDeclarations(): void {
    declare([
      { profileId: TWIN_A, modelId: SHARED, reasoningEfforts: ['low', 'high', 'max'], supportsReasoning: true },
      { profileId: TWIN_B, modelId: SHARED, reasoningEfforts: ['low'], supportsReasoning: true },
    ]);
  }

  it('解析结果严格隔离：同函数同模型，A/B 各自 scope', () => {
    twinDeclarations();
    expect(resolveReasoningCapability(SHARED, TWIN_A).supported).toEqual(['low', 'high', 'max']);
    expect(resolveReasoningCapability(SHARED, TWIN_B).supported).toEqual(['low']);
  });

  it('A 显式 max → wire reasoning_effort=max（A 的声明 map）', async () => {
    twinDeclarations();
    const { bodies } = captureFetch();
    await callAi(aiConfig(SHARED, { profileId: TWIN_A }), intent({ level: 'max', source: 'explicit' }));
    expect(bodies[0].reasoning_effort).toBe('max');
  });

  it('B 视角：max 准入 409 且 fetch 零调用；low 才上 wire（绝不读 A 的三档）', async () => {
    twinDeclarations();
    const { bodies, fetcher } = captureFetch();
    await expect(callAi(aiConfig(SHARED, { profileId: TWIN_B }), intent({ level: 'max', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).not.toHaveBeenCalled();
    await callAi(aiConfig(SHARED, { profileId: TWIN_B }), intent({ level: 'low', source: 'explicit' }));
    expect(bodies[0].reasoning_effort).toBe('low');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('chain 来源元数据与非显选抑制（explicit vs provider-default/unspecified）', () => {
  it.each([
    ['glm-5.3', 'max', 'provider-default'],
    ['glm-5.3', 'max', 'unspecified'],
    ['gpt-6-astra', 'high', 'provider-default'],
    ['step-5-preview', 'medium', 'unspecified'],
    ['deepseek-v4.1-flash', 'high', 'provider-default'],
  ] as const)('%s level=%s source=%s → 最终 body 零推理控制（默认/陈旧档绝不伪装显选）', async (model, level, source) => {
    const { bodies } = captureFetch();
    await callAi(aiConfig(model), intent({ level, source }));
    expectNoReasoningControls(bodies[0]);
  });

  it('显式来源但档位缺失的不一致请求 → 409 且 fetch 零调用（fail-closed）', async () => {
    const { fetcher } = captureFetch();
    await expect(callAi(aiConfig('gpt-6-astra'), intent({ source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('responses 协议同合同：显式 max → reasoning.effort=max；provider-default → 无 reasoning', async () => {
    const { bodies } = captureFetch('responses');
    await callAi(aiConfig('gpt-6-astra', { protocol: 'responses' }), intent({ level: 'max', source: 'explicit' }));
    expect(bodies[0].reasoning).toEqual({ effort: 'max' });
    await callAi(aiConfig('gpt-6-astra', { protocol: 'responses' }), intent({ level: 'max', source: 'provider-default' }));
    expect(bodies[1]).not.toHaveProperty('reasoning');
  });
});

describe('chain capability freeze：cache 收缩/禁用后旧 wire 不变，下一请求按新能力拒绝', () => {
  const MODEL = 'gpt-6-astra';

  it('冻结副本与后续 provider cache 解耦；已冻结请求照常发送，新请求按新声明拒绝', async () => {
    declare([{ profileId: PROFILE, modelId: MODEL, reasoningEfforts: ['low', 'max'], supportsReasoning: true }]);
    const projection = resolveReasoningCapability(MODEL, PROFILE);
    expect(projection.supported).toEqual(['low', 'max']);
    const frozen = freezeReasoningCapability(projection);
    expect(frozen.reasoning).toBe(true);
    const { bodies, fetcher } = captureFetch();

    // 冻结请求 1：显式 max 按其冻结 map 落 wire。
    await callAi(aiConfig(MODEL, { profileId: PROFILE }), intent({ level: 'max', source: 'explicit', capability: frozen }));
    expect(bodies[0].reasoning_effort).toBe('max');

    // cache 收缩为只支持 low：冻结副本不被改写。
    declare([{ profileId: PROFILE, modelId: MODEL, reasoningEfforts: ['low'], supportsReasoning: true }]);
    expect(resolveReasoningCapability(MODEL, PROFILE).supported).toEqual(['low']);
    expect(frozen.supported).toEqual(['low', 'max']);
    expect(frozen.wireMapping.max).toBe('max');

    // 已冻结请求 2：旧 wire 仍为 max（收缩不改写在途请求映射）。
    await callAi(aiConfig(MODEL, { profileId: PROFILE }), intent({ level: 'max', source: 'explicit', capability: frozen }));
    expect(bodies[1].reasoning_effort).toBe('max');

    // 下一请求（不携带冻结快照，按新能力解析）：max 已不被支持 → 409 且 fetch 不再增加。
    await expect(callAi(aiConfig(MODEL, { profileId: PROFILE }), intent({ level: 'max', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).toHaveBeenCalledTimes(2);

    // 禁用声明：冻结副本仍可送出旧映射；新请求按 fail-closed 能力（仅 off）拒绝。
    declare([{ profileId: PROFILE, modelId: MODEL, reasoningEfforts: null, supportsReasoning: false }]);
    expect(resolveReasoningCapability(MODEL, PROFILE).supported).toEqual(['off']);
    await callAi(aiConfig(MODEL, { profileId: PROFILE }), intent({ level: 'max', source: 'explicit', capability: frozen }));
    expect(bodies[2].reasoning_effort).toBe('max');
    await expect(callAi(aiConfig(MODEL, { profileId: PROFILE }), intent({ level: 'max', source: 'explicit' })))
      .rejects.toMatchObject({ statusCode: 409, code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).toHaveBeenCalledTimes(3);
  }, 30_000);

  it('权威 off-only 映射：显式 off 保留真实关闭值；禁用后 off 成为无操作（绝不发明参数）', async () => {
    declare([{ profileId: PROFILE, modelId: MODEL, reasoningEfforts: ['off'], supportsReasoning: true }]);
    const projection = resolveReasoningCapability(MODEL, PROFILE);
    expect(projection.supported).toEqual(['off']);
    expect(projection.wireMapping.off).toBe('off');
    const { bodies, fetcher } = captureFetch();
    await callAi(aiConfig(MODEL, { profileId: PROFILE }), intent({ level: 'off', source: 'explicit' }));
    expect(bodies[0].reasoning_effort).toBe('off');

    declare([{ profileId: PROFILE, modelId: MODEL, reasoningEfforts: null, supportsReasoning: false }]);
    expect(resolveReasoningCapability(MODEL, PROFILE).wireMapping).toEqual({});
    await callAi(aiConfig(MODEL, { profileId: PROFILE }), intent({ level: 'off', source: 'explicit' }));
    expectNoReasoningControls(bodies[1]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  }, 30_000);
});
