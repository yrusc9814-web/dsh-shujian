import { afterEach, describe, expect, it } from 'vitest';
import { freezeReasoningCapability, resolveReasoningCapability } from '../backend/src/modules/ai/model-capabilities.js';
import { registerProviderDeclarationCache, setProviderDeclarations } from '../backend/src/modules/ai/providers/provider-declaration-cache.js';
import { buildPiModelBackend } from '../backend/src/modules/ai-assistant/pi-adapter/model-backend.js';
import { applyNativeReasoningWireFix } from '../backend/src/modules/ai-assistant/pi-adapter/reasoning-wire.js';

afterEach(() => setProviderDeclarations([]));
describe('frozen reasoning source contract', () => {
  for (const modelId of ['gpt-6-astra', 'step-5-preview', 'deepseek-v4.1-flash']) {
    for (const thinkingLevelSource of ['provider-default', 'unspecified'] as const) {
      it(`${modelId} ${thinkingLevelSource}: effective low is not explicit intent`, () => {
        const result = applyNativeReasoningWireFix({ modelId, thinkingLevel: 'low', thinkingLevelSource, modelReasoning: true, thinkingLevelMap: { low: 'low' } }, { model: modelId, reasoning_effort: 'low' });
        expect(result).toEqual({ model: modelId });
      });
    }
  }
  it('unknown and explicitly disabled stay reasoning=false, while a declared off mapping stays true', () => {
    registerProviderDeclarationCache();
    for (const [modelId, supportsReasoning, reasoningEfforts, expected] of [
      ['unknown-fixture', null, null, false],
      ['gpt-6-astra', false, null, false],
      ['gpt-6-astra', true, JSON.stringify(['off']), true],
    ] as const) {
      setProviderDeclarations([{ profileId: 'scope', modelId, supportsReasoning, reasoningEfforts, supportsImageInput: null }]);
      const config = { url: 'https://fixture.invalid/v1', apiKey: 'fixture', model: modelId, protocol: 'chat-completions' };
      const before = buildPiModelBackend(config, { profileId: 'scope' }).model.reasoning;
      const frozen = freezeReasoningCapability(resolveReasoningCapability(modelId, 'scope'), before);
      setProviderDeclarations([]);
      expect(before).toBe(expected);
      expect(buildPiModelBackend(config, { profileId: 'scope', reasoningCapability: frozen }).model.reasoning).toBe(expected);
    }
  });
});
