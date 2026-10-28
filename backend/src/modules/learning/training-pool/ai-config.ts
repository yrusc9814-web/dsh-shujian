import type { CredentialStore } from '../../credentials/store.js';
import type { ProfileRuntimeResolver, ProfileRuntimeSnapshot } from '../../ai-assistant/pi-adapter/types.js';

/**
 * Learning / Training Pool 的 runtime AI 配置解析（Phase B-1 Wave 2）。
 *
 * 唯一事实源：注入的 ProfileRuntimeResolver —— 生产为 AiProviderProfileService，
 * 即 AiProviderState(device).defaultProfileId 指向 Profile 的 runtime 快照
 * （apiUrl / apiKey / apiType / defaultModel）。
 *
 * 明确不做：
 * - 不再调用 CredentialStore.resolveLearningAi()（旧 last-known-good 记忆）作为后台任务的第二事实源；
 * - 不读 AiProviderState.legacyCredentialsProfileId（该指针只服务旧 /v1/credentials 设置页兼容）；
 * - 不写 Profile / Vault / catalog / pointer，也不持久化任何临时 ai:{url,model,protocol} 参数。
 */
export type LearningAiRuntimeConfig = { url: string; model: string; apiKey: string; protocol: 'chat-completions' | 'responses' };

/** 进程内只告警一次，避免每注册一次路由/构造一次 pool 就刷日志。 */
let legacyRuntimeWarned = false;

function toLearningAiConfig(snapshot: ProfileRuntimeSnapshot): LearningAiRuntimeConfig {
  return { url: snapshot.apiUrl, model: snapshot.model, apiKey: snapshot.apiKey, protocol: snapshot.apiType };
}

/**
 * 后台任务（训练池生成 / 书籍简介）的完整 AI 配置。
 * 返回 null = 无可用 default Profile（未配置 / 不可用）→ 调用方让池任务进入 failed 并写明「尚未配置 AI」。
 * 快照在任务开始时解析一次并冻结，任务进行中切换 default Profile 不影响本次任务。
 */
export async function resolveLearningAiConfig(resolver: ProfileRuntimeResolver): Promise<LearningAiRuntimeConfig | null> {
  const snapshot = await resolver.resolveRuntimeSnapshot();
  return snapshot ? toLearningAiConfig(snapshot) : null;
}

/**
 * 未注入 Profile resolver 时的显式 legacy 兼容桥（仅既有注入式测试 fixture 与迁移期）。
 *
 * - 与 assistant 侧同构：进程内首次构造打印一条结构化告警，使"runtime 仍以 legacy 记录为事实源"
 *   在日志中显式可见；生产 app.ts 必须注入 AiProviderProfileService（Wave 2 接缝）。
 * - 只投影旧 CredentialStore 的单一记录（apiUrl/model/apiType/apiKey），不读 learning last-known-good
 *   记忆（该记忆已无 runtime 读取者）；无 Key 或无 URL/model → null（fail closed，绝不猜配置）。
 */
export function createLegacyLearningRuntimeResolver(credentials: CredentialStore): ProfileRuntimeResolver {
  if (!legacyRuntimeWarned) {
    legacyRuntimeWarned = true;
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      purpose: 'ai-runtime-source',
      source: 'legacy-credential-store',
      scope: 'learning',
      detail: '未注入 ProfileRuntimeResolver：learning/training-pool runtime 回落到旧 CredentialStore 单例记录。生产必须注入 AiProviderProfileService（defaultProfileId 是唯一 runtime 来源）。',
    }));
  }
  return {
    async resolveRuntimeSnapshot(): Promise<ProfileRuntimeSnapshot | null> {
      const status = credentials.status();
      if (!status.hasKey || !status.apiUrl || !status.model) return null;
      const resolved = credentials.resolve(status.apiUrl, status.model, true, undefined, status.apiType);
      if (!resolved) return null;
      return {
        profileId: null,
        apiUrl: resolved.url,
        model: resolved.model,
        // 只复用 Vault/v1 记录里已存在的 Key；不落任何新写入。
        apiKey: resolved.apiKey,
        apiType: resolved.protocol,
      };
    },
  };
}
