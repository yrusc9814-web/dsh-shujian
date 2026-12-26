/**
 * 知识卡扇形拨卡棘轮阻尼纯数学 helper 单测（VAN-325）。
 *
 * 覆盖：磁吸阻尼曲线、边界橡皮筋、松手棘轮限档（轻拨 ±1、速度判定、
 * 边界钳制、长拖按实时位置落位、单卡组恒 0），以及对组件源码关键点
 * 的只读断言（公式与 helper 保持同步、Release 安全红线）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  applyDetentCurve,
  applyEdgeRubberBand,
  CARD_STEP,
  computeDetentPosition,
  FLICK_MAX_TRANSLATION_FACTOR,
  FLICK_STEP_DISTANCE_FACTOR,
  FLICK_VELOCITY_THRESHOLD,
  resolveDetentEndTarget,
} from '../arc-deck-detent';

describe('磁吸阻尼曲线 applyDetentCurve', () => {
  it('整数槽位是固定点：负数、0、正数、小数步距输入均原样输出', () => {
    for (const v of [-3, -1, 0, 1, 2, 4.5, 7]) {
      expect(applyDetentCurve(v)).toBeCloseTo(v, 12);
    }
  });

  it('靠近整点的小数部分被拉近：u=0.1 输出小于 0.1', () => {
    const out = applyDetentCurve(2.1);
    expect(out).toBeGreaterThan(2);
    expect(out).toBeLessThan(2.1);
  });

  it('接近 1 的小数部分被拉向 1：u=0.9 输出大于 0.9', () => {
    const out = applyDetentCurve(2.9);
    expect(out).toBeGreaterThan(2.9);
    expect(out).toBeLessThan(3);
  });

  it('中点 u=0.5 保持不动', () => {
    expect(applyDetentCurve(2.5)).toBeCloseTo(2.5, 12);
    expect(applyDetentCurve(-1.5)).toBeCloseTo(-1.5, 12);
  });

  it('在每个单元区间内连续且单调不减', () => {
    const steps = 200;
    for (let base = -2; base <= 2; base += 1) {
      let prev = applyDetentCurve(base);
      for (let i = 1; i <= steps; i += 1) {
        const x = base + i / steps;
        const cur = applyDetentCurve(x);
        expect(cur).toBeGreaterThanOrEqual(prev - 1e-12);
        // 连续性：相邻采样差受最大导数约束（1 + 2π·0.14 ≈ 1.88 / 单位）。
        expect(cur - prev).toBeLessThanOrEqual(
          (1 + 2 * Math.PI * 0.14) / steps + 1e-9,
        );
        prev = cur;
      }
    }
  });
});

describe('边界橡皮筋 applyEdgeRubberBand', () => {
  it('区间 [0, maxIndex] 内部原样返回', () => {
    expect(applyEdgeRubberBand(0, 4)).toBe(0);
    expect(applyEdgeRubberBand(2.37, 4)).toBe(2.37);
    expect(applyEdgeRubberBand(4, 4)).toBe(4);
  });

  it('越界部分乘 0.15 折算', () => {
    expect(applyEdgeRubberBand(-1, 4)).toBeCloseTo(-0.15, 12);
    expect(applyEdgeRubberBand(5, 4)).toBeCloseTo(4.15, 12);
  });

  it('最大越界 0.28 封顶', () => {
    expect(applyEdgeRubberBand(-10, 4)).toBeCloseTo(-0.28, 12);
    expect(applyEdgeRubberBand(14, 4)).toBeCloseTo(4.28, 12);
  });
});

describe('拖拽落位 computeDetentPosition', () => {
  it('区间内等于起槽加磁吸曲线', () => {
    // 起槽 2，拖过 0.1 张 → 磁吸拉近后略小于 2.1。
    const out = computeDetentPosition(2, -0.1 * CARD_STEP, CARD_STEP, 4);
    expect(out).toBeCloseTo(applyDetentCurve(2.1), 12);
    expect(out).toBeLessThan(2.1);
    expect(out).toBeGreaterThan(2);
  });

  it('起槽 0 向右拖（正位移）产生橡皮筋，越界按 0.15 折算', () => {
    const out = computeDetentPosition(0, 0.5 * CARD_STEP, CARD_STEP, 4);
    expect(out).toBeLessThan(0);
    expect(out).toBeCloseTo(applyEdgeRubberBand(applyDetentCurve(-0.5), 4), 12);
  });

  it('末卡向左拖越界同样橡皮筋封顶', () => {
    const out = computeDetentPosition(4, -3 * CARD_STEP, CARD_STEP, 4);
    expect(out).toBeCloseTo(4.28, 12);
  });
});

describe('松手棘轮限档 resolveDetentEndTarget', () => {
  it('极速向左轻拨也最多 +1 档（velocityX = -5000 不远抛）', () => {
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: -0.25 * CARD_STEP,
      velocityX: -5000,
      currentContinuousIndex: 2.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(3);
  });

  it('极速向右轻拨也最多 -1 档', () => {
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: 0.25 * CARD_STEP,
      velocityX: 5000,
      currentContinuousIndex: 1.9,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(1);
  });

  it('微动且无同向速度超阈值时回吸原槽', () => {
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: -0.1 * CARD_STEP,
      velocityX: -100,
      currentContinuousIndex: 1.9,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(2);
  });

  it('位移未过 0.24 但同向速度 >260 时步进 1 档', () => {
    const target = resolveDetentEndTarget({
      startSlot: 1,
      translationX: -0.2 * CARD_STEP,
      velocityX: -300,
      currentContinuousIndex: 1.05,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(2);
  });

  it('位移未过 0.24 且反向速度时不步进', () => {
    // 向左拖（translationX < 0）但速度向右（velocityX > 0）：不同向，回吸原槽。
    const target = resolveDetentEndTarget({
      startSlot: 2,
      translationX: -0.2 * CARD_STEP,
      velocityX: 3000,
      currentContinuousIndex: 2.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(2);
  });

  it('首边界：startSlot = 0 向右拖仍为 0', () => {
    const target = resolveDetentEndTarget({
      startSlot: 0,
      translationX: 0.9 * CARD_STEP,
      velocityX: 800,
      currentContinuousIndex: -0.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(0);
  });

  it('尾边界：startSlot = maxIndex 向左拖仍为 maxIndex', () => {
    const target = resolveDetentEndTarget({
      startSlot: 4,
      translationX: -0.9 * CARD_STEP,
      velocityX: -800,
      currentContinuousIndex: 4.1,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(4);
  });

  it('慢拖长距离按当前磁吸位置 Math.round 落位，跨多档精准落位', () => {
    const target = resolveDetentEndTarget({
      startSlot: 0,
      translationX: -2.6 * CARD_STEP,
      velocityX: -120,
      currentContinuousIndex: 2.62,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(3);
  });

  it('长拖即便 velocityX 极大也不远抛（不叠加惯性项）', () => {
    const target = resolveDetentEndTarget({
      startSlot: 0,
      translationX: -1.5 * CARD_STEP,
      velocityX: -9000,
      currentContinuousIndex: 1.4,
      maxIndex: 4,
      cardStep: CARD_STEP,
    });
    expect(target).toBe(1);
  });

  it('maxIndex = 0 时始终为 0（单卡组）', () => {
    for (const translationX of [-5 * CARD_STEP, 5 * CARD_STEP, 0]) {
      const target = resolveDetentEndTarget({
        startSlot: 0,
        translationX,
        velocityX: -5000,
        currentContinuousIndex: 0.3,
        maxIndex: 0,
        cardStep: CARD_STEP,
      });
      expect(target).toBe(0);
    }
  });

  it('threshold 常量与规范一致', () => {
    expect(CARD_STEP).toBe(90);
    expect(FLICK_MAX_TRANSLATION_FACTOR).toBe(1.35);
    expect(FLICK_STEP_DISTANCE_FACTOR).toBe(0.24);
    expect(FLICK_VELOCITY_THRESHOLD).toBe(260);
  });
});

describe('组件源码只读断言（公式同步与红线）', () => {
  const sourcePath = resolve(__dirname, '../ArcCardDeckFanPicker.tsx');
  const source = readFileSync(sourcePath, 'utf8');

  it('包含棘轮阻尼关键实现点', () => {
    expect(source).toContain('CARD_STEP = 90');
    expect(source).toContain('stiffness: 280');
    expect(source).toContain('overshootClamping: true');
    expect(source).toContain('Haptics.selectionAsync()');
    expect(source).toContain('activeDetentSlot');
    expect(source).toContain('runOnJS(triggerDetentHaptic)');
  });

  it('worklet 内联公式与 helper 数值一致（磁吸幅度 / 橡皮筋）', () => {
    // onUpdate worklet 必须内联同等公式，而不是调用 helper 函数。
    expect(source).toContain('0.14 * Math.sin(2 * Math.PI * u)');
    expect(source).toContain('-Math.min(0.28, -damped * 0.15)');
    expect(source).toContain('maxIndex + Math.min(0.28, (damped - maxIndex) * 0.15)');
    // Release 红线：worklet 内不得调用跨模块 helper。
    expect(source).not.toContain('computeDetentPosition(');
    expect(source).not.toContain('resolveDetentEndTarget(');
  });

  it('不再叠加速度惯性远抛', () => {
    expect(source).not.toContain('velocityX * 0.08');
  });
});
