import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

function readSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

const reader = readSource('../PagedReaderView.tsx');
const overlay = readSource('../CurlPageOverlay.tsx');
const probe = readSource('../../../app/reader-probe.tsx');
const file = ts.createSourceFile('PagedReaderView.tsx', reader, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function nodesWithin(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return nodes;
}

function section(start: string, end: string): string {
  const first = reader.indexOf(start);
  const last = reader.indexOf(end, first + start.length);
  expect(first).toBeGreaterThan(-1);
  expect(last).toBeGreaterThan(first);
  return reader.slice(first, last);
}

describe('软纸角翻页接线', () => {
  it('抓图纸页独立挂载，捕获节点自身保持不透明原生正文和 dp 尺寸', () => {
    const renderCard = nodesWithin(file).filter(ts.isFunctionDeclaration)
      .find((node) => node.name?.text === 'renderPageCard');
    if (renderCard === undefined) throw new Error('缺少页卡渲染函数');
    const tags = nodesWithin(renderCard).filter(ts.isJsxOpeningElement);
    const root = tags[0]?.getText(file) ?? '';
    expect(root).toContain('ref={captureRef}');
    expect(root).toContain('collapsable={captureRef === undefined ? undefined : false}');
    expect(root).toContain('width: viewportWidth, height: viewportHeight, backgroundColor: paperTheme.paper');
    expect(root).not.toMatch(/transform|scrollOffset/);
    expect(reader).toMatch(/captureCard: \{\s*opacity: 1,/);
    expect(tags.map((tag) => tag.tagName.getText(file))).not.toEqual(expect.arrayContaining(['Canvas']));
    expect(renderCard.getText(file)).not.toMatch(/<Pressable|<ScrollView|<Animated\.View/);
    const captureHost = section('style={[styles.captureHost,', '<ChapterPageMeasurer');
    expect(captureHost).toContain('left: -viewportWidth - 1');
    for (const slot of ['prev', 'current', 'next']) {
      expect(captureHost).toContain(`captureRef: ${slot}CaptureRef`);
    }
  });

  it('遮罩实时读 UI 线程均匀量，正翻露下一页、反翻覆盖当前页', () => {
    expect(overlay).toContain('useDerivedValue');
    expect(overlay).toMatch(/<Canvas[\s\S]*?pointerEvents="none"[\s\S]*?<Fill>[\s\S]*?<Shader[\s\S]*?<ImageShader/);
    expect(overlay).toMatch(/Skia\.XYWHRect\(0, 0, width, height\)/);
    for (const prop of ['fit="fill"', 'tx="clamp"', 'ty="clamp"']) {
      expect(overlay).toContain(prop);
    }
    expect(overlay).not.toContain('runOnJS');
    expect(reader).toContain('visibleCurl.direction === 1');
    expect(reader).toContain('page: showCurlNext ? (nextPage ?? currentPage) : currentPage');
    expect(reader).toContain('progress={displayedCurlProgress}');
    expect(reader).toMatch(/const displayedCurlProgress = useDerivedValue\(/);
    const start = section('const startCurl =', 'const animateCurlTurn =');
    expect(start).toMatch(/direction === 1\s*\? pool\.getCurrent\([\s\S]*?: pool\.getPrev\(/);
    expect(start).toContain('snap.pages[snap.pageIndex + direction] === undefined');
  });

  it('快照缺失走原生翻页；卷角提交与回弹复用页码提交时序', () => {
    const drag = section('const panGesture =', 'const longPressGesture =');
    const tap = section('const handleTapAt =', 'const navigationToken =');
    const animate = section('const animateCurlTurn =', 'const startDragCurl =');
    const complete = section('const completeTurn =', 'const resetTurn =');
    expect(drag).toMatch(/curlGestureAvailable\.value & \(direction === 1 \? 1 : 2\)/);
    expect(drag).toContain('animateNativeTurn(direction, hasAdjacentPage, epoch)');
    expect(tap).toContain('startCurl(direction, epoch, true)');
    expect(tap).toContain('animateNativeTurn(direction, direction === -1 ? hasPreviousPage : hasNextPage, epoch)');
    expect(animate).toContain('withTiming(commit ? 1 : 0');
    expect(animate).toContain("runOnJS(completeTurn)(direction, 'curl', epoch)");
    expect(animate).toContain('runOnJS(endTurn)(epoch)');
    expect(complete).toContain('pool.promoteCurrentToPrev(snapshotPageKey(snap, snap.pageIndex))');
    expect(complete).toContain('pool.promotePrevToCurrent(snapshotPageKey(snap, next.pageIndex))');
    expect(reader).toMatch(/useLayoutEffect\(\(\) => \{\s*const transition = pendingTurnResetRef\.current;[\s\S]*?endTurn\(epoch\);\s*\}, \[currentPageIndex,/);
  });

  it('过期结果先释放，后台与卸载取消动画并使纹理失效', () => {
    const lifecycle = section("AppState.addEventListener('change'", 'const animateNativeTurn =');
    expect(lifecycle).toMatch(/state === 'background'[\s\S]*?resetTurn\(\);\s*curlOwnerRef\.current\.pool\.invalidateAll\(\)/);
    expect(lifecycle).toMatch(/mountedRef\.current = false;[\s\S]*?resetTurn\(\);[\s\S]*?pool\.invalidateAll\(\)/);
    expect(lifecycle).toMatch(/if \(!isCurrent\(\)\) \{[\s\S]*?disposeDetached\(image, \{ immediate: true \}\);\s*return;/);
    expect(lifecycle).toContain('token === captureToken.current');
    expect(lifecycle).toMatch(/await makeImageFromView\(ref\);\s*if \(image === null\) \{\s*return;/);
    expect(lifecycle).toContain('captureQueueRef.current');
    expect(reader).toContain('cancelAnimation(curlProgress)');
    expect(reader).toContain('cancelAnimation(translationX)');
    expect(reader).toContain('cancelAnimation(pageOpacity)');
  });

  it('探针同时提供墨滴与仿真模式并复用生产组件和抓图预算', () => {
    expect(probe).toContain('墨滴切色');
    expect(probe).toContain('仿真翻页');
    for (const symbol of ['compileCurlRuntimeEffect', 'CurlPageOverlay', 'makeImageFromView', 'createPageSnapshotPool', 'resolveSnapshotSlotBudget']) {
      expect(probe).toContain(symbol);
    }
    expect(probe).toContain('MiB');
  });
});
