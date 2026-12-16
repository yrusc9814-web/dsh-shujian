/**
 * 场景 2 端到端契约：邀请码作废 / 兑换熔断 / 重置与作废未用邀请码 /
 * 院长代发换机码 / 移除成员 / 移交院长所有权（403 不清 Token）。
 */
import { describe, expect, it } from 'vitest';

import { upsertBookPack } from '../../db/book-pack-store';
import { upsertParagraphHighlight } from '../../db/highlight-store';
import { loadOrStartPracticeSession, submitObjectiveAttempt } from '../../db/practice-store';
import { ClubApiClient } from '../club-api-client';
import {
  readClubMemberProfile,
  readClubSessionToken,
  readClubSyncStatus,
} from '../club-config-store';
import {
  bootstrapNewClub,
  createAdminInvite,
  fetchAdminOverview,
  issueMemberTransferCode,
  joinClubWithInvite,
  recoverClubWithTransferCode,
  removeClubMember,
  resetAdminRateLimit,
  revokeAdminInvite,
  syncClubNow,
  transferClubOwnership,
} from '../club-session-service';
import { buildPackFixture } from '../../db/__tests__/fixtures';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  countTableRows,
  createCloudTestEnv,
  type CloudTestDevice,
  type CloudTestEnv,
} from './cloud-test-harness';

const LOCAL_DATE = '2026-12-16';
const INVALID_CODE = 'ZZZZ-ZZZZ';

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
  expect(joined.sync.status).toBe('synced');
  return { device, memberId: joined.profile.memberId };
}

async function seedLocalStudy(device: CloudTestDevice, packId: string, nowMs: number): Promise<void> {
  await upsertBookPack(device.driver, buildPackFixture(packId), {
    sourceType: 'book_pack',
    nowMs,
  });
  await upsertParagraphHighlight(device.driver, {
    bookId: packId,
    chapterIndex: 0,
    paragraphIndex: 0,
    quote: '先写三个问题再开始读。',
    note: '本地批注',
    localDate: LOCAL_DATE,
    nowMs,
  });
  const session = await loadOrStartPracticeSession(device.driver, {
    scopeBookId: packId,
    localDate: LOCAL_DATE,
    nowMs,
    forceNew: true,
    seedQuestions: [{ bookId: packId, questionId: 'fx-q-1' }],
  });
  expect(session).not.toBeNull();
  if (session === null) {
    throw new Error('无法创建微练会话');
  }
  await submitObjectiveAttempt(device.driver, {
    sessionId: session.snapshot.sessionId,
    bookId: packId,
    questionId: 'fx-q-1',
    selectedOptionIndex: 0,
    localDate: LOCAL_DATE,
    nowMs,
  });
}

