/**
 * 设置页 AI 配置编排测试（VAN-247）。
 *
 * 覆盖验收条款：
 * - 保存 `provider / baseUrl / model / apiKey` 后重开数据库（同一 `SecretKeyValueStore` 模拟
 *   `expo-secure-store` 跨进程存活）配置 100% 恢复，`hasApiKey === true`；
 * - SQLite 全库扫描（`app_meta` / `sync_outbox` 及所有表）**绝不出现**任何密钥明文；
 * - 「仅改模型名、密钥框留空」不误删既有密钥；
 * - 「清除密钥」后 `hasApiKey === false` 且安全存储同步删除。
 *
 * 本测试直接驱动设置页实际使用的编排 API（`readPublicAiSettings` / `saveAiSettings`），
 * 与 `SettingsOverlay.handleSaveAi / handleClearKey` 的调用参数逐字一致；
 * 明文密钥改用内部运行器口径的 `readAiSettings` 单独验证。
 */
import { describe, expect, it } from 'vitest';

import {
  AI_API_KEY_SECRET,
  readAiSettings,
  readPublicAiSettings,
  saveAiSettings,
  type SecretKeyValueStore,
} from '../../ai/ai-config-store';
import { APP_META_KEYS } from '../../db/app-meta';
import type { SqliteDriver } from '../../db/driver';
import { runLocalMigrations } from '../../db/migrations';
import {
  currentPid,
  loadNodeFs,
  loadNodeOs,
  openNodeSqliteTestDriver,
} from '../../db/__tests__/node-sqlite-driver';

const SECRET_VALUE = 'sk-glint-secret-9999';
/** 只用于「零明文」断言的相对片段：即使前导被裁剪也不该出现在 SQLite。 */
const SECRET_FRAGMENT = 'sk-glint-secret-9999';

/** 内存版 `expo-secure-store`：跨「重开数据库」存活，模拟同一台设备的安全存储。 */
function createMemorySecretStore(initial: Record<string, string> = {}): {
  readonly store: SecretKeyValueStore;
  readonly dump: () => Record<string, string>;
} {
  const values = new Map<string, string>(Object.entries(initial));
  return {
    store: {
      async getSecret(key: string): Promise<string | null> {
        return values.get(key) ?? null;
      },
      async setSecret(key: string, value: string): Promise<void> {
        values.set(key, value);
      },
      async deleteSecret(key: string): Promise<void> {
        values.delete(key);
      },
    },
    dump: () => Object.fromEntries(values.entries()),
  };
}

let tempFileCounter = 0;

/** 打开一个文件库（`node:sqlite` 支持重开同一路径，用来模拟 App 重启）。 */
async function openFileDriver(): Promise<{ readonly driver: SqliteDriver; readonly path: string }> {
  const os = loadNodeOs();
  const path = `${os.tmpdir()}/glint-settings-${currentPid()}-${tempFileCounter++}.db`;
  const fs = loadNodeFs();
  fs.rmSync(path, { force: true });
  const driver = await openNodeSqliteTestDriver(path);
  await runLocalMigrations(driver);
  return { driver, path };
}

