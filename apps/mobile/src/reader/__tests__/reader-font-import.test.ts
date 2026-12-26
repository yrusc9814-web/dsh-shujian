/**
 * VAN-319：自定义阅读字体导入 / 加载 / 删除单测。
 *
 * - 纯 SFNT 校验器直接在 Node 运行（无需原生模块），覆盖全部拒绝分支；
 * - 导入链路用最小内存文件系统桩替换 expo-file-system / expo-document-picker /
 *   expo-font，验证受控路径、UUID 不复用、8 款上限、缓存清理与失败回滚。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsStub = vi.hoisted(() => {
  const files = new Map<string, Uint8Array>();
  const sizeOverrides = new Map<string, number>();
  const directories = new Set<string>();
  const deleteCalls: string[] = [];
  const copyCalls: Array<{ from: string; to: string }> = [];
  const createDirectoryCalls: Array<{ uri: string; options: unknown }> = [];
  const openModes: unknown[] = [];
  const readCalls: Array<{ uri: string; offset: number; length: number }> = [];
  const closedHandles: string[] = [];
  const counters = { bytesCalls: 0 };
  let copyHook: ((from: string, to: string) => void) | null = null;
  let deleteHook: ((uri: string) => void) | null = null;

  function pathOf(part: unknown): string {
    if (typeof part === 'string') {
      return part;
    }
    if (part !== null && typeof part === 'object' && 'uri' in part) {
      return String((part as { uri: unknown }).uri);
    }
    throw new Error('unsupported path part');
  }

  function joinPath(...parts: unknown[]): string {
    let result = pathOf(parts[0]).replace(/\/+$/g, '');
    for (let index = 1; index < parts.length; index += 1) {
      const segment = pathOf(parts[index]).replace(/^\/+/g, '').replace(/\/+$/g, '');
      if (segment.length > 0) {
        result += `/${segment}`;
      }
    }
    return result;
  }

  function parentPath(uri: string): string {
    const index = uri.lastIndexOf('/');
    return index <= 0 ? uri : uri.slice(0, index);
  }

  class FakeFile {
    readonly uri: string;

    constructor(...parts: unknown[]) {
      this.uri = joinPath(...parts);
    }

    get exists(): boolean {
      return files.has(this.uri);
    }

    get size(): number {
      return sizeOverrides.get(this.uri) ?? files.get(this.uri)?.byteLength ?? 0;
    }

    delete(): void {
      deleteCalls.push(this.uri);
      if (deleteHook !== null) {
        deleteHook(this.uri);
      }
      if (!files.has(this.uri)) {
        throw new Error('ENOENT');
      }
      files.delete(this.uri);
      sizeOverrides.delete(this.uri);
    }

    async copy(destination: FakeFile, options?: { overwrite?: boolean }): Promise<void> {
      copyCalls.push({ from: this.uri, to: destination.uri });
      if (copyHook !== null) {
        copyHook(this.uri, destination.uri);
      }
      const source = files.get(this.uri);
      if (source === undefined) {
        throw new Error('ENOENT');
      }
      if (files.has(destination.uri) && options?.overwrite !== true) {
        throw new Error('DestinationAlreadyExists');
      }
      if (!directories.has(parentPath(destination.uri))) {
        throw new Error('DestinationDoesNotExist');
      }
      files.set(destination.uri, source.slice());
      sizeOverrides.delete(destination.uri);
    }

    open(mode?: unknown) {
      openModes.push(mode);
      const source = files.get(this.uri);
      if (source === undefined) {
        throw new Error('ENOENT');
      }
      let offset = 0;
      const uri = this.uri;
      return {
        get offset(): number {
          return offset;
        },
        set offset(value: number | null) {
          if (value !== null) {
            offset = value;
          }
        },
        get size(): number {
          return source.byteLength;
        },
        readBytes(length: number): Uint8Array {
          readCalls.push({ uri, offset, length });
          const end = Math.min(source.byteLength, offset + length);
          const bytes = source.slice(offset, end);
          offset = end;
          return bytes;
        },
        close(): void {
          closedHandles.push(uri);
        },
      };
    }

    async bytes(): Promise<Uint8Array> {
      counters.bytesCalls += 1;
      throw new Error('must not read whole font file into JS');
    }
  }

  class FakeDirectory {
    readonly uri: string;

    constructor(...parts: unknown[]) {
      this.uri = joinPath(...parts);
    }

    get exists(): boolean {
      return directories.has(this.uri);
    }

    create(options?: { intermediates?: boolean; idempotent?: boolean; overwrite?: boolean }): void {
      createDirectoryCalls.push({ uri: this.uri, options });
      if (directories.has(this.uri)) {
        if (options?.idempotent !== true) {
          throw new Error('already exists');
        }
        return;
      }
      if (options?.intermediates !== true && !directories.has(parentPath(this.uri))) {
        throw new Error('parent missing');
      }
      directories.add(this.uri);
    }
  }

  const Paths = {
    document: new FakeDirectory('file:///documents'),
    cache: new FakeDirectory('file:///cache'),
  };

  return {
    files,
    sizeOverrides,
    directories,
    deleteCalls,
    copyCalls,
    createDirectoryCalls,
    openModes,
    readCalls,
    closedHandles,
    counters,
    Paths,
    FakeFile,
    FakeDirectory,
    write(uri: string, bytes: Uint8Array, sizeOverride?: number): void {
      files.set(uri, bytes.slice());
      if (sizeOverride === undefined) {
        sizeOverrides.delete(uri);
      } else {
        sizeOverrides.set(uri, sizeOverride);
      }
    },
    setCopyHook(hook: ((from: string, to: string) => void) | null): void {
      copyHook = hook;
    },
    setDeleteHook(hook: ((uri: string) => void) | null): void {
      deleteHook = hook;
    },
  };
});

const pickerStub = vi.hoisted(() => ({
  calls: [] as unknown[],
  result: { canceled: true, assets: null } as unknown,
  error: null as Error | null,
}));

const fontStub = vi.hoisted(() => ({
  calls: [] as Array<{ fontMap: unknown; source: unknown }>,
  failure: null as Error | null,
  onLoad: null as (() => void) | null,
}));

vi.mock('expo-file-system', () => ({
  File: fsStub.FakeFile,
  Directory: fsStub.FakeDirectory,
  Paths: fsStub.Paths,
  FileMode: {
    ReadWrite: 'rw',
    ReadOnly: 'r',
    WriteOnly: 'w',
    Append: 'wa',
    Truncate: 'wt',
  },
}));

vi.mock('expo-document-picker', () => ({
  getDocumentAsync: async (options: unknown) => {
    pickerStub.calls.push(options);
    if (pickerStub.error !== null) {
      throw pickerStub.error;
    }
    return pickerStub.result;
  },
}));

vi.mock('expo-font', () => ({
  loadAsync: async (fontMap: unknown, source?: unknown) => {
    fontStub.calls.push({ fontMap, source });
    fontStub.onLoad?.();
    if (fontStub.failure !== null) {
      throw fontStub.failure;
    }
  },
}));

import {
  MAX_READER_CUSTOM_FONTS,
  MAX_READER_FONT_BYTES,
  deleteCustomReaderFontFile,
  getCustomReaderFontFamily,
  importReaderFont,
  loadCustomReaderFont,
  validateSfntFont,
  type SfntFontProbe,
} from '../reader-font-import';

const VALID_FONT_SIZE = 52;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FAMILY_RE = /^GlintReaderCustom_[0-9a-f]{32}$/;

function u16(value: number): number[] {
  return [(value >>> 8) & 0xff, value & 0xff];
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function ascii(text: string): number[] {
  return Array.from(text, (char) => char.charCodeAt(0));
}

interface TableInput {
  readonly tag: string;
  readonly offset: number;
  readonly length: number;
}

const DEFAULT_TABLES: readonly TableInput[] = [
  { tag: 'cmap', offset: 44, length: 4 },
  { tag: 'head', offset: 48, length: 4 },
];

/** 构造最小 SFNT 文件（只保证头 + 表目录 + 小块表体，足够通过纯校验器）。 */
function buildSfnt(
  options: {
    magic?: number;
    numTables?: number;
    tables?: readonly TableInput[];
    size?: number;
    bytesLength?: number;
  } = {},
): Uint8Array {
  const tables = options.tables ?? DEFAULT_TABLES;
  const directoryEnd = 12 + tables.length * 16;
  const tableEnd = tables.reduce(
    (max, table) => Math.max(max, table.offset + table.length),
    directoryEnd,
  );
  const declaredSize = options.size ?? Math.max(directoryEnd, tableEnd);
  const materialized =
    options.bytesLength ?? Math.max(directoryEnd, Math.min(declaredSize, 4096));
  const bytes = new Uint8Array(materialized);
  if (materialized >= 12) {
    bytes.set(u32(options.magic ?? 0x00010000), 0);
    bytes.set(u16(options.numTables ?? tables.length), 4);
  }
  const directory = new Uint8Array(tables.length * 16);
  tables.forEach((table, index) => {
    const base = index * 16;
    directory.set(ascii(table.tag), base);
    directory.set(u32(table.offset), base + 8);
    directory.set(u32(table.length), base + 12);
  });
  const copyLength = Math.min(directory.length, Math.max(0, materialized - 12));
  if (copyLength > 0) {
    bytes.set(directory.subarray(0, copyLength), 12);
  }
  return bytes;
}

