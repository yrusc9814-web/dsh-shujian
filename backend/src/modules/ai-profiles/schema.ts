import { z } from 'zod';
import { resolveReasoningCapability } from '../ai/model-capabilities.js';

/**
 * Phase B-1 Wave 1 — Profile Domain 公共 schema（唯一 ownership：ai-profiles 模块）。
 *
 * 职责：
 * - 新 Profile API 的全部请求体校验（zod strict：未知字段一律拒绝）。
 * - defaultModel 统一规范化函数（undefined=PATCH 不改；null/blank=>null；非空 trim）。
 * - 公开响应类型：只含 hasKey/keyTail，绝不含完整 key / credentialRef。
 * - catalogState 固定推导（只由 catalogFetchedAt/catalogStale 决定）。
 */

export type ApiType = 'chat-completions' | 'responses';

export const profileCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    apiUrl: z.string().url().max(500),
    apiType: z.enum(['chat-completions', 'responses']),
    defaultModel: z.string().trim().max(160).nullable().optional(),
    enabled: z.boolean().optional(),
    /**
     * B-1 收口（保存原子性）：可选 API Key —— 与 Profile 创建在同一个受控写操作内落库
     * （Vault 先写、DB 后写、DB 失败自动补偿删除刚写入的 Key）。
     * 前端保存编排在提交前已完成 generation-test 真实生成验证；本字段让「验证通过后的正式提交」
     * 不再分解成 POST + PUT key 两个可能中途失败的步骤，从根上杜绝「创建成功但 Key 失败」的半成品。
     * 未传 = 保持既有草稿语义（不写 Vault）。
     */
    apiKey: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

export const profilePatchSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    apiUrl: z.string().url().max(500).optional(),
    apiType: z.enum(['chat-completions', 'responses']).optional(),
    defaultModel: z.string().trim().max(160).nullable().optional(),
    enabled: z.boolean().optional(),
    /**
     * B-1 收口（保存原子性 + 双故障边界收口）：可选 API Key —— 新 Key 先写入尚未被任何
     * DB 行引用的 staged credentialRef，DB 事务原子提交「字段更新 + credentialRef 切换」；
     * 事务失败则 Profile 继续引用旧 Key（即使 staged secret 清理也失败，只留下无人引用的
     * orphan，绝不形成「旧字段 + 新 Key」混合态）；成功后旧 secret 同样 best-effort 清理。
     * legacy-compat（credentialRef='legacy'）首次被用户改 Key 时同样晋升为独立 p-* ref，
     * 提交后 'legacy'/v1 按已验收清除事务退役；事务失败则一切未动。
     * 未传 = 本次不修改 Key（legacy-compat 也不晋升）。
     */
    apiKey: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

export const profileKeyPutSchema = z.object({ apiKey: z.string().trim().min(1).max(2000) }).strict();

export const defaultPutSchema = z.object({ profileId: z.string().trim().min(1) }).strict();

/** refresh 请求体必须严格为空对象；出现 apiUrl/apiKey/credentialRef 等任何字段直接 400，不调用上游。 */
export const modelsRefreshSchema = z.object({}).strict();

/**
 * B-1「测试连接」请求（统一 endpoint，覆盖三个场景）：
 * - 场景 A（未保存配置）：仅 apiUrl + apiKey（apiType 缺省 chat-completions，与 legacy 同口径）。
 * - 场景 B（已有 Profile）：仅 profileId（URL/type/Vault key 全部用已保存值）。
 * - 场景 C（已有 Profile + 临时编辑 override）：profileId + 任意 apiUrl/apiType/apiKey 子集。
 * override 只在本次请求内存中生效，绝不持久化（测试与保存严格分离，见 service.testConnection）。
 * 表单友好：apiUrl/apiKey 为空白字符串视为「未提供 override」（= 使用已保存值），与省略字段同语义。
 */
const blankToUndefined = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (typeof value === 'string' && !value.trim() ? undefined : value), schema.optional());

export const connectionTestSchema = z
  .object({
    profileId: z.string().trim().min(1).optional(),
    apiUrl: blankToUndefined(z.string().url().max(500)),
    apiType: z.enum(['chat-completions', 'responses']).optional(),
    apiKey: blankToUndefined(z.string().trim().max(2000)),
  })
  .strict();

/**
 * B-1「编辑中临时模型预览」请求：与 connection-test 完全同一解析合同
 * （未保存 apiUrl+apiKey / profileId / profileId+override 子集），复用同一 schema 实例。
 * 语义差异在 service：preview 纯读返回 { models:[{modelId}] }，绝不写任何持久状态。
 */
export const modelsPreviewSchema = connectionTestSchema;

