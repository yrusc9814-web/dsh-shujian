import { afterEach, describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { TrainingPoolService } from '../backend/src/modules/learning/training-pool/service.js';
import { createStandaloneLearningAiClient } from '../backend/src/modules/learning/standalone-ai.js';
import { DshAi, type DshAiServices } from '../plugin/src/dsh-ai.js';

const config = { url: 'https://fixture.invalid/v1', model: 'standalone-actual-model', apiKey: 'synthetic-only', protocol: 'chat-completions' as const };
afterEach(() => vi.unstubAllGlobals());

describe('Step 4 batch 1 targeted repairs', () => {
  it('rejects a credential store at the shared service boundary without reading it', () => {
    const status = vi.fn();
    const resolve = vi.fn();
    expect(() => new TrainingPoolService({} as never, { status, resolve } as never)).toThrow(/injected AI client factory/);
    expect(status).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('keeps the entire shared pool dependency graph free of standalone credential adapters', async () => {
    const result = await build({ entryPoints: ['backend/src/modules/learning/training-pool/service.ts'], bundle: true, platform: 'node', format: 'esm', packages: 'external', write: false, metafile: true, logLevel: 'silent' });
    const inputs = Object.keys(result.metafile!.inputs).map((file) => file.replaceAll('\\', '/'));
    expect(inputs).toContain('backend/src/modules/learning/training-pool/service.ts');
    expect(inputs.filter((file) => /standalone|ai-http-client|credentials|ai-profiles|ai-config/.test(file))).toEqual([]);
  });

  it('preserves the standalone model label and HTTP result on a successful call', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"value":7}' } }] }), { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createStandaloneLearningAiClient(config);
    expect(client.modelName).toBe(config.model);
    expect(await client.call({ prompt: 'synthetic fixture' })).toEqual({ content: '{"value":7}', protocol: 'chat-completions' });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.model).toBe(config.model);
  });

  it('returns the actual prepared provider/model, not a later default selection', async () => {
    const ai = new DshAi({ version: () => 1, writable: () => true, acknowledge: async () => {} });
    let selectedModel = 'selected-before-call';
    const services: DshAiServices = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'selected-provider', model: selectedModel }) },
      llm: { prepareCall: vi.fn(async () => ({
        config: { provider: 'prepared-provider', model: 'prepared-model', reasoningEffort: 'high' },
        async *stream() {
          selectedModel = 'changed-during-call';
          yield { type: 'text-delta', index: 0, text: '{"value":7}' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      })) },
    };
    const detach = ai.attach(services);
    try {
      const response = await ai.client.call({ prompt: 'synthetic fixture' });
      expect(response.selection).toEqual({ provider: 'prepared-provider', model: 'prepared-model', reasoningEffort: 'high' });
      expect(ai.status().selection?.model).toBe('changed-during-call');
      expect(response.selection?.model).not.toBe(ai.status().selection?.model);
    } finally { ai.stop(); await detach(); }
  });
});
