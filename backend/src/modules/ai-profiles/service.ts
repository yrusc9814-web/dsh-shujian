import { randomUUID } from 'node:crypto';
import { isRetiredAiModel } from '../ai/model-admission.js';
import '../ai-assistant/pi-adapter/model-backend.js';
import type { AiProviderModel, AiProviderProfile, Prisma, PrismaClient } from '@prisma/client';
import { LEGACY_CREDENTIAL_REF } from '../credentials/vault.js';
import { joinApiEndpoint } from '../credentials/endpoint.js';
import {
  parseProviderModelDeclarations,
  type ProviderModelDeclaration,
} from '../ai/providers/model-declarations.js';
import { setProviderDeclarations } from '../ai/providers/provider-declaration-cache.js';

/**
 * 从 DB 读全量模型能力声明并**全量替换**同步缓存。
 * 任何失败都只让缓存保持原样（宁可继续 fail-closed，也绝不放行未验证能力）。
 */
export async function refreshProviderDeclarationCache(prisma: PrismaClient): Promise<void> {
  try {
    const rows = await prisma.aiProviderModel.findMany({
      where: { available: true },
      select: { profileId: true, modelId: true, supportsImageInput: true, reasoningEfforts: true, supportsReasoning: true },
    });
    setProviderDeclarations(rows);
  } catch (error) {
    logStructured('ai-provider-declaration-cache-refresh-failed', { message: error instanceof Error ? error.message : String(error) });
  }
}
import { probeGeneration, probeModelsConnectivity, rejectAnthropicMessages, type ConnectionProbe, type ConnectionProbeResult, type GenerationProbe } from '../credentials/connection-probe.js';
import {
  aiRequestError,
  deriveCatalogState,
  emptyLegacyStatus,
  isBlankDefaultModel,
  normalizeDefaultModelInput,
  requestError,
  type ApiType,
  type ConnectionTestInput,
  type GenerationTestInput,
  type LegacyStatusView,
  type LegacyMigrationResult,
  type ModelView,
  type ProfilePatchInput,
  type ProfileCreateInput,
  type ProfileView,
  type RuntimeSnapshot,
} from './schema.js';

/**
 * Phase B-1 Wave 1 — Profile Domain service（唯一 ownership：ai-profiles 模块）。
 *
 * 职责（合同核心）：
 * - 设备级异步配置写锁：所有 Profile/State/Vault 写操作只通过本 service 并经过此锁串行执行；
 *   route 绝不直写 Prisma/Vault。每 profile refresh 因此天然串行。
 * - runtime readiness 强不变量：defaultProfileId 非空时该 Profile 必须 enabled + hasKey +
 *   defaultModel 非空；跨 SQLite/Vault 写失败必须补偿且 fail-closed，绝不留下 default
 *   pointer 指向无 key profile。
 * - runtime resolver 唯一读取 AiProviderState(device).defaultProfileId，绝不读取
 *   legacyCredentialsProfileId，返回请求级完整快照。
 * - 正式 refresh 是 catalog 唯一写路径：只读已保存 apiUrl + Vault key；先完整验证上游响应
 *   再事务；消失模型仅 soft unavailable；失败仅 catalogStale=true。
 * - legacy /v1/credentials 兼容所需的 service 操作（Wave 2 接线）；legacy 临时
 *   test/models/chat 只读，绝不调用任何持久写方法。
 * - B-1「测试连接」testConnection（read/probe only）：统一解析「未保存临时配置 /
 *   已存 Profile / 已存 Profile + 临时 override」三种场景的有效连接参数并发起一次共享
 *   Provider probe（credentials/connection-probe）。无论成败绝不写 Profile/State/Vault/
 *   catalog/指针，override 绝不落盘（测试与保存严格分离）；临时 Key 只存在于当前请求
 *   内存，不写库、不进日志/错误/响应。
 * - B-1「编辑中临时模型预览」previewProfileModels（read/probe only）：同一解析合同 +
 *   与正式 refresh 相同的 catalog fetcher，纯读返回模型列表，绝不写 AiProviderModel/
 *   catalogFetchedAt/catalogStale/Profile/Vault/指针——支撑「改地址/协议但未重输 Key」
 *   的连续编辑流程；正式 Catalog 持久化仍只能走 refreshProfileModels。
 * - B-1「保存前深验证」testGeneration（read/probe only）：同一解析合同 + 必填 model，
 *   一次真实 1-token 生成探测（probeGeneration）验证 apiType wire + 模型可生成；
 *   成败都不落盘，公开响应只含 { ok, code, message }。
 */

export const DEVICE_STATE_ID = 'device';
/** 稳定 legacy compatibility profile（合同第六节：两者都没有 → 创建/复用稳定 legacy Profile）。 */
export const LEGACY_COMPAT_PROFILE_ID = 'legacy-compat';
export const LEGACY_COMPAT_NORMALIZED_NAME = 'legacy-compat';

/** 结构化 Vault 依赖（CredentialVaultV2 满足此接口；测试可注入 fake）。绝不让完整 key 回到调用方以外。 */
export interface ProfileKeyVault {
  readKey(credentialRef: string): string;
  readStatus(credentialRef: string): { hasKey: boolean; keyTail: string; updatedAt: string | null };
  writeKey(credentialRef: string, apiKey: string): Promise<{ hasKey: boolean; keyTail: string; updatedAt: string | null }>;
  deleteKey(credentialRef: string): Promise<{ hasKey: boolean; keyTail: string; updatedAt: string | null }>;
}

export type ModelCatalogFetcherInput = { apiUrl: string; apiKey: string };
/**
 * 模型目录 fetcher（依赖注入）：负责请求上游并【完整验证响应】，返回有序去重的 model id 列表。
 * 抛错 = refresh 失败（仅置 catalogStale）。绝不提取/保存 capability/contextWindow/reasoning/maxTokens。
 */
export type ModelCatalogFetcher = (input: ModelCatalogFetcherInput) => Promise<string[]>;

/**
 * 详细目录抓取结果：id 列表 + 每个 id 的 Provider 声明能力。
 *
 * 为什么需要：Provider `/models` 直接返回了真实能力（Step：`enable_vision_input` /
 * `reasoning_effort_support_list`），这是比任何目录都权威的证据来源。
 * 但**能力字段绝不进入既有 `ModelCatalogFetcher` 契约**（那会改变已有实现与测试的语义），
 * 故以显式可选字段承载：未提供 = 能力未知，一切照旧 fail-closed。
 */
export type ModelCatalogFetchResult = {
  modelIds: string[];
  declarations: Map<string, ProviderModelDeclaration>;
};

export type DetailedModelCatalogFetcher = (input: ModelCatalogFetcherInput) => Promise<ModelCatalogFetchResult>;

type VaultKeyStatusLike = { hasKey: boolean; keyTail: string; updatedAt: string | null };

