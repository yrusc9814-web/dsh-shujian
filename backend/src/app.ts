import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { bookImportRoutes } from './modules/book-import/routes.js';
import { importLimitsFromEnv } from './modules/book-import/options.js';
import { BookImportService } from './modules/book-import/service.js';
import { createImportStorage } from './modules/book-import/storage.js';
import { config } from './config.js';
import { prisma } from './db/prisma.js';
import requestId from './plugins/request-id.js';
import errorHandler from './plugins/error-handler.js';
import { healthRoutes } from './modules/health/routes.js';
import { learningRoutes } from './modules/learning/routes.js';
import { bookRoutes } from './modules/books/routes.js';
import { credentialRoutes } from './modules/credentials/routes.js';
import { CredentialStore } from './modules/credentials/store.js';
import { registerProviderDeclarationCache } from './modules/ai/providers/provider-declaration-cache.js';
import { refreshProviderDeclarationCache } from './modules/ai-profiles/service.js';
import { AiProviderProfileService } from './modules/ai-profiles/service.js';
import { aiProfileRoutes } from './modules/ai-profiles/routes.js';
import { userRoutes } from './modules/users/routes.js';
import type { BookProvider } from './modules/books/schema.js';
import type { LearningAiGenerator, LearningAiGrader, LearningAiInspirationGenerator, LearningAiInspirationPracticeGenerator, LearningAiMonthlyAnalyzer } from './modules/learning/service.js';
import { StandaloneTrainingPoolService as TrainingPoolService } from './modules/learning/standalone-training-pool.js';
import { createStandaloneLearningAiClient, createStandaloneLearningAiClientFactory, createStandaloneLearningAiClientResolver, createStandaloneLearningAiSeam } from './modules/learning/standalone-ai.js';
import { resolveLearningAiConfig } from './modules/learning/training-pool/ai-config.js';
import type { LearningAiClient } from './modules/learning/ai-client.js';
import type { TemporaryAiConfig } from './modules/learning/schema.js';

/**
 * Phase B-1 Wave 2 — Profile service 的创建/注入与共享 Vault 语义（MAJOR-2：实际 app/legacy 接入）：
 *
 * - 显式注入 options.aiProfileService：调用方保证该 service 的 Vault 与注入 credentialStore
 *   共享同一凭据文件 / DPAPI 语义（测试用临时路径同构派生）。
 * - 未注入 credentialStore（生产默认，server.ts 即此路径）：直接从该 CredentialStore 取用其
 *   内部 Vault 实例（v2 目录 = <凭据文件目录>/vault-v2、legacyFilePath = 同一 v1 凭据文件、
 *   protector 同为 Windows current-user DPAPI），即两者共享同一个设备级 Vault 写队列：
 *   CredentialStore 对 v1/v2 的写入（含 learning 元数据写）与 Profile service 的
 *   Profile/pointer/Vault 写在同一条队列上串行，不再存在绕过设备写锁的第二条写队列。
 *   legacy 兼容 profile 初始使用 credentialRef='legacy'，与 v1 单例 key 通过 Vault 双读对齐；
 *   用户主动改其 Key（B-1 PATCH 或 legacy POST）时原子晋升为独立 p-* ref，提交后 'legacy'/v1
 *   按清除事实退役，adapter 恒随行当前 credentialRef 解析（杜绝「旧字段 + 新 Key」混合态），
 *   不产生第二份非敏感元数据 SoT（URL/model/apiType 元数据只存 SQLite Profile）。
 * - 注入了自定义 credentialStore 而未提供 service：此时刻意不注册 Profile 路由
 *   （旧 /v1/credentials 保持 store 直连、现有注入式测试行为不变），避免误触正式凭据/DB。
 * - service 非空时同时注入 runtime 消费者（TrainingPoolService / learningRoutes，
 *   接缝由 Runtime Consumer Agent 定义）：runtime 唯一读取 defaultProfileId 快照；
 *   service 为空（注入式测试）时 runtime 回落旧 CredentialStore，
 *   保持现有测试注入能力不变。
 * - Wave 2 Reviewer MAJOR 修复：注入了 options.trainingPoolService 时不再无条件复用外部实例。
 *   外部实例必须与本 app 的 Profile service 对齐（见 bindInjectedTrainingPool）：
 *   已绑定同一实例 = 幂等复用；尚未绑定 = 由 buildApp 显式受控绑定并留一条结构化审计日志；
 *   已绑定其它 resolver（含已物化的 legacy 兼容桥）= 立即抛错 fail fast。
 *   于是 legacy 兼容桥只可能出现在「显式注入 credentialStore、整个 app 都走 legacy 消费者」的
 *   测试 fixture 路径；生产默认路径与注入实例路径都不可能静默形成第二个 runtime 事实源。
 */
