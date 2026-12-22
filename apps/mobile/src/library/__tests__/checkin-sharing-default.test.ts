/**
 * 打卡分享默认值（T-M5-UX2 / VAN-315）。
 *
 * - 已加入书院：`saveCheckin` 省略分享选择时默认 `sharedToClub = true`；
 * - 未加入书院：默认 `false`（避免入院前的打卡以后自动公开）；
 * - 显式传入 `boolean` 或 `{ sharedToClub }` 时按传入值保存；
 * - 是否已加入书院与书院页同口径：服务地址 + 成员资料 + 会话 Token。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../ai', () => ({
  expoSecureSecretStore: {
    getSecret: async () => null,
    setSecret: async () => undefined,
    deleteSecret: async () => undefined,
  },
}));
vi.mock('../../components', () => ({ showPillToast: vi.fn() }));
vi.mock('../../club', () => ({ describeClubApiError: () => 'club error' }));
vi.mock('../../db/init', () => ({
  getMobileDatabase: () => null,
  initMobileLocalDatabase: async () => ({ ok: false, error: 'unused' }),
}));

import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { bindClubSession, clearClubSessionToken } from '../../sync/club-config-store';
import { MemorySecretStore } from '../../sync/__tests__/helpers';
import {
  hasJoinedClub,
  resolveCheckinSharedToClub,
  type SaveCheckinOptions,
  type SaveCheckinShareChoice,
} from '../use-library';

const TOKEN = 'club-token-abcdefghijklmnopqrstuvwxyz123456';
const NOW_MS = Date.parse('2026-12-22T10:00:00+08:00');
const MEMBER = {
  memberId: 'member-checkin',
  displayName: '打卡测试',
  role: 'member',
  avatarHue: 120,
  clubName: '测试书院',
  expiresAtMs: 1_900_000_000_000,
} as const;

describe('resolveCheckinSharedToClub', () => {
  it('省略分享选择时：已加入书院默认 true，未加入书院默认 false', () => {
    expect(resolveCheckinSharedToClub(undefined, true)).toBe(true);
    expect(resolveCheckinSharedToClub(undefined, false)).toBe(false);
  });

  it('选项对象未带 sharedToClub 时同样走书院默认值', () => {
    const emptyOptions: SaveCheckinOptions = {};
    expect(resolveCheckinSharedToClub(emptyOptions, true)).toBe(true);
    expect(resolveCheckinSharedToClub(emptyOptions, false)).toBe(false);
  });

  it('显式传入 boolean 或 { sharedToClub } 时按传入值保存，覆盖默认值', () => {
    expect(resolveCheckinSharedToClub(false, true)).toBe(false);
    expect(resolveCheckinSharedToClub(true, false)).toBe(true);
    expect(resolveCheckinSharedToClub({ sharedToClub: false }, true)).toBe(false);
    expect(resolveCheckinSharedToClub({ sharedToClub: true }, false)).toBe(true);
  });

  it('旧 boolean 调用约定保持兼容', () => {
    const legacy: SaveCheckinShareChoice = true;
    expect(resolveCheckinSharedToClub(legacy, false)).toBe(true);
  });
});

describe('hasJoinedClub', () => {
  it('未绑定书院为 false；绑定服务地址 + 成员资料 + Token 后为 true；清除 Token 后回落 false', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const secrets = new MemorySecretStore();

      expect(await hasJoinedClub(driver, secrets)).toBe(false);

      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TOKEN,
        member: MEMBER,
        nowMs: NOW_MS,
      });
      expect(await hasJoinedClub(driver, secrets)).toBe(true);

      await clearClubSessionToken(secrets);
      expect(await hasJoinedClub(driver, secrets)).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('Token 读取异常时保守回落 false', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const secrets = new MemorySecretStore();
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TOKEN,
        member: MEMBER,
        nowMs: NOW_MS,
      });
      secrets.failReads = true;
      expect(await hasJoinedClub(driver, secrets)).toBe(false);
    } finally {
      await driver.close();
    }
  });
});
