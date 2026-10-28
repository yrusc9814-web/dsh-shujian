import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AiProviderProfileService } from './service.js';
import {
  connectionTestSchema,
  defaultPutSchema,
  generationTestSchema,
  modelsPreviewSchema,
  modelsRefreshSchema,
  profileCreateSchema,
  profileKeyPutSchema,
  profilePatchSchema,
} from './schema.js';

/**
 * Phase B-1 Wave 1 — 新 Profile API 路由（唯一 ownership：ai-profiles 模块）。
 *
 * 本轮（Wave 1）只定义可注册的依赖接口，不接线 app.ts；Wave 2 Integration 由
 * 主代理在 app.ts 中注册：
 *   app.register(async (instance) => aiProfileRoutes(instance, aiProfileService, corsOrigins));
 *
 * 安全约定：
 * - route 绝不直写 Prisma/Vault，所有读写只经 AiProviderProfileService（设备级写锁在 service 内）。
 * - 请求体全部 zod strict：未知字段（含 refresh 的 apiUrl/apiKey/credentialRef 临时覆盖）直接 400，
 *   且 refresh 在 parse 阶段就被拒绝，绝不调用上游。
 * - 公开响应只含 hasKey/keyTail，绝不回完整 key / credentialRef。
 * - 错误映射：ZodError → 400；service 404/409 透传；其他错误由全局 error-handler 安全 500/502。
 *
 * 只读补充（reload 精确显示，均为纯读、不写任何状态、不改 pointer）：
 * - GET /v1/ai/provider-default            → { defaultProfileId: string | null }（禁止前端静默选第一项）
 * - GET /v1/ai/provider-profiles/:id/models → { profile, models }（与 refresh 同构，404 当 Profile 不存在）
 * - GET /v1/ai/provider-profiles/:id        → ProfileView + models（同上目录，前端 reload 恢复目录）
 *
 * B-1「测试连接」补充（read/probe only，同样不写任何状态）：
 * - POST /v1/ai/provider-profiles/connection-test → { ok, code, message }
 *   （未保存临时配置 / 已存 Profile / 已存 Profile + 临时 override 三场景统一入口，
 *   probe 经共享 credentials/connection-probe，与 legacy /v1/credentials/test 同源不漂移）
 * - POST /v1/ai/provider-profiles/models-preview → { models: [{modelId}] }
 *   （编辑中临时模型预览：saved Vault Key 服务端解析；零持久化，正式 Catalog 唯一写路径仍是 refresh）
 * - POST /v1/ai/provider-profiles/generation-test → { ok, code, message }
 *   （保存前深验证：connection-test 合同 + 必填 model 的真实 1-token 生成探测，零持久化）
 *
 * MAJOR-2（B-1 Gate）升级兼容：
 * - POST /v1/ai/provider-profiles/legacy-migration → { status, profileId, reason? }
 *   （仅在第 4 个参数注入 LegacyCredentialsReader 时注册；一次性、幂等把服务端已有的
 *   legacy 凭据投影成可管理 legacy-compat Profile，绝不自动设为默认、绝不外泄 Key）
 */

function allowedOrigin(request: FastifyRequest, originAllowlist: ReadonlySet<string>): string {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || !originAllowlist.has(origin)) {
    const error = new Error('不允许的网页来源') as Error & { statusCode: number };
    error.statusCode = 403;
    throw error;
  }
  return origin;
}

function requireJsonContentType(request: FastifyRequest): void {
  const contentType = request.headers['content-type'];
  const mediaType = typeof contentType === 'string' ? contentType.split(';', 1)[0].trim().toLowerCase() : '';
  if (mediaType !== 'application/json') {
    const error = new Error('请求格式无效') as Error & { statusCode: number };
    error.statusCode = 400;
    throw error;
  }
}

function guard(request: FastifyRequest, originAllowlist: ReadonlySet<string>): string {
  const origin = allowedOrigin(request, originAllowlist);
  if (request.method !== 'GET') requireJsonContentType(request);
  return origin;
}

