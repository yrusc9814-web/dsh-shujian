/**
 * VAN-243 AI 配置存储与安全边界测试（真实 `node:sqlite`，不 mock SQL）。
 *
 * 覆盖：
 * 1. 密钥只进安全存储、SQLite `app_meta` 零明文（全表序列化断言）；
 * 2. 空 / 空白 Key 视为清空，`hasApiKey` 立刻变 false 且安全存储对应键被删；
 * 3. 元数据脏值回落默认值；
 * 4. 安全存储读取失败降级为「未配置」而不抛错。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  AI_API_KEY_SECRET,
  AI_META_KEYS,
  assertSecureStoreKey,
  readAiSettings,
  readPublicAiSettings,
  resolveEffectiveBaseUrl,
  resolveEffectiveModel,
  saveAiSettings,
  type SecretKeyValueStore,
} from '../ai-config-store';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';

/** 明文密钥样例：用于断言它绝不落 SQLite（与真实格式刻意区分，避免误匹配）。 */
const SAMPLE_SECRET = 'sk-live-super-secret-998877';

/** 纯内存密钥库（生产是 expo-secure-store，测试无需原生模块）。 */
function createMemorySecretStore(): SecretKeyValueStore & {
  readonly map: Map<string, string>;
  readonly setCalls: readonly { readonly key: string; readonly value: string }[];
} {
  const map = new Map<string, string>();
  const setCalls: { key: string; value: string }[] = [];
  return {
    map,
    setCalls,
    async getSecret(key: string): Promise<string | null> {
      return map.get(key) ?? null;
    },
    async setSecret(key: string, value: string): Promise<void> {
      map.set(key, value);
      setCalls.push({ key, value });
    },
    async deleteSecret(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

async function openDriver() {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

describe('saveAiSettings / readAiSettings：两段式存储', () => {
  it('provider / model 写 SQLite，apiKey 只进安全存储，SQLite 全表零明文', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      const saved = await saveAiSettings(driver, secretStore, {
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        apiKey: SAMPLE_SECRET,
      });
      // 返回值脱敏：不含 apiKey（连 undefined 键都不存在）。
      expect(Object.keys(saved)).toEqual(['provider', 'baseUrl', 'model', 'hasApiKey']);
      expect('apiKey' in saved).toBe(false);
      expect(saved).toEqual({
        provider: 'gemini',
        baseUrl: '',
        model: 'gemini-2.5-flash',
        hasApiKey: true,
      });
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe(SAMPLE_SECRET);

      // 读回：内部运行器用的 readAiSettings 仍能拿到明文，配置与密钥都完整。
      const reread = await readAiSettings(driver, secretStore);
      expect(reread).toEqual({
        provider: 'gemini',
        baseUrl: '',
        model: 'gemini-2.5-flash',
        apiKey: SAMPLE_SECRET,
        hasApiKey: true,
      });

      // 直接查 SQLite 全表：任何一行序列化结果都不得包含明文密钥。
      const rows = await driver.getAll<{ key: string; value: string }>(
        'SELECT key, value FROM app_meta',
      );
      expect(rows.length).toBeGreaterThan(0);
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain(SAMPLE_SECRET);
      expect(serialized).not.toContain('sk-live');

      // 元数据键必须真实落库，值精确匹配。
      const byKey = new Map(rows.map((row) => [row.key, row.value]));
      expect(byKey.get(AI_META_KEYS.provider)).toBe('gemini');
      expect(byKey.get(AI_META_KEYS.model)).toBe('gemini-2.5-flash');
    } finally {
      await driver.close();
    }
  });

  it('全库所有表都不得出现明文密钥（防止误写进 books / outbox 等）', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, { apiKey: SAMPLE_SECRET });
      const tables = await driver.getAll<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
      );
      expect(tables.length).toBeGreaterThan(0);
      for (const table of tables) {
        const rows = await driver.getAll<Record<string, unknown>>(
          `SELECT * FROM "${table.name}"`,
        );
        expect(JSON.stringify(rows)).not.toContain(SAMPLE_SECRET);
      }
    } finally {
      await driver.close();
    }
  });

  it('空白 apiKey 视为清空：hasApiKey 变 false 且安全存储键被删除', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, { apiKey: SAMPLE_SECRET });
      expect(secretStore.map.has(AI_API_KEY_SECRET)).toBe(true);

      const cleared = await saveAiSettings(driver, secretStore, { apiKey: '   ' });
      expect(cleared.hasApiKey).toBe(false);
      expect('apiKey' in cleared).toBe(false);
      expect(secretStore.map.has(AI_API_KEY_SECRET)).toBe(false);
      expect(await readAiSettings(driver, secretStore)).toMatchObject({
        hasApiKey: false,
        apiKey: '',
      });
    } finally {
      await driver.close();
    }
  });

  it('空串 apiKey 同样删除密钥，且不产生空的 SQLite 键', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, { apiKey: SAMPLE_SECRET });
      await saveAiSettings(driver, secretStore, { apiKey: '' });
      const rows = await driver.getAll<{ key: string; value: string }>(
        'SELECT key, value FROM app_meta',
      );
      expect(rows.some((row) => row.value.includes('sk-live'))).toBe(false);
      expect(secretStore.map.size).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('省略 apiKey 时保持既有密钥不变（只改 model / baseUrl）', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, { apiKey: SAMPLE_SECRET, model: 'gpt-4o-mini' });
      const after = await saveAiSettings(driver, secretStore, {
        model: '  gpt-4.1-mini  ',
        baseUrl: '  https://proxy.example.com/v1/  ',
      });
      expect(after.model).toBe('gpt-4.1-mini');
      expect(after.baseUrl).toBe('https://proxy.example.com/v1/');
      expect(after.hasApiKey).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('默认值为 openai_compatible / 空 baseUrl / 空 model / 无 Key', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      expect(await readAiSettings(driver, secretStore)).toEqual({
        provider: 'openai_compatible',
        baseUrl: '',
        model: '',
        apiKey: '',
        hasApiKey: false,
      });
      expect(resolveEffectiveModel(await readAiSettings(driver, secretStore))).toBe('gpt-4o-mini');
      expect(resolveEffectiveBaseUrl(await readAiSettings(driver, secretStore))).toBe(
        'https://api.openai.com/v1',
      );
    } finally {
      await driver.close();
    }
  });

  it('app_meta 里的非法 provider 脏值回落到默认 provider', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, 'not-a-provider', 1)`,
        [AI_META_KEYS.provider],
      );
      const settings = await readAiSettings(driver, secretStore);
      expect(settings.provider).toBe('openai_compatible');
    } finally {
      await driver.close();
    }
  });

  it('安全存储读取抛错时降级为未配置，绝不向上抛', async () => {
    const driver = await openDriver();
    const brokenStore: SecretKeyValueStore = {
      async getSecret(): Promise<string | null> {
        throw new Error('keystore unavailable');
      },
      async setSecret(): Promise<void> {
        throw new Error('keystore unavailable');
      },
      async deleteSecret(): Promise<void> {
        throw new Error('keystore unavailable');
      },
    };
    try {
      await expect(readAiSettings(driver, brokenStore)).resolves.toMatchObject({
        apiKey: '',
        hasApiKey: false,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('SecureStore 键名约束', () => {
  it('只允许字母 / 数字 / 点 / 下划线 / 连字符', () => {
    expect(assertSecureStoreKey('glint.ai.api_key')).toBe('glint.ai.api_key');
    expect(assertSecureStoreKey('glint-ai_api.key-1')).toBe('glint-ai_api.key-1');
    expect(() => assertSecureStoreKey('glint:ai:api_key')).toThrowError(/非法键名/u);
    expect(() => assertSecureStoreKey('glint/ai/api_key')).toThrowError(/非法键名/u);
    expect(() => assertSecureStoreKey('')).toThrowError(/非法键名/u);
    // 模块内置常量本身必须是合法键名。
    expect(assertSecureStoreKey(AI_API_KEY_SECRET)).toBe(AI_API_KEY_SECRET);
  });
});

describe('readPublicAiSettings：公开脱敏边界', () => {
  it('返回对象键恰为 provider/baseUrl/model/hasApiKey，绝无 apiKey 键', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, {
        provider: 'gemini',
        baseUrl: 'https://example.test/v1',
        model: 'gemini-2.5-flash',
        apiKey: SAMPLE_SECRET,
      });
      const result = await readPublicAiSettings(driver, secretStore);
      expect(Object.keys(result)).toEqual(['provider', 'baseUrl', 'model', 'hasApiKey']);
      expect('apiKey' in result).toBe(false);
      expect(result).toEqual({
        provider: 'gemini',
        baseUrl: 'https://example.test/v1',
        model: 'gemini-2.5-flash',
        hasApiKey: true,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('saveAiSettings：跨存储失败保护', () => {
  it('setSecret 抛错时 rejects，app_meta 保持旧值且旧密钥仍在', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      // 先保存旧配置（旧 provider + 旧密钥）。
      await saveAiSettings(driver, secretStore, {
        provider: 'openai_compatible',
        model: 'gpt-4o-mini',
        apiKey: SAMPLE_SECRET,
      });

      const failingStore: SecretKeyValueStore = {
        async getSecret(key: string): Promise<string | null> {
          return secretStore.map.get(key) ?? null;
        },
        async setSecret(): Promise<void> {
          throw new Error('keystore write failed');
        },
        async deleteSecret(key: string): Promise<void> {
          secretStore.map.delete(key);
        },
      };
      await expect(
        saveAiSettings(driver, failingStore, { provider: 'gemini', apiKey: 'sk-new-key' }),
      ).rejects.toThrowError('keystore write failed');

      // app_meta 未被改写：provider 保持旧值。
      const rows = await driver.getAll<{ key: string; value: string }>(
        'SELECT key, value FROM app_meta',
      );
      const byKey = new Map(rows.map((row) => [row.key, row.value]));
      expect(byKey.get(AI_META_KEYS.provider)).toBe('openai_compatible');
      expect(byKey.get(AI_META_KEYS.model)).toBe('gpt-4o-mini');
      // 旧密钥仍在安全存储里。
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe(SAMPLE_SECRET);
    } finally {
      await driver.close();
    }
  });

  it('deleteSecret 抛错时同样不改写 app_meta', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, {
        provider: 'openai_compatible',
        apiKey: SAMPLE_SECRET,
      });

      const failingStore: SecretKeyValueStore = {
        async getSecret(key: string): Promise<string | null> {
          return secretStore.map.get(key) ?? null;
        },
        async setSecret(key: string, value: string): Promise<void> {
          secretStore.map.set(key, value);
        },
        async deleteSecret(): Promise<void> {
          throw new Error('keystore delete failed');
        },
      };
      await expect(
        saveAiSettings(driver, failingStore, { provider: 'gemini', apiKey: '   ' }),
      ).rejects.toThrowError('keystore delete failed');

      const rows = await driver.getAll<{ key: string; value: string }>(
        'SELECT key, value FROM app_meta',
      );
      const byKey = new Map(rows.map((row) => [row.key, row.value]));
      expect(byKey.get(AI_META_KEYS.provider)).toBe('openai_compatible');
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe(SAMPLE_SECRET);
    } finally {
      await driver.close();
    }
  });

  it('app_meta 事务失败 → 旧密钥被回滚，错误原样抛出', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    const txError = new Error('app_meta write failed');
    try {
      // 旧配置：旧密钥 sk-old。
      await saveAiSettings(driver, secretStore, {
        provider: 'openai_compatible',
        apiKey: 'sk-old-secret',
      });

      const txSpy = vi
        .spyOn(driver, 'withTransaction')
        .mockRejectedValueOnce(txError);

      await expect(
        saveAiSettings(driver, secretStore, {
          provider: 'gemini',
          apiKey: 'sk-new-secret',
        }),
      ).rejects.toThrowError('app_meta write failed');
      expect(txSpy).toHaveBeenCalledTimes(1);

      // 新密钥已写入安全存储，随后被回滚为旧密钥。
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe('sk-old-secret');
      // app_meta 仍是旧值。
      const rows = await driver.getAll<{ key: string; value: string }>(
        'SELECT key, value FROM app_meta',
      );
      const byKey = new Map(rows.map((row) => [row.key, row.value]));
      expect(byKey.get(AI_META_KEYS.provider)).toBe('openai_compatible');
    } finally {
      vi.restoreAllMocks();
      await driver.close();
    }
  });

  it('app_meta 事务失败且此前无旧密钥 → 回滚为删除密钥', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      vi.spyOn(driver, 'withTransaction').mockRejectedValueOnce(
        new Error('app_meta write failed'),
      );
      // 带 meta 字段才会真正走 app_meta 事务分支。
      await expect(
        saveAiSettings(driver, secretStore, {
          model: 'gpt-4o',
          apiKey: 'sk-brand-new',
        }),
      ).rejects.toThrowError('app_meta write failed');
      expect(secretStore.map.size).toBe(0);
    } finally {
      vi.restoreAllMocks();
      await driver.close();
    }
  });

  it('只改元数据（apiKey 缺席）时不触碰安全存储（set/delete 各 0 次调用）', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, { apiKey: SAMPLE_SECRET });
      const setSpy = vi.spyOn(secretStore, 'setSecret');
      const deleteSpy = vi.spyOn(secretStore, 'deleteSecret');

      await saveAiSettings(driver, secretStore, { model: 'gpt-4.1-mini' });
      expect(setSpy).toHaveBeenCalledTimes(0);
      expect(deleteSpy).toHaveBeenCalledTimes(0);
      // 密钥不受影响。
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe(SAMPLE_SECRET);
    } finally {
      vi.restoreAllMocks();
      await driver.close();
    }
  });

  it('保存前 getSecret 失败 → 直接抛错，绝不盲写 / 瞎删既有密钥', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, {
        provider: 'openai_compatible',
        model: 'gpt-4o-mini',
        apiKey: SAMPLE_SECRET,
      });
      const brokenGetStore: SecretKeyValueStore = {
        async getSecret(): Promise<string | null> {
          throw new Error('keystore read failed');
        },
        async setSecret(key: string, value: string): Promise<void> {
          secretStore.map.set(key, value);
        },
        async deleteSecret(key: string): Promise<void> {
          secretStore.map.delete(key);
        },
      };
      const setSpy = vi.spyOn(secretStore, 'setSecret');
      const deleteSpy = vi.spyOn(secretStore, 'deleteSecret');
      await expect(
        saveAiSettings(driver, brokenGetStore, { model: 'gpt-4o', apiKey: 'sk-new' }),
      ).rejects.toThrowError('keystore read failed');
      // 连安全存储都读不出来时不写不删：旧密钥与旧元数据都被完整保留。
      expect(setSpy).toHaveBeenCalledTimes(0);
      expect(deleteSpy).toHaveBeenCalledTimes(0);
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe(SAMPLE_SECRET);
      expect((await readAiSettings(driver, secretStore)).model).toBe('gpt-4o-mini');
    } finally {
      vi.restoreAllMocks();
      await driver.close();
    }
  });

  it('只改模型名时 app_meta 事务失败 → 原有 API Key 完好，deleteSecret 0 次调用', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, {
        provider: 'openai_compatible',
        model: 'gpt-4o-mini',
        apiKey: SAMPLE_SECRET,
      });
      const getSpy = vi.spyOn(secretStore, 'getSecret');
      const setSpy = vi.spyOn(secretStore, 'setSecret');
      const deleteSpy = vi.spyOn(secretStore, 'deleteSecret');
      vi.spyOn(driver, 'withTransaction').mockRejectedValueOnce(
        new Error('app_meta write failed'),
      );

      await expect(
        saveAiSettings(driver, secretStore, { model: 'deepseek-reasoner' }),
      ).rejects.toThrowError('app_meta write failed');

      // apiKey 缺席：安全存储零读取、零写入、零删除。
      expect(getSpy).toHaveBeenCalledTimes(0);
      expect(setSpy).toHaveBeenCalledTimes(0);
      expect(deleteSpy).toHaveBeenCalledTimes(0);
      // 原有 API Key 与元数据都完好无损。
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe(SAMPLE_SECRET);
      expect((await readAiSettings(driver, secretStore)).model).toBe('gpt-4o-mini');
    } finally {
      vi.restoreAllMocks();
      await driver.close();
    }
  });
});

describe('resolveEffective*：入参放宽', () => {
  it('PublicAiSettings 可直接传入 resolveEffectiveModel / resolveEffectiveBaseUrl', async () => {
    const driver = await openDriver();
    const secretStore = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secretStore, {
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        apiKey: SAMPLE_SECRET,
      });
      const publicSettings = await readPublicAiSettings(driver, secretStore);
      expect(resolveEffectiveModel(publicSettings)).toBe('gemini-2.5-flash');
      expect(resolveEffectiveBaseUrl(publicSettings)).toBe('https://generativelanguage.googleapis.com/v1beta');

      // 空值回落到厂商默认。
      const fallback = await readPublicAiSettings(driver, createMemorySecretStore());
      expect(resolveEffectiveModel(fallback)).toBe('gemini-2.5-flash');
      expect(resolveEffectiveBaseUrl(fallback)).toBe(
        'https://generativelanguage.googleapis.com/v1beta',
      );
    } finally {
      await driver.close();
    }
  });
});
