/**
 * VAN-320 阶段 3B：`BookReaderOverlay` × `PagedReaderView` 分页接线守护
 * （源码 + AST 断言，不实际挂载 RN 组件）。
 *
 * 守护目标：
 * - 分页视图传齐全部 props（含 `turnMode={effectiveTurnMode === 'curl' ? 'curl' : 'slide'}`、
 *   `gesturesEnabled={panel === 'none'}`），slide / curl 共用同一挂载实例；
 * - R03：滚动→分页（含 slide / curl）长段按可视比例经
 *   `approximateCharOffsetFromScrollRatio` 重映射；分页切字号 / 切字体冻结页首切片 +
 *   递增 navigation.token；
 * - `changeTurnMode`：scroll→paged 复用 R03 落页；slide↔curl 原地更新且不动分页视口 /
 *   页码 / 锚点；paged→scroll 锚回当前页码段落；
 * - `index.ts` 导出 `resolveReaderProgressAnchors` 及类型；
 * - `PagedReaderView` 内部确实使用 `mapAnchorToPageIndex`（跨文件断言）。
 */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const overlayPath = '../BookReaderOverlay.tsx';
const overlay = readFileSync(new URL(overlayPath, import.meta.url), 'utf8');
const barrel = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
const pagedView = readFileSync(new URL('../PagedReaderView.tsx', import.meta.url), 'utf8');
const sf = ts.createSourceFile(
  overlayPath,
  overlay,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

function allNodes(root: ts.Node): ts.Node[] {
  const result: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    result.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return result;
}

function arrowFunction(name: string): ts.Node {
  const found = allNodes(sf).find(
    (node) =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(sf) === name &&
      node.initializer !== undefined,
  );
  if (found === undefined || !ts.isVariableDeclaration(found) || found.initializer === undefined) {
    throw new Error(`缺少 ${name}`);
  }
  return found.initializer;
}

/** 找到 `<PagedReaderView ...>` 的 JSX 自闭合元素文本。 */
function pagedViewJsx(): string {
  const node = allNodes(sf).find(
    (item) => ts.isJsxSelfClosingElement(item) && item.tagName.getText(sf) === 'PagedReaderView',
  );
  if (node === undefined) throw new Error('缺少 <PagedReaderView> 渲染');
  return node.getText(sf);
}

describe('BookReaderOverlay × PagedReaderView 分页接线', () => {
  it('导入并渲染 PagedReaderView，props 传齐', () => {
    expect(overlay).toMatch(
      /import \{\s*PagedReaderView,\s*type PagedReaderNavigation,\s*type PagedReaderPageInfo,\s*\} from '\.\/PagedReaderView';/,
    );
    const jsx = pagedViewJsx();
    for (const prop of [
      'bookId={session.bookId}',
      'chapters={chapters}',
      'chapterSlot={chapterSlot}',
      'onChapterSlotChange={handlePagedChapterSlotChange}',
      'navigation={pagedNavigation}',
      'fontSize={fontSize}',
      'fontFamily={selectedBodyFont}',
      'paperTheme={paperTheme}',
      "turnMode={effectiveTurnMode === 'curl' ? 'curl' : 'slide'}",
      'gesturesEnabled={panel === \'none\'}',
      'annotatedParagraphs={annotatedParagraphSet}',
      'onOpenParagraph={handlePagedOpenParagraph}',
      'onPageChanged={handlePagedPageChanged}',
      'onToggleChrome={handlePagedToggleChrome}',
      'onBoundaryFeedback={handlePagedBoundaryFeedback}',
    ]) {
      expect(jsx).toContain(prop);
    }
    // slide ↔ curl 不靠 key 重建 PagedReaderView：同一分页视口原地更新翻页动效。
    expect(jsx).not.toMatch(/\bkey=/);
  });

  it('首末页提示共用稳定回调和 1200ms 冷却', () => {
    const feedback = arrowFunction('handlePagedBoundaryFeedback').getText(sf);
    expect(overlay).toContain('const PAGED_BOUNDARY_COOLDOWN_MS = 1200;');
    expect(feedback).toMatch(/^useCallback\([\s\S]*\}, \[\]\)$/);
    expect(feedback).toMatch(/if \(lastFeedbackAt !== null && now - lastFeedbackAt < PAGED_BOUNDARY_COOLDOWN_MS\) \{\s*return;\s*\}/);
    expect(feedback).toMatch(/lastPagedBoundaryFeedbackAtRef\.current = now;\s*showPillToast\(\{ message: edge === 'start' \? '已经是第一页' : '已经是最后一页', kind: 'poke' \}\);/);
  });

  it('仅非查阅且分页模式（slide / curl）渲染 PagedReaderView；FlatList 保持滚动 / 查阅路径', () => {
    expect(overlay).toMatch(
      /\{isPagedTurnMode\(effectiveTurnMode\) && !isPreview \? \(\s*<PagedReaderView/,
    );
    expect(overlay).toMatch(/<FlatList\s+key=\{chapter\?\.id/);
  });

  it('onOpenParagraph 回调把完整段落全文传给既有 handleOpenParagraph', () => {
    const handler = arrowFunction('handlePagedOpenParagraph').getText(sf);
    expect(handler).toContain('handleOpenParagraph(paragraphIndexArg, fullParagraphText)');
  });

  it('R03：滚动→分页（slide / curl 共用）用 approximateCharOffsetFromScrollRatio 换算长段字符偏移', () => {
    expect(overlay).toContain(
      "import {\n  approximateCharOffsetFromScrollRatio,\n} from './reader-pagination';",
    );
    const switcher = arrowFunction('switchToSlideFromScroll').getText(sf);
    expect(switcher).toMatch(/\(nextPagedMode: 'slide' \| 'curl' = 'slide'\): void =>/);
    expect(switcher).toContain('paragraphMetricsRef.current.get(paragraph)');
    expect(switcher).toMatch(/metrics\.height > viewportHeight/);
    expect(switcher).toMatch(
      /Math\.min\(1, Math\.max\(0, \(offsetRef\.current - metrics\.y\) \/ metrics\.height\)\)/,
    );
    expect(switcher).toMatch(
      /approximateCharOffsetFromScrollRatio\(\s*paragraphText\.length,\s*ratio,\s*\)/,
    );
    expect(switcher).toMatch(/turnModeRef\.current = nextPagedMode;\s*setTurnMode\(nextPagedMode\);/);
  });

  it('changeTurnMode：scroll→paged 共用 R03 落页；slide↔curl 原地不重建导航；paged→scroll 锚回当前段落', () => {
    const change = arrowFunction('changeTurnMode').getText(sf);
    expect(change).toMatch(/if \(!wasPaged && isPagedTurnMode\(next\)\) \{[\s\S]*?switchToSlideFromScroll\(next\);/);
    expect(change).toMatch(/else if \(wasPaged && !isPagedTurnMode\(next\)\) \{[\s\S]*?switchToScrollFromPaged\(\);/);
    expect(change).not.toMatch(/navigationTokenRef|setPagedNavigation|freezePagedAnchor/);

    const pagedToScroll = arrowFunction('switchToScrollFromPaged').getText(sf);
    expect(pagedToScroll).toContain('freezePagedAnchor()');
    expect(pagedToScroll).toMatch(/paragraphIndexRef\.current = frozenParagraph;/);
    expect(pagedToScroll).toMatch(/setParagraphIndex\(frozenParagraph\);/);
    expect(pagedToScroll).toContain("setTurnMode('scroll')");
    expect(pagedToScroll).toContain('void queueProgressSave();');
  });

  it('slide ↔ curl 原地切换不触发字号重映射（仅真实 fontSize 变化才 remap）', () => {
    expect(overlay).toContain('const lastFontSizeRef = useRef(fontSize);');
    expect(overlay).toMatch(/if \(lastFontSizeRef\.current === fontSize\) \{\s*return;\s*\}/);
    const change = arrowFunction('changeTurnMode').getText(sf);
    expect(change).toMatch(
      /\/\/ slide ↔ curl[\s\S]*?turnModeRef\.current = next;\s*setTurnMode\(next\);/,
    );
  });

  it('R03：renderParagraph 根节点 onLayout 记录段落位置与高度（cell 内 y 不直接当内容区坐标）', () => {
    expect(overlay).toMatch(
      /const paragraphMetricsRef = useRef<Map<number, \{ y: number; height: number \}>>\(new Map\(\)\);/,
    );
    expect(overlay).toMatch(
      /<View\s+style=\{styles\.paragraphWrap\}\s+onLayout=\{\(event\) => \{[\s\S]*?paragraphMetricsRef\.current\.set\(item\.index, \{\s*y: layoutY > 0 \? layoutY : \(previous\?\.y \?\? 0\),\s*height: event\.nativeEvent\.layout\.height,\s*\}\);/,
    );
    // 可视阈值降到 1%（长段进入视口即被记录，不依赖 12% 阈值）。
    expect(overlay).toMatch(/itemVisiblePercentThreshold: 1,/);
    expect(overlay).toContain('resolveScrollParagraphAtOffset');
    expect(overlay).toMatch(/headerLayoutRef\.current = \{\s*y: event\.nativeEvent\.layout\.y,\s*height: event\.nativeEvent\.layout\.height,\s*\};/);
  });

  it('切章、重置与章槽或书籍变化都清空滚动几何', () => {
    const clearMetrics = /paragraphMetricsRef\.current\.clear\(\);\s*headerLayoutRef\.current = \{ y: 0, height: 0 \};/;
    const goToChapter = arrowFunction('goToChapter').getText(sf);
    const resetProgress = arrowFunction('handleResetProgress').getText(sf);
    expect(goToChapter).toMatch(new RegExp(`${clearMetrics.source}\\s*chapterSlotRef\\.current = clamped;`));
    expect(resetProgress).toMatch(new RegExp(`${clearMetrics.source}\\s*chapterSlotRef\\.current = 0;`));
    expect(overlay).toMatch(new RegExp(`useEffect\\(\\(\\) => \\{\\s*${clearMetrics.source}\\s*\\}, \\[chapterSlot, session\\.bookId\\]\\);`));
  });

  it('分页批注角标集合同时包含个人划线/想法与亲友共享划线', () => {
    const setter = arrowFunction('annotatedParagraphSet').getText(sf);
    expect(setter).toContain('anchoredByParagraph.keys()');
    expect(setter).toContain('peerBuckets.anchoredByParagraph.keys()');
  });

  it('R03：分页切字号 / 切字体冻结页首切片并递增 navigation.token', () => {
    const freeze = arrowFunction('freezePagedAnchor').getText(sf);
    expect(freeze).toContain('navigationTokenRef.current += 1;');
    expect(freeze).toContain('pagedPageInfoRef.current');
    expect(arrowFunction('remapPagedForTypography').getText(sf)).toContain(
      'freezePagedAnchor()',
    );
    // 重映射绝不把 chapterSlot / paragraphIndex 重置到 0。
    const remap = arrowFunction('remapPagedForTypography').getText(sf);
    expect(remap).not.toMatch(/setChapterSlot\(0\)|setParagraphIndex\(0\)/);
  });

  it('跨文件：PagedReaderView 内部使用 mapAnchorToPageIndex 落页', () => {
    expect(pagedView).toContain('mapAnchorToPageIndex(');
  });

  it('index.ts 导出 resolveReaderProgressAnchors 及三个类型（向下兼容保留既有导出）', () => {
    expect(barrel).toMatch(/resolveReaderProgressAnchors,|\bresolveReaderProgressAnchors\b/);
    expect(barrel).toContain('ReaderProgressAnchorInput');
    expect(barrel).toContain('ReaderProgressAnchorPosition');
    expect(barrel).toContain('ReaderProgressAnchors');
    for (const legacy of [
      'BookReaderOverlay',
      'ReaderBodyText',
      'resolvePersistParagraphIndex',
      'resolveReaderEntry',
      'resolveReaderMode',
      'clampChapterIndex',
    ]) {
      expect(barrel).toContain(legacy);
    }
  });

  it('分页切章 / 重置也递增导航 token 并传锚点', () => {
    const goToChapter = arrowFunction('goToChapter').getText(sf);
    expect(goToChapter).toMatch(/if \(isPagedTurnMode\(effectiveTurnMode\)\) \{/);
    expect(goToChapter).toMatch(/navigationTokenRef\.current \+= 1;/);
    expect(goToChapter).toMatch(/setPagedNavigation\(\{/);
  });
});
