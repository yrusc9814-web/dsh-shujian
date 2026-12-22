/**
 * 键盘避让（T-M5-UX1-FIX-A-round2 第 5 项）：
 * - 纯函数：键盘高度净化 / 内容尺寸变化时是否贴底；
 * - 源码接线：TodayTab 与 SettingsOverlay 必须在 padding 生效后的
 *   `onContentSizeChange` 里滚到底，不能在 `keyboardDidShow` 里同步 `scrollToEnd`。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  normalizeKeyboardHeight,
  shouldScrollToEndOnContentSizeChange,
} from '../components/keyboard-avoid-logic';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('keyboard-avoid-logic', () => {
  it('键盘高度净化：非法值回落 0，正常值四舍五入到整数 dp', () => {
    expect(normalizeKeyboardHeight(300.4)).toBe(300);
    expect(normalizeKeyboardHeight(299.6)).toBe(300);
    expect(normalizeKeyboardHeight(Number.NaN)).toBe(0);
    expect(normalizeKeyboardHeight(-10)).toBe(0);
    expect(normalizeKeyboardHeight(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeKeyboardHeight(undefined)).toBe(0);
    expect(normalizeKeyboardHeight('300')).toBe(0);
  });

  it('有挂起滚动 或 键盘仍弹起时，内容尺寸变化都要贴底', () => {
    expect(
      shouldScrollToEndOnContentSizeChange({ keyboardHeight: 0, pendingScroll: true }),
    ).toBe(true);
    expect(
      shouldScrollToEndOnContentSizeChange({ keyboardHeight: 300, pendingScroll: false }),
    ).toBe(true);
    expect(
      shouldScrollToEndOnContentSizeChange({ keyboardHeight: 300, pendingScroll: true }),
    ).toBe(true);
    expect(
      shouldScrollToEndOnContentSizeChange({ keyboardHeight: 0, pendingScroll: false }),
    ).toBe(false);
  });
});

describe('键盘避让接线', () => {
  const hookSource = readSource('../components/use-keyboard-avoid-scroll.ts');
  const todaySource = readSource('../today/TodayTab.tsx');
  const settingsSource = readSource('../settings/SettingsOverlay.tsx');

  it('hook 在 keyboardDidShow 只登记等待，等内容尺寸更新后再 scrollToEnd（非动画）', () => {
    expect(hookSource).toContain("Keyboard.addListener('keyboardDidShow'");
    expect(hookSource).toContain('requestScrollAfterLayout();');
    expect(hookSource).toContain('setKeyboardHeight(nextHeight);');
    expect(hookSource).toContain('onScrollContentSizeChange');
    expect(hookSource).toContain('shouldScrollToEndOnContentSizeChange');
    expect(hookSource).toContain('scrollToEnd({ animated: false })');
    expect(hookSource).toContain('FALLBACK_SCROLL_DELAY_MS');
    // 旧缺陷：监听回调里 setKeyboardHeight 后立刻 scrollToEnd。
    expect(hookSource).not.toMatch(/setKeyboardHeight\([^)]*\);\s*scrollRef\.current\?\.scrollToEnd/);
  });

  it('TodayTab 打卡表单使用共享 hook，并把 onContentSizeChange 接到 ScrollView', () => {
    expect(todaySource).toContain('useKeyboardAvoidScroll()');
    expect(todaySource).toContain('ref={scrollRef}');
    expect(todaySource).toContain('onContentSizeChange={onScrollContentSizeChange}');
    expect(todaySource).toContain('paddingBottom: 24 + keyboardHeight');
    // 页面自身不再直接操作 scrollToEnd 或监听键盘事件。
    expect(todaySource).not.toMatch(/scrollRef\.current\??\.scrollToEnd/);
    expect(todaySource).not.toContain("Keyboard.addListener('keyboardDidShow'");
  });

  it('设置页加入书院表单使用共享 hook，并把 onContentSizeChange 接到 ScrollView', () => {
    expect(settingsSource).toContain('useKeyboardAvoidScroll()');
    expect(settingsSource).toContain('onContentSizeChange={handleScrollContentSizeChange}');
    expect(settingsSource).toContain('resolveFormBottomPadding(keyboardHeight, insets.bottom)');
    expect(settingsSource).toContain('onFocus={scrollFieldIntoView}');
    expect(settingsSource).not.toMatch(/scrollRef\.current\??\.scrollToEnd/);
    expect(settingsSource).not.toContain("Keyboard.addListener('keyboardDidShow'");
  });
});
