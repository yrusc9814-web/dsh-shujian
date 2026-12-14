/**
 * 设置页纯视图逻辑测试（VAN-247）：时间格式化 / 环形平移 / 厂商文案 / 同步摘要。
 */
import { describe, expect, it } from 'vitest';

import { AI_PROVIDERS, DEFAULT_AI_BASE_URLS, DEFAULT_AI_MODELS } from '@glint/core';

import {
  REMINDER_TIME_PRESETS,
  buildAiProviderChips,
  describeAiProvider,
  formatReminderTime,
  isReminderPresetSelected,
  maskStoredApiKey,
  permissionGuidanceCopy,
  placeholderBaseUrl,
  placeholderModel,
  shiftReminderTime,
  summarizeSyncStatus,
} from '../view-model';

describe('formatReminderTime', () => {
  it('两位补零', () => {
    expect(formatReminderTime(8, 0)).toBe('08:00');
    expect(formatReminderTime(20, 30)).toBe('20:30');
    expect(formatReminderTime(0, 5)).toBe('00:05');
    expect(formatReminderTime(23, 59)).toBe('23:59');
  });

  it('非法输入回落 20:30', () => {
    expect(formatReminderTime(24, 0)).toBe('20:30');
    expect(formatReminderTime(-1, 30)).toBe('20:30');
    expect(formatReminderTime(8, 60)).toBe('20:30');
    expect(formatReminderTime(8.5, 0)).toBe('20:30');
    expect(formatReminderTime(Number.NaN, 0)).toBe('20:30');
  });
});

describe('shiftReminderTime', () => {
  it('同日平移', () => {
    expect(shiftReminderTime(20, 30, 15)).toEqual({ hour: 20, minute: 45 });
    expect(shiftReminderTime(20, 30, -15)).toEqual({ hour: 20, minute: 15 });
  });

  it('跨日环形回绕', () => {
    expect(shiftReminderTime(23, 50, 15)).toEqual({ hour: 0, minute: 5 });
    expect(shiftReminderTime(0, 5, -15)).toEqual({ hour: 23, minute: 50 });
  });

  it('跨周（超过 24h）仍落在当天时刻', () => {
    expect(shiftReminderTime(20, 30, 24 * 60)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(20, 30, 7 * 24 * 60 + 15)).toEqual({ hour: 20, minute: 45 });
    expect(shiftReminderTime(20, 30, -7 * 24 * 60 - 15)).toEqual({ hour: 20, minute: 15 });
  });

  it('非法输入回落 20:30', () => {
    expect(shiftReminderTime(24, 0, 15)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(8, 75, 15)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(8, 0, Number.NaN)).toEqual({ hour: 20, minute: 30 });
    expect(shiftReminderTime(8, 0, Number.POSITIVE_INFINITY)).toEqual({ hour: 20, minute: 30 });
  });

  it('不修改输入（纯函数）', () => {
    const input = { hour: 23, minute: 50 };
    shiftReminderTime(input.hour, input.minute, 15);
    expect(input).toEqual({ hour: 23, minute: 50 });
  });
});

describe('REMINDER_TIME_PRESETS / isReminderPresetSelected', () => {
  it('四档预设按晨读 / 午间 / 晚间 / 睡前排列', () => {
    expect(REMINDER_TIME_PRESETS).toEqual([
      { label: '08:00 晨读', hour: 8, minute: 0 },
      { label: '12:30 午间', hour: 12, minute: 30 },
      { label: '20:30 晚间', hour: 20, minute: 30 },
      { label: '22:00 睡前', hour: 22, minute: 0 },
    ]);
  });

  it('命中判断只看时分', () => {
    const preset = REMINDER_TIME_PRESETS[2];
    expect(preset).toBeDefined();
    if (preset === undefined) {
      return;
    }
    expect(isReminderPresetSelected(20, 30, preset)).toBe(true);
    expect(isReminderPresetSelected(20, 31, preset)).toBe(false);
    expect(isReminderPresetSelected(21, 30, preset)).toBe(false);
  });
});

describe('maskStoredApiKey', () => {
  it('两态文案', () => {
    expect(maskStoredApiKey(true)).toBe('已存入系统安全存储（SQLite 零明文）');
    expect(maskStoredApiKey(false)).toBe('尚未配置密钥');
  });
});

describe('describeAiProvider / buildAiProviderChips', () => {
  it('三厂商中文名', () => {
    expect(describeAiProvider('openai_compatible')).toBe('OpenAI 兼容');
    expect(describeAiProvider('gemini')).toBe('Google Gemini');
    expect(describeAiProvider('anthropic')).toBe('Anthropic');
  });

  it('未知值回落 OpenAI 兼容', () => {
    expect(describeAiProvider('')).toBe('OpenAI 兼容');
    expect(describeAiProvider('mistral')).toBe('OpenAI 兼容');
  });

  it('Chip 顺序与 core AI_PROVIDERS 一致、长度 3', () => {
    const chips = buildAiProviderChips();
    expect(chips).toHaveLength(3);
    expect(chips.map((chip) => chip.value)).toEqual([...AI_PROVIDERS]);
    expect(chips.map((chip) => chip.label)).toEqual(['OpenAI 兼容', 'Google Gemini', 'Anthropic']);
  });
});

describe('placeholderBaseUrl / placeholderModel', () => {
  it('与 core 默认表逐字一致', () => {
    for (const provider of AI_PROVIDERS) {
      expect(placeholderBaseUrl(provider)).toBe(DEFAULT_AI_BASE_URLS[provider]);
      expect(placeholderModel(provider)).toBe(DEFAULT_AI_MODELS[provider]);
    }
  });

  it('未知厂商回落 OpenAI 兼容默认值', () => {
    expect(placeholderBaseUrl('unknown')).toBe(DEFAULT_AI_BASE_URLS.openai_compatible);
    expect(placeholderModel('unknown')).toBe(DEFAULT_AI_MODELS.openai_compatible);
  });
});

describe('summarizeSyncStatus', () => {
  it('有待同步记录时展示待同步条数', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: 3,
      ackedEventCount: 12,
      clientInstallId: 'abcdef1234567890',
    });
    expect(summary).toEqual({
      modeLabel: '本机离线优先模式（SQLite WAL）',
      queueLabel: '3 条本地记录待同步',
      deviceShortId: 'abcdef12',
    });
  });

  it('无待同步记录时展示已保存条数', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: 0,
      ackedEventCount: 42,
      clientInstallId: 'short',
    });
    expect(summary.queueLabel).toBe('42 条记录已在本机妥善保存');
    expect(summary.deviceShortId).toBe('short');
  });

  it('负数 / 非整数按 0 处理，空安装 id 回落「本机设备」', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: -5,
      ackedEventCount: 2.5,
      clientInstallId: '',
    });
    expect(summary.queueLabel).toBe('0 条记录已在本机妥善保存');
    expect(summary.deviceShortId).toBe('本机设备');
  });
});

describe('permissionGuidanceCopy', () => {
  it('包含「通知权限尚未开启」', () => {
    expect(permissionGuidanceCopy()).toContain('通知权限尚未开启');
    expect(permissionGuidanceCopy()).toContain('系统设置');
  });
});
