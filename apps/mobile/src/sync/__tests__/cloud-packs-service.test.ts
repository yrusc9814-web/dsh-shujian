/**
 * 云书包纯函数与服务层单测（T-M4-B4）：diff 三态 / 字节格式化 / Toast 文案。
 */
import { describe, expect, it } from 'vitest';

import {
  diffCloudPacksWithLibrary,
  formatByteSize,
  formatCloudPackMeta,
  describeCloudPackApplyToast,
  type CloudPackManifestEntry,
  type CloudPackLocalBook,
} from '../cloud-packs-service';

/** 构造 manifest 条目（默认字段可覆盖）。 */
function makeEntry(overrides: Partial<CloudPackManifestEntry> = {}): CloudPackManifestEntry {
  return {
    packId: 'pack-a',
    packVersion: 2,
    title: '提问的艺术',
    author: '测试作者',
    kind: 'methodology',
    subtitle: null,
    summary: null,
    cover: {},
    questionCount: 12,
    chapterCount: 3,
    cardCount: 4,
    sizeBytes: 2048,
    sha256: 'ab'.repeat(32),
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeLocalBook(overrides: Partial<CloudPackLocalBook> = {}): CloudPackLocalBook {
  return {
    id: 'book-1',
    packId: 'pack-a',
    packVersion: 1,
    ...overrides,
  };
}

describe('diffCloudPacksWithLibrary', () => {
  it('无本地匹配 → not_installed', () => {
    const items = diffCloudPacksWithLibrary([makeEntry()], []);
    expect(items).toHaveLength(1);
    expect(items[0]?.status).toBe('not_installed');
    expect(items[0]?.localBookId).toBeNull();
    expect(items[0]?.localPackVersion).toBeNull();
    expect(items[0]?.versionTransitionLabel).toBeNull();
  });

  it('本地版本更低 → update_available 且带 v1 → v2 过渡标签', () => {
    const items = diffCloudPacksWithLibrary([makeEntry()], [makeLocalBook({ packVersion: 1 })]);
    expect(items[0]?.status).toBe('update_available');
    expect(items[0]?.localBookId).toBe('book-1');
    expect(items[0]?.localPackVersion).toBe(1);
    expect(items[0]?.versionTransitionLabel).toBe('v1 → v2');
  });

  it('本地 packVersion 为 null（老库）→ update_available，按 v0 起算', () => {
    const items = diffCloudPacksWithLibrary(
      [makeEntry({ packVersion: 1 })],
      [makeLocalBook({ packVersion: null })],
    );
    expect(items[0]?.status).toBe('update_available');
    expect(items[0]?.localPackVersion).toBe(0);
    expect(items[0]?.versionTransitionLabel).toBe('v0 → v1');
  });

  it('同版本 → installed 且无过渡标签；本地版本更高（不降级）也 installed', () => {
    const same = diffCloudPacksWithLibrary(
      [makeEntry({ packVersion: 2 })],
      [makeLocalBook({ packVersion: 2 })],
    );
    expect(same[0]?.status).toBe('installed');
    expect(same[0]?.versionTransitionLabel).toBeNull();
    expect(same[0]?.localPackVersion).toBe(2);

    const newerLocal = diffCloudPacksWithLibrary(
      [makeEntry({ packVersion: 1 })],
      [makeLocalBook({ packVersion: 3 })],
    );
    expect(newerLocal[0]?.status).toBe('installed');
    expect(newerLocal[0]?.versionTransitionLabel).toBeNull();
  });

  it('保持 manifestPacks 原顺序', () => {
    const items = diffCloudPacksWithLibrary(
      [
        makeEntry({ packId: 'pack-b', packVersion: 5 }),
        makeEntry({ packId: 'pack-a', packVersion: 1 }),
        makeEntry({ packId: 'pack-c', packVersion: 2 }),
      ],
      [makeLocalBook({ id: 'book-b', packId: 'pack-b', packVersion: 4 })],
    );
    expect(items.map((item) => item.entry.packId)).toEqual(['pack-b', 'pack-a', 'pack-c']);
    expect(items[0]?.status).toBe('update_available');
    expect(items[0]?.versionTransitionLabel).toBe('v4 → v5');
    expect(items[1]?.status).toBe('not_installed');
    expect(items[2]?.status).toBe('not_installed');
  });

  it('本地 packId 为 null（纯本地导入）的书不参与对比', () => {
    const items = diffCloudPacksWithLibrary(
      [makeEntry({ packId: 'pack-a', packVersion: 1 })],
      [makeLocalBook({ id: 'book-local', packId: null, packVersion: null })],
    );
    expect(items[0]?.status).toBe('not_installed');
    expect(items[0]?.localBookId).toBeNull();
  });
});

describe('formatByteSize', () => {
  it('非法与 <=0 一律 0 B', () => {
    expect(formatByteSize(0)).toBe('0 B');
    expect(formatByteSize(-5)).toBe('0 B');
    expect(formatByteSize(Number.NaN)).toBe('0 B');
    expect(formatByteSize(Number.POSITIVE_INFINITY)).toBe('0 B');
  });

  it('字节区间', () => {
    expect(formatByteSize(1)).toBe('1 B');
    expect(formatByteSize(1023.4)).toBe('1023 B');
  });

  it('KB 区间保留 1 位小数并去掉尾随 .0', () => {
    expect(formatByteSize(1024)).toBe('1 KB');
    expect(formatByteSize(2048)).toBe('2 KB');
    expect(formatByteSize(1536)).toBe('1.5 KB');
    expect(formatByteSize(12.5 * 1024)).toBe('12.5 KB');
  });

  it('MB 区间', () => {
    expect(formatByteSize(1024 * 1024)).toBe('1 MB');
    expect(formatByteSize(3.2 * 1024 * 1024)).toBe('3.2 MB');
  });
});

describe('formatCloudPackMeta', () => {
  it('拼接 版本 · 章 · 题 · 大小', () => {
    expect(formatCloudPackMeta(makeEntry({ packVersion: 3, chapterCount: 5, questionCount: 21, sizeBytes: 2048 }))).toBe(
      'v3 · 5 章 · 21 题 · 2 KB',
    );
    expect(formatCloudPackMeta(makeEntry({ sizeBytes: 0 }))).toBe('v2 · 3 章 · 12 题 · 0 B');
  });
});

describe('describeCloudPackApplyToast', () => {
  it('inserted / upgraded / unchanged 三态文案', () => {
    expect(describeCloudPackApplyToast({ action: 'inserted', title: '提问的艺术', packVersion: 1 })).toBe(
      '《提问的艺术》已加入书房',
    );
    expect(describeCloudPackApplyToast({ action: 'upgraded', title: '提问的艺术', packVersion: 2 })).toBe(
      '《提问的艺术》已升级至 v2，历史进度与批注已无损对齐',
    );
    expect(describeCloudPackApplyToast({ action: 'unchanged', title: '提问的艺术', packVersion: 2 })).toBe(
      '《提问的艺术》已是 v2，无需重复下载',
    );
  });
});