function validFontBytes(magic = 0x00010000): Uint8Array {
  return buildSfnt({ magic });
}

function makeProbe(
  bytes: Uint8Array,
  size: number = bytes.byteLength,
): SfntFontProbe & { reads: Array<{ offset: number; length: number }> } {
  const reads: Array<{ offset: number; length: number }> = [];
  return {
    size,
    reads,
    async read(offset: number, length: number): Promise<Uint8Array> {
      reads.push({ offset, length });
      return bytes.slice(offset, offset + length);
    },
  };
}

function makeFont(
  overrides: Partial<{
    id: string;
    displayName: string;
    format: string;
    sizeBytes: number;
    addedAtMs: number;
  }> = {},
): Parameters<typeof loadCustomReaderFont>[0] {
  return {
    id: '123e4567-e89b-42d3-a456-426614174000',
    displayName: '测试字体',
    format: 'ttf',
    sizeBytes: VALID_FONT_SIZE,
    addedAtMs: 1,
    ...overrides,
  } as unknown as Parameters<typeof loadCustomReaderFont>[0];
}

function makeExistingFont(index: number): Parameters<typeof loadCustomReaderFont>[0] {
  return makeFont({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    displayName: `已有字体${index}`,
  });
}

function pickFontInCache(name: string, bytes: Uint8Array = validFontBytes()): string {
  const uri = `file:///cache/DocumentPicker/${encodeURIComponent(name)}`;
  fsStub.write(uri, bytes);
  pickerStub.result = {
    canceled: false,
    assets: [{ name, uri, size: bytes.byteLength, mimeType: 'font/ttf', lastModified: 0 }],
  };
  return uri;
}

