/**
 * VAN-242：阅读器段落操作面板的键盘避让口径（纯函数，零原生依赖）。
 *
 * 覆盖：
 * - 面板底部垫高必须是 `max(16, safeAreaBottom) + keyboardHeight`；
 * - 键盘弹起时输入框压到两行高，保证 360×800 dp 上「保存想法」不被遮挡。
 */
import { describe, expect, it } from 'vitest';

import {
  READER_INPUT_COMPACT_HEIGHT,
  READER_INPUT_MIN_HEIGHT,
  READER_PANEL_MIN_TOUCH,
  resolveInputHeight,
  resolvePanelBottomPadding,
} from '../reader-panel-metrics';

describe('段落操作面板键盘避让', () => {
  it('无键盘时只留安全区（不小于 16dp）', () => {
    expect(resolvePanelBottomPadding(0, 0)).toBe(16);
    expect(resolvePanelBottomPadding(12, 0)).toBe(16);
    expect(resolvePanelBottomPadding(34, 0)).toBe(34);
    expect(resolvePanelBottomPadding(-5, 0)).toBe(16);
  });

  it('键盘弹起时按实际高度完整垫高', () => {
    // 360×800 dp 上典型 Gboard 高度约 300dp。
    expect(resolvePanelBottomPadding(0, 300)).toBe(316);
    expect(resolvePanelBottomPadding(34, 300)).toBe(334);
    expect(resolvePanelBottomPadding(34, 0)).toBe(34);
  });

  it('非法键盘高度（负数 / NaN）不会拉低面板', () => {
    expect(resolvePanelBottomPadding(24, -300)).toBe(24);
    expect(resolvePanelBottomPadding(24, Number.NaN)).toBe(24);
  });

  it('键盘弹起时输入框收紧到两行，收起后恢复四行', () => {
    expect(resolveInputHeight(0)).toBe(READER_INPUT_MIN_HEIGHT);
    expect(resolveInputHeight(300)).toBe(READER_INPUT_COMPACT_HEIGHT);
    expect(READER_INPUT_COMPACT_HEIGHT).toBeLessThan(READER_INPUT_MIN_HEIGHT);
    expect(resolveInputHeight(Number.NaN)).toBe(READER_INPUT_MIN_HEIGHT);
  });

  it('触控热区不低于 48dp', () => {
    expect(READER_PANEL_MIN_TOUCH).toBeGreaterThanOrEqual(48);
  });
});
