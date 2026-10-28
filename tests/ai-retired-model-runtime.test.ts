import { describe, expect, it } from 'vitest';
import { callAi } from '../backend/src/modules/ai/client.js';

describe('retired model admission', () => {
  it('direct client cannot bypass retirement', async () => {
    await expect(callAi({ url: 'https://fixture.invalid/v1', apiKey: 'fixture', model: ' STEP-3.7-FLASH ', protocol: 'responses' }, { purpose: 'fixture', userPrompt: 'hi' })).rejects.toMatchObject({ code: 'AI_MODEL_NOT_AVAILABLE' });
  });
});
