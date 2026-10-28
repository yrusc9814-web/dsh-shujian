/**
 * pi-adapter/model-backend.ts — 已解析的 runtime 快照 → Pi provider/model。
 *
 * 安全契约：
 * - 输入是 service 层在请求开始时冻结的 runtime 快照（ProfileRuntimeSnapshot 映射出的
 *   WorkbenchAiRuntimeConfig）；本模块不读文件、不做 DPAPI、不写磁盘、不打印 apiKey。
 *   B-1 Wave 2 起 runtime 配置的唯一事实源是 AiProviderState(device).defaultProfileId
 *   对应的 Profile（经 AiProviderProfileService.resolveRuntimeSnapshot），legacy CredentialStore
 *   不再是 runtime 来源。
 * - 不硬编码任何 model / host / key：provider id 由 apiUrl 的 host 派生，
 *   model id 直接取凭据字段；baseUrl 取自凭据字段并做单一职责规范化——
 *   先忽略 query/fragment、再去掉完整 /chat/completions 后缀（Pi SDK 的
 *   openai-completions 会在 baseUrl 上再拼一次 /chat/completions，见 pi-ai
 *   dist/api/openai-completions.js createClient 与 openai client buildURL），
 *   保证 root / /v1 / 完整 endpoint 三种合法输入最终都只请求一次正确 endpoint；
 *   query/fragment 在 openai SDK 的字符串拼接下无法安全携带到最终 path，Pi wire 明确忽略。
 * - 协议白名单：仅 chat-completions 已在 Spike 中实测；其他协议抛
 *   PiAdapterUnsupportedProtocolError，绝不静默映射。
 */

import { createModels, createProvider, type Model, type MutableModels, type ThinkingLevelMap } from '@earendil-works/pi-ai';
// pi-ai 0.84.4 内置 provider（如 deepseek）使用的同一个懒加载 openai-completions 实现模块。
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
// pi-ai 内置模型目录的可读 API：按 provider 返回该内置目录的模型列表（只读，零网络）。
// MODELS 常量本身未从包根导出，providers/all 是官方聚合入口（exports map: ./providers/*）。
import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { PiAdapterUnsupportedProtocolError } from './types.js';
import type { PiCapabilityContext, WorkbenchAiRuntimeConfig } from './types.js';
import { lookupWorkbenchModelCapability, lookupEvidencedReasoningCapability, registerReasoningCatalogLookup, modelSupportsReasoningFromProvider, providerReasoningLevelsMap, providerDeclaresReasoningDisabled } from '../../ai/model-capabilities.js';
// 推理档位知识库（纯数据，零内部依赖 → 无循环导入）。命中即让 Pi wire 带上 thinking 参数。
import { lookupThinkingLevelMap } from '../reasoning-knowledge-data.js';
import { headOf, stripApiEndpoint } from '../../credentials/endpoint.js';

export type PiModelBackend = {
  models: MutableModels;
  providerId: string;
  model: Model<'openai-completions'>;
  /** 官方动态 key 注入路径：Agent 的 getApiKey 选项（见 agent-core AgentOptions）。 */
  getApiKey: (provider: string) => string;
};

/**
 * 可信 Model 规格来源（§3）：
 * - source 'capability'：model id 命中 Workbench 明确 capability（model-capabilities.ts），
 *   该值是最高优先级真值（如 terra 模型 → contextWindow 256000）。
 * - source 'catalog'：model id 命中 pi-ai 内置目录，contextWindow/maxTokens 是目录真实值，可对外。
 * - source 'unknown'：未命中，contextWindow/maxTokens 为 null —— 任何对外输出（usage 事件）
 *   只能给 null，禁止用内部默认值或估算冒充。
 *
 * 优先级（§3）：Workbench 明确 capability > Provider 返回的可信 exact metadata。
 * 禁止用 Pi 的 fuzzy 匹配结果当 Context Window 真值。
 */
export type ModelSpec = {
  contextWindow: number | null;
  maxTokens: number | null;
  source: 'capability' | 'catalog' | 'unknown';
};

/**
 * 内置目录只读缓存：id → 规格。只取第一个命中的 provider（内置目录间存在同 id 多 provider
 * 交叉（同一模型 id 同时出现在多个 provider 目录），任选其一数值一致则无歧义；
 * 数值不一致时取首个即可，因为本缓存只为"可信规格"服务，不做跨目录权威裁决）。
 * 懒加载：首次 lookup 时构建；目录读取失败退化为空 Map（即全部 unknown）。
 */
