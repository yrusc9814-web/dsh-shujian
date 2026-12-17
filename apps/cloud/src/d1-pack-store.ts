/**
 * 纯 D1 分块书包存储适配器（T-M4-B5b）。
 *
 * 目标：在没有 R2 绑定的情况下用 D1 提供与 R2 对象存储等价的最小表面，
 * 让书包 API / 冲榜赛路由保持既有 HTTP 契约 100% 兼容：
 * - 每个对象按 `256KB` 分块写入 `d1_book_pack_chunks`，避免 D1 单条 SQL
 *   参数体积上限（1MB）；
 * - 元数据（大小 / etag / customMetadata / 更新时间）落在 `d1_book_pack_objects`；
 * - `put()` 通过一次 `db.batch()`（事务）原子替换旧分块与元数据；
 * - `get()` 拼装分块并返回与 R2ObjectBody 兼容的读取表面（body/text/json/...）。
 *
 * 后端选择规则（`resolveBookPacksStore`）：
 * 1. 显式绑定了 `BOOK_PACKS` → 原样返回（既有 R2 / R2Stub 测试 100% 兼容）；
 * 2. 否则 `BOOK_PACKS_BACKEND === 'd1'` → 返回基于 `env.DB` 的 D1 适配器；
 * 3. 否则返回 `undefined`（未配置书包存储，路由保持 503）。
 */

import type { CloudEnv } from './types';

/** 单个分块最大字节数（256KB，给 D1 参数上限留足余量）。 */
export const D1_BOOK_PACK_CHUNK_SIZE_BYTES = 256 * 1024;

/** `put()` 支持的输入类型（与 R2 put 的常用子集保持一致）。 */
export type BookPackPutValue = Uint8Array | ArrayBuffer | ArrayBufferView | string;

/** `put()` 可选项（仅保存 customMetadata；httpMetadata 不落库）。 */
export interface BookPackPutOptions {
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

/** `get()` 返回的对象表面（与 packs.ts / sprints.ts 实际使用的 R2ObjectBody 字段对齐）。 */
export interface BookPackStoredObject {
  readonly key: string;
  readonly size: number;
  /** 不带引号的 etag。 */
  readonly etag: string;
  /** 带双引号的 HTTP ETag（直接写入响应 `etag` 头）。 */
  readonly httpEtag: string;
  readonly uploaded: Date;
  readonly customMetadata?: Record<string, string>;
  /** `Uint8Array` 可直接作为 `new Response(body)` 的 BodyInit。 */
  readonly body: Uint8Array | ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}

/** 路由层使用的最小书包存储接口。 */
export interface BookPackStore {
  get(key: string): Promise<BookPackStoredObject | null>;
  put(key: string, value: BookPackPutValue, options?: BookPackPutOptions): Promise<unknown>;
}

interface PackObjectMetaRow {
  size_bytes: number;
  http_etag: string;
  custom_metadata_json: string;
  updated_at_ms: number;
}

interface PackChunkRow {
  chunk_index: number;
  data: unknown;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 字节数组转小写 hex。 */
function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** 把 put() 输入归一化为独立的字节副本。 */
function toBytes(value: BookPackPutValue): Uint8Array {
  if (typeof value === 'string') {
    return encoder.encode(value);
  }
  if (value instanceof Uint8Array) {
    return value.slice();
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  throw new TypeError(`D1BookPackStore.put: 不支持的输入类型 ${Object.prototype.toString.call(value)}`);
}

/** 把 D1 / node:sqlite 读回的 BLOB 值归一化为 Uint8Array（防御多种驱动返回形态）。 */
function toChunkBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value as number[]);
  }
  if (typeof value === 'string') {
    return encoder.encode(value);
  }
  throw new TypeError(`D1BookPackStore.get: 无法识别的分块数据类型 ${Object.prototype.toString.call(value)}`);
}

/** 基于 D1 的分块书包存储适配器。 */
export class D1BookPackStore implements BookPackStore {
  constructor(private readonly db: D1Database) {}

  async get(key: string): Promise<BookPackStoredObject | null> {
    const meta = await this.db
      .prepare(
        'SELECT size_bytes, http_etag, custom_metadata_json, updated_at_ms FROM d1_book_pack_objects WHERE object_key = ?',
      )
      .bind(key)
      .first<PackObjectMetaRow>();
    if (meta === null) {
      return null;
    }

    const chunkResult = await this.db
      .prepare('SELECT chunk_index, data FROM d1_book_pack_chunks WHERE object_key = ? ORDER BY chunk_index ASC')
      .bind(key)
      .all<PackChunkRow>();
    const chunks = chunkResult.results;

    // 校验分块序号从 0 连续递增（损坏时快速失败，避免静默返回错误内容）。
    for (let index = 0; index < chunks.length; index += 1) {
      if (Number(chunks[index]?.chunk_index) !== index) {
        throw new Error(`D1BookPackStore.get: 对象 ${key} 的分块序号不连续`);
      }
    }

    const parts = chunks.map((chunk) => toChunkBytes(chunk.data));
    for (const part of parts) {
      if (part.byteLength > D1_BOOK_PACK_CHUNK_SIZE_BYTES) {
        throw new Error(
          `D1BookPackStore.get: 对象 ${key} 存在超过 ${D1_BOOK_PACK_CHUNK_SIZE_BYTES} 字节的分块`,
        );
      }
    }

    const rawSize = meta.size_bytes as unknown;
    const expectedSize = typeof rawSize === 'bigint' ? Number(rawSize) : rawSize;
    if (typeof expectedSize !== 'number' || !Number.isSafeInteger(expectedSize) || expectedSize < 0) {
      throw new Error(`D1BookPackStore.get: 对象 ${key} 的元数据 size_bytes 非法`);
    }

    const totalBytes = parts.reduce((sum, part) => sum + part.byteLength, 0);
    if (totalBytes !== expectedSize) {
      throw new Error(
        `D1BookPackStore.get: 对象 ${key} 的分块总字节数（${totalBytes}）与元数据记录的大小（${expectedSize}）不一致`,
      );
    }

    const bytes = new Uint8Array(expectedSize);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }

