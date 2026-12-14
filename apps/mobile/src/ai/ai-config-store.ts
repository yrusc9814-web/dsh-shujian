/**
 * 全端统一 AI 配置存储（VAN-243）。
 *
 * 两段式存储，边界清晰：
 * - **密钥**（API Key）只走 `SecretKeyValueStore`（生产实现 = `expo-secure-store`，
 *   Android Keystore 加密）；SQLite 永远看不到明文 Key；
 * - **非敏感元数据**（provider / baseUrl / model）落 `app_meta`，与阅读偏好同表同写入口径。
 *
 * 红线：
 * - `saveAiSettings` 里 `apiKey` 只可能进入 `secretStore`，**任何分支都绝不写 `app_meta`**；
 *   空串 / 全空白视为「清除密钥」，调用 `deleteSecret` 而不是写入空值；
 * - 读取失败（Keystore 被清 / 系统异常）不抛给 UI，一律降级为「无 Key」；
 * - 本文件平台无关（不 import 任何原生模块），可在 Node Vitest 下跑真实 `node:sqlite`。
 */
import { AI_PROVIDERS, DEFAULT_AI_BASE_URLS, DEFAULT_AI_MODELS } from '@glint/core';
import type { AiProvider } from '@glint/core';

import type { SqliteDriver } from '../db/driver';
import { APP_META_KEYS, writeAppMeta } from '../db/app-meta';

/** 平台无关的安全键值存储接口。 */
export interface SecretKeyValueStore {
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecret(key: string): Promise<void>;
}

/**
 * `app_meta` 里的 AI 非敏感配置键。
 *
 * 真源在 `db/app-meta.ts`（与阅读偏好同表同口径），这里只做别名，
 * 避免两处各写一遍字符串字面量。
 */
export const AI_META_KEYS = {
  provider: APP_META_KEYS.aiProvider,
  baseUrl: APP_META_KEYS.aiBaseUrl,
  model: APP_META_KEYS.aiModel,
} as const;

/**
 * 安全存储里的 API Key 键名。
 *
 * `expo-secure-store` 只允许 `[A-Za-z0-9._-]`，因此使用点分键名（绝不使用冒号 / 斜杠）。
 */
export const AI_API_KEY_SECRET = 'glint.ai.api_key';

/**
 * 校验 `SecureStore` 键名合法性（纯函数，平台无关，供适配器与单测共用）。
 *
 * 只允许 `[A-Za-z0-9._-]` 且非空；非法键名在写入前快速失败，
 * 避免原生层抛出的错误信息不可读。
 */
export function assertSecureStoreKey(key: string): string {
  if (!/^[A-Za-z0-9._-]+$/u.test(key)) {
    throw new Error(
      `安全存储键名只允许字母、数字、点、下划线与连字符，收到非法键名：${JSON.stringify(key)}`,
    );
  }
  return key;
}

/** 默认 provider。 */
export const DEFAULT_AI_PROVIDER: AiProvider = 'openai_compatible';

/** 完整 AI 配置快照（含明文 Key，只在内存里流转）。 */
export interface AiSettings {
  readonly provider: AiProvider;
  /** 用户填写的原始基址；空串表示用厂商默认值。 */
  readonly baseUrl: string;
  /** 用户填写的模型名；空串表示用厂商默认值。 */
  readonly model: string;
  /** 明文 API Key（未配置时为空串）。 */
  readonly apiKey: string;
  /** 是否已配置可用密钥（`apiKey.trim().length > 0`）。 */
  readonly hasApiKey: boolean;
}

/** 保存 AI 配置后的补丁：只传要改的字段。 */
export interface AiSettingsPatch {
  readonly provider?: AiProvider;
  readonly baseUrl?: string;
  readonly model?: string;
  /**
   * API Key：
   * - `undefined` 表示保持现状；
   * - `trim()` 后非空 → 写入安全存储；
   * - 空串 / 全空白 → 删除安全存储里的密钥。
   */
  readonly apiKey?: string;
}

function isAiProvider(value: string): value is AiProvider {
  return (AI_PROVIDERS as readonly string[]).includes(value);
}

/** 把 `app_meta` 里的脏值归一：非法 provider 回默认值，其它按 trim 后原样保留。 */
function normalizeMeta(value: string | null, fallback: string): string {
  return value === null ? fallback : value;
}

/**
 * 读取完整 AI 配置（含明文 Key，只供内部运行器与只读诊断使用）。
 *
 * 单次 `app_meta` 查询 + 单次安全存储读取；密钥读取失败按「未配置」处理，
 * 绝不把异常抛给阅读器（AI 不可用不能阻断阅读）。
 * UI / 编排层请改用 `readPublicAiSettings`。
 */
