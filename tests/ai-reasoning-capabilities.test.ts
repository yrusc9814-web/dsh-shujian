import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// SDK 侧真值：Pi 用这两个函数在 streamSimple 里 clamp 用户档位（models.js）。
// 直接断言它们的输出，才能证明「max 不会被静默降级成 high」而不是只断言中间层字段。
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { buildPiModelBackend, lookupModelReasoningCapability } from '../backend/src/modules/ai-assistant/pi-adapter/model-backend.js';
import {
  isThinkingLevelSupported,
  modelSupportsImageInputFromProvider,
  registerProviderDeclarationLookup,
  resolveReasoningCapability,
  resolveThinkingLevel,
  supportedThinkingLevelsForMap,
} from '../backend/src/modules/ai/model-capabilities.js';
import {
  clearProviderDeclarations,
  lookupProviderDeclaration,
  providerDeclarationSnapshot,
  registerProviderDeclarationCache,
  setProviderDeclarations,
} from '../backend/src/modules/ai/providers/provider-declaration-cache.js';

/** 最小 WorkbenchAiRuntimeConfig（Pi model 构造用；不含任何 capability 作用域字段）。 */
const runtimeConfig = (model: string) => ({
  url: 'https://profile-scope.example.invalid/v1',
  apiKey: 'scope-fixture-key',
  model,
  protocol: 'chat-completions',
});

/** 无 Profile 时不借用其他服务的声明。 */
const modelSupportsImage = (modelId: string, profileId?: string | null) => modelSupportsImageInputFromProvider(modelId, profileId ?? undefined);


describe('显式 thinkingLevelMap 派生（纯函数回归）', () => {
  const explicitMap = { off: 'none', minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null } as const;

  it('仅从显式 map 派生档位，并支持显式 low/medium/high', () => {
    expect(supportedThinkingLevelsForMap(explicitMap)).toEqual(['off', 'low', 'medium', 'high']);
    expect(isThinkingLevelSupported('low', supportedThinkingLevelsForMap(explicitMap))).toBe(true);
    expect(isThinkingLevelSupported('max', supportedThinkingLevelsForMap(explicitMap))).toBe(false);
  });

  it('缺少可靠 map 或非法档位时 fail-closed 到 off，不伪造高档位', () => {
    expect(supportedThinkingLevelsForMap(undefined)).toEqual(['off']);
    expect(resolveThinkingLevel('high', supportedThinkingLevelsForMap(undefined))).toBe('off');
    expect(isThinkingLevelSupported('not-a-level', ['off'])).toBe(false);
  });
});