/**
 * B-1「保存前深验证」请求：与 connection-test 同一解析合同 + 必填 model。
 * 用当前编辑态（含 override / profileId+saved Key）做真实 1-token 生成探测，
 * 验证 apiType wire + 具体模型可生成——这是 /models connection-test 明确不能证明的部分。
 */
export const generationTestSchema = z
  .object({
    profileId: z.string().trim().min(1).optional(),
    apiUrl: blankToUndefined(z.string().url().max(500)),
    apiType: z.enum(['chat-completions', 'responses']).optional(),
    apiKey: blankToUndefined(z.string().trim().max(2000)),
    model: z.string().trim().min(1).max(160),
  })
  .strict();

export type ProfileCreateInput = z.infer<typeof profileCreateSchema>;
export type ProfilePatchInput = z.infer<typeof profilePatchSchema>;
export type DefaultPutInput = z.infer<typeof defaultPutSchema>;
export type ConnectionTestInput = z.infer<typeof connectionTestSchema>;
export type GenerationTestInput = z.infer<typeof generationTestSchema>;

/**
 * defaultModel 统一规范化（合同第四节，所有 Profile 写路径共用）：
 * - undefined → { defined: false }（PATCH 语义：不修改）
 * - null / '' / 纯空白 → { defined: true, value: null }
 * - 非空字符串 → { defined: true, value: trim 后的值 }
 */
export function normalizeDefaultModelInput(value: string | null | undefined): { defined: boolean; value: string | null } {
  if (value === undefined) return { defined: false, value: null };
  const trimmed = value === null ? '' : value.trim();
  return { defined: true, value: trimmed ? trimmed : null };
}

/** 草稿（非 default）Profile 的 defaultModel 允许 null；default Profile 必须非空（由 service 保证）。 */
export function isBlankDefaultModel(value: string | null | undefined): boolean {
  return !(value && value.trim());
}

export type CatalogState = 'never-fetched' | 'failed' | 'stale' | 'fresh';

/**
 * catalogState 固定推导：只由 catalogFetchedAt / catalogStale 决定，禁止由模型数量/defaultModel/availability 替代。
 * - never-fetched：catalogFetchedAt==null 且 catalogStale==false（从未尝试同步）。
 * - failed：catalogFetchedAt==null 且 catalogStale==true（第一次同步就失败——refresh 失败路径只置
 *   catalogStale 不写 catalogFetchedAt，因此无需新增持久字段即可持久区分「从未同步」与「首次失败」）。
 * - stale：曾有成功目录（catalogFetchedAt 非空）但最近一次 refresh 失败。
 * - fresh：最近一次 refresh 成功。
 */
export function deriveCatalogState(catalogFetchedAt: Date | string | null, catalogStale: boolean): CatalogState {
  if (!catalogFetchedAt) return catalogStale ? 'failed' : 'never-fetched';
  return catalogStale ? 'stale' : 'fresh';
}

/** 公开 Profile 响应：绝不包含 credentialRef / 完整 key。 */
export type ProfileView = {
  id: string;
  name: string;
  apiUrl: string;
  apiType: ApiType;
  defaultModel: string | null;
  enabled: boolean;
  hasKey: boolean;
  keyTail: string;
  catalogFetchedAt: string | null;
  catalogStale: boolean;
  catalogState: CatalogState;
  createdAt: string;
  updatedAt: string;
};

/** 公开模型目录条目：只表达发现/availability，不含任何 capability/contextWindow/reasoning/maxTokens。 */
export type ModelView = {
  modelId: string;
  position: number;
  available: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
};

/** runtime 请求级快照：请求开始时冻结，在途请求不随后续 default 切换变化。 */
export type RuntimeSnapshot = {
  profileId: string;
  apiUrl: string;
  apiKey: string;
  apiType: ApiType;
  model: string;
};

/** legacy /v1/credentials 兼容投影形状（与旧 CredentialStatus 同构；不含 learning，Wave 2 接线时由 adapter 合并）。 */
export type LegacyStatusView = {
  enabled: boolean;
  apiUrl: string;
  model: string;
  apiType: ApiType;
  hasKey: boolean;
  keyTail: string;
};

