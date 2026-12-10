/**
 * 安全 ZIP 目录解析 + 单条目按需流式解压（VAN-227）。
 *
 * 安全模型：
 * - 只解析 EOCD + 中央目录做「目录级预检」，绝不整包解压；
 * - 单条目按需解压时，边解压边核验真实输出体积与压缩比（防 ZIP 炸弹）；
 * - 所有偏移/长度读取都带越界检查（在调用点前置校验），任何结构异常抛 `import.archive_guard`；
 * - 平台红线：无 `node:*` / `Buffer` / 原生 `TextDecoder`，文件名 UTF-8 解码用本文件手写的纯 JS 实现。
 */

import { Inflate } from 'fflate';

import {
  BookParseError,
  MAX_EPUB_COMPRESSION_RATIO,
  MAX_EPUB_ENTRIES,
  MAX_EPUB_ENTRY_BYTES,
  MAX_EPUB_UNCOMPRESSED_BYTES,
  createParseTicker,
  throwIfAborted,
  type ParseTicker,
  type ParserOptions,
} from './types';

// ---------------------------------------------------------------------------
// 常量与底层读取辅助
// ---------------------------------------------------------------------------

/** EOCD 签名 `PK\x05\x06`。 */
const EOCD_SIGNATURE = 0x06054b50;
/** 中央目录条目签名 `PK\x01\x02`。 */
const CEN_SIGNATURE = 0x02014b50;
/** 本地文件头签名 `PK\x03\x04`。 */
const LFH_SIGNATURE = 0x04034b50;
/** EOCD 固定部分长度（不含 comment）。 */
const EOCD_FIXED_LENGTH = 22;
/** 中央目录条目固定部分长度（不含名字/extra/comment）。 */
const CEN_FIXED_LENGTH = 46;
/** 本地文件头固定部分长度（不含名字/extra）。 */
const LFH_FIXED_LENGTH = 30;
/** EOCD 搜索向后回溯的最大距离：comment 上限 65535 + 固定 22 字节。 */
const EOCD_SEARCH_LIMIT = 65535 + EOCD_FIXED_LENGTH;
/** Stored（不压缩）方法代号。 */
const METHOD_STORED = 0;
/** Deflate 方法代号。 */
const METHOD_DEFLATE = 8;
/** 通用标志位：bit 0 = 加密。 */
const FLAG_ENCRYPTED = 0x1;
/** 通用标志位：bit 11 = 文件名是 UTF-8。 */
const FLAG_UTF8_NAME = 0x800;

/**
 * 小端读取 uint32。所有调用点都已做过边界预检（详见各调用处），
 * 越界时 DataView 自身会抛 RangeError，绝不会静默返回 0。
 */
function readUint32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

/** 小端读取 uint16，边界约定同 `readUint32`。 */
function readUint16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

/**
 * 纯 JS 的 UTF-8 解码（不依赖平台 `TextDecoder`）。
 * 非法字节序列一律替换成 U+FFFD，绝不产出孤代理。
 */