describe('Provider declaration 能力的作用域隔离（真实根因：缓存键必须是 profileId + modelId）', () => {
  beforeEach(() => {
    clearProviderDeclarations();
    registerProviderDeclarationCache();
  });
  afterEach(() => {
    clearProviderDeclarations();
    registerProviderDeclarationLookup(() => undefined);
  });

  it('同一 modelId 在两个 Profile 下各自保留声明，不再 first-wins 丢行', () => {
    setProviderDeclarations([
      { profileId: 'profile-a', modelId: 'same-model', supportsImageInput: true, reasoningEfforts: JSON.stringify(['low', 'high', 'max']), supportsReasoning: true },
      { profileId: 'profile-b', modelId: 'same-model', supportsImageInput: false, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true },
    ]);
    // 两条都必须存在（旧实现只按 modelId 建键 → profile-b 的行被 !next.has 丢弃 = first-wins）。
    expect(providerDeclarationSnapshot().filter((entry) => entry.modelId === 'same-model')).toHaveLength(2);
    expect(lookupProviderDeclaration('same-model', 'profile-a')).toMatchObject({ supportsImageInput: true, reasoningEfforts: ['low', 'high', 'max'] });
    expect(lookupProviderDeclaration('same-model', 'profile-b')).toMatchObject({ supportsImageInput: false, reasoningEfforts: ['low'] });
  });

  it('Resolver：同名模型在两个 Profile 下解析出不同 supported 档位；无 profile 一律 fail-closed', () => {
    setProviderDeclarations([
      { profileId: 'profile-a', modelId: 'same-model', supportsImageInput: true, reasoningEfforts: JSON.stringify(['low', 'high', 'max']), supportsReasoning: true },
      { profileId: 'profile-b', modelId: 'same-model', supportsImageInput: false, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true },
    ]);
    expect(resolveReasoningCapability('same-model', 'profile-a').supported).toEqual(['low', 'high', 'max']);
    expect(resolveReasoningCapability('same-model', 'profile-b').supported).toEqual(['low']);
    // 显式档位在各 Profile 内独立判定：profile-a 支持 max，profile-b 不支持。
    expect(resolveReasoningCapability('same-model', 'profile-a').isSupported('max')).toBe(true);
    expect(resolveReasoningCapability('same-model', 'profile-b').isSupported('max')).toBe(false);
    // 无 profile（legacy / 无作用域）→ 读不到任何 Provider 声明；同名模型在此 fail-closed 到 off-only。
    expect(resolveReasoningCapability('same-model').supported).toEqual(['off']);
  });



  it('Pi model backend：作用域独立传入，同名模型两个 Profile 得到不同 thinkingLevelMap；无作用域不借用声明', () => {
    setProviderDeclarations([
      { profileId: 'profile-a', modelId: 'same-model', supportsImageInput: true, reasoningEfforts: JSON.stringify(['low', 'high', 'max']), supportsReasoning: true },
      { profileId: 'profile-b', modelId: 'same-model', supportsImageInput: false, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true },
    ]);
    const backendA = buildPiModelBackend(runtimeConfig('same-model'), { profileId: 'profile-a' });
    const backendB = buildPiModelBackend(runtimeConfig('same-model'), { profileId: 'profile-b' });
    // Provider 声明是最高优先级：档位集合完整保留（max 不被压掉）。
    expect(getSupportedThinkingLevels(backendA.model)).toEqual(['low', 'high', 'max']);
    expect(getSupportedThinkingLevels(backendB.model)).toEqual(['low']);
    // 最终 wire 用的档位由 SDK clamp 决定：profile-a 的 max 必须是 max，profile-b 必须降到 low。
    expect(clampThinkingLevel(backendA.model, 'max')).toBe('max');
    expect(clampThinkingLevel(backendB.model, 'low')).toBe('low');
    expect(backendA.model.reasoning).toBe(true);
    // 无作用域（legacy）：不借用任何声明，档位回落 SDK 默认（off-only）。
    const backendNoScope = buildPiModelBackend(runtimeConfig('same-model'));
    expect(getSupportedThinkingLevels(backendNoScope.model)).toEqual(['off']);
    // 作用域是独立参数：两个 Profile 的 model 目录互不污染（各自独立构造）。
    expect(backendA.model.id).toBe(backendB.model.id);
    expect(backendA.model.thinkingLevelMap).not.toEqual(backendB.model.thinkingLevelMap);
  });

  it('图片能力同源隔离：A 支持 / B 不支持；无 profile fail-closed', () => {
    setProviderDeclarations([
      { profileId: 'profile-a', modelId: 'same-model', supportsImageInput: true, reasoningEfforts: null, supportsReasoning: true },
      { profileId: 'profile-b', modelId: 'same-model', supportsImageInput: false, reasoningEfforts: null, supportsReasoning: true },
    ]);
    expect(modelSupportsImageInputFromProvider('same-model', 'profile-a')).toBe(true);
    expect(modelSupportsImageInputFromProvider('same-model', 'profile-b')).toBe(false);
    // 无 profile：绝不因为「别处有 true」而放行（fail-closed）。
    expect(modelSupportsImageInputFromProvider('same-model')).toBe(false);
    expect(modelSupportsImage('same-model', 'profile-a')).toBe(true);
    expect(modelSupportsImage('same-model', 'profile-b')).toBe(false);
    expect(modelSupportsImage('same-model')).toBe(false);
    // Pi 侧 input 随能力上下文变化：只有声明支持的那个 Profile 才把 image 放进 model.input。
    const backendA = buildPiModelBackend(runtimeConfig('same-model'), { profileId: 'profile-a', supportsImageInput: modelSupportsImage('same-model', 'profile-a') });
    const backendB = buildPiModelBackend(runtimeConfig('same-model'), { profileId: 'profile-b', supportsImageInput: modelSupportsImage('same-model', 'profile-b') });
    expect(backendA.model.input).toEqual(['text', 'image']);
    expect(backendB.model.input).toEqual(['text']);
    // 无能力上下文 → 一律纯文本（fail-closed，绝不按模型名猜图片能力）。
    expect(buildPiModelBackend(runtimeConfig('same-model')).model.input).toEqual(['text']);
  });
});

