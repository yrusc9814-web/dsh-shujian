/**
 * ai-assistant/reasoning-knowledge-data.ts — 推理档位知识库「纯数据 + 纯函数」层。
 *
 * 移植来源：`deepseek-reasoning-slider-plugin`（https://github.com/yrusc9814-web/deepseek-reasoning-slider-plugin）
 * 的 `src/knowledge.ts`。**逐条镜像，不重新设计**：
 *   - 数据结构 KnowledgeEntry / KnowledgeEfforts 同构；
 *   - 匹配逻辑 matchEntry（provider 精确 +2 / 通配 0，model 精确 +1 / 通配 0）完全一致；
 *   - patternRegExp（`*` → `.*`，锚定）完全一致；
 *   - displayLevels / comparisonLevels 语义一致；
 *   - `off: null` 表示「该档不可选」，未声明的档不出现在滑杆上。
 *
 * 为什么单独拆一层：知识库需要被两处读取——
 *   1. ai/model-capabilities（Conversation Runtime 的档位投影）
 *   2. pi-adapter/model-backend（wire 侧 thinking 接线）
 * 而 model-backend 被 model-capabilities 之外的模块引用，若知识库直接 import model-backend，
 * 会形成 ESM 循环导入（TDZ 报错）。把「数据 + 匹配」抽到本模块后，依赖图变为：
 *
 *   model-capabilities  ←  reasoning-knowledge-data   →  （无其它内部依赖）
 *   model-backend       ←  reasoning-knowledge-data
 *
 * 单向、无环。本模块**不** import 任何项目内模块。
 *
 * ## 重要：参考仓库的定位与「知识库不覆盖目录」原则
 *
 * 参考仓库的 knowledge 只用于「为目录未描述的**自定义 provider** 生成可粘贴的 YAML」，
 * 其 `src/index.ts` 顶部注释与 `docs/effort-mapping.md` 均明确：
 *   内置目录模型的数据（哪怕是刻意稀疏的档位）**被信任**，插件绝不覆盖。
 * 因此本模块的 entries **不得**用于覆盖 pi-ai 目录已精确命中的模型。
 * 工作台侧顺序为：Workbench 显式 capability > 知识库 > **Provider 声明的真实能力** > 目录。
 * 详见 reasoning-knowledge.ts 的优先级说明。
 *
 * @module ai-assistant/reasoning-knowledge-data
 */

/** 档位宇宙（与 pi-ai ThinkingLevel 同构，不 import 以保持本模块零内部依赖）。 */
export type KnowledgeThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** 一个可选档位声明：展示档位 → provider wire 取值（null 表示显式钉死不支持）。 */
export type KnowledgeEfforts = Readonly<Record<string, string | null>>;

/**
 * wire compat 提示（镜像参考仓库 KnowledgeEntry.compat）。
 * 参考仓库只在 `openai-completions` 路由上携带它；工作台的 Pi 接线由 thinkingLevelMap 驱动，
 * 该字段仅作保真保留与诊断展示，不参与请求构造。
 */
export type KnowledgeCompat = {
  readonly thinkingFormat?: string;
  readonly supportsReasoningEffort?: boolean;
};

/** 一条知识库条目：provider/model 通配匹配 + 档位声明。 */
export type KnowledgeEntry = {
  /** 稳定 id，仅用于诊断文案与测试定位。 */
  readonly id: string;
  /** provider 路由模式；`*` 匹配任意。 */
  readonly provider: string;
  /** model id 模式；`*` 匹配任意一段字符。 */
  readonly model: string;
  /** 来源说明（可追溯：凭什么声明这些档位）。 */
  readonly note: string;
  /** 档位声明：展示档位 → wire 取值；null 钉死不支持。 */
  readonly efforts: KnowledgeEfforts;
  /** wire compat 提示（保真保留）。 */
  readonly compat?: KnowledgeCompat;
};

/**
 * 内置条目 —— **逐条镜像参考仓库 `src/knowledge.ts` 的 BUILTIN_ENTRIES**。
 *
 * 参考仓库当前只有 3 条（glm-5.2 / kimi-k3 / kimi-k3-plain），**没有** DeepSeek、step、
 * mimo 等条目。因此工作台对 DeepSeek / step 系在用的模型**不走知识库**，而是走
 * Provider 声明的真实能力或 pi-ai 目录（见 reasoning-knowledge.ts 的优先级）。
 *
 * 禁止在此凭模型名臆造档位：参考仓库没有的条目，工作台也不许发明。
 */
