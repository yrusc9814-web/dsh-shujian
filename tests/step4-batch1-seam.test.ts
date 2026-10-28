import { describe, expect, it, vi } from 'vitest';
import { StandaloneTrainingPoolService as TrainingPoolService } from '../backend/src/modules/learning/standalone-training-pool.js';
import { createStandaloneLearningAiClient, createStandaloneLearningAiClientFactory } from '../backend/src/modules/learning/standalone-ai.js';
import { LearningRequestError } from '../backend/src/modules/learning/errors.js';
import type { LearningAiClient } from '../backend/src/modules/learning/ai-client.js';

const config = { url: 'https://standalone-fixture.invalid/v1', model: 'fixture-model', apiKey: 'fixture-key' } as const;

describe('Step 4 batch 1 seam regressions', () => {
  it('keeps standalone invalid JSON and schema failures retryable for the pool budget', async () => {
    const fetchMock = vi.fn(async () => new Response('{"choices":[{"message":{"content":"not json"}}]}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const client: LearningAiClient = createStandaloneLearningAiClient(config);
    expect(client.modelName).toBe(config.model);
    const error = await client.generateStructured({ prompt: 'fixture', schema: { parse: (data: unknown) => data as never } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LearningRequestError);
    expect((error as LearningRequestError).statusCode).toBe(502);
    expect((error as LearningRequestError).message).not.toContain('not json');
    const schemaError = await client.generateStructured({ prompt: 'fixture', schema: { parse: () => { throw new Error('fixture schema'); } } }).catch((e: unknown) => e);
    expect(schemaError).toBeInstanceOf(LearningRequestError);
    expect((schemaError as LearningRequestError).statusCode).toBe(502);
    vi.unstubAllGlobals();
  });

  it('bindRuntimeResolver fails fast when the pool actually calls a different client factory', () => {
    const prisma = {} as never;
    const factoryA = createStandaloneLearningAiClientFactory(async () => null);
    const factoryB = createStandaloneLearningAiClientFactory(async () => null);
    const poolFromB = new TrainingPoolService(prisma, factoryB);
    const resolverA = { id: 'resolver-a' };
    expect(() => poolFromB.bindRuntimeResolver(resolverA, factoryA)).toThrow(/client factory/);
    expect(poolFromB.boundRuntimeResolver).toBeNull();
    const poolFromA = new TrainingPoolService(prisma, factoryA);
    expect(() => poolFromA.bindRuntimeResolver(resolverA, factoryA)).not.toThrow();
    expect(poolFromA.boundRuntimeResolver).toBe(resolverA);
    expect(poolFromA.boundClientFactoryIs(factoryA)).toBe(true);
    // Rebinding the same resolver is idempotent and never replaces the already-adopted factory.
    expect(() => poolFromA.bindRuntimeResolver(resolverA, factoryB)).not.toThrow();
    expect(poolFromA.boundClientFactoryIs(factoryA)).toBe(true);
    expect(poolFromA.boundClientFactoryIs(factoryB)).toBe(false);
    expect(() => poolFromA.bindRuntimeResolver({ id: 'other' }, factoryA)).toThrow(/已绑定其它 runtime resolver/);
  });
});
