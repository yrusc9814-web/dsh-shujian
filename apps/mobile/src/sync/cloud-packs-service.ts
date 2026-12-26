/**
 * R2 云书包客户端编排（T-M4-B4）：清单 diff / 下载入库 / 文案格式化。
 *
 * - 纯函数（diff / 格式化）零副作用，直接单测；
 * - `downloadAndApplyCloudPack` 复用 `book-pack-store.upsertBookPack` 的
 *   单事务三态升级（inserted / unchanged / upgraded），事务尾自动
 *   `replayDeferredBookStates`，绝不自己写 SQL；
 * - 401 清 Token 只清安全存储，绝不动 SQLite 学习数据；
 * - 避免循环依赖：本文件可导入 club-session-service，反向绝不导入。
 */
import { getErrorCopy, parseAndNormalizeBookPack, ERROR_CODES, type BookPack, type ErrorCode } from '@glint/core';

import type { SqliteDriver } from '../db/driver';
import { importGlintJsonPack } from '../db/book-importer';
import type {
  BookPackUpsertAction,
  BookPackUpsertSummary,
} from '../db/book-pack-store';
import type { SecretKeyValueStore } from '../ai/ai-config-store';
import {
  ClubApiClient,
  type ClubApiError,
  type ClubApiResult,
  type CloudPackManifest,
  type CloudPackManifestEntry,
} from './club-api-client';
import {
  clearClubSessionToken,
  readClubServerUrl,
  readClubSessionToken,
} from './club-config-store';
import type { ClubServiceOptions } from './club-session-service';

// 类型再导出（index.ts 统一从这里取，避免同名歧义）。
export type { CloudPackManifest, CloudPackManifestEntry };

/** 云端书包对应的本地书行。 */
export interface CloudPackLocalBook {
  readonly id: string;
  readonly packId: string | null;
  readonly packVersion: number | null;
}

/** 云端与本地书包对比状态。 */
export type CloudPackDiffStatus = 'not_installed' | 'update_available' | 'installed';

/** 单条对比结果。 */
export interface CloudPackDiffItem {
  readonly entry: CloudPackManifestEntry;
  readonly status: CloudPackDiffStatus;
  readonly localBookId: string | null;
  readonly localPackVersion: number | null;
  readonly versionTransitionLabel: string | null;
}

/** 云端清单获取成功。 */
export interface CloudPackManifestSuccess {
  readonly ok: true;
  readonly manifest: CloudPackManifest;
}

/** 下载入库成功。 */
export interface CloudPackApplySuccess {
  readonly ok: true;
  readonly bookId: string;
  readonly packId: string;
  readonly packVersion: number;
  readonly action: BookPackUpsertAction;
  readonly title: string;
  readonly summary: BookPackUpsertSummary;
}

/** 下载入库结果。 */
export type CloudPackApplyOutcome = CloudPackApplySuccess | ClubApiError;

