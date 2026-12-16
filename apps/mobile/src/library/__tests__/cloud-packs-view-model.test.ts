/**
 * 书房页「书院云端书包」视图模型单测（T-M4-B4）。
 *
 * 只覆盖纯函数：三态 → 操作按钮文案、metaLabel、清单顺序与本地书匹配。
 * 不触网、不碰 SQLite、不依赖任何原生模块。
 */
import { describe, expect, it } from 'vitest';

import type { CloudPackLocalBook, CloudPackManifestEntry } from '../../sync';
import { buildCloudPackViewItems, toCloudPackViewItem } from '../view-model';

/** 构造 manifest 条目（默认 v2，字段可覆盖）。 */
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

/** 构造本地书行（默认 v1 且 packId 与 makeEntry 对齐）。 */
function makeLocalBook(overrides: Partial<CloudPackLocalBook> = {}): CloudPackLocalBook {
  return { id: 'book-1', packId: 'pack-a', packVersion: 1, ...overrides };
}

describe('toCloudPackViewItem', () => {
  it('未安装 → 下载，并带上 manifest 摘要', () => {
    const view = toCloudPackViewItem({
      entry: makeEntry(),
      status: 'not_installed',
      localBookId: null,
      localPackVersion: null,
      versionTransitionLabel: null,
    });
    expect(view.actionLabel).toBe('下载');
    expect(view.metaLabel).toBe('v2 · 3 章 · 12 题 · 2 KB');
    expect(view.status).toBe('not_installed');
    expect(view.localBookId).toBeNull();
    expect(view.localPackVersion).toBeNull();
    expect(view.versionTransitionLabel).toBeNull();
  });

  it('可升级 → 升级 v2，保留 v1 → v2 过渡标签与本地书 id', () => {
    const view = toCloudPackViewItem({
      entry: makeEntry(),
      status: 'update_available',
      localBookId: 'book-1',
      localPackVersion: 1,
      versionTransitionLabel: 'v1 → v2',
    });
    expect(view.actionLabel).toBe('升级 v2');
    expect(view.metaLabel).toBe('v2 · 3 章 · 12 题 · 2 KB');
    expect(view.localBookId).toBe('book-1');
    expect(view.localPackVersion).toBe(1);
    expect(view.versionTransitionLabel).toBe('v1 → v2');
  });

  it('已安装 → 已装 v2（不提示重复下载）', () => {
    const view = toCloudPackViewItem({
      entry: makeEntry({ packVersion: 3 }),
      status: 'installed',
      localBookId: 'book-9',
      localPackVersion: 3,
      versionTransitionLabel: null,
    });
    expect(view.actionLabel).toBe('已装 v3');
    expect(view.metaLabel).toBe('v3 · 3 章 · 12 题 · 2 KB');
    expect(view.localPackVersion).toBe(3);
  });
});

describe('buildCloudPackViewItems', () => {
  it('无本地书时全部 not_installed', () => {
    const items = buildCloudPackViewItems([makeEntry(), makeEntry({ packId: 'pack-b' })], []);
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.status === 'not_installed')).toBe(true);
    expect(items.every((item) => item.actionLabel === '下载')).toBe(true);
  });

  it('保持 manifest 原顺序，并区分三态文案', () => {
    const items = buildCloudPackViewItems(
      [
        makeEntry({ packId: 'pack-a', title: '甲' }),
        makeEntry({ packId: 'pack-b', title: '乙', packVersion: 2 }),
        makeEntry({ packId: 'pack-c', title: '丙', packVersion: 5 }),
      ],
      [
        makeLocalBook({ id: 'book-a', packId: 'pack-a', packVersion: 1 }),
        makeLocalBook({ id: 'book-c', packId: 'pack-c', packVersion: 5 }),
      ],
    );
    expect(items.map((item) => item.entry.packId)).toEqual(['pack-a', 'pack-b', 'pack-c']);
    expect(items.map((item) => item.status)).toEqual([
      'update_available',
      'not_installed',
      'installed',
    ]);
    expect(items.map((item) => item.actionLabel)).toEqual(['升级 v2', '下载', '已装 v5']);
    expect(items[0]?.versionTransitionLabel).toBe('v1 → v2');
    expect(items[0]?.localBookId).toBe('book-a');
    expect(items[2]?.localBookId).toBe('book-c');
    expect(items[1]?.localBookId).toBeNull();
  });

  it('本地 packId 为 null 的书被忽略，不会把未装说成已装', () => {
    const items = buildCloudPackViewItems(
      [makeEntry()],
      [makeLocalBook({ id: 'book-local-only', packId: null, packVersion: null })],
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.status).toBe('not_installed');
    expect(items[0]?.actionLabel).toBe('下载');
    expect(items[0]?.localBookId).toBeNull();
    expect(items[0]?.localPackVersion).toBeNull();
  });

  it('本地版本更高时不降级，按已装展示', () => {
    const items = buildCloudPackViewItems(
      [makeEntry({ packVersion: 2 })],
      [makeLocalBook({ packVersion: 4 })],
    );
    expect(items[0]?.status).toBe('installed');
    expect(items[0]?.actionLabel).toBe('已装 v2');
    expect(items[0]?.versionTransitionLabel).toBeNull();
  });
});