    const httpEtag = meta.http_etag;
    const etag = httpEtag.startsWith('"') && httpEtag.endsWith('"') ? httpEtag.slice(1, -1) : httpEtag;
    let parsedCustomMetadata: unknown;
    try {
      parsedCustomMetadata = JSON.parse(meta.custom_metadata_json);
    } catch {
      throw new Error(`D1BookPackStore.get: 对象 ${key} 的 custom_metadata_json 不是合法 JSON`);
    }
    if (
      typeof parsedCustomMetadata !== 'object'
      || parsedCustomMetadata === null
      || Array.isArray(parsedCustomMetadata)
    ) {
      throw new Error(`D1BookPackStore.get: 对象 ${key} 的 custom_metadata_json 不是对象`);
    }
    const customMetadata = parsedCustomMetadata as Record<string, string>;

    return {
      key,
      size: expectedSize,
      etag,
      httpEtag,
      uploaded: new Date(Number(meta.updated_at_ms)),
      customMetadata,
      body: bytes,
      async arrayBuffer(): Promise<ArrayBuffer> {
        return bytes.slice().buffer;
      },
      async text(): Promise<string> {
        return decoder.decode(bytes);
      },
      async json<T = unknown>(): Promise<T> {
        return JSON.parse(decoder.decode(bytes)) as T;
      },
    };
  }

  async put(key: string, value: BookPackPutValue, options: BookPackPutOptions = {}): Promise<{
    key: string;
    size: number;
    etag: string;
    httpEtag: string;
    uploaded: Date;
  }> {
    const bytes = toBytes(value);
    const digestHex = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    const etag = digestHex.slice(0, 32);
    const httpEtag = `"${etag}"`;
    const customMetadataJson = JSON.stringify(options?.customMetadata ?? {});
    const updatedAtMs = Date.now();

    // 空数据也写入 1 个 0 字节分块，保证「至少 1 个 chunk」的不变式。
    const chunkCount = Math.max(1, Math.ceil(bytes.byteLength / D1_BOOK_PACK_CHUNK_SIZE_BYTES));
    const statements: D1PreparedStatement[] = [
      this.db.prepare('DELETE FROM d1_book_pack_chunks WHERE object_key = ?').bind(key),
      this.db
        .prepare(
          'INSERT OR REPLACE INTO d1_book_pack_objects (object_key, size_bytes, http_etag, custom_metadata_json, updated_at_ms) '
            + 'VALUES (?, ?, ?, ?, ?)',
        )
        .bind(key, bytes.byteLength, httpEtag, customMetadataJson, updatedAtMs),
    ];
    for (let index = 0; index < chunkCount; index += 1) {
      const start = index * D1_BOOK_PACK_CHUNK_SIZE_BYTES;
      const end = Math.min(start + D1_BOOK_PACK_CHUNK_SIZE_BYTES, bytes.byteLength);
      statements.push(
        this.db
          .prepare('INSERT OR REPLACE INTO d1_book_pack_chunks (object_key, chunk_index, data) VALUES (?, ?, ?)')
          .bind(key, index, bytes.slice(start, end)),
      );
    }
    // 单事务原子替换：旧分块全部删除 + 元数据刷新 + 新分块写入，任一步失败整体回滚。
    await this.db.batch(statements);

    return { key, size: bytes.byteLength, etag, httpEtag, uploaded: new Date(updatedAtMs) };
  }
}

/**
 * 解析当前环境应使用的书包存储：
 * - 已绑定 `BOOK_PACKS` → 直接返回（100% 兼容既有 R2 测试）；
 * - `BOOK_PACKS_BACKEND === 'd1'` → 基于 `DB` 的 D1 分块适配器；
 * - 否则 `undefined`（保持既有 503 响应）。
 */
export function resolveBookPacksStore(env: CloudEnv): BookPackStore | undefined {
  if (env.BOOK_PACKS !== undefined) {
    return env.BOOK_PACKS;
  }
  if (env.BOOK_PACKS_BACKEND === 'd1') {
    return new D1BookPackStore(env.DB);
  }
  return undefined;
}
