/**
 * 设备安全存储适配（VAN-243）。
 *
 * 默认实例基于 `expo-secure-store`（Android 走 Keystore + EncryptedSharedPreferences，
 * iOS 走 Keychain）。平台无关接口 `SecretKeyValueStore` 与键名校验
 * `assertSecureStoreKey` 都定义在 `ai-config-store.ts`，测试里注入纯内存实现即可，
 * 无需原生模块。
 *
 * 键名红线：`SecureStore` 的 key **只允许字母、数字、`.`、`-`、`_`**，
 * 冒号 / 斜杠会直接抛错。因此本模块只接受合法键名，调用方统一使用
 * `glint.ai.*` 形式的点分常量。
 *
 * 平台红线：本文件是唯一可以直接 import `expo-secure-store` 的地方；
 * `ai-config-store.ts` / `passage-companion.ts` 保持 100% 平台无关，
 * 可在 Node Vitest 下用真实 `node:sqlite` + 内存密钥库跑通。
 */
import * as SecureStore from 'expo-secure-store';

import { assertSecureStoreKey } from './ai-config-store';
import type { SecretKeyValueStore } from './ai-config-store';

/** 基于 `expo-secure-store` 的默认密钥库。 */
export const expoSecureSecretStore: SecretKeyValueStore = {
  async getSecret(key: string): Promise<string | null> {
    return SecureStore.getItemAsync(assertSecureStoreKey(key));
  },

  async setSecret(key: string, value: string): Promise<void> {
    // `AFTER_FIRST_UNLOCK`：设备首次解锁后即可读，冷启动后台同步不会被拦。
    await SecureStore.setItemAsync(assertSecureStoreKey(key), value, {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
    });
  },

  async deleteSecret(key: string): Promise<void> {
    await SecureStore.deleteItemAsync(assertSecureStoreKey(key));
  },
};

/**
 * 当前设备是否可用安全存储。
 *
 * `expo-secure-store` 在 Android 上依赖 Keystore；极端设备（无硬件密钥库
 * 或系统版本过低）可能不可用。调用方据此降级为「无 Key 态」，绝不回退到
 * SQLite 明文存储。
 */
export async function isSecureStoreAvailable(): Promise<boolean> {
  try {
    return await SecureStore.isAvailableAsync();
  } catch {
    return false;
  }
}
