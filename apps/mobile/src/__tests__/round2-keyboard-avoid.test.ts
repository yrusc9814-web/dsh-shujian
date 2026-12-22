/**
 * 键盘避让（T-M5-UX1-FIX-A-round2 第 5 项返工）：
 * - 纯函数：键盘高度净化 / 按提交按钮锚点精确计算滚动偏移；
 * - 源码接线：TodayTab 与 SettingsOverlay 必须通过 `measureInWindow` 测量目标、
 *   用 `computeKeyboardAvoidScrollY` 计算偏移并精确 `scrollTo`，不能再整页贴底。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  KEYBOARD_AVOID_MARGIN_DP,
  KEYBOARD_AVOID_TOP_MARGIN_DP,
  computeKeyboardAvoidScrollY,
  normalizeKeyboardHeight,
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

  it('默认间距常量：按钮距键盘 16dp，输入框距视口顶部 8dp', () => {
    expect(KEYBOARD_AVOID_MARGIN_DP).toBe(16);
    expect(KEYBOARD_AVOID_TOP_MARGIN_DP).toBe(8);
  });

  it('目标已在键盘上方（含恰好贴住 margin）时不滚', () => {
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 460,
        keyboardTop: 500,
        currentScrollY: 120,
        margin: 16,
      }),
    ).toBeNull();
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 484,
        keyboardTop: 500,
        currentScrollY: 120,
        margin: 16,
      }),
    ).toBeNull();
  });

  it('目标被键盘挡住时滚刚好够：按钮底边停在键盘顶上方 margin', () => {
    // 720 + 16 - 500 = 236；120 + 236 = 356
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 720,
        keyboardTop: 500,
        currentScrollY: 120,
        margin: 16,
        contentHeight: 2400,
        viewportHeight: 800,
      }),
    ).toBe(356);
    // 省略 margin 时用默认 16dp
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 720,
        keyboardTop: 500,
        currentScrollY: 120,
        contentHeight: 2400,
        viewportHeight: 800,
      }),
    ).toBe(356);
  });

  it('聚焦输入框顶边作为滚动上限：不会把输入框顶出视口顶部', () => {
    // 目标需要滚 236，但输入框顶边距离视口顶只有 192（320 - 120 - 8）
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 720,
        keyboardTop: 500,
        currentScrollY: 100,
        margin: 16,
        inputTopInWindow: 320,
        viewportTopInWindow: 120,
        topMargin: 8,
        contentHeight: 2400,
        viewportHeight: 800,
      }),
    ).toBe(292);
  });

  it('输入框顶边已滚出视口顶部时向上滚回使其可见', () => {
    // 目标已可见，但输入框顶边 90 高于视口顶 120 + 8；向上滚 38
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 460,
        keyboardTop: 500,
        currentScrollY: 200,
        inputTopInWindow: 90,
        viewportTopInWindow: 120,
        topMargin: 8,
      }),
    ).toBe(162);
  });

  it('内容不够高时钳制到最大可滚动偏移', () => {
    // maxScrollY = 850 - 800 = 50
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 720,
        keyboardTop: 500,
        currentScrollY: 20,
        margin: 16,
        contentHeight: 850,
        viewportHeight: 800,
      }),
    ).toBe(50);
    // 已经滚到最大偏移仍露出不了 → 不再滚
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 720,
        keyboardTop: 500,
        currentScrollY: 50,
        margin: 16,
        contentHeight: 850,
        viewportHeight: 800,
      }),
    ).toBeNull();
    // 内容高度还不足一屏 → 无法滚动
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 720,
        keyboardTop: 500,
        currentScrollY: 0,
        margin: 16,
        contentHeight: 700,
        viewportHeight: 800,
      }),
    ).toBeNull();
  });

  it('负的 currentScrollY（回弹）按 0 处理，结果不小于 0', () => {
    expect(
      computeKeyboardAvoidScrollY({
        targetBottomInWindow: 520,
        keyboardTop: 500,
        currentScrollY: -20,
        margin: 16,
        contentHeight: 2400,
        viewportHeight: 800,
      }),
    ).toBe(36);
  });

  it('非法键盘顶边 / 目标坐标不滚；非法输入框坐标忽略', () => {
    const valid = {
      targetBottomInWindow: 520,
      keyboardTop: 500,
      currentScrollY: 0,
      margin: 16,
      contentHeight: 2400,
      viewportHeight: 800,
    };
    expect(
      computeKeyboardAvoidScrollY({ ...valid, keyboardTop: Number.NaN }),
    ).toBeNull();
    expect(computeKeyboardAvoidScrollY({ ...valid, keyboardTop: 0 })).toBeNull();
    expect(computeKeyboardAvoidScrollY({ ...valid, keyboardTop: -10 })).toBeNull();
    expect(
      computeKeyboardAvoidScrollY({ ...valid, keyboardTop: Number.POSITIVE_INFINITY }),
    ).toBeNull();
    expect(
      computeKeyboardAvoidScrollY({ ...valid, targetBottomInWindow: Number.NaN }),
    ).toBeNull();
    expect(
      computeKeyboardAvoidScrollY({ ...valid, targetBottomInWindow: 0 }),
    ).toBeNull();
    expect(
      computeKeyboardAvoidScrollY({ ...valid, targetBottomInWindow: -50 }),
    ).toBeNull();
    expect(
      computeKeyboardAvoidScrollY({ ...valid, currentScrollY: Number.NaN }),
    ).toBeNull();
    // inputTop 非法（NaN）时忽略该限制，仍按按钮锚点滚
    expect(
      computeKeyboardAvoidScrollY({
        ...valid,
        inputTopInWindow: Number.NaN,
      }),
    ).toBe(36);
  });
});

describe('键盘避让接线', () => {
  const hookSource = readSource('../components/use-keyboard-avoid-scroll.ts');
  const todaySource = readSource('../today/TodayTab.tsx');
  const settingsSource = readSource('../settings/SettingsOverlay.tsx');

  it('hook 用 measureInWindow 测量、延迟重测并精确 scrollTo', () => {
    expect(hookSource).toContain("Keyboard.addListener('keyboardDidShow'");
    expect(hookSource).toContain("Keyboard.addListener('keyboardDidHide'");
    expect(hookSource).toContain('measureInWindow');
    expect(hookSource).toContain('getNativeScrollRef()');
    expect(hookSource).toContain('computeKeyboardAvoidScrollY');
    expect(hookSource).toContain('scrollTo({ y: nextY, animated: false })');
    expect(hookSource).toContain('currentScrollYRef');
    expect(hookSource).toContain('KEYBOARD_SETTLE_DELAYS_MS = [100, 300, 600] as const');
    expect(hookSource).toContain('onContentSizeChange');
    expect(hookSource).toContain('onInputFocus');
    expect(hookSource).toContain('onInputBlur');
    expect(hookSource).not.toMatch(/scrollTo\s*End/);
  });

  it('TodayTab 打卡表单：以提交按钮为锚点，输入框与按钮一起绑定 ref', () => {
    expect(todaySource).toContain('useKeyboardAvoidScroll({ bottomInset: insets.bottom })');
    expect(todaySource).toContain('ref={scrollRef}');
    expect(todaySource).toContain('onScroll={handleScroll}');
    expect(todaySource).toContain('scrollEventThrottle={16}');
    expect(todaySource).toContain('onLayout={handleScrollLayout}');
    expect(todaySource).toContain('onContentSizeChange={handleScrollContentSizeChange}');
    expect(todaySource).toContain('paddingBottom: 24 + keyboardHeight');
    expect(todaySource).toContain('ref={inputRef}');
    expect(todaySource).toContain('ref={submitRef}');
    expect(todaySource).toContain('collapsable={false}');
    expect(todaySource).toContain('onFocus={() => onInputFocus(inputRef)}');
    expect(todaySource).toContain('onBlur={() => onInputBlur(inputRef)}');
    expect(todaySource).toContain('targetRef: checkinSubmitRef');
    // 页面自身不再直接操作滚动或监听键盘事件。
    expect(todaySource).not.toContain("Keyboard.addListener('keyboardDidShow'");
  });

  it('SettingsOverlay 加入书院表单：提交按钮为锚点，聚焦输入框传入自身 ref', () => {
    expect(settingsSource).toContain('useKeyboardAvoidScroll({ bottomInset: insets.bottom })');
    expect(settingsSource).toContain('ref={scrollRef}');
    expect(settingsSource).toContain('onScroll={handleScroll}');
    expect(settingsSource).toContain('scrollEventThrottle={16}');
    expect(settingsSource).toContain('onLayout={handleScrollLayout}');
    expect(settingsSource).toContain('onContentSizeChange={handleScrollContentSizeChange}');
    expect(settingsSource).toContain('resolveFormBottomPadding(keyboardHeight, insets.bottom)');
    expect(settingsSource).toContain('onFocus={scrollFieldIntoView}');
    expect(settingsSource).toContain('onBlur={handleFieldBlur}');
    expect(settingsSource).toContain('ref={inputRef}');
    expect(settingsSource).toContain('ref={joinSubmitTargetRef}');
    expect(settingsSource).toContain('collapsable={false}');
    expect(settingsSource).not.toContain("Keyboard.addListener('keyboardDidShow'");
  });
});
