import { readFileSync, statSync } from 'node:fs';
import { URL } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

const overlayPath = '../BookReaderOverlay.tsx';
const overlay = source(overlayPath);
const fonts = source('../reader-fonts.ts');
const layout = source('../../../app/_layout.tsx');
const assets = '../../../assets/fonts/';

function allNodes(node: ts.Node): ts.Node[] {
  return [node, ...node.getChildren().flatMap(allNodes)];
}

function tagName(node: ts.Node): string | undefined {
  if (ts.isJsxElement(node)) return node.openingElement.tagName.getText();
  if (ts.isJsxSelfClosingElement(node)) return node.tagName.getText();
  return undefined;
}

function functionDeclaration(name: string): ts.FunctionDeclaration {
  const parsed = ts.createSourceFile(overlayPath, overlay, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = parsed.statements.find(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (!found) throw new Error(`缺少 ${name}`);
  return found;
}

function hasPressableAncestor(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (tagName(current) === 'Pressable') return true;
  }
  return false;
}

describe('阅读器正文字体接线', () => {
  it('只有正文段落接收字体档位，章节标题与 UI 排印仍走原封装', () => {
    expect(overlay.match(/<ReaderBodyText\b/g)).toHaveLength(1);
    expect(overlay).toMatch(/<ReaderBodyText\s+family=\{selectedBodyFont\}[\s\S]*?>\s*\{item\.text\}/);
    expect(overlay).toMatch(/<SerifText[\s\S]*?>\s*\{chapter\?\.title[\s\S]*?<\/SerifText>/);
    expect(overlay).toMatch(/<SansText[\s\S]*?>\s*原书依据\s*<\/SansText>/);
    const typography = source('../../theme/Typography.tsx');
    expect(typography).toContain('style={[variant === undefined ? null : serifVariantStyles[variant], style, SERIF_LOCK]}');
    expect(typography).toContain('style={[variant === undefined ? null : sansVariantStyles[variant], style]}');
    expect(typography).not.toMatch(/ReaderBodyText|reader-fonts|GlintReader/);
  });

  it('查阅模式沿用正文档位，同时隐藏 Aa 入口', () => {
    const renderParagraph = overlay.slice(overlay.indexOf('const renderParagraph'), overlay.indexOf('const header = useMemo'));
    expect(renderParagraph).toMatch(/family=\{selectedBodyFont\}[\s\S]*if \(isPreview\)/);
    expect(overlay).toMatch(/\{isPreview \? null : \(\s*<>\s*<ReaderTextKey[\s\S]*?label="Aa"/);
  });

  it('Aa 接通正文字体区与滚动，选择和删除是平行触控入口', () => {
    expect(overlay).toMatch(/label="Aa"[\s\S]*?togglePanel\('appearance'\)/);
    expect(overlay).toMatch(/panel === 'appearance'[\s\S]*?scrollable[\s\S]*?正文字号[\s\S]*?panelHairlineInner[\s\S]*?<ReaderFontControls[\s\S]*?从头重读/);
    const controls = functionDeclaration('ReaderFontControls');
    expect(controls.getText()).toContain('正文字体');
    expect(controls.getText()).toContain('+ 导入字体');
    const customPair = allNodes(controls).find((node) =>
      ts.isJsxElement(node) && tagName(node) === 'View' && node.openingElement.getText().includes('styles.customFontPair'),
    );
    if (customPair === undefined || !ts.isJsxElement(customPair)) throw new Error('缺少自定义字体胶囊组');
    expect(customPair.children.map(tagName).filter(Boolean)).toEqual(['ReaderFontPill', 'Pressable']);
    for (const component of [controls, functionDeclaration('ReaderFontPill')]) {
      const buttons = allNodes(component).filter((node) => tagName(node) === 'Pressable');
      expect(buttons).toHaveLength(1);
      expect(buttons.some(hasPressableAncestor)).toBe(false);
    }
    expect(overlay).toMatch(/const TOUCH = 48\b/);
    expect(overlay).toMatch(/bodyFontPill: \{\s*minWidth: TOUCH,\s*minHeight: TOUCH/);
    expect(overlay).toMatch(/deleteBodyFont: \{\s*width: TOUCH,\s*height: TOUCH/);
  });

  it.each(['GlintReaderKai-Regular.ttf', 'GlintReaderFangSong-Regular.ttf'])('离线资源 %s 存在且只按需加载', (asset) => {
    const size = statSync(new URL(`${assets}${asset}`, import.meta.url)).size;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThanOrEqual(4_500_000);
    expect(fonts).toContain(`require('../../assets/fonts/${asset}')`);
    expect(fonts).toMatch(/async function loadBundledFont[\s\S]*?Font\.loadAsync\(\{ \[family\]: asset \}\)/);
    expect(layout).not.toContain(asset);
    expect(layout).not.toMatch(/GlintReaderKaiRegular|GlintReaderFangSongRegular/);
    expect(layout).toContain('[SERIF_FONT_FAMILY]: GlintSerifSC');
  });
});