let modelCatalogCache: Map<string, { contextWindow: number; maxTokens: number; reasoning: boolean; thinkingLevelMap?: ThinkingLevelMap }> | undefined;
function loadModelCatalogCache(): Map<string, { contextWindow: number; maxTokens: number; reasoning: boolean; thinkingLevelMap?: ThinkingLevelMap }> {
  if (modelCatalogCache) return modelCatalogCache;
  const cache = new Map<string, { contextWindow: number; maxTokens: number; reasoning: boolean; thinkingLevelMap?: ThinkingLevelMap }>();
  try {
    for (const provider of getBuiltinProviders()) {
      for (const model of getBuiltinModels(provider)) {
        if (model.id && typeof model.contextWindow === 'number' && typeof model.maxTokens === 'number' && !cache.has(model.id)) {
          cache.set(model.id, {
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
            reasoning: model.reasoning === true,
            ...(model.thinkingLevelMap !== undefined ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
          });
        }
      }
    }
  } catch {
    // 目录读取失败 → 全部视为 unknown（宁可保守，不用估算冒充）。
  }
  modelCatalogCache = cache;
  return cache;
}

/**
 * 目录查表注入：让 ai/model-capabilities 的 resolveReasoningCapability 能读取 pi-ai 内置目录的
 * thinkingLevelMap，而 model-capabilities 无需依赖 pi-adapter（保持单向依赖）。
 * 返回：命中且有 map → map 对象；命中但 map 缺失 → undefined（由 workbench 侧决定 fail-closed）；
 * 未命中 → undefined。非推理模型由调用方 reasoning 标志判定，这里只提供 map。
 */
registerReasoningCatalogLookup((modelId: string) => {
  const entry = loadModelCatalogCache().get(modelId);
  return entry?.thinkingLevelMap;
});

/**
 * 按 model id 查可信 ModelSpec。
 *
 * 优先级（§3）：
 *   1. Workbench 明确 capability（model-capabilities.ts）—— 最高优先级，覆盖一切。
 *   2. pi-ai 内置目录 catalog 命中。
 *   3. 均未命中 → unknown，contextWindow/maxTokens 为 null。
 *
 * 禁止用 Pi 的 fuzzy 匹配结果当 Context Window 真值。
 */
export function lookupModelSpec(modelId: string): ModelSpec {
  // 1. Workbench 明确 capability 优先
  const wb = lookupWorkbenchModelCapability(modelId);
  if (wb) {
    return {
      contextWindow: wb.contextWindowTokens,
      maxTokens: wb.maxTokens ?? null,
      source: 'capability',
    };
  }

  // 2. Pi 内置目录
  const entry = loadModelCatalogCache().get(modelId);
  if (entry) return { contextWindow: entry.contextWindow, maxTokens: entry.maxTokens, source: 'catalog' };

  // 3. 未知
  return { contextWindow: null, maxTokens: null, source: 'unknown' };
}

/**
 * 按 model id 查可信 reasoning 能力。
 *
 * 优先级（与 §3 同构，保持一致性）：
 *   1. Workbench 明确 capability（model-capabilities.ts 的 reasoning 字段）—— 最高优先级。
 *   2. pi-ai 内置目录 catalog 的 reasoning 字段。
 *   3. 均未命中 → false（未知模型不声明 reasoning 能力，绝不虚构）。
 *
 * 目的：Pi model 的 reasoning 声明与模型真实能力一致 —— 声明为 true 的模型走 Pi 的
 * thinking 参数接线（thinkingLevel 透传），声明为 false 的模型（未知/非 reasoner）保持
 * 现状不上 thinking 参数。注意：这里只影响"wire 请求是否可带 thinking"，绝不伪造
 * reasoning 内容 —— thinking_delta 只在 provider 真实返回时产生。
 */
export type ModelReasoningCapability = {
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
};

export function lookupModelReasoningCapability(modelId: string, profileId?: string | null): ModelReasoningCapability {
  const scope = profileId ?? undefined;
  // 1. Provider 声明能力（`/models` 的 reasoning_effort_support_list / enable_reason）。
  //    比任何本地知识或目录都权威：Provider 说支持哪些档位，就是哪些。
  //    reasoning 标志同步置 true —— 否则 Pi 不会走 thinking 参数接线，声明的档位等于白声明。
  //
  //    bare flag（enable_reason=true 但无档位列表）**不得压掉**下层注册表的完整 map：
  //    Provider 只说「这个模型会推理」，没说「只支持哪几档」。此时若返回一个空/最小 map，
  //    Pi 的 getSupportedThinkingLevels 会把 max/xhigh 判为不支持，clampThinkingLevel 便把
  //    用户显式选择的 max 降级成 high（silent downgrade）。因此 bare flag 只回答
  //    `reasoning: true`，档位 map 继续由注册表/目录/知识库提供。
  if (modelSupportsReasoningFromProvider(modelId, scope)) {
    const providerMap = providerReasoningLevelsMap(modelId, scope);
    if (providerMap !== undefined) return { reasoning: true, thinkingLevelMap: providerMap };
    const evidence = lookupEvidencedReasoningCapability(modelId);
    if (evidence) return { reasoning: true, thinkingLevelMap: evidence.wireMapping };
    const catalog = loadModelCatalogCache().get(modelId);
    if (catalog?.thinkingLevelMap !== undefined) return { reasoning: true, thinkingLevelMap: catalog.thinkingLevelMap };
    const knowledgeFromFlag = lookupThinkingLevelMap(modelId);
    if (knowledgeFromFlag !== undefined) return { reasoning: true, thinkingLevelMap: knowledgeFromFlag as ThinkingLevelMap };
    return { reasoning: true };
  }
  // 2. Provider 显式禁用推理（enable_reason=false）→ 尊重 Provider 声明，绝不用本地知识放大能力。
  if (providerDeclaresReasoningDisabled(modelId, scope)) return { reasoning: false };
  // 3. Official Registry（仅**有证据**条目；BLOCKED 条目透明，交下层证据源）。
  //    命中即视为真实 reasoner：既声明 reasoning:true（Pi 据此走 thinking 参数接线），
  //    也提供 thinkingLevelMap（Pi 用它把档位映射为 provider wire 参数）。
  //    注意：thinking 内容仍只来自 provider 真实返回，此处只影响 wire 是否可带 thinking。
  const official = lookupEvidencedReasoningCapability(modelId);
  if (official) return { reasoning: true, thinkingLevelMap: official.wireMapping };
  // 4. Pi 内置目录（与 resolveReasoningCapability 的顺序保持一致：目录先于知识库）。
  const entry = loadModelCatalogCache().get(modelId);
  if (entry) return { reasoning: entry.reasoning, thinkingLevelMap: entry.thinkingLevelMap };
  // 5. 推理档位知识库（移植自参考插件；见 ai-assistant/reasoning-knowledge-data.ts）。
  const knowledgeMap = lookupThinkingLevelMap(modelId);
  if (knowledgeMap !== undefined) {
    return { reasoning: true, thinkingLevelMap: knowledgeMap as ThinkingLevelMap };
  }
  // 6. 未知
  return { reasoning: false };
}

/** host → 合法 provider id（小写字母数字与连字符）。 */
export function deriveProviderId(apiUrl: string): string {
  try {
    const host = new URL(apiUrl).hostname.replace(/^www\./, '');
    const sanitized = host.replace(/[^a-zA-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
    return sanitized.length > 0 ? sanitized : 'workbench';
  } catch {
    return 'workbench';
  }
}

/**
 * 把用户填写的凭据 URL（root base / /v1 base / 完整 /chat/completions endpoint）归一化为
 * Pi SDK 需要的 baseUrl。
 *
 * 为什么必须归一化：
 * - Pi 的 openai-completions wire 会用 model.baseUrl 构造 OpenAI client，并在其上再追加
 *   '/chat/completions'（openai client buildURL：baseURL + '/chat/completions'）。
 * - 项目凭据允许直接保存完整 endpoint（如 https://host/v1/chat/completions）。若把它原样
 *   写入 baseUrl，Pi 会请求 https://host/v1/chat/completions/chat/completions（重复拼接）。
 *
 * 为什么 baseUrl 必须不含 query/fragment：
 * - openai client buildURL 是纯字符串拼接（baseURL + path，见 node_modules/openai/client.js）。
 *   baseURL 上若残留 '?…' 或 '#…'，追加的 '/chat/completions' 会被拼进 query/fragment 段：
 *   https://host/v1?x=1 会请求到 https://host/v1?x=1/chat/completions（pathname 恒为 /v1，
 *   即请求错误 endpoint），fragment 变体更会让追加 path 整体被丢弃。SDK 无法把 baseURL 的
 *   query/fragment 安全搬运到最终请求 path → Pi wire 明确忽略 query/fragment（不会带进任何
 *   一次请求）。这与非 Pi 路径不同：joinApiEndpoint（ai/client.ts / credentials / learning）
 *   把 query/fragment 保留在完整 endpoint 尾部由 fetch 直接发出，那里语义不受影响。
 * - 本函数只用于 Pi model.baseUrl 的 wire 侧推导，绝不改写 config.url / 已保存值 / 展示值。
 *
 * 策略：
 * - 先按 origin+pathname 语义去掉 query/fragment（headOf），再对 pathname 做已存在完整
 *   '/chat/completions'（大小写不敏感）的去重剥离 —— 三种合法输入（root / /v1 / 完整
 *   endpoint）最终都只请求一次正确 /chat/completions，完整 endpoint 输入不重复拼接。
 * - pathname 不含完整 endpoint（root、/v1、任意非 OpenAI-compatible 自定义 path）时原样返回：
 *   Pi SDK 会在 wire 上自行追加一次，自定义前缀绝不被改写。
 */
export function piChatCompletionsBaseUrl(apiUrl: string): string {
  return stripApiEndpoint(headOf(apiUrl), '/chat/completions');
}

/**
 * 动态构建 Pi registry + model。
 *
 * 规格优先级（§3）：
 * - Workbench capability 命中：contextWindow/maxTokens 用 Workbench 真值（可对外报告）。
 * - catalog 命中：contextWindow/maxTokens 用目录可信值（可对外报告）。
 * - catalog 未命中：回落到内部默认 128000/16384。**这些默认值仅用于 Pi 自己的本地截断启发**
 *   （不进 wire 请求），对外 usage 事件只认 ModelSpec（lookupModelSpec 的 source==='capability' 或 'catalog'），
 *   否则一律 null —— 128000/16384 这类数字绝不进 usage 事件。
 *
 * `capability`：能力上下文（Profile 身份 + 图片能力声明），**独立参数而不是** config 字段 ——
 * provider declaration 缓存按 profileId+modelId 建键，缺省 profileId 时查询 fail-closed。
 */
export function buildPiModelBackend(config: WorkbenchAiRuntimeConfig, capability?: PiCapabilityContext): PiModelBackend {
  if (config.protocol !== 'chat-completions') throw new PiAdapterUnsupportedProtocolError(config.protocol);

  const providerId = deriveProviderId(config.url);
  // wire 侧 baseUrl：只做本地规范化（见 piChatCompletionsBaseUrl），不改动 config.url。
  const baseUrl = piChatCompletionsBaseUrl(config.url);
  const spec = lookupModelSpec(config.model);
  const frozen = capability?.reasoningCapability;
  const reasoning = frozen
    ? { reasoning: frozen.reasoning, thinkingLevelMap: { ...frozen.wireMapping } }
    : lookupModelReasoningCapability(config.model, capability?.profileId);
  const model: Model<'openai-completions'> = {
    id: config.model,
    name: config.model,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    // reasoning 能力与模型真实能力一致：已知 reasoner 模型声明 true（Pi 据此走 thinking 参数接线），
    // 未知/非 reasoner 保持 false（不上 thinking 参数，绝不虚构能力）。thinking 内容仍只来自 provider。
    reasoning: reasoning.reasoning,
    // catalog 有可信 thinkingLevelMap 时带上（Pi 用它在 thinkingLevel 非 off 时映射 wire 参数）。
    ...(reasoning.thinkingLevelMap !== undefined ? { thinkingLevelMap: reasoning.thinkingLevelMap } : {}),
    input: capability?.supportsImageInput ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // catalog 命中 → 可信值；未命中 → 仅作 Pi 内部 clamp 启发的默认值（不得对外报告）。
    contextWindow: spec.contextWindow ?? 128000,
    maxTokens: spec.maxTokens ?? 16384,
  };

  const models = createModels();
  models.setProvider(
    createProvider({
      id: providerId,
      name: providerId,
      baseUrl,
      models: [model],
      api: openAICompletionsApi(),
      auth: {
        apiKey: {
          name: 'workbench-credential',
          // auth hook：显式 options.apiKey 经 applyAuth 会落到这里；内存闭包，永不落盘。
          resolve: async ({ credential }) => {
            const key = credential?.key ?? config.apiKey;
            if (!key) return undefined;
            return { auth: { apiKey: key } };
          },
        },
      },
    }),
  );

  return { models, providerId, model, getApiKey: () => config.apiKey };
}
