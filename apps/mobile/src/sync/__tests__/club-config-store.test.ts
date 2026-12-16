/**
 * 两段式书院凭证与元数据存储 + HTTP 客户端单测（T-M4-B3）。
 */
import { describe, expect, it } from 'vitest';

import { APP_META_KEYS, readAppMeta } from '../../db/app-meta';
import { upsertBookPack } from '../../db/book-pack-store';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { buildPackFixture } from '../../db/__tests__/fixtures';
import {
  bindClubSession,
  CLUB_SESSION_TOKEN_SECRET,
  clearClubSessionToken,
  readClubBootstrapState,
  readClubMemberProfile,
  readClubServerUrl,
  readClubSessionToken,
  readClubSyncStatus,
  writeClubBootstrapState,
} from '../club-config-store';
import { SyncHttpClient } from '../http-client';
import { MemorySecretStore } from './helpers';

const TEST_TOKEN = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const PROFILE = {
  memberId: 'member-1',
  displayName: '成员甲',
  role: 'member',
  avatarHue: 120,
  clubName: '测试书院',
  expiresAtMs: 1_800_000_000_000,
};

describe('两段式书院凭证存储', () => {
  it('bindClubSession：Token 只进安全存储，app_meta 只存非敏感元数据', async () => {
    const driver = await openNodeSqliteTestDriver();
    const secrets = new MemorySecretStore();
    try {
      await runLocalMigrations(driver);
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com///',
        token: TEST_TOKEN,
        member: PROFILE,
        nowMs: 1000,
      });
      expect(secrets.map.get(CLUB_SESSION_TOKEN_SECRET)).toBe(TEST_TOKEN);
      expect(await readClubSessionToken(secrets)).toBe(TEST_TOKEN);
      expect(await readClubServerUrl(driver)).toBe('https://club.example.com');
      expect(await readClubMemberProfile(driver)).toEqual(PROFILE);

      // 全库扫描：任何 app_meta / SQLite 表都不得出现明文 Token。
      const tables = await driver.getAll<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      );
      for (const { name } of tables) {
        const rows = await driver.getAll<Record<string, unknown>>(`SELECT * FROM "${name}"`);
        for (const row of rows) {
          for (const value of Object.values(row)) {
            expect(String(value)).not.toContain(TEST_TOKEN);
          }
        }
      }
      expect(await readAppMeta(driver, APP_META_KEYS.clubServerUrl)).toBe(
        'https://club.example.com',
      );
    } finally {
      await driver.close();
    }
  });

  it('切换 memberId 时重置 clubBootstrapState；同 memberId 重新绑定保留', async () => {
    const driver = await openNodeSqliteTestDriver();
    const secrets = new MemorySecretStore();
    try {
      await runLocalMigrations(driver);
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TEST_TOKEN,
        member: PROFILE,
        nowMs: 1000,
      });
      await writeClubBootstrapState(
        driver,
        {
          memberId: PROFILE.memberId,
          deviceId: 'device-1',
          cutoffLocalSeq: 12,
          sealed: true,
          sealedAtMs: 1500,
        },
        1500,
      );
      // 同一成员重新绑定：保留封印状态。
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TEST_TOKEN,
        member: PROFILE,
        nowMs: 2000,
      });
      expect((await readClubBootstrapState(driver))?.sealed).toBe(true);

      // 切换成员：F-01 默认拦截，需显式确认；确认后重置 clubBootstrapState。
      await expect(
        bindClubSession(driver, secrets, {
          serverUrl: 'https://club.example.com',
          token: TEST_TOKEN,
          member: { ...PROFILE, memberId: 'member-2', displayName: '成员乙' },
          nowMs: 3000,
        }),
      ).rejects.toThrowError('本机已绑定旧书友身份');
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TEST_TOKEN,
        member: { ...PROFILE, memberId: 'member-2', displayName: '成员乙' },
        allowAccountSwitch: true,
        nowMs: 3000,
      });
      expect(await readClubBootstrapState(driver)).toBeNull();
      expect((await readClubMemberProfile(driver))?.memberId).toBe('member-2');
      expect(secrets.map.get(CLUB_SESSION_TOKEN_SECRET)).toBe(TEST_TOKEN);
    } finally {
      await driver.close();
    }
  });

  it('安全存储读取异常降级为无 Token；401 清除只删 Token 不动 SQLite 数据', async () => {
    const driver = await openNodeSqliteTestDriver();
    const secrets = new MemorySecretStore();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(driver, buildPackFixture(), { nowMs: 1000 });
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TEST_TOKEN,
        member: PROFILE,
        nowMs: 1000,
      });
      secrets.failReads = true;
      expect(await readClubSessionToken(secrets)).toBeNull();
      secrets.failReads = false;

      const beforeBooks = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM books');
      await clearClubSessionToken(secrets);
      expect(secrets.map.has(CLUB_SESSION_TOKEN_SECRET)).toBe(false);
      expect(await readClubSessionToken(secrets)).toBeNull();
      const afterBooks = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM books');
      expect(afterBooks?.n).toBe(beforeBooks?.n);
      // 元数据也保留，仅 Token 被清。
      expect(await readClubMemberProfile(driver)).toEqual(PROFILE);
    } finally {
      await driver.close();
    }
  });

  it('readClubSyncStatus 返回连接摘要（不含 Token 明文）', async () => {
    const driver = await openNodeSqliteTestDriver();
    const secrets = new MemorySecretStore();
    try {
      await runLocalMigrations(driver);
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TEST_TOKEN,
        member: PROFILE,
        nowMs: 1000,
      });
      const status = await readClubSyncStatus(driver, secrets);
      expect(status.configured).toBe(true);
      expect(status.hasToken).toBe(true);
      expect(status.serverUrl).toBe('https://club.example.com');
      expect(status.member).toEqual(PROFILE);
      expect(status.bootstrapSealed).toBe(false);
      expect(JSON.stringify(status)).not.toContain(TEST_TOKEN);
    } finally {
      await driver.close();
    }
  });
});

describe('SyncHttpClient 协议校验', () => {
  it('push / pull 响应经 @glint/core Zod 严格校验，非法响应归一为 invalid_response', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/sync/push')) {
        return new Response(JSON.stringify({ schemaVersion: 1, acks: [], unexpected: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ schemaVersion: 1, events: [], latestServerSeq: 0, hasMore: false }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }) as typeof fetch;
    const client = new SyncHttpClient({
      baseUrl: 'https://club.example.com',
      fetchImpl: fakeFetch,
    });
    const push = await client.push(TEST_TOKEN, {
      schemaVersion: 1,
      deviceId: 'd1',
      events: [
        {
          clientEventId: 'c1',
          schemaVersion: 1,
          localDate: '2026-12-14',
          historical: false,
          type: 'club_poke',
          payload: { toMemberId: 'm2' },
        },
      ],
    });
    expect(push.ok).toBe(false);
    if (!push.ok) {
      expect(push.kind).toBe('invalid_response');
    }
    const pull = await client.pull(TEST_TOKEN, 0, 10);
    expect(pull.ok).toBe(true);
    expect(calls.length).toBe(2);
  });
});
