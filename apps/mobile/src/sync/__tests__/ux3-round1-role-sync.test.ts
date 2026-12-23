/**
 * T-M5-UX3-round1（VAN-316）UX-04：院长移交后客户端角色自动同步。
 *
 * - `club-config-store.syncClubMemberProfileRole`：仅在角色变化时写回本地资料；
 * - 真实云端契约：
 *   1. 旧院长移交后，新院长设备拉 `/club/overview` 即自动升级本地 role 为 admin；
 *   2. 旧院长设备调 `/auth/me`（`refreshClubSelfRole`）自动降级为 member；
 *   3. 角色未变时不重复写库、返回 changed = false。
 */
import { describe, expect, it } from 'vitest';

import {
  bindClubSession,
  readClubMemberProfile,
  syncClubMemberProfileRole,
  updateClubMemberProfileRole,
} from '../club-config-store';
import {
  bootstrapNewClub,
  createAdminInvite,
  fetchClubOverview,
  joinClubWithInvite,
  refreshClubSelfRole,
  transferClubOwnership,
} from '../club-session-service';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { MemorySecretStore } from './helpers';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  createCloudTestEnv,
  type CloudTestDevice,
  type CloudTestEnv,
} from './cloud-test-harness';

const TEST_TOKEN = '{{SECRET_9k3x2m7q}}';

describe('club-config-store.syncClubMemberProfileRole', () => {
  it('仅角色变化时写回，保留其他字段；无资料时不抛错', async () => {
    const driver = await openNodeSqliteTestDriver();
    const secrets = new MemorySecretStore();
    try {
      await runLocalMigrations(driver);
      // 未绑定：无资料。
      expect(await syncClubMemberProfileRole(driver, 'admin')).toEqual({
        profile: null,
        previousRole: null,
        changed: false,
      });

      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TEST_TOKEN,
        member: {
          memberId: 'member-1',
          displayName: '成员甲',
          role: 'member',
          avatarHue: 120,
          clubName: '测试书院',
          expiresAtMs: 1_800_000_000_000,
        },
        nowMs: 1000,
      });

      const promoted = await syncClubMemberProfileRole(driver, 'admin', 2000);
      expect(promoted.changed).toBe(true);
      expect(promoted.previousRole).toBe('member');
      expect(promoted.profile?.role).toBe('admin');
      const stored = await readClubMemberProfile(driver);
      expect(stored).toEqual({
        memberId: 'member-1',
        displayName: '成员甲',
        role: 'admin',
        avatarHue: 120,
        clubName: '测试书院',
        expiresAtMs: 1_800_000_000_000,
      });

      const same = await syncClubMemberProfileRole(driver, 'admin', 3000);
      expect(same.changed).toBe(false);
      expect(same.profile?.role).toBe('admin');

      const emptyRole = await syncClubMemberProfileRole(driver, '   ', 4000);
      expect(emptyRole.changed).toBe(false);
      expect(emptyRole.profile?.role).toBe('admin');
    } finally {
      await driver.close();
    }
  });
});

async function createInviteAndJoin(
  env: CloudTestEnv,
  admin: CloudTestDevice,
  label: string,
  displayName: string,
): Promise<{ readonly device: CloudTestDevice; readonly memberId: string }> {
  const invite = await createAdminInvite(
    admin.driver,
    admin.secrets,
    { note: `邀请${displayName}` },
    { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
  );
  expect(invite.ok).toBe(true);
  if (!invite.ok) {
    throw new Error(`签发邀请失败：${invite.errorCode ?? invite.kind}`);
  }
  const device = await env.createDevice(label);
  const joined = await joinClubWithInvite(
    device.driver,
    device.secrets,
    {
      serverUrl: CLOUD_TEST_SERVER_URL,
      code: invite.data.code,
      displayName,
    },
    { fetchImpl: device.fetchImpl, now: () => env.clock.nowMs },
  );
  expect(joined.ok).toBe(true);
  if (!joined.ok) {
    throw new Error(`成员加入失败：${joined.errorCode ?? joined.kind}`);
  }
  return { device, memberId: joined.profile.memberId };
}

describe('UX-04：院长移交后客户端角色自动同步（真实云端契约）', () => {
  it('新院长拉总览自动升级；旧院长 /auth/me 自动降级', async () => {
    const env = await createCloudTestEnv();
    try {
      const admin = await env.createDevice('A');
      const bootstrap = await bootstrapNewClub(
        admin.driver,
        admin.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
          clubName: '青藤书院',
          adminDisplayName: '老院长',
        },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(bootstrap.ok).toBe(true);
      if (!bootstrap.ok) {
        throw new Error(`建院失败：${bootstrap.errorCode ?? bootstrap.kind}`);
      }
      expect(bootstrap.profile.role).toBe('admin');

      const member = await createInviteAndJoin(env, admin, 'B', '新院长');
      expect((await readClubMemberProfile(member.device.driver))?.role).toBe('member');

      // 移交院长：云端把新院长角色改为 admin；旧院长本地已降为 member。
      const transfer = await transferClubOwnership(
        admin.driver,
        admin.secrets,
        member.memberId,
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(transfer.ok).toBe(true);
      expect((await readClubMemberProfile(admin.driver))?.role).toBe('member');

      // 新院长设备本地仍是 member，但拉一次总览后应自动写回 admin。
      const overview = await fetchClubOverview(member.device.driver, member.device.secrets, {
        fetchImpl: member.device.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(overview.ok).toBe(true);
      if (!overview.ok) {
        throw new Error(`拉取总览失败：${overview.errorCode ?? overview.kind}`);
      }
      expect(overview.selfRole).toBe('admin');
      const selfRow = overview.data.leaderboard.find((row) => row.memberId === member.memberId);
      expect(selfRow?.role).toBe('admin');
      expect((await readClubMemberProfile(member.device.driver))?.role).toBe('admin');

      // 旧院长设备：模拟本地误留 admin，调 /auth/me 同步后自动降级为 member。
      await updateClubMemberProfileRole(admin.driver, 'admin', env.clock.nowMs);
      expect((await readClubMemberProfile(admin.driver))?.role).toBe('admin');

      const demoted = await refreshClubSelfRole(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(demoted.ok).toBe(true);
      if (!demoted.ok) {
        throw new Error(`刷新角色失败：${demoted.errorCode ?? demoted.kind}`);
      }
      expect(demoted.role).toBe('member');
      expect(demoted.changed).toBe(true);
      expect(demoted.profile?.role).toBe('member');
      expect((await readClubMemberProfile(admin.driver))?.role).toBe('member');

      // 再刷新一次：角色未变，不重复写库。
      const again = await refreshClubSelfRole(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(again.ok).toBe(true);
      if (again.ok) {
        expect(again.changed).toBe(false);
        expect(again.role).toBe('member');
      }
    } finally {
      await env.close();
    }
  });
});