describe('场景 2：院长管理闭环', () => {
  it('邀请作废 / 21 次错误兑换熔断 / 重置并作废未用码 / 代发换机码 / 移除成员 / 移交院长', async () => {
    const env = await createCloudTestEnv();
    try {
      // 设备 A 建院
      const admin = await env.createDevice('A');
      await seedLocalStudy(admin, 'admin-pack', env.clock.nowMs);
      const bootstrap = await bootstrapNewClub(
        admin.driver,
        admin.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
          clubName: '青藤书院',
          adminDisplayName: '院长',
        },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(bootstrap.ok).toBe(true);
      if (!bootstrap.ok) {
        throw new Error(`建院失败：${bootstrap.errorCode ?? bootstrap.kind}`);
      }
      const adminId = bootstrap.profile.memberId;

      // 成员 B、C 通过邀请加入
      const memberB = await createInviteAndJoin(env, admin, 'B', '成员乙');
      const memberC = await createInviteAndJoin(env, admin, 'C', '成员丙');

      // ---------------------------------------------------------------
      // 1. 作废邀请码
      // ---------------------------------------------------------------
      const invite1 = await createAdminInvite(
        admin.driver,
        admin.secrets,
        { note: '待用邀请' },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      const invite2 = await createAdminInvite(
        admin.driver,
        admin.secrets,
        { note: '将作废邀请' },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(invite1.ok).toBe(true);
      expect(invite2.ok).toBe(true);
      if (!invite1.ok || !invite2.ok) {
        throw new Error('签发邀请失败');
      }
      const revoke = await revokeAdminInvite(
        admin.driver,
        admin.secrets,
        invite2.data.id,
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(revoke.ok).toBe(true);

      const deviceAfterRevoke = await env.createDevice('R');
      const joinRevoked = await joinClubWithInvite(
        deviceAfterRevoke.driver,
        deviceAfterRevoke.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: invite2.data.code,
          displayName: '作废码测试',
        },
        { fetchImpl: deviceAfterRevoke.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joinRevoked.ok).toBe(false);
      if (!joinRevoked.ok) {
        expect(joinRevoked.errorCode).toBe('auth.invite_invalid');
      }
      // 失败兑换不改写任何本地绑定。
      expect(await readClubSessionToken(deviceAfterRevoke.secrets)).toBeNull();
      expect(await readClubMemberProfile(deviceAfterRevoke.driver)).toBeNull();

      // ---------------------------------------------------------------
      // 2. 连续错误兑换触发熔断（第 20 次失败立即熔断）
      // ---------------------------------------------------------------
      const client = new ClubApiClient({
        baseUrl: CLOUD_TEST_SERVER_URL,
        fetchImpl: admin.fetchImpl,
      });
      let lockedResult:
        | { readonly errorCode: string | null; readonly lockedUntilMs: number | null }
        | null = null;
      let lockedAtAttempt = 0;
      for (let attempt = 1; attempt <= 21; attempt += 1) {
        const result = await client.redeemInvite({
          code: INVALID_CODE,
          displayName: '测试',
        });
        expect(result.ok).toBe(false);
        if (!result.ok) {
          if (result.errorCode === 'auth.temp_locked') {
            lockedResult = {
              errorCode: result.errorCode,
              lockedUntilMs: result.lockedUntilMs,
            };
            lockedAtAttempt = attempt;
            break;
          }
        }
      }
      expect(lockedResult).not.toBeNull();
      expect(lockedAtAttempt).toBeGreaterThanOrEqual(19);
      expect(lockedAtAttempt).toBeLessThanOrEqual(21);
      expect(lockedResult?.errorCode).toBe('auth.temp_locked');
      expect(typeof lockedResult?.lockedUntilMs).toBe('number');
      expect(lockedResult?.lockedUntilMs ?? 0).toBeGreaterThan(env.clock.nowMs);

      // `ClubApiClient` 保留 errorCode 与 lockedUntilMs 的字段读取（再兑换一次直接 429）。
      const lockedAgain = await client.redeemInvite({
        code: invite1.data.code,
        displayName: '测试',
      });
      expect(lockedAgain.ok).toBe(false);
      if (!lockedAgain.ok) {
        expect(lockedAgain.errorCode).toBe('auth.temp_locked');
        expect(lockedAgain.lockedUntilMs).toBeGreaterThan(env.clock.nowMs);
        expect(lockedAgain.kind).toBe('http');
        expect(lockedAgain.status).toBe(429);
      }

      // ---------------------------------------------------------------
      // 3. 合法邀请码同样被熔断；院长查看限流状态并重置
      // ---------------------------------------------------------------
      const deviceLocked = await env.createDevice('L');
      const joinLocked = await joinClubWithInvite(
        deviceLocked.driver,
        deviceLocked.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: invite1.data.code,
          displayName: '熔断测试',
        },
        { fetchImpl: deviceLocked.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joinLocked.ok).toBe(false);
      if (!joinLocked.ok) {
        expect(joinLocked.errorCode).toBe('auth.temp_locked');
        expect(joinLocked.lockedUntilMs ?? 0).toBeGreaterThan(env.clock.nowMs);
      }
      expect(await readClubSessionToken(deviceLocked.secrets)).toBeNull();

      const overviewLocked = await fetchAdminOverview(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(overviewLocked.ok).toBe(true);
      if (!overviewLocked.ok) {
        throw new Error('院长总览失败');
      }
      expect(overviewLocked.data.rateLimit.redeemLockedUntilMs).toBeGreaterThan(env.clock.nowMs);
      expect(overviewLocked.data.rateLimit.windowFailureCount).toBeGreaterThanOrEqual(20);
      expect(overviewLocked.data.invites.some((row) => row.id === invite1.data.id)).toBe(true);

      const reset = await resetAdminRateLimit(
        admin.driver,
        admin.secrets,
        { revokeOpenInvites: true },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(reset.ok).toBe(true);

      const overviewReset = await fetchAdminOverview(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(overviewReset.ok).toBe(true);
      if (!overviewReset.ok) {
        throw new Error('重置后总览失败');
      }
      expect(overviewReset.data.rateLimit.redeemLockedUntilMs).toBe(0);
      expect(overviewReset.data.rateLimit.windowFailureCount).toBe(0);
      expect(overviewReset.data.invites.some((row) => row.id === invite1.data.id)).toBe(false);
      expect(overviewReset.data.invites.length).toBe(0);

      // 重新签发邀请码，新设备 D 成功加入。
      const joinedD = await createInviteAndJoin(env, admin, 'D', '成员丁');
      expect(joinedD.memberId.length).toBeGreaterThan(0);

      // ---------------------------------------------------------------
      // 4. 院长为成员 B 代发换机码，新设备 E 恢复
      // ---------------------------------------------------------------
      const issued = await issueMemberTransferCode(
        admin.driver,
        admin.secrets,
        memberB.memberId,
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(issued.ok).toBe(true);
      if (!issued.ok) {
        throw new Error(`代发换机码失败：${issued.errorCode ?? issued.kind}`);
      }
      const deviceE = await env.createDevice('E');
      const recoveredE = await recoverClubWithTransferCode(
        deviceE.driver,
        deviceE.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: issued.data.code,
        },
        { fetchImpl: deviceE.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(recoveredE.ok).toBe(true);
      if (!recoveredE.ok) {
        throw new Error(`代发换机码恢复失败：${recoveredE.errorCode ?? recoveredE.kind}`);
      }
      expect(recoveredE.profile.memberId).toBe(memberB.memberId);

      // ---------------------------------------------------------------
      // 5. 移除成员 B：其设备后续同步 401 且本地数据零丢失
      // ---------------------------------------------------------------
      await seedLocalStudy(memberB.device, 'b-local-pack', env.clock.nowMs);
      const beforeRemoveB = {
        books: await countTableRows(memberB.device.driver, 'books'),
        highlights: await countTableRows(memberB.device.driver, 'highlights'),
        quizAttempts: await countTableRows(memberB.device.driver, 'quiz_attempts'),
      };
      const remove = await removeClubMember(
        admin.driver,
        admin.secrets,
        memberB.memberId,
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(remove.ok).toBe(true);

      const syncB = await syncClubNow(memberB.device.driver, memberB.device.secrets, {
        fetchImpl: memberB.device.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(syncB.status).toBe('unauthorized');
      expect(await readClubSessionToken(memberB.device.secrets)).toBeNull();
      expect(await countTableRows(memberB.device.driver, 'books')).toBe(beforeRemoveB.books);
      expect(await countTableRows(memberB.device.driver, 'highlights')).toBe(
        beforeRemoveB.highlights,
      );
      expect(await countTableRows(memberB.device.driver, 'quiz_attempts')).toBe(
        beforeRemoveB.quizAttempts,
      );

      const overviewAfterRemove = await fetchAdminOverview(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(overviewAfterRemove.ok).toBe(true);
      if (!overviewAfterRemove.ok) {
        throw new Error('移除后总览失败');
      }
      const removedRow = overviewAfterRemove.data.members.find(
        (row) => row.id === memberB.memberId,
      );
      expect(removedRow?.status).toBe('removed');
      expect(removedRow?.activeSessions).toBe(0);

      // ---------------------------------------------------------------
      // 6. 移交院长给成员 C：原院长降级且 403 不清 Token
      // ---------------------------------------------------------------
      const transfer = await transferClubOwnership(
        admin.driver,
        admin.secrets,
        memberC.memberId,
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(transfer.ok).toBe(true);
      const adminProfile = await readClubMemberProfile(admin.driver);
      expect(adminProfile?.role).toBe('member');
      expect(await readClubSessionToken(admin.secrets)).not.toBeNull();

      // 原院长设备再访问院长接口 403，但 Token 保留。
      const adminOverviewAfterTransfer = await fetchAdminOverview(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(adminOverviewAfterTransfer.ok).toBe(false);
      if (!adminOverviewAfterTransfer.ok) {
        expect(adminOverviewAfterTransfer.status).toBe(403);
        expect(adminOverviewAfterTransfer.errorCode).toBe('auth.session_ended');
      }
      expect(await readClubSessionToken(admin.secrets)).not.toBeNull();
      expect((await readClubSyncStatus(admin.driver, admin.secrets)).hasToken).toBe(true);

      // 新院长 C 可访问院长总览；角色互换正确。
      const newAdminProfile = await readClubMemberProfile(memberC.device.driver);
      expect(newAdminProfile?.memberId).toBe(memberC.memberId);
      const overviewC = await fetchAdminOverview(memberC.device.driver, memberC.device.secrets, {
        fetchImpl: memberC.device.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(overviewC.ok).toBe(true);
      if (!overviewC.ok) {
        throw new Error('新院长总览失败');
      }
      const rowC = overviewC.data.members.find((row) => row.id === memberC.memberId);
      const rowA = overviewC.data.members.find((row) => row.id === adminId);
      expect(rowC?.role).toBe('admin');
      expect(rowA?.role).toBe('member');
    } finally {
      await env.close();
    }
  });
});