type ImportedFont = NonNullable<Awaited<ReturnType<typeof importReaderFont>>>;

beforeEach(() => {
  fsStub.files.clear();
  fsStub.sizeOverrides.clear();
  fsStub.directories.clear();
  fsStub.directories.add('file:///documents');
  fsStub.directories.add('file:///cache');
  fsStub.deleteCalls.length = 0;
  fsStub.copyCalls.length = 0;
  fsStub.createDirectoryCalls.length = 0;
  fsStub.openModes.length = 0;
  fsStub.readCalls.length = 0;
  fsStub.closedHandles.length = 0;
  fsStub.counters.bytesCalls = 0;
  fsStub.setCopyHook(null);
  fsStub.setDeleteHook(null);
  pickerStub.calls.length = 0;
  pickerStub.result = { canceled: true, assets: null };
  pickerStub.error = null;
  fontStub.calls.length = 0;
  fontStub.failure = null;
  fontStub.onLoad = null;
});

describe('validateSfntFont 纯 SFNT 校验器', () => {
  it.each([
    ['0x00010000', 0x00010000],
    ['true', 0x74727565],
    ['OTTO', 0x4f54544f],
  ])('接受合法 SFNT 魔数 %s，且只读 12 字节头 + 表目录', async (_label, magic) => {
    const probe = makeProbe(validFontBytes(magic));
    await expect(validateSfntFont(probe)).resolves.toBeUndefined();
    expect(probe.reads).toEqual([
      { offset: 0, length: 12 },
      { offset: 12, length: 32 },
    ]);
  });

  it('拒绝 ttcf 字体集合', async () => {
    await expect(validateSfntFont(makeProbe(validFontBytes(0x74746366)))).rejects.toThrow(
      /字体集合/,
    );
  });

  it.each([0x774f4646, 0x774f4632])('拒绝 WOFF/WOFF2 魔数 0x%s', async (magic) => {
    await expect(validateSfntFont(makeProbe(validFontBytes(magic)))).rejects.toThrow(/WOFF/);
  });

  it('拒绝随机魔数', async () => {
    await expect(validateSfntFont(makeProbe(validFontBytes(0xdeadbeef)))).rejects.toThrow(
      /不是有效/,
    );
  });

  it('拒绝 numTables = 0', async () => {
    const bytes = buildSfnt({ tables: [], size: 12 });
    await expect(validateSfntFont(makeProbe(bytes))).rejects.toThrow(/不含任何字体表/);
  });

  it('拒绝不足 12 字节的文件头（长度不足 / 读取短缺）', async () => {
    await expect(validateSfntFont(makeProbe(new Uint8Array(8), 8))).rejects.toThrow(
      /文件头不完整/,
    );
    const bytes = validFontBytes();
    await expect(validateSfntFont(makeProbe(bytes.slice(0, 8), 100))).rejects.toThrow(
      /文件头不完整/,
    );
  });

  it('拒绝表目录截断（声明长度超限 / 实际读取不足）', async () => {
    const bytes = validFontBytes();
    await expect(validateSfntFont(makeProbe(bytes, 40))).rejects.toThrow(/目录不完整/);
    await expect(validateSfntFont(makeProbe(bytes.slice(0, 20), 52))).rejects.toThrow(
      /目录不完整/,
    );
  });

  it('拒绝逐表 offset+length 越界（含 uint32 大偏移）', async () => {
    const overrun = buildSfnt({
      tables: [
        { tag: 'cmap', offset: 60, length: 4 },
        { tag: 'head', offset: 64, length: 4 },
        { tag: 'glyf', offset: 100, length: 20 },
      ],
      size: 110,
    });
    await expect(validateSfntFont(makeProbe(overrun, 110))).rejects.toThrow(/超出文件范围/);

    const huge = buildSfnt({
      tables: [
        { tag: 'cmap', offset: 60, length: 4 },
        { tag: 'head', offset: 64, length: 4 },
        { tag: 'glyf', offset: 0xffffff00, length: 0x200 },
      ],
      size: 4096,
    });
    await expect(validateSfntFont(makeProbe(huge, 4096))).rejects.toThrow(/超出文件范围/);
  });

  it('拒绝指向目录内部或零长度的必要表', async () => {
    const overlapping = buildSfnt({ tables: [DEFAULT_TABLES[0]!, { tag: 'head', offset: 12, length: 4 }] });
    await expect(validateSfntFont(makeProbe(overlapping))).rejects.toThrow(/超出文件范围/);
    const empty = buildSfnt({ tables: [DEFAULT_TABLES[0]!, { tag: 'head', offset: 48, length: 0 }] });
    await expect(validateSfntFont(makeProbe(empty))).rejects.toThrow(/cmap 或 head/);
  });

  it('必须同时包含 cmap 与 head 表', async () => {
    const onlyHead = buildSfnt({
      tables: [{ tag: 'head', offset: 28, length: 4 }],
      size: 32,
    });
    await expect(validateSfntFont(makeProbe(onlyHead))).rejects.toThrow(/cmap/);

    const onlyCmap = buildSfnt({
      tables: [{ tag: 'cmap', offset: 28, length: 4 }],
      size: 32,
    });
    await expect(validateSfntFont(makeProbe(onlyCmap))).rejects.toThrow(/head/);
  });

  it('允许附加其他字体表', async () => {
    const bytes = buildSfnt({
      tables: [
        { tag: 'cmap', offset: 76, length: 4 },
        { tag: 'head', offset: 80, length: 4 },
        { tag: 'name', offset: 84, length: 4 },
        { tag: 'OS/2', offset: 88, length: 4 },
      ],
    });
    await expect(validateSfntFont(makeProbe(bytes))).resolves.toBeUndefined();
  });

  it('大小范围 1..25 MiB：0 字节与超 25 MiB 拒绝，25 MiB 边界接受且只读目录', async () => {
    await expect(validateSfntFont(makeProbe(new Uint8Array(0), 0))).rejects.toThrow(/为空/);

    const oversized = makeProbe(validFontBytes(), MAX_READER_FONT_BYTES + 1);
    await expect(validateSfntFont(oversized)).rejects.toThrow(/过大/);
    expect(oversized.reads).toHaveLength(0);

    const atMax = makeProbe(validFontBytes(), MAX_READER_FONT_BYTES);
    await expect(validateSfntFont(atMax)).resolves.toBeUndefined();
    expect(atMax.reads).toEqual([
      { offset: 0, length: 12 },
      { offset: 12, length: 32 },
    ]);

    // 1 字节不是尺寸错误，而是文件头不完整（不把“最小 1 字节”误报为“为空”）。
    await expect(validateSfntFont(makeProbe(new Uint8Array(1), 1))).rejects.toThrow(
      /文件头不完整/,
    );
  });
});