function resolveAiProfileService(options: { aiProfileService?: AiProviderProfileService; credentialStore?: CredentialStore; prismaClient?: typeof prisma }, credentials: CredentialStore): AiProviderProfileService | null {
  if (options.aiProfileService) return options.aiProfileService;
  if (options.credentialStore) return null;
  // 与 CredentialStore 共享同一个设备级 Vault 实例（同一凭据文件 + 同一写队列）：
  // CredentialStore 的 v1/v2 写入（learning 元数据、save/removeKey 的 Vault 事务）与
  // Profile service 的 Profile/pointer/Vault 写在同一设备写锁上串行（原 BLOCKER：
  // rememberLearningAi 走自己的路径，既不在设备写锁内也不在 Vault 写队列内）。
  return new AiProviderProfileService({ prisma: options.prismaClient ?? prisma, vault: credentials.deviceVault });
}

export type BuildAppOptions = { prismaClient?: typeof prisma; credentialStore?: CredentialStore; aiProfileService?: AiProviderProfileService; bookProvider?: BookProvider; learningAiGenerator?: LearningAiGenerator; learningAiGrader?: LearningAiGrader; learningAiInspirationGenerator?: LearningAiInspirationGenerator; learningAiInspirationPracticeGenerator?: LearningAiInspirationPracticeGenerator; learningAiMonthlyAnalyzer?: LearningAiMonthlyAnalyzer; learningAiClient?: LearningAiClient; importStorageDir?: string; importWorkerId?: string; importService?: BookImportService; trainingPoolService?: TrainingPoolService; trainingPoolEnabled?: boolean; corsOrigins?: readonly string[] };

/**
 * 注入契约（Wave 2 MAJOR 修复）：注入的 TrainingPoolService 必须与本 app 的 runtime 唯一来源对齐。
 *
 * - 本 app 有 Profile service（生产默认路径，或显式注入 service）：实例必须绑定到同一个
 *   AiProviderProfileService —— 已绑定同一实例则幂等复用；未绑定则由这里显式受控绑定（并打印
 *   ai-runtime-source 审计日志）；已绑定其它 resolver（含已物化的 legacy 兼容桥）直接抛错。
 *   不接受"复用外部实例后它自己回落 legacy CredentialStore"这种静默第二事实源。
 * - 本 app 无 Profile service（显式注入 credentialStore 的 legacy 兼容 app，仅测试 fixture）：
 *   不改写调用方实例，也不伪造 Profile 绑定；该实例首次使用时的 legacy 桥由
 *   createLegacyLearningRuntimeResolver 显式打印来源告警，与整个 app 的 legacy 语义一致。
 */
function bindInjectedTrainingPool(pool: TrainingPoolService, aiProfileService: AiProviderProfileService | null, clientFactory: () => Promise<LearningAiClient | null>): void {
  if (!aiProfileService) return;
  const bound = pool.boundRuntimeResolver;
  if (bound === aiProfileService) {
    if (!pool.boundClientFactoryIs(clientFactory)) throw new Error('buildApp 注入契约违反：传入的 trainingPoolService 已绑定本 app 的 AiProviderProfileService，但它实际调用的 client factory 不是本 app 组合创建的 client factory。请传入 buildApp 创建的 TrainingPoolService。');
    return;
  }
  if (bound) {
    throw new Error(`buildApp 注入契约违反：传入的 trainingPoolService 已绑定其它 runtime resolver（source=${pool.runtimeSourceKind}），而本 app 的 runtime 唯一来源是 AiProviderProfileService（AiProviderState(device).defaultProfileId）。请传入未绑定 resolver 的 TrainingPoolService（buildApp 会显式绑定），或绑定同一个 AiProviderProfileService 实例。`);
  }
  pool.bindRuntimeResolver(aiProfileService, clientFactory);
  console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'ai-runtime-source', scope: 'training-pool', source: 'profile-resolver', detail: 'buildApp 显式把注入的 TrainingPoolService 绑定到本 app 的 AiProviderProfileService（defaultProfileId 是唯一 runtime 来源），不存在 legacy CredentialStore 回落。' }));
}

