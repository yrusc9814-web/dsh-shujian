/**
 * pi-adapter/reasoning-wire.ts — 应用 streamSimple 边界的原生推理协议修正（阶段 2a）。
 *
 * 背景根因（pi-ai 0.84.4 dist/api/openai-completions.js + dist/models.js 实测）：
 * 1. zai compat（provider=zai / baseUrl 含 api.z.ai 或 open.bigmodel.cn）：
 *    supportsReasoningEffort=false（detectCompat 1277），buildParams 631-640 只写
 *    thinking.type，reasoning_effort 永不上 wire → GLM-5.3 / GLM-5.3-Flash 的
 *    low/high/max 档位在最终请求中丢失（MAJOR-1）。
 * 2. 未选择（unspecified）：runtime 以 'off' 哨兵交给 streamSimple（539-540 把 'off'
 *    归一为 undefined effort），但 clampThinkingLevel（models.js）会把 'off' 提升为
 *    最低可用档 —— map.off=null 的模型（GPT-6 Astra / Step 5 Preview / GLM 系）变成
 *    fake low，map.off 有值的模型写入 off 哨兵值（728-733 reasoning_effort=offValue）
 *    —— unspecified 被伪装成显式参数（fake provider 默认）。
 * 3. MiMo-V2.6-Pro/Flash 官方 Chat Completions 协议是 thinking:{type:'disabled'|'enabled'}
 *    （mimo.mi.com 官方文档），无档位语义；SDK openai 分支却会写 reasoning_effort
 *    （'none'/'low'）→ 协议错误（MAJOR-5）。最终 JSON 不是 extra_body 套壳（那是 Python
 *    SDK 的形式）。
 *
 * 修复方式：pi-ai 0.84.4 ProviderRequestOptions.onPayload 是「发送前正式 hook」
 * （openai-completions.js:204-207：返回值整体替换 payload，返回 undefined 保留原样）。
 * 在 runtime 的 streamFn 包装处按**应用层原始 thinkingLevel 快照值 + thinkingLevelSource 来源
 * 元数据**（undefined=未选择、provider-default=capability 默认，不经 SDK clamp/哨兵污染）对目标
 * 模型做最小原生协议修正，复用 model.thinkingLevelMap 完整映射；不改 node_modules、不靠全局
 * thinkingFormat 改协议。只有真正 'explicit' 来源才允许档位/off 变成原生参数（MiMo 默认 low
 * 绝不伪装成用户显选）。
 *
 * 模型范围精确到 registry 已验证 id（与 baseUrl 无关 → 自定义 profile relay URL 同样
 * 正确）；不触碰 DeepSeek / 旧 GLM（glm-4.x）/ 其他 MiMo 模型的既有 wire 行为。
 * 完整 wire 抓包验证属阶段 2b；本模块配套最小定向单元测试（tests/pi-reasoning-wire.test.ts，
 * 走真实 SDK 捕获最终序列化 body）。
 */

import { lookupEvidencedReasoningCapability } from '../../ai/model-capabilities.js';
import type { ThinkingLevelSource } from '../../ai-profiles/schema.js';

/** 应用层原始 thinking level（与 runtime.ts WorkbenchThinkingLevel 同域，宽化以便独立测试）。 */
export type WireThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type NativeReasoningWireInput = {
  modelId: string;
  /**
   * 应用层原始快照值：`undefined` / `null` = 用户未选择（unspecified → 使用 provider 默认，
   * 绝不伪造任何显式参数）；`'off'` = 显式关闭；其余 = 显式档位。
   */
  thinkingLevel?: WireThinkingLevel | null;
  /**
   * 档位来源元数据（Conversation 冻结快照携带；生产路径恒传）：
   * - 'explicit'：用户真正显选（此时才允许把档位/off 写成原生参数）；
   * - 'provider-default' / 'unspecified'：服务端 capability 填充或厂商无默认 → 一律按「未选择」
   *   处理（绝不把 defaultLevel 档伪装成用户显选发上 wire）。
   * **缺省（undefined）= 旧 fixture 兼容启发式**：按 thinkingLevel 原始值判定（有值即显式），
   * 仅限既有测试 fixture / 直连快照场景；生产必须传来源，否则无法区分 MiMo 默认与显选。
   */
  thinkingLevelSource?: ThinkingLevelSource;
  /** 模型完整 thinkingLevelMap（registry/目录真值；Pi wire 参数映射的唯一来源）。 */
  thinkingLevelMap?: Readonly<Record<string, string | null | undefined>>;
  /**
   * 已由上游 Capability / Adapter 解析出的最终 reasoning 能力。
   * 生产路径恒传 `backend.model.reasoning`；缺省仅为旧直连 fixture 兼容。
   * 一旦显式为 false，wire 修正不得按模型 ID 放大能力。
   */
  modelReasoning?: boolean;
};