export async function readAiSettings(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
): Promise<AiSettings> {
  const rows = await driver.getAll<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key IN (?, ?, ?)',
    [AI_META_KEYS.provider, AI_META_KEYS.baseUrl, AI_META_KEYS.model],
  );

  let provider: AiProvider = DEFAULT_AI_PROVIDER;
  let baseUrl = '';
  let model = '';
  for (const row of rows) {
    if (row.key === AI_META_KEYS.provider) {
      const stored = normalizeMeta(row.value, DEFAULT_AI_PROVIDER);
      provider = isAiProvider(stored) ? stored : DEFAULT_AI_PROVIDER;
    } else if (row.key === AI_META_KEYS.baseUrl) {
      baseUrl = normalizeMeta(row.value, '');
    } else if (row.key === AI_META_KEYS.model) {
      model = normalizeMeta(row.value, '');
    }
  }

  let apiKey = '';
  try {
    const secret = await secretStore.getSecret(AI_API_KEY_SECRET);
    apiKey = secret ?? '';
  } catch {
    // Keystore 异常 / 系统重置：当作未配置，UI 展示「去设置」引导即可。
    apiKey = '';
  }

  return {
    provider,
    baseUrl,
    model,
    apiKey,
    hasApiKey: apiKey.trim().length > 0,
  };
}

/**
 * 对 UI / 编排层公开的脱敏 AI 配置快照（VAN-243 边界收紧）。
 *
 * 与 `AiSettings` 的唯一区别：**没有 `apiKey` 字段**（连 `undefined` 键都不存在），
 * 明文密钥绝不越过本模块边界。内部运行器仍使用 `readAiSettings`。
 */
export interface PublicAiSettings {
  readonly provider: AiProvider;
  readonly baseUrl: string;
  readonly model: string;
  readonly hasApiKey: boolean;
}

/**
 * 读取脱敏后的公开 AI 配置。
 *
 * 复用 `readAiSettings` 后**解构剔除** `apiKey`，返回全新对象，
 * 保证返回值上不存在任何形式的密钥键（包括 `undefined`）。
 */
export async function readPublicAiSettings(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
): Promise<PublicAiSettings> {
  const { apiKey: _apiKey, ...publicSettings } = await readAiSettings(driver, secretStore);
  // `_apiKey` 仅为剔除而存在，绝不出现在返回值里。
  void _apiKey;
  return publicSettings;
}

/**
 * 保存 AI 配置（非敏感字段进 `app_meta`，密钥进安全存储）。
 *
 * 跨存储写入顺序（失败保护，VAN-243 收紧；M3.5-C 修正误删）：
 * 1. 有密钥补丁时**先写安全存储**：`getSecret` 读旧密钥失败 → 直接抛错（不盲写不瞎删）；
 *    `setSecret` / `deleteSecret` 失败 → 直接抛错，`app_meta` 尚未改写，旧配置完整保留；
 * 2. 安全存储成功后再写 `app_meta`（单笔事务）；若 `app_meta` 写入失败（极罕见），
 *    且本次确实改写过安全存储，才尝试把密钥回滚为写入前的旧值（回滚本身失败也吞掉），
 *    最后抛出原始错误；
 * 3. 无密钥补丁（`patch.apiKey === undefined`）时只写 `app_meta`，不写、不删安全存储
 *    （仅在返回公开配置快照时只读探测 `hasApiKey`）——只改模型名 / BaseURL 失败
 *    绝不能误删用户原有密钥。
 * 4. 带密钥补丁（`patch.apiKey !== undefined`）时 `hasApiKey` 已由补丁本身确定，
 *    直接从 `app_meta` 组装 `PublicAiSettings` 返回，省去一次冗余的安全存储读取。
 *
 * 返回值是脱敏的 `PublicAiSettings`，绝不向 UI 回传明文 apiKey。
 *
 * 安全红线：本函数内 `patch.apiKey` 只出现在 `setSecret` / `deleteSecret` 参数里，
 * 绝不进入任何 SQL 语句或 `app_meta`。
 */
