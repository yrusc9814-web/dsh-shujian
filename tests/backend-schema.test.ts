import { describe, expect, it } from 'vitest';
import { learningConfigSchema } from '../backend/src/modules/learning/schema.js';

describe('learning config schema', () => {
  it('applies safe defaults', () => {
    expect(learningConfigSchema.parse({ userName: '小羊咩咩' })).toMatchObject({
      userName: '小羊咩咩',
      profile: { goals: [], weeklyMinutes: 0 },
      preferences: { language: 'zh-CN', reminderEnabled: false },
    });
  });

  it('rejects invalid reminder time and excessive minutes', () => {
    expect(() => learningConfigSchema.parse({ userName: 'a', profile: { weeklyMinutes: 10081 } })).toThrow();
    expect(() => learningConfigSchema.parse({ userName: 'a', preferences: { reminderTime: '25:00' } })).toThrow();
  });
});
