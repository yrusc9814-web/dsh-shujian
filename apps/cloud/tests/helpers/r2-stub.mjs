/**
 * Minimal in-memory `R2Bucket` stub for the cloud book-pack test suite (T-M4-B2).
 *
 * Surface intentionally mirrors the subset the Worker uses:
 * - `get(key)` -> null | { key, size, etag, httpEtag, uploaded, httpMetadata,
 *   customMetadata, body, arrayBuffer(), text(), json() }
 * - `put(key, value, options?)` where value is Uint8Array / ArrayBuffer / string /
 *   ReadableStream / Blob; metadata objects are deep-copied so callers cannot
 *   mutate stored state through a retained reference;
 * - `head(key)` -> metadata only (no body), `delete(key)`, `list()`;
 * - `dumpKeys()` helper for assertions.
 *
 * Each `get()` returns a brand-new `body` stream so the same object can be read
 * more than once (matching R2's re-readable semantics for range-less reads).
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** FNV-1a 32-bit hash -> 8 hex chars (deterministic, good enough for etags). */
function fnv1aHex(bytes) {
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function cloneMetadata(value) {
  if (value === undefined || value === null) return undefined;
  return { ...value };
}

async function streamToBytes(stream) {
  const chunks = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value instanceof Uint8Array ? value : new Uint8Array(value));
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Normalize every supported R2 put() value into raw bytes. */
async function toBytes(value) {
  if (value instanceof Uint8Array) return value.slice();
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  if (typeof value === 'string') return encoder.encode(value);
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer());
  }
  if (value !== null && typeof value === 'object' && typeof value.getReader === 'function') {
    return streamToBytes(value);
  }
  throw new TypeError(`R2Stub.put: unsupported value type ${Object.prototype.toString.call(value)}`);
}

export class R2Stub {
  /** @param {Record<string, string | Uint8Array>} [seed] initial objects */
  constructor(seed = {}) {
    /** @type {Map<string, { bytes: Uint8Array, etag: string, httpMetadata?: object, customMetadata?: object, uploadedAtMs: number }>} */
    this.objects = new Map();
    this.putCalls = [];
    for (const [key, value] of Object.entries(seed)) {
      this.objects.set(key, this._entry(typeof value === 'string' ? encoder.encode(value) : value.slice(), undefined, undefined));
    }
  }

  _entry(bytes, httpMetadata, customMetadata) {
    return {
      bytes,
      etag: fnv1aHex(bytes),
      httpMetadata: cloneMetadata(httpMetadata),
      customMetadata: cloneMetadata(customMetadata),
      uploadedAtMs: Date.now(),
    };
  }

  _metadata(key, entry) {
    return {
      key,
      size: entry.bytes.byteLength,
      etag: entry.etag,
      httpEtag: `"${entry.etag}"`,
      uploaded: new Date(entry.uploadedAtMs),
      httpMetadata: cloneMetadata(entry.httpMetadata),
      customMetadata: cloneMetadata(entry.customMetadata),
    };
  }

  async get(key) {
    const entry = this.objects.get(key);
    if (entry === undefined) return null;
    const bytes = entry.bytes;
    return {
      ...this._metadata(key, entry),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      async arrayBuffer() {
        return bytes.slice().buffer;
      },
      async text() {
        return decoder.decode(bytes);
      },
      async json() {
        return JSON.parse(decoder.decode(bytes));
      },
    };
  }

  async head(key) {
    const entry = this.objects.get(key);
    if (entry === undefined) return null;
    return this._metadata(key, entry);
  }

  async put(key, value, options = {}) {
    const bytes = await toBytes(value);
    this.putCalls.push({ key, size: bytes.byteLength, options });
    this.objects.set(
      key,
      this._entry(bytes, options?.httpMetadata, options?.customMetadata),
    );
    const entry = this.objects.get(key);
    return { key, etag: entry.etag, size: bytes.byteLength };
  }

  async delete(key) {
    this.objects.delete(key);
  }

  async list(options = {}) {
    const prefix = typeof options.prefix === 'string' ? options.prefix : '';
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    return {
      objects: keys.map((key) => this._metadata(key, this.objects.get(key))),
      truncated: false,
      cursor: undefined,
    };
  }

  /** Sorted key list, for assertions. */
  dumpKeys() {
    return [...this.objects.keys()].sort();
  }

  /** Raw stored bytes for a key (throws when missing). */
  rawBytes(key) {
    const entry = this.objects.get(key);
    if (entry === undefined) throw new Error(`R2Stub: missing key ${key}`);
    return entry.bytes;
  }
}

export default R2Stub;