/** GLM-5.3 系：强制思考（thinking.type=disabled 报错），reasoning_effort 支持 low/high/max，默认 max。
 *  glm-5.3-flashx / glm-5.3-flash-x 是 glm-5.3-flash 的已验证 alias（model-capabilities aliases），
 *  wire 识别必须与 canonical 一致；发送时仍保留 Provider 原始 model ID（本表只做识别，不改写 model）。 */
const GLM_NATIVE_THINKING_MODELS: ReadonlySet<string> = new Set(['glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flash-x']);
/** MiMo-V2.6 系：仅「关闭/开启」两态（开启内部即 low，无强度区分），默认开启。 */
const MIMO_TOGGLE_MODELS: ReadonlySet<string> = new Set(['mimo-v2.6-pro', 'mimo-v2.6-flash']);
/**
 * 通用 effort 纠正的白名单（最小范围）：仅 OpenAI 官方页未记录默认档、且 SDK clamp/哨兵会伪造
 * 默认的 effort 模型。经 registry 已验证 canonical id 匹配（覆盖 alias/pattern 变体），绝不按
 * 未验证命名猜测扩散 —— 其余模型（DeepSeek/qwen/旧 GLM/其他 MiMo 等）的 wire 一律原样保留。
 */
const GENERIC_EFFORT_FIX_CANONICAL_MODELS: ReadonlySet<string> = new Set(['gpt-6-astra', 'step-5-preview']);

const normalizeModelId = (modelId: string): string => modelId.trim().toLowerCase();

/** registry canonical 匹配：命中白名单（gpt-6-astra / step-5-preview 及其已验证别名变体）才允许通用 effort 纠正。 */
const isGenericEffortFixModel = (modelId: string): boolean => {
  const canonical = lookupEvidencedReasoningCapability(modelId)?.canonicalModelId;
  return canonical !== undefined && GENERIC_EFFORT_FIX_CANONICAL_MODELS.has(canonical);
};

/**
 * 用户是否真正显选（与档位值解耦的来源判定）：
 * - 有来源元数据 → 只有 'explicit' 算显选（provider-default/unspecified 一律不算）；
 * - 无来源元数据（旧 fixture）→ 按 thinkingLevel 原始值启发式（非空即显式），保持既有行为；
 * - 防御：来源声称 explicit 但档位缺失（不一致的快照）→ 仍按未选择处理，绝不凭空造参数。
 */
const isUserSelectedLevel = (input: NativeReasoningWireInput): boolean => {
  const raw = input.thinkingLevel;
  if (raw === undefined || raw === null) return false;
  return input.thinkingLevelSource === undefined ? true : input.thinkingLevelSource === 'explicit';
};

const isExplicitLevel = (level: WireThinkingLevel | null | undefined): level is WireThinkingLevel =>
  level !== undefined && level !== null && level !== 'off';