/** 正式 fetcher：GET {apiUrl}/models，只提取 data[].id，先完整验证形状再返回。 */
export async function defaultModelCatalogFetcher({ apiUrl, apiKey }: ModelCatalogFetcherInput): Promise<string[]> {
  const endpoint = joinApiEndpoint(apiUrl, 'models');
  let response: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    try {
      response = await fetch(endpoint, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    throw new Error('无法连接模型服务，请检查 API 地址与网络');
  }
  const data = (await response.json().catch(() => null)) as { data?: unknown } | null;
  if (!response.ok) throw new Error(`获取模型失败（HTTP ${response.status}）`);
  if (!data || !Array.isArray(data.data)) throw new Error('模型列表响应格式无效');
  const ids: string[] = [];
  for (const item of data.data) {
    const raw = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
      ? (item as { id: string }).id
      : typeof item === 'string' ? item : '';
    const id = raw.trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * 详细 fetcher：同一 `GET {apiUrl}/models` 请求，额外解析 Provider 声明能力。
 *
 * 与 `defaultModelCatalogFetcher` 的关系：
 *   - 上游请求、鉴权、超时、形状校验完全一致（同一 endpoint、同一 45s 超时、同一报错文案）；
 *   - 额外只做**纯本地解析**（`parseProviderModelDeclarations`），不增加任何请求；
 *   - 解析失败的条目一律忽略（能力保持未知），绝不影响 id 列表 —— 目录刷新语义不变。
 */
export async function detailedModelCatalogFetcher({ apiUrl, apiKey }: ModelCatalogFetcherInput): Promise<ModelCatalogFetchResult> {
  const endpoint = joinApiEndpoint(apiUrl, 'models');
  let response: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45_000);
    try {
      response = await fetch(endpoint, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` }, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    throw new Error('无法连接模型服务，请检查 API 地址与网络');
  }
  const data = (await response.json().catch(() => null)) as { data?: unknown } | null;
  if (!response.ok) throw new Error(`获取模型失败（HTTP ${response.status}）`);
  if (!data || !Array.isArray(data.data)) throw new Error('模型列表响应格式无效');
  const modelIds: string[] = [];
  for (const item of data.data) {
    const raw = item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
      ? (item as { id: string }).id
      : typeof item === 'string' ? item : '';
    const id = raw.trim();
    if (id && !modelIds.includes(id)) modelIds.push(id);
  }
  let declarations: Map<string, ProviderModelDeclaration>;
  try {
    declarations = parseProviderModelDeclarations(data);
  } catch {
    // 解析是纯本地纯函数；一旦意外抛出，只丢能力声明，绝不让目录刷新失败。
    declarations = new Map();
  }
  return { modelIds, declarations };
}

function logStructured(purpose: string, fields: Record<string, unknown>) {  console.log(JSON.stringify({ ts: new Date().toISOString(), purpose, ...fields }));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Prisma 唯一键冲突（与 learning/training-pool 同口径的本地判定）。 */
function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'P2002');
}

export class AiProviderProfileService {
  private readonly prisma: PrismaClient;
  private readonly vault: ProfileKeyVault;
  private readonly fetcher: ModelCatalogFetcher;
  /**
   * 详细 fetcher（能力来源）。默认与 `fetcher` 共享同一请求入口，
   * 但**仅在未注入自定义 `fetcher` 时**启用 —— 注入自定义 fetcher 的测试/调用方
   * 语义保持「只有 id」，不引入隐式第二请求。
   */
  private readonly detailedFetcher: DetailedModelCatalogFetcher | null;
  /** 连接 probe（依赖注入）：默认共享 /models 鉴权探测；测试可注入 fake，绝不触碰真实上游。 */
  private readonly connectionProbe: ConnectionProbe;
  /** 生成 probe（依赖注入）：默认共享 1-token 生成探测；测试可注入 fake，绝不触碰真实上游。 */
  private readonly generationProbe: GenerationProbe;
  /** 设备级异步配置写锁：单 promise 链串行所有写操作（含 refresh 全程）。 */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options: { prisma: PrismaClient; vault: ProfileKeyVault; fetcher?: ModelCatalogFetcher; connectionProbe?: ConnectionProbe; generationProbe?: GenerationProbe }) {
    this.prisma = options.prisma;
    this.vault = options.vault;
    this.fetcher = options.fetcher ?? defaultModelCatalogFetcher;
    // 仅在**未注入**自定义 fetcher 时启用详细抓取：注入方（测试/fixture）语义保持「只有 id」。
    this.detailedFetcher = options.fetcher === undefined ? detailedModelCatalogFetcher : null;
    this.connectionProbe = options.connectionProbe ?? probeModelsConnectivity;
    this.generationProbe = options.generationProbe ?? probeGeneration;
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(task, task);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  // ---------------------------------------------------------------------------
  // Profile 查询（读路径，不进写锁）
  // ---------------------------------------------------------------------------

  async listProfiles(): Promise<ProfileView[]> {
    const profiles = await this.prisma.aiProviderProfile.findMany({ orderBy: { createdAt: 'asc' } });
    return profiles.map((profile) => this.toView(profile));
  }

  async getProfile(id: string): Promise<ProfileView | null> {
    const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
    return profile ? this.toView(profile) : null;
  }

  async listProfileModels(id: string): Promise<{ profile: ProfileView; models: ModelView[] } | null> {
    const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
    if (!profile) return null;
    const models = await this.prisma.aiProviderModel.findMany({ where: { profileId: id }, orderBy: { position: 'asc' } });
    return { profile: this.toView(profile), models: models.filter((model) => !isRetiredAiModel(model.modelId)).map(toModelView) };
  }

  private toView(profile: AiProviderProfile): ProfileView {
    const keyStatus = this.vault.readStatus(profile.credentialRef);
    return {
      id: profile.id,
      name: profile.name,
      apiUrl: profile.apiUrl,
      apiType: profile.apiType as ApiType,
      defaultModel: profile.defaultModel,
      enabled: profile.enabled,
      hasKey: keyStatus.hasKey,
      keyTail: keyStatus.keyTail,
      catalogFetchedAt: profile.catalogFetchedAt ? profile.catalogFetchedAt.toISOString() : null,
      catalogStale: profile.catalogStale,
      catalogState: deriveCatalogState(profile.catalogFetchedAt, profile.catalogStale),
      createdAt: profile.createdAt.toISOString(),
      updatedAt: profile.updatedAt.toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // Profile 写路径（全部经过设备级写锁）
  // ---------------------------------------------------------------------------

  /**
   * 创建 Profile（B-1 收口：可选 apiKey 原子写入）。
   *
   * 保存原子性合同（黑盒 BLOCKER 修复 + staged 语义）：
   * - 可选 apiKey 提供时，Key 先写入【尚未被任何 DB 行引用】的独立 credentialRef（与
   *   updateProfile 的 staged 合同同构）：先 Vault（失败 → DB 完全未动，不产生任何半成品）；
   *   再 DB（失败 → 尽力删除刚写入的 Key；即使删除也失败，留下的必是无人引用的 orphan
   *   secret——没有任何 Profile 行指向它，Runtime 不可能使用，正确性不受影响）。
   * - DB create 成功前该 Key 不被生产引用；创建即 draft：defaultModel 规范化（未传 → null），
   *   首 Profile 绝不自动 default（不动 state）。
   * - Key 绝不回写调用方以外（返回值只有 ProfileView 的 hasKey/keyTail）。
   */
  async createProfile(input: ProfileCreateInput): Promise<ProfileView> {
    return this.enqueueWrite(async () => {
      const name = input.name.trim();
      const normalizedName = name.toLowerCase();
      const conflict = await this.prisma.aiProviderProfile.findUnique({ where: { normalizedName } });
      if (conflict) throw requestError('已存在同名 Profile', 409);
      const defaultModel = normalizeDefaultModelInput(input.defaultModel ?? null).value;
      if (isRetiredAiModel(defaultModel)) throw aiRequestError('该模型已退役，请选择其他模型', 409, 'AI_MODEL_NOT_AVAILABLE');
      const credentialRef = `p-${randomUUID()}`;
      const apiKey = input.apiKey?.trim() ?? '';
      // 1) Vault 先写（含 Key 的创建）：失败时 DB 无任何记录，终态 = 完全未创建。
      if (apiKey) await this.vault.writeKey(credentialRef, apiKey);
      let created: AiProviderProfile;
      try {
        // 2) DB 创建：失败时补偿（删除刚写入的 Key，回到与「从未创建」等价的终态）。
        created = await this.prisma.aiProviderProfile.create({
          data: {
            name,
            normalizedName,
            apiUrl: input.apiUrl.trim(),
            apiType: input.apiType,
            credentialRef,
            defaultModel,
            enabled: input.enabled ?? true,
          },
        });
      } catch (error) {
        if (apiKey) await this.restoreVaultKey(credentialRef, '');
        throw error;
      }
      return this.toView(created);
    });
  }

  /**
   * 更新 Profile（B-1 收口 + 原子保存双故障边界收口：staged / versioned credentialRef）。
   *
   * 保存原子性合同（staged / versioned credentialRef；legacy-compat 首次改 Key 即晋升）：
   * - apiKey 提供时，新 Key 先写入一个【尚未被任何 DB 行引用】的新 credentialRef（staged）；
   *   然后 DB 事务把「字段更新 + credentialRef 切到 staged ref」原子提交：
   *   * 事务失败（409 守卫 / 基础设施错误）：Profile 行仍指向旧 ref → Runtime 继续使用旧 Key；
   *     staged secret 只是 best-effort 删除对象——即使删除也失败，留下的必是【无人引用的
   *     orphan secret】，不可能被任何 Profile 解析到，绝不可能形成「旧字段 + 新 Key」混合态。
   *   * 事务成功：旧 secret 同样 best-effort 删除；删除失败也只是无引用 orphan，不影响正确性。
   * - 提交前窗口也消失：在 DB 切换之前，生产引用路径（Profile 行 → credentialRef）从未指向
   *   staged secret；锁外读取者要么见「旧字段 + 旧 Key」，要么见「新字段 + 新 Key」。
   * - legacy-compat（credentialRef='legacy'）与 v1 单例共享；在用户主动修改 Key 时同样晋升为
   *   独立 p-* ref：'legacy' 全程不被触碰 → 事务失败即天然保持「旧字段 + 旧 Key」；事务成功后
   *   退役共享 ref（deleteKey('legacy') = v2 删除 + v1 清除事实，与 legacyDeleteKey 同一已验收
   *   事务）。legacy adapter 全部按【行当前 credentialRef】解析（见 legacyResolveTemporaryKey
   *   的退役 orphan 门禁），Key 不再进入 'legacy' 就地覆写路径。
   * - 既有约束不变：当前 default 的破坏性 PATCH 仍整次原子失败；Key 绝不回写调用方以外。
   */
  async updateProfile(id: string, patch: ProfilePatchInput): Promise<ProfileView> {
    return this.enqueueWrite(async () => {
      const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
      if (!profile) throw requestError('Profile 不存在', 404);
      const apiKey = patch.apiKey?.trim() ?? '';
      const previousRef = profile.credentialRef;
      // staged：新 Key 先写进独立新 ref；对 'legacy' 行即为晋升（旧 ref 全程未触碰，
      // 事务失败时「旧字段 + 旧 Key」由引用关系结构性保证，无需任何恢复动作）。
      const staged = apiKey !== '';
      const stagedRef = staged ? `p-${randomUUID()}` : '';
      // 1) Secret 先落 Vault（staged 新 ref）：失败时 DB 完全未动，旧组合（含旧 Key）原样可用。
      if (staged) await this.vault.writeKey(stagedRef, apiKey);
      try {
        // 2) DB 事务：字段更新与 credentialRef 切换原子提交；失败时 Profile 行仍指向旧 ref。
        const view = await this.prisma.$transaction(async (tx) => {
          const current = await tx.aiProviderProfile.findUnique({ where: { id } });
          if (!current) throw requestError('Profile 不存在', 404);
          const state = await this.readState(tx);
          const defaultModelInput = normalizeDefaultModelInput(patch.defaultModel);
          // 当前 default 的破坏性约束：整次 PATCH 原子失败，不允许部分字段提交。
          if (state?.defaultProfileId === id) {
            if (patch.enabled === false) throw requestError('当前默认 Profile 禁止停用；请先切换或取消默认', 409);
            if (defaultModelInput.defined && defaultModelInput.value === null) {
              throw requestError('当前默认 Profile 禁止清空 defaultModel；请先切换或取消默认', 409);
            }
          }
          const nextDefaultModel = defaultModelInput.defined ? defaultModelInput.value : current.defaultModel;
          if (defaultModelInput.defined && isRetiredAiModel(nextDefaultModel)) throw aiRequestError('该模型已退役，请选择其他模型', 409, 'AI_MODEL_NOT_AVAILABLE');
          const data: Prisma.AiProviderProfileUpdateInput = {};
          if (patch.name !== undefined) {
            const name = patch.name.trim();
            const normalizedName = name.toLowerCase();
            const conflict = await tx.aiProviderProfile.findFirst({ where: { normalizedName, id: { not: id } } });
            if (conflict) throw requestError('已存在同名 Profile', 409);
            data.name = name;
            data.normalizedName = normalizedName;
          }
          if (patch.apiUrl !== undefined) {
            const nextApiUrl = patch.apiUrl.trim();
            data.apiUrl = nextApiUrl;
            /* MINOR-4：目录里的模型属于「同步时所在 endpoint」。apiUrl 真正变化后，旧 endpoint 的
               AiProviderModel 与 catalogFetchedAt 不再能代表当前服务，绝对不得继续显示 fresh；
               与本次 Profile 更新同一事务原子置 catalogStale=true（保留旧模型用于显示，状态降为 stale）。
               只在归一后的 URL 实际不同时置位；name / apiType / defaultModel / enabled 等无关字段不触发。 */
            if (nextApiUrl !== current.apiUrl) data.catalogStale = true;
          }
          if (patch.apiType !== undefined) data.apiType = patch.apiType;
          if (defaultModelInput.defined) data.defaultModel = nextDefaultModel;
          if (patch.enabled !== undefined) data.enabled = patch.enabled;
          if (staged) data.credentialRef = stagedRef;
          const updated = await tx.aiProviderProfile.update({ where: { id }, data });
          return this.toView(updated);
        });
        // 3) DB 成功后清理被替换的旧 secret（best-effort；失败 = 无引用 orphan，不影响正确性）。
        //    'legacy' 行：退役共享 ref（v2 删除 + v1 清除事实，与 legacyDeleteKey 同一已验收事务）。
        if (staged) {
          if (previousRef === LEGACY_CREDENTIAL_REF) await this.retireLegacyCredentialIfUnheld();
          else await this.deleteUnreferencedKey(previousRef);
        }
        return view;
      } catch (error) {
        // 事务失败：Profile 行仍指向旧 ref（旧 Key 继续可用；'legacy' 共享 ref 全程未被触碰）。
        // staged secret 尽力删除；删除失败只留下无人引用的 orphan，绝不形成 Runtime 可用的混合态。
        if (staged) await this.deleteUnreferencedKey(stagedRef);
        throw error;
      }
    });
  }

  async deleteProfile(id: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
      if (!profile) throw requestError('Profile 不存在', 404);
      const state = await this.readState(this.prisma);
      if (state?.defaultProfileId === id) throw requestError('当前默认 Profile 禁止删除；请先切换或取消默认', 409);
      // 补偿快照：key 恢复需要原始 key，必须在任何删除动作之前读取。
      const credentialRef = profile.credentialRef;
      const previousKey = this.vault.readKey(credentialRef);
      // 1) 先 Vault（fail-first）：删除 credentialRef 对应 key（幂等）。
      //    key 删除失败 → DB 完全未动、一切原状、原样抛出：终态 = Profile/目录/指针/key 全部
      //    保持删除前状态。绝不产生“DB 无记录但 Vault key 仍在”的可被管理系统遗忘的孤立 key，
      //    也绝不产生 pointer 指向无 key（对比旧“先 DB 后 Vault”方案：其补偿链断裂时会留下孤立 key）。
      try {
        await this.vault.deleteKey(credentialRef);
      } catch (error) {
        logStructured('ai-profiles-delete-vault-failed', { profileId: id, credentialRef, message: errorText(error) });
        throw error;
      }
      // 2) 后 DB：同一事务内清除 catalog + Profile（DB 层 Restrict 防直写绕过 service）；
      //    default 已被 409 守卫，legacy 指针由 FK SetNull 归 null（fail-closed）。
      let dbError: unknown;
      try {
        await this.deleteProfileRows(id);
        return;
      } catch (error) {
        dbError = error;
        logStructured('ai-profiles-delete-db-failed', { profileId: id, credentialRef, message: errorText(error) });
      }
      // 3) DB 删除失败补偿（此时 key 已从 Vault 删除）：
      //    3a) 优先把 key 恢复回 Vault → 一切回到删除前原状，随后抛出原始 DB 错误。
      let restoreError: unknown = null;
      if (previousKey) {
        try {
          await this.vault.writeKey(credentialRef, previousKey);
        } catch (error) {
          restoreError = error;
          logStructured('ai-profiles-delete-key-restore-failed', { profileId: id, credentialRef, message: errorText(error) });
        }
      }
      if (!restoreError) throw dbError;
      //    3b) key 恢复失败：重试一次 DB 删除，争取达成干净终态（DB 无记录 + key 已删 → 无孤立 key）。
      try {
        await this.deleteProfileRows(id);
      } catch {
        // 3c) 双重补偿失败的最终态：Profile/目录/legacy 指针保留在 DB（credentialRef 仍被 DB 行引用，
        //     绝无孤立 Vault key；default 指针受 409 守卫不受影响），但原 key 已丢失（hasKey=false，
        //     runtime/legacy 全部 fail-closed，等价于已清 Key 保留元数据的合法状态）。
        //     复合错误原样抛出，绝不静默成功。
        logStructured('ai-profiles-delete-compensation-failed', { profileId: id, credentialRef, dbError: errorText(dbError), restoreError: errorText(restoreError) });
        throw new Error(`删除 Profile 失败且自动补偿未完成：DB 删除错误（${errorText(dbError)}）；API Key 恢复错误（${errorText(restoreError)}）。最终状态：Profile 已保留但其 API Key 已丢失，请重新配置 Key 后重试。`);
      }
      // 重试删除成功：终态 = 干净删除（DB 无记录 + key 已删，无孤立 key）。
      // 过程故障不可静默成功：抛出明确复合错误告知实际终态。
      logStructured('ai-profiles-delete-completed-after-retry', { profileId: id, credentialRef, dbError: errorText(dbError), restoreError: errorText(restoreError) });
      throw new Error(`删除 Profile 过程发生故障，但最终已完成删除：首次 DB 删除错误（${errorText(dbError)}）；API Key 恢复错误（${errorText(restoreError)}）。最终状态：Profile 与其 API Key 均已删除，请刷新列表确认。`);
    });
  }

  /** deleteProfile 专用：同一事务内清除 catalog + Profile 行（legacy 指针由 FK SetNull 处理）。 */
  private deleteProfileRows(id: string): Promise<unknown> {
    return this.prisma.$transaction(async (tx) => {
      await tx.aiProviderModel.deleteMany({ where: { profileId: id } });
      await tx.aiProviderProfile.delete({ where: { id } });
    });
  }

  // ---------------------------------------------------------------------------
  // Key 管理（Vault 写路径，经过设备级写锁；key 绝不回写 DB/API 响应）
  // ---------------------------------------------------------------------------

  async setProfileKey(id: string, apiKey: string): Promise<ProfileView> {
    return this.enqueueWrite(async () => {
      const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
      if (!profile) throw requestError('Profile 不存在', 404);
      const trimmed = apiKey.trim();
      if (!trimmed) throw requestError('API Key 不能为空', 400);
      // Vault 文件级原子写入；失败时 DB 无任何变化（无跨系统不一致窗口）。
      await this.vault.writeKey(profile.credentialRef, trimmed);
      return this.toView(profile);
    });
  }

  async deleteProfileKey(id: string): Promise<ProfileView> {
    return this.enqueueWrite(async () => {
      const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
      if (!profile) throw requestError('Profile 不存在', 404);
      const state = await this.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
      if (state?.defaultProfileId === id) throw requestError('当前默认 Profile 禁止删除 Key；请先切换或取消默认', 409);
      await this.vault.deleteKey(profile.credentialRef);
      return this.toView(profile);
    });
  }

  // ---------------------------------------------------------------------------
  // 默认 Profile 指针（runtime readiness 强不变量的守卫）
  // ---------------------------------------------------------------------------

  async setDefaultProfile(profileId: string): Promise<ProfileView> {
    return this.enqueueWrite(async () => {
      const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id: profileId } });
      if (!profile) throw requestError('Profile 不存在', 404);
      if (isRetiredAiModel(profile.defaultModel)) throw aiRequestError('默认模型已退役，请更新默认模型', 409, 'AI_MODEL_NOT_AVAILABLE');
      const keyStatus = this.vault.readStatus(profile.credentialRef);
      if (!profile.enabled || !keyStatus.hasKey || isBlankDefaultModel(profile.defaultModel)) {
        throw requestError('Profile 不满足运行条件：需要已启用、已配置 API Key 且 defaultModel 非空', 409);
      }
      await this.prisma.$transaction(async (tx) => {
        await this.upsertState(tx, { defaultProfileId: profile.id });
      });
      return this.toView(profile);
    });
  }

  async clearDefaultProfile(): Promise<{ defaultProfileId: null }> {
    return this.enqueueWrite(async () => {
      await this.prisma.$transaction(async (tx) => {
        // 取消默认不自动选择其他 Profile（禁止静默选择第一项）。
        await this.upsertState(tx, { defaultProfileId: null });
      });
      return { defaultProfileId: null };
    });
  }

  async getDefaultProfileId(): Promise<string | null> {
    const state = await this.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    return state?.defaultProfileId ?? null;
  }

  // ---------------------------------------------------------------------------
  // Runtime resolver（唯一运行配置源 = AiProviderState(device).defaultProfileId）
  // ---------------------------------------------------------------------------

  async resolveRuntimeSnapshot(): Promise<RuntimeSnapshot | null> {
    // 绝不读取 legacyCredentialsProfileId：它只服务旧 credentials UI 兼容。
    const state = await this.prisma.aiProviderState.findUnique({ where: { id: DEVICE_STATE_ID } });
    const defaultId = state?.defaultProfileId ?? null;
    if (!defaultId) return null;
    const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id: defaultId } });
    if (!profile || !profile.enabled) {
      logStructured('ai-profiles-runtime-fail-closed', { reason: 'default-profile-missing-or-disabled', profileId: defaultId });
      return null;
    }
    if (isRetiredAiModel(profile.defaultModel)) throw aiRequestError('默认模型已退役，请更新 AI 服务默认模型', 409, 'AI_MODEL_NOT_AVAILABLE');
    if (isBlankDefaultModel(profile.defaultModel)) {
      logStructured('ai-profiles-runtime-fail-closed', { reason: 'default-model-blank', profileId: profile.id });
      return null;
    }
    // Vault 损坏/解密失败是异常态：向上传播明确错误（fail-closed），不静默当作未配置。
    const apiKey = this.vault.readKey(profile.credentialRef);
    if (!apiKey) {
      logStructured('ai-profiles-runtime-fail-closed', { reason: 'default-profile-no-key', profileId: profile.id });
      return null;
    }
    return {
      profileId: profile.id,
      apiUrl: profile.apiUrl,
      apiKey,
      apiType: profile.apiType as ApiType,
      model: (profile.defaultModel as string).trim(),
    };
  }

  // ---------------------------------------------------------------------------
  // 连接测试 / 模型预览 / 生成深验证（B-1；read/probe only，绝不进写锁、绝不持久化任何输入）
  // ---------------------------------------------------------------------------

  /**
   * 连接类端点共享的「有效连接配置」解析（纯读，仅 findUnique + vault.readKey）：
   * - 仅 apiUrl(+apiKey) / 仅 profileId / profileId + 任意 apiUrl/apiType/apiKey override。
   * - 请求提供 override → 仅本次使用；未提供 → 已保存 Profile / Vault key。
   * - 请求配置不合法（缺 URL/缺 Key/Profile 不存在）按既有风格直接 400/404，不发起上游请求。
   * labels 允许各端点自定义用户可见文案（connection-test 冻结合同文案为默认值）。
   */
  private async resolveConnectionOverride(
    input: ConnectionTestInput,
    labels: { profileNotFound: string; profileNoKey: string } = { profileNotFound: 'Profile 不存在', profileNoKey: '该 Profile 尚未配置 API Key，无法测试连接' },
  ): Promise<{ profileId: string | null; apiUrl: string; apiType: ApiType; apiKey: string }> {
    const profileId = input.profileId?.trim();
    if (profileId) {
      const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id: profileId } });
      if (!profile) throw requestError(labels.profileNotFound, 404);
      const apiKey = input.apiKey?.trim() || this.vault.readKey(profile.credentialRef);
      if (!apiKey) throw requestError(labels.profileNoKey, 400);
      return { profileId, apiUrl: input.apiUrl?.trim() || profile.apiUrl, apiType: input.apiType ?? (profile.apiType as ApiType), apiKey };
    }
    const apiUrl = input.apiUrl?.trim() ?? '';
    const apiKey = input.apiKey?.trim() ?? '';
    if (!apiUrl) throw requestError('请先填写 API 地址', 400);
    if (!apiKey) throw requestError('请先填写 API Key', 400);
    return { profileId: null, apiUrl, apiType: input.apiType ?? 'chat-completions', apiKey };
  }

  /**
   * 统一 connection-test（三个场景一个入口；与「保存」严格分离）。
   * 副作用合同：只做纯读解析 + 一次 probe 调用；不创建/修改 Profile、不写 Vault、
   * 不写 catalog/catalogFetchedAt/catalogStale、不改 defaultProfileId / legacyCredentialsProfileId /
   * defaultModel。Secret 边界：临时 Key 只存在于当前请求内存；结构化日志只含 profileId/override
   * 存在性/结果 code/耗时，绝不含 Key 与 apiUrl；probe 结果只含 ok/code/message。
   * apiType 不被 /models probe 验证（诚实边界，见 connection-probe 模块注释），仅作为有效配置
   * 字段校验与传递。
   */
  async testConnection(input: ConnectionTestInput): Promise<ConnectionProbeResult> {
    const resolved = await this.resolveConnectionOverride(input);
    rejectAnthropicMessages(resolved.apiUrl);
    const startedAt = Date.now();
    const result = await this.connectionProbe({ apiUrl: resolved.apiUrl, apiKey: resolved.apiKey, apiType: resolved.apiType });
    logStructured('ai-profiles-connection-test', {
      profileId: resolved.profileId,
      hasUrlOverride: !!input.apiUrl?.trim(),
      hasKeyOverride: !!input.apiKey?.trim(),
      ok: result.ok,
      code: result.code,
      durationMs: Date.now() - startedAt,
    });
    return result;
  }

  /**
   * 编辑中临时模型预览（B-1「改了地址/协议但未重新输入 Key」的连续编辑支持；纯读）：
   * 与 connection-test 同一有效配置解析（saved Vault Key 只在服务端解析，绝不下发前端），
   * 复用与正式 refresh 相同的 catalog fetcher（先完整验证上游响应再返回）；
   * 绝不写 AiProviderModel / catalogFetchedAt / catalogStale / Profile / Vault / 任何指针。
   * 返回 { models: [{modelId}] }；失败以 502 透出 fetcher 的用户级 message（可达性/HTTP 状态非 Secret）。
   */
  async previewProfileModels(input: ConnectionTestInput): Promise<{ models: { modelId: string }[] }> {
    const resolved = await this.resolveConnectionOverride(input, { profileNotFound: 'AI 服务不存在', profileNoKey: '该服务尚未配置 API 密钥，无法同步模型列表' });
    rejectAnthropicMessages(resolved.apiUrl);
    const startedAt = Date.now();
    try {
      const modelIds = await this.fetcher({ apiUrl: resolved.apiUrl, apiKey: resolved.apiKey });
      logStructured('ai-profiles-models-preview', {
        profileId: resolved.profileId,
        hasUrlOverride: !!input.apiUrl?.trim(),
        hasKeyOverride: !!input.apiKey?.trim(),
        count: modelIds.length,
        durationMs: Date.now() - startedAt,
      });
      return { models: modelIds.filter((modelId) => !isRetiredAiModel(modelId)).map((modelId) => ({ modelId })) };
    } catch (error) {
      logStructured('ai-profiles-models-preview-failed', {
        profileId: resolved.profileId,
        hasUrlOverride: !!input.apiUrl?.trim(),
        hasKeyOverride: !!input.apiKey?.trim(),
        message: errorText(error),
        durationMs: Date.now() - startedAt,
      });
      throw requestError(errorText(error) || '获取模型列表失败', 502);
    }
  }

  /**
   * 保存前深验证（B-1「generation-test」；read/probe only）：
   * 与 connection-test 同一有效配置解析 + 必填 model，发起一次真实 1-token 生成探测
   * （credentials/connection-probe.probeGeneration），验证 URL 可达 + Key 鉴权 + apiType 协议
   * wire + 具体模型可生成——这是 /models connection-test 明确不能证明的部分。
   * 成败都不写 Profile/State/Vault/catalog/指针；临时 Key 只存在于当前请求内存；
   * 公开响应只含 { ok, code, message }（GenerationProbeResult 的 httpStatus/wire 内部字段不外传）。
   */
  async testGeneration(input: GenerationTestInput): Promise<{ ok: boolean; code: string; message: string }> {
    const resolved = await this.resolveConnectionOverride(input, { profileNotFound: 'Profile 不存在', profileNoKey: '该 Profile 尚未配置 API Key，无法验证调用' });
    const model = input.model.trim();
    if (isRetiredAiModel(model)) return { ok: false, code: 'AI_MODEL_NOT_AVAILABLE', message: '该模型已退役，请选择其他模型' };
    if (!model) throw requestError('请先选择默认模型', 400);
    rejectAnthropicMessages(resolved.apiUrl);
    const startedAt = Date.now();
    const result = await this.generationProbe({ apiUrl: resolved.apiUrl, apiKey: resolved.apiKey, apiType: resolved.apiType, model });
    logStructured('ai-profiles-generation-test', {
      profileId: resolved.profileId,
      hasUrlOverride: !!input.apiUrl?.trim(),
      hasKeyOverride: !!input.apiKey?.trim(),
      model,
      ok: result.ok,
      code: result.code,
      durationMs: Date.now() - startedAt,
    });
    return { ok: result.ok, code: result.code, message: result.message };
  }

  // ---------------------------------------------------------------------------
  // Model Catalog refresh（catalog 唯一写路径；整体在设备级写锁内，每 profile 天然串行）
  // ---------------------------------------------------------------------------

  async refreshProfileModels(id: string): Promise<{ profile: ProfileView; models: ModelView[] }> {
    return this.enqueueWrite(async () => {
      const profile = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
      if (!profile) throw requestError('Profile 不存在', 404);
      const apiKey = this.vault.readKey(profile.credentialRef);
      if (!apiKey) throw requestError('该 Profile 尚未配置 API Key，无法刷新模型目录', 409);
      let modelIds: string[];
      // Provider 声明能力（图片 / 档位 / 最大输入）。默认路径解析真实 `/models` 字段；
      // 注入自定义 fetcher 或解析失败 → 空 Map（能力保持未知，fail-closed，行为与改动前一致）。
      let declarations = new Map<string, ProviderModelDeclaration>();
      try {
        // 只允许已保存 apiUrl + Vault key；fetcher 内部完整验证响应后才进入事务。
        if (this.detailedFetcher) {
          const detailed = await this.detailedFetcher({ apiUrl: profile.apiUrl, apiKey });
          modelIds = detailed.modelIds;
          declarations = detailed.declarations;
        } else {
          modelIds = await this.fetcher({ apiUrl: profile.apiUrl, apiKey });
        }
      } catch (error) {
        // 失败：所有 model 字段、catalogFetchedAt、availability 保持，仅 catalogStale=true。
        await this.prisma.aiProviderProfile.update({ where: { id }, data: { catalogStale: true } });
        logStructured('ai-profiles-refresh-failed', { profileId: id, message: error instanceof Error ? error.message : String(error) });
        throw requestError('获取模型列表失败：已保留上次成功目录并标记为过期', 502);
      }
      const fetchedAt = new Date();
      try {
        await this.prisma.$transaction(async (tx) => {
        const seen = new Set<string>();
        let position = 0;
        for (const rawId of modelIds) {
          const modelId = rawId.trim();
          if (!modelId || isRetiredAiModel(modelId) || seen.has(modelId)) continue;
          seen.add(modelId);
          const currentPosition = position++;
          const declaration = declarations.get(modelId);
          // 能力三字段：声明存在则写入；**声明缺失一律写 null**（未知），
          // 绝不沿用上一次的旧值 —— 避免 Provider 撤回能力后库里残留过期「支持」。
          const capabilityFields = {
            supportsImageInput: declaration?.supportsImageInput ?? null,
            reasoningEfforts: declaration?.reasoningEfforts ? JSON.stringify(declaration.reasoningEfforts) : null,
            supportsReasoning: declaration?.supportsReasoning ?? null,
            maxInputTokens: declaration?.maxInputTokens ?? null,
          };
          await tx.aiProviderModel.upsert({
            where: { profileId_modelId: { profileId: id, modelId } },
            // 新模型：firstSeenAt = lastSeenAt = fetchedAt；重现/持续存在：firstSeenAt 保留。
            create: { profileId: id, modelId, position: currentPosition, available: true, firstSeenAt: fetchedAt, lastSeenAt: fetchedAt, ...capabilityFields },
            update: { position: currentPosition, available: true, lastSeenAt: fetchedAt, ...capabilityFields },
          });
        }
        // 消失：不删除，仅 available=false，旧 position/firstSeenAt/lastSeenAt 全部不变（空列表 → 全部 soft unavailable）。
        await tx.aiProviderModel.updateMany({
          where: { profileId: id, modelId: { notIn: [...seen] } },
          data: { available: false },
        });
        await tx.aiProviderProfile.update({ where: { id }, data: { catalogFetchedAt: fetchedAt, catalogStale: false } });
      });
      } catch (error) {
        // 事务持久化失败：models/catalogFetchedAt/availability 由回滚保持，随后尽力单独置 catalogStale（fail-safe）。
        logStructured('ai-profiles-refresh-persist-failed', { profileId: id, message: error instanceof Error ? error.message : String(error) });
        try {
          await this.prisma.aiProviderProfile.update({ where: { id }, data: { catalogStale: true } });
        } catch (staleError) {
          logStructured('ai-profiles-refresh-stale-mark-failed', { profileId: id, message: staleError instanceof Error ? staleError.message : String(staleError) });
        }
        throw requestError('保存模型目录失败：已保留上次成功目录并标记为过期', 502);
      }
      const updated = await this.prisma.aiProviderProfile.findUnique({ where: { id } });
      const models = await this.prisma.aiProviderModel.findMany({ where: { profileId: id }, orderBy: { position: 'asc' } });
      // 目录刷新成功后同步刷新**全局能力缓存**（跨 profile 全量替换），
      // 使同步路径（Runtime 投影 / 图片门控 / Pi model 构造）能立即看到 Provider 声明的真实能力。
      await refreshProviderDeclarationCache(this.prisma);
      return { profile: this.toView(updated as AiProviderProfile), models: models.filter((model) => !isRetiredAiModel(model.modelId)).map(toModelView) };
    });
  }

  // ---------------------------------------------------------------------------
  // legacy /v1/credentials 兼容操作（Wave 2 接线；全部经过设备级写锁）
  // ---------------------------------------------------------------------------

  /** legacy GET 选择：default → legacy draft → 未配置；禁止 findFirst() 随机选 Profile。 */
  private async legacyTarget(tx: Prisma.TransactionClient | PrismaClient): Promise<AiProviderProfile | null> {
    const state = await this.readState(tx);
    const candidateId = state?.defaultProfileId ?? state?.legacyCredentialsProfileId ?? null;
    if (!candidateId) return null;
    return tx.aiProviderProfile.findUnique({ where: { id: candidateId } });
  }

  async legacyGetStatus(): Promise<LegacyStatusView> {
    const target = await this.legacyTarget(this.prisma);
    if (!target) return emptyLegacyStatus();
    return this.legacyViewOf(target);
  }

  private legacyViewOf(target: AiProviderProfile): LegacyStatusView {
    const keyStatus = this.vault.readStatus(target.credentialRef);
    return {
      enabled: target.enabled,
      apiUrl: target.apiUrl,
      model: target.defaultModel ?? '',
      apiType: target.apiType as ApiType,
      hasKey: keyStatus.hasKey,
      keyTail: keyStatus.keyTail,
    };
  }

  /**
   * MAJOR-2（B-1 最终 Gate）：已有 legacy Vault 用户的升级兼容迁移。
   *
   * 场景：旧用户的 API Key 早已迁入 DPAPI / vault-v2（credentialRef='legacy'），但本地既没有
   * localStorage 明文 Key、也没有任何 AiProviderProfile ⇒ 升级后「AI 服务」列表为空，
   * 用户被迫重新输入 Key。这里把这份服务端已有的合法 legacy 凭据一次性投影成可管理 Profile。
   *
   * 合同（与 Reviewer finding 一一对应）：
   * - 一次性 + 幂等：已存在 legacy-compat 行 / 任何复用 'legacy' credentialRef 的 Profile /
   *   legacy 指针已指向现存 Profile —— 三种情况一律判定「已迁移」，不再创建，也不改写任何字段；
   *   并发唯一键冲突（P2002）同样回读并归为「已迁移」，多次执行绝不产生重复 Profile。
   * - 复用服务端 secret / credentialRef：新 Profile 的 credentialRef 固定为 LEGACY_CREDENTIAL_REF，
   *   绝不写入新的 Key 副本，也绝不把完整 Key 返回浏览器或重新写入前端（返回值只有 ProfileView，
   *   其 hasKey/keyTail 来自 Vault 状态）。
   * - 迁移成 Profile ≠ 自动设为默认：本方法**永远不写 defaultProfileId**（连读都不作为写入依据），
   *   默认服务仍只能由用户显式 PUT /v1/ai/provider-default 选择。
   * - 不破坏 legacy API：只补 legacyCredentialsProfileId（旧 /v1/credentials 兼容投影指针），
   *   让旧 GET 投影重新指向这条可管理记录；/v1/credentials* 的读写合同不变。
   * - fail-closed：Vault 读取异常（损坏 / 解密失败）原样抛出，绝不静默当成「无 Key」而跳过迁移。
   *
   * 入参 legacyMetadata 是非敏感元数据快照（URL/model/apiType/enabled），由调用方从旧 v1 凭据
   * 记录提供；本方法绝不接受也不处理任何 Key。
   */
  async migrateLegacyCredentials(legacyMetadata: { apiUrl: string; model: string; apiType: ApiType; enabled: boolean }): Promise<LegacyMigrationResult> {
    return this.enqueueWrite(async () => {
      // 幂等判定（纯读，顺序稳定）：任一条件成立即视为已迁移，本方法不产生任何写入。
      const existingCompat = await this.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } });
      if (existingCompat) return { status: 'already-migrated', profileId: existingCompat.id };
      const refHolder = await this.prisma.aiProviderProfile.findFirst({ where: { credentialRef: LEGACY_CREDENTIAL_REF }, select: { id: true } });
      if (refHolder) return { status: 'already-migrated', profileId: refHolder.id };
      const state = await this.readState(this.prisma);
      const pointerId = state?.legacyCredentialsProfileId ?? null;
      if (pointerId) {
        const pointed = await this.prisma.aiProviderProfile.findUnique({ where: { id: pointerId }, select: { id: true } });
        if (pointed) return { status: 'already-migrated', profileId: pointed.id };
      }
      // 同名列（unique normalizedName）也视为已迁移：避免为同一份 legacy 凭据开出第二条管理入口，
      // 也避免创建必然触发唯一键冲突的半成品。
      const nameHolder = await this.prisma.aiProviderProfile.findUnique({ where: { normalizedName: LEGACY_COMPAT_NORMALIZED_NAME } });
      if (nameHolder) return { status: 'already-migrated', profileId: nameHolder.id };

      const apiUrl = legacyMetadata.apiUrl.trim();
      if (!apiUrl) return { status: 'skipped', profileId: null, reason: 'no-legacy-url' };
      // 合法 legacy 凭据 = Vault 里确实有可用 Key（readStatus 抛错时按 fail-closed 原样上抛）。
      const keyStatus = this.vault.readStatus(LEGACY_CREDENTIAL_REF);
      if (!keyStatus.hasKey) return { status: 'skipped', profileId: null, reason: 'no-legacy-key' };

      const model = legacyMetadata.model.trim();
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.aiProviderProfile.create({
            data: {
              id: LEGACY_COMPAT_PROFILE_ID,
              name: 'Legacy Credentials',
              normalizedName: LEGACY_COMPAT_NORMALIZED_NAME,
              apiUrl,
              apiType: legacyMetadata.apiType,
              credentialRef: LEGACY_CREDENTIAL_REF,
              defaultModel: model || null,
              enabled: legacyMetadata.enabled,
            },
          });
          // 只补 legacy 兼容投影指针；defaultProfileId 显式不传（undefined = 不修改），绝不自动设默认。
          await this.upsertState(tx, { legacyCredentialsProfileId: LEGACY_COMPAT_PROFILE_ID });
        });
      } catch (error) {
        // 并发/重复执行：唯一键冲突后回读既成事实，仍归为已迁移（幂等，不抛给调用方）。
        if (isUniqueConstraintError(error)) {
          const winner = await this.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID }, select: { id: true } })
            ?? await this.prisma.aiProviderProfile.findFirst({ where: { credentialRef: LEGACY_CREDENTIAL_REF }, select: { id: true } });
          if (winner) return { status: 'already-migrated', profileId: winner.id };
        }
        throw error;
      }
      logStructured('ai-profiles-legacy-migrated', {
        profileId: LEGACY_COMPAT_PROFILE_ID,
        credentialRef: LEGACY_CREDENTIAL_REF,
        hasKey: keyStatus.hasKey,
        defaultProfileIdPreserved: state?.defaultProfileId ?? null,
      });
      return { status: 'migrated', profileId: LEGACY_COMPAT_PROFILE_ID };
    });
  }

  /**
   * legacy POST /v1/credentials（兼容 adapter；写语义与 updateProfile 的 staged 合同同源）：
   * - 首次创建（mustCreate）保持 credentialRef='legacy'：复用 v1 单例 bootstrap 对齐；
   *   事务失败 → 行随事务消失（无行 = 无「旧字段 + 新 Key」混合态），Vault 补偿恢复原状
   *   （补偿自身失败最多留下无 Profile 行的 bootstrap 位，语义等同旧单例世界）。
   * - 已有行的 Key 轮换（inputKey ≠ 现值）：staged 新 ref 先写 → 事务原子提交
   *   「字段 + credentialRef 切换」（'legacy' 行即晋升为独立 p-*）；事务失败 → 旧 ref 全程
   *   未触碰，Runtime 继续用旧 Key；staged secret 尽力删除，失败仅留无引用 orphan。
   * - 事务成功后：被替换旧 ref 清理；旧 ref 为 'legacy' 时执行退役（v2 删除 + v1 清除事实，
   *   与 legacyDeleteKey 同一已验收事务；v1 元数据/learning 保留）。
   * - 无 Key 轮换的保存（metadata-only / 同 Key）：零 Vault 写，行为与历史完全一致。
   */
  async legacySave(input: { enabled: boolean; apiUrl: string; model: string; apiType?: ApiType; apiKey?: string }): Promise<LegacyStatusView> {
    return this.enqueueWrite(async () => {
      const apiUrl = input.apiUrl.trim();
      const model = input.model.trim();
      if (isRetiredAiModel(model)) throw aiRequestError('该模型已退役，请选择其他模型', 409, 'AI_MODEL_NOT_AVAILABLE');
      const apiType: ApiType = input.apiType ?? 'chat-completions';
      const enabled = input.enabled;
      const inputKey = input.apiKey?.trim() ?? '';

      // 解析本次写入目标（纯读）：已有投影 target 优先；否则复用已存在的 legacy-compat 行（若存在）；
      // 再否则计划创建稳定 legacy compatibility profile（credentialRef='legacy'，衔接 vault v1 双读/bootstrap）。
      // 目标 ID / credentialRef 在写之前完全确定，因此创建也能放进下面同一个事务。
      const target = await this.legacyTarget(this.prisma);
      let targetId: string;
      let credentialRef: string;
      let mustCreate = false;
      if (target) {
        targetId = target.id;
        credentialRef = target.credentialRef;
      } else {
        const existingCompat = await this.prisma.aiProviderProfile.findUnique({ where: { id: LEGACY_COMPAT_PROFILE_ID } });
        targetId = LEGACY_COMPAT_PROFILE_ID;
        if (existingCompat) {
          credentialRef = existingCompat.credentialRef;
        } else {
          credentialRef = LEGACY_CREDENTIAL_REF;
          mustCreate = true;
        }
      }

      // Key 预检必须在任何创建/写入之前：无 Key 保存失败必须零残留（绝不留下半创建 Profile）。
      const previousKey = this.vault.readKey(credentialRef);
      const nextKey = inputKey || previousKey;
      if (!nextKey) throw requestError('首次保存必须输入 API Key', 409);

      const changedKey = !!inputKey && inputKey !== previousKey;
      // 已有行 + Key 真变化 → staged 轮换/晋升；mustCreate → 保持 'legacy' 原合同。
      const staged = !mustCreate && changedKey;
      const stagedRef = staged ? `p-${randomUUID()}` : '';
      // Vault 先写（writeKey 自身原子/幂等，失败时磁盘保持写入前状态）：此阶段失败时 DB 完全未动，
      // 不存在半创建 Profile。
      if (mustCreate) {
        if (changedKey) await this.vault.writeKey(credentialRef, inputKey);
      } else if (staged) {
        await this.vault.writeKey(stagedRef, inputKey);
      }
      try {
        // 首次 Profile 创建 / Profile 更新 / state 指针更新必须在同一个事务内：事务失败 → 新建 Profile
        // 随回滚消失（绝不残留半创建 Profile），随后补偿 Vault。
        await this.prisma.$transaction(async (tx) => {
          if (mustCreate) {
            await tx.aiProviderProfile.create({
              data: {
                id: targetId,
                name: 'Legacy Credentials',
                normalizedName: LEGACY_COMPAT_NORMALIZED_NAME,
                apiUrl,
                apiType,
                credentialRef,
                defaultModel: model || null,
                enabled,
              },
            });
          } else {
            await tx.aiProviderProfile.update({
              where: { id: targetId },
              data: { apiUrl, apiType, defaultModel: model || null, enabled, ...(staged ? { credentialRef: stagedRef } : {}) },
            });
          }
          // 保存结果满足 readiness → 设为 runtime default；否则保留 legacy draft（default=null，指针指向它）。
          const ready = enabled && !!nextKey && !!model;
          await this.upsertState(tx, {
            defaultProfileId: ready ? targetId : null,
            legacyCredentialsProfileId: targetId,
          });
        });
      } catch (error) {
        if (staged) {
          // 轮换事务失败：旧 ref（含 'legacy'）从未被触碰 → 旧组合天然成立；清理 staged secret。
          await this.deleteUnreferencedKey(stagedRef);
        } else if (mustCreate && changedKey) {
          // DB 失败补偿：恢复 Vault 到 previousKey（fail-closed，不产生跨系统半状态）。
          await this.restoreVaultKey(credentialRef, previousKey);
        }
        throw error;
      }
      if (staged) {
        // 提交成功：'legacy' 行 → 退役共享 ref；p-* 行 → 清除被替换旧 secret（均 best-effort）。
        if (credentialRef === LEGACY_CREDENTIAL_REF) await this.retireLegacyCredentialIfUnheld();
        else await this.deleteUnreferencedKey(credentialRef);
      }
      const refreshed = await this.prisma.aiProviderProfile.findUnique({ where: { id: targetId } });
      return this.legacyViewOf(refreshed as AiProviderProfile);
    });
  }

  async legacyDeleteKey(): Promise<LegacyStatusView> {
    return this.enqueueWrite(async () => {
      const state = await this.readState(this.prisma);
      const candidateId = state?.defaultProfileId ?? state?.legacyCredentialsProfileId ?? null;
      if (!candidateId) return emptyLegacyStatus();
      const target = await this.prisma.aiProviderProfile.findUnique({ where: { id: candidateId } });
      if (!target) return emptyLegacyStatus();
      const previousKey = this.vault.readKey(target.credentialRef);
      if (state?.defaultProfileId === target.id) {
        const previousLegacyPointer = state?.legacyCredentialsProfileId ?? null;
        // 同一写锁内：legacyPointer=current → default=null → 删 Key；metadata（URL/model/apiType/defaultModel）全部保留。
        // 先 DB 后 Vault：中间态指针只指向仍有 key 的 Profile；Vault 失败补偿恢复指针（fail-closed）。
        await this.prisma.$transaction(async (tx) => {
          await this.upsertState(tx, { defaultProfileId: null, legacyCredentialsProfileId: target.id });
        });
        try {
          await this.vault.deleteKey(target.credentialRef);
        } catch (error) {
          try {
            await this.prisma.$transaction(async (tx) => {
              await this.upsertState(tx, { defaultProfileId: target.id, legacyCredentialsProfileId: previousLegacyPointer });
            });
          } catch (compensationError) {
            logStructured('ai-profiles-legacy-delete-compensation-failed', { profileId: target.id, message: compensationError instanceof Error ? compensationError.message : String(compensationError) });
          }
          throw error;
        }
      } else {
        await this.vault.deleteKey(target.credentialRef);
      }
      const refreshed = await this.prisma.aiProviderProfile.findUnique({ where: { id: target.id } });
      return this.legacyViewOf(refreshed as AiProviderProfile);
    });
  }

  /**
   * legacy test/models/chat 的临时解析（纯读，绝不调用任何持久写方法、不写 catalog、不改指针）。
   * Key 顺序：请求临时 Key → 当前 legacy 投影 Profile 的 Vault key → 'legacy' ref 兜底（旧单例 bootstrap key）。
   * 兜底门禁（promotion 退役合同）：'legacy' 兜底只服务「从未进入 Profile 系统的旧单例 bootstrap
   * key」。一旦设备上存在 Profile 行且没有任何行引用 'legacy'（= legacy-compat 已晋升为独立
   * p-* ref），'legacy' 中的任何内容都是退役 orphan（极端：提交成功 + 退役清理失败残副本），
   * 绝不兜底——保证删除/轮换后的 Key 不复活。
   * apiType 为 null 时由调用方按请求体显式值 / URL 检测补齐（与旧 resolve 优先级一致）。
   */
  async legacyResolveTemporaryKey(temporaryKey?: string): Promise<{ apiKey: string; apiType: ApiType | null } | null> {
    const trimmed = temporaryKey?.trim();
    if (trimmed) return { apiKey: trimmed, apiType: null };
    const target = await this.legacyTarget(this.prisma);
    if (target) {
      const key = this.vault.readKey(target.credentialRef);
      if (key) return { apiKey: key, apiType: target.apiType as ApiType };
    }
    const refs = await this.prisma.aiProviderProfile.findMany({ select: { credentialRef: true } });
    if (refs.length > 0 && !refs.some((row) => row.credentialRef === LEGACY_CREDENTIAL_REF)) return null;
    const legacyKey = this.vault.readKey(LEGACY_CREDENTIAL_REF);
    if (legacyKey) return { apiKey: legacyKey, apiType: null };
    return null;
  }

  // ---------------------------------------------------------------------------
  // 内部工具
  // ---------------------------------------------------------------------------

  private readState(tx: Prisma.TransactionClient | PrismaClient): Promise<{ defaultProfileId: string | null; legacyCredentialsProfileId: string | null } | null> {
    return tx.aiProviderState.findUnique({
      where: { id: DEVICE_STATE_ID },
      select: { defaultProfileId: true, legacyCredentialsProfileId: true },
    });
  }

  /** undefined = 不修改该指针；null = 显式清空；非空 = 设为该值。device 行不存在时幂等创建（migration seed 的运行时兜底）。 */
  private async upsertState(tx: Prisma.TransactionClient, data: { defaultProfileId?: string | null; legacyCredentialsProfileId?: string | null }): Promise<void> {
    await tx.aiProviderState.upsert({
      where: { id: DEVICE_STATE_ID },
      create: {
        id: DEVICE_STATE_ID,
        defaultProfileId: data.defaultProfileId ?? null,
        legacyCredentialsProfileId: data.legacyCredentialsProfileId ?? null,
      },
      update: {
        ...(data.defaultProfileId !== undefined ? { defaultProfileId: data.defaultProfileId } : {}),
        ...(data.legacyCredentialsProfileId !== undefined ? { legacyCredentialsProfileId: data.legacyCredentialsProfileId } : {}),
      },
    });
  }

  /** Vault 补偿：恢复到 previousKey（空则删除）；补偿自身失败不掩盖原始错误，只记结构化日志。 */
  private async restoreVaultKey(credentialRef: string, previousKey: string): Promise<void> {
    try {
      if (previousKey) await this.vault.writeKey(credentialRef, previousKey);
      else await this.vault.deleteKey(credentialRef);
    } catch (error) {
      logStructured('ai-profiles-vault-compensation-failed', { credentialRef, message: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * best-effort 清除【应已无任何 DB 行引用】的 credentialRef（staged 双故障收口）：
   * - 'legacy' 共享 ref（v1 镜像 / 清除事实 / bootstrap 回落的仲裁位）绝不清除。
   * - 先确认无 Profile 行引用该 ref（纵深防御；credentialRef @unique 下正常路径本应恒为 0 行），
   *   再删除 Vault secret。
   * - 查询或删除自身失败：只记结构化日志——终态最多是【无人引用的 orphan secret】，
   *   不可能经任何 Profile 被 Runtime 使用，正确性不受影响（由后续人工/未来清理回收）。
   */
  private async deleteUnreferencedKey(credentialRef: string): Promise<void> {
    if (!credentialRef || credentialRef === LEGACY_CREDENTIAL_REF) return;
    try {
      const holder = await this.prisma.aiProviderProfile.findFirst({ where: { credentialRef }, select: { id: true } });
      if (holder) return;
      await this.vault.deleteKey(credentialRef);
    } catch (error) {
      logStructured('ai-profiles-vault-orphan-cleanup-failed', { credentialRef, message: errorText(error) });
    }
  }

  /**
   * 退役共享 'legacy' ref（仅在一次成功晋升——行从 'legacy' 切到独立 p-*——之后调用）：
   * - 先确认没有任何 Profile 行仍引用 'legacy'（纵深防御；credentialRef @unique + 刚提交的
   *   切换使正常路径恒为 0 行），再 deleteKey('legacy')。
   * - 真实 Vault 语义下 deleteKey('legacy') = v2 删除 + v1 清除事实（保留 enabled/apiUrl/model/
   *   apiType/learning 元数据），与 legacyDeleteKey 使用同一已验收事务 ⇒ v1 单例与 v2 保持一致，
   *   绝不出现「v1 空而 v2 有 key」的复活态，也不产生第二份活跃 Key。
   * - 失败（含 v1 不可读 fail-closed 拒绝、DB 查询失败）：只记结构化日志（无 Key 材料）。
   *   残副本只可能被 legacyResolveTemporaryKey 的 bootstrap 兜底读取，而该兜底已按
   *   「存在行且无行引用 'legacy'」门禁压制；仅当退役失败之后全部 Profile 行又被删除才存在
   *   理论残口（双次独立故障），已在收口报告中声明。
   */
  private async retireLegacyCredentialIfUnheld(): Promise<void> {
    try {
      const holder = await this.prisma.aiProviderProfile.findFirst({ where: { credentialRef: LEGACY_CREDENTIAL_REF }, select: { id: true } });
      if (holder) return;
      await this.vault.deleteKey(LEGACY_CREDENTIAL_REF);
    } catch (error) {
      logStructured('ai-profiles-legacy-retire-failed', { credentialRef: LEGACY_CREDENTIAL_REF, message: errorText(error) });
    }
  }
}

function toModelView(model: { modelId: string; position: number; available: boolean; firstSeenAt: Date; lastSeenAt: Date }): ModelView {
  return {
    modelId: model.modelId,
    position: model.position,
    available: model.available,
    firstSeenAt: model.firstSeenAt.toISOString(),
    lastSeenAt: model.lastSeenAt.toISOString(),
  };
}

export type { VaultKeyStatusLike };