describe('importReaderFont 成功路径与选择器选项', () => {
  it('校验→复制→核对大小→Font.loadAsync→commit，并清理 picker 缓存副本', async () => {
    const events: string[] = [];
    const fonts: ImportedFont[] = [];
    const cacheUri = pickFontInCache('思源宋体.TTF');
    fsStub.setCopyHook(() => {
      events.push('copy');
    });
    fontStub.onLoad = () => {
      events.push('load');
    };
    const font = await importReaderFont({
      getFonts: async () => fonts,
      commit: async (committed) => {
        events.push('commit');
        expect(fontStub.calls).toHaveLength(1);
        fonts.push(committed);
      },
    });
    expect(font).not.toBeNull();
    if (font === null) {
      return;
    }
    expect(font.id).toMatch(UUID_V4_RE);
    expect(font.displayName).toBe('思源宋体');
    expect(font.format).toBe('ttf');
    expect(font.sizeBytes).toBe(VALID_FONT_SIZE);
    expect(Number.isFinite(font.addedAtMs)).toBe(true);

    const destinationUri = `file:///documents/reader-fonts/${font.id}.ttf`;
    expect(fsStub.files.has(destinationUri)).toBe(true);
    expect(fsStub.createDirectoryCalls).toContainEqual({
      uri: 'file:///documents/reader-fonts',
      options: { intermediates: true, idempotent: true },
    });
    expect(events).toEqual(['copy', 'load', 'commit']);

    const family = `GlintReaderCustom_${font.id.replace(/-/g, '')}`;
    expect(family).toMatch(FAMILY_RE);
    expect(getCustomReaderFontFamily(font.id)).toBe(family);
    expect(fontStub.calls).toHaveLength(1);
    expect(fontStub.calls[0]?.fontMap).toEqual({ [family]: destinationUri });
    expect(fontStub.calls[0]?.source).toBeUndefined();

    expect(pickerStub.calls).toHaveLength(1);
    const pickerOptions = pickerStub.calls[0] as Record<string, unknown>;
    expect(pickerOptions.multiple).toBe(false);
    expect(pickerOptions.copyToCacheDirectory).toBe(true);
    const pickerTypes = pickerOptions.type as string[];
    expect(pickerTypes).toEqual(
      expect.arrayContaining(['font/ttf', 'font/otf', 'application/octet-stream', '*/*']),
    );

    // 仅清理本次 picker 缓存副本；目标文件保留；句柄关闭；不整文件读入 JS。
    expect(fsStub.files.has(cacheUri)).toBe(false);
    expect(fsStub.deleteCalls).toEqual([cacheUri]);
    expect(fsStub.closedHandles).toEqual([cacheUri]);
    expect(fsStub.counters.bytesCalls).toBe(0);
    expect(fsStub.readCalls.every((call) => call.uri === cacheUri)).toBe(true);
    expect(fsStub.readCalls.map((call) => call.length)).toEqual([12, 32]);
    expect([...fsStub.files.keys()]).toEqual([destinationUri]);
    expect(fonts).toEqual([font]);
  });

  it('扩展名大小写不敏感：.OTF 记录为 otf 并使用小写受控路径', async () => {
    pickFontInCache('Fancy.OTF', validFontBytes(0x4f54544f));
    const fonts: ImportedFont[] = [];
    const font = await importReaderFont({
      getFonts: async () => fonts,
      commit: async (value) => {
        fonts.push(value);
      },
    });
    expect(font).not.toBeNull();
    expect(font?.format).toBe('otf');
    expect(font?.displayName).toBe('Fancy');
    expect(font?.sizeBytes).toBe(VALID_FONT_SIZE);
    expect(fsStub.files.has(`file:///documents/reader-fonts/${font?.id}.otf`)).toBe(true);
    expect(fsStub.openModes).toEqual(['r']);
  });

  it('取消选择返回 null；空 assets 也返回 null；picker 异常转为中文错误', async () => {
    const commit = vi.fn();
    await expect(importReaderFont({ getFonts: async () => [], commit })).resolves.toBeNull();
    expect(pickerStub.calls).toHaveLength(1);
    expect(fontStub.calls).toHaveLength(0);
    expect(commit).not.toHaveBeenCalled();

    pickerStub.result = { canceled: false, assets: [] };
    await expect(importReaderFont({ getFonts: async () => [], commit })).resolves.toBeNull();
    expect(fsStub.copyCalls).toHaveLength(0);

    pickerStub.error = new Error('Activity unavailable');
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      '无法打开文件选择器，请稍后重试',
    );
    expect(commit).not.toHaveBeenCalled();
  });
});

