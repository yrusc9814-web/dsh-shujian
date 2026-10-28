import type { PrismaClient } from '@prisma/client';
import { AiProviderProfileService, type ProfileKeyVault } from '../backend/src/modules/ai-profiles/service.js';

/** fake Profile Vault：按 credentialRef 隔离保存 key；不触碰 DPAPI / 正式凭据文件。 */
export function createFakeVault() {
  const keys = new Map<string, string>();
  const status = (credentialRef: string) => ({ hasKey: keys.has(credentialRef), keyTail: (keys.get(credentialRef) ?? '').slice(-4), updatedAt: keys.has(credentialRef) ? new Date().toISOString() : null });
  const vault: ProfileKeyVault = {
    readKey: (credentialRef) => keys.get(credentialRef) ?? '',
    readStatus: status,
    writeKey: async (credentialRef, apiKey) => { keys.set(credentialRef, apiKey); return status(credentialRef); },
    deleteKey: async (credentialRef) => { keys.delete(credentialRef); return status(credentialRef); },
  };
  return { keys, vault };
}

export type InstallDefaultProfileOptions = {
  prisma: PrismaClient;
  vault: ProfileKeyVault;
  apiUrl: string;
  model: string;
  apiKey: string;
  apiType?: 'chat-completions' | 'responses';
  name?: string;
};

/**
 * 安装一个可用的默认 Profile（enabled + Vault key + defaultModel）并设为 device default。
 */
export async function installDefaultProfile(options: InstallDefaultProfileOptions): Promise<{ profileService: AiProviderProfileService; profileId: string }> {
  const profileService = new AiProviderProfileService({ prisma: options.prisma, vault: options.vault });
  const profile = await profileService.createProfile({
    name: options.name ?? 'Fixture Profile',
    apiUrl: options.apiUrl,
    apiType: options.apiType ?? 'chat-completions',
    defaultModel: options.model,
    apiKey: options.apiKey,
  });
  await profileService.setDefaultProfile(profile.id);
  return { profileService, profileId: profile.id };
}
