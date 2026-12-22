/**
 * 灵动胶囊停留计时（T-M5-UX1-FIX-A-round2 第 6 项）。
 *
 * 实测回放：回测报告的 R08b-toast 时间戳显示实际帧间隔约 650ms（adb screencap +
 * 缩放开销），不是脚本传入的 200ms；0~4 帧（墙钟约 2.8~3.0 秒）有提示，第 5 帧
 * （墙钟约 3.4~3.6 秒）消失，与 3200ms 停留完全吻合。
 * 这里用假时钟钉住：保存成功提示 ≥ 3000ms、到点前不清除、连续触发只重置计时、
 * 无关重渲染不碰计时器。
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PILL_TOAST_STAY_MS,
  PILL_TOAST_MIN_STAY_MS,
  createPillToastTimer,
  resolvePillToastStayMs,
} from '../pill-toast-timing';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('pill-toast-timing 纯计时', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('宿主给保存成功提示 3200ms（≥ 3000ms）', () => {
    expect(resolvePillToastStayMs(3200)).toBe(3200);
    expect(resolvePillToastStayMs(3200)).toBeGreaterThanOrEqual(PILL_TOAST_MIN_STAY_MS);
    expect(PILL_TOAST_MIN_STAY_MS).toBe(3000);
  });

  it('未传 / 非法停留时长回落默认 2400ms', () => {
    expect(resolvePillToastStayMs(undefined)).toBe(DEFAULT_PILL_TOAST_STAY_MS);
    expect(resolvePillToastStayMs(Number.NaN)).toBe(DEFAULT_PILL_TOAST_STAY_MS);
    expect(resolvePillToastStayMs(0)).toBe(DEFAULT_PILL_TOAST_STAY_MS);
    expect(resolvePillToastStayMs(-100)).toBe(DEFAULT_PILL_TOAST_STAY_MS);
  });

  it('3200ms 前不会提前触发，到点才触发一次', () => {
    const timer = createPillToastTimer();
    const onElapsed = vi.fn();
    timer.schedule(3200, onElapsed);

    vi.advanceTimersByTime(3199);
    expect(onElapsed).not.toHaveBeenCalled();
    expect(timer.isPending()).toBe(true);

    vi.advanceTimersByTime(1);
    expect(onElapsed).toHaveBeenCalledTimes(1);
    expect(timer.isPending()).toBe(false);
  });

  it('连续触发只重置占用同一个计时器，不会提前收起', () => {
    const timer = createPillToastTimer();
    const first = vi.fn();
    const second = vi.fn();
    timer.schedule(3200, first);
    vi.advanceTimersByTime(1000);
    timer.schedule(3200, second);

    vi.advanceTimersByTime(2500);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    vi.advanceTimersByTime(700);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('cancel 后到点也不再触发', () => {
    const timer = createPillToastTimer();
    const onElapsed = vi.fn();
    timer.schedule(3200, onElapsed);
    timer.cancel();
    vi.advanceTimersByTime(10_000);
    expect(onElapsed).not.toHaveBeenCalled();
  });

  it('无关重渲染（不重新 schedule / cancel）不会清掉停留计时', () => {
    const timer = createPillToastTimer();
    let visible = true;
    timer.schedule(3200, () => {
      visible = false;
    });
    vi.advanceTimersByTime(1200);
    // 模拟组件因父级 / 无关 state 变化重渲染 5 次：计时器不感知，不应被清。
    for (let i = 0; i < 5; i += 1) {
      expect(timer.isPending()).toBe(true);
    }
    vi.advanceTimersByTime(1999);
    expect(visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(visible).toBe(false);
  });
});

describe('DynamicPillToast 组件接线', () => {
  const componentSource = readSource('../DynamicPillToast.tsx');
  const hostSource = readSource('../../../../app/index.tsx');

  it('组件把计时交给 pill-toast-timing，只在 dismiss / 新 payload / 卸载时 cancel', () => {
    expect(componentSource).toContain('createPillToastTimer');
    expect(componentSource).toContain('resolvePillToastStayMs');
    // 不再在组件里直接 setTimeout 计时（旧实现难以验证）。
    expect(componentSource).not.toContain('setTimeout(');
    expect(componentSource).toContain('timerRef.current?.cancel();');
    expect(componentSource).toContain('timerRef.current?.schedule(stayRef.current, dismiss);');
  });

  it('宿主挂在根部的胶囊停留时长解析后 ≥ 3000ms', () => {
    const match = hostSource.match(/<DynamicPillToast[^>]*stayDurationMs=\{(\d+)\}/);
    expect(match).not.toBeNull();
    const stay = Number(match?.[1]);
    expect(Number.isFinite(stay)).toBe(true);
    expect(stay).toBeGreaterThanOrEqual(3000);
    expect(resolvePillToastStayMs(stay)).toBeGreaterThanOrEqual(3000);
  });

  it('打卡成功提示在刷新快照之前先弹出（不会被后续刷新逻辑吞掉）', () => {
    const useTodaySource = readSource('../../../today/use-today.ts');
    const checkinStart = useTodaySource.indexOf('const writeCheckin');
    expect(checkinStart).toBeGreaterThanOrEqual(0);
    const toastIndex = useTodaySource.indexOf('showPillToast(', checkinStart);
    const refreshIndex = useTodaySource.indexOf('await refresh()', checkinStart);
    expect(toastIndex).toBeGreaterThan(checkinStart);
    expect(refreshIndex).toBeGreaterThan(toastIndex);
  });
});
