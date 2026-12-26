/**
 * VAN-320 阶段 3A / 3B：`PagedReaderView` 源码与接线守护测试。
 */
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

const sourcePath = '../PagedReaderView.tsx';
const source = readSource(sourcePath);
const sf = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function allNodes(root: ts.Node): ts.Node[] {
  const result: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    result.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return result;
}

type JsxTagNode = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

function jsxTags(): JsxTagNode[] {
  return allNodes(sf).filter(
    (node): node is JsxTagNode =>
      ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node),
  );
}

function tagName(node: JsxTagNode): string {
  return node.tagName.getText(sf);
}

function hasAncestorTag(node: ts.Node, tag: string): boolean {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isJsxElement(current) && current.openingElement.tagName.getText(sf) === tag) {
      return current.openingElement !== node;
    }
    if (ts.isJsxSelfClosingElement(current) && current.tagName.getText(sf) === tag) {
      return current !== node;
    }
  }
  return false;
}

describe('PagedReaderView：单一顶层 GestureDetector 与手势参数', () => {
  it('只有一个顶层 GestureDetector，包裹分页 Animated.View', () => {
    const detectors = jsxTags().filter((node) => tagName(node) === 'GestureDetector');
    expect(detectors).toHaveLength(1);
    expect(source).toMatch(/<GestureDetector gesture=\{composedGesture\}>\s*<Animated\.View/);
    expect(source.match(/<GestureDetector\b/g)?.length ?? 0).toBe(1);
    expect(source.match(/<\/GestureDetector>/g)?.length ?? 0).toBe(1);
  });

  it('横向 Pan：activeOffsetX([-10, 10])、failOffsetY([-24, 24])', () => {
    expect(source).toMatch(
      /Gesture\.Pan\(\)[\s\S]*?\.activeOffsetX\(\[-PAGED_PAN_ACTIVE_OFFSET_X, PAGED_PAN_ACTIVE_OFFSET_X\]\)[\s\S]*?\.failOffsetY\(\[-PAGED_PAN_FAIL_OFFSET_Y, PAGED_PAN_FAIL_OFFSET_Y\]\)/,
    );
    expect(source).toMatch(/export const PAGED_PAN_ACTIVE_OFFSET_X = 10;/);
    expect(source).toMatch(/export const PAGED_PAN_FAIL_OFFSET_Y = 24;/);
  });

  it('仅提交才调用 completeTurn；取消 / 边界回弹不推进进度', () => {
    expect(source).toMatch(/const decision = resolveSwipeCommit\(\{/);
    expect(source).toMatch(/const direction = blockedAtStart \|\| blockedAtEnd \|\| !decision\.commit \? 0 : decision\.direction;/);
    expect(source).toMatch(/else if \(direction !== 0\) \{\s*animateNativeTurn\(direction, hasAdjacentPage, epoch\);\s*\} else \{\s*translationX\.value = reduceMotion \? 0 : withSpring\(0, RETURN_SPRING\);/);
    expect(source).toMatch(/runOnJS\(notifyBoundaryEdge\)\(blockedAtStart \? 'start' : 'end'\)/);
    expect(source).toMatch(/if \(!success \|\| turnLocked\.value \|\| epoch !== curlUiEpoch\.value\) \{\s*return;/);
    expect(source).toMatch(/if \(!success && !turnLocked\.value && epoch === curlUiEpoch\.value\) \{\s*translationX\.value = reduceMotion \? 0 : withTiming\(0, \{ duration: 120 \}\);/);
  });

  it('长按 350ms + expo-haptics 轻震（try/catch 保护）', () => {
    expect(source).toMatch(/import \* as Haptics from 'expo-haptics';/);
    expect(source).toMatch(/Gesture\.LongPress\(\)[\s\S]*?\.minDuration\(PAGED_LONG_PRESS_MS\)/);
    expect(source).toMatch(/export const PAGED_LONG_PRESS_MS = 350;/);
    const handler = source.slice(source.indexOf('const handleLongPressAt'), source.indexOf('const notifyBoundaryEdge'));
    expect(handler).toMatch(/try \{\s*void Haptics\.impactAsync\(Haptics\.ImpactFeedbackStyle\.Light\)\.catch\(\(\) => undefined\);\s*\} catch \{/);
  });

  it('横滑与长按、轻点互斥', () => {
    expect(source).toMatch(/Gesture\.Race\(panGesture,\s*Gesture\.Exclusive\(longPressGesture, tapGesture\)\)/);
    expect(source).not.toMatch(/Gesture\.Simultaneous/);
  });

  it('轻点按 30% / 40% / 30% 分区调用 onToggleChrome / 翻页', () => {
    expect(source).toMatch(/const zone = resolvePagedTapZone\(x, width\);/);
    expect(source).toMatch(/if \(zone === 'toggle'\) \{\s*liveRef\.current\.onToggleChrome\(\);\s*return;\s*\}/);
    expect(source).toMatch(/const direction = zone === 'prev' \? -1 : 1;/);
    expect(source).toMatch(/startCurl\(direction, epoch, true\)/);
    expect(source).toMatch(/completeTurn\(direction, 'slide', epoch\)/);
    expect(source).toMatch(/\.maxDistance\(12\)/);
  });

  it('gesturesEnabled=false / 翻页提交中 / 重排期间禁用翻页手势', () => {
    expect(source).toMatch(/const isBusy = visibleSnapshot === null \|\| turning \|\| appState === 'background';/);
    const enabledCount = source.match(/\.enabled\(gesturesEnabled && !isBusy\)/g)?.length ?? 0;
    expect(enabledCount).toBe(3);
  });
});

describe('PagedReaderView：边界阻尼与 Reduced Motion', () => {
  it('没有相邻预览页时使用边界阻尼，首末边界可同时生效', () => {
    expect(source).toMatch(/const previewEdge = event\.translationX > 0 && !hasPreviousPage\s*\? 'start'\s*:\s*event\.translationX < 0 && !hasNextPage\s*\? 'end'/);
    expect(source).toMatch(/translationX\.value = computeBoundaryDamping\(event\.translationX, previewEdge, viewportWidth\);/);
    expect(source).toMatch(/const blockedAtStart =\s*atBookStart &&/);
    expect(source).toMatch(/const blockedAtEnd =\s*atBookEnd &&/);
  });

  it('Reduced Motion 时走 150ms 淡出淡入（不做大幅弹簧位移）', () => {
    expect(source).toMatch(/useEffectiveReducedMotion/);
    expect(source).toMatch(/REDUCED_MOTION_DURATION_MS/);
    expect(source).toMatch(/const reduceMotion = useEffectiveReducedMotion\(\);/);
    expect(source).toMatch(/const curlRequested = turnMode === 'curl' && !reduceMotion;/);
    expect(source).toMatch(/if \(turnLocked\.value \|\| dragEpoch\.value !== curlUiEpoch\.value \|\| reduceMotion\) \{[^}]*return;/);
    expect(source).toMatch(/const transition = reduceMotion \|\| !hasAdjacentPage \? 'fade' : 'slide';/);
    expect(source).toContain('const PAGE_FADE_TIMING = { duration: REDUCED_MOTION_DURATION_MS, reduceMotion: ReduceMotion.Never };');
    expect(source).toMatch(/if \(reduceMotion \|\| !hasAdjacentPage\) \{[\s\S]*?pageOpacity\.value = withTiming\(0, PAGE_FADE_TIMING/);
    expect(source).toMatch(/if \(transition === 'fade'\) \{\s*pageOpacity\.value = withTiming\(1, PAGE_FADE_TIMING/);
  });
});

describe('PagedReaderView：相邻页跟手与提交复位', () => {
  it('同一 Animated.View 平铺相邻页，只有当前页接入页高校验', () => {
    const surface = jsxTags().find((node) => tagName(node) === 'Animated.View');
    if (surface === undefined) throw new Error('缺少分页 Animated.View');
    const cards = allNodes(surface.parent).filter(
      (node): node is ts.CallExpression => ts.isCallExpression(node) && node.expression.getText(sf) === 'renderPageCard',
    ).map((node) => node.getText(sf));
    expect(cards).toHaveLength(3);
    expect(cards[0]).toMatch(/page: previousPage,\s*left: -viewportWidth,/);
    expect(cards[1]).toMatch(/page: showCurlNext \? \(nextPage \?\? currentPage\) : currentPage,\s*left: 0,\s*onBodyLayout: showCurlNext \? undefined : handleBodyLayout,/);
    expect(cards[2]).toMatch(/page: nextPage,\s*left: viewportWidth,/);
    expect(cards[0]).not.toContain('onBodyLayout');
    expect(cards[2]).not.toContain('onBodyLayout');
    expect(source).toMatch(/visibleSnapshot\.pages\[visibleSnapshot\.pageIndex - 1\]/);
    expect(source).toMatch(/visibleSnapshot\.pages\[visibleSnapshot\.pageIndex \+ 1\]/);
    expect(source).toMatch(/isPreview \? styles\.adjacentPage : null,\s*\{ left, width: viewportWidth, height: viewportHeight, backgroundColor: paperTheme\.paper \}/);
    expect(source).toMatch(/adjacentPage: \{\s*position: 'absolute',\s*top: 0,/);
    expect(source).toMatch(/viewport: \{\s*position: 'relative',\s*overflow: 'hidden',/);
  });

  it('单段滑入，React 落页后才复位；中断时直接结束翻页', () => {
    const pan = source.slice(source.indexOf('const panGesture ='), source.indexOf('const longPressGesture ='));
    expect(pan).toContain('animateNativeTurn(direction, hasAdjacentPage, epoch)');
    const animate = source.slice(source.indexOf('const animateNativeTurn ='), source.indexOf('const startCurl ='));
    expect(animate).toMatch(/translationX\.value = withTiming\(-direction \* viewportWidth, \{ duration: PAGED_TURN_DURATION_MS \}, onFinished\)/);
    expect(animate).toMatch(/if \(!finished\) \{\s*translationX\.value = 0;\s*pageOpacity\.value = 1;\s*runOnJS\(endTurn\)\(epoch\);\s*return;\s*\}/);
    expect(source).toMatch(/pendingTurnResetRef\.current = transition;\s*if \(!performTurn\(direction\)\)/);
    const layoutEffect = allNodes(sf).filter(ts.isCallExpression).find(
      (node) => node.expression.getText(sf) === 'useLayoutEffect' && node.getText(sf).includes('const transition = pendingTurnResetRef.current;'),
    )?.getText(sf);
    expect(source).toContain('const currentPageIndex = visibleSnapshot?.pageIndex;');
    expect(source).toContain('const hasNoVisibleSnapshot = visibleSnapshot === null;');
    expect(layoutEffect).toMatch(/pendingTurnResetRef\.current = null;\s*translationX\.value = 0;[\s\S]*?endTurn\(epoch\);/);
    expect(layoutEffect).toContain('[currentPageIndex, activeSlot, hasNoVisibleSnapshot,');
  });
});

describe('PagedReaderView：正文 / 标题排印红线', () => {
  it('正文切片统一 ReaderBodyText family={fontFamily} maxFontSizeMultiplier={0} + 纸色墨色', () => {
    const bodyTags = jsxTags().filter((node) => tagName(node) === 'ReaderBodyText');
    expect(bodyTags).toHaveLength(1);
    const text = bodyTags[0]?.getText(sf) ?? '';
    expect(text).toContain('family={fontFamily}');
    expect(text).toContain('maxFontSizeMultiplier={0}');
    expect(text).toMatch(/style=\{\{ fontSize, lineHeight, color: paperTheme\.ink, marginTop \}\}/);
    expect(source).toMatch(/<ReaderBodyText[\s\S]*?>\s*\{slice\.text\}\s*<\/ReaderBodyText>/);
  });

  it('第 1 页 hasHeader 渲染 SerifText 章节标题且不传 fontWeight', () => {
    const serifTags = jsxTags().filter((node) => tagName(node) === 'SerifText');
    expect(serifTags).toHaveLength(1);
    const opening = serifTags[0]?.getText(sf) ?? '';
    expect(opening).not.toMatch(/fontWeight/);
    expect(opening).not.toMatch(/fontFamily/);
    expect(opening).not.toMatch(/fontStyle/);
    expect(source).toMatch(/\{page\.hasHeader \? \([\s\S]*?<SerifText[\s\S]*?\{chapter\?\.title \?\? ''\}[\s\S]*?<\/SerifText>/);
  });

  it('零 as any、无手写衬线 fontFamily、不动态增删 borderWidth', () => {
    expect(source).not.toMatch(/\bas any\b/);
    expect(source).not.toMatch(/:\s*any\b/);
    expect(source).not.toMatch(/fontFamily:\s*['"`]/);
    expect(source).not.toMatch(/borderWidth/);
  });

  it('切片间距与分页参数 paragraphGap 一致，同段不回加段间距', () => {
    expect(source).toMatch(
      /const marginTop =\s*prevSlice !== undefined && prevSlice\.paragraphIndex !== slice\.paragraphIndex\s*\? paragraphGap\s*:\s*0;/,
    );
  });
});

describe('PagedReaderView：批注角标为独立同级 Pressable', () => {
  it('只有一个 Pressable，且不嵌套在任何 Pressable 内、也不在 GestureDetector 内', () => {
    const pressables = jsxTags().filter((node) => tagName(node) === 'Pressable');
    expect(pressables).toHaveLength(1);
    for (const pressable of pressables) {
      expect(hasAncestorTag(pressable, 'Pressable')).toBe(false);
      expect(hasAncestorTag(pressable, 'GestureDetector')).toBe(false);
    }
    // 批注层与 GestureDetector 同级（GestureDetector 关闭后才出现 markerLayer）。
    const detectorClose = source.indexOf('</GestureDetector>');
    const markerLayer = source.indexOf('styles.markerLayer');
    expect(detectorClose).toBeGreaterThan(0);
    expect(markerLayer).toBeGreaterThan(detectorClose);
    expect(source).toMatch(/\{!turning && visibleCurl === null \? \(\s*<View pointerEvents="box-none" style=\{styles\.markerLayer\}>/);
  });

  it('批注角标热区 ≥ 48×48dp 且使用三档纸色字段保证对比度', () => {
    expect(source).toMatch(/export const PAGED_ANNOTATION_TOUCH = 48;/);
    const styleBlock = source.slice(source.indexOf('annotationPressable: {'), source.indexOf('annotationRing: {'));
    expect(styleBlock).toMatch(/width:\s*PAGED_ANNOTATION_TOUCH/);
    expect(styleBlock).toMatch(/height:\s*PAGED_ANNOTATION_TOUCH/);
    expect(source).toMatch(/backgroundColor: paperTheme\.hairline/);
    expect(source).toMatch(/backgroundColor: paperTheme\.paper[,\s}]/);
    expect(source).toMatch(/backgroundColor: paperTheme\.ink\b/);
    expect(source).toMatch(/color: paperTheme\.ink2/);
    expect(source).toMatch(/onPress=\{\(\) => \{/);
  });

  it('onOpenParagraph 传原完整段落全文（非截断切片）', () => {
    expect(source).toMatch(
      /const fullParagraphText = activeChapter\.paragraphs\[marker\.paragraphIndex\] \?\? '';\s*onOpenParagraph\(activeSlot, marker\.paragraphIndex, fullParagraphText\);/,
    );
    expect(source).toMatch(
      /const fullParagraphText = chapter\.paragraphs\[paragraphIndex\] \?\? '';\s*live\.onOpenParagraph\(slot, paragraphIndex, fullParagraphText\);/,
    );
  });
});

describe('PagedReaderView：页高校验、重映射与进度上报', () => {
  it('onLayout 页高校验调用 trimOverflowingPageByOneLine，单页重试上限 6 次', () => {
    expect(source).toMatch(/export const PAGED_PAGE_TRIM_MAX_ATTEMPTS = 6;/);
    expect(source).toMatch(
      /const availableHeight = Math\.max\(\s*1,\s*live\.viewportHeight - live\.footerHeight - \(hasHeader \? live\.headerHeight : 0\),\s*\);/,
    );
    expect(source).toMatch(/shouldTrimPagedBodyHeight\(measuredHeight, availableHeight\)/);
    expect(source).toMatch(
      /const nextPages = trimOverflowingPageByOneLine\(\s*snap\.pages,\s*pageIndex,\s*availableHeight,\s*snap\.normalizedLines,\s*\);/,
    );
    expect(source).toMatch(/const attempts = trimAttemptsRef\.current\.get\(attemptKey\) \?\? 0;/);
    expect(source).toMatch(/if \(attempts >= PAGED_PAGE_TRIM_MAX_ATTEMPTS\) \{\s*return;\s*\}/);
    expect(source).toMatch(
      /onLayout=\{onBodyLayout === undefined \? undefined : \(event\) => \{\s*onBodyLayout\(page\.pageIndex, page\.hasHeader, event\.nativeEvent\.layout\.height\);\s*\}\}/,
    );
  });

  it('进度信息：localCharOffset = charStart、anchorContentHash = 章节哈希', () => {
    expect(source).toMatch(/localCharOffset: charStart,/);
    expect(source).toMatch(/anchorContentHash: chapter\.contentHash,/);
    expect(source).toMatch(/paragraphTextLength = chapter\.paragraphs\[paragraphIndex\]\?\.length \?\? 0;/);
  });

  it('同章翻页、测量落页与同章导航共用完读判定', () => {
    const turn = source.slice(source.indexOf('const performTurn ='), source.indexOf('const handleMeasured ='));
    const measured = source.slice(source.indexOf('const handleMeasured ='), source.indexOf('const handleBodyLayout ='));
    const nav = source.slice(source.indexOf('const navigationToken ='), source.indexOf('if (propSlot === lastPropSlotRef.current)'));
    for (const branch of [turn, measured, nav]) {
      expect(branch).toMatch(/const reachedBookEnd = resolvePagedReachedBookEnd\(\{[\s\S]*?pageIndex: next\.pageIndex,\s*pageCount: next\.pages\.length,\s*complete: next\.complete,[\s\S]*?\}\);\s*emitPageInfo\(next, chapter, reachedBookEnd\);/);
    }
    expect(turn).toContain('turnDirection: direction');
    expect(measured).toContain("crossEdge: pending?.slot === slot && pending.kind === 'edge' ? pending.edge : undefined");
    expect(nav).toContain('chapterSlot: navSlot');
    expect(nav).not.toMatch(/turnDirection:/);
  });

  it('外部 navigation 与字号 / 字体变化经 mapAnchorToPageIndex 精准重映射', () => {
    expect(source).toMatch(/import \{[\s\S]*?mapAnchorToPageIndex,[\s\S]*?\} from '\.\/reader-pagination';/);
    expect(source).toMatch(/const mapped = mapAnchorToPageIndex\(pages, \{/);
    expect(source).toMatch(/const target = resolveAnchorPageIndex\(/);
    // 重排（缓存键变化）冻结旧页首切片锚点。
    expect(source).toMatch(
      /const reflowed = prev\.cacheKey !== result\.cacheKey;\s*const anchor = reflowed\s*\? anchorFromSnapshotPage\(prev, chapter\)/,
    );
    // 外部 navigation token 变化触发落页。
    expect(source).toMatch(/navAppliedTokenRef\.current = navigationToken;/);
    expect(source).toMatch(/fromNavigationToken: navigationToken,/);
  });

  it('跨章翻页复用 resolvePageTurnTarget 并经 onChapterSlotChange 同步外层', () => {
    expect(source).toMatch(/import \{[\s\S]*?resolvePageTurnTarget,[\s\S]*?\} from '\.\/reader-pagination';/);
    expect(source).toMatch(
      /const target = resolvePageTurnTarget\(\{\s*chapterSlot: slot,\s*chapterCount: live\.chapterCount,\s*pageIndex: snap\.pageIndex,\s*pageCount: snap\.pages\.length,\s*direction,\s*\}\);/,
    );
    expect(source).toMatch(/if \(target\.kind === 'boundary'\) \{[\s\S]*?live\.onBoundaryFeedback\?\.\(direction === -1 \? 'start' : 'end'\);/);
    expect(source).toMatch(/pendingRequestRef\.current = \{ kind: 'edge', slot: nextSlot, edge: target\.edge \};/);
    expect(source).toMatch(/live\.onChapterSlotChange\(nextSlot\);/);
    // 上一章末页需等整章测完再落页，避免估算页漂移。
    expect(source).toMatch(/pending\.kind === 'edge' &&\s*pending\.edge === 'last' &&\s*!result\.complete/);
  });

  it('未测完目标章显示“正在排版…”占位', () => {
    expect(source).toMatch(/page === null \? \(\s*<View style=\{styles\.placeholder\}>[\s\S]*?正在排版…/);
    expect(source).toMatch(/const currentPage =\s*visibleSnapshot === null \? null/);
    expect(source).toMatch(/const visibleSnapshot =\s*snapshot !== null &&[\s\S]*?snapshot\.cacheKey === activeCacheKey/);
  });

  it('固定安全区视口 + 恒定页边距 + 底部微信息条（章名 + 第 X / Y 页）', () => {
    expect(source).toMatch(/paddingTop: insets\.top,/);
    expect(source).toMatch(/paddingBottom: insets\.bottom,/);
    expect(source).toMatch(/resolvePagedViewportHeight\(window\.height, insets\.top, insets\.bottom\)/);
    expect(source).toMatch(/resolvePagedViewportWidth\(window\.width, insets\.left, insets\.right\)/);
    expect(source).toMatch(/const footerHeight = PAGED_FOOTER_HEIGHT;/);
    expect(source).toMatch(/backgroundColor: paperTheme\.paper,/);
    expect(source).toContain('const pageNumber = page === null ? 0 : page.pageIndex + 1;');
    expect(source).toMatch(/\{`第 \$\{pageNumber\} \/ \$\{pageCount\} 页`\}/);
    expect(source).toMatch(/\{chapter\?\.title \?\? ''\}/);
    // 安全区 + 视口高度不依赖顶栏显隐状态。
    expect(source).not.toMatch(/chromeVisible|chromeHeight|topBarHeight/);
  });

  it('内部接线 ChapterPageMeasurer，透传同一套布局参数', () => {
    expect(source).toMatch(/<ChapterPageMeasurer[\s\S]*?bookId=\{bookId\}[\s\S]*?chapter=\{activeChapter\}[\s\S]*?viewportWidth=\{viewportWidth\}[\s\S]*?viewportHeight=\{viewportHeight\}[\s\S]*?fontSize=\{fontSize\}[\s\S]*?fontFamily=\{fontFamily\}[\s\S]*?paragraphGap=\{paragraphGap\}[\s\S]*?headerHeight=\{headerHeight\}[\s\S]*?footerHeight=\{footerHeight\}[\s\S]*?fontScale=\{fontScale\}[\s\S]*?pixelRatio=\{pixelRatio\}[\s\S]*?onMeasured=\{handleMeasured\}/);
  });

  it('系统字级和像素密度经校验后进入所有分页缓存键', () => {
    expect(source).toContain('const window = useWindowDimensions();');
    expect(source).toMatch(/const fontScale = Number\.isFinite\(window\.fontScale\) && window\.fontScale > 0 \? window\.fontScale : 1;/);
    expect(source).toMatch(/const pixelRatio = Number\.isFinite\(window\.scale\) && window\.scale > 0 \? window\.scale : 1;/);
    expect(source).toMatch(/return buildPaginationCacheKey\(\{[^}]*fontScale: input\.fontScale,\s*pixelRatio: input\.pixelRatio,/);
    const keys = allNodes(sf).filter(
      (node): node is ts.CallExpression => ts.isCallExpression(node) && node.expression.getText(sf) === 'buildChapterCacheKey',
    ).map((node) => node.getText(sf));
    expect(keys).toHaveLength(3);
    expect(keys.filter((key) => /fontScale,\s*pixelRatio,/.test(key))).toHaveLength(1);
    expect(keys.filter((key) => /fontScale: live\.fontScale,\s*pixelRatio: live\.pixelRatio,/.test(key))).toHaveLength(2);
  });
});