export const BUILTIN_ENTRIES: readonly KnowledgeEntry[] = [
  {
    id: 'glm-5.2',
    provider: '*',
    model: 'glm-5.2',
    note: 'GLM-5.2 原生档位 minimal / low / medium / high（智谱 z.ai 深度思考文档）；阿里云百炼 OpenAI 兼容端点实测接受这些取值。',
    efforts: {
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
    },
    compat: { thinkingFormat: 'openai', supportsReasoningEffort: true },
  },
  {
    id: 'kimi-k3',
    provider: '*',
    model: 'kimi/kimi-k3',
    note: 'Kimi K3 官方档位 low / high / max（Moonshot 思考力度文档），与 pi-ai 目录 moonshotai 条目一致。',
    efforts: {
      low: 'low',
      high: 'high',
      max: 'max',
    },
    compat: { thinkingFormat: 'openai', supportsReasoningEffort: true },
  },
  {
    id: 'kimi-k3-plain',
    provider: '*',
    model: 'kimi-k3',
    note: 'Kimi K3 官方档位 low / high / max（Moonshot 思考力度文档），与 pi-ai 目录 moonshotai 条目一致。',
    efforts: {
      low: 'low',
      high: 'high',
      max: 'max',
    },
    compat: { thinkingFormat: 'openai', supportsReasoningEffort: true },
  },
];

/** 全部档位（与参考仓库 index.ts 的 REASONING_LEVELS 一致）。 */
export const REASONING_LEVELS: readonly KnowledgeThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 把知识点位的通配模式编译为锚定正则（与参考仓库 patternRegExp 一致）。 */
function patternRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*');
  return new RegExp(`^${escaped}$`, 'u');
}

/**
 * 找到最具体的一条匹配（与参考仓库 matchEntry 打分规则完全一致）：
 * provider 精确（+2）> provider 通配（0）；model 精确（+1）> model 通配（0）；先声明者优先。
 * 参考仓库中「用户条目优先于内置条目」，此处等价为：传入数组的顺序即优先级。
 */
export function matchEntry(
  entries: readonly KnowledgeEntry[],
  provider: string,
  model: string,
): KnowledgeEntry | undefined {
  let best: KnowledgeEntry | undefined;
  let bestScore = -1;
  for (const entry of entries) {
    if (!patternRegExp(entry.provider).test(provider)) continue;
    if (!patternRegExp(entry.model).test(model)) continue;
    const score = (entry.provider.includes('*') ? 0 : 2) + (entry.model.includes('*') ? 0 : 1);
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

/** 条目声明的展示档位（非 null），按声明顺序（与参考仓库 displayLevels 一致）。 */
export function displayLevels(entry: KnowledgeEntry): string[] {
  return Object.entries(entry.efforts)
    .filter(([, wire]) => wire !== null)
    .map(([level]) => level);
}

/** 条目声明的全部档位键（含 `off: null`），用于能力对比（与参考仓库 comparisonLevels 一致）。 */
export function comparisonLevels(entry: KnowledgeEntry): string[] {
  return Object.keys(entry.efforts);
}

/** 条目 → thinkingLevelMap（pi-ai 同构：value 字符串=支持，null=显式不支持）。 */
export function thinkingLevelMapOf(entry: KnowledgeEntry): Record<string, string | null> {
  const map: Record<string, string | null> = {};
  for (const [level, wire] of Object.entries(entry.efforts)) map[level] = wire;
  return map;
}

/** 参考仓库的 `isUsableEntry` 等价校验：只接受形状良好的条目（用户条目场景）。 */
export function isUsableEntry(value: unknown): value is KnowledgeEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id) return false;
  if (typeof record.provider !== 'string' || !record.provider) return false;
  if (typeof record.model !== 'string' || !record.model) return false;
  if (typeof record.note !== 'string') return false;
  if (!record.efforts || typeof record.efforts !== 'object' || Array.isArray(record.efforts)) return false;
  const efforts = Object.entries(record.efforts as Record<string, unknown>);
  if (!efforts.length) return false;
  let selectable = 0;
  for (const [level, wire] of efforts) {
    if (!(REASONING_LEVELS as readonly string[]).includes(level)) return false;
    if (level === 'off') {
      if (wire !== null && (typeof wire !== 'string' || !wire)) return false;
    } else {
      if (typeof wire !== 'string' || !wire) return false;
      selectable += 1;
    }
  }
  return selectable > 0;
}

/**
 * 按 model id 查知识库档位映射（provider 固定按 '*' 匹配：
 * 工作台侧反代可任意改名，provider 无稳定语义；与参考仓库默认通配行为一致）。
 * 未命中 → undefined（交由调用方继续回落到 Provider 声明 / 目录，绝不按名字猜）。
 */
export function lookupThinkingLevelMap(
  modelId: string,
  entries: readonly KnowledgeEntry[] = BUILTIN_ENTRIES,
): Record<string, string | null> | undefined {
  const normalized = String(modelId || '').trim();
  if (!normalized) return undefined;
  const entry = matchEntry(entries, '*', normalized);
  return entry ? thinkingLevelMapOf(entry) : undefined;
}

/** 命中的知识库条目（用于诊断文案：读什么档位、凭什么）。 */
export function lookupEntry(
  modelId: string,
  entries: readonly KnowledgeEntry[] = BUILTIN_ENTRIES,
): KnowledgeEntry | undefined {
  const normalized = String(modelId || '').trim();
  if (!normalized) return undefined;
  return matchEntry(entries, '*', normalized);
}
