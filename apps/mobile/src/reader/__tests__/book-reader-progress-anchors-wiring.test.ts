/**
 * VAN-320 阶段 3A：`BookReaderOverlay` 进度漏斗接线守护（源码 + AST 断言）。
 *
 * 守护目标：
 * - 全部进度持久化 100% 经 `resolveReaderProgressAnchors` 双锚点漏斗；
 * - 组件层绝不出现 `resolvePersistParagraphIndex` 绕过路径；
 * - `saveReaderProgress` 只在 `queueProgressSave` 漏斗内调用 1 处；
 * - 完读保护（R01）：`reachedBookEnd` 与 `furthestAnchor` 全链路传递。
 */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const overlayPath = '../BookReaderOverlay.tsx';
const overlay = readFileSync(new URL(overlayPath, import.meta.url), 'utf8');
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

describe('BookReaderOverlay 进度漏斗：双锚点全路径收口（BLOCKER-04）', () => {
  it('queueProgressSave 内调用 resolveReaderProgressAnchors 并传齐四要素', () => {
    const funnel = arrowFunction('queueProgressSave').getText(sf);
    expect(funnel).toMatch(
      /resolveReaderProgressAnchors\(\{\s*chapterSlot: snapshot\.slotIndex,\s*chapters,\s*resumeParagraphIndex: snapshot\.paragraphIndex,\s*reachedBookEnd: snapshot\.reachedBookEnd,\s*\}\)/,
    );
    expect(funnel).toContain('anchors.resumeAnchor.chapterIndex');
    expect(funnel).toContain('anchors.resumeAnchor.paragraphIndex');
    expect(funnel).toContain('furthestAnchor: anchors.furthestAnchor');
    expect(funnel).toContain('localCharOffset: snapshot.localCharOffset');
    expect(funnel).toContain('localAnchorContentHash: snapshot.localAnchorContentHash');
    expect(funnel).toContain('mode: modeRef.current');
    expect(funnel).toContain('resetEpoch: snapshot.resetEpoch');
    // 查阅模式第一道拦截保留。
    expect(funnel).toMatch(/modeRef\.current === 'evidence_preview'/);
  });

  it('saveReaderProgress 在组件内只有 1 处调用，且就在 queueProgressSave 漏斗内', () => {
    const callCount = overlay.match(/\bsaveReaderProgress\(/g)?.length ?? 0;
    expect(callCount).toBe(1);
    const funnel = arrowFunction('queueProgressSave').getText(sf);
    expect(funnel).toContain('saveReaderProgress(');
  });

  it('不再导入 / 使用 resolvePersistParagraphIndex（无绕过路径）', () => {
    expect(overlay).not.toContain('resolvePersistParagraphIndex');
  });

  it('分页 onPageChanged 同步 reachedEndRef / refs 并汇入 queueProgressSave', () => {
    const handler = arrowFunction('handlePagedPageChanged').getText(sf);
    expect(handler).toContain('reachedEndRef.current = info.reachedBookEnd;');
    expect(handler).toContain('pagedPageInfoRef.current = info;');
    expect(handler).toContain('chapterSlotRef.current = info.chapterSlot;');
    expect(handler).toContain('paragraphIndexRef.current = info.paragraphIndex;');
    expect(handler).toContain('localCharOffsetRef.current = info.localCharOffset;');
    expect(handler).toContain('localAnchorContentHashRef.current = info.anchorContentHash;');
    expect(handler).toContain('void queueProgressSave();');
  });

  it('滚动 updateEndReached 仅在末章底部 / 整章可见置 true（语义保留）', () => {
    const update = arrowFunction('updateEndReached').getText(sf);
    expect(update).toMatch(/const atEnd =\s*contentHeight <= viewportHeight \|\|\s*offsetY \+ viewportHeight >= contentHeight - 24;/);
    expect(update).toMatch(/reachedEndRef\.current = atEnd;/);
    expect(update).toMatch(/if \(reachedEndRef\.current\) \{\s*reachedEndRef\.current = false;\s*void queueProgressSave\(\);/);
  });

  it.each([
    ['后台 AppState', /void flushSeconds\(\);\s*void queueProgressSave\(\);/],
    ['requestExit', /await flushSeconds\(\);\s*await queueProgressSave\(\);/],
    ['切章 goToChapter（前后各一次）', /void queueProgressSave\(\);\s*clearScrollRestore\(\);[\s\S]*?void queueProgressSave\(\);\s*\},\s*\[chapters, clearScrollRestore, effectiveTurnMode, onPanelChange, queueProgressSave\],/],
    ['初始落点', /didInitialSaveRef\.current = true;\s*void queueProgressSave\(\);/],
    ['可视段落变化', /paragraphIndexRef\.current = nextIndex;[\s\S]*?setParagraphIndex\(nextIndex\);\s*void queueProgressSave\(\);/],
    ['滚动节流 flush', /scrollTimerRef\.current = null;\s*void queueProgressSave\(\);/],
  ])('%s 汇入 queueProgressSave 漏斗', (_label, pattern) => {
    expect(overlay).toMatch(pattern);
  });

  it('模式切换（滚动↔分页）与切字号 / 切字体均汇入漏斗', () => {
    expect(arrowFunction('switchToScrollFromPaged').getText(sf)).toContain('void queueProgressSave();');
    expect(arrowFunction('switchToSlideFromScroll').getText(sf)).toContain('void queueProgressSave();');
    expect(arrowFunction('remapPagedForTypography').getText(sf)).toContain('void queueProgressSave();');
    const fontSizeEffect = overlay.slice(
      overlay.indexOf('fontSizeChangeReadyRef'),
      overlay.indexOf('/** 字号变化后把当前可见段重新锚到顶部'),
    );
    expect(fontSizeEffect).toMatch(/remapPagedForTypography\(\);\s*return;\s*\}\s*void queueProgressSave\(\);/);
    const fontEffect = overlay.slice(
      overlay.indexOf('lastBodyFontRef'),
      overlay.indexOf('/* ---------------- 有效阅读计时'),
    );
    expect(fontEffect).toMatch(/remapPagedForTypography\(\);\s*return;\s*\}\s*void queueProgressSave\(\);/);
  });

  it('R01：furthestAnchor 只来自 resolveReaderProgressAnchors 返回结果', () => {
    expect(overlay).not.toMatch(/furthestAnchor:\s*\{(?!\s*chapterIndex:\s*anchors\.furthestAnchor)/);
    expect(overlay.match(/furthestAnchor: anchors\.furthestAnchor/g)?.length).toBe(1);
  });
});
