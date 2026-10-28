/**
 * ai/providers/provider-declaration-cache.ts — Provider 声明能力的**同步缓存**。
 *
 * 为什么需要缓存：`resolveReasoningCapability` / 图片能力判断都在**同步**路径上被调用
 * （Conversation Runtime 投影、Pi model 构造），而能力来自异步的 DB 读取。
 * 因此在**异步的写路径**（目录刷新）与**启动预热**时填充缓存，同步路径只读缓存。
 *
 * 失效策略（诚实优先）：
 *   - 缓存是**全量替换**（`setProviderDeclarations` 传全表），不做增量 merge，
 *     避免 Provider 撤回能力后库里残留过期「支持」；
 *   - 缓存为空 = 全部未知 → 一律 fail-closed（不猜、不放行）。
 *
 * @module ai/providers/provider-declaration-cache
 */

import { registerProviderDeclarationLookup, type ProviderDeclarationLookup } from '../model-capabilities.js';
import { normalizeReasoningEfforts } from './model-declarations.js';

/** 缓存条目（由 DB 行投影而来）。 */
export type CachedDeclaration = {
  profileId: string;
  modelId: string;
  supportsImageInput: boolean | null;
  reasoningEfforts: string[] | null;
  /** Provider 是否声明支持推理（enable_reason 等）；null = 未声明。 */
  supportsReasoning: boolean | null;
};

let cache = new Map<string, CachedDeclaration>();

function cacheKey(profileId: string, modelId: string): string {
  return `${profileId}\u0000${modelId}`;
}

/**
 * 用一组 DB 行全量替换缓存。
 * `reasoningEfforts` 在 DB 里存为 JSON 字符串（或 null）；解析失败一律视为未声明（null），
 * 绝不让一条坏数据把能力放大成「支持」。
 */
export function setProviderDeclarations(
  rows: readonly { profileId: string; modelId: string; supportsImageInput: boolean | null; reasoningEfforts: string | null; supportsReasoning?: boolean | null }[],
): void {
  const next = new Map<string, CachedDeclaration>();
  for (const row of rows) {
    const profileId = String(row.profileId || '').trim();
    const modelId = String(row.modelId || '').trim();
    if (!profileId || !modelId) continue;
    let efforts: string[] | null = null;
    if (typeof row.reasoningEfforts === 'string' && row.reasoningEfforts.trim()) {
      try {
        efforts = normalizeReasoningEfforts(JSON.parse(row.reasoningEfforts));
      } catch {
        efforts = null;
      }
    }
    const supportsImageInput = row.supportsImageInput === true ? true : row.supportsImageInput === false ? false : null;
    const supportsReasoning = row.supportsReasoning === true ? true : row.supportsReasoning === false ? false : null;
    // 只保留至少一个已知字段的条目（空壳条目会遮蔽别处的有效声明）。
    if (supportsImageInput === null && supportsReasoning === null && (!efforts || !efforts.length)) continue;
    const key = cacheKey(profileId, modelId);
    if (!next.has(key)) next.set(key, { profileId, modelId, supportsImageInput, reasoningEfforts: efforts, supportsReasoning });
  }
  cache = next;
}

/** 清空缓存（测试用；生产路径不调用）。 */
export function clearProviderDeclarations(): void {
  cache = new Map();
}

/** 同步查表：无缓存条目 → undefined（= 未知，调用方 fail-closed）。 */
export const lookupProviderDeclaration: ProviderDeclarationLookup = (modelId: string, profileId?: string) => {
  if (!profileId) return undefined;
  const entry = cache.get(cacheKey(String(profileId).trim(), String(modelId || '').trim()));
  if (!entry) return undefined;
  return { reasoningEfforts: entry.reasoningEfforts, supportsImageInput: entry.supportsImageInput, supportsReasoning: entry.supportsReasoning };
};

/** 注册到 ai/model-capabilities 的注入缝（幂等）。 */
export function registerProviderDeclarationCache(): void {
  registerProviderDeclarationLookup(lookupProviderDeclaration);
}

/** 仅供诊断/测试读取快照。 */
export function providerDeclarationSnapshot(): CachedDeclaration[] {
  return [...cache.values()];
}
