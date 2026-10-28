/**
 * Official Reasoning Capability Registry 合同测试（本轮返修新增）。
 *
 * 覆盖：
 *  1. 目标模型逐一登记 supported / default（逐模型，绝不按家族批量套用）；
 *  2. 解析优先级：Provider /models 实时声明 > Official Registry > pi-ai 目录 > 参考插件 knowledge > fail-closed；
 *  3. 带证据条目**绝不**被 off-only 占位压过（回归：GLM-5.3 曾被迫只剩 off）；
 *  4. controlMode='toggle'（MiMo-V2.6）与 displayName ≠ wire model id；
 *  5. 默认档来自厂商文档；**厂商未记录默认档 → unspecified（resolve(undefined) 返回 undefined，不发送）**；
 *     显式非法/不支持档位仍然向下收敛（绝不"就高"）。
 *  6. step-5 语义：不存在独立的 step-5 API id；Step 5 = step-5-preview（Step 5 Preview）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  OFFICIAL_REASONING_CAPABILITIES,
  lookupOfficialReasoningCapability,
  registerProviderDeclarationLookup,
  resolveReasoningCapability,
  setReasoningCapabilityMapForTests,
} from '../backend/src/modules/ai/model-capabilities.js';
// 生产路径：注册 pi-ai 内置目录查表（解析优先级依赖它）。
import '../backend/src/modules/ai-assistant/pi-adapter/model-backend.js';

afterEach(() => {
  registerProviderDeclarationLookup(() => undefined);
  setReasoningCapabilityMapForTests(undefined);
});

const levels = (modelId: string): string[] => resolveReasoningCapability(modelId).supported;
/** 未指定档位时的解析结果：undefined = unspecified（厂商未记录默认档，不发送任何推理参数）。 */
const defaultOf = (modelId: string): string | undefined => resolveReasoningCapability(modelId).resolve(undefined);

