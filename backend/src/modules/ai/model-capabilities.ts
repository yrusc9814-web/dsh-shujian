/**
 * ai/model-capabilities.ts — Workbench 端 Model Capability SoT（唯一事实源）。
 *
 * 优先级（§3）：
 *   1. Workbench 明确 capability（本文件）—— 最高优先级，覆盖一切。
 *   2. Provider 返回的可信 exact metadata（Pi 内置目录 catalog 命中）。
 *   3. 其他工作台可信 metadata。
 *
 * 禁止行为：
 *   - 禁止用 Pi 的 fuzzy 匹配结果当 Context Window 真值。
 *   - 未知模型不得返回伪造窗口值（必须返回 null）。
 *
 * 结构设计为 Record<string, ModelCapability>，方便将来新增模型。
 */

// 推理档位知识库（纯数据 + 纯匹配，零内部依赖 → 无循环导入）。
// 移植自参考插件 deepseek-reasoning-slider-plugin，见 ai-assistant/reasoning-knowledge-data.ts。
import { lookupThinkingLevelMap } from '../ai-assistant/reasoning-knowledge-data.js';
export type ReasoningControlMode = 'effort' | 'toggle';

export type OfficialReasoningCapability = {
  canonicalModelId: string;
  aliases: readonly string[];
  /** 别名通配模式（`*` 匹配任意字符；锚定）。用于覆盖带日期/后缀的 provider 实际 id。 */
  patterns: readonly string[];
  displayName: string;
  controlMode: ReasoningControlMode;
  supportedLevels: ThinkingLevel[];
  /**
   * 厂商文档记录的默认档；`null` = **官方未记录默认档**（unspecified）。
   * 语义：用户未主动选择时**不发送**任何推理参数（使用 provider 默认），
   * 绝不擅自挑一个档位当默认（例如 gpt-6-astra 官方页未记录默认档 → null）。
   */
  defaultLevel: ThinkingLevel | null;
  allowOff: boolean;
  wireMapping: ThinkingLevelMap;
  source: string;
  verifiedAt: string;
  /**
   * 证据状态：
   * - 'declared'：有可追溯证据（Provider /models 实时声明 / 官方资料 / pi-ai 目录 / 参考插件 knowledge）
   *   → 注册表条目**生效**，参与解析。
   * - 'blocked'：暂无可复核证据。条目**只用于报告 BLOCKED**，
   *   解析时必须**透明**（跳过），让下层证据源（Provider / 目录 / knowledge）继续回答；
   *   否则 off-only 占位会抢在 pi-ai 目录之前，把本可由目录提供档位的模型压成「只有最低」。
   */
  evidence: 'declared' | 'blocked';
};
export type ModelCapability = {
  /** 模型上下文窗口（token 数）。 */
  contextWindowTokens: number;
  /** 最大输出 token（可选，用于预算计算）。 */
  maxTokens?: number;
  /**
   * 模型是否支持 reasoning（thinking 输出）。缺省=未知/不支持（保守，绝不虚构）。
   * 该字段用于让 Pi model 的 reasoning 能力声明与模型真实能力一致
   * （见 pi-adapter/model-backend.ts lookupModelReasoningCapability）。
   */
  reasoning?: boolean;
  /**
   * Workbench 侧对 Pi thinking level → provider 参数值的映射（与 pi-ai 内置目录
   * thinkingLevelMap 同构）。仅当 Workbench 明确声明时使用；未声明则回落到目录。
   * 作用与 reasoning 相同：只影响 wire 参数接线，绝不伪造 thinking 内容。
   */
  thinkingLevelMap?: Record<string, string | null>;
};

// ---------------------------------------------------------------------------
// 推理档位（thinking level）显式解析 —— 唯一事实源 = 显式 thinkingLevelMap
// ---------------------------------------------------------------------------

/**
 * 工作台内部推理档位（与 pi-ai ModelThinkingLevel 同构）。
 * off = 最低档：**只表示不主动升高推理强度**（Pi 会发送 thinkingLevelMap.off 的值，
 *       通常是 'none'），**不保证上游真正关闭思考**——实测反代在 effort:"none" 下仍返回 reasoning。
 *       其余为真实推理强度。
 * 注意：这些档位只可能来自下方 SUPPORTED_THINKING_LEVELS 的派生结果，
 * 绝不按模型名猜测，也绝不凭空增加 high/xhigh/max。
 */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Provider 对某档位映射出的 wire 值（string=可发送，null=显式不支持，undefined=使用 provider 默认）。 */
