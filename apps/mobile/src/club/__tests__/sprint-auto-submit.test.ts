/**
 * 冲榜赛倒计时到 00:00 立即自动交卷（T-M5-UX1-FIX-A / 问题 8）。
 *
 * 展示口径比服务端 deadline 提前 30 秒（宽限只用于判定，不展示）：
 * 显示走到 00:00 时服务端仍有约 30 秒宽限，此时交卷照常在截止时间内、照常计成绩，
 * 不应再等宽限期走完（否则成绩页要晚 30 秒才出现）。
 */
import { describe, expect, it } from 'vitest';

import { SPRINT_BASE_SECONDS, SPRINT_GRACE_SECONDS } from '@glint/core';

import {
  computeSprintDisplayRemainingSeconds,
  computeSprintRemainingSeconds,
  shouldAutoSubmitSprintQuiz,
} from '../sprint-view-model';

describe('shouldAutoSubmitSprintQuiz：显示到 00:00 立即交卷', () => {
  it('刚开赛（服务端剩余 330 秒）→ 不自动交卷，显示 05:00', () => {
    expect(shouldAutoSubmitSprintQuiz(330_000, 0, 0)).toBe(false);
    expect(
      computeSprintDisplayRemainingSeconds(330_000, 0, 0, SPRINT_GRACE_SECONDS, SPRINT_BASE_SECONDS),
    ).toBe(300);
  });

  it('显示还剩 1 秒（服务端剩余 31 秒）→ 不自动交卷', () => {
    expect(shouldAutoSubmitSprintQuiz(31_000, 0, 0)).toBe(false);
  });

  it('显示走到 00:00（服务端剩余 30 秒，仍在宽限期内）→ 立即自动交卷', () => {
    expect(computeSprintRemainingSeconds(30_000, 0, 0)).toBe(30);
    expect(
      computeSprintDisplayRemainingSeconds(30_000, 0, 0, SPRINT_GRACE_SECONDS, SPRINT_BASE_SECONDS),
    ).toBe(0);
    expect(shouldAutoSubmitSprintQuiz(30_000, 0, 0)).toBe(true);
  });

  it('已消耗 299 秒（服务端剩余 31 秒显示 00:01；再过 1 秒显示 00:00 立即交卷）', () => {
    expect(shouldAutoSubmitSprintQuiz(330_000, 0, 299_000)).toBe(false);
    expect(shouldAutoSubmitSprintQuiz(330_000, 0, 300_000)).toBe(true);
  });

  it('已超过宽限期（服务端剩余 0 / 负数）→ 仍然交卷', () => {
    expect(shouldAutoSubmitSprintQuiz(0, 0, 0)).toBe(true);
    expect(shouldAutoSubmitSprintQuiz(0, 0, 10_000)).toBe(true);
  });

  it('非法时间输入（NaN / Infinity）→ 视为到期并交卷（绝不卡在答题页）', () => {
    expect(shouldAutoSubmitSprintQuiz(Number.NaN, 0, 0)).toBe(true);
    expect(shouldAutoSubmitSprintQuiz(330_000, Number.NaN, 0)).toBe(true);
  });
});
