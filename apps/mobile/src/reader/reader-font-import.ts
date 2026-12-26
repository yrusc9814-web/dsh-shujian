/**
 * 自定义阅读字体：选择、SFNT 校验、复制入库、expo-font 加载与文件删除（VAN-319）。
 *
 * 约定：
 * - 字体文件固定保存在 `Paths.document/reader-fonts/<uuid>.<ttf|otf>`，文件名只由
 *   新生成的 UUID v4 与扩展名决定；加载 / 删除都按同一规则重建路径，绝不接受外部路径；
 * - SFNT 校验只读 12 字节 Offset Table 与表目录（`12 + 16 * numTables` 字节），
 *   绝不把整个字体读进 JS；校验器为纯函数，Node / Vitest 可直接测试；
 * - 原生模块（expo-document-picker / expo-file-system / expo-font）均动态导入，
 *   保证本模块在 Node 测试环境可加载，只有真正执行导入/加载/删除时才触达原生；
 * - 导入顺序：预查 8 款上限 → 选择 → 校验 → 复制并核对大小 → Font.loadAsync →
 *   commit 持久化；任一步失败都会清理本次新建的目标文件且不调用 commit（保留原偏好）；
 * - picker 在 `copyToCacheDirectory: true` 下的缓存副本在结束时尽力清理，但只允许删除
 *   `Paths.cache` 内的本次文件，绝不触碰用户源文件与 `Paths.document`。
 */
import type { DocumentPickerAsset, DocumentPickerResult } from 'expo-document-picker';
import type { File as ExpoFile, FileHandle } from 'expo-file-system';

import {
  isValidUuid,
  READER_CUSTOM_FONT_LIMIT as MAX_READER_CUSTOM_FONTS,
  READER_CUSTOM_FONT_MAX_BYTES as MAX_READER_FONT_BYTES,
  type ReaderCustomFont,
  type ReaderCustomFontFormat,
} from '../db/app-meta';
import { generateUuidV4 } from '../db/outbox';

export { MAX_READER_CUSTOM_FONTS, MAX_READER_FONT_BYTES };

const READER_FONTS_DIRECTORY = 'reader-fonts';
const READER_FONT_FAMILY_PREFIX = 'GlintReaderCustom_';

/** `importReaderFont` 所需的偏好读取与持久化回调。 */
export interface ImportReaderFontOptions {
  readonly getFonts: () => Promise<readonly ReaderCustomFont[]>;
  readonly commit: (font: ReaderCustomFont) => Promise<void>;
}