describe('importReaderFont 8 款上限与 UUID 不复用', () => {
  it('已有 8 款时拒绝第 9 款，不打开选择器、不提交', async () => {
    const existing = Array.from({ length: MAX_READER_CUSTOM_FONTS }, (_, index) =>
      makeExistingFont(index),
    );
    const commit = vi.fn();
    await expect(importReaderFont({ getFonts: async () => existing, commit })).rejects.toThrow(
      /最多只能添加 8 款/,
    );
    expect(pickerStub.calls).toHaveLength(0);
    expect(commit).not.toHaveBeenCalled();
    expect(fsStub.copyCalls).toHaveLength(0);
  });

  it('已有 7 款时允许导入第 8 款', async () => {
    const fonts = Array.from({ length: MAX_READER_CUSTOM_FONTS - 1 }, (_, index) =>
      makeExistingFont(index),
    );
    pickFontInCache('第八款.ttf');
    const imported = await importReaderFont({
      getFonts: async () => fonts,
      commit: async (value) => {
        fonts.push(value);
      },
    });
    expect(imported).not.toBeNull();
    expect(fonts).toHaveLength(MAX_READER_CUSTOM_FONTS);
    expect(fonts[7]?.id).toBe(imported?.id);
  });

  it('同名重复导入、删除后重导都生成新 UUID 与新路径，不复用旧标识', async () => {
    const fonts: ImportedFont[] = [];
    const imported: ImportedFont[] = [];
    const options = {
      getFonts: async () => fonts,
      commit: async (font: ImportedFont) => {
        fonts.push(font);
        imported.push(font);
      },
    };

    pickFontInCache('同名字体.ttf');
    const first = await importReaderFont(options);
    expect(first).not.toBeNull();
    if (first === null) {
      return;
    }
    const firstUri = `file:///documents/reader-fonts/${first.id}.ttf`;
    expect(fsStub.files.has(firstUri)).toBe(true);

    pickFontInCache('同名字体.ttf');
    const second = await importReaderFont(options);
    expect(second).not.toBeNull();
    if (second === null) {
      return;
    }
    const secondUri = `file:///documents/reader-fonts/${second.id}.ttf`;
    expect(first.id).not.toBe(second.id);
    expect(second.displayName).toBe('同名字体');
    expect(fsStub.files.has(firstUri)).toBe(true);
    expect(fsStub.files.has(secondUri)).toBe(true);

    await deleteCustomReaderFontFile(first);
    fonts.splice(
      fonts.findIndex((font) => font.id === first.id),
      1,
    );
    expect(fsStub.files.has(firstUri)).toBe(false);
    expect(fsStub.files.has(secondUri)).toBe(true);

    pickFontInCache('同名字体.ttf');
    const third = await importReaderFont(options);
    expect(third).not.toBeNull();
    if (third === null) {
      return;
    }
    const thirdUri = `file:///documents/reader-fonts/${third.id}.ttf`;
    expect(third.id).not.toBe(first.id);
    expect(third.id).not.toBe(second.id);
    expect(fsStub.files.has(thirdUri)).toBe(true);
    expect(new Set(imported.map((font) => font.id)).size).toBe(3);
    expect(
      new Set([
        getCustomReaderFontFamily(first.id),
        getCustomReaderFontFamily(second.id),
        getCustomReaderFontFamily(third.id),
      ]).size,
    ).toBe(3);
  });
});

