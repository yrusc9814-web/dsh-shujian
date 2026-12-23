/**
 * 书包 API（T-M4-B2）：manifest 读取、书包下载（流式透传）与管理员上传。
 *
 * 安全：packId 白名单字符 + 长度 + 禁止 `..`，杜绝路径穿越；下载不 JSON.parse 整包。
 */

import { parseAndNormalizeBookPack } from '@glint/core/book-pack';
import { Hono } from 'hono';

import { resolveBookPacksStore } from './d1-pack-store';
import { errorResponse, sha256HexBytes } from './http';
import type { AppEnv } from './types';

/** packId 安全校验：1-80 位字母数字与 `._-`，且禁止 `..`（R2 key 拼接防穿越）。 */
const PACK_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;

function isSafePackId(packId: string): boolean {
  return PACK_ID_PATTERN.test(packId) && !packId.includes('..');
}

/** manifest 单条目。 */
interface ManifestEntry {
  packId: string;
  packVersion: number;
  title: string;
  author: string;
  kind: string;
  subtitle: string | null;
  summary: string | null;
  cover: Record<string, unknown> | {};
  questionCount: number;
  /** 客观题数（single_choice / true_false），与冲榜赛抽题口径一致；旧 manifest 可缺失。 */
  objectiveQuestionCount?: number;
  chapterCount: number;
  cardCount: number;
  sizeBytes: number;
  sha256: string;
  updatedAtMs: number;
}

/** manifest 文件结构。 */
interface ManifestFile {
  updatedAtMs: number;
  packs: ManifestEntry[];
}

/** 书包存储未配置时统一 503。 */
function storageMissing(): Response {
  return Response.json({ ok: false, errorCode: 'sync.failed_retry', message: '书包存储未配置。' }, { status: 503 });
}

/** 创建 /api/v1/packs 子应用（requireAuth 已在挂载点之上）。 */
export function createPackRoutes() {
  const packs = new Hono<AppEnv>();

  // -- GET /packs/manifest（先注册，避免与 /:packId 冲突）------------------------
  packs.get('/manifest', async (c) => {
    const bucket = resolveBookPacksStore(c.env);
    if (bucket === undefined) {
      return storageMissing();
    }
    const object = await bucket.get('manifest.json');
    if (object === null) {
      return c.json({ ok: true, updatedAtMs: null, packs: [] });
    }
    try {
      const text = await object.text();
      const parsed = JSON.parse(text) as Partial<ManifestFile>;
      if (
        typeof parsed.updatedAtMs !== 'number' ||
        !Array.isArray(parsed.packs)
      ) {
        throw new Error('manifest format');
      }
      return c.json({ ok: true, updatedAtMs: parsed.updatedAtMs, packs: parsed.packs });
    } catch {
      // manifest 格式异常：回退空清单，不让书院页不可用。
      return c.json({ ok: true, updatedAtMs: null, packs: [] });
    }
  });

  // -- GET /packs/:packId ------------------------------------------------------
  packs.get('/:packId', async (c) => {
    const packId = c.req.param('packId');
    if (!isSafePackId(packId)) {
      return errorResponse(400, 'import.glint_json_invalid');
    }
    const bucket = resolveBookPacksStore(c.env);
    if (bucket === undefined) {
      return storageMissing();
    }
    const object = await bucket.get('packs/' + packId + '.glint.json');
    if (object === null) {
      return errorResponse(404, 'import.corrupted_file');
    }
    // 流式透传原始字节：不 JSON.parse 整包，packVersion 从 customMetadata 取。
    const packVersion = object.customMetadata?.packVersion;
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'x-glint-pack-id': packId,
    };
    if (object.httpEtag !== undefined && object.httpEtag !== null) {
      headers.etag = object.httpEtag;
    }
    if (packVersion !== undefined && packVersion !== null) {
      headers['x-glint-pack-version'] = String(packVersion);
    }
    return new Response(object.body, { status: 200, headers });
  });

  return packs;
}

/** 创建 /api/v1/admin/packs 子应用（requireAuth + requireAdmin 已在挂载点之上）。 */
export function createAdminPackRoutes() {
  const adminPacks = new Hono<AppEnv>();

  // -- PUT /admin/packs/:packId -------------------------------------------------
  adminPacks.put('/:packId', async (c) => {
    const packId = c.req.param('packId');
    if (!isSafePackId(packId)) {
      return errorResponse(400, 'import.glint_json_invalid');
    }
    const bucket = resolveBookPacksStore(c.env);
    if (bucket === undefined) {
      return storageMissing();
    }
    const nowMs = c.var.now();

    // 读取原始字节并解码（容忍非法 UTF-8 序列，交给 JSON.parse 判失败）。
    const rawBytes = new Uint8Array(await c.req.arrayBuffer());
    const rawText = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(rawBytes);
    let parsedJson: unknown;
    try {
      if (rawText.trim().length === 0) {
        throw new Error('empty body');
      }
      parsedJson = JSON.parse(rawText);
    } catch {
      return errorResponse(400, 'import.glint_json_invalid');
    }

    let pack;
    try {
      const parsed = parseAndNormalizeBookPack(parsedJson);
      pack = parsed.pack;
    } catch {
      return errorResponse(400, 'import.glint_json_invalid');
    }
    if (pack.packId !== packId) {
      return errorResponse(400, 'import.pack_id_mismatch');
    }

    // 版本降级保护：manifest 里已有更高版本的该书包则拒绝。
    let manifest: ManifestFile = { updatedAtMs: nowMs, packs: [] };
    const manifestObject = await bucket.get('manifest.json');
    if (manifestObject !== null) {
      try {
        const parsedManifest = JSON.parse(await manifestObject.text()) as Partial<ManifestFile>;
        if (typeof parsedManifest.updatedAtMs === 'number' && Array.isArray(parsedManifest.packs)) {
          manifest = { updatedAtMs: parsedManifest.updatedAtMs, packs: parsedManifest.packs };
        }
      } catch {
        // manifest 损坏：按空清单处理（允许重新上传建立 manifest）。
      }
    }
    const existingEntry = manifest.packs.find((entry) => entry.packId === packId);
    if (existingEntry !== undefined && pack.packVersion < existingEntry.packVersion) {
      return errorResponse(409, 'import.pack_version_downgrade');
    }

    const sha256 = await sha256HexBytes(rawBytes);
    await bucket.put('packs/' + packId + '.glint.json', rawBytes, {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
      customMetadata: { packId, packVersion: String(pack.packVersion), sha256 },
    });

    const entry: ManifestEntry = {
      packId,
      packVersion: pack.packVersion,
      title: pack.book.title,
      author: pack.book.author,
      kind: pack.book.kind,
      subtitle: pack.book.subtitle ?? null,
      summary: pack.book.summary ?? null,
      cover: pack.book.cover ?? {},
      questionCount: pack.questions.length,
      objectiveQuestionCount: pack.questions.filter(
        (question) => question.type === 'single_choice' || question.type === 'true_false',
      ).length,
      chapterCount: pack.chapters?.length ?? 0,
      cardCount: pack.knowledgeCards.length,
      sizeBytes: rawBytes.byteLength,
      sha256,
      updatedAtMs: nowMs,
    };
    const nextPacks = [entry, ...manifest.packs.filter((item) => item.packId !== packId)]
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.packId.localeCompare(b.packId));
    manifest = { updatedAtMs: nowMs, packs: nextPacks };
    await bucket.put('manifest.json', JSON.stringify(manifest), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });

    return c.json({ ok: true, entry });
  });

  return adminPacks;
}