export async function saveAiSettings(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  patch: AiSettingsPatch,
  nowMs: number = Date.now(),
): Promise<PublicAiSettings> {
  const nextProvider =
    patch.provider !== undefined && isAiProvider(patch.provider)
      ? patch.provider
      : undefined;
  const nextBaseUrl = patch.baseUrl === undefined ? undefined : patch.baseUrl.trim();
  const nextModel = patch.model === undefined ? undefined : patch.model.trim();

  // 步骤 1：先落安全存储，失败时直接抛错，app_meta 保持旧配置。
  // 回滚基线：写新密钥前读取旧密钥，供 app_meta 失败时恢复。
  // 读取失败不能降级为「原无密钥」——否则 app_meta 失败时会误删用户原有密钥，直接失败退出。
  let previousSecret: string | null = null;
  /** 安全存储是否已被本函数成功改写（只有成功改写过才有资格回滚）。 */
  let secretMutated = false;
  if (patch.apiKey !== undefined) {
    previousSecret = await secretStore.getSecret(AI_API_KEY_SECRET);
    const trimmed = patch.apiKey.trim();
    if (trimmed.length > 0) {
      // 只写入用户实际录入的内容（原样写入，仅用 trim 判定是否为空）。
      await secretStore.setSecret(AI_API_KEY_SECRET, patch.apiKey);
    } else {
      await secretStore.deleteSecret(AI_API_KEY_SECRET);
    }
    secretMutated = true;
  }

  // 步骤 2：再写 app_meta（单笔事务）；失败时回滚密钥并抛出原始错误。
  const metaChanged =
    nextProvider !== undefined || nextBaseUrl !== undefined || nextModel !== undefined;
  if (metaChanged) {
    try {
      await driver.withTransaction(async (tx) => {
        if (nextProvider !== undefined) {
          await writeAppMeta(tx, AI_META_KEYS.provider, nextProvider, nowMs);
        }
        if (nextBaseUrl !== undefined) {
          // 空串保留为空串（读取侧据此回落到厂商默认 URL），绝不存 `undefined` / `null`。
          await writeAppMeta(tx, AI_META_KEYS.baseUrl, nextBaseUrl, nowMs);
        }
        if (nextModel !== undefined) {
          await writeAppMeta(tx, AI_META_KEYS.model, nextModel, nowMs);
        }
      });
    } catch (error) {
      // 极罕见：安全存储已写入新密钥但元数据事务失败 → 尝试回滚密钥到写入前的旧值。
      // 只有本函数真正改写过安全存储才回滚；纯元数据保存失败时对安全存储 0 次写删。
      if (secretMutated) {
        try {
          if (previousSecret !== null) {
            await secretStore.setSecret(AI_API_KEY_SECRET, previousSecret);
          } else {
            await secretStore.deleteSecret(AI_API_KEY_SECRET);
          }
        } catch {
          // 回滚失败：吞掉，保留原始 app_meta 错误向上抛。
        }
      }
      throw error;
    }
  }

  // M3.5-D / C-N01：带密钥补丁时 hasApiKey 已知（由 patch.apiKey 判定），
  // 直接从 app_meta 组装公开快照，省去一次冗余的安全存储读取；
  // 无密钥补丁仍需只读探测安全存储以返回准确的 hasApiKey。
  if (patch.apiKey === undefined) {
    return readPublicAiSettings(driver, secretStore);
  }
  const rows = await driver.getAll<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key IN (?, ?, ?)',
    [AI_META_KEYS.provider, AI_META_KEYS.baseUrl, AI_META_KEYS.model],
  );
  let provider: AiProvider = DEFAULT_AI_PROVIDER;
  let baseUrl = '';
  let model = '';
  for (const row of rows) {
    if (row.key === AI_META_KEYS.provider) {
      const stored = normalizeMeta(row.value, DEFAULT_AI_PROVIDER);
      provider = isAiProvider(stored) ? stored : DEFAULT_AI_PROVIDER;
    } else if (row.key === AI_META_KEYS.baseUrl) {
      baseUrl = normalizeMeta(row.value, '');
    } else if (row.key === AI_META_KEYS.model) {
      model = normalizeMeta(row.value, '');
    }
  }
  return {
    provider,
    baseUrl,
    model,
    hasApiKey: patch.apiKey.trim().length > 0,
  };
}

/**
 * 模型名回落口径：用户填了就用用户的，否则用厂商内置默认。
 *
 * 与 `@glint/core` 的 `resolveAiConfig` 保持同一行为，这里提前暴露给 UI 做展示。
 * 入参只要求 `{ provider, model }`，`AiSettings` 与 `PublicAiSettings` 均可直接传入。
 */
export function resolveEffectiveModel(
  settings: Pick<AiSettings, 'provider' | 'model'>,
): string {
  const trimmed = settings.model.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_AI_MODELS[settings.provider];
}

/**
 * 基址回落口径：用户填了就用用户的（去掉末尾斜杠），否则用厂商默认。
 * 入参只要求 `{ provider, baseUrl }`，`AiSettings` 与 `PublicAiSettings` 均可直接传入。
 */
export function resolveEffectiveBaseUrl(
  settings: Pick<AiSettings, 'provider' | 'baseUrl'>,
): string {
  const trimmed = settings.baseUrl.trim();
  if (trimmed.length === 0) {
    return DEFAULT_AI_BASE_URLS[settings.provider];
  }
  return trimmed.replace(/\/+$/u, '');
}