describe('Official Reasoning Capability Registry', () => {
  it('目标模型都有注册表条目；不存在独立 step-5 条目（Step 5 = step-5-preview）', () => {
    const ids = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5-5', 'grok-4.7', 'glm-5.3', 'glm-5.3-flash', 'kimi-k3', 'deepseek-v4.1-flash', 'mimo-v2.6-pro', 'mimo-v2.6-flash', 'step-5-preview'];
    for (const id of ids) expect(lookupOfficialReasoningCapability(id)?.canonicalModelId, id).toBe(id);
    // 不得保留/虚构独立的 step-5 id：既无条目，也绝不据此伪造档位（fail-closed 到 off）。
    expect(lookupOfficialReasoningCapability('step-5')).toBeUndefined();
    expect(levels('step-5')).toEqual(['off']);
    expect(OFFICIAL_REASONING_CAPABILITIES.filter((entry) => entry.evidence === 'blocked')).toEqual([]);
  });

  it('Step 5 Preview：canonical id 与显示名分离（wire 始终用 step-5-preview）', () => {
    const entry = lookupOfficialReasoningCapability('step-5-preview')!;
    expect(entry.displayName).toBe('Step 5 Preview');
    expect(entry.canonicalModelId).toBe('step-5-preview');
    expect(entry.aliases).toEqual([]);
    expect(levels('step-5-preview')).toEqual(['low', 'medium', 'high']);
    expect(defaultOf('step-5-preview')).toBeUndefined();
  });

  it('逐模型档位与默认档（按厂商文档，不做家族批量规则）', () => {
    expect(levels('gpt-6-astra')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(levels('gpt-6.1-sol')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(levels('gpt-6.1-sol')).not.toContain('off');
    expect(levels('gpt-6-luna')).toEqual(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(levels('claude-fable-5-1')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(levels('claude-opus-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(levels('claude-sonnet-5-5')).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(levels('grok-4.7')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(levels('glm-5.3')).toEqual(['low', 'high', 'max']);
    expect(levels('glm-5.3-flash')).toEqual(['low', 'high', 'max']);
    expect(levels('kimi-k3')).toEqual(['low', 'high', 'max']);
    expect(levels('deepseek-v4.1-flash')).toEqual(['off', 'low', 'high', 'max']);
    expect(levels('mimo-v2.6-pro')).toEqual(['off', 'low']);
    expect(levels('step-5-preview')).toEqual(['low', 'medium', 'high']);
    // 默认档：厂商文档记录值
    expect(defaultOf('step-5-preview')).toBeUndefined();
    expect(defaultOf('glm-5.3')).toBe('max');
    expect(defaultOf('kimi-k3')).toBe('max');
    expect(defaultOf('grok-4.7')).toBe('high');
    expect(defaultOf('claude-opus-5-5')).toBe('medium');
    expect(defaultOf('claude-fable-5-1')).toBe('high');
    expect(defaultOf('gpt-6-luna')).toBe('medium');
    expect(defaultOf('deepseek-v4.1-flash')).toBe('high');
  });

  it('厂商未记录默认档 → unspecified：resolve(undefined) 为 undefined，绝不注入 low 之类猜测值', () => {
    // GPT-6 Astra：官方页未记录默认档（这是本轮明确修正点）
    expect(defaultOf('gpt-6-astra')).toBeUndefined();
    const projection = resolveReasoningCapability('gpt-6-astra');
    // supported levels 不变（不得因为默认档修正而改动能力集合）
    expect(projection.supported).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // 用户主动选择后，才解析出对应档位（发送方据此上 wire 参数）
    expect(projection.resolve('low')).toBe('low');
    expect(projection.resolve('medium')).toBe('medium');
    expect(projection.resolve('max')).toBe('max');
    // 显式不支持/非法档位仍然向下收敛，绝不"就高"
    expect(projection.resolve('off')).toBe('low');
    expect(projection.resolve('minimal')).toBe('low');
    expect(projection.resolve('not-a-level')).toBe('low');
    // 未知模型（fail-closed）仍解析为 off（不是 unspecified）——off-only 语义不变
    expect(defaultOf('totally-unknown-model')).toBe('off');
  });


  it('不支持 off 的模型不出现 off；允许关闭的模型才有 off', () => {
    for (const id of ['step-5-preview', 'glm-5.3', 'glm-5.3-flash', 'kimi-k3', 'grok-4.7', 'claude-opus-5-5', 'gpt-6-astra', 'gpt-6.1-sol']) {
      expect(levels(id), id).not.toContain('off');
    }
    for (const id of ['gpt-6-luna', 'deepseek-v4.1-flash', 'mimo-v2.6-pro']) {
      expect(levels(id), id).toContain('off');
    }
  });

  it('toggle 型模型不得被伪造成多档', () => {
    for (const id of ['mimo-v2.6-pro', 'mimo-v2.6-flash']) {
      const entry = lookupOfficialReasoningCapability(id)!;
      expect(entry.controlMode).toBe('toggle');
      expect(entry.supportedLevels).toEqual(['off', 'low']);
      expect(entry.wireMapping.off).toBe('none');
    }
  });

  it('带证据条目不得被 off-only 占位压过（回归：GLM-5.3 曾被迫只剩 off）', () => {
    const entry = lookupOfficialReasoningCapability('glm-5.3');
    expect(entry?.evidence).toBe('declared');
    expect(levels('glm-5.3')).toEqual(['low', 'high', 'max']);
    expect(levels('glm-5.3-flash')).toEqual(['low', 'high', 'max']);
  });



  it('Provider /models 实时声明优先于 Registry 与目录', () => {
    registerProviderDeclarationLookup((modelId) => (modelId === 'step-5-preview' ? { reasoningEfforts: ['low', 'high'], supportsImageInput: null, supportsReasoning: true } : undefined));
    expect(levels('step-5-preview')).toEqual(['low', 'high']);
    registerProviderDeclarationLookup(() => undefined);
    expect(levels('step-5-preview')).toEqual(['low', 'medium', 'high']);
  });

  it('别名 / 通配模式：带日期后缀的 provider 实际 id 命中同一模型', () => {
    for (const id of ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-0910', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-flash']) {
      expect(lookupOfficialReasoningCapability(id)?.canonicalModelId, id).toBe('deepseek-v4.1-flash');
    }
    expect(lookupOfficialReasoningCapability('kimi/kimi-k3')?.canonicalModelId).toBe('kimi-k3');
    expect(lookupOfficialReasoningCapability('claude-opus-5.5')?.canonicalModelId).toBe('claude-opus-5-5');
  });

  it('显式非法 / 不支持的档位向下收敛，绝不"就高"', () => {
    const projection = resolveReasoningCapability('glm-5.3');
    expect(projection.resolve('max')).toBe('max');
    expect(projection.resolve('medium')).toBe('low'); // medium 不支持 → 向下取 low
    expect(projection.resolve('off')).toBe('low');    // off 不支持 → 无更低档 → 首档
    expect(projection.resolve('not-a-level')).toBe('low');
    expect(projection.isSupported('off')).toBe(false);
  });


});
