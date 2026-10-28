/**
 * tests/ai-provider-profile-scope.test.ts — 能力作用域在生产写读路径上的闭环验证。
 *
 * 真实根因（MAJOR-4）：provider declaration 的缓存键必须至少是 profileId + modelId；
 * 只按 modelId 建键会让两个 Profile 的同名模型互相覆盖（first-wins）/串用能力。
 *
 * 本文件走**生产路径**而不是手工 setProviderDeclarations：
 *   Prisma(AiProviderModel 双 Profile 同名模型) → refreshProviderDeclarationCache（DB → 同步缓存）
 *   → resolveReasoningCapability / modelSupportsImageInputFromProvider（作用域隔离，fail-closed）
 *   → freezeReasoningCapability（在途请求快照冻结：目录变化不改写在途请求）
 *   → buildPiModelBackend（SDK 面，含 SDK clamp 真值）
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { refreshProviderDeclarationCache } from '../backend/src/modules/ai-profiles/service.js';
import { buildPiModelBackend } from '../backend/src/modules/ai-assistant/pi-adapter/model-backend.js';
import { freezeReasoningCapability, modelSupportsImageInputFromProvider, resolveReasoningCapability } from '../backend/src/modules/ai/model-capabilities.js';
import { clearProviderDeclarations, lookupProviderDeclaration, registerProviderDeclarationCache } from '../backend/src/modules/ai/providers/provider-declaration-cache.js';
import { copySchemaTemplateTo } from './schema-template.js';

const SHARED_MODEL = 'shared-catalog-model';
const roots: string[] = [];
const clients: PrismaClient[] = [];

/** 建库 + 双 Profile（同名模型声明不同：A 支持图片与 low/high/max；B 不支持图片且只有 low）。 */
async function fixture() {
  const root = join(tmpdir(), `sheep-scope-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'scope.sqlite');
  copySchemaTemplateTo(database);
  const prisma = new PrismaClient({ datasources: { db: { url: `file:${database}` } } });
  clients.push(prisma);

  const profileA = await prisma.aiProviderProfile.create({
    data: { name: 'Scope A', normalizedName: 'scope a', apiUrl: 'https://scope-a.example.invalid/v1', apiType: 'chat-completions', credentialRef: `scope-a-${randomUUID()}`, defaultModel: SHARED_MODEL, enabled: true, catalogFetchedAt: new Date(), catalogStale: false },
  });
  const profileB = await prisma.aiProviderProfile.create({
    data: { name: 'Scope B', normalizedName: 'scope b', apiUrl: 'https://scope-b.example.invalid/v1', apiType: 'chat-completions', credentialRef: `scope-b-${randomUUID()}`, defaultModel: SHARED_MODEL, enabled: true, catalogFetchedAt: new Date(), catalogStale: false },
  });
  // 两份同名模型的真实能力声明（正是上一代理修复的 DB 行形状）。
  const now = new Date();
  await prisma.aiProviderModel.create({
    data: { profileId: profileA.id, modelId: SHARED_MODEL, position: 0, available: true, firstSeenAt: now, lastSeenAt: now, supportsImageInput: true, reasoningEfforts: JSON.stringify(['low', 'high', 'max']), supportsReasoning: true },
  });
  await prisma.aiProviderModel.create({
    data: { profileId: profileB.id, modelId: SHARED_MODEL, position: 0, available: true, firstSeenAt: now, lastSeenAt: now, supportsImageInput: false, reasoningEfforts: JSON.stringify(['low']), supportsReasoning: true },
  });

  return { prisma, profileA, profileB };
}

beforeEach(() => {
  clearProviderDeclarations();
  registerProviderDeclarationCache();
});

afterEach(async () => {
  clearProviderDeclarations();
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('能力作用域生产路径：两个 Profile 的同名模型严格隔离', () => {
  it('refresh(DB) → 缓存保留两行；scope 决定各自的能力（图片 false fail-closed、档位集合隔离）', async () => {
    const { prisma, profileA, profileB } = await fixture();
    // 生产写路径：从 DB 全量刷新同步缓存（不是测试手工注入）。
    await refreshProviderDeclarationCache(prisma);

    // 两个 Profile 的声明都必须存在（旧实现 first-wins 会丢 B）。
    const rows = await prisma.aiProviderModel.findMany({ where: { modelId: SHARED_MODEL }, select: { profileId: true } });
    expect(rows).toHaveLength(2);
    expect(lookupProviderDeclaration(SHARED_MODEL, profileA.id)).toMatchObject({ supportsImageInput: true, reasoningEfforts: ['low', 'high', 'max'] });
    expect(lookupProviderDeclaration(SHARED_MODEL, profileB.id)).toMatchObject({ supportsImageInput: false, reasoningEfforts: ['low'] });

    // 图片能力按 Profile 隔离（无 profile fail-closed，绝不借用别处声明）。
    expect(modelSupportsImageInputFromProvider(SHARED_MODEL, profileA.id)).toBe(true);
    expect(modelSupportsImageInputFromProvider(SHARED_MODEL, profileB.id)).toBe(false);
    expect(modelSupportsImageInputFromProvider(SHARED_MODEL)).toBe(false);

    // 推理档位按 Profile 隔离：B 只有 low，读不到 A 的 max/high。
    expect(resolveReasoningCapability(SHARED_MODEL, profileA.id).supported).toEqual(['low', 'high', 'max']);
    expect(resolveReasoningCapability(SHARED_MODEL, profileB.id).supported).toEqual(['low']);
    expect(resolveReasoningCapability(SHARED_MODEL, profileA.id).isSupported('max')).toBe(true);
    expect(resolveReasoningCapability(SHARED_MODEL, profileB.id).isSupported('max')).toBe(false);
    // 无 profile（legacy / 无作用域）→ 读不到任何 Provider 声明；同名模型在此 fail-closed 到 off-only。
    expect(resolveReasoningCapability(SHARED_MODEL).supported).toEqual(['off']);
  });

  it('DB refresh 变更声明 → 新解析读新值；已冻结的在途能力快照不被改写', async () => {
    const { prisma, profileA, profileB } = await fixture();
    await refreshProviderDeclarationCache(prisma);

    // 在途请求：解析一次 + freeze（请求级快照语义，随请求携带）。
    const frozenInFlight = freezeReasoningCapability(resolveReasoningCapability(SHARED_MODEL, profileA.id));
    expect(frozenInFlight.supported).toEqual(['low', 'high', 'max']);

    // DB 侧能力变化：A 缩减为仅 low（同模型跨 Profile 互不影响，B 不变）。
    await prisma.aiProviderModel.update({ where: { profileId_modelId: { profileId: profileA.id, modelId: SHARED_MODEL } }, data: { reasoningEfforts: JSON.stringify(['low']) } });
    await refreshProviderDeclarationCache(prisma);

    // 已冻结快照绝不随目录变化改写。
    expect(frozenInFlight.supported).toEqual(['low', 'high', 'max']);
    expect(frozenInFlight.reasoning).toBe(true);
    // 新请求解析读新值（A 已缩为 low；B 始终 low）。
    expect(resolveReasoningCapability(SHARED_MODEL, profileA.id).supported).toEqual(['low']);
    expect(resolveReasoningCapability(SHARED_MODEL, profileB.id).supported).toEqual(['low']);
  });

  it('SDK 面：max 在 A 保持 max、在 B 被限制在 low；冻结快照走 wireMapping 不被目录改写', async () => {
    const { prisma, profileA, profileB } = await fixture();
    await refreshProviderDeclarationCache(prisma);
    const config = (apiUrl: string) => ({ url: apiUrl, apiKey: 'k', model: SHARED_MODEL, protocol: 'chat-completions' });
    const backendA = buildPiModelBackend(config('https://scope-a.example.invalid/v1'), { profileId: profileA.id });
    const backendB = buildPiModelBackend(config('https://scope-b.example.invalid/v1'), { profileId: profileB.id });
    expect(getSupportedThinkingLevels(backendA.model)).toEqual(['low', 'high', 'max']);
    expect(getSupportedThinkingLevels(backendB.model)).toEqual(['low']);
    expect(clampThinkingLevel(backendA.model, 'max')).toBe('max');
    expect(clampThinkingLevel(backendB.model, 'max')).toBe('low');
    // 无作用域（legacy / 未注入 Profile）：不借用任何声明能力。
    const backendNoScope = buildPiModelBackend(config('https://scope-a.example.invalid/v1'));
    expect(getSupportedThinkingLevels(backendNoScope.model)).toEqual(['off']);

    // 冻结快照接 Pi model：能力声明改变不改写已冻结请求的 wire mapping。
    const frozenA = freezeReasoningCapability(resolveReasoningCapability(SHARED_MODEL, profileA.id));
    const frozenBackendA = buildPiModelBackend(config('https://scope-a.example.invalid/v1'), { profileId: profileA.id, reasoningCapability: frozenA });
    await prisma.aiProviderModel.update({ where: { profileId_modelId: { profileId: profileA.id, modelId: SHARED_MODEL } }, data: { reasoningEfforts: JSON.stringify(['low']) } });
    await refreshProviderDeclarationCache(prisma);
    expect(getSupportedThinkingLevels(frozenBackendA.model)).toEqual(['low', 'high', 'max']);
    expect(clampThinkingLevel(frozenBackendA.model, 'max')).toBe('max');
    // 未冻结的新构造读新目录（缩为 low，max 向下收敛）。
    const refreshed = buildPiModelBackend(config('https://scope-a.example.invalid/v1'), { profileId: profileA.id });
    expect(getSupportedThinkingLevels(refreshed.model)).toEqual(['low']);
    expect(clampThinkingLevel(refreshed.model, 'max')).toBe('low');
  });
});