describe('importReaderFont 输入拒绝与清理', () => {
  it.each([
    'font.ttc',
    'font.woff',
    'font.woff2',
    'font.txt',
    'font',
    '.ttf',
    'font.ttf.bak',
  ])('拒绝不支持的文件名 %s，并清理 picker 缓存', async (name) => {
    const cacheUri = pickFontInCache(name);
    const commit = vi.fn();
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      /仅支持 \.ttf 或 \.otf/,
    );
    expect(commit).not.toHaveBeenCalled();
    expect(fsStub.copyCalls).toHaveLength(0);
    expect(fsStub.files.has(cacheUri)).toBe(false);
    expect([...fsStub.files.keys()]).toEqual([]);
  });

  it('空文件与超 25 MiB 文件拒绝（过大文件不读取内容）', async () => {
    const commit = vi.fn();
    const emptyUri = pickFontInCache('空.ttf', new Uint8Array(0));
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(/为空/);
    expect(fsStub.files.has(emptyUri)).toBe(false);

    const hugeUri = 'file:///cache/DocumentPicker/huge.ttf';
    fsStub.write(hugeUri, validFontBytes(), MAX_READER_FONT_BYTES + 1);
    pickerStub.result = {
      canceled: false,
      assets: [{ name: '过大.ttf', uri: hugeUri, size: MAX_READER_FONT_BYTES + 1 }],
    };
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(/过大/);
    expect(fsStub.files.has(hugeUri)).toBe(false);
    expect(fsStub.readCalls).toHaveLength(0);
    expect(commit).not.toHaveBeenCalled();
    expect(fsStub.copyCalls).toHaveLength(0);
  });

  it('picker 返回缺失文件/空 URL/空文件名时给出中文错误并清理缓存', async () => {
    const commit = vi.fn();
    pickerStub.result = {
      canceled: false,
      assets: [{ name: '不存在.ttf', uri: 'file:///cache/DocumentPicker/missing.ttf' }],
    };
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      /无法读取所选字体文件/,
    );

    const cacheUri = pickFontInCache('有名字.ttf');
    pickerStub.result = {
      canceled: false,
      assets: [{ name: '   ', uri: cacheUri }],
    };
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      /无法读取所选字体文件名/,
    );
    expect(fsStub.files.has(cacheUri)).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });

  it('SFNT 非法（ttcf / 目录截断）时不复制、不加载、不提交，并关闭句柄与清理缓存', async () => {
    const commit = vi.fn();
    const ttcfUri = pickFontInCache('集合.ttf', buildSfnt({ magic: 0x74746366 }));
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      /字体集合/,
    );
    expect(fsStub.files.has(ttcfUri)).toBe(false);
    expect(fsStub.copyCalls).toHaveLength(0);
    expect(fontStub.calls).toHaveLength(0);
    expect(commit).not.toHaveBeenCalled();
    expect(fsStub.closedHandles).toEqual([ttcfUri]);

    const truncatedUri = pickFontInCache('截断.ttf', validFontBytes().slice(0, 20));
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      /目录不完整/,
    );
    expect(fsStub.files.has(truncatedUri)).toBe(false);
    expect(fsStub.copyCalls).toHaveLength(0);
    expect(fsStub.closedHandles).toEqual([ttcfUri, truncatedUri]);
    expect([...fsStub.files.keys()]).toEqual([]);
  });

  it('只清理 picker 缓存：缓存目录之外的用户源文件绝不删除', async () => {
    const sourceUri = 'file:///storage/emulated/0/Download/用户字体.ttf';
    fsStub.write(sourceUri, validFontBytes());
    pickerStub.result = {
      canceled: false,
      assets: [{ name: '用户字体.ttf', uri: sourceUri, size: VALID_FONT_SIZE }],
    };
    const fonts: ImportedFont[] = [];
    const font = await importReaderFont({
      getFonts: async () => fonts,
      commit: async (value) => {
        fonts.push(value);
      },
    });
    expect(font).not.toBeNull();
    expect(fsStub.files.has(sourceUri)).toBe(true);
    expect(fsStub.deleteCalls).not.toContain(sourceUri);
    expect(fsStub.files.size).toBe(2);
  });

  it('带 .. 的缓存路径不被清理（防路径穿越删除）', async () => {
    const trickyUri = 'file:///cache/../documents/keep.ttf';
    fsStub.write(trickyUri, validFontBytes());
    pickerStub.result = {
      canceled: false,
      assets: [{ name: 'keep.ttf', uri: trickyUri, size: VALID_FONT_SIZE }],
    };
    const font = await importReaderFont({
      getFonts: async () => [],
      commit: async () => {},
    });
    expect(font).not.toBeNull();
    expect(fsStub.files.has(trickyUri)).toBe(true);
    expect(fsStub.deleteCalls).not.toContain(trickyUri);
  });
});