export type ThinkingLevelMap = Partial<Record<ThinkingLevel, string | null>>;

export const THINKING_OFF: ThinkingLevel = 'off';
const OFF_ONLY_MAP: ThinkingLevelMap = { off: 'off', minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
const EFFORT_MAP: ThinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };
const ALL_THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 本轮核验日期（所有条目同批核验；来源见各条 source）。 */
const REGISTRY_VERIFIED_AT = '2026-09-30';

/** 厂商文档默认档（未记录 → null = unspecified；绝不回落到「最低档」冒充默认）。 */
type RegistryEntryInput = {
  id: string;
  displayName: string;
  map: ThinkingLevelMap;
  source: string;
  controlMode?: ReasoningControlMode;
  aliases?: readonly string[];
  patterns?: readonly string[];
  /** 厂商文档记录的默认档；缺省 = 官方未记录 → null（unspecified，未选择时不发送）。 */
  vendorDefault?: ThinkingLevel | null;
};

const entry = (input: RegistryEntryInput): OfficialReasoningCapability => {
  const supported = supportedThinkingLevelsForMap(input.map);
  const vendorDefault = input.vendorDefault && supported.includes(input.vendorDefault) ? input.vendorDefault : undefined;
  return {
    canonicalModelId: input.id,
    aliases: input.aliases ?? [],
    patterns: input.patterns ?? [],
    displayName: input.displayName,
    controlMode: input.controlMode ?? 'effort',
    supportedLevels: supported,
    defaultLevel: vendorDefault ?? null,
    allowOff: supported.includes('off'),
    wireMapping: input.map,
    source: input.source,
    verifiedAt: REGISTRY_VERIFIED_AT,
    evidence: 'declared',
  };
};

/**
 * BLOCKED：无可靠证据（缺什么写在 reason 里）。该条目只用于报告，不参与解析。
 * 当前注册表无 BLOCKED 条目；保留该机制，供未来「官方未查明」的模型显式标注缺失证据
 * （宁可 BLOCKED，也绝不把无证据模型压成 off-only 或伪造档位）。
 */
const blocked = (id: string, displayName: string, reason: string, aliases: readonly string[] = []): OfficialReasoningCapability => ({
  canonicalModelId: id, aliases, patterns: [], displayName, controlMode: 'effort', supportedLevels: ['off'], defaultLevel: 'off', allowOff: true,
  wireMapping: OFF_ONLY_MAP, source: `BLOCKED: ${reason}`, verifiedAt: REGISTRY_VERIFIED_AT, evidence: 'blocked',
});

