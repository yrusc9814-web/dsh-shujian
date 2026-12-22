/**
 * 展台调试与探针 __DEV__ 门禁测试（可用性修复 阻断-3）。
 *
 * shouldRenderDevProbe(false)（release 条件）必须整块不渲染；
 * 同时源码断言 ClubTabView 两处 <DevProbeSection> 都包了该 gate，
 * 且 release 分支不是靠 CSS / 隐藏实现。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import { shouldRenderDevProbe } from '../view-model';

describe('shouldRenderDevProbe', () => {
  it('false（release 条件）不渲染', () => {
    expect(shouldRenderDevProbe(false)).toBe(false);
  });

  it('true（__DEV__）渲染', () => {
    expect(shouldRenderDevProbe(true)).toBe(true);
  });

  it('非布尔输入一律不渲染（防御式）', () => {
    expect(shouldRenderDevProbe(undefined as unknown as boolean)).toBe(false);
    expect(shouldRenderDevProbe(null as unknown as boolean)).toBe(false);
    expect(shouldRenderDevProbe(1 as unknown as boolean)).toBe(false);
  });
});

describe('ClubTabView 源码断言：两处 DevProbeSection 都有 __DEV__ gate', () => {
  const viewUrl = new URL('../ClubTabView.tsx', import.meta.url);
  const viewPath = decodeURIComponent(viewUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  const source = readFileSync(viewPath, 'utf8');

  it('两处 <DevProbeSection> 都包在 shouldRenderDevProbe(__DEV__) 三元里', () => {
    const usages = [...source.matchAll(/<DevProbeSection/g)];
    expect(usages).toHaveLength(2);
    const gates = [...source.matchAll(/shouldRenderDevProbe\(__DEV__\)/g)];
    expect(gates).toHaveLength(2);
    // 每个 DevProbeSection 用法前面都紧跟同一个 gate 条件。
    for (const usage of usages) {
      const window = source.slice(Math.max(0, usage.index - 200), usage.index);
      expect(window).toContain('shouldRenderDevProbe(__DEV__) ?');
    }
  });

  it('release 分支是渲染 null（结构性移除），不是 CSS / 隐藏', () => {
    // gate 三元里都有 `: null`（React null 不进入组件树）。
    const gateBlocks = [...source.matchAll(/shouldRenderDevProbe\(__DEV__\) \?/g)].map(
      (match) => source.slice(match.index, match.index + 700),
    );
    expect(gateBlocks).toHaveLength(2);
    for (const block of gateBlocks) {
      expect(block).toContain(': null');
    }
    // 不允许用 display:none / opacity / pointerEvents 之类视觉隐藏方案。
    expect(source).not.toMatch(/display:\s*['"]none['"]/);
    expect(source).not.toContain('pointerEvents="none" style={styles.devProbeHide');
  });

  it('欢迎态与绑定态的 JSX 都不会在 gate 外出现调试区节点', () => {
    // 调试区 UI 文字只出现在 DevProbeSection 定义内部；
    // 定义外的两处 <DevProbeSection 用法必须全部紧跟 gate（首个用例已逐一断言）。
    const devSectionStart = source.indexOf('function DevProbeSection');
    const devSectionEnd = source.indexOf('export function ClubTabView');
    const devSection = source.slice(devSectionStart, devSectionEnd);
    expect(devSection).toContain('展台调试与探针');
    // 定义之外只有两处 <DevProbeSection 用法（即欢迎态 + 绑定态各一处）。
    const usages = [...source.matchAll(/<DevProbeSection/g)];
    expect(usages).toHaveLength(2);
    for (const usage of usages) {
      const index = usage.index;
      expect(index).toBeGreaterThan(devSectionEnd);
    }
    expect(source).not.toMatch(/display:\s*['"]none['"]/);
  });
});
