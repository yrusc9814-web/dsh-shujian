/**
 * M3.5-B / N-05：文件读取异常兜底（`pickImportFile`）。
 *
 * `expo-document-picker` 与 `expo-file-system` 都是原生模块，这里用 `vi.mock`
 * 提供最小桩，专测「系统文件流抛错」是否被收敛为 `read_failed`，而不是
 * 留下未捕获的 Promise 拒绝。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 每个用例可改写的桩状态。 */
const stub = vi.hoisted(() => ({
  pickResult: { canceled: true } as unknown,
  pickThrow: null as Error | null,
  fileCtorThrow: null as Error | null,
  fileSize: undefined as number | undefined,
  sizeGetterThrow: false,
  fileBytes: new Uint8Array([1, 2, 3]) as Uint8Array,
  bytesThrow: null as Error | null,
}));

vi.mock('expo-document-picker', () => ({
  getDocumentAsync: async () => {
    if (stub.pickThrow !== null) {
      throw stub.pickThrow;
    }
    return stub.pickResult;
  },
}));

vi.mock('expo-file-system', () => ({
  File: class {
    constructor(_uri: string) {
      if (stub.fileCtorThrow !== null) {
        throw stub.fileCtorThrow;
      }
    }

    get size(): number | undefined {
      if (stub.sizeGetterThrow) {
        throw new Error('EACCES: permission denied');
      }
      return stub.fileSize;
    }

    async bytes(): Promise<Uint8Array> {
      if (stub.bytesThrow !== null) {
        throw stub.bytesThrow;
      }
      return stub.fileBytes;
    }
  },
}));

import { pickImportFile } from '../file-picker';

/** 构造一次「选中了文件」的选择器结果。 */
function pickedAsset(input: {
  readonly name?: string;
  readonly size?: number;
  readonly uri?: string;
}): unknown {
  return {
    canceled: false,
    assets: [
      {
        name: input.name ?? '测试书.epub',
        ...(input.size === undefined ? {} : { size: input.size }),
        uri: input.uri ?? 'file:///cache/测试书.epub',
      },
    ],
  };
}

beforeEach(() => {
  stub.pickResult = { canceled: true };
  stub.pickThrow = null;
  stub.fileCtorThrow = null;
  stub.fileSize = undefined;
  stub.sizeGetterThrow = false;
  stub.fileBytes = new Uint8Array([1, 2, 3]);
  stub.bytesThrow = null;
});

describe('N-05 pickImportFile 读取异常兜底', () => {
  it('取消 / 选择器抛错都回落 cancelled（不抛）', async () => {
    expect(await pickImportFile('epub')).toEqual({ kind: 'cancelled' });
    stub.pickThrow = new Error('picker unavailable');
    expect(await pickImportFile('txt')).toEqual({ kind: 'cancelled' });
  });

  it('正常路径返回 picked（含文件名与字节）', async () => {
    stub.pickResult = pickedAsset({ name: '山月记.txt', size: 3 });
    const picked = await pickImportFile('txt');
    expect(picked.kind).toBe('picked');
    if (picked.kind === 'picked') {
      expect(picked.fileName).toBe('山月记.txt');
      expect(picked.uri).toBe('file:///cache/测试书.epub');
      expect([...picked.bytes]).toEqual([1, 2, 3]);
    }
  });

  it('体积超限返回 too_large（选择器上报 / 实际字节两种来源都覆盖）', async () => {
    stub.pickResult = pickedAsset({ size: 26 * 1024 * 1024 });
    expect(await pickImportFile('epub')).toMatchObject({ kind: 'too_large' });

    stub.pickResult = pickedAsset({ size: 3 });
    stub.fileBytes = new Uint8Array(26 * 1024 * 1024);
    const oversized = await pickImportFile('pack');
    expect(oversized.kind).toBe('too_large');
    if (oversized.kind === 'too_large') {
      expect(oversized.size).toBe(26 * 1024 * 1024);
    }
  });

  it('file.bytes() 抛错 → read_failed（绝不抛给调用方）', async () => {
    stub.pickResult = pickedAsset({});
    stub.bytesThrow = new Error('ENOENT: file moved');
    expect(await pickImportFile('epub')).toEqual({
      kind: 'read_failed',
      fileName: '测试书.epub',
    });
  });

  it('file.size getter 抛错 → read_failed（选择器未上报 size 时的兜底）', async () => {
    stub.pickResult = pickedAsset({});
    stub.sizeGetterThrow = true;
    expect(await pickImportFile('txt')).toEqual({
      kind: 'read_failed',
      fileName: '测试书.epub',
    });
  });

  it('File 构造失败（无法定位文件）→ cancelled（不抛）', async () => {
    stub.pickResult = pickedAsset({});
    stub.fileCtorThrow = new Error('invalid uri');
    expect(await pickImportFile('txt')).toEqual({ kind: 'cancelled' });
  });

  it('无名文件回落「未命名.<kind>」，失败时也带上可读文件名', async () => {
    stub.pickResult = pickedAsset({ name: '   ' });
    stub.bytesThrow = new Error('corrupted');
    expect(await pickImportFile('pack')).toEqual({
      kind: 'read_failed',
      fileName: '未命名.pack',
    });
  });
});
