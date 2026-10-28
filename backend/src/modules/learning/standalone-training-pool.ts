import type { PrismaClient } from '@prisma/client';
import type { LearningAiClient } from './ai-client.js';
import { createStandaloneLearningAiClient } from './standalone-ai.js';
import { TrainingPoolService, type LearningAiClientFactory, type TrainingPoolServiceOptions } from './training-pool/service.js';

type LegacyCredentialStoreLike = {
  status?: () => { hasKey?: boolean; apiUrl?: string; model?: string; apiType?: 'chat-completions' | 'responses' };
  resolve?: (url: string, model: string, remember: boolean, key?: unknown, protocol?: 'chat-completions' | 'responses') => { url: string; model: string; apiKey: string; protocol?: 'chat-completions' | 'responses' } | null;
};
type ProfileRuntimeResolverLike = { resolveRuntimeSnapshot?: () => Promise<{ apiUrl: string; model: string; apiKey: string; apiType?: 'chat-completions' | 'responses' } | null> };
type RuntimeSource = 'profile-resolver' | 'legacy-bridge' | 'unbound';

/** Only the standalone composition can adapt legacy stores or rebind profile resolvers. */
export class StandaloneTrainingPoolService extends TrainingPoolService {
  private readonly binding: {
    resolver: object | null;
    source: RuntimeSource;
    factory: LearningAiClientFactory;
    explicit: boolean;
  };

  constructor(prisma: PrismaClient, clientFactory: LearningAiClientFactory | LegacyCredentialStoreLike, options: TrainingPoolServiceOptions = {}, runtimeResolver?: object) {
    const binding = {
      resolver: runtimeResolver ?? null,
      source: (runtimeResolver ? 'profile-resolver' : 'unbound') as RuntimeSource,
      factory: clientFactory as LearningAiClientFactory,
      explicit: typeof clientFactory === 'function',
    };
    const resolveClient = async (): Promise<LearningAiClient | null> => {
      if (typeof clientFactory === 'function') return clientFactory();
      if (runtimeResolver) {
        const snapshot = await (runtimeResolver as ProfileRuntimeResolverLike).resolveRuntimeSnapshot?.() ?? null;
        if (!snapshot || !snapshot.apiUrl || !snapshot.model) return null;
        return createStandaloneLearningAiClient({ url: snapshot.apiUrl, model: snapshot.model, apiKey: snapshot.apiKey, protocol: snapshot.apiType ?? 'chat-completions' });
      }
      if (binding.source !== 'legacy-bridge') {
        binding.source = 'legacy-bridge';
        console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'ai-runtime-source', source: 'legacy-credential-store', scope: 'learning', detail: '未注入 ProfileRuntimeResolver：training-pool runtime 回落到旧 CredentialStore 单例记录（仅测试 fixture / 迁移期）。生产必须绑定 AiProviderProfileService。' }));
      }
      const status = clientFactory.status?.() ?? null;
      if (!status?.hasKey || !status.apiUrl || !status.model) return null;
      const resolved = clientFactory.resolve?.(status.apiUrl, status.model, true, undefined, status.apiType) ?? null;
      return resolved ? createStandaloneLearningAiClient({ url: resolved.url, model: resolved.model, apiKey: resolved.apiKey, protocol: resolved.protocol ?? 'chat-completions' }) : null;
    };
    binding.factory = typeof clientFactory === 'function' ? clientFactory : resolveClient;
    super(prisma, () => binding.factory(), options);
    this.binding = binding;
  }

  get boundRuntimeResolver(): object | null { return this.binding.resolver; }
  get runtimeSourceKind(): RuntimeSource { return this.binding.source; }

  boundClientFactoryIs(factory: LearningAiClientFactory): boolean {
    return !this.binding.explicit || this.binding.factory === factory;
  }

  bindRuntimeResolver(resolver: object, clientFactory?: LearningAiClientFactory): void {
    if (this.binding.resolver === resolver) {
      this.binding.source = 'profile-resolver';
      return;
    }
    if (this.binding.resolver) throw new Error('TrainingPoolService 已绑定其它 runtime resolver，拒绝覆盖。');
    if (clientFactory !== undefined && this.binding.explicit && !this.boundClientFactoryIs(clientFactory)) {
      throw new Error('buildApp 注入契约违反：传入的 trainingPoolService 实际调用的 client factory 不是本 app 组合创建的 client factory。请传入本 buildApp 创建的实例，或绑定同一个 AiProviderProfileService 并使用其 client factory。');
    }
    if (clientFactory !== undefined) {
      this.binding.factory = clientFactory;
      this.binding.explicit = true;
    }
    this.binding.resolver = resolver;
    this.binding.source = 'profile-resolver';
  }
}
