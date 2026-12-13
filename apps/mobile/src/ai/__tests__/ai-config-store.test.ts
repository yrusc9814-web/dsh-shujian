/**
 * VAN-243 AI 配置存储与安全边界测试（真实 `node:sqlite`，不 mock SQL）。
 *
 * 覆盖：
 * 1. 密钥只进安全存储、SQLite `app_meta` 零明文（全表序列化断言）；
 * 2. 空 / 空白 Key 视为清空，`hasApiKey` 立刻变 false 且安全存储对应键被删；
 * 3. 元数据脏值回落默认值；
 * 4. 安全存储读取失败降级为「未配置」而不抛错。
 */
import { describe, expect, it } from 'vitest';

import {
  AI_API_KEY_SECRET,
  AI_META_KEYS,
  assertSecureStoreKey,
  readAiSettings,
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
      expect(saved).toEqual({
        provider: 'gemini',
        baseUrl: '',
        model: 'gemini-2.5-flash',
        apiKey: SAMPLE_SECRET,
        hasApiKey: true,
      });
      expect(secretStore.map.get(AI_API_KEY_SECRET)).toBe(SAMPLE_SECRET);

      // 读回：配置与密钥都完整。
      const reread = await readAiSettings(driver, secretStore);
      expect(reread).toEqual(saved);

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
      expect(cleared.apiKey).toBe('');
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
      expect(after.apiKey).toBe(SAMPLE_SECRET);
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
