import { afterEach, describe, expect, it, vi } from 'vitest';
import { callAi, type AiProtocol } from '../backend/src/modules/ai/client.js';
import { setProviderDeclarations, registerProviderDeclarationCache } from '../backend/src/modules/ai/providers/provider-declaration-cache.js';

afterEach(() => { vi.unstubAllGlobals(); setProviderDeclarations([]); });
function capture(protocol: AiProtocol) {
  const bodies: Record<string, any>[] = [];
  const fetcher = vi.fn(async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.at(-1)?.stream) {
      const frames = protocol === 'responses' ? [
        { type: 'response.output_text.delta', delta: 'ok' },
        { type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] } },
      ] : [{ choices: [{ delta: { content: 'ok' }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }];
      return new Response(frames.map(frame => `${protocol === 'responses' ? `event: ${(frame as { type: string }).type}\n` : ''}data: ${JSON.stringify(frame)}\n\n`).join('') + (protocol === 'chat-completions' ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify(protocol === 'responses' ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] } : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetcher);
  return { bodies, fetcher };
}
describe('real callAi serialized reasoning payload', () => {
  for (const protocol of ['chat-completions', 'responses'] as const) {
    for (const stream of [false, true]) {
      it(`${protocol} stream=${stream}: explicit high survives serialization`, async () => {
        const { bodies } = capture(protocol);
        const events: unknown[] = [];
        const result = await callAi({ url: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'gpt-6-astra', protocol }, { purpose: 'fixture', userPrompt: 'hi', thinkingLevel: 'high', thinkingLevelSource: 'explicit', ...(stream ? { onEvent: event => { events.push(event); } } : {}), ...(protocol === 'chat-completions' && !stream ? { tools: [{ type: 'function', function: { name: 'fixture', description: 'fixture', parameters: {} } }], extraMessages: [{ role: 'tool', content: 'fixture', tool_call_id: 'fixture' }] } : {}) });
        expect(bodies[0][protocol === 'responses' ? 'reasoning' : 'reasoning_effort']).toEqual(protocol === 'responses' ? { effort: 'high' } : 'high');
        expect(bodies[0].stream).toBe(stream ? true : undefined);
        expect(result.text).toBe('ok');
        expect(result.finishReason).toBe(protocol === 'responses' ? 'completed' : 'stop');
        if (stream) expect(events).toContainEqual({ type: 'text_delta', delta: 'ok' });
      });
    }
    for (const source of ['provider-default', 'unspecified'] as const) {
      it(`${protocol}: ${source} emits no reasoning control`, async () => {
        const { bodies } = capture(protocol);
        await callAi({ url: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'glm-5.3', protocol }, { purpose: 'fixture', userPrompt: 'hi', thinkingLevel: 'max', thinkingLevelSource: source });
        expect(bodies[0]).not.toHaveProperty('reasoning'); expect(bodies[0]).not.toHaveProperty('reasoning_effort'); expect(bodies[0]).not.toHaveProperty('thinking');
      });
    }
    for (const level of ['off', 'invalid']) {
      it(`${protocol}: unsupported ${level} fails before fetch`, async () => {
        const { fetcher } = capture(protocol);
        await expect(callAi({ url: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'gpt-6-astra', protocol }, { purpose: 'fixture', userPrompt: 'hi', thinkingLevel: level as any, thinkingLevelSource: 'explicit' })).rejects.toMatchObject({ code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
        expect(fetcher).not.toHaveBeenCalled();
      });
    }
  }
  for (const [model, level, expected] of [['step-5-preview', 'medium', { reasoning_effort: 'medium' }], ['glm-5.3', 'max', { reasoning_effort: 'max' }], ['mimo-v2.6-flash', 'off', { thinking: { type: 'disabled' } }], ['mimo-v2.6-pro', 'low', { thinking: { type: 'enabled' } }]] as const) {
    it(`${model}: native mapped payload`, async () => {
      const { bodies } = capture('chat-completions');
      await callAi({ url: 'https://fixture.invalid/v1', apiKey: 'fixture', model, protocol: 'chat-completions' }, { purpose: 'fixture', userPrompt: 'hi', thinkingLevel: level, thinkingLevelSource: 'explicit' });
      expect(bodies[0]).toMatchObject(expected);
      if (model.startsWith('mimo')) expect(bodies[0]).not.toHaveProperty('reasoning_effort');
    });
  }
  it('profile-scoped provider declaration rejects a registry-supported level disabled by current profile', async () => {
    registerProviderDeclarationCache();
    setProviderDeclarations([{ profileId: 'scope', modelId: 'gpt-6-astra', supportsImageInput: null, supportsReasoning: false, reasoningEfforts: null }]);
    const { fetcher } = capture('chat-completions');
    await expect(callAi({ profileId: 'scope', url: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'gpt-6-astra', protocol: 'chat-completions' }, { purpose: 'fixture', userPrompt: 'hi', thinkingLevel: 'high', thinkingLevelSource: 'explicit' })).rejects.toMatchObject({ code: 'AI_THINKING_LEVEL_UNSUPPORTED' });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