/** low/medium/high（Step 三档；Chat Completions 的 reasoning_effort 三档模型）。 */
const EFFORT_LMH: ThinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };
/** low/medium/high/xhigh（xAI Grok 4.7）。 */
const EFFORT_LMHX: ThinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null };
/** low/medium/high/xhigh/max（OpenAI GPT-6 / Anthropic Claude 5.x，不允许关闭）。 */
const EFFORT_FIVE: ThinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
/** none(关闭)/low/medium/high/xhigh/max（OpenAI GPT-6 Sol & Luna：none 关闭推理）。 */
const EFFORT_FIVE_WITH_OFF: ThinkingLevelMap = { off: 'none', minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
/** low/high/max（Z.ai GLM-5.3 系、Moonshot Kimi K3：强制思考，无 off）。 */
const EFFORT_LHM_ONLY: ThinkingLevelMap = { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' };
/** none/low/high/max（DeepSeek 思考模式：none 关闭思考；官方把 minimal→low、medium/xhigh→high）。 */
const DEEPSEEK_LHM: ThinkingLevelMap = { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' };
/** MiMo-V2.6 系：只有「关闭 / 开启」两态（reasoning.effort=none 关闭，其余取值开启且强度不区分）。 */
const MIMO_TOGGLE: ThinkingLevelMap = { off: 'none', minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: null };
export const OFFICIAL_REASONING_CAPABILITIES: readonly OfficialReasoningCapability[] = [
  entry({
    id: 'gpt-6-astra', displayName: 'GPT-6 Astra', map: EFFORT_FIVE,
    source: 'OpenAI 官方模型页（developers.openai.com/api/docs/models/gpt-6-astra）：reasoning.effort 支持 low/medium/high/xhigh/max；Reasoning 指南明确 GPT-6 Astra 不支持 none（返回 400）。**官方页未记录默认档 → unspecified（defaultLevel=null）：未选择时不发送任何推理参数，使用 provider 默认；用户显式选择后才发送对应档位。**',
  }),
  entry({
    id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', map: EFFORT_FIVE, vendorDefault: 'medium',
    source: 'OpenAI 官方模型页（/api/docs/models/gpt-6.1-sol）：reasoning.effort 支持 low/medium（默认）/high/xhigh/max；none 与 minimal 不支持。',
  }),
  entry({
    id: 'gpt-6-luna', displayName: 'GPT-6 Luna', map: EFFORT_FIVE_WITH_OFF, vendorDefault: 'medium',
    source: 'OpenAI 官方模型页（/api/docs/models/gpt-6-luna）：reasoning.effort 支持 none/low/medium（默认）/high/xhigh/max。',
  }),
  entry({
    id: 'gpt-6-sol', displayName: 'GPT-6 Sol', map: EFFORT_FIVE_WITH_OFF, vendorDefault: 'medium',
    source: 'OpenAI 官方模型页（/api/docs/models/gpt-6-sol，GPT-6.1 Sol 的上一代）：reasoning.effort 支持 none/low/medium（默认）/high/xhigh/max。',
  }),
  entry({
    id: 'claude-fable-5-1', displayName: 'Claude Fable 5.1', map: EFFORT_FIVE, vendorDefault: 'high',
    aliases: ['claude-fable-5.1'],
    source: 'Anthropic Effort 文档（platform.claude.com/docs/en/build-with-claude/effort）：Fable 5.1 支持全部五档、默认 high；Thinking 文档：Fable 5.1 拒绝 thinking:{"type":"disabled"}，思考不可关闭。',
  }),
  entry({
    id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', map: EFFORT_FIVE, vendorDefault: 'medium',
    aliases: ['claude-opus-5.5'],
    source: 'Anthropic Effort 文档：Opus 5.5 支持全部五档、默认 medium（Opus 5 及更早默认 high）；adaptive thinking 始终开启，thinking:disabled 在任意档位均 400。',
  }),
  entry({
    id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', map: EFFORT_FIVE, vendorDefault: 'high',
    aliases: ['claude-sonnet-5.5'],
    source: "Anthropic「What's new in Claude Sonnet 5.5」：adaptive thinking 默认开启、effort 默认 high；thinking:disabled 返回 400（最低思考设置是 thinking.type=between_tools，属 thinking 类型而非档位）。",
  }),
  entry({
    id: 'grok-4.7', displayName: 'Grok 4.7', map: EFFORT_LMHX, vendorDefault: 'high',
    source: 'xAI Grok 4.7 官方发布/参数文档（xAI 文档及其 OCI/Promptfoo 转述）：reasoning_effort 支持 low/medium/high（默认）/xhigh；reasoning 不可关闭（none 被拒）。',
  }),
  entry({
    id: 'glm-5.3', displayName: 'GLM-5.3', map: EFFORT_LHM_ONLY, vendorDefault: 'max',
    source: 'Z.AI 官方文档（docs.z.ai/guides/llm/glm-5.3、capabilities/thinking-mode）：GLM-5.3 强制思考、thinking.type=disabled 报错；reasoning_effort 支持 low/high/max、默认 max。与 pi-ai 目录 zai/glm-5.3 的 thinkingLevelMap 一致。',
  }),
  entry({
    id: 'glm-5.3-flash', displayName: 'GLM-5.3-Flash', map: EFFORT_LHM_ONLY, vendorDefault: 'max',
    aliases: ['glm-5.3-flashx', 'glm-5.3-flash-x'],
    source: 'Z.AI 官方文档（thinking-mode / Deep Thinking）：GLM-5.3-FLASH 与 GLM-5.3 同为强制思考（不可关闭），reasoning_effort 支持 low/high/max、默认 max。与 pi-ai 目录 zai/glm-5.3-flash 一致。',
  }),
  entry({
    id: 'kimi-k3', displayName: 'Kimi K3', map: EFFORT_LHM_ONLY, vendorDefault: 'max',
    aliases: ['kimi/kimi-k3'],
    source: 'Moonshot Kimi 官方 API 平台（platform.kimi.ai/docs/guide/use-thinking-models、docs/api/models-overview）：K3 始终思考、不支持 thinking 参数；顶层 reasoning_effort 支持 low/high/max、默认 max。与参考插件 knowledge 条目（low/high/max）一致。',
  }),
  entry({
    id: 'deepseek-v4.1-flash', displayName: 'DeepSeek V4.1 Flash', map: DEEPSEEK_LHM, vendorDefault: 'high',
    aliases: ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'],
    patterns: ['deepseek-v4.1-flash*', 'deepseek-v4-flash*', 'deepseek-flash*'],
    source: 'DeepSeek 官方 API 文档（api-docs.deepseek.com/guides/thinking_mode、/api/create-chat-completion）：思考模式默认开启、默认 effort=high；reasoning_effort 取值 none/low/high/max（none 关闭思考）；官方明确 minimal→low、medium/xhigh→high，故只呈现 off/low/high/max。deepseek-v4-flash / deepseek-v4-flash-vision-exp / deepseek-flash 均路由到 V4.1 Flash（官方更新日志 2026-09-10）。',
  }),
  entry({
    id: 'deepseek-v4-pro', displayName: 'DeepSeek V4 Pro', map: DEEPSEEK_LHM, vendorDefault: 'high',
    patterns: ['deepseek-v4-pro*'],
    source: 'DeepSeek 官方 API 文档（thinking_mode：V4-Pro/V4-Flash 思考模式支持 low/high/max、默认 high，thinking.type 可 enabled/disabled）+ 官方更新日志 2026-08-13。',
  }),
  entry({
    id: 'mimo-v2.6-pro', displayName: 'MiMo-V2.6-Pro', map: MIMO_TOGGLE, controlMode: 'toggle', vendorDefault: 'low',
    source: '小米 MiMo 官方 API 文档：Chat Completions 官方 wire 协议是 thinking:{"type":"disabled"|"enabled"}（mimo.mi.com 官方关闭示例），无 reasoning_effort 档位语义；Responses 协议的 reasoning.effort=none 是内部强度描述（none 关闭、其余开启且强度不区分，minimal→low、xhigh/max/ultra→high，「暂不支持自定义推理强度」）。下方 MIMO_TOGGLE 是 Workbench 内部档位映射（UI 档位→两态判定），不是 wire 协议 —— Chat Completions 最终参数由 pi-adapter/reasoning-wire.ts 按 thinking.type 生成。按 toggle（开启/关闭）呈现，不伪造多档。',
  }),
  entry({
    id: 'mimo-v2.6-flash', displayName: 'MiMo-V2.6-Flash', map: MIMO_TOGGLE, controlMode: 'toggle', vendorDefault: 'low',
    source: '小米 MiMo 官方 API 文档（同 mimo-v2.6-pro）：Chat Completions wire 协议为 thinking:{"type":"disabled"|"enabled"}（官方模型页给出 thinking:{"type":"disabled"} 关闭示例）；effort 内部映射仅用于 UI 档位归一，不代表 wire 参数。按 toggle 呈现。',
  }),
  entry({
    id: 'step-5-preview', displayName: 'Step 5 Preview', map: EFFORT_LMH, vendorDefault: null,
    patterns: ['step-5-preview*'],
    source: '实时 Provider 声明（api.stepfun.com /v1/models，2026-09-30 实拉：reasoning_effort_support_list=["low","medium","high"]、enable_reason=true）+ StepFun 官方文档（platform.stepfun.com/docs/en/guides/developer/reasoning：medium 为默认推荐档，但未声明 provider 默认值 → vendorDefault=null；recommendation 仅为元数据，不参与运行时选择。Chat Completions 用 reasoning_effort，Messages 用 output_config.effort）。用户口述的「Step-5」即本模型，不存在独立的 step-5 API id。',
  }),
];

export function lookupOfficialReasoningCapability(modelId: string): OfficialReasoningCapability | undefined {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return undefined;
  for (const candidate of OFFICIAL_REASONING_CAPABILITIES) {
    if (candidate.canonicalModelId === normalized) return candidate;
    if (candidate.aliases.includes(normalized)) return candidate;
    for (const pattern of candidate.patterns) {
      if (registryPatternRegExp(pattern).test(normalized)) return candidate;
    }
  }
  return undefined;
}

/** 注册表别名通配（`*` → `.*`，锚定；与参考插件 knowledge 的模式语义一致）。 */
function registryPatternRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*');
  return new RegExp(`^${escaped}$`, 'u');
}

/**
 * 只返回**有证据**的注册表条目（解析用）。
 * BLOCKED 条目对解析必须透明：让下层证据源（Provider 目录 / knowledge）继续回答，
 * 避免 off-only 占位把本可由 pi-ai 目录给出档位的模型压成「只有最低」。
 */
export function lookupEvidencedReasoningCapability(modelId: string): OfficialReasoningCapability | undefined {
  const entry = lookupOfficialReasoningCapability(modelId);
  return entry && entry.evidence === 'declared' ? entry : undefined;
}

/** 非 off 档位（真实推理强度）。 */
const REASONING_LEVELS: readonly ThinkingLevel[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 无推理能力/无可靠多档声明时，唯一允许的档位（fail-closed）。 */
export const THINKING_LEVEL_FALLBACKS: readonly ThinkingLevel[] = [THINKING_OFF];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (ALL_THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * 由显式 thinkingLevelMap 派生「可支持档位」（与 pi-ai getSupportedThinkingLevels 语义一致）：
 * - map 缺失 / 非对象 → [off]（无可靠多档声明：不伪造，UI 只呈现 off）。
 * - off==null（显式关闭不支持）→ 不含 off；否则含 off。
 * - minimal/low/medium/high：只要未被显式置 null 即视为支持，映射值可为字符串或 undefined
 *   （undefined = 使用 provider 默认档，仍是受支持档位）。
 * - xhigh/max：必须显式给出映射（非 null）才算支持 —— 绝不凭空增加 high/xhigh/max。
 * 返回顺序固定为升序（off, minimal, low, medium, high, xhigh, max）。
 */
export function supportedThinkingLevelsForMap(map: ThinkingLevelMap | undefined | null): ThinkingLevel[] {
  if (!map || typeof map !== 'object') return [THINKING_OFF];
  return ALL_THINKING_LEVELS.filter((level) => {
    const mapped = map[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}

/**
 * 把「请求档位」规范化为 supported 集合内的确定档位（永不抛错、永不超过 supported）：
 * - request 不是合法档位 → 回落 supported 首项（最小档位，通常是 off）。
 * - request ∈ supported → 原样返回（不做「就高」改写：尊重调用方显式选择）。
 * - request ∉ supported → 优先向下取最近支持档位；无更低档位（或 request 非法）时取 supported 首项。
 * 规范化绝不「就高」——避免把 off/低档悄悄提升为高强度推理。
 */
export function resolveThinkingLevel(request: unknown, supported: readonly ThinkingLevel[]): ThinkingLevel {
  const levels = supported.length ? supported : THINKING_LEVEL_FALLBACKS;
  if (isThinkingLevel(request) && levels.includes(request)) return request;
  if (isThinkingLevel(request)) {
    const requestedIndex = ALL_THINKING_LEVELS.indexOf(request);
    for (let i = requestedIndex - 1; i >= 0; i -= 1) {
      const candidate = ALL_THINKING_LEVELS[i];
      if (levels.includes(candidate)) return candidate;
    }
  }
  return levels[0] ?? THINKING_OFF;
}

/**
 * 请求档位是否被显式支持（用于后端严格准入：非法/不支持档位必须拒绝，绝不静默降级）。
 * - undefined（未提供）→ 视为「未指定」，allow。
 * - 合法且 ∈ supported → allow。
 * - 其余（非法枚举 / off 但模型只有真实档位 / 档位不支持）→ 拒绝。
 */
export function isThinkingLevelSupported(request: unknown, supported: readonly ThinkingLevel[]): boolean {
  if (request === undefined || request === null) return true;
  if (!isThinkingLevel(request)) return false;
  return supported.includes(request);
}

/** 面向 UI 的推理能力投影：supported 档位 + 规范化确认档位（绝不含 map 值以外的 key/url）。 */
export type ReasoningCapabilityProjection = {
  supported: ThinkingLevel[];
  wireMapping: ThinkingLevelMap;
  /**
   * 解析「请求档位」：
   * - 显式档位 → 规范化到 supported 内（向下收敛，绝不"就高"）；
   * - 未指定（undefined/null）→ 厂商文档默认档；**官方未记录默认档的条目返回 undefined**
   *   （= unspecified：调用方不得发送任何推理参数，使用 provider 默认，绝不注入猜出来的默认值）。
   */
  resolve: (request?: unknown) => ThinkingLevel | undefined;
  isSupported: (request?: unknown) => boolean;
};

/** 请求级能力快照：复制集合与映射，后续目录刷新不能改变已准入请求。 */
export type FrozenReasoningCapability = Readonly<{
  supported: readonly ThinkingLevel[];
  wireMapping: Readonly<ThinkingLevelMap>;
  reasoning: boolean;
}>;

export function freezeReasoningCapability(capability: ReasoningCapabilityProjection, reasoning = capability.supported.some(level => level !== 'off' || typeof capability.wireMapping.off === 'string')): FrozenReasoningCapability {
  return Object.freeze({
    reasoning,
    supported: Object.freeze([...capability.supported]),
    wireMapping: Object.freeze({ ...capability.wireMapping }),
  });
}

function reasoningProjectionForMap(map: ThinkingLevelMap | undefined | null): ReasoningCapabilityProjection {
  const supported = supportedThinkingLevelsForMap(map);
  return {
    supported,
    wireMapping: map ?? {},
    resolve: (request) => resolveThinkingLevel(request, supported),
    isSupported: (request) => isThinkingLevelSupported(request, supported),
  };
}

/**
 * 有证据的注册表条目 → 投影。
 * 与 reasoningProjectionForMap 的唯一差别：**未指定档位**时使用该模型厂商文档记录的默认档
 * （registry.defaultLevel）；条目 defaultLevel 为 null（官方未记录）时返回 undefined
 * —— 即「未选择 → 不发送任何推理参数」，绝不用最低档/猜测值冒充默认。
 * 显式传入但不受支持的档位/非法枚举仍然向下收敛（绝不"就高"），语义不变。
 */
function reasoningProjectionForEntry(entry: OfficialReasoningCapability): ReasoningCapabilityProjection {
  const supported = supportedThinkingLevelsForMap(entry.wireMapping);
  const fallback = entry.defaultLevel && supported.includes(entry.defaultLevel) ? entry.defaultLevel : undefined;
  return {
    supported,
    wireMapping: entry.wireMapping,
    resolve: (request) => (request === undefined || request === null ? fallback : resolveThinkingLevel(request, supported)),
    isSupported: (request) => isThinkingLevelSupported(request, supported),
  };
}

/** 两个 thinkingLevelMap 派生的支持集合是否完全一致（顺序与内容）。 */
function sameSupportedLevels(a: ThinkingLevelMap, b: ThinkingLevelMap): boolean {
  const left = supportedThinkingLevelsForMap(a);
  const right = supportedThinkingLevelsForMap(b);
  return left.length === right.length && left.every((level, index) => level === right[index]);
}

/**
 * 解析某模型的推理档位能力（唯一入口）。优先级（**固定，见 docs/reasoning-effort-evidence.md**）：
 *   1. **当前 Provider `/models` 实时声明的 capability**（reasoning_effort_support_list / enable_reason）；
 *   2. **Workbench Official Reasoning Capability Registry**（每条有 source + verifiedAt；无证据即 BLOCKED）；
 *   3. pi-ai 内置目录的 thinkingLevelMap；
 *   4. 参考插件 knowledge（迁移；只为目录未描述的模型补档，且**不覆盖目录**）；
 *   5. 全部未命中 → supported=[off]（fail-closed，绝不按名字猜）。
 *
 * BLOCKED 条目对解析**透明**：跳过它继续向下问（否则 off-only 占位会把目录本可给出的档位压成「只有最低」）。
 */
export function resolveReasoningCapability(modelId: string, profileId?: string): ReasoningCapabilityProjection {
  if (testCapabilityOverride?.has(modelId)) return reasoningProjectionForMap(testCapabilityOverride.get(modelId));
  // 1. 当前 Provider /models 实时声明（必须绑定 Profile，避免同模型跨 Profile 串用）（档位集合以 Provider 为准）。
  const declared = providerDeclaration?.lookup(modelId, profileId);
  if (declared) {
    if (Array.isArray(declared.reasoningEfforts) && declared.reasoningEfforts.length) {
      const declaredMap = effortsToMap(declared.reasoningEfforts);
      // Provider 声明与注册表条目档位集合一致时，用注册表投影（它带厂商文档默认档），
      // 保证「默认值按真实 capability」对同一 Provider 的模型表现一致；集合不一致则以 Provider 为准。
      const evidenced = lookupEvidencedReasoningCapability(modelId);
      if (evidenced && sameSupportedLevels(evidenced.wireMapping, declaredMap)) return reasoningProjectionForEntry(evidenced);
      return reasoningProjectionForMap(declaredMap);
    }
    // 显式禁用（enable_reason=false 且无档位列表）→ fail-closed：绝不借用注册表把能力放大回来。
    if (declared.supportsReasoning === false) return reasoningProjectionForMap(undefined);
    // bare flag（enable_reason=true 但无档位列表）→ 落到下层证据链，不压掉注册表的完整 map。
  }
  // 2. Official Registry（仅**有证据**条目生效；BLOCKED 条目透明，交给下层证据源）。
  const official = lookupEvidencedReasoningCapability(modelId);
  if (official) return reasoningProjectionForEntry(official);
  // 3. pi-ai 内置目录。
  const external = externalCatalog?.lookup(modelId);
  if (external) return reasoningProjectionForMap(external);
  // 4. 参考插件 knowledge；5. 未命中 fail-closed。
  const knowledge = knowledgeMapFor(modelId);
  if (knowledge !== undefined) return reasoningProjectionForMap(knowledge as ThinkingLevelMap);
  return reasoningProjectionForMap(undefined);
}

/**
 * Provider 声明的档位列表 → thinkingLevelMap（**严格模式**）。
 *
 * Provider 声明的就是它接受的档位全集，因此**未声明的档位必须显式钉死为 null**，
 * 而不是留 undefined —— 后者会被「未显式置 null 即视为支持」的规则补出
 * `off`/`minimal` 等 Provider 根本没声明的档位（那等于替 Provider 发明能力）。
 *
 * 例：Step 声明 `["low","medium","high"]` → `{off:null, minimal:null, low:"low", medium:"medium", high:"high", xhigh:null, max:null}`。
 */
function effortsToMap(efforts: readonly string[]): ThinkingLevelMap {
  const declared = new Set(efforts.filter((effort): effort is ThinkingLevel => isThinkingLevel(effort)));
  const map: ThinkingLevelMap = {};
  for (const level of ALL_THINKING_LEVELS) {
    map[level] = declared.has(level) ? level : null;
  }
  return map;
}

/**
 * 目录查表注入缝：由 pi-adapter/model-backend 在模块加载后注册（函数级延迟调用），
 * 供本模块在不依赖 pi-adapter 的前提下读取 pi-ai 内置目录的 thinkingLevelMap。
 * 返回：thinkingLevelMap（对象）/ undefined（未命中）/ false（命中但非推理模型）。
 */
type ExternalCatalogLookup = (modelId: string) => ThinkingLevelMap | undefined | false;
let externalCatalog: { lookup: ExternalCatalogLookup } | undefined;

/**
 * Provider 声明能力注入缝：由 ai-profiles 层在解析 `/models` 后注册（函数级延迟调用），
 * 供本模块读取**Provider 自己声明的真实能力**（Step 方言的 reasoning_effort_support_list 等）。
 * 返回 null/undefined = 无声明（未知）→ 继续回落到目录与知识库，绝不当作支持。
 */
export type ProviderDeclarationLookup = (modelId: string, profileId?: string) => { reasoningEfforts: string[] | null; supportsImageInput: boolean | null; supportsReasoning?: boolean | null } | undefined;
let providerDeclaration: { lookup: ProviderDeclarationLookup } | undefined;

/** 注册 Provider 声明能力查表（供 ai-profiles 在目录刷新/解析后注入）。 */
export function registerProviderDeclarationLookup(lookup: ProviderDeclarationLookup): void {
  providerDeclaration = { lookup };
}

/**
 * 该模型是否有**证据支撑**的图片输入能力。
 * 唯一来源：Provider `/models` 的显式声明（如 Step 的 `enable_vision_input`）。
 * 无声明 / 声明为 false → false（fail-closed），绝不按模型名猜测。
 */
export function modelSupportsImageInputFromProvider(modelId: string, profileId?: string): boolean {
  const declared = providerDeclaration?.lookup(modelId, profileId);
  return declared?.supportsImageInput === true;
}

/**
 * 该模型是否被 Provider 声明为支持推理。
 * 判据（任一成立即视为支持）：
 *   - 声明了非空 `reasoning_effort_support_list`（有档位可调）；
 *   - 显式 `enable_reason === true`。
 * 无声明 → false（fail-closed）。注意：这只决定 **Pi 是否走 thinking 参数接线**，
 * thinking 内容始终只来自 provider 真实返回。
 */
export function modelSupportsReasoningFromProvider(modelId: string, profileId?: string): boolean {
  const declared = providerDeclaration?.lookup(modelId, profileId);
  if (!declared) return false;
  if (declared.supportsReasoning === true) return true;
  return Array.isArray(declared.reasoningEfforts) && declared.reasoningEfforts.length > 0;
}

/**
 * Provider 声明的档位 → thinkingLevelMap（严格模式：未声明的档位显式钉死 null）。
 * 无档位列表（含只声明 enable_reason 的 bare flag）→ undefined。
 */
export function providerReasoningLevelsMap(modelId: string, profileId?: string): ThinkingLevelMap | undefined {
  const declared = providerDeclaration?.lookup(modelId, profileId);
  if (!declared || !declared.reasoningEfforts || !declared.reasoningEfforts.length) return undefined;
  return effortsToMap(declared.reasoningEfforts);
}

/**
 * Provider 是否**显式声明不支持推理**（`enable_reason === false` 且无档位列表）。
 * 与「无声明（未知）」严格区分：显式 false 必须尊重禁用，绝不用本地注册表/目录把能力放大回来；
 * 无声明则透明（继续向下层证据源提问）。
 */
export function providerDeclaresReasoningDisabled(modelId: string, profileId?: string): boolean {
  const declared = providerDeclaration?.lookup(modelId, profileId);
  if (!declared) return false;
  if (Array.isArray(declared.reasoningEfforts) && declared.reasoningEfforts.length) return false;
  return declared.supportsReasoning === false;
}
let testCapabilityOverride: Map<string, ThinkingLevelMap | undefined> | undefined;

/** 测试 seam：仅允许 fixture 显式注入 thinkingLevelMap，生产路径不调用。 */
export function setReasoningCapabilityMapForTests(overrides: Record<string, ThinkingLevelMap | undefined> | undefined): void {
  testCapabilityOverride = overrides ? new Map(Object.entries(overrides)) : undefined;
}

export function registerReasoningCatalogLookup(lookup: ExternalCatalogLookup): void {
  externalCatalog = { lookup };
}

/**
 * 推理档位知识库（移植自参考插件；数据与匹配逻辑见 ai-assistant/reasoning-knowledge-data.ts）。
 * 该数据模块零内部依赖，可直接 import，无需注入缝、无加载顺序风险。
 * 语义：命中条目 → 其 thinkingLevelMap；未命中 → undefined（交给目录查表）。
 */
function knowledgeMapFor(modelId: string): ThinkingLevelMap | undefined {
  const map = lookupThinkingLevelMap(modelId);
  return map === undefined ? undefined : (map as ThinkingLevelMap);
}

/**
 * Workbench 已知模型能力表。
 * 所有值均来自 OpenAI 官方文档或同等可信来源。
 * 新增模型时在此添加一条记录即可。
 */

const WORKBENCH_MODEL_CAPABILITIES: Record<string, ModelCapability> = {
  'gpt-5.6-terra': {
    contextWindowTokens: 256_000,
    // pi-ai 内置目录中 gpt-5.6-terra 在所有 provider 下均声明 reasoning:true（OpenAI 官方能力）。
    reasoning: true,
  },
};

/**
 * 查询 Workbench 已知模型能力。
 * @param modelId 模型 ID（如 'gpt-5.6-terra'）
 * @returns 匹配的 ModelCapability，未匹配返回 undefined
 */
export function lookupWorkbenchModelCapability(modelId: string): ModelCapability | undefined {
  return WORKBENCH_MODEL_CAPABILITIES[modelId];
}