export function decodeUtf8Bytes(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] as number;
    i += 1;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      continue;
    }
    let codePoint = 0;
    let continuation = 0;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      codePoint = b0 & 0x1f;
      continuation = 1;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      codePoint = b0 & 0x0f;
      continuation = 2;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      codePoint = b0 & 0x07;
      continuation = 3;
    } else {
      out += '\uFFFD';
      continue;
    }
    let valid = true;
    let value = codePoint;
    let invalidOffset = continuation;
    for (let k = 0; k < continuation; k += 1) {
      const b = i + k < bytes.length ? (bytes[i + k] as number) : -1;
      if (b < 0x80 || b > 0xbf) {
        valid = false;
        invalidOffset = k;
        break;
      }
      value = (value << 6) | (b & 0x3f);
    }
    if (!valid) {
      out += '\uFFFD';
      // 只消费到第一个非法字节为止，让它自身再走一遍判定，避免吞掉后续合法序列。
      i += invalidOffset;
      continue;
    }
    i += continuation;
    // 拒绝超范围码点与代理区（UTF-8 编码不允许代理区，出现即视为非法）。
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
      out += '\uFFFD';
      continue;
    }
    if (value < 0x10000) {
      out += String.fromCharCode(value);
    } else {
      const shifted = value - 0x10000;
      out += String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// CRC32（纯查表实现，不依赖 fflate 导出面）
// ---------------------------------------------------------------------------

const CRC32_TABLE = /* @__PURE__ */ (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

/** ZIP 标准 CRC-32（无符号返回）。 */
export function computeCrc32(bytes: Uint8Array): number {
  let crc = -1;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = (crc >>> 8) ^ (CRC32_TABLE[(crc ^ (bytes[i] as number)) & 0xff] as number);
  }
  return (crc ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// 目录结构
// ---------------------------------------------------------------------------

/** 中央目录里单个条目的元信息。 */
export interface ZipEntryMeta {
  readonly name: string;
  /** 0 = stored，8 = deflate。 */
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly generalPurposeFlags: number;
  readonly crc32: number;
}

/** 解析完成的 ZIP 目录：条目列表 + 按名查找。 */
export interface ZipDirectory {
  readonly entries: readonly ZipEntryMeta[];
  get(name: string): ZipEntryMeta | undefined;
}

// ---------------------------------------------------------------------------
// 路径校验
// ---------------------------------------------------------------------------

/**
 * 条目名安全校验：
 * - 空名、前导分隔符、含 NUL；
 * - `..` 路径段（含 `../`、结尾 `/..`、`..\` 等变体）；
 * - Windows 盘符（`C:` 形态）；
 * - 反斜杠统一视为分隔符后规范化，规范化结果与原值不一致即视为异常；
 * - 标准 ZIP 目录条目（以单个 `/` 结尾，如 `META-INF/`、`OEBPS/Text/`）放行：
 *   仅剥除尾部那一个 `/` 后校验内部路径，目录条目本身不承载数据。
 * 命中任一项抛 `import.archive_guard`。
 */
export function validateEntryName(rawName: string): void {
  if (rawName.length === 0) {
    throw new BookParseError('import.archive_guard', 'ZIP 条目名为空');
  }
  if (rawName.includes('\0')) {
    throw new BookParseError('import.archive_guard', `ZIP 条目名含 NUL：${JSON.stringify(rawName)}`);
  }
  const unified = rawName.replaceAll('\\', '/');
  if (unified.startsWith('/')) {
    throw new BookParseError('import.archive_guard', `ZIP 条目名以分隔符开头：${rawName}`);
  }
  if (/^[A-Za-z]:/.test(unified)) {
    throw new BookParseError('import.archive_guard', `ZIP 条目名含 Windows 盘符：${rawName}`);
  }
  // 目录条目：只允许单个尾部 `/`；反斜杠分隔的目录条目一律拒绝（伪装路径）。
  const isDirectoryEntry = unified.endsWith('/') && unified !== '/';
  if (isDirectoryEntry && rawName.includes('\\')) {
    throw new BookParseError('import.archive_guard', `ZIP 目录条目名含反斜杠：${rawName}`);
  }
  const segments = unified.split('/');
  for (const segment of segments) {
    if (segment === '..') {
      throw new BookParseError('import.archive_guard', `ZIP 条目名含「..」路径段：${rawName}`);
    }
  }
  // 规范化（消解 `./` 与重复/尾部分隔符）后必须与目标值一致，否则视为伪装路径。
  const normalizedSegments: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    normalizedSegments.push(segment);
  }
  const normalized = normalizedSegments.join('/');
  // 目录条目只剥除一个尾部 '/'（`a//`、`a/./` 剥除后仍不一致，照常拒绝）。
  const expected = isDirectoryEntry ? unified.slice(0, -1) : unified;
  if (normalized !== expected) {
    throw new BookParseError('import.archive_guard', `ZIP 条目名未规范化：${rawName}`);
  }
}

/** DRM 检查：encryption.xml（大小写不敏感）与加密标志位都视为 DRM。 */
function assertNotDrm(name: string, generalPurposeFlags: number): void {
  if (name.toLowerCase() === 'meta-inf/encryption.xml') {
    throw new BookParseError('import.drm_blocked', 'EPUB 包含 encryption.xml，疑似 DRM 加密');
  }
  if ((generalPurposeFlags & FLAG_ENCRYPTED) !== 0) {
    throw new BookParseError('import.drm_blocked', `ZIP 条目带加密标志：${name}`);
  }
}

// ---------------------------------------------------------------------------
// 目录级预检
// ---------------------------------------------------------------------------

/**
 * 解析 ZIP 中央目录并完成全部目录级预检（同步，不做事件循环让出）：
 * 条目数上限、路径安全、DRM、声明体积与压缩比。
 */
export function readZipDirectory(bytes: Uint8Array, options: ParserOptions = {}): ZipDirectory {
  throwIfAborted(options.signal);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 1. 从尾部向前找 EOCD，兼容任意长度的 ZIP comment。
  const tailStart = Math.max(0, bytes.byteLength - EOCD_SEARCH_LIMIT);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - EOCD_FIXED_LENGTH; i >= tailStart; i -= 1) {
    if (readUint32(view, i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new BookParseError('import.archive_guard', '未找到 ZIP 中央目录结尾（EOCD）');
  }
  const commentLength = readUint16(view, eocdOffset + 20);
  const commentEnd = eocdOffset + EOCD_FIXED_LENGTH + commentLength;
  if (commentEnd !== bytes.byteLength) {
    throw new BookParseError(
      'import.archive_guard',
      `ZIP comment 长度不自洽：声明 ${commentLength}，实际到文件尾差 ${bytes.byteLength - commentEnd} 字节`,
    );
  }
  const totalEntries = readUint16(view, eocdOffset + 10);
  const cdSize = readUint32(view, eocdOffset + 12);
  const cdOffset = readUint32(view, eocdOffset + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new BookParseError('import.archive_guard', '不支持 ZIP64 格式的 EPUB');
  }
  if (totalEntries > MAX_EPUB_ENTRIES) {
    throw new BookParseError(
      'import.entry_limit',
      `ZIP 条目数 ${totalEntries} 超过上限 ${MAX_EPUB_ENTRIES}`,
    );
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new BookParseError('import.archive_guard', '中央目录范围超出文件边界');
  }

  // 2. 逐条解析中央目录并立即做安全校验。
  const entries: ZipEntryMeta[] = [];
  const names = new Set<string>();
  let declaredUncompressedTotal = 0;
  let cursor = cdOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + CEN_FIXED_LENGTH > bytes.byteLength) {
      throw new BookParseError('import.archive_guard', `第 ${index + 1} 个中央目录条目越界`);
    }
    if (readUint32(view, cursor) !== CEN_SIGNATURE) {
      throw new BookParseError('import.archive_guard', `第 ${index + 1} 个中央目录条目签名错误`);
    }
    const generalPurposeFlags = readUint16(view, cursor + 8);
    const method = readUint16(view, cursor + 10);
    const crc32 = readUint32(view, cursor + 16);
    const compressedSize = readUint32(view, cursor + 20);
    const uncompressedSize = readUint32(view, cursor + 24);
    const nameLength = readUint16(view, cursor + 28);
    const extraLength = readUint16(view, cursor + 30);
    const commentLengthEntry = readUint16(view, cursor + 32);
    const localHeaderOffset = readUint32(view, cursor + 42);
    const nameStart = cursor + CEN_FIXED_LENGTH;
    const nameEnd = nameStart + nameLength;
    if (nameEnd + extraLength + commentLengthEntry > bytes.byteLength) {
      throw new BookParseError('import.archive_guard', `第 ${index + 1} 个条目名字段越界`);
    }
    const nameBytes = bytes.subarray(nameStart, nameEnd);
    const isUtf8Name = (generalPurposeFlags & FLAG_UTF8_NAME) !== 0;
    const name = isUtf8Name
      ? decodeUtf8Bytes(nameBytes)
      : Array.from(nameBytes, (b) => String.fromCharCode(b)).join('');

    validateEntryName(name);
    if (names.has(name)) {
      throw new BookParseError('import.archive_guard', `ZIP 条目名重复：${name}`);
    }
    names.add(name);
    assertNotDrm(name, generalPurposeFlags);

    // 目录级体积 / 压缩比防线（声明值层面，正文解压前完成）。
    if (uncompressedSize > MAX_EPUB_ENTRY_BYTES) {
      throw new BookParseError(
        'import.archive_guard',
        `条目「${name}」声明解压后 ${uncompressedSize} 字节，超过单条目上限 ${MAX_EPUB_ENTRY_BYTES}`,
      );
    }
    declaredUncompressedTotal += uncompressedSize;
    if (declaredUncompressedTotal > MAX_EPUB_UNCOMPRESSED_BYTES) {
      throw new BookParseError(
        'import.archive_guard',
        `声明解压总量 ${declaredUncompressedTotal} 字节超过上限 ${MAX_EPUB_UNCOMPRESSED_BYTES}`,
      );
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_EPUB_COMPRESSION_RATIO) {
      throw new BookParseError(
        'import.archive_guard',
        `条目「${name}」声明压缩比 ${(uncompressedSize / compressedSize).toFixed(1)} 超过上限 ${MAX_EPUB_COMPRESSION_RATIO}`,
      );
    }
    if (compressedSize === 0 && uncompressedSize > 0) {
      throw new BookParseError(
        'import.archive_guard',
        `条目「${name}」声明压缩后为 0 但解压后大于 0，疑似伪造头`,
      );
    }

    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      generalPurposeFlags,
      crc32,
    });
    cursor = nameEnd + extraLength + commentLengthEntry;
  }

  return {
    entries,
    get(name: string): ZipEntryMeta | undefined {
      return entries.find((entry) => entry.name === name);
    },
  };
}