describe('Astra bare declaration 不得压掉注册表完整 effort map（真实根因：SDK clamp 降 max→high）', () => {
  beforeEach(() => {
    clearProviderDeclarations();
    registerProviderDeclarationCache();
  });
  afterEach(() => {
    clearProviderDeclarations();
    registerProviderDeclarationLookup(() => undefined);
  });

  it('supportsReasoning=true 但 reasoningEfforts=null：reasoning 走接线，map 仍是注册表全档（max/xhigh 保留）', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'gpt-6-astra', supportsImageInput: null, reasoningEfforts: null, supportsReasoning: true }]);
    const cap = lookupModelReasoningCapability('gpt-6-astra', 'profile-a');
    expect(cap.reasoning).toBe(true);
    // 旧实现：bare flag 返回 { reasoning: true }（无 map）→ SDK getSupportedThinkingLevels 对
    // xhigh/max 要求显式映射 → 二者判为不支持 → clamp('max') 静默降级为 'high'。
    expect(getSupportedThinkingLevels({ reasoning: true, thinkingLevelMap: undefined } as never)).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(clampThinkingLevel({ reasoning: true, thinkingLevelMap: undefined } as never, 'max')).toBe('high');
    expect(getSupportedThinkingLevels(cap as never)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // 显式选择必须完整保留：驱动真实 Pi model 后断言 SDK clamp 结果。
    const backend = buildPiModelBackend(runtimeConfig('gpt-6-astra'), { profileId: 'profile-a' });
    expect(clampThinkingLevel(backend.model, 'max')).toBe('max');
    expect(clampThinkingLevel(backend.model, 'xhigh')).toBe('xhigh');
    expect(clampThinkingLevel(backend.model, 'high')).toBe('high');
    // 未选择仍为 unspecified：bare flag 不产生 provider 默认档（绝不注入伪造 effort）。
    expect(resolveReasoningCapability('gpt-6-astra', 'profile-a').resolve(undefined)).toBeUndefined();
    expect(resolveReasoningCapability('gpt-6-astra', 'profile-a').supported).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('显式 false 尊重 Provider 禁用：不用注册表把能力放大回来', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'gpt-6-astra', supportsImageInput: null, reasoningEfforts: null, supportsReasoning: false }]);
    const cap = lookupModelReasoningCapability('gpt-6-astra', 'profile-a');
    expect(cap.reasoning).toBe(false);
    expect(cap.thinkingLevelMap).toBeUndefined();
    // Resolver 侧同判据：显式禁用 → fail-closed 到 off-only，绝不回落到注册表五档。
    expect(resolveReasoningCapability('gpt-6-astra', 'profile-a').supported).toEqual(['off']);
  });

  it('显式 effort list 仍然优先于注册表 map', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'gpt-6-astra', supportsImageInput: null, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true }]);
    const cap = lookupModelReasoningCapability('gpt-6-astra', 'profile-a');
    expect(getSupportedThinkingLevels(cap as never)).toEqual(['low']);
    const backend = buildPiModelBackend(runtimeConfig('gpt-6-astra'), { profileId: 'profile-a' });
    // Provider 说只有 low：max 必须降到 low（向下收敛），绝不放行注册表的 max。
    expect(clampThinkingLevel(backend.model, 'max')).toBe('low');
  });
});

describe('Step 5 Preview：未选择 = unspecified（默认不注入 medium），显式 high 保持 high', () => {
  afterEach(() => {
    registerProviderDeclarationLookup(() => undefined);
  });

  it('Provider 声明完整列表（low/medium/high）：仍不把 medium 推荐档当 provider 默认值', () => {
    clearProviderDeclarations();
    registerProviderDeclarationCache();
    // Step 真实 /models 声明形状：reasoning_effort_support_list=["low","medium","high"]。
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'step-5-preview', supportsImageInput: true, reasoningEfforts: JSON.stringify(['low', 'medium', 'high']), supportsReasoning: true }]);
    const projection = resolveReasoningCapability('step-5-preview', 'profile-a');
    expect(projection.supported).toEqual(['low', 'medium', 'high']);
    // 关键：集合与注册表一致 → 走注册表投影（带 displayName/默认档语义），
    // 而注册表 defaultLevel=null（官方只证明 recommendation）→ 未选择 = unspecified，不注入 medium。
    expect(projection.resolve(undefined)).toBeUndefined();
    expect(projection.resolve('medium')).toBe('medium'); // 用户显式点 medium 才发送
    expect(projection.resolve('high')).toBe('high');
    clearProviderDeclarations();
  });

  it('bare declaration（enable_reason=true、无档位列表）不改变注册表档位与 unspecified 默认', () => {
    clearProviderDeclarations();
    registerProviderDeclarationCache();
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'step-5-preview', supportsImageInput: true, reasoningEfforts: null, supportsReasoning: true }]);
    const projection = resolveReasoningCapability('step-5-preview', 'profile-a');
    expect(projection.supported).toEqual(['low', 'medium', 'high']);
    // 未选择 → undefined（unspecified）：绝不因为「medium 是推荐档」而注入 medium。
    expect(projection.resolve(undefined)).toBeUndefined();
    expect(projection.resolve(null)).toBeUndefined();
    // 显式选择 high → high（原样，不做「就高/就低」改写）。
    expect(projection.resolve('high')).toBe('high');
    clearProviderDeclarations();
  });
});