describe('VAN-247 / 设置页 AI Key 重启持久与 SQLite 零明文', () => {
  it('保存配置 → 重开数据库 → 配置与 hasApiKey 完整恢复，且 SQLite 零明文', async () => {
    const fs = loadNodeFs();
    const { driver, path } = await openFileDriver();
    const secrets = createMemorySecretStore();
    try {
      const saved = await saveAiSettings(driver, secrets.store, {
        provider: 'gemini',
        baseUrl: 'https://example.test/v1beta',
        model: 'gemini-2.5-flash',
        apiKey: SECRET_VALUE,
      });
      // 编排 API 返回值脱敏：无 apiKey 键。
      expect('apiKey' in saved).toBe(false);
      expect(saved.hasApiKey).toBe(true);
      expect(saved.provider).toBe('gemini');
      expect(saved.baseUrl).toBe('https://example.test/v1beta');
      expect(saved.model).toBe('gemini-2.5-flash');
      // 密钥只进安全存储，不进内存快照以外的任何持久层。
      expect(secrets.dump()[AI_API_KEY_SECRET]).toBe(SECRET_VALUE);

      // 模拟 App 重启：关库、重开同一路径。
      await driver.close();
      const reopened = await openNodeSqliteTestDriver(path);
      try {
        // 同一安全存储（=同一台设备）→ 编排层配置完整恢复（脱敏快照）。
        const restoredPublic = await readPublicAiSettings(reopened, secrets.store);
        expect(restoredPublic.hasApiKey).toBe(true);
        expect(restoredPublic.provider).toBe('gemini');
        expect(restoredPublic.baseUrl).toBe('https://example.test/v1beta');
        expect(restoredPublic.model).toBe('gemini-2.5-flash');
        expect('apiKey' in restoredPublic).toBe(false);

        // 内部运行器口径：明文密钥仍可读回。
        const restored = await readAiSettings(reopened, secrets.store);
        expect(restored.hasApiKey).toBe(true);
        expect(restored.provider).toBe('gemini');
        expect(restored.baseUrl).toBe('https://example.test/v1beta');
        expect(restored.model).toBe('gemini-2.5-flash');
        expect(restored.apiKey).toBe(SECRET_VALUE);

        // 换一个空白安全存储（=Key 被系统清掉）→ 只回落「无 Key」，配置仍在。
        const noSecrets = createMemorySecretStore();
        const withoutKey = await readPublicAiSettings(reopened, noSecrets.store);
        expect(withoutKey.hasApiKey).toBe(false);
        expect(withoutKey.provider).toBe('gemini');
        expect(withoutKey.model).toBe('gemini-2.5-flash');

        // SQLite 零明文：全表扫描每一行的每一个文本列。
        const tables = await reopened.getAll<{ readonly name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        );
        expect(tables.length).toBeGreaterThan(10);
        let scannedCells = 0;
        for (const table of tables) {
          const rows = await reopened.getAll<Record<string, unknown>>(
            `SELECT * FROM \"${table.name}\"`,
          );
          for (const row of rows) {
            for (const value of Object.values(row)) {
              if (typeof value !== 'string') {
                continue;
              }
              scannedCells += 1;
              expect(value.includes(SECRET_FRAGMENT)).toBe(false);
              expect(value).not.toContain(SECRET_VALUE);
            }
          }
        }
        expect(scannedCells).toBeGreaterThan(0);

        // 定向复核：`app_meta` 与 `sync_outbox` 明确不含密钥。
        const metaHits = await reopened.getFirst<{ readonly count: number }>(
          "SELECT COUNT(*) AS count FROM app_meta WHERE value LIKE '%sk-glint-secret-9999%'",
        );
        expect(metaHits?.count).toBe(0);
        const outboxHits = await reopened.getFirst<{ readonly count: number }>(
          "SELECT COUNT(*) AS count FROM sync_outbox WHERE payload_json LIKE '%sk-glint-secret-9999%'",
        );
        expect(outboxHits?.count).toBe(0);
        // 配置本身仍真实落在 app_meta（非敏感字段）。
        const providerRow = await reopened.getFirst<{ readonly value: string }>(
          'SELECT value FROM app_meta WHERE key = ?',
          [APP_META_KEYS.aiProvider],
        );
        expect(providerRow?.value).toBe('gemini');
      } finally {
        await reopened.close();
      }
    } finally {
      fs.rmSync(path, { force: true });
    }
  });

  it('仅改模型名、密钥框留空 → 既有密钥不被误删', async () => {
    const { driver, path } = await openFileDriver();
    const fs = loadNodeFs();
    const secrets = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secrets.store, { apiKey: SECRET_VALUE });
      // 设置页保存逻辑：trim 后为空时整字段缺席（不是传空串）。
      const next = await saveAiSettings(driver, secrets.store, {
        provider: 'anthropic',
        baseUrl: '',
        model: 'claude-sonnet-4-5',
      });
      expect(next.hasApiKey).toBe(true);
      expect(next.provider).toBe('anthropic');
      expect(next.model).toBe('claude-sonnet-4-5');
      // 密钥框留空不误删：安全存储里明文仍在，内部口径可读回。
      expect(secrets.dump()[AI_API_KEY_SECRET]).toBe(SECRET_VALUE);
      expect((await readAiSettings(driver, secrets.store)).apiKey).toBe(SECRET_VALUE);
    } finally {
      await driver.close();
      fs.rmSync(path, { force: true });
    }
  });

  it('清除密钥 → hasApiKey 立即为 false，安全存储同步删除，SQLite 仍零明文', async () => {
    const { driver, path } = await openFileDriver();
    const fs = loadNodeFs();
    const secrets = createMemorySecretStore();
    try {
      await saveAiSettings(driver, secrets.store, {
        provider: 'openai_compatible',
        baseUrl: 'https://example.test/v1',
        model: 'gpt-4o-mini',
        apiKey: SECRET_VALUE,
      });
      const cleared = await saveAiSettings(driver, secrets.store, { apiKey: '' });
      expect(cleared.hasApiKey).toBe(false);
      expect('apiKey' in cleared).toBe(false);
      expect(cleared.provider).toBe('openai_compatible');
      expect(cleared.model).toBe('gpt-4o-mini');
      expect(secrets.dump()[AI_API_KEY_SECRET]).toBeUndefined();
      expect((await readAiSettings(driver, secrets.store)).apiKey).toBe('');

      const metaHits = await driver.getFirst<{ readonly count: number }>(
        "SELECT COUNT(*) AS count FROM app_meta WHERE value LIKE '%sk-glint-secret-9999%'",
      );
      expect(metaHits?.count).toBe(0);
    } finally {
      await driver.close();
      fs.rmSync(path, { force: true });
    }
  });

  it('空白安全存储 + 空数据库 → 默认厂商、无 Key、绝不抛错', async () => {
    const { driver, path } = await openFileDriver();
    const fs = loadNodeFs();
    try {
      const settings = await readPublicAiSettings(driver, createMemorySecretStore().store);
      expect(settings.hasApiKey).toBe(false);
      expect(settings.provider).toBe('openai_compatible');
      expect(settings.baseUrl).toBe('');
      expect(settings.model).toBe('');
      expect('apiKey' in settings).toBe(false);
    } finally {
      await driver.close();
      fs.rmSync(path, { force: true });
    }
  });
});