/** legacy 未配置响应形状（与旧 store.status() 空态逐字段一致）。 */
export function emptyLegacyStatus(): LegacyStatusView {
  return { enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' };
}

/**
 * MAJOR-2（B-1 Gate）：legacy → Profile 一次性兼容迁移的输入快照。
 * 只承载【非敏感】元数据（URL / model / apiType / enabled），由调用方从旧 v1 凭据记录读取；
 * 完整 Key 绝不进入本形状 —— 迁移只复用服务端已有 credentialRef。
 */
export type LegacyCredentialsSnapshot = { apiUrl: string; model: string; apiType: ApiType; enabled: boolean };

export type LegacyMigrationStatus = 'migrated' | 'already-migrated' | 'skipped';
export type LegacyMigrationSkipReason = 'no-legacy-url' | 'no-legacy-key';

export type LegacyMigrationResult = {
  status: LegacyMigrationStatus;
  /** migrated / already-migrated 时为可管理 Profile id；skipped 时为 null。 */
  profileId: string | null;
  reason?: LegacyMigrationSkipReason;
};

export function requestError(message: string, statusCode: number): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

// ---------------------------------------------------------------------------
// Phase B-2：推理档位来源元数据（共享类型；随 Assistant 产品层移除后仅剩来源枚举）
// ---------------------------------------------------------------------------

/**
 * thinkingLevel 的**独立来源元数据**（与档位值同生，绝不进通用 AiConfig）：
 * 它区分「用户显式选择」与「服务端按 capability/defaultLevel 解析出的默认档」，让发送路径
 * 只在真正显选时发送原生推理参数（例：MiMo 默认 low 不得被伪装成用户显选而强制上 wire）。
 */
export type ThinkingLevelSource = 'explicit' | 'provider-default' | 'unspecified';

/** 协议类型的运行时显式解析：数据库历史值非法时返回 null（禁止仅用 TypeScript cast 蒙混）。 */
export function parseApiType(value: unknown): ApiType | null {
  return value === 'chat-completions' || value === 'responses' ? value : null;
}

// ---------------------------------------------------------------------------
// 推理档位（thinking level）：跨模块类型再导出 + 运行时解析（唯一入口在 ai/model-capabilities）
// ---------------------------------------------------------------------------

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 数据库历史值 → 合法档位（非法/空 → null，禁止 cast 蒙混）。 */
export function parseThinkingLevel(value: unknown): ThinkingLevel | null {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value) ? (value as ThinkingLevel) : null;
}

/**
 * 某模型显式声明的可支持推理档位（唯一事实源 = ai/model-capabilities 的显式 thinkingLevelMap）。
 * 未知 / 非推理 / 无显式 map → [off]（fail-closed）；绝不按模型名猜测、绝不凭空增加档位。
 * `profileId`：Provider declaration 以 profileId+modelId 建键；缺省 = 无作用域（fail-closed，
 * 只回落到注册表/目录/知识库，绝不跨 Profile 串用声明能力）。
 */
export function resolveThinkingLevelsForModel(modelId: string, profileId?: string): ThinkingLevel[] {
  return resolveReasoningCapability(modelId, profileId).supported;
}

/**
 * 把「请求档位」规范化为该模型显式支持集合内的确定档位（永不抛错、永不「就高」）：
 * 未提供 / 非法 / 不支持 → 规范到 supported 内最近的低档位（通常 off），绝不静默提升强度。
 * 例外：有证据的注册表条目且厂商文档**未记录默认档**（defaultLevel=null）时，
 * 未提供档位 → 返回 undefined（unspecified）：调用方不得发送任何推理参数（交给 provider 默认），
 * 也绝不注入一个猜出来的默认档。
 * `profileId` 必须由调用方传入（Provider 声明是最高优先级证据源；缺省会静默降级到本地注册表）。
 */
export function resolveThinkingLevelForModel(modelId: string, request?: unknown, profileId?: string): ThinkingLevel | undefined {
  return resolveReasoningCapability(modelId, profileId).resolve(request);
}

/**
 * 请求档位是否被该模型显式支持（后端严格准入）：
 * - undefined / null（未提供，例如旧前端）→ 视为未指定，allow（由服务端解析为确定档位）；
 * - 合法且 ∈ 显式支持集合 → allow；
 * - 其余（非法枚举 / 不支持的档位）→ 拒绝（绝不静默降级，revision 不变）。
 * `profileId` 必须由调用方传入；缺省时按无作用域判定（只认本地证据源）。
 */
export function isThinkingSupportedForModel(modelId: string, request?: unknown, profileId?: string): boolean {
  if (request === undefined || request === null) return true;
  return resolveReasoningCapability(modelId, profileId).isSupported(request);
}

/** 带稳定业务 code 的错误（JSON error envelope 的 aiCode 字段；message 绝不包含 secret）。 */
export function aiRequestError(message: string, statusCode: number, code: string): Error & { statusCode: number; aiCode: string } {
  const error = new Error(message) as Error & { statusCode: number; aiCode: string };
  error.statusCode = statusCode;
  error.aiCode = code;
  return error;
}
