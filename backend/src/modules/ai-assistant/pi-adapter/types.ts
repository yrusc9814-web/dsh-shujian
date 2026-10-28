/**
 * pi-adapter/types.ts — 书见共享的 Pi 适配层稳定契约（Assistant 产品层剥离后仅剩共享类型）。
 *
 * 这里的类型是工作台自有契约，刻意与 pi-agent-core 的事件/消息类型解耦：
 * Pi 是 pre-1.0 快变依赖，未来升级时只改 adapter 实现，业务层类型不变。
 *
 * 保留（真实生产消费者）：
 * - ProfileRuntimeResolver / ProfileRuntimeSnapshot：learning/routes、training-pool 的 runtime 唯一来源；
 * - WorkbenchAiRuntimeConfig / PiCapabilityContext：pi-adapter/model-backend 的 Pi model 构造输入；
 * - PiAdapterUnsupportedProtocolError：未验证协议禁止静默映射的崩溃边界。
 */

import type { RuntimeSnapshot } from '../../ai-profiles/schema.js';

/**
 * Phase B-1 Wave 2 — runtime 唯一配置解析契约（Learning、Training Pool 共用）。
 *
 * 语义（合同第九/十节）：
 * - 唯一事实源是 AiProviderState(device).defaultProfileId 指向的 Profile 的请求级快照；
 *   实现由 AiProviderProfileService.resolveRuntimeSnapshot() 提供（结构满足本接口）。
 * - profileId 为 AiProviderProfile.id；`null` 表示该快照不是 Profile 来源（仅测试 fixture /
 *   迁移期的 legacy 兼容桥会出现），runtime 不得据此伪装成 Profile 配置。
 * - 快照在「请求/任务开始时」解析一次并冻结：在途请求不随 default 切换变化，下一请求读新 default。
 * - apiKey 只允许存在于内存调用参数，绝不进入 Prisma/API 响应/trace/log/DOM/storage。
 * - 返回 null = fail closed（无 default Profile / 默认 Profile 不可用），调用方必须明确失败，
 *   不得回落到任何其它配置来源。
 */
export type ProfileRuntimeSnapshot = Omit<RuntimeSnapshot, 'profileId'> & { profileId: string | null };

/** runtime 配置解析器（生产：AiProviderProfileService；测试：fixture 实现）。 */
export interface ProfileRuntimeResolver {
  resolveRuntimeSnapshot(): Promise<ProfileRuntimeSnapshot | null>;
}

/** 已解析的工作台 AI 凭据（与 modules/ai/client.ts 的 AiConfig 同构；来源见 ProfileRuntimeResolver）。 */
export type WorkbenchAiRuntimeConfig = {
  url: string;
  apiKey: string;
  model: string;
  protocol: string;
};

/**
 * Pi 模型构造所需的能力上下文（**独立于通用请求配置 shape**）。
 *
 * 为什么不放进 WorkbenchAiRuntimeConfig/AiConfig：
 *   - provider declaration 的缓存键是 `profileId + modelId`，能力查询必须携带 Profile 身份；
 *     但 Profile 身份属于「能力来源作用域」，不属于「请求凭据」（url/apiKey/model/protocol）。
 *     把它塞进通用 config 会污染所有既有调用方的 shape（例如冻结快照 AiConfig 的 exact-shape 断言），
 *     并让凭据对象与 Profile 元数据耦合。
 *   - supportsImageInput 同理：它是「模型能力声明」而非凭据字段，只影响 Pi model.input。
 *
 * 两者都只由**冻结的请求级 runtime snapshot**派生，缺省即 fail-closed：
 * 无 profileId → 查不到任何 provider declaration（不放大能力）；无 supportsImageInput → input 只有文本。
 */
export type PiCapabilityContext = {
  /** AiProviderProfile.id；null/undefined = 无作用域（legacy / 测试 fixture），查询一律 fail-closed。 */
  profileId?: string | null;
  /** 本模型是否有证据支撑图片输入（Provider `/models` 声明）。缺省 → Pi input 只有 ['text']。 */
  supportsImageInput?: boolean;
  reasoningCapability?: import('../../ai/model-capabilities.js').FrozenReasoningCapability;
};

/** credential.protocol 不是已验证协议时抛出（禁止静默映射到 chat-completions）。 */
export class PiAdapterUnsupportedProtocolError extends Error {
  readonly protocol: string;
  constructor(protocol: string) {
    super(`Pi adapter 未验证的凭据协议：${protocol}（已验证：chat-completions）`);
    this.name = 'PiAdapterUnsupportedProtocolError';
    this.protocol = protocol;
  }
}
