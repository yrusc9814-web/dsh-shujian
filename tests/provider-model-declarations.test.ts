/**
 * tests/provider-model-declarations.test.ts — Provider `/models` 声明能力解析（纯函数单测）。
 *
 * 覆盖真实证据形状（2026-09-30 实测）：
 *   - Step 方言：`enable_vision_input` / `enable_reason` / `reasoning_effort_support_list` / `max_input_tokens`；
 *   - OpenAI 兼容方言：`input: ["text","image"]` / `modalities.input`；
 *   - 字段缺失 → null（未知），绝不猜成「支持」。
 *
 * 以及能力缓存对「未声明档位」的严格处理（不替 Provider 发明 off/minimal）。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  normalizeReasoningEfforts,
  parseOpenAiCompatDeclaration,
  parseProviderModelDeclarations,
  parseStepDeclaration,
} from '../backend/src/modules/ai/providers/model-declarations.js';
import {
  clearProviderDeclarations,
  lookupProviderDeclaration,
  registerProviderDeclarationCache,
  setProviderDeclarations,
} from '../backend/src/modules/ai/providers/provider-declaration-cache.js';
import { registerProviderDeclarationLookup } from '../backend/src/modules/ai/model-capabilities.js';
import {
  modelSupportsImageInputFromProvider,
  modelSupportsReasoningFromProvider,
  providerReasoningLevelsMap,
  resolveReasoningCapability,
  supportedThinkingLevelsForMap,
} from '../backend/src/modules/ai/model-capabilities.js';

describe('Step 方言解析（真实 /models 形状）', () => {
  it('解析 enable_vision_input / reasoning_effort_support_list / max_input_tokens', () => {
    const parsed = parseStepDeclaration({
      id: 'step-5-preview',
      object: 'model',
      max_input_tokens: 1024000,
      enable_vision_input: true,
      enable_reason: true,
      reasoning_effort_support_list: ['low', 'medium', 'high'],
    });
    expect(parsed).toEqual({
      modelId: 'step-5-preview',
      supportsImageInput: true,
      reasoningEfforts: ['low', 'medium', 'high'],
      supportsReasoning: true,
      maxInputTokens: 1024000,
    });
  });

  it('enable_vision_input=false 明确表达「不支持」，与「未声明」区分', () => {
    const parsed = parseStepDeclaration({ id: 'step-3.5-flash', enable_vision_input: false, enable_reason: true });
    expect(parsed?.supportsImageInput).toBe(false);
    expect(parsed?.reasoningEfforts).toBeNull();
  });

  it('enable_reason=true 但无档位列表 → reasoningEfforts 为 null（不编造档位）', () => {
    const parsed = parseStepDeclaration({ id: 'step-gui', enable_reason: true, enable_vision_input: true });
    expect(parsed?.reasoningEfforts).toBeNull();
    expect(parsed?.supportsReasoning).toBe(true);
  });

  it('非 Step 形状（纯 OpenAI 条目）不被认领', () => {
    expect(parseStepDeclaration({ id: 'gpt-x', object: 'model' })).toBeNull();
  });
});

describe('OpenAI 兼容方言解析', () => {
  it('识别 input 含 image', () => {
    const parsed = parseOpenAiCompatDeclaration({ id: 'm1', input: ['text', 'image'] });
    expect(parsed?.supportsImageInput).toBe(true);
  });

  it('识别 modalities.input 含 image', () => {
    const parsed = parseOpenAiCompatDeclaration({ id: 'm2', modalities: { input: ['text', 'image'] } });
    expect(parsed?.supportsImageInput).toBe(true);
  });

  it('无任何输入声明 → null（未知，不得当作支持）', () => {
    const parsed = parseOpenAiCompatDeclaration({ id: 'm3' });
    expect(parsed?.supportsImageInput).toBeNull();
  });
});



describe('normalizeReasoningEfforts', () => {
  it('非法档位被丢弃，结果升序去重', () => {
    expect(normalizeReasoningEfforts(['high', 'bogus', 'low', 'high', 'MAX'])).toEqual(['low', 'high', 'max']);
  });

  it('非数组 → null', () => {
    expect(normalizeReasoningEfforts('low')).toBeNull();
    expect(normalizeReasoningEfforts(undefined)).toBeNull();
  });
});

describe('parseProviderModelDeclarations', () => {
  it('响应形状非法 → 空 Map（全部未知，fail-closed）', () => {
    expect(parseProviderModelDeclarations(null).size).toBe(0);
    expect(parseProviderModelDeclarations({ models: [] }).size).toBe(0);
  });

  it('只收录至少有一个已知能力字段的条目', () => {
    const map = parseProviderModelDeclarations({
      data: [
        { id: 'bare-model', object: 'model' },
        { id: 'step-5-preview', enable_vision_input: true, reasoning_effort_support_list: ['low', 'medium', 'high'] },
      ],
    });
    expect(map.has('bare-model')).toBe(false);
    expect(map.get('step-5-preview')?.supportsImageInput).toBe(true);
  });
});

describe('能力缓存 + 推理档位严格模式', () => {
  beforeEach(() => {
    clearProviderDeclarations();
    registerProviderDeclarationCache();
  });
  afterEach(() => {
    // 清缓存并恢复 lookup 缝，防跨文件测试串用声明能力。
    clearProviderDeclarations();
    registerProviderDeclarationLookup(() => undefined);
  });

  it('未声明档位必须显式钉死为 null（不替 Provider 发明 off/minimal）', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'step-5-preview', supportsImageInput: true, reasoningEfforts: JSON.stringify(['low', 'medium', 'high']), supportsReasoning: true }]);
    const map = providerReasoningLevelsMap('step-5-preview', 'profile-a');
    expect(map).toEqual({ off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null });
    // 派生结果只含 Provider 声明的三档 —— 这正是「滑杆档位与模型能力同步」的判据。
    expect(supportedThinkingLevelsForMap(map)).toEqual(['low', 'medium', 'high']);
    // 必须带 profileId 且用与 registry 不同的 Provider 声明，才是真正的 Provider 命中判据
    // （step-5-preview 的 registry 恰好也是三档；此处只声明 low 以区分两者）。
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'step-5-preview', supportsImageInput: true, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true }]);
    expect(providerReasoningLevelsMap('step-5-preview', 'profile-a')).toEqual({ off: null, minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: null });
    expect(resolveReasoningCapability('step-5-preview', 'profile-a').supported).toEqual(['low']);
    // 无作用域 → 读不到任何 Provider 声明，回落 registry（fail-closed 只到本地证据，绝不跨 Profile 借用）。
    expect(resolveReasoningCapability('step-5-preview').supported).not.toEqual(['low']);
  });

  it('Provider 声明 reasoning 支持 → Pi 侧 reasoning 标志为 true（否则档位不会接线）', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'step-5-preview', supportsImageInput: true, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true }]);
    expect(modelSupportsReasoningFromProvider('step-5-preview', 'profile-a')).toBe(true);
  });

  it('仅 enable_reason=true、无档位列表 → 视为支持推理，但不发明档位', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'step-gui', supportsImageInput: true, reasoningEfforts: null, supportsReasoning: true }]);
    expect(modelSupportsReasoningFromProvider('step-gui', 'profile-a')).toBe(true);
    expect(providerReasoningLevelsMap('step-gui', 'profile-a')).toBeUndefined();
  });

  it('图片能力严格来自声明：未声明 / false 一律不支持', () => {
    setProviderDeclarations([
      { profileId: 'profile-a', modelId: 'step-5-preview', supportsImageInput: true, reasoningEfforts: null, supportsReasoning: true },
      { profileId: 'profile-a', modelId: 'step-3.5-flash', supportsImageInput: false, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true },
    ]);
    expect(modelSupportsImageInputFromProvider('step-5-preview', 'profile-a')).toBe(true);
    expect(modelSupportsImageInputFromProvider('step-3.5-flash', 'profile-a')).toBe(false);
    expect(modelSupportsImageInputFromProvider('never-seen-model')).toBe(false);
  });

  it('空壳条目（全 null）被跳过，不遮蔽别处有效声明', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'm', supportsImageInput: null, reasoningEfforts: null, supportsReasoning: null }]);
    expect(lookupProviderDeclaration('m', 'profile-a')).toBeUndefined();
  });

  it('损坏的 reasoningEfforts JSON → 视为未声明（绝不放大成支持）', () => {
    setProviderDeclarations([{ profileId: 'profile-a', modelId: 'm', supportsImageInput: true, reasoningEfforts: '{not json', supportsReasoning: null }]);
    expect(lookupProviderDeclaration('m', 'profile-a')?.reasoningEfforts).toBeNull();
  });
});
