/**
 * 设置页同步状态行测试。
 *
 * 同步状态区只保留「待同步队列」：同步模式（SQLite WAL）与设备短码属于技术信息，
 * 正式包里一律不展示。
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
  it('只保留待同步队列一行', () => {
    expect(SETTINGS_SYNC_ROW_KEYS).toEqual(['queue']);
    expect(SETTINGS_SYNC_ROW_TITLES).toEqual({ queue: '待同步队列' });
  });
});

describe('buildSettingsSyncRows', () => {
  it('输出待同步队列行，meta 与输入对应', () => {
    const rows = buildSettingsSyncRows({
      queueLabel: '3 条本地记录待同步',
    });
    expect(rows).toEqual([
      { key: 'queue', title: '待同步队列', meta: '3 条本地记录待同步' },
    ]);
  });

  it('与 summarizeSyncStatus 输出衔接', () => {
    const summary = summarizeSyncStatus({
      pendingOutboxCount: 2,
      ackedEventCount: 10,
    });
    const rows = buildSettingsSyncRows({ queueLabel: summary.queueLabel });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meta).toBe('2 条本地记录待同步');
  });
});

describe('SettingsOverlay 源码断言：技术信息不再展示', () => {
  const overlayUrl = new URL('../SettingsOverlay.tsx', import.meta.url);
  const overlayPath = decodeURIComponent(overlayUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  const source = readFileSync(overlayPath, 'utf8');

  it('同步状态区走 buildSettingsSyncRows，且不再有同步模式 / 本机设备行', () => {
    expect(source).toContain('buildSettingsSyncRows');
    expect(source).not.toContain('SETTINGS_SYNC_ROW_TITLES');
    expect(source).not.toContain('title="本机设备"');
    expect(source).not.toContain('本机离线优先模式');
    expect(source).not.toContain('SQLite WAL');
  });

  it('设置页 UI 文案不再出现 SQLite / 本机设备 / 离线优先 / 本机数据库', () => {
    expect(source).not.toContain('SQLite 零明文');
    expect(source).not.toContain('本机设备');
    expect(source).not.toContain('离线优先');
    expect(source).not.toContain('本机数据库正在准备');
    expect(source).not.toContain('正在准备本机数据库');
  });
});
