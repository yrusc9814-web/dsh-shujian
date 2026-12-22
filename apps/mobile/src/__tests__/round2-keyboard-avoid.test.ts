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
  KEYBOARD_FALLBACK_PADDING_RATIO,
  KEYBOARD_FALLBACK_SAFE_RATIO,
  computeKeyboardAvoidScrollY,
  normalizeKeyboardHeight,
  resolveEffectiveKeyboardHeight,
  resolveKeyboardSafeTopInWindow,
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

describe('键盘安全线兜底（不依赖 keyboardDidShow）', () => {
  it('兜底比例常量：安全线 0.5 视口 / 留白 0.45 视口', () => {
    expect(KEYBOARD_FALLBACK_SAFE_RATIO).toBe(0.5);
    expect(KEYBOARD_FALLBACK_PADDING_RATIO).toBe(0.45);
  });

  it('无键盘事件 / 高度为 0：回落到视口上半部与视口底边上半部中更靠上者', () => {
    // 视口 100~900：视口上半部 500，视口底边上半部 450 → 取更靠上的 450
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 100,
        viewportHeight: 800,
      }),
    ).toBe(450);
    // 页面有标题区（视口从 300 开始）：视口上半部 600 已接近键盘顶，仍取 450
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 300,
        viewportHeight: 600,
      }),
    ).toBe(450);
    // screenY=0 / 键盘高度 0 一律视为不可用
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 100,
        viewportHeight: 800,
        screenY: 0,
        keyboardHeight: 0,
      }),
    ).toBe(450);
  });

  it('键盘事件可用：键盘顶边比兜底安全线更靠上时取键盘顶边', () => {
    // 视口 0~900：兜底 450；键盘很高（顶边 380）时取 380
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 0,
        viewportHeight: 900,
        screenY: 380,
        keyboardHeight: 520,
      }),
    ).toBe(380);
    // 常见键盘（顶边 700 / 高度 300）：仍取兜底 450，避免陈旧或偏小高度把按钮留在键盘下
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 100,
        viewportHeight: 800,
        screenY: 700,
        keyboardHeight: 300,
      }),
    ).toBe(450);
  });

  it('只有合理高度（≥80dp）时按视口底边反推键盘顶边（扣除底部安全区）', () => {
    // 视口 0~900，高度 500，底部安全区 40 → 键盘顶边 360，比兜底 450 更靠上 → 360
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 0,
        viewportHeight: 900,
        keyboardHeight: 500,
        bottomInset: 40,
      }),
    ).toBe(360);
  });

  it('越界 screenY / 过小或反推失败的 keyboardHeight 被忽略', () => {
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 100,
        viewportHeight: 800,
        screenY: 50,
        keyboardHeight: 40,
      }),
    ).toBe(450);
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 100,
        viewportHeight: 800,
        screenY: 950,
      }),
    ).toBe(450);
    // 反推顶边 50 落在视口上方 → 忽略
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 100,
        viewportHeight: 800,
        keyboardHeight: 850,
      }),
    ).toBe(450);
  });

  it('视口非法时返回 null（调用方放弃本次校正）', () => {
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 0,
        viewportHeight: 0,
      }),
    ).toBeNull();
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: Number.NaN,
        viewportHeight: 800,
      }),
    ).toBeNull();
    expect(
      resolveKeyboardSafeTopInWindow({
        viewportTopInWindow: 0,
        viewportHeight: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();
  });

  it('有效键盘高度：真实高度优先，读不到时按视口 / 窗口较大者的 45% 兜底', () => {
    expect(resolveEffectiveKeyboardHeight(320, 800)).toBe(320);
    expect(resolveEffectiveKeyboardHeight(300.6, 800)).toBe(301);
    expect(resolveEffectiveKeyboardHeight(0, 800)).toBe(360);
    // 视口起点较低（视口 614、窗口 914）：用窗口 914 的 45% = 411，保证内容能滚到屏幕上半部
    expect(resolveEffectiveKeyboardHeight(0, 614, 914)).toBe(411);
    expect(resolveEffectiveKeyboardHeight(0, 800, 600)).toBe(360);
    expect(resolveEffectiveKeyboardHeight(0, 0, 914)).toBe(411);
    expect(resolveEffectiveKeyboardHeight(Number.NaN, 800)).toBe(360);
    expect(resolveEffectiveKeyboardHeight(0, 0)).toBe(0);
    expect(resolveEffectiveKeyboardHeight(Number.NaN, -10)).toBe(0);
    expect(resolveEffectiveKeyboardHeight(undefined, undefined)).toBe(0);
  });
});

describe('键盘避让接线', () => {
  const hookSource = readSource('../components/use-keyboard-avoid-scroll.ts');
  const todaySource = readSource('../today/TodayTab.tsx');
  const settingsSource = readSource('../settings/SettingsOverlay.tsx');

  it('hook 用 measureInWindow 测量、多轮延迟重测并精确 scrollTo', () => {
    expect(hookSource).toContain("Keyboard.addListener('keyboardDidShow'");
    expect(hookSource).toContain("Keyboard.addListener('keyboardDidHide'");
    expect(hookSource).toContain('measureInWindow');
    expect(hookSource).toContain('getNativeScrollRef()');
    expect(hookSource).toContain('computeKeyboardAvoidScrollY');
    expect(hookSource).toContain('scrollTo({ y: nextY, animated: false })');
    expect(hookSource).toContain('currentScrollYRef');
    expect(hookSource).toContain(
      'KEYBOARD_SETTLE_DELAYS_MS = [50, 150, 300, 500, 800, 1200] as const',
    );
    expect(hookSource).toContain('onContentSizeChange');
    expect(hookSource).toContain('onInputFocus');
    expect(hookSource).toContain('onInputBlur');
    expect(hookSource).not.toMatch(/scrollTo\s*End/);
  });

  it('hook 不依赖 keyboardDidShow：metrics 同步读取 + 兜底安全线 + 无条件校正', () => {
    expect(hookSource).toContain('Keyboard.metrics()');
    expect(hookSource).toContain("Dimensions.get('window')");
    expect(hookSource).toContain('resolveKeyboardSafeTopInWindow');
    expect(hookSource).toContain('resolveEffectiveKeyboardHeight');
    // ensureVisible 不再以「keyboardHeight > 0」为前提
    expect(hookSource).not.toContain('if (keyboardHeightRef.current <= 0)');
    // onInputFocus 无条件排定多轮校正，不判断键盘高度
    const focusStart = hookSource.indexOf('const onInputFocus');
    const blurStart = hookSource.indexOf('const onInputBlur');
    expect(focusStart).toBeGreaterThan(-1);
    expect(blurStart).toBeGreaterThan(focusStart);
    const focusBlock = hookSource.slice(focusStart, blurStart);
    expect(focusBlock).not.toContain('keyboardHeightRef');
    expect(focusBlock).toContain('scheduleSettleScroll()');
    // 失焦延迟清理，避免切换输入框时把新焦点清掉
    expect(hookSource).toContain('BLUR_CLEAR_DELAY_MS = 120');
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
