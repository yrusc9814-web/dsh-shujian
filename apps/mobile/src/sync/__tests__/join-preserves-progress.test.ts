/**
 * T-M5-UX1-FIX-A-round2 第 3 项复现测试：
 * 加入书院前本机已有 1 天 / 5 分，完成绑定并首次同步后，本机显示不得倒退成 0 天 / 0 分。
 *
 * 修复前根因：`SyncEngine.runBootstrap` 首次封印时把 `sync_outbox` 中待推翻的历史记录
 * 以及 `action_checkins` 等业务表行一律标成 `historical = 1`。
 * `@glint/core` 对 historical 事件记 0 分且不计学习天数，加入后本机立刻变成 0 天 / 0 分，
 * 要再打一次卡才回到 1 天 / 5 分。云端也收到 historical 事件，同样按 0 分处理。
 */
import { describe, expect, it } from 'vitest';

import { writeBookActionCheckin } from '../../db/checkin-store';
import { readTodaySnapshot } from '../../db/today-store';
import {
  bootstrapNewClub,
  createAdminInvite,
  fetchClubOverview,
  joinClubWithInvite,
} from '../club-session-service';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  createCloudTestEnv,
  type CloudTestDevice,
  type CloudTestEnv,
} from './cloud-test-harness';

const LOCAL_DATE = '2026-12-16';
const WEEK_START = '2026-12-14';

