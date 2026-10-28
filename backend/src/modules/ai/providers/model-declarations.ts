/**
 * ai/providers/model-declarations.ts — Provider `/models` 声明的**真实能力**解析层。
 *
 * 事实基础（2026-09-30 实测，见 docs/provider-capability-evidence.md）：
 *   - `GET https://api.stepfun.com/v1/models` 直接返回能力字段：
 *     `enable_vision_input` / `enable_reason` / `reasoning_effort_support_list` / `max_input_tokens`；
 *   - `GET https://www.yydsapi.uno/v1/models`、`GET https://aicat.api.sumnece.com/v1/models` 只返回 id。
 *
 * 设计原则：
 *   - **只解析 `/models` 已返回的字段**，不额外发探测请求（不增加上游负载与新失败面）；
 *   - 厂商方言通过**独立的小解析器**适配，字段缺失一律返回 null（未知），绝不用默认值假装已知；
 *   - 解析器是**纯函数**，可单测；不 import Provider SDK、不触网。
 *
 * 为什么需要它：pi-ai 内置目录对工作台在用的反代 id（deepseek-v4.1-flash / step-5-preview /
 * 相关反代模型 …）没有精确条目，而 Provider 自己声明的能力比任何目录都权威。
 *
 * @module ai/providers/model-declarations
 */

/** 一个模型的 Provider 声明能力（字段缺失 = null = 未知，绝不猜测）。 */
export type ProviderModelDeclaration = {
  /** model id（原样保留，不做归一 —— 请求体必须用原始 id）。 */
  modelId: string;
  /**
   * 是否接受图片输入。
   * null = Provider 未声明（未知）→ 调用方必须 fail-closed，不得当作支持。
   */
  supportsImageInput: boolean | null;
  /**
   * Provider 声明的可选 reasoning 档位（升序规范化后）。
   * null = 未声明该字段；[] = 声明为「不支持推理档位」。
   */
  reasoningEfforts: string[] | null;
  /** 是否声明支持推理（enable_reason 等）。null = 未声明。 */
  supportsReasoning: boolean | null;
  /** Provider 声明的最大输入 token。null = 未声明。 */
  maxInputTokens: number | null;
};

/** 档位是长列表，只出现一次，用 Set 提升可读性与查找速度。 */
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * 把 Provider 声明的档位列表规范化为升序、去重、仅保留合法档位。
 * 非法值一律**丢弃并保留证据缺口**（返回的原列表由调用方决定是否报告），
 * 绝不把未知字符串塞进 UI 或请求。
 */
export function normalizeReasoningEfforts(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const level = item.trim().toLowerCase();
    if ((EFFORT_ORDER as readonly string[]).includes(level)) seen.add(level);
  }
  return EFFORT_ORDER.filter((level) => seen.has(level));
}

function readBoolean(record: Record<string, unknown>, key: string): boolean | null {
  const value = record[key];
  return typeof value === 'boolean' ? value : null;
}

function readPositiveInt(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/**
 * Step / StepFun 方言（实测 `api.stepfun.com`）。
 *
 * 真实字段：
 *   `enable_vision_input: boolean`、`enable_reason: boolean`、
 *   `reasoning_effort_support_list: string[] | absent`、`max_input_tokens: number`
 *
 * 注意：`enable_reason=true` 但**没有** `reasoning_effort_support_list` 时，
 * 表示「支持推理，但未声明可选档位」→ reasoningEfforts 为 null（未知），
 * 调用方据此 fail-closed 到最小档位集合，绝不编造 low/medium/high。
 */
export function parseStepDeclaration(item: unknown): ProviderModelDeclaration | null {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, unknown>;
  const modelId = typeof record.id === 'string' ? record.id.trim() : '';
  if (!modelId) return null;
  // 只要出现任一 Step 专有字段就认领该方言（避免把纯 OpenAI 形状误判为 Step）。
  const isStepShape = 'enable_vision_input' in record || 'enable_reason' in record || 'reasoning_effort_support_list' in record;
  if (!isStepShape) return null;
  return {
    modelId,
    supportsImageInput: readBoolean(record, 'enable_vision_input'),
    reasoningEfforts: normalizeReasoningEfforts(record.reasoning_effort_support_list),
    supportsReasoning: readBoolean(record, 'enable_reason'),
    maxInputTokens: readPositiveInt(record, 'max_input_tokens'),
  };
}

/**
 * OpenAI 兼容通用方言：部分网关返回 `input: ["text","image"]` / `modalities.input`。
 * 只认**明确的 image 取值**；字段缺失 → null（未知，不得当作支持）。
 */
export function parseOpenAiCompatDeclaration(item: unknown): ProviderModelDeclaration | null {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, unknown>;
  const modelId = typeof record.id === 'string' ? record.id.trim() : '';
  if (!modelId) return null;

  const modalities = record.modalities && typeof record.modalities === 'object' ? (record.modalities as Record<string, unknown>) : undefined;
  const inputList = Array.isArray(record.input) ? record.input : Array.isArray(modalities?.input) ? modalities.input : undefined;
  const supportsImageInput = inputList ? inputList.some((value) => value === 'image') : null;

  const reasoningEfforts = normalizeReasoningEfforts(record.reasoning_effort_support_list ?? record.reasoningEfforts);

  return {
    modelId,
    supportsImageInput,
    reasoningEfforts,
    supportsReasoning: readBoolean(record, 'enable_reason'),
    maxInputTokens: readPositiveInt(record, 'max_input_tokens') ?? readPositiveInt(record, 'context_length'),
  };
}

/** 解析器顺序即优先级（更具体的方言在前）。 */
const DIALECT_PARSERS: readonly ((item: unknown) => ProviderModelDeclaration | null)[] = [
  parseStepDeclaration,
  parseOpenAiCompatDeclaration,
];

/**
 * 从 `/models` 响应体解析全部模型声明。
 * - 输入形状非法（无 data 数组）→ 返回空 Map（调用方按「全部未知」处理，fail-closed）；
 * - 只保留**至少有一个已知能力字段**的条目，避免用空壳条目覆盖别处的有效声明。
 */
export function parseProviderModelDeclarations(body: unknown): Map<string, ProviderModelDeclaration> {
  const result = new Map<string, ProviderModelDeclaration>();
  const data = body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)
    ? ((body as { data: unknown[] }).data)
    : null;
  if (!data) return result;
  for (const item of data) {
    for (const parse of DIALECT_PARSERS) {
      const declaration = parse(item);
      if (!declaration) continue;
      const known = declaration.supportsImageInput !== null
        || declaration.reasoningEfforts !== null
        || declaration.supportsReasoning !== null
        || declaration.maxInputTokens !== null;
      if (known && !result.has(declaration.modelId)) result.set(declaration.modelId, declaration);
      break;
    }
  }
  return result;
}