// ---------------------------------------------------------------------------
// 单条目流式解压
// ---------------------------------------------------------------------------

/** 流式输出收集器：实时累计真实输出字节数并执行防炸弹核验。 */
class GuardedOutput {
  private readonly parts: Uint8Array[] = [];
  private total = 0;

  constructor(
    private readonly entryName: string,
    /** 声明的解压尺寸；未知（流式 deflate）时为 -1，跳过「超声明」实时检查。 */
    private readonly declaredUncompressedSize: number,
    /** 已消耗的输入字节数（调用方在每次 push 前更新）。 */
    private readonly inputConsumed: { value: number },
  ) {}

  /**
   * ondata 回调：同步累计输出并核验体积与压缩比，超限立刻抛错
   * （fflate 的 `Inflate.push` 是同步的，异常会从 `push` 冒出来）。
   */
  push(chunk: Uint8Array): void {
    this.total += chunk.length;
    if (this.total > MAX_EPUB_ENTRY_BYTES) {
      throw new BookParseError(
        'import.archive_guard',
        `条目「${this.entryName}」解压输出超过单条目上限 ${MAX_EPUB_ENTRY_BYTES}`,
      );
    }
    const consumed = Math.max(this.inputConsumed.value, 1);
    if (this.total / consumed > MAX_EPUB_COMPRESSION_RATIO) {
      throw new BookParseError(
        'import.archive_guard',
        `条目「${this.entryName}」实际压缩比 ${(this.total / consumed).toFixed(1)} 超过上限 ${MAX_EPUB_COMPRESSION_RATIO}`,
      );
    }
    if (this.declaredUncompressedSize >= 0 && this.total > this.declaredUncompressedSize) {
      throw new BookParseError(
        'import.archive_guard',
        `条目「${this.entryName}」实际解压输出 ${this.total} 字节超过声明值 ${this.declaredUncompressedSize}`,
      );
    }
    this.parts.push(chunk);
  }