const hasOwn = (payload: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(payload, key);

/** 浅拷贝并删除指定键（绝不原地改 SDK 已构造的 payload）。 */
const withoutKeys = (payload: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
  const next = { ...payload };
  for (const key of keys) delete next[key];
  return next;
};

/**
 * 计算目标模型的原生协议修正。
 * 返回 `undefined` = 无需修正（payload 原样上 wire）；否则返回修正后的浅拷贝。
 */
export function applyNativeReasoningWireFix(
  input: NativeReasoningWireInput,
  payload: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const modelId = normalizeModelId(input.modelId);
  const raw = input.thinkingLevel;
  const map = input.thinkingLevelMap;

  // 来源是请求意图事实源，而非 SDK raw/effective 档位。所有模型都必须清除非显选控制，
  // 包括 Provider 子集能力产生的非空 default（不局限于本地模型白名单）。
  if (input.thinkingLevelSource !== undefined && !isUserSelectedLevel(input)) {
    return ['reasoning_effort', 'reasoning', 'thinking', 'enable_thinking'].some(key => hasOwn(payload, key))
      ? withoutKeys(payload, ['reasoning_effort', 'reasoning', 'thinking', 'enable_thinking'])
      : undefined;
  }

  // Capability / Adapter 是本轮模型能力解析的上游真值。生产路径会显式传入
  // backend.model.reasoning；显式 false 时，任何按 model id 命中的原生协议修正都必须跳过，
  // 否则会把 Profile 的 supportsReasoning=false 重新放大成 thinking enabled。
  if (input.modelReasoning === false) return undefined;

  // ── GLM-5.3 / GLM-5.3-Flash：强制思考 + reasoning_effort 档位补写 ──
  // SDK zai compat 只写 thinking.type（effort 因 supportsReasoningEffort=false 丢失）；
  // 未选择时 clamp 还会伪装 fake low。provider-default / unspecified 一律省参：
  // 官方默认 thinking enabled + effort max，不能将 SDK 自动参数伪装成用户显选。
  // 真正显选才强制 enabled（保留 clear_thinking 等原生字段）并按 map 写 effort。
  if (GLM_NATIVE_THINKING_MODELS.has(modelId)) {
    if (!isUserSelectedLevel(input)) {
      return hasOwn(payload, 'thinking') || hasOwn(payload, 'reasoning_effort')
        ? withoutKeys(payload, ['thinking', 'reasoning_effort'])
        : undefined;
    }
    const sdkThinking = payload.thinking;
    const next: Record<string, unknown> = {
      ...payload,
      thinking: {
        ...(typeof sdkThinking === 'object' && sdkThinking !== null ? sdkThinking : {}),
        type: 'enabled',
      },
    };
    const mapped = isExplicitLevel(raw) ? map?.[raw] : undefined;
    if (typeof mapped === 'string') next.reasoning_effort = mapped;
    else if (hasOwn(next, 'reasoning_effort')) delete next.reasoning_effort;
    return next;
  }

  // ── MiMo-V2.6-Pro/Flash：thinking 两态协议，reasoning_effort 全量移除 ──
  // 只有真正用户显选（source='explicit'；旧 fixture 无 source 时按 raw 启发式）才写 thinking：
  // 显式 off → thinking:{type:'disabled'}；显式开启（内部档位，clamp 后通常 low）→ enabled。
  // provider-default / unspecified（含 MiMo defaultLevel=low 的服务端默认）→ 什么都不发
  // （provider 默认开启；SDK off 哨兵的 reasoning_effort:'none' 必须清除，绝不让默认/未选择
  // 伪装成显式参数）。
  if (MIMO_TOGGLE_MODELS.has(modelId)) {
    if (!isUserSelectedLevel(input)) {
      // 未显选：清除 SDK off 哨兵写入的 effort/thinking（openai 分支本就不写 thinking，
      // 防御性删除使断言语义恒真）。
      if (hasOwn(payload, 'reasoning_effort') || hasOwn(payload, 'thinking')) {
        return withoutKeys(payload, ['reasoning_effort', 'thinking']);
      }
      return undefined;
    }
    // 显式 off → thinking:{type:'disabled'}；显式开启（内部档位，clamp 后通常 low）→ enabled。
    const next = withoutKeys(payload, ['reasoning_effort']);
    next.thinking = { type: raw === 'off' ? 'disabled' : 'enabled' };
    return next;
  }

  // ── 通用分支（最小范围白名单：仅 GPT-6 Astra / Step 5 Preview 及其已验证别名变体）──
  // 其余模型（DeepSeek thinking、qwen enable_thinking、旧 GLM 等）一律零动作、payload 原样返回
  //（返回 undefined = 无修正），绝不强加 reasoning_effort。
  if (!isGenericEffortFixModel(modelId)) return undefined;
  // 仅防 SDK off/clamp 哨兵引入 fake 默认，不改任何模型原生字段。
  if (!isExplicitLevel(raw)) {
    if (raw === undefined || raw === null) {
      // unspecified：reasoning_effort 必须缺席（显式 'off' 的 offValue=map.off 写入是真实
      // 显式语义，保留；只有「从未选择」才清除）。
      if (hasOwn(payload, 'reasoning_effort')) return withoutKeys(payload, ['reasoning_effort']);
      return undefined;
    }
    // 显式 'off'：SDK 对 map.off=null 不写参数（正确）；对 map.off='none' 写 'none'（真实
    // 显式关闭）。两者都是合法显式语义，原样保留。
    return undefined;
  }
  // 显式档位：确保 reasoning_effort 与 registry map 完全一致（显式 high/max 完整保留，
  // 防 SDK 因 compat/map 缺失猜测或降级）。map 未命中（null/undefined，上层 UI 已拦截的
  // 不支持档位）时不动作，保留 SDK 既有行为。
  const mapped = map?.[raw];
  if (typeof mapped === 'string') {
    if (payload.reasoning_effort !== mapped) return { ...payload, reasoning_effort: mapped };
    return undefined;
  }
  return undefined;
}