function profileNotFound(): Error & { statusCode: number } {
  const error = new Error('Profile 不存在') as Error & { statusCode: number };
  error.statusCode = 404;
  return error;
}

/**
 * MAJOR-2（B-1 Gate）：旧 v1 凭据记录的【非敏感】元数据读取口。
 * 生产由 app.ts 注入 CredentialStore（status() 只投影 enabled/apiUrl/model/apiType，
 * 完整 Key 永不经过这里）；迁移只复用服务端既有 credentialRef='legacy'。
 */
export type LegacyCredentialsReader = {
  status(): { enabled: boolean; apiUrl: string; model: string; apiType: 'chat-completions' | 'responses' };
};

export function aiProfileRoutes(app: FastifyInstance, service: AiProviderProfileService, origins: readonly string[], legacyCredentials?: LegacyCredentialsReader): void {
  const originAllowlist = new Set(origins);
  const withAllowedOrigin = (request: FastifyRequest, reply: { header: (name: string, value: string) => unknown }) => {
    const origin = guard(request, originAllowlist);
    reply.header('Access-Control-Allow-Origin', origin);
  };

  app.get('/v1/ai/provider-profiles', async (request, reply) => {
    withAllowedOrigin(request, reply);
    return reply.send({ profiles: await service.listProfiles() });
  });

  app.post('/v1/ai/provider-profiles', async (request, reply) => {
    withAllowedOrigin(request, reply);
    // B-1 收口（保存原子性）：request body 可选包含 apiKey —— 由 service 在同一个受控写操作内
    // 完成「Vault 先写 + DB 后写 + DB 失败补偿」（见 service.createProfile）；未传 = 既有草稿语义。
    const input = profileCreateSchema.parse(request.body);
    return reply.send(await service.createProfile(input));
  });

  app.get('/v1/ai/provider-profiles/:id', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const { id } = request.params as { id: string };
    const catalog = await service.listProfileModels(id);
    if (!catalog) throw profileNotFound();
    // 响应 = ProfileView + 持久模型目录（顶层 models 数组，与 refresh 同构）。
    // 只读：不写 catalogFetchedAt/catalogStale/availability，不改 pointer。
    // 前端 reload 时经 GET :id 恢复持久目录（frontend aiProfileModelsFromPayload 兼容此形状），
    // 因此 reload 后目录渲染无需前端改动；canonical 只读目录接口见 GET :id/models。
    return reply.send({ ...catalog.profile, models: catalog.models });
  });

  // 只读目录：与 refresh 同构的 { profile, models }，供 reload 后渲染持久模型目录。
  app.get('/v1/ai/provider-profiles/:id/models', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const { id } = request.params as { id: string };
    const catalog = await service.listProfileModels(id);
    if (!catalog) throw profileNotFound();
    return reply.send(catalog);
  });

  app.patch('/v1/ai/provider-profiles/:id', async (request, reply) => {
    withAllowedOrigin(request, reply);
    // B-1 收口（保存原子性）：request body 可选包含 apiKey —— 由 service 在同一个受控写操作内
    // 完成「Vault 先写 + DB 事务 + 事务失败恢复原 Key」（见 service.updateProfile）。
    const { id } = request.params as { id: string };
    const patch = profilePatchSchema.parse(request.body);
    return reply.send(await service.updateProfile(id, patch));
  });

  app.delete('/v1/ai/provider-profiles/:id', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const { id } = request.params as { id: string };
    await service.deleteProfile(id);
    return reply.send({ deleted: true });
  });

  app.put('/v1/ai/provider-profiles/:id/key', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const { id } = request.params as { id: string };
    const { apiKey } = profileKeyPutSchema.parse(request.body);
    return reply.send(await service.setProfileKey(id, apiKey));
  });

  app.delete('/v1/ai/provider-profiles/:id/key', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const { id } = request.params as { id: string };
    return reply.send(await service.deleteProfileKey(id));
  });

  // 只读 default 指针：前端 reload 后据此精确显示默认 Profile 名称/徽标，绝不静默推断列表第一项。
  app.get('/v1/ai/provider-default', async (request, reply) => {
    withAllowedOrigin(request, reply);
    return reply.send({ defaultProfileId: await service.getDefaultProfileId() });
  });

  app.put('/v1/ai/provider-default', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const { profileId } = defaultPutSchema.parse(request.body);
    return reply.send(await service.setDefaultProfile(profileId));
  });

  app.delete('/v1/ai/provider-default', async (request, reply) => {
    withAllowedOrigin(request, reply);
    return reply.send(await service.clearDefaultProfile());
  });

  app.post('/v1/ai/provider-profiles/:id/models/refresh', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const { id } = request.params as { id: string };
    // 严格空对象：body 带 apiUrl/apiKey/credentialRef 等任何字段 → ZodError 400，不调用上游。
    modelsRefreshSchema.parse(request.body ?? {});
    return reply.send(await service.refreshProfileModels(id));
  });

  // B-1「测试连接」：统一 connection-test（未保存临时配置 / 已存 Profile / 已存 Profile+override）。
  // read/probe only：绝不创建/修改 Profile、不写 Vault/catalog/指针；override 只在本次请求内存生效，
  // 成败都不落盘（测试与保存严格分离）。probe 结果 = { ok, code, message }（无 Key/credentialRef/上游 body）。
  app.post('/v1/ai/provider-profiles/connection-test', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const input = connectionTestSchema.parse(request.body);
    return reply.send(await service.testConnection(input));
  });

  // B-1「编辑中临时模型预览」：profileId + 可选 override → 纯读模型列表（{ models: [{modelId}] }）。
  // 与 connection-test 同一解析合同（saved Vault Key 只在服务端解析，绝不下发前端）；复用与正式
  // refresh 相同的 catalog fetcher。只读：绝不写 AiProviderModel/catalogFetchedAt/catalogStale/
  // Profile/Vault/指针——正式 Catalog 的唯一持久写路径仍是 POST :id/models/refresh。
  app.post('/v1/ai/provider-profiles/models-preview', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const input = modelsPreviewSchema.parse(request.body);
    return reply.send(await service.previewProfileModels(input));
  });

  // B-1「保存前深验证」：与 connection-test 同一解析合同 + 必填 model；真实 1-token 生成探测
  // （URL + Key + apiType wire + 模型可生成），供前端在持久化前自动验证，不新增用户步骤。
  // read/probe only：绝不持久化任何输入；公开响应只含 { ok, code, message }。
  app.post('/v1/ai/provider-profiles/generation-test', async (request, reply) => {
    withAllowedOrigin(request, reply);
    const input = generationTestSchema.parse(request.body);
    return reply.send(await service.testGeneration(input));
  });

  /**
   * MAJOR-2（B-1 Gate）：已有 legacy Vault 用户的一次性、幂等升级兼容迁移。
   * POST /v1/ai/provider-profiles/legacy-migration → { status, profileId, reason? }
   * - 幂等：重复调用不产生重复 Profile（service 内设备写锁串行 + 唯一键冲突回读）。
   * - 零泄漏：请求体必须为空对象；响应只有 status/profileId/reason，绝不回 Key、keyTail、
   *   credentialRef、apiUrl（URL 属旧凭据元数据，仍由既有的只读投影端点对外显示）。
   * - 不自动设默认：迁移后 defaultProfileId 保持原值（通常为空），UI 继续提示用户显式选择
   *   当前 AI 服务（见 MAJOR-1 的 Runtime SoT 合同）。
   */
  if (legacyCredentials) {
    app.post('/v1/ai/provider-profiles/legacy-migration', async (request, reply) => {
      withAllowedOrigin(request, reply);
      // 严格空对象（复用 refresh 的同一 schema）：出现任何字段（含 apiKey/apiUrl 临时值）直接 400。
      modelsRefreshSchema.parse(request.body ?? {});
      const status = legacyCredentials.status();
      const result = await service.migrateLegacyCredentials({
        apiUrl: status.apiUrl,
        model: status.model,
        apiType: status.apiType,
        enabled: status.enabled,
      });
      return reply.send(result);
    });
  }
}
