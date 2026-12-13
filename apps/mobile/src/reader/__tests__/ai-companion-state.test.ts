/**
 * VAN-243：AI 伴读抽屉状态机单测（纯函数，零原生依赖）。
 *
 * 覆盖：
 * - 未配置 Key → `key_missing`（绝不落到 idle / error）；
 * - 读设置中 → `checking`；请求中 → `asking`（即使有旧结果也不露出）；
 * - 成功 → `answer` 保留原结果与提问文本；
 * - 失败 → `error` 携带全局文案表与其可重试性；
 * - 发送键可用性、收藏键文案与吸附点口径。
 */
import { describe, expect, it } from 'vitest';
import { getErrorCopy } from '@glint/core';

import {
  canSubmitCompanionQuestion,
  COMPANION_SNAP_POINTS,
  resolveCompanionPhase,
  resolveErrorActionLabel,
  resolveSaveNoteLabel,
  resolveSendDisabled,
} from '../ai-companion-state';
import type { AiCompanionOutcome } from '../../ai/passage-companion';

const SUCCESS: AiCompanionOutcome = {
  ok: true,
  answer: '作者借月夜自白道出进退两难。',
  keyTakeaway: '承认平凡比逃避打磨更需要勇气。',
};

describe('resolveCompanionPhase：抽屉状态机', () => {
  it('读设置中优先展示 checking', () => {
    expect(
      resolveCompanionPhase({ hasApiKey: null, asking: false, outcome: null, lastQuestion: '' }),
    ).toEqual({ kind: 'checking' });
  });

  it('未配置 Key 打开抽屉 → 安静引导，不进入 idle', () => {
    expect(
      resolveCompanionPhase({ hasApiKey: false, asking: false, outcome: null, lastQuestion: '' }),
    ).toEqual({ kind: 'key_missing' });
  });

  it('已配置 Key 且未提问 → idle', () => {
    expect(
      resolveCompanionPhase({ hasApiKey: true, asking: false, outcome: null, lastQuestion: '' }),
    ).toEqual({ kind: 'idle' });
  });

  it('请求中 → asking，即便已有旧结果也不提前露出', () => {
    expect(
      resolveCompanionPhase({
        hasApiKey: true,
        asking: true,
        outcome: SUCCESS,
        lastQuestion: '这段话的核心意思是什么？',
      }),
    ).toEqual({ kind: 'asking', question: '这段话的核心意思是什么？' });
  });

  it('成功 → answer 保留结果与提问', () => {
    expect(
      resolveCompanionPhase({
        hasApiKey: true,
        asking: false,
        outcome: SUCCESS,
        lastQuestion: '这段话的核心意思是什么？',
      }),
    ).toEqual({
      kind: 'answer',
      question: '这段话的核心意思是什么？',
      outcome: SUCCESS,
    });
  });

  it('失败 → error 携带全局文案与可重试性', () => {
    const failure: AiCompanionOutcome = {
      ok: false,
      errorCode: 'ai.auth_expired',
      copy: getErrorCopy('ai.auth_expired'),
      retryable: false,
    };
    expect(
      resolveCompanionPhase({
        hasApiKey: true,
        asking: false,
        outcome: failure,
        lastQuestion: '这句话怎么用到生活里？',
      }),
    ).toEqual({
      kind: 'error',
      question: '这句话怎么用到生活里？',
      copy: getErrorCopy('ai.auth_expired'),
      retryable: false,
    });
  });

  it('全部 6 个 AI 错误码都能落到 error 且文案来自全局表（不另造文案）', () => {
    const codes = [
      'ai.key_missing',
      'ai.auth_expired',
      'ai.too_busy',
      'ai.timeout',
      'ai.network',
      'ai.parse_failed',
    ] as const;
    for (const code of codes) {
      const outcome: AiCompanionOutcome = {
        ok: false,
        errorCode: code,
        copy: getErrorCopy(code),
        retryable: code !== 'ai.key_missing' && code !== 'ai.auth_expired',
      };
      const phase = resolveCompanionPhase({
        hasApiKey: true,
        asking: false,
        outcome,
        lastQuestion: '问一句',
      });
      expect(phase.kind).toBe('error');
      if (phase.kind === 'error') {
        expect(phase.copy.code).toBe(code);
      }
    }
  });
});

describe('发送键与收藏键口径', () => {
  it('空白 / 在飞请求时不可提交', () => {
    expect(canSubmitCompanionQuestion('', false)).toBe(false);
    expect(canSubmitCompanionQuestion('   ', false)).toBe(false);
    expect(canSubmitCompanionQuestion('这段话的核心意思是什么？', true)).toBe(false);
    expect(canSubmitCompanionQuestion('这段话的核心意思是什么？', false)).toBe(true);
    expect(resolveSendDisabled('', false)).toBe(true);
    expect(resolveSendDisabled('问一句', false)).toBe(false);
  });

  it('收藏键三态文案：默认 / 写库中 / 已收藏', () => {
    expect(resolveSaveNoteLabel({ saved: false, saving: false })).toBe('收藏为本章想法');
    expect(resolveSaveNoteLabel({ saved: false, saving: true })).toBe('正在收藏…');
    expect(resolveSaveNoteLabel({ saved: true, saving: false })).toBe('已收藏到本章想法');
    expect(resolveSaveNoteLabel({ saved: true, saving: true })).toBe('已收藏到本章想法');
  });

  it('失败动作键严格取全局文案表（不另造文案）', () => {
    for (const code of ['ai.too_busy', 'ai.timeout', 'ai.network', 'ai.parse_failed'] as const) {
      const copy = getErrorCopy(code);
      expect(resolveErrorActionLabel(copy, true)).toBe(copy.actionLabel);
    }
    expect(resolveErrorActionLabel(getErrorCopy('ai.auth_expired'), false)).toBe(
      getErrorCopy('ai.auth_expired').actionLabel,
    );
  });

  it('吸附点保证 360×800 dp 上输入区可用高度（≥ 58% ≈ 464dp）', () => {
    expect(COMPANION_SNAP_POINTS[0]).toBe('58%');
    expect(Number.parseInt(COMPANION_SNAP_POINTS[0], 10) * 800 / 100).toBeGreaterThanOrEqual(464);
  });
});