/** 纯 SFNT 校验所需的最小文件读取接口（支持大文件按需读取）。 */
export interface SfntFontProbe {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

const SFNT_HEADER_BYTES = 12;
const SFNT_TABLE_RECORD_BYTES = 16;
const SFNT_MAGIC_TRUETYPE = 0x00010000;
const SFNT_MAGIC_TRUE = 0x74727565; // 'true'（旧版 Apple TrueType）
const SFNT_MAGIC_OTTO = 0x4f54544f; // 'OTTO'（OpenType CFF）
const SFNT_MAGIC_COLLECTION = 0x74746366; // 'ttcf'（TrueType Collection）
const SFNT_MAGIC_WOFF = 0x774f4646; // 'wOFF'
const SFNT_MAGIC_WOFF2 = 0x774f4632; // 'wOF2'

/**
 * picker 的 MIME 过滤：覆盖常见字体 MIME，并附 `application/octet-stream` 与通配兜底
 * （Android 文件管理器上报的字体 MIME 并不统一）；真正的格式校验由扩展名 + SFNT 完成。
 */
const FONT_PICKER_MIME_TYPES: readonly string[] = [
  'font/ttf',
  'font/otf',
  'font/sfnt',
  'application/font-sfnt',
  'application/x-font-ttf',
  'application/x-font-opentype',
  'application/octet-stream',
  '*/*',
];

const ERROR_FONT_LIMIT = `最多只能添加 ${MAX_READER_CUSTOM_FONTS} 款自定义字体，删除一款后可以继续导入`;
const ERROR_PICKER_OPEN = '无法打开文件选择器，请稍后重试';
const ERROR_FONT_EXTENSION = '仅支持 .ttf 或 .otf 格式的字体文件';
const ERROR_FONT_FILE_NAME = '无法读取所选字体文件名';
const ERROR_FONT_UNREADABLE = '无法读取所选字体文件，请重新选择';
const ERROR_FONT_EMPTY = '字体文件为空';
const ERROR_FONT_TOO_LARGE = '字体文件过大，最大支持 25 MiB';
const ERROR_FONT_SIZE_UNKNOWN = '无法读取字体文件大小，请重新选择';
const ERROR_FONT_HEADER_TRUNCATED = '字体文件损坏，文件头不完整';
const ERROR_FONT_COLLECTION = '不支持字体集合（.ttc）文件，请导入单个 .ttf 或 .otf 字体';
const ERROR_FONT_WOFF = '不支持 WOFF 格式，请导入未压缩的 .ttf 或 .otf 字体';
const ERROR_FONT_MAGIC = '不是有效的 TTF/OTF 字体文件';
const ERROR_FONT_NO_TABLES = '字体文件损坏，不含任何字体表';
const ERROR_FONT_DIRECTORY_TRUNCATED = '字体文件损坏，字体表目录不完整';
const ERROR_FONT_TABLE_OUT_OF_BOUNDS = '字体文件损坏，字体表数据超出文件范围';
const ERROR_FONT_REQUIRED_TABLES = '字体文件缺少必要的 cmap 或 head 表';
const ERROR_FONT_PROBE_FAILED = '字体文件读取失败，请确认文件完整有效';
const ERROR_FONT_SAVE_FAILED = '字体保存失败，请检查可用存储空间后重试';
const ERROR_FONT_COPY_MISMATCH = '字体保存失败，文件写入不完整，请重试';
const ERROR_FONT_LOAD_FAILED = '字体加载失败，请确认字体文件完整有效';
const ERROR_FONT_COMMIT_FAILED = '保存自定义字体失败，请重试';
const ERROR_FONT_NOT_FOUND = '字体文件不存在，请重新导入';
const ERROR_FONT_ID_INVALID = '字体标识无效';
const ERROR_FONT_FORMAT_INVALID = '字体格式无效';
const ERROR_FONT_DELETE_FAILED = '删除字体文件失败，请重试';

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readTag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

/**
 * 纯 SFNT 校验器（不依赖任何原生模块）。
 *
 * 仅读取 12 字节 Offset Table 与 `16 * numTables` 字节表目录：
 * - 大小必须在 1 字节..25 MiB 之间；
 * - 魔数仅接受 0x00010000 / 'true' / 'OTTO'，显式拒绝 'ttcf' / 'wOFF' / 'wOF2' 与随机值；
 * - `numTables > 0`，声明目录不得超出文件长度且实际读取不得短缺；
 * - 逐表校验 `offset + length <= size`（防 uint32 偏移越界）；
 * - 必须同时包含 `cmap` 与 `head` 表。
 */
export async function validateSfntFont(probe: SfntFontProbe): Promise<void> {
  const { size } = probe;
  assertFontFileSize(size);
  if (size < SFNT_HEADER_BYTES) {
    throw new Error(ERROR_FONT_HEADER_TRUNCATED);
  }
  const header = await probe.read(0, SFNT_HEADER_BYTES);
  if (header.length < SFNT_HEADER_BYTES) {
    throw new Error(ERROR_FONT_HEADER_TRUNCATED);
  }
  const magic = readU32(header, 0);
  if (magic === SFNT_MAGIC_COLLECTION) {
    throw new Error(ERROR_FONT_COLLECTION);
  }
  if (magic === SFNT_MAGIC_WOFF || magic === SFNT_MAGIC_WOFF2) {
    throw new Error(ERROR_FONT_WOFF);
  }
  if (magic !== SFNT_MAGIC_TRUETYPE && magic !== SFNT_MAGIC_TRUE && magic !== SFNT_MAGIC_OTTO) {
    throw new Error(ERROR_FONT_MAGIC);
  }
  const numTables = readU16(header, 4);
  if (numTables < 1) {
    throw new Error(ERROR_FONT_NO_TABLES);
  }
  const directoryBytes = numTables * SFNT_TABLE_RECORD_BYTES;
  const directoryEnd = SFNT_HEADER_BYTES + directoryBytes;
  if (directoryEnd > size) {
    throw new Error(ERROR_FONT_DIRECTORY_TRUNCATED);
  }
  const directory = await probe.read(SFNT_HEADER_BYTES, directoryBytes);
  if (directory.length < directoryBytes) {
    throw new Error(ERROR_FONT_DIRECTORY_TRUNCATED);
  }
  let hasCmap = false;
  let hasHead = false;
  for (let index = 0; index < numTables; index += 1) {
    const recordOffset = index * SFNT_TABLE_RECORD_BYTES;
    const tag = readTag(directory, recordOffset);
    const offset = readU32(directory, recordOffset + 8);
    const length = readU32(directory, recordOffset + 12);
    if (offset < directoryEnd || offset > size || length > size - offset) {
      throw new Error(ERROR_FONT_TABLE_OUT_OF_BOUNDS);
    }
    if (tag === 'cmap' && length > 0) {
      hasCmap = true;
    } else if (tag === 'head' && length > 0) {
      hasHead = true;
    }
  }
  if (!hasCmap || !hasHead) {
    throw new Error(ERROR_FONT_REQUIRED_TABLES);
  }
}

function normalizeFontId(id: unknown): string {
  if (!isValidUuid(id)) {
    throw new Error(ERROR_FONT_ID_INVALID);
  }
  return id.toLowerCase();
}

function validateFontFormat(format: unknown): ReaderCustomFontFormat {
  if (format !== 'ttf' && format !== 'otf') throw new Error(ERROR_FONT_FORMAT_INVALID);
  return format;
}

/** expo-font 字体族名：`GlintReaderCustom_<32 位无连字符 UUID>`；非法 UUID 直接抛错。 */
export function getCustomReaderFontFamily(id: string): string {
  const normalizedId = normalizeFontId(id);
  return `${READER_FONT_FAMILY_PREFIX}${normalizedId.replace(/-/g, '')}`;
}

function parseFontFileName(rawName: string): { readonly format: ReaderCustomFontFormat; readonly displayName: string } {
  const fileName = rawName.trim();
  if (fileName.length === 0) {
    throw new Error(ERROR_FONT_FILE_NAME);
  }
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex <= 0) {
    throw new Error(ERROR_FONT_EXTENSION);
  }
  const extension = fileName.slice(dotIndex + 1).toLowerCase();
  if (extension !== 'ttf' && extension !== 'otf') {
    throw new Error(ERROR_FONT_EXTENSION);
  }
  const baseName = fileName.slice(0, dotIndex).trim();
  return {
    format: extension,
    displayName: baseName.length > 0 ? baseName : fileName,
  };
}

function assertFontFileSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(ERROR_FONT_SIZE_UNKNOWN);
  }
  if (size < 1) {
    throw new Error(ERROR_FONT_EMPTY);
  }
  if (size > MAX_READER_FONT_BYTES) {
    throw new Error(ERROR_FONT_TOO_LARGE);
  }
}

async function validateSourceFontFile(file: ExpoFile, size: number): Promise<void> {
  const { FileMode } = await import('expo-file-system');
  let handle: FileHandle | null = null;
  try {
    handle = file.open(FileMode.ReadOnly);
  } catch {
    throw new Error(ERROR_FONT_UNREADABLE);
  }
  if (handle === null) {
    throw new Error(ERROR_FONT_UNREADABLE);
  }
  const activeHandle = handle;
  try {
    await validateSfntFont({
      size,
      async read(offset: number, length: number): Promise<Uint8Array> {
        try {
          activeHandle.offset = offset;
          return activeHandle.readBytes(length);
        } catch {
          throw new Error(ERROR_FONT_PROBE_FAILED);
        }
      },
    });
  } finally {
    try {
      activeHandle.close();
    } catch {
      // 关闭句柄失败不覆盖主流程结果。
    }
  }
}

async function resolveCustomFontFile(font: ReaderCustomFont): Promise<ExpoFile> {
  const id = normalizeFontId(font.id);
  const format = validateFontFormat(font.format);
  const { File, Directory, Paths } = await import('expo-file-system');
  const directory = new Directory(Paths.document, READER_FONTS_DIRECTORY);
  return new File(directory, `${id}.${format}`);
}

function removeFileQuietly(file: ExpoFile): void {
  try {
    if (file.exists) {
      file.delete();
    }
  } catch {
    // 清理失败不覆盖原始错误。
  }
}