  /** 累计真实输出字节数（供终验）。 */
  get totalBytes(): number {
    return this.total;
  }

  /** 拼接最终结果。 */
  concat(): Uint8Array {
    const out = new Uint8Array(this.total);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

/**
 * 按需解压单个条目：
 * - 定位并校验本地文件头；
 * - Stored 直接分块切片，Deflate 用 `fflate.Inflate` 分块 push；
 * - 每块之间 `await ticker.yieldNow()` 让出主线程并响应取消；
 * - 结束后核验实际长度 == 声明长度、CRC32 一致，任何偏差抛 `import.archive_guard`。
 */
export async function readZipEntry(
  bytes: Uint8Array,
  directory: ZipDirectory,
  name: string,
  options: ParserOptions = {},
  // 上层可传入共享 ticker，把一次解析里的多次解压让出汇总到同一计数器。
  sharedTicker?: ParseTicker,
): Promise<Uint8Array> {
  throwIfAborted(options.signal);
  const entry = directory.get(name);
  if (entry === undefined) {
    throw new BookParseError('import.archive_guard', `ZIP 中不存在条目：${name}`);
  }
  if (entry.method !== METHOD_STORED && entry.method !== METHOD_DEFLATE) {
    throw new BookParseError(
      'import.archive_guard',
      `条目「${name}」使用了不支持的压缩方法 ${entry.method}`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ticker = sharedTicker ?? createParseTicker(options);
  // createParseTicker 已保证 chunkBytes 是正整数，这里直接使用。
  const effectiveChunk = ticker.chunkBytes;

  // 1. 定位并校验本地文件头（偏移合法性 + 签名 + 数据区间完整落在文件内）。
  const lfhOffset = entry.localHeaderOffset;
  if (lfhOffset + LFH_FIXED_LENGTH > bytes.byteLength) {
    throw new BookParseError('import.archive_guard', `条目「${name}」本地文件头偏移越界`);
  }
  if (readUint32(view, lfhOffset) !== LFH_SIGNATURE) {
    throw new BookParseError('import.archive_guard', `条目「${name}」本地文件头签名错误`);
  }
  const lfhNameLength = readUint16(view, lfhOffset + 26);
  const lfhExtraLength = readUint16(view, lfhOffset + 28);
  const dataStart = lfhOffset + LFH_FIXED_LENGTH + lfhNameLength + lfhExtraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength) {
    throw new BookParseError(
      'import.archive_guard',
      `条目「${name}」数据区间 [${dataStart}, ${dataEnd}) 超出文件边界`,
    );
  }
  const data = bytes.subarray(dataStart, dataEnd);

  // 2. 分块解压（Stored 切片 / Deflate 流式 push），每块之间让出。
  const inputConsumed = { value: 0 };
  const output = new GuardedOutput(
    name,
    entry.method === METHOD_STORED ? entry.uncompressedSize : -1,
    inputConsumed,
  );

  if (entry.method === METHOD_STORED) {
    let offset = 0;
    while (offset < data.length) {
      throwIfAborted(options.signal);
      const end = Math.min(offset + effectiveChunk, data.length);
      inputConsumed.value = end;
      output.push(data.subarray(offset, end));
      offset = end;
      await ticker.yieldNow(offset, data.length);
    }
  } else {
    const inflate = new Inflate((chunk: Uint8Array) => {
      output.push(chunk);
    });
    let offset = 0;
    while (offset < data.length) {
      throwIfAborted(options.signal);
      const end = Math.min(offset + effectiveChunk, data.length);
      const isFinal = end === data.length;
      inputConsumed.value = end;
      // Inflate.push 同步执行；ondata 里抛出的防炸弹异常会从这里冒出来。
      inflate.push(data.subarray(offset, end), isFinal);
      offset = end;
      await ticker.yieldNow(offset, data.length);
    }
  }

  // 3. 终验：实际长度必须精确等于声明长度，CRC32 必须一致。
  if (output.totalBytes !== entry.uncompressedSize) {
    throw new BookParseError(
      'import.archive_guard',
      `条目「${name}」实际解压 ${output.totalBytes} 字节，与声明 ${entry.uncompressedSize} 不一致`,
    );
  }
  const result = output.concat();
  const actualCrc = computeCrc32(result);
  if (actualCrc !== entry.crc32) {
    throw new BookParseError(
      'import.archive_guard',
      `条目「${name}」CRC32 校验失败：实际 ${actualCrc}，声明 ${entry.crc32}`,
    );
  }
  return result;
}
