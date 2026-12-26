/**
 * T-VAN-318：详情页移除 / 删除 —— AC4 钩子互斥 + AC5 详情卡与二次确认 + AC6 UI / 离线清单测试。
 *
 * - 文案与离线清单重算只测纯函数；
 * - 钩子与详情组件的接线沿用仓库既有方式：只读源码断言，不加载 React / RN。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import type { CloudPackLocalBook, CloudPackManifestEntry } from '../../sync';
import { buildCloudPackViewItems } from '../view-model';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

/** 取源码中从 startAnchor 开始到 endAnchor 的区间（断言调用顺序用）。 */
function sliceBetween(source: string, startAnchor: string, endAnchor: string): string {
  const start = source.indexOf(startAnchor);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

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

describe('AC5 二次确认文案（BookDetailContent 内的 buildBookRemovalConfirmCopy）', () => {
  const source = readSource('../../components/BookDetailContent.tsx');
  const copyBlock = sliceBetween(
    source,
    'export function buildBookRemovalConfirmCopy(',
    '/**\n * 书籍详情内容主体。',
  );

  it('永久删除：标题与正文逐字匹配，带真实划线数', () => {
    expect(copyBlock).toContain('title: `永久删除《${preview.title}》？`');
    expect(copyBlock).toContain(
      'body: `将清除本书正文、阅读进度及 ${highlightCount} 条划线与想法，释放可复用空间。历史打卡、对练复盘与已获积分不受影响。`',
    );
    expect(copyBlock).toContain("confirmLabel: '永久删除'");
  });

  it('从本机移除：标题与正文包含清空 / 隐藏 / 保留 / 重下恢复四层信息', () => {
    expect(copyBlock).toContain('title: `从本机移除《${preview.title}》？`');
    expect(copyBlock).toContain('清空本机正文');
    expect(copyBlock).toContain('释放可复用空间');
    expect(copyBlock).toContain('书架、训练场与金句本');
    expect(copyBlock).toContain('已同步的阅读进度、划线与书院共享会保留');
    expect(copyBlock).toContain('重新下载即可恢复');
    expect(copyBlock).toContain("confirmLabel: '从本机移除'");
  });

  it('仅 sharedHighlightCount > 0 时展示取消共享选项，文案带条数', () => {
    expect(copyBlock).toContain('const sharedToggleLabel =');
    expect(copyBlock).toContain('sharedCount > 0');
    expect(copyBlock).toContain(
      '`同时取消书院共享（共 ${sharedCount} 条，保留个人私人批注）`',
    );
    expect(copyBlock).toContain(': null;');
  });
});

describe('AC6 离线清单：删除后用最新本地书立即重算已有云清单', () => {
  it('被删书对应条目立刻从「已装」变回「下载」，其余条目不受影响（零网络）', () => {
    const manifest = [
      makeEntry({ packId: 'pack-a', packVersion: 2 }),
      makeEntry({ packId: 'pack-b', packVersion: 1 }),
    ];
    const before: CloudPackLocalBook[] = [
      { id: 'book-a', packId: 'pack-a', packVersion: 2 },
      { id: 'book-b', packId: 'pack-b', packVersion: 1 },
    ];
    const beforeItems = buildCloudPackViewItems(manifest, before);
    expect(beforeItems.map((item) => item.actionLabel)).toEqual(['已装 v2', '已装 v1']);

    // 删除 book-a 后：不触网，只用最新 books + 已有 manifest 重算。
    const afterBooks = before.filter((book) => book.id !== 'book-a');
    const afterItems = buildCloudPackViewItems(
      beforeItems.map((item) => item.entry),
      afterBooks,
    );
    expect(afterItems.map((item) => item.entry.packId)).toEqual(['pack-a', 'pack-b']);
    expect(afterItems[0]?.status).toBe('not_installed');
    expect(afterItems[0]?.actionLabel).toBe('下载');
    expect(afterItems[0]?.localBookId).toBeNull();
    expect(afterItems[1]?.status).toBe('installed');
    expect(afterItems[1]?.actionLabel).toBe('已装 v1');
    expect(afterItems[1]?.localBookId).toBe('book-b');
  });
});

describe('AC4 useLibrary 钩子互斥与离线重算接线', () => {
  const source = readSource('../use-library.ts');
  const deleteBookBlock = sliceBetween(
    source,
    'const deleteBook = useCallback(',
    '/** 粘贴长文：标题 / 正文由抽屉表单给出。 */',
  );
  const downloadBlock = sliceBetween(
    source,
    'const downloadCloudPack = useCallback(',
    'return useMemo<LibraryController>(',
  );

  it('控制器暴露 previewBookRemoval 与 deleteBook，并接 DB 约定函数', () => {
    expect(source).toContain(
      "import { deleteBookFromLibrary, previewBookRemoval as previewBookRemovalFromDb } from '../db/book-delete';",
    );
    expect(source).toContain('readonly previewBookRemoval: (bookId: string) => Promise<BookRemovalPreview | null>;');
    expect(source).toContain('readonly deleteBook: (');
    expect(source).toContain('options?: DeleteBookOptions,');
    expect(source).toContain(') => Promise<DeleteBookResult>;');
    expect(source).toContain('previewBookRemovalFromDb(driver, normalized)');
    expect(source).toContain('deleteBookFromLibrary(driver, {');
    expect(source).toContain('bookId: normalized,');
    expect(source).toContain("options?.unshareClubHighlights === true ? { unshareClubHighlights: true } : {}");
    expect(source).toContain('localDate: localDateOf(),');
    expect(source).toContain('nowMs: Date.now(),');
    expect(source).toContain('previewBookRemoval,');
    expect(source).toContain('deleteBook,');
  });

  it('删除与云下载双向互斥：首个 await 前同步占位，含重入与同 bookId/packId 冲突', () => {
    // deleteBook 开场：重入 + 下载冲突检查在 await 之前，随后同步写 activeRemovalRef。
    const guardWindow = deleteBookBlock.slice(
      0,
      deleteBookBlock.indexOf('const driver = await resolveRemovalDriver();'),
    );
    expect(guardWindow).toContain('if (activeRemoval !== null) {');
    expect(guardWindow).toContain('throw new Error(');
    expect(guardWindow).toContain('if (activeDownloadPackId !== null) {');
    expect(guardWindow).toContain('throw new Error(');
    expect(guardWindow).toContain('targetBook?.packId === activeDownloadPackId');
    expect(guardWindow).toContain('activeRemovalRef.current = {');
    expect(guardWindow).toContain('bookId: normalized,');
    expect(guardWindow).toContain('packId: targetBook?.packId ?? null,');
    expect(guardWindow.indexOf('activeRemovalRef.current = {')).toBeGreaterThan(
      guardWindow.indexOf('const activeDownloadPackId'),
    );
    expect(deleteBookBlock).toContain('} finally {\n        activeRemovalRef.current = null;\n      }');

    // downloadCloudPack 开场：下载判重 + 删除互斥检查同样在 await 之前同步完成。
    const downloadGuard = downloadBlock.slice(
      0,
      downloadBlock.indexOf('try {'),
    );
    expect(downloadGuard).toContain('if (downloadingPackIdRef.current !== null) {');
    expect(downloadGuard).toContain('if (activeRemovalRef.current !== null) {');
    expect(downloadGuard).toContain("正在移除这本书，稍后再试一次下载");
    expect(downloadGuard.indexOf('activeRemovalRef.current !== null')).toBeLessThan(
      downloadGuard.indexOf('downloadingPackIdRef.current = trimmedPackId;'),
    );
  });

  it('成功后作废旧刷新 → 刷新 books → 离线重算已有清单 → 异步 refreshCloudPacks → onCatalogChanged', () => {
    expect(deleteBookBlock).toContain('if (!result.deleted) {\n          return { deleted: false };\n        }');
    expect(deleteBookBlock).toContain('cloudPacksRequestIdRef.current += 1;');
    expect(deleteBookBlock).toContain('booksRequestIdRef.current += 1;');
    expect(deleteBookBlock).toContain('latestBooks = await listLibraryBooks(driver);');
    expect(deleteBookBlock).toContain('booksRef.current = resolvedBooks;');
    expect(deleteBookBlock).toContain('setBooks(resolvedBooks);');
    expect(deleteBookBlock).toContain('recomputeCloudPacksForBooks(resolvedBooks);');
    expect(deleteBookBlock).toContain('void refreshCloudPacks();');
    expect(deleteBookBlock).toContain('notifyCatalogChanged();');
    expect(deleteBookBlock).toContain('return { deleted: true };');

    const invalidatedAt = deleteBookBlock.indexOf('cloudPacksRequestIdRef.current += 1;');
    const refreshedAt = deleteBookBlock.indexOf('latestBooks = await listLibraryBooks(driver);');
    const recomputedAt = deleteBookBlock.indexOf('recomputeCloudPacksForBooks(resolvedBooks);');
    const asyncRefreshAt = deleteBookBlock.indexOf('void refreshCloudPacks();');
    const catalogAt = deleteBookBlock.indexOf('notifyCatalogChanged();');
    expect(invalidatedAt).toBeLessThan(refreshedAt);
    expect(refreshedAt).toBeLessThan(recomputedAt);
    expect(recomputedAt).toBeLessThan(asyncRefreshAt);
    expect(asyncRefreshAt).toBeLessThan(catalogAt);
  });

  it('仅成功移除且勾选取消书院共享时触发非阻塞同步', () => {
    expect(deleteBookBlock).toMatch(
      /if \(!result\.deleted\)\s*\{\s*return \{ deleted: false \};\s*\}\s*if \(options\?\.unshareClubHighlights === true\)\s*\{\s*void syncClubNow\(driver, expoSecureSecretStore\)\.catch\(\(\) => undefined\);\s*\}/,
    );
    expect(deleteBookBlock.match(/syncClubNow\(/g)).toHaveLength(1);
  });

  it('正在运行的旧刷新不会回写：书架与云清单各有请求版本守卫', () => {
    expect(source).toContain('booksRequestIdRef.current += 1;');
    expect(source).toContain('booksRequestIdRef.current !== requestId');
    expect(source).toContain('booksRequestIdRef.current === booksRequestId');
    expect(source).toContain('cloudPacksRequestIdRef.current === requestId');
    expect(source).toContain('const recomputeCloudPacksForBooks = useCallback(');
    expect(source).toContain('const manifestPacks = currentItems.map((item) => item.entry);');
    expect(source).toContain('buildCloudPackViewItems(manifestPacks, localBooks.map(toCloudPackLocalBook))');
  });
});

describe('AC5/AC6 BookDetailContent：入口、二次确认与交互约束', () => {
  const source = readSource('../../components/BookDetailContent.tsx');
  const packCardIndex = source.indexOf('styles.packCard');
  const removalSectionIndex = source.indexOf('styles.removalSection');
  const removalCardIndex = source.indexOf('styles.removalCard');
  const tailGapUsageIndex = source.indexOf('<View style={styles.tailGap} />');

  it('入口只出现在题包卡下方 tailGap 之前，props 回调按约定', () => {
    expect(source).toContain(
      'readonly onPreviewBookRemoval?: () => Promise<BookRemovalPreview | null>;',
    );
    expect(source).toContain(
      'readonly onDeleteBook?: (options: { unshareClubHighlights?: boolean }) => Promise<boolean>;',
    );
    expect(packCardIndex).toBeGreaterThan(-1);
    expect(removalSectionIndex).toBeGreaterThan(packCardIndex);
    expect(removalCardIndex).toBeGreaterThan(removalSectionIndex);
    expect(tailGapUsageIndex).toBeGreaterThan(removalSectionIndex);
    expect(source.match(/styles\.removalSection/g)?.length ?? 0).toBe(1);
    expect(source.match(/accessibilityLabel="移除这本书"/g)?.length ?? 0).toBe(1);
  });

  it('入口至少 48dp、无嵌套 Pressable、无阴影 / 渐变 / emoji、SerifText 不设字重', () => {
    const entryStyle = sliceBetween(source, 'removalEntry: {', 'removalEntryLabel: {');
    expect(entryStyle).toContain('minHeight: 48,');
    expect(entryStyle).toContain('alignSelf: \'stretch\',');

    // 确认卡是入口 Pressable 的兄弟节点；复选框行内的 CheckRing 不传 onPress（不嵌套 Pressable）。
    const sectionStart = source.indexOf('style={styles.removalSection}');
    const entryPressableStart = source.indexOf('<Pressable', sectionStart);
    const entryPressableEnd = source.indexOf('</Pressable>', entryPressableStart);
    const confirmCardStart = source.indexOf('removalPreview !== null && removalCopy !== null ? (', entryPressableEnd);
    expect(entryPressableStart).toBeGreaterThan(sectionStart);
    expect(entryPressableEnd).toBeGreaterThan(entryPressableStart);
    expect(confirmCardStart).toBeGreaterThan(entryPressableEnd);
    expect(source.slice(entryPressableStart, entryPressableEnd)).not.toContain('<CheckRing');
    expect(source).toMatch(/<CheckRing\s+checked=\{unshareClubHighlights\}[^>]*\/>/);
    expect(source).not.toMatch(/<CheckRing[^>]*onPress=/);

    expect(source).not.toContain('shadowColor');
    expect(source).not.toContain('shadowOpacity');
    expect(source).not.toContain('LinearGradient');
    expect(source).not.toContain('gradient');
    // 不含任何 emoji（图形符号 / 表情区）。
    expect(source).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);

    const titleUsage = sliceBetween(
      source,
      '<SerifText variant="sectionHead" style={styles.removalTitle}>',
      '</SerifText>',
    );
    expect(titleUsage).not.toContain('fontWeight');
    const titleStyle = sliceBetween(source, 'removalTitle: {', 'removalBody: {');
    expect(titleStyle).not.toContain('fontWeight');
  });

  it('移除入口和卡外错误使用台呢亮色，白卡内错误保留警示色', () => {
    const entry = source.slice(removalSectionIndex, removalCardIndex);
    const card = source.slice(removalCardIndex, tailGapUsageIndex);
    expect(entry).toContain('style={styles.removalEntryLabel}');
    expect(entry).toMatch(/removalCopy === null \? \(\s*<SansText variant="body" style=\{styles\.removalEntryHint\}>/);
    expect(card).toContain('style={styles.removalHint}');
    expect(sliceBetween(source, 'removalEntryLabel: {', 'removalEntryHint: {')).toContain('color: colors.onBaize2,');
    expect(sliceBetween(source, 'removalEntryHint: {', 'removalEntryDisabled: {')).toContain('color: colors.onBaize,');
    expect(sliceBetween(source, 'removalHint: {', 'removalActions: {')).toContain('color: colors.warning,');
  });

  it('确认移除使用 48dp 锈橙描边白底胶囊，继续阅读是唯一实心键', () => {
    const card = source.slice(removalCardIndex, tailGapUsageIndex);
    expect(source.match(/<KeyCapsule\b/g)).toHaveLength(1);
    expect(source).toMatch(/<KeyCapsule\s+label="继续阅读"/);
    expect(card).not.toContain('<KeyCapsule');
    const confirm = sliceBetween(card, '<Pressable\n              onPress={() => {\n                void handleConfirmRemoval();', '</Pressable>');
    expect(confirm).toContain('styles.removalConfirmButton');
    expect(confirm).toContain('pressed ? styles.pressed : null');
    expect(confirm).toContain('disabled={removalConfirmDisabled}');
    expect(confirm).toContain('removalConfirmDisabled ? styles.removalConfirmDisabled : null');
    expect(confirm).toContain('style={styles.removalConfirmLabel}');
    expect(confirm).not.toContain('borderWidth');

    const buttonStyle = sliceBetween(source, 'removalConfirmButton: {', 'removalConfirmLabel: {');
    for (const rule of ['minHeight: 48,', 'paddingHorizontal: 18,', 'borderRadius: radii.full,',
      'borderWidth: 1,', 'borderColor: colors.warning,', 'backgroundColor: colors.sheet,']) {
      expect(buttonStyle).toContain(rule);
    }
    const labelStyle = sliceBetween(source, 'removalConfirmLabel: {', 'removalConfirmDisabled: {');
    expect(labelStyle).toContain('color: colors.warning,');
    expect(labelStyle).toContain("fontWeight: '600',");
    expect(source).toMatch(/removalConfirmDisabled: \{\s*opacity: 0\.5,\s*\}/);
    expect(source).toMatch(/pressed: \{\s*opacity: 0\.7,\s*\}/);
  });

  it('二次确认接线：预览 → 文案 → 默认关闭共享开关 → onDeleteBook；失败留详情', () => {
    expect(source).toContain('export function buildBookRemovalConfirmCopy(');
    expect(source).toContain('const preview = await onPreviewBookRemoval();');
    expect(source).toContain('const removalCopy =');
    expect(source).toContain('buildBookRemovalConfirmCopy(removalPreview)');
    expect(source).toContain('const [unshareClubHighlights, setUnshareClubHighlights] = useState(false);');
    expect(source).toContain('setUnshareClubHighlights(false);');
    expect(source).toContain('removalCopy.sharedToggleLabel !== null');
    expect(source).toContain('const deleted = await onDeleteBook({ unshareClubHighlights });');
    expect(source).toContain('if (removingRef.current || removalPreview === null) {');
    expect(source).toContain('if (preview === null || preview.bookId !== book.bookId) {');
    expect(source).toContain('setRemovalMessage(\'这本书没有移除成功，请稍后再试\');');
    expect(source).toContain('if (deleted) {');
    // 文案只在 buildBookRemovalConfirmCopy 中定义一次，JSX 只消费 removalCopy。
    expect(source.match(/永久删除《/g)?.length ?? 0).toBe(1);
    expect(source.match(/同时取消书院共享（共/g)?.length ?? 0).toBe(1);
  });
});