describe('importReaderFont 失败回滚与偏好保留', () => {
  it('复制失败 → 中文错误、清理 picker 缓存且无目标残留', async () => {
    const cacheUri = pickFontInCache('复制失败.ttf');
    fsStub.setCopyHook(() => {
      throw new Error('ENOSPC');
    });
    const commit = vi.fn();
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      /字体保存失败/,
    );
    expect(commit).not.toHaveBeenCalled();
    expect(fontStub.calls).toHaveLength(0);
    expect(fsStub.files.has(cacheUri)).toBe(false);
    expect([...fsStub.files.keys()]).toEqual([]);
  });

  it('复制目标大小不一致 → 删除新目标并报错（不加载、不提交）', async () => {
    const cacheUri = 'file:///cache/DocumentPicker/size-mismatch.ttf';
    // 源声称 60 字节（实际只有 52 字节）：复制完成后目标大小校验失败。
    fsStub.write(cacheUri, validFontBytes(), VALID_FONT_SIZE + 8);
    pickerStub.result = {
      canceled: false,
      assets: [{ name: '大小不符.ttf', uri: cacheUri, size: VALID_FONT_SIZE + 8 }],
    };
    const commit = vi.fn();
    await expect(importReaderFont({ getFonts: async () => [], commit })).rejects.toThrow(
      /写入不完整/,
    );
    expect(fontStub.calls).toHaveLength(0);
    expect(commit).not.toHaveBeenCalled();
    expect(fsStub.deleteCalls.some((uri) => uri.startsWith('file:///documents/reader-fonts/'))).toBe(
      true,
    );
    expect(fsStub.files.has(cacheUri)).toBe(false);
    expect([...fsStub.files.keys()]).toEqual([]);
  });

  it('Font.loadAsync 失败 → 清理新目标并保留原偏好（不提交）', async () => {
    const fonts = [makeExistingFont(0)];
    const cacheUri = pickFontInCache('加载失败.ttf');
    fontStub.failure = new Error('native font loader error');
    const commit = vi.fn();
    await expect(
      importReaderFont({ getFonts: async () => fonts, commit }),
    ).rejects.toThrow(/字体加载失败/);
    expect(commit).not.toHaveBeenCalled();
    expect(fonts).toHaveLength(1);
    expect(fsStub.files.has(cacheUri)).toBe(false);
    expect(fsStub.deleteCalls.some((uri) => uri.startsWith('file:///documents/reader-fonts/'))).toBe(
      true,
    );
    expect([...fsStub.files.keys()]).toEqual([]);
  });

  it('commit 失败 → 先加载再提交，随后清理新目标并保留原偏好', async () => {
    const fonts = [makeExistingFont(0)];
    const events: string[] = [];
    const cacheUri = pickFontInCache('提交失败.ttf');
    fontStub.onLoad = () => {
      events.push('load');
    };
    const commit = vi.fn(async () => {
      events.push('commit');
      throw new Error('sqlite busy');
    });
    await expect(
      importReaderFont({ getFonts: async () => [...fonts], commit }),
    ).rejects.toThrow(/保存自定义字体失败/);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['load', 'commit']);
    expect(fonts).toHaveLength(1);
    expect(fsStub.files.has(cacheUri)).toBe(false);
    expect(fsStub.deleteCalls.some((uri) => uri.startsWith('file:///documents/reader-fonts/'))).toBe(
      true,
    );
    expect([...fsStub.files.keys()]).toEqual([]);
  });
});

describe('getCustomReaderFontFamily 标识校验', () => {
  it('生成 GlintReaderCustom_ + 32 位无连字符 UUID（大小写归一）', () => {
    const family = getCustomReaderFontFamily('123E4567-E89B-42D3-A456-426614174000');
    expect(family).toBe('GlintReaderCustom_123e4567e89b42d3a456426614174000');
    expect(family).toMatch(FAMILY_RE);
  });

  it.each([
    '',
    'not-a-uuid',
    '../etc/passwd',
    '123e4567-e89b-42d3-a456-426614174000/../x',
    '123e4567e89b42d3a456426614174000',
    '123e4567-e89b-42d3-a456-426614174000\n',
    '123e4567-e89b-42d3-a456-42661417400g',
    '123e4567-e89b-42d3-a456-42661417400',
  ])('拒绝非法 UUID %j', (id) => {
    expect(() => getCustomReaderFontFamily(id)).toThrow('字体标识无效');
  });
});