/** 建一个书院并签发一张新邀请码。 */
async function createInvite(env: CloudTestEnv): Promise<{
  readonly admin: CloudTestDevice;
  readonly inviteCode: string;
}> {
  const admin = await env.createDevice('admin');
  const boot = await bootstrapNewClub(
    admin.driver,
    admin.secrets,
    {
      serverUrl: CLOUD_TEST_SERVER_URL,
      bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
      clubName: '青藤书院',
      adminDisplayName: '院长',
      avatarHue: 120,
    },
    { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
  );
  expect(boot.ok).toBe(true);
  if (!boot.ok) {
    throw new Error('建院失败');
  }
  const invite = await createAdminInvite(
    admin.driver,
    admin.secrets,
    { note: '邀请新书友' },
    { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
  );
  expect(invite.ok).toBe(true);
  if (!invite.ok) {
    throw new Error('签发邀请失败');
  }
  return { admin, inviteCode: invite.data.code };
}

/** 再签发一张邀请码（书院已存在）。 */
async function issueInvite(env: CloudTestEnv, admin: CloudTestDevice): Promise<string> {
  const invite = await createAdminInvite(
    admin.driver,
    admin.secrets,
    { note: '邀请另一位书友' },
    { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
  );
  expect(invite.ok).toBe(true);
  if (!invite.ok) {
    throw new Error('签发邀请失败');
  }
  return invite.data.code;
}

async function readFigures(device: CloudTestDevice, env: CloudTestEnv) {
  return readTodaySnapshot(device.driver, {
    asOfLocalDate: LOCAL_DATE,
    nowMs: env.clock.nowMs,
  });
}

describe('加入书院不把本机已有学习记录降级成 0 分', () => {
  it('加入前 1 天 / 5 分：邀请码加入并首次同步后，本机与云端仍是 1 天 / 5 分', async () => {
    const env = await createCloudTestEnv();
    try {
      const { inviteCode } = await createInvite(env);
      const member = await env.createDevice('fresh-member');

      // 入院前：本机已经完成一次「书见于行」打卡。
      await writeBookActionCheckin(member.driver, '入院前读了三页', {
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      const before = await readFigures(member, env);
      expect(before.streakDays).toBe(1);
      expect(before.weeklyPoints).toBe(5);
      expect(before.unackedScoreEventCount).toBe(1);

      // 加入书院（redeem → bind → 首次 bootstrap + sync）。
      const joined = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: inviteCode,
          displayName: '新书友',
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joined.ok).toBe(true);
      if (!joined.ok) {
        throw new Error(`加入失败：${joined.kind}`);
      }
      expect(joined.sync.status).toBe('synced');
      expect(joined.sync.pushedEvents ?? 0).toBeGreaterThanOrEqual(1);

      // 本机显示不倒退：仍是 1 天 / 5 分，且没有待确认积分。
      const after = await readFigures(member, env);
      expect(after.streakDays).toBe(1);
      expect(after.weeklyPoints).toBe(5);
      expect(after.unackedScoreEventCount).toBe(0);

      // 云端也按正常事件计分，书院总览能看到 5 分、1 个学习日。
      const overview = await fetchClubOverview(member.driver, member.secrets, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
        weekStart: WEEK_START,
      });
      expect(overview.ok).toBe(true);
      if (overview.ok) {
        const row = overview.data.leaderboard.find(
          (entry) => entry.memberId === joined.profile.memberId,
        );
        expect(row).toBeDefined();
        expect(row?.totalPoints).toBe(5);
        expect(row?.studyDayCount).toBe(1);
      }
    } finally {
      await env.close();
    }
  });

  it('上周历史日期（2026-12-12）的记录在加入后仍标 historical=1，不计分', async () => {
    const env = await createCloudTestEnv();
    try {
      const { inviteCode } = await createInvite(env);
      const member = await env.createDevice('history-member');
      const historyDate = '2026-12-12';

      // 加入前：上周六（早于本周一 2026-12-14）完成的打卡。
      await writeBookActionCheckin(member.driver, '上周打卡', {
        localDate: historyDate,
        nowMs: env.clock.nowMs,
      });

      const joined = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: inviteCode,
          displayName: '历史书友',
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joined.ok).toBe(true);
      if (!joined.ok) {
        throw new Error(`加入失败：${joined.kind}`);
      }
      expect(joined.sync.status).toBe('synced');

      // 历史日期事件降级为 historical=1，本机周分不计入。
      const outboxRows = await member.driver.getAll<{ historical: number }>(
        "SELECT historical FROM sync_outbox WHERE origin = 'local' AND event_type = 'action_checkin'",
      );
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.historical).toBe(1);
      const checkinRows = await member.driver.getAll<{ historical: number }>(
        'SELECT historical FROM action_checkins',
      );
      expect(checkinRows).toHaveLength(1);
      expect(checkinRows[0]?.historical).toBe(1);
      const figures = await readFigures(member, env);
      expect(figures.weeklyPoints).toBe(0);
      expect(figures.streakDays).toBe(0);
    } finally {
      await env.close();
    }
  });

  it('边界：F-01 确认换绑新成员（重置游标 / 缓存 / 封印）后，本机记录零丢失、显示不倒退', async () => {
    const env = await createCloudTestEnv();
    try {
      const { admin, inviteCode: inviteA } = await createInvite(env);
      const inviteB = await issueInvite(env, admin);
      const member = await env.createDevice('switch-member');

      await writeBookActionCheckin(member.driver, '换绑前已打卡', {
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });

      // 先加入书院 A（首次同步）。
      const joinedA = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: inviteA,
          displayName: '书友甲',
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joinedA.ok).toBe(true);

      const afterA = await readFigures(member, env);
      expect(afterA.streakDays).toBe(1);
      expect(afterA.weeklyPoints).toBe(5);

      // 显式确认换绑书院的新成员：重置游标 / 缓存 / 封印状态，但学习数据不动。
      const joinedB = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: inviteB,
          displayName: '书友乙',
          allowAccountSwitch: true,
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joinedB.ok).toBe(true);
      if (!joinedB.ok) {
        throw new Error(`换绑失败：${joinedB.kind}`);
      }
      expect(joinedB.sync.status).toBe('synced');

      const afterB = await readFigures(member, env);
      expect(afterB.streakDays).toBe(1);
      expect(afterB.weeklyPoints).toBe(5);

      // 再次同步幂等：不重复、不倒退。
      const overview = await fetchClubOverview(member.driver, member.secrets, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
        weekStart: WEEK_START,
      });
      expect(overview.ok).toBe(true);
      const afterSync = await readFigures(member, env);
      expect(afterSync.streakDays).toBe(1);
      expect(afterSync.weeklyPoints).toBe(5);
    } finally {
      await env.close();
    }
  });
});