async function cleanupPickerCacheFile(uri: unknown): Promise<void> {
  try {
    if (typeof uri !== 'string') return;
    const { Directory, File, Paths } = await import('expo-file-system');
    const cache = new Directory(Paths.cache, 'DocumentPicker');
    const prefix = `${cache.uri.replace(/\/$/, '')}/`;
    if (!uri.startsWith(prefix)) return;
    const name = decodeURIComponent(uri.slice(prefix.length));
    if (!name || name === '.' || name === '..' || /[/\\\0?#]/.test(name)) return;
    removeFileQuietly(new File(uri));
  } catch {
    // 缓存清理失败保留本次操作结果，由系统管理剩余缓存。
  }
}

/** 加载已保存的自定义字体：先检查目标文件 exists（即使 expo-font 已缓存），再映射加载。 */
export async function loadCustomReaderFont(font: ReaderCustomFont): Promise<void> {
  const family = getCustomReaderFontFamily(font.id);
  const file = await resolveCustomFontFile(font);
  if (!file.exists) throw new Error(ERROR_FONT_NOT_FOUND);
  try {
    const size = file.size;
    if (size !== font.sizeBytes) throw new Error(ERROR_FONT_LOAD_FAILED);
    await validateSourceFontFile(file, size);
    const Font = await import('expo-font');
    await Font.loadAsync({ [family]: file.uri });
  } catch {
    throw new Error(ERROR_FONT_LOAD_FAILED);
  }
}

/** 删除自定义字体文件：按 `reader-fonts/<id>.<format>` 重建受控路径，不存在的文件幂等跳过。 */
export async function deleteCustomReaderFontFile(font: ReaderCustomFont): Promise<void> {
  const file = await resolveCustomFontFile(font);
  try {
    if (file.exists) file.delete();
  } catch {
    throw new Error(ERROR_FONT_DELETE_FAILED);
  }
}

async function importPickedFont(
  asset: DocumentPickerAsset,
  options: ImportReaderFontOptions,
): Promise<ReaderCustomFont> {
  const { format, displayName } = parseFontFileName(asset.name);
  if (typeof asset.uri !== 'string' || asset.uri.trim().length === 0) {
    throw new Error(ERROR_FONT_UNREADABLE);
  }
  const FileSystem = await import('expo-file-system');
  let sourceFile: ExpoFile;
  try {
    sourceFile = new FileSystem.File(asset.uri);
  } catch {
    throw new Error(ERROR_FONT_UNREADABLE);
  }
  if (!sourceFile.exists) throw new Error(ERROR_FONT_UNREADABLE);
  let size = 0;
  try {
    size = sourceFile.size;
  } catch {
    throw new Error(ERROR_FONT_SIZE_UNKNOWN);
  }
  assertFontFileSize(size);
  await validateSourceFontFile(sourceFile, size);

  const id = generateUuidV4();
  const family = getCustomReaderFontFamily(id);
  let destination: ExpoFile;
  try {
    const directory = new FileSystem.Directory(FileSystem.Paths.document, READER_FONTS_DIRECTORY);
    directory.create({ intermediates: true, idempotent: true });
    destination = new FileSystem.File(directory, `${id}.${format}`);
    if (destination.exists) throw new Error(ERROR_FONT_SAVE_FAILED);
  } catch {
    throw new Error(ERROR_FONT_SAVE_FAILED);
  }

  try {
    try {
      await sourceFile.copy(destination, { overwrite: false });
    } catch {
      throw new Error(ERROR_FONT_SAVE_FAILED);
    }
    if (!destination.exists || destination.size !== size) {
      throw new Error(ERROR_FONT_COPY_MISMATCH);
    }
    try {
      const Font = await import('expo-font');
      await Font.loadAsync({ [family]: destination.uri });
    } catch {
      throw new Error(ERROR_FONT_LOAD_FAILED);
    }
    const font: ReaderCustomFont = {
      id,
      displayName,
      format,
      sizeBytes: size,
      addedAtMs: Date.now(),
    };
    try {
      await options.commit(font);
    } catch {
      throw new Error(ERROR_FONT_COMMIT_FAILED);
    }
    return font;
  } catch (error) {
    removeFileQuietly(destination);
    throw error;
  }
}

/**
 * 选择并导入一款自定义字体。
 *
 * 返回新字体元数据；用户取消选择时返回 `null`。任何失败都抛出中文错误，
 * 并已清理本次新建的目标文件（不覆盖已有偏好，不调用 commit）。
 */
export async function importReaderFont(options: ImportReaderFontOptions): Promise<ReaderCustomFont | null> {
  const fonts = await options.getFonts();
  if (fonts.length >= MAX_READER_CUSTOM_FONTS) {
    throw new Error(ERROR_FONT_LIMIT);
  }
  let pickResult: DocumentPickerResult;
  try {
    const DocumentPicker = await import('expo-document-picker');
    pickResult = await DocumentPicker.getDocumentAsync({
      type: [...FONT_PICKER_MIME_TYPES],
      multiple: false,
      copyToCacheDirectory: true,
    });
  } catch {
    throw new Error(ERROR_PICKER_OPEN);
  }
  if (pickResult.canceled) {
    return null;
  }
  const asset = pickResult.assets[0];
  if (asset === undefined) {
    return null;
  }
  try {
    return await importPickedFont(asset, options);
  } finally {
    await cleanupPickerCacheFile(asset.uri);
  }
}