describe('loadCustomReaderFont', () => {
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const uri = `file:///documents/reader-fonts/${id}.ttf`;
  const family = 'GlintReaderCustom_123e4567e89b42d3a456426614174000';

  it('按受控路径重建文件名并映射加载', async () => {
    fsStub.write(uri, validFontBytes());
    await loadCustomReaderFont(makeFont());
    expect(fontStub.calls).toHaveLength(1);
    expect(fontStub.calls[0]?.fontMap).toEqual({ [family]: uri });
  });

  it('文件不存在时先报错，即使 expo-font 已缓存该字体族也不调用 loadAsync', async () => {
    fsStub.write(uri, validFontBytes());
    await loadCustomReaderFont(makeFont());
    expect(fontStub.calls).toHaveLength(1);

    fsStub.files.delete(uri);
    await expect(loadCustomReaderFont(makeFont())).rejects.toThrow('字体文件不存在，请重新导入');
    expect(fontStub.calls).toHaveLength(1);
  });

  it('已缓存字体的文件被损坏或截断时拒绝复用', async () => {
    fsStub.write(uri, validFontBytes());
    await loadCustomReaderFont(makeFont());
    fsStub.write(uri, validFontBytes(0xdeadbeef));
    await expect(loadCustomReaderFont(makeFont())).rejects.toThrow(/字体加载失败/);
    fsStub.write(uri, new Uint8Array(12));
    await expect(loadCustomReaderFont(makeFont())).rejects.toThrow(/字体加载失败/);
    expect(fontStub.calls).toHaveLength(1);
  });

  it('加载失败包装为中文错误', async () => {
    fsStub.write(uri, validFontBytes());
    fontStub.failure = new Error('native error');
    await expect(loadCustomReaderFont(makeFont())).rejects.toThrow(/字体加载失败/);
  });

  it('非法 id / format 直接拒绝，不触达文件与加载', async () => {
    await expect(loadCustomReaderFont(makeFont({ id: '../x' }))).rejects.toThrow('字体标识无效');
    await expect(loadCustomReaderFont(makeFont({ format: '../../evil' }))).rejects.toThrow(
      '字体格式无效',
    );
    await expect(loadCustomReaderFont(makeFont({ format: 'woff' }))).rejects.toThrow('字体格式无效');
    expect(fontStub.calls).toHaveLength(0);
    expect(fsStub.readCalls).toHaveLength(0);
  });
});

describe('deleteCustomReaderFontFile', () => {
  const id = '123e4567-e89b-42d3-a456-426614174000';

  it('按受控路径重建并只删除目标文件，不碰其他文件', async () => {
    const target = `file:///documents/reader-fonts/${id}.otf`;
    const other = 'file:///documents/reader-fonts/other.ttf';
    const source = 'file:///storage/emulated/0/Download/source.otf';
    fsStub.write(target, validFontBytes());
    fsStub.write(other, validFontBytes());
    fsStub.write(source, validFontBytes());
    await deleteCustomReaderFontFile(makeFont({ format: 'otf' }));
    expect(fsStub.files.has(target)).toBe(false);
    expect(fsStub.files.has(other)).toBe(true);
    expect(fsStub.files.has(source)).toBe(true);
    expect(fsStub.deleteCalls).toEqual([target]);
  });

  it('文件已不存在时幂等返回（不抛错）', async () => {
    await expect(deleteCustomReaderFontFile(makeFont())).resolves.toBeUndefined();
    expect(fsStub.deleteCalls).toEqual([]);
  });

  it('拒绝非法 id / format，绝不在 reader-fonts 之外删除', async () => {
    const outside = 'file:///documents/evil.ttf';
    fsStub.write(outside, validFontBytes());
    await expect(deleteCustomReaderFontFile(makeFont({ id: '../evil' }))).rejects.toThrow(
      '字体标识无效',
    );
    await expect(
      deleteCustomReaderFontFile(makeFont({ format: 'ttf/../../documents/evil' })),
    ).rejects.toThrow('字体格式无效');
    await expect(deleteCustomReaderFontFile(makeFont({ format: 'woff' }))).rejects.toThrow(
      '字体格式无效',
    );
    expect(fsStub.deleteCalls).toEqual([]);
    expect(fsStub.files.has(outside)).toBe(true);
  });

  it('删除抛错时包装为中文错误', async () => {
    const target = `file:///documents/reader-fonts/${id}.ttf`;
    fsStub.write(target, validFontBytes());
    fsStub.setDeleteHook(() => {
      throw new Error('EACCES');
    });
    await expect(deleteCustomReaderFontFile(makeFont())).rejects.toThrow('删除字体文件失败，请重试');
  });
});

