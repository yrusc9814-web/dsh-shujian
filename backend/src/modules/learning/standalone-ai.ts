import type { LearningAiClient, LearningAiClientSeam, StructuredAiRequest } from './ai-client.js';
import { createLearningAiClient, LearningAiError } from './ai-client.js';
import { callAi } from './ai-http-client.js';
import { LearningRequestError } from './errors.js';
import type { ResolvedAiConfig } from './schema.js';
import type { ProfileRuntimeResolver } from '../ai-assistant/pi-adapter/types.js';
import type { CredentialStore } from '../credentials/store.js';
import { createLegacyLearningRuntimeResolver, resolveLearningAiConfig } from './training-pool/ai-config.js';
import { randomUUID } from 'node:crypto';

/**
 * Standalone composition boundary.
 *
 * Shared learning code receives only a LearningAiClient. This is the sole
 * backend adapter that turns the standalone URL/key configuration into that
 * client; DSH composes its own client in plugin/src/dsh-ai.ts.
 *
 * The shared client signals invalid JSON/schema as LearningAiError. The
 * standalone pool budget/retry paths predate that taxonomy and keep the old
 * LearningRequestError(502) semantics, so a malformed model answer must remain
 * one retryable generation attempt here — not a task-fatal throw.
 */
export function createStandaloneLearningAiClient(config: ResolvedAiConfig): LearningAiClient {
  const inner = createLearningAiClient(async (request) => {
    const response = await callAi({
      config,
      prompt: request.prompt,
      systemPrompt: request.systemPrompt,
      temperature: request.temperature,
      timeout: request.timeout,
      jsonMode: request.jsonMode ?? false,
    });
    return { content: response.content, protocol: response.protocol };
  }, config.model);
  return {
    call: inner.call,
    modelName: inner.modelName,
    async generateStructured<T>(request: StructuredAiRequest<T>): Promise<T> {
      try {
        return await inner.generateStructured(request);
      } catch (error) {
        if (error instanceof LearningAiError && (error.code === 'AI_INVALID_JSON' || error.code === 'AI_SCHEMA_INVALID')) {
          throw new LearningRequestError('AI 返回内容不是有效的结构化 JSON，本次结果未采用。', 502);
        }
        throw error;
      }
    },
  };
}

export type StandaloneLearningAiClientFactory = () => Promise<LearningAiClient | null>;
export type StandaloneLearningAiClientResolver = (temporary?: { url: string; model: string; protocol?: 'chat-completions' | 'responses' }) => Promise<LearningAiClient | null>;

/** A factory identity so buildApp can prove an injected pool actually calls this composition's client. */
export type IdentifiedLearningAiClientFactory = StandaloneLearningAiClientFactory & { factoryId: string };

export function createStandaloneLearningAiClientFactory(
  resolveConfig: () => Promise<ResolvedAiConfig | null>,
): IdentifiedLearningAiClientFactory {
  const factory = async () => {
    const config = await resolveConfig();
    return config ? createStandaloneLearningAiClient(config) : null;
  };
  return Object.assign(factory, { factoryId: randomUUID() });
}

/**
 * Build the standalone route/worker resolver at the composition boundary.
 * Runtime snapshots may contain credentials here; no shared learning function
 * receives the resulting config, only the client returned by this resolver.
 */
export function createStandaloneLearningAiClientResolver(
  resolveConfig: (temporary?: { url: string; model: string; protocol?: 'chat-completions' | 'responses' }) => Promise<ResolvedAiConfig | null>,
): StandaloneLearningAiClientResolver {
  return async (temporary) => {
    const config = await resolveConfig(temporary);
    return config ? createStandaloneLearningAiClient(config) : null;
  };
}

/**
 * The standalone route seam: build the two AI client resolvers the shared
 * learning routes call, from this composition's credential/profile runtime.
 * A host that owns its own model transport (DSH) supplies its own seam instead,
 * which is why the shared routes no longer construct one themselves.
 */
export function createStandaloneLearningAiSeam(credentials: CredentialStore, runtimeResolver?: ProfileRuntimeResolver): LearningAiClientSeam {
  const profileRuntime = runtimeResolver ?? createLegacyLearningRuntimeResolver(credentials);
  return {
    resolveTemporary: async (temporary) => {
      const snapshot = await profileRuntime.resolveRuntimeSnapshot();
      if (!snapshot) throw new LearningRequestError('尚未配置 AI：请在设置中指定默认 Provider Profile、模型与 API Key 后重试。', 502);
      return createStandaloneLearningAiClient({ url: temporary.url, model: temporary.model, apiKey: snapshot.apiKey, protocol: temporary.protocol ?? snapshot.apiType });
    },
    resolveRuntime: async () => {
      const config = await resolveLearningAiConfig(profileRuntime);
      return config ? createStandaloneLearningAiClient(config) : null;
    },
  };
}
