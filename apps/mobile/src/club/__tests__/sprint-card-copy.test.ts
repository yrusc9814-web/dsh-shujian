/**
 * 冲榜赛进行中卡片文案测试（可用性修复 阻断-1 文案部分）。
 *
 * 进行中必须写「倒计时不会暂停 · 回去接着答」的语义，按钮「回去接着答」；
 * `sprintRemainingSeconds` 由 `use-club-tab` 统一扣除 30 秒宽限期后传入，
 * 卡片文案只负责钳制到 0..300 并格式化，绝不二次扣减。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import { buildSprintInProgressCopy } from '../view-model';

describe('buildSprintInProgressCopy', () => {
  it('刚进入时展示秒数 300 → 05:00', () => {
    expect(buildSprintInProgressCopy(300)).toEqual({
      statusLine: '倒计时进行中 · 剩余 05:00 · 回去接着答',
      buttonLabel: '回去接着答',
    });
  });

  it('任何调用方误传含宽限的总剩余 315 → 仍钳制为 05:00', () => {
    expect(buildSprintInProgressCopy(315).statusLine).toBe(
      '倒计时进行中 · 剩余 05:00 · 回去接着答',
    );
  });

  it('展示秒数 285 → 04:45（不再二次扣宽限）', () => {
    expect(buildSprintInProgressCopy(285).statusLine).toBe(
      '倒计时进行中 · 剩余 04:45 · 回去接着答',
    );
  });

  it('展示秒数 30 → 00:30', () => {
    expect(buildSprintInProgressCopy(30).statusLine).toBe(
      '倒计时进行中 · 剩余 00:30 · 回去接着答',
    );
  });

  it('负数 → 00:00', () => {
    expect(buildSprintInProgressCopy(-5).statusLine).toBe(
      '倒计时进行中 · 剩余 00:00 · 回去接着答',
    );
  });

  it('非法输入（NaN / Infinity）→ 00:00', () => {
    expect(buildSprintInProgressCopy(Number.NaN).statusLine).toContain('00:00');
    expect(buildSprintInProgressCopy(Number.POSITIVE_INFINITY).statusLine).toContain('00:00');
  });

  it('按钮文案明确「回去接着答」，不让人以为是暂停', () => {
    const copy = buildSprintInProgressCopy(120);
    expect(copy.buttonLabel).toBe('回去接着答');
    expect(copy.statusLine).toContain('倒计时进行中');
    expect(copy.statusLine).not.toContain('暂停');
  });
});

describe('ClubTabView 源码断言：进行中倒计时唯一、宽限期只扣不展示', () => {
  const viewUrl = new URL('../ClubTabView.tsx', import.meta.url);
  const viewPath = decodeURIComponent(viewUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  const source = readFileSync(viewPath, 'utf8');

  it('旧的单独「剩余 mm:ss」行已删除', () => {
    expect(source).not.toContain('`剩余 ${formatSprintCountdown(sprintRemainingSeconds)}`');
  });

  it('进行中文案走 buildSprintInProgressCopy（宽限期已在 use-club-tab 统一扣除）', () => {
    expect(source).toContain('buildSprintInProgressCopy(sprintRemainingSeconds)');
    expect(source).not.toContain('SPRINT_GRACE_SECONDS');
  });

  it('「继续 5 分钟限时冲榜」按钮文案已被「回去接着答」替换', () => {
    expect(source).not.toContain("'继续 5 分钟限时冲榜'");
    expect(source).toContain('.buttonLabel');
  });
});