/** 保留 1 位小数并去掉尾随 `.0`。 */
function trim1(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const text = rounded.toFixed(1);
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/**
 * 云端清单与本机书房对比（保持 manifestPacks 原顺序）。
 *
 * - 本地无此 packId → `not_installed`；
 * - 本地版本更低（含本地 packVersion 为 null）→ `update_available`；
 * - 同版本或本地更高（不降级）→ `installed`；
 * - 本地 packId 为 null（纯本地导入）不参与对比。
 */
export function diffCloudPacksWithLibrary(
  manifestPacks: readonly CloudPackManifestEntry[],
  localBooks: readonly CloudPackLocalBook[],
): CloudPackDiffItem[] {
  const byPackId = new Map<string, CloudPackLocalBook>();
  for (const book of localBooks) {
    if (book.packId !== null && book.packId.length > 0 && !byPackId.has(book.packId)) {
      byPackId.set(book.packId, book);
    }
  }
  return manifestPacks.map((entry) => {
    const local = byPackId.get(entry.packId);
    if (local === undefined) {
      return {
        entry,
        status: 'not_installed',
        localBookId: null,
        localPackVersion: null,
        versionTransitionLabel: null,
      };
    }
    const localVersion = local.packVersion ?? 0;
    if (entry.packVersion > localVersion) {
      return {
        entry,
        status: 'update_available',
        localBookId: local.id,
        localPackVersion: localVersion,
        versionTransitionLabel: `v${localVersion} → v${entry.packVersion}`,
      };
    }
    return {
      entry,
      status: 'installed',
      localBookId: local.id,
      localPackVersion: local.packVersion,
      versionTransitionLabel: null,
    };
  });
}

/** 字节数人性化：`0 B` / `512 B` / `12.5 KB` / `3.2 MB`。 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${trim1(bytes / 1024)} KB`;
  }
  return `${trim1(bytes / (1024 * 1024))} MB`;
}

/** 云端书包条目的一行摘要。 */
export function formatCloudPackMeta(entry: CloudPackManifestEntry): string {
  return `v${entry.packVersion} · ${entry.chapterCount} 章 · ${entry.questionCount} 题 · ${formatByteSize(entry.sizeBytes)}`;
}

/** 云端书包应用后的 Toast 文案（按 upsert 三态区分）。 */
export function describeCloudPackApplyToast(input: {
  action: BookPackUpsertAction;
  title: string;
  packVersion: number;
}): string {
  if (input.action === 'inserted') {
    return `《${input.title}》已加入书房`;
  }
  if (input.action === 'upgraded') {
    return `《${input.title}》已升级至 v${input.packVersion}，历史进度与批注已无损对齐`;
  }
  return `《${input.title}》已是 v${input.packVersion}，无需重复下载`;
}

/**
 * 拉取云端书包清单。
 *
 * 401 清 Token（吞异常）；成功返回 `{ ok: true, manifest }`。
 */
export async function fetchCloudPackManifest(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  options?: ClubServiceOptions,
): Promise<CloudPackManifestSuccess | ClubApiError> {
  const serverUrl = await readClubServerUrl(driver);
  const token = await readClubSessionToken(secretStore);
  if (serverUrl === null || token === null) {
    return {
      ok: false,
      kind: 'not_bound',
      status: null,
      errorCode: 'auth.not_bound',
      message: '当前尚未加入书院',
      lockedUntilMs: null,
    };
  }
  let client: ClubApiClient;
  try {
    client = new ClubApiClient({
      baseUrl: serverUrl,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch {
    return {
      ok: false,
      kind: 'not_bound',
      status: null,
      errorCode: 'auth.not_bound',
      message: '当前尚未加入书院',
      lockedUntilMs: null,
    };
  }
  let result: ClubApiResult<{ updatedAtMs: number | null; packs: readonly CloudPackManifestEntry[] }>;
  try {
    result = await client.packsManifest(token);
  } catch {
    return {
      ok: false,
      kind: 'network',
      status: null,
      errorCode: null,
      message: '网络未连通，请稍后重试',
      lockedUntilMs: null,
    };
  }
  if (!result.ok && result.kind === 'unauthorized') {
    try {
      await clearClubSessionToken(secretStore);
    } catch {
      // 清 Token 失败也绝不抛、绝不动 SQLite 学习数据。
    }
  }
  if (!result.ok) {
    return result;
  }
  return {
    ok: true,
    manifest: { ok: true, updatedAtMs: result.data.updatedAtMs, packs: result.data.packs },
  };
}

/**
 * 下载云端书包并入库（T-VAN-318 统一纯题包分流，历史进度 / 批注无损）。
 *
 * 完整书包与纯题包共用 `importGlintJsonPack` 的分流规则：
 * - 完整书包 → `upsertBookPack` 三态升级（单事务 + 延迟重放）；
 * - 纯题包 → 统一 bind 分流（保护活跃本地正文，书包壳自动复活）。
 *
 * 失败一律返回温和错误，绝不抛错、绝不留半本书。
 */
export async function downloadAndApplyCloudPack(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
  packId: string,
  options?: ClubServiceOptions & { readonly nowMs?: number },
): Promise<CloudPackApplyOutcome> {
  const serverUrl = await readClubServerUrl(driver);
  const token = await readClubSessionToken(secretStore);
  if (serverUrl === null || token === null) {
    return {
      ok: false,
      kind: 'not_bound',
      status: null,
      errorCode: 'auth.not_bound',
      message: '当前尚未加入书院',
      lockedUntilMs: null,
    };
  }
  let client: ClubApiClient;
  try {
    client = new ClubApiClient({
      baseUrl: serverUrl,
      ...(options?.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch {
    return {
      ok: false,
      kind: 'not_bound',
      status: null,
      errorCode: 'auth.not_bound',
      message: '当前尚未加入书院',
      lockedUntilMs: null,
    };
  }
  let downloaded: ClubApiResult<{
    packId: string;
    rawText: string;
    packVersionHeader: string | null;
    etag: string | null;
  }>;
  try {
    downloaded = await client.downloadPack(token, packId);
  } catch {
    return {
      ok: false,
      kind: 'network',
      status: null,
      errorCode: null,
      message: '网络未连通，请稍后重试',
      lockedUntilMs: null,
    };
  }
  if (!downloaded.ok && downloaded.kind === 'unauthorized') {
    try {
      await clearClubSessionToken(secretStore);
    } catch {
      // 吞异常。
    }
    return downloaded;
  }
  if (!downloaded.ok) {
    return downloaded;
  }

  // 解析原始 JSON 正文。
  let raw: unknown;
  try {
    raw = JSON.parse(downloaded.data.rawText) as unknown;
  } catch {
    return {
      ok: false,
      kind: 'invalid_response',
      status: 200,
      errorCode: 'import.glint_json_invalid',
      message: '云端书包内容不完整，请稍后重试',
      lockedUntilMs: null,
    };
  }

  // 严格校验 + 归一化（Zod）。
  let packIdFromPack: string;
  let title: string;
  let normalizedPack: BookPack | null = null;
  try {
    const parsed = parseAndNormalizeBookPack(raw);
    packIdFromPack = parsed.pack.packId;
    title = parsed.pack.book.title;
    normalizedPack = parsed.pack;
  } catch {
    return {
      ok: false,
      kind: 'invalid_response',
      status: 200,
      errorCode: 'import.glint_json_invalid',
      message: '云端书包内容不完整，请稍后重试',
      lockedUntilMs: null,
    };
  }
  if (packIdFromPack !== packId) {
    return {
      ok: false,
      kind: 'invalid_response',
      status: 200,
      errorCode: 'import.pack_id_mismatch',
      message: getErrorCopy('import.pack_id_mismatch').message,
      lockedUntilMs: null,
    };
  }

  // 入库（T-VAN-318 统一分流）：与 JSON 导入共用 `importGlintJsonPack`——
  // 完整书包走 `upsertBookPack` 三态升级；纯题包走统一 bind 分流
  //（保护活跃本地正文，归档旧壳历史由 bind 迁移）。
  try {
    const outcome = await importGlintJsonPack(driver, raw, {
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
    if (outcome.kind === 'needs_binding') {
      // 云端下载没有「选择绑定目标」的交互：纯题包且无法自动定位目标时
      // 按下载失败温和返回，原有数据不受影响。
      return {
        ok: false,
        kind: 'invalid_response',
        status: 200,
        errorCode: 'import.pack_id_mismatch',
        message: '这个题包无法自动匹配到书房里的书，请在书房内导入并选择目标书籍',
        lockedUntilMs: null,
      };
    }
    let result: {
      readonly bookId: string;
      readonly packId: string;
      readonly packVersion: number;
      readonly action: BookPackUpsertAction;
      readonly summary: BookPackUpsertSummary;
    };
    if (outcome.kind === 'upserted') {
      // 完整书包 / 独立题包：透传 upsertBookPack 的真实落库摘要。
      result = {
        bookId: outcome.bookId,
        packId: outcome.packId,
        packVersion: outcome.packVersion,
        action: outcome.action,
        summary: outcome.summary,
      };
    } else {
      const binding = outcome.binding;
      // 纯题包绑定：章节数 / 题卡数按 binding 真实值汇报（不再归零）。
      result = {
        bookId: binding.bookId,
        packId: binding.packId,
        packVersion: binding.packVersion,
        action: binding.upgraded ? 'upgraded' : 'inserted',
        summary: {
          chapters: binding.chapterCount,
          questions: binding.questionCount,
          knowledgeCards: binding.cardCount,
          inspirations: normalizedPack?.inspirations.length ?? 0,
          roleplayScenarios: normalizedPack?.roleplayScenarios.length ?? 0,
          archivedChapters: 0,
          archivedQuestions: binding.upgrade.archived,
          staleQuestions: binding.upgrade.stale,
          detachedHighlights: 0,
        } satisfies BookPackUpsertSummary,
      };
    }
    return {
      ok: true,
      bookId: result.bookId,
      packId: result.packId,
      packVersion: result.packVersion,
      action: result.action,
      title,
      summary: result.summary,
    };
  } catch (error) {
    // Error 带可用 `code` 字段则保留（如版本降级等业务码），否则回退通用码。
    const rawCode =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof (error as { code?: unknown }).code === 'string' &&
      (error as { code: string }).code.length > 0
        ? (error as { code: string }).code
        : null;
    const errorCode: ErrorCode =
      rawCode !== null && ERROR_CODES.includes(rawCode as ErrorCode)
        ? (rawCode as ErrorCode)
        : 'import.corrupted_file';
    return {
      ok: false,
      kind: 'invalid_response',
      status: 200,
      errorCode,
      message: '书包保存到本机时遇到问题，原有数据未受影响',
      lockedUntilMs: null,
    };
  }
}
