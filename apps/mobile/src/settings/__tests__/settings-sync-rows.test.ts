/**
 * 设置页同步状态行唯一性测试（第 10 项 m4-02）。
 *
 * buildSettingsSyncRows 的 key / title 必须唯一；SettingsOverlay 源码里
 * 「待同步队列」「本机设备」两个 title 各只出现一次（同步状态区保留一份，
 * 绑定态书院卡不再重复）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import {
  SETTINGS_SYNC_ROW_KEYS,
  SETTINGS_SYNC_ROW_TITLES,
  buildSettingsSyncRows,
  summarizeSyncStatus,
} from '../view-model';

describe('SETTINGS_SYNC_ROW_KEYS', () => {
  it('固定为 mode / queue / device 三键', () => {
    expect(SETTINGS_SYNC_ROW_KEYS).toEqual(['mode', 'queue', 'device']);
    expect(new Set(SETTINGS_SYNC_ROW_KEYS).size).toBe(3);
  });
});

describe('buildSettingsSyncRows', () => {
  it('三行 key 唯一、title 唯一、meta 与输入对应', () => {
    const rows = buildSettingsSyncRows({
      modeLabel: '本机离线优先模式（SQLite WAL）',
      queueLabel: '3 条本地记录待同步',
      deviceShortId: '3c88a3fa',
    });
    expect(rows.map((row) => row.key)).toEqual(['mode', 'queue', 'device']);
    expect(new Set(rows.map((row) => row.key)).size).toBe(3);
    const titles = rows.map((row) => row.title);
    expect(new Set(titles).size).toBe(3);
    expect(titles).toEqual(['同步模式', '待同步队列', '本机设备']);
    expect(rows.map((row) => row.meta)).toEqual([
      '本机离线优先模式（SQLite WAL）',
      '3 条本地记录待同步',
      '3c88a3fa',
    ]);
  });

  it('SETTINGS_SYNC_ROW_TITLES 常量与行一致', () => {
    expect(SETTINGS_SYNC_ROW_TITLES.mode).toBe('同步模式');
    expect(SETTINGS_SYNC_ROW_TITLES.queue).toBe('待同步队列');
    expect(SETTINGS_SYNC_ROW_TITLES.device).toBe('本机设备');
  });

  it('与 summarizeSyncStatus 输出衔接', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: 2,
      ackedEventCount: 10,
      clientInstallId: 'abcdef123456',
    });
    const rows = buildSettingsSyncRows({
      modeLabel: summary.modeLabel,
      queueLabel: summary.queueLabel,
      deviceShortId: summary.deviceShortId,
    });
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.meta.length > 0)).toBe(true);
  });
});

describe('SettingsOverlay 源码断言：重复行已删除', () => {
  const overlayUrl = new URL('../SettingsOverlay.tsx', import.meta.url);
    const overlayPath = decodeURIComponent(overlayUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  const source = readFileSync(overlayPath, 'utf8');

  it('同步状态区走 buildSettingsSyncRows，不再有重复 title 字面量', () => {
    const titleLiterals = [...source.matchAll(/title="([^"]+)"/g)].map((match) => match[1]);
    expect(titleLiterals.filter((title) => title === '待同步队列')).toHaveLength(0);
    expect(titleLiterals.filter((title) => title === '本机设备')).toHaveLength(0);
    // 这两行 title 现在由 SETTINGS_SYNC_ROW_TITLES 提供，组件里 title={row.title} 只出现一次。
    expect([...source.matchAll(/title=\{row\.title\}/g)]).toHaveLength(1);
  });

  it('绑定态书院卡不再直接渲染这两行（走 buildSettingsSyncRows）', () => {
    expect(source).toContain('buildSettingsSyncRows');
    expect(source).not.toContain('title="待同步队列" meta={syncSummary.queueLabel} />');
    expect(source).not.toContain('title="本机设备" meta={deviceShortCode}');
  });
});
