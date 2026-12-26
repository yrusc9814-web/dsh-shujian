/**
 * VAN-320 阶段 3B：翻页方式三档 / 浮层顶栏 / 模式隔离守护（源码 + AST 断言）。
 *
 * 守护目标：
 * - Aa 面板开放「上下滚动 / 左右滑页 / 仿真翻页」三档，与 ReaderTurnMode 一一对应；
 * - 全部原 slide 分支统一经 `isPagedTurnMode` 判定（字号字体 remap / 切章 / 重置 /
 *   顶栏 / 渲染），绝不再直接比较 `'slide'`；
 * - `ReaderFontControls` 内部结构不被改动（仍只有 1 个 Pressable），翻页选项位于其下方
 *   hairline 分隔、48dp 热区胶囊、无嵌套 Pressable；
 * - `evidence_preview` 始终强制只读 scroll：不渲染分页视图、不改偏好、无 Aa 入口；
 * - 分页模式顶栏绝对定位浮层，显隐只驱动 opacity / translateY / pointerEvents；
 * - 面板打开自动可见；显隐绝不参与正文容器尺寸计算。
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

function functionDeclaration(name: string): ts.FunctionDeclaration {
  const found = sf.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (found === undefined) throw new Error(`缺少 ${name}`);
  return found;
}

function initializer(name: string): ts.Node {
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

function tagName(node: ts.Node): string | undefined {
  if (ts.isJsxElement(node)) return node.openingElement.tagName.getText(sf);
  if (ts.isJsxSelfClosingElement(node)) return node.tagName.getText(sf);
  return undefined;
}

describe('Aa 面板「翻页方式」三档', () => {
  it('开放上下滚动 / 左右滑页 / 仿真翻页三档，选项数与 ReaderTurnMode 一致', () => {
    expect(overlay).toMatch(/READER_TURN_MODE_OPTIONS: readonly \{/);
    expect(overlay).toMatch(/\{ key: 'scroll', label: '上下滚动' \}/);
    expect(overlay).toMatch(/\{ key: 'slide', label: '左右滑页' \}/);
    expect(overlay).toMatch(/\{ key: 'curl', label: '仿真翻页' \}/);
    const optionKeys = overlay.match(/\{ key: '(?:scroll|slide|curl)', label: '/g) ?? [];
    expect(optionKeys).toHaveLength(3);
  });

  it('点击经 saveReaderPreferences(driver, { turnMode: next }) 持久化，失败不阻断', () => {
    const text = initializer('changeTurnMode').getText(sf);
    expect(text).toMatch(/saveReaderPreferences\(driver, \{ turnMode: next \}\)/);
    expect(text).toMatch(/\.catch\(\(\) => \{/);
  });

  it('changeTurnMode 按 isPagedTurnMode 区分三档：scroll→paged 共用 R03 落页，slide↔curl 原地切换，paged→scroll 回锚', () => {
    expect(overlay).toMatch(
      /import \{ isPagedTurnMode, type ReaderTurnMode \} from '\.\.\/db\/app-meta';/,
    );
    const text = initializer('changeTurnMode').getText(sf);
    expect(text).toMatch(/const wasPaged = isPagedTurnMode\(previous\);/);
    expect(text).toMatch(/if \(!wasPaged && isPagedTurnMode\(next\)\) \{/);
    expect(text).toContain('switchToSlideFromScroll(next);');
    expect(text).toMatch(/else if \(wasPaged && !isPagedTurnMode\(next\)\) \{/);
    expect(text).toContain('switchToScrollFromPaged();');
    expect(text).toMatch(/turnModeRef\.current = next;\s*setTurnMode\(next\);/);
    // slide ↔ curl 只是同层模式更新：绝不复位导航 token / 分页锚点或冻结视口。
    expect(text).not.toContain('navigationTokenRef');
    expect(text).not.toContain('setPagedNavigation');
    expect(text).not.toContain('freezePagedAnchor');
    expect(text).not.toMatch(/effectiveTurnMode\s*(?:===|!==)\s*'slide'/);
  });

  it('所有分页分支统一用 isPagedTurnMode，不再直接比较 slide', () => {
    expect(overlay).not.toMatch(/effectiveTurnMode\s*(?:===|!==)\s*'slide'/);
    expect(overlay).not.toMatch(/turnModeRef\.current\s*(?:===|!==)\s*'slide'/);
    expect(overlay).not.toMatch(/if \(next === 'slide'\)/);

    expect(initializer('remapPagedForTypography').getText(sf)).toMatch(
      /if \(!isPagedTurnMode\(effectiveTurnMode\)\) \{\s*return;\s*\}/,
    );
    expect(initializer('goToChapter').getText(sf)).toMatch(
      /if \(isPagedTurnMode\(effectiveTurnMode\)\) \{\s*navigationTokenRef\.current \+= 1;/,
    );
    expect(initializer('handleResetProgress').getText(sf)).toMatch(
      /if \(isPagedTurnMode\(turnModeRef\.current\)\) \{\s*navigationTokenRef\.current \+= 1;/,
    );
    // 切字体 / 字号重排 / 字号回锚 / 重置四处均按 turnModeRef 走分页判定。
    expect(overlay.match(/if \(isPagedTurnMode\(turnModeRef\.current\)\)/g) ?? []).toHaveLength(4);
  });

  it('热区 ≥ 48dp（复用 bodyFontPill），无嵌套 Pressable', () => {
    const controls = functionDeclaration('ReaderTurnModeControls');
    expect(controls.getText(sf)).toMatch(/styles\.bodyFontPill/);
    const pressables = allNodes(controls).filter((node) => tagName(node) === 'Pressable');
    // 三档胶囊：map 渲染只写一处 JSX，展开后是平级 Pressable，绝无嵌套。
    expect(pressables).toHaveLength(1);
    for (const node of pressables) {
      for (let current = node.parent; current; current = current.parent) {
        expect(tagName(current)).not.toBe('Pressable');
      }
    }
    expect(controls.getText(sf)).toMatch(/READER_TURN_MODE_OPTIONS\.map/);
    expect(overlay).toMatch(/bodyFontPill: \{\s*minWidth: TOUCH,\s*minHeight: TOUCH/);
    expect(overlay).toMatch(/const TOUCH = 48\b/);
  });

  it('位于 ReaderFontControls 下方且有 hairline 分隔；查阅模式不展示', () => {
    const appearance = overlay.slice(
      overlay.indexOf('panel === \'appearance\' ? ('),
      overlay.indexOf("panel === 'paragraph' && paragraphTarget"),
    );
    const fontControlsPos = appearance.indexOf('<ReaderFontControls');
    const turnModePos = appearance.indexOf('<ReaderTurnModeControls');
    expect(fontControlsPos).toBeGreaterThan(0);
    expect(turnModePos).toBeGreaterThan(fontControlsPos);
    const between = appearance.slice(fontControlsPos, turnModePos);
    expect(between).toMatch(/panelHairlineInner/);
    expect(between).toMatch(/isPreview \? null : \(/);
  });

  it('不放进 ReaderFontControls 内部（该组件内部仍只有 1 个 Pressable）', () => {
    const controls = functionDeclaration('ReaderFontControls');
    expect(controls.getText(sf)).not.toContain('ReaderTurnModeControls');
    const buttons = allNodes(controls).filter((node) => tagName(node) === 'Pressable');
    expect(buttons).toHaveLength(1);
  });
});

describe('evidence_preview 强制只读滚动', () => {
  it('effectiveTurnMode 在 isPreview 时为 scroll', () => {
    expect(overlay).toMatch(
      /const effectiveTurnMode: ReaderTurnMode = isPreview \? 'scroll' : turnMode;/,
    );
  });

  it('changeTurnMode 有 isPreview 守卫', () => {
    const text = initializer('changeTurnMode').getText(sf);
    expect(text).toMatch(/if \(isPreview\) \{\s*return;\s*\}/);
  });

  it('PagedReaderView 仅在非查阅且分页模式（slide / curl）渲染', () => {
    expect(overlay).toMatch(
      /\{isPagedTurnMode\(effectiveTurnMode\) && !isPreview \? \(\s*<PagedReaderView/,
    );
  });

  it('Aa 入口在 isPreview 下隐藏（既有逻辑保留）', () => {
    expect(overlay).toMatch(/\{isPreview \? null : \(\s*<>\s*<ReaderTextKey[\s\S]*?label="Aa"/);
  });

  it('turnMode 初始取持久化偏好', () => {
    expect(overlay).toMatch(
      /const \[turnMode, setTurnMode\] = useState<ReaderTurnMode>\(\s*\(\) => session\.preferences\.turnMode,\s*\);/,
    );
  });
});

describe('分页模式浮层顶栏', () => {
  it('分页模式顶栏绝对定位浮层（styles.topBarFloating）', () => {
    expect(overlay).toMatch(/topBarFloating: \{\s*position: 'absolute',\s*top: 0,\s*left: 0,\s*right: 0,\s*\},/);
    expect(overlay).toMatch(/isPagedTurnMode\(effectiveTurnMode\)\s*\? \[styles\.topBarFloating/);
    expect(overlay).toMatch(/isPagedTurnMode\(effectiveTurnMode\) \? topBarAnimatedStyle : null/);
  });

  it('topBarVisible 初始 false；轻点中间 40% 经 onToggleChrome 切换', () => {
    expect(overlay).toMatch(/const \[topBarVisible, setTopBarVisible\] = useState\(false\);/);
    expect(overlay).toMatch(
      /const handlePagedToggleChrome = useCallback\(\(\): void => \{\s*setTopBarVisible\(\(previous\) => !previous\);/,
    );
    expect(overlay).toMatch(/onToggleChrome=\{handlePagedToggleChrome\}/);
  });

  it('显隐只驱动 opacity / translateY / pointerEvents', () => {
    expect(overlay).toMatch(
      /const topBarOpacity = useSharedValue\(\s*isPagedTurnMode\(effectiveTurnMode\) && !topBarVisible \? 0 : 1,\s*\);/,
    );
    expect(overlay).toMatch(
      /const topBarTranslate = useSharedValue\(\s*isPagedTurnMode\(effectiveTurnMode\) && !topBarVisible \? -BAR_HEIGHT : 0,\s*\);/,
    );
    expect(overlay).toMatch(/if \(!isPagedTurnMode\(effectiveTurnMode\)\) \{\s*topBarOpacity\.value = 1;/);
    expect(overlay).toMatch(
      /topBarOpacity\.value = withTiming\(topBarVisible \? 1 : 0, \{ duration \}\);/,
    );
    expect(overlay).toMatch(
      /topBarTranslate\.value = withTiming\(topBarVisible \? 0 : -BAR_HEIGHT, \{ duration \}\);/,
    );
    expect(overlay).toMatch(
      /const topBarAnimatedStyle = useAnimatedStyle\(\(\) => \(\{\s*opacity: topBarOpacity\.value,\s*transform: \[\{ translateY: topBarTranslate\.value \}\],\s*\}\)\);/,
    );
    expect(overlay).toMatch(
      /const pagedTopBarPointerEvents: 'auto' \| 'none' =\s*isPagedTurnMode\(effectiveTurnMode\) && !topBarVisible \? 'none' : 'auto';/,
    );
    expect(overlay).toMatch(/pointerEvents=\{pagedTopBarPointerEvents\}/);
  });

  it('面板打开自动可见（panel !== none effect）', () => {
    expect(overlay).toMatch(
      /useEffect\(\(\) => \{\s*if \(panel !== 'none'\) \{\s*setTopBarVisible\(true\);\s*\}\s*\}, \[panel\]\);/,
    );
  });

  it('保留 paddingTop: insets.top；两种模式共用同一棵顶栏结构', () => {
    const topBarJsx = overlay.slice(overlay.indexOf('pointerEvents={pagedTopBarPointerEvents}'));
    expect(topBarJsx).toMatch(/paddingTop: insets\.top/);
    // 单棵顶栏：ReaderIconKey 退出键只出现一次（不复制两棵顶栏）。
    expect(overlay.match(/<ReaderIconKey\b/g)?.length).toBe(1);
    expect(overlay.match(/label="Aa"/g)?.length).toBe(1);
  });

  it('顶栏显隐绝不参与正文容器尺寸计算（PagedReaderView / FlatList 不读 topBarVisible）', () => {
    const paged = allNodes(sf).find((node) => ts.isJsxSelfClosingElement(node) && tagName(node) === 'PagedReaderView');
    if (paged === undefined) throw new Error('缺少 <PagedReaderView> 渲染');
    const pagedJsx = paged.getText(sf);
    expect(pagedJsx).toContain('onBoundaryFeedback={handlePagedBoundaryFeedback}');
    expect(pagedJsx).not.toContain('topBarVisible');
    // 渲染区正文段（FlatList props）不含 topBarVisible。
    const renderStart = overlay.indexOf('/* ---------------- 渲染 ---------------- */');
    const flatListJsx = overlay.slice(overlay.indexOf('<FlatList', renderStart), overlay.indexOf('ListEmptyComponent', renderStart));
    expect(flatListJsx).not.toContain('topBarVisible');
    // 不动态隐藏系统状态栏（无 StatusBar 引入）。
    expect(overlay).not.toMatch(/import .*StatusBar|StatusBar\.setHidden/);
  });
});