/**
 * 解析一次 app 的 runtime 绑定（buildApp 的唯一入口；导出以便定向测试验证上面的注入契约）。
 * 返回值即 buildApp 实际使用的实例，因此"训练池与 Profile service 是同一实例"可直接断言。
 */
export function resolveRuntimeBindings(options: BuildAppOptions = {}): { credentials: CredentialStore; aiProfileService: AiProviderProfileService | null; trainingPool: TrainingPoolService | null } {
  const credentials = options.credentialStore ?? new CredentialStore();
  const aiProfileService = resolveAiProfileService(options, credentials);
  const standaloneClientFactory = createStandaloneLearningAiClientFactory(async () => {
    if (!aiProfileService) return credentials.resolveLearningAi();
    return resolveLearningAiConfig(aiProfileService);
  });
  const trainingPool = options.trainingPoolService ?? (options.trainingPoolEnabled ? new TrainingPoolService(options.prismaClient ?? prisma, standaloneClientFactory, {}, aiProfileService ?? undefined) : null);
  if (options.trainingPoolService) bindInjectedTrainingPool(options.trainingPoolService, aiProfileService, standaloneClientFactory);
  return { credentials, aiProfileService, trainingPool };
}

export function buildApp(options: BuildAppOptions = {}) {
  const database = options.prismaClient ?? prisma;
  const { credentials, aiProfileService, trainingPool } = resolveRuntimeBindings(options);
  // Provider 声明能力（图片 / 档位）注入 + 预热：注册同步查表，并异步从 DB 载入已缓存的能力。
  // 预热失败只影响「未知 → fail-closed」，绝不影响 app 启动。
  registerProviderDeclarationCache();
  void refreshProviderDeclarationCache(database);
  const importLimits = importLimitsFromEnv();
  const importService = options.importService ?? new BookImportService(database, {
    storage: createImportStorage(options.importStorageDir ?? config.importStorageDir),
    limits: importLimits,
    workerId: options.importWorkerId,
    onImportCompleted: trainingPool ? (userId, book) => trainingPool.enqueueFromImport(userId, book) : undefined,
  });
  const app = Fastify({ logger: { level: config.logLevel, redact: ['req.headers.authorization', 'req.headers.cookie'] } });
  const corsOrigins = options.corsOrigins ?? config.corsOrigin;
  app.register(cors, { origin: [...corsOrigins] });
  app.register(multipart, { limits: { files: config.importMaxFiles, fileSize: Math.max(config.importMaxTxtBytes, config.importMaxEpubBytes) } });
  app.register(requestId);
  app.register(errorHandler);
  app.register(async (instance) => healthRoutes(instance, database));
  app.register(async (instance) => credentialRoutes(instance, credentials, corsOrigins, aiProfileService ?? undefined));
  if (aiProfileService) app.register(async (instance) => aiProfileRoutes(instance, aiProfileService, corsOrigins, credentials));
  app.register(async (instance) => learningRoutes(instance, database, credentials, options.learningAiGenerator, options.learningAiGrader, options.learningAiInspirationGenerator, options.learningAiInspirationPracticeGenerator, options.learningAiMonthlyAnalyzer, trainingPool ?? undefined, createStandaloneLearningAiSeam(credentials, aiProfileService ?? undefined)));
  app.register(async (instance) => bookRoutes(instance, database, options.bookProvider));
  app.register(async (instance) => bookImportRoutes(instance, database, importService));
  app.register(async (instance) => userRoutes(instance, database));
  return app;
}
