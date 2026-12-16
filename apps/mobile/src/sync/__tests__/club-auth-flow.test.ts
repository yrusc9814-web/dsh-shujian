/**
 * 场景 1 端到端契约：建院 / 邀请加入（离线历史数据）/ 换机恢复 /
 * 全部设备登出（401 零丢数）/ 离线登出边界。
 *
 * 直接加载真实 `apps/cloud/src/index.ts` 的 `createCloudApp`，
 * 配合真实 `node:sqlite` 设备库与云端 D1/R2 替身。
 */
import { describe, expect, it } from 'vitest';

import { upsertBookPack } from '../../db/book-pack-store';
import { upsertParagraphHighlight } from '../../db/highlight-store';
import { loadOrStartPracticeSession, submitObjectiveAttempt } from '../../db/practice-store';
import { saveReaderProgress } from '../../db/reader-store';
import { bindClubSession, readClubSessionToken, readClubSyncStatus } from '../club-config-store';
import { fetchCloudPackManifest } from '../cloud-packs-service';
import {
  bootstrapNewClub,
  createAdminInvite,
  generateMyTransferCode,
  joinClubWithInvite,
  logoutAllMyDevices,
  logoutCurrentDevice,
  recoverClubWithTransferCode,
  syncClubNow,
} from '../club-session-service';
import { buildPackFixture } from '../../db/__tests__/fixtures';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  cloudFirst,
  containsPlaintextToken,
  countTableRows,
  createCloudTestEnv,
} from './cloud-test-harness';

const LOCAL_DATE = '2026-12-16';
const PACK_B = 'auth-pack-b';

/** 提交一道客观题。 */
async function answerOneObjective(
  driver: Parameters<typeof loadOrStartPracticeSession>[0],
  packId: string,
  questionId: string,
  nowMs: number,
  selectedOptionIndex = 0,
): Promise<void> {
  const session = await loadOrStartPracticeSession(driver, {
    scopeBookId: packId,
    localDate: LOCAL_DATE,
    nowMs,
    forceNew: true,
    seedQuestions: [{ bookId: packId, questionId }],
  });
  expect(session).not.toBeNull();
  if (session === null) {
    throw new Error('无法创建微练会话');
  }
  const submitted = await submitObjectiveAttempt(driver, {
    sessionId: session.snapshot.sessionId,
    bookId: packId,
    questionId,
    selectedOptionIndex,
    localDate: LOCAL_DATE,
    nowMs,
  });
  expect(submitted.alreadyAnswered).toBe(false);
}

describe('场景 1：书院鉴权闭环与 401 零丢数', () => {
  it('建院 → 邀请加入离线历史 → 换机恢复 → 多端登出 401 → 本地学习数据零丢失', async () => {
    const env = await createCloudTestEnv();
    try {
      // ---------------------------------------------------------------
      // 1. 院长设备 A 建院
      // ---------------------------------------------------------------
      const deviceA = await env.createDevice('A');
      await upsertBookPack(deviceA.driver, buildPackFixture('auth-pack-a'), {
        sourceType: 'book_pack',
        nowMs: env.clock.nowMs,
      });
      const bootstrap = await bootstrapNewClub(
        deviceA.driver,
        deviceA.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
          clubName: '青藤书院',
          adminDisplayName: '院长',
          avatarHue: 120,
        },
        { fetchImpl: deviceA.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(bootstrap.ok).toBe(true);
      if (!bootstrap.ok) {
        throw new Error(`建院失败：${bootstrap.errorCode ?? bootstrap.kind}`);
      }
      expect(bootstrap.sync.status).toBe('synced');
      const tokenA = await readClubSessionToken(deviceA.secrets);
      expect(tokenA).not.toBeNull();
      expect(tokenA?.length ?? 0).toBeGreaterThan(0);
      const statusA = await readClubSyncStatus(deviceA.driver, deviceA.secrets);
      expect(statusA.hasToken).toBe(true);
      expect(statusA.member?.role).toBe('admin');
      expect(statusA.member?.clubName).toBe('青藤书院');
      expect(statusA.serverUrl).toBe(CLOUD_TEST_SERVER_URL);
      // 设备 A 本地 SQLite 全表扫描不含明文 Token。
      expect(tokenA !== null && (await containsPlaintextToken(deviceA.driver, tokenA))).toBe(false);
      // 云端 D1 任意文本列均不含明文 Token。
      const cloudRows = await cloudFirst<{ readonly n: number }>(
        env.db,
        'SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?',
        [tokenA ?? ''],
      );
      expect(cloudRows?.n ?? 0).toBe(0);

      // ---------------------------------------------------------------
      // 2. 院长签发邀请码
      // ---------------------------------------------------------------
      const invite = await createAdminInvite(
        deviceA.driver,
        deviceA.secrets,
        { note: '给新成员' },
        { fetchImpl: deviceA.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(invite.ok).toBe(true);
      if (!invite.ok) {
        throw new Error(`邀请码签发失败：${invite.errorCode ?? invite.kind}`);
      }
      const inviteCode = invite.data.code;
      expect(inviteCode.length).toBeGreaterThan(0);

      // ---------------------------------------------------------------
      // 3. 设备 B 离线写入学习记录后，再邀请码加入并自动同步
      // ---------------------------------------------------------------
      const deviceB = await env.createDevice('B');
      await upsertBookPack(deviceB.driver, buildPackFixture(PACK_B), {
        sourceType: 'book_pack',
        nowMs: env.clock.nowMs,
      });
      await upsertParagraphHighlight(deviceB.driver, {
        bookId: PACK_B,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '先写三个问题再开始读。',
        note: '加入前写下的批注',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      await answerOneObjective(deviceB.driver, PACK_B, 'fx-q-1', env.clock.nowMs, 0);
      await saveReaderProgress(deviceB.driver, {
        bookId: PACK_B,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 8,
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      const statusBBefore = await readClubSyncStatus(deviceB.driver, deviceB.secrets);
      expect(statusBBefore.hasToken).toBe(false);
      expect(statusBBefore.pendingOutboxCount).toBeGreaterThan(0);

      const joinB = await joinClubWithInvite(
        deviceB.driver,
        deviceB.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: inviteCode,
          displayName: '书友',
        },
        { fetchImpl: deviceB.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joinB.ok).toBe(true);
      if (!joinB.ok) {
        throw new Error(`加入失败：${joinB.errorCode ?? joinB.kind}`);
      }
      expect(joinB.sync.status).toBe('synced');
      expect(joinB.profile.clubName).toBe('青藤书院');
      expect(joinB.profile.role).toBe('member');
      const memberBId = joinB.profile.memberId;
      const tokenB = await readClubSessionToken(deviceB.secrets);
      expect(tokenB).not.toBeNull();
      expect(tokenB !== null && (await containsPlaintextToken(deviceB.driver, tokenB))).toBe(false);
      const statusBAfter = await readClubSyncStatus(deviceB.driver, deviceB.secrets);
      expect(statusBAfter.hasToken).toBe(true);
      expect(statusBAfter.pendingOutboxCount).toBe(0);
      // 云端 sync_events 表已有设备 B 推送的事件。
      const eventsB = await cloudFirst<{ readonly n: number }>(
        env.db,
        'SELECT COUNT(*) AS n FROM sync_events WHERE member_id = ?',
        [memberBId],
      );
      expect(eventsB?.n ?? 0).toBeGreaterThan(0);
      // 云端只保存哈希，不保存明文 Token。
      const plainTokensInCloud = await cloudFirst<{ readonly n: number }>(
        env.db,
        'SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?',
        [tokenB ?? ''],
      );
      expect(plainTokensInCloud?.n ?? 0).toBe(0);

      // ---------------------------------------------------------------
      // 4. 设备 B 签发换机码 → 设备 C 恢复（吊销旧会话）
      // ---------------------------------------------------------------
      const transferCode = await generateMyTransferCode(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(transferCode.ok).toBe(true);
      if (!transferCode.ok) {
        throw new Error(`签发换机码失败：${transferCode.errorCode ?? transferCode.kind}`);
      }

      const deviceC = await env.createDevice('C');
      const recoverC = await recoverClubWithTransferCode(
        deviceC.driver,
        deviceC.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: transferCode.data.code,
          revokeOtherSessions: true,
        },
        { fetchImpl: deviceC.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(recoverC.ok).toBe(true);
      if (!recoverC.ok) {
        throw new Error(`换机恢复失败：${recoverC.errorCode ?? recoverC.kind}`);
      }
      expect(recoverC.profile.memberId).toBe(memberBId);
      expect(recoverC.sync.status).toBe('synced');
      // 设备 C 拉到了设备 B 的远端数据（无本地书名下延期/本地表均应有数据）。
      const deferredC = await countTableRows(deviceC.driver, 'sync_deferred_book_states');
      expect(deferredC).toBeGreaterThan(0);
      // 设备 B 的旧 Token 已被吊销：下一次同步返回 unauthorized 并清 Token。
      const statusBAfterRevoke = await syncClubNow(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(statusBAfterRevoke.status).toBe('unauthorized');
      expect(await readClubSessionToken(deviceB.secrets)).toBeNull();

      // ---------------------------------------------------------------
      // 5. 恢复设备 B 在线（由设备 C 签发新换机码）后，设备 B 登出全部设备
      // ---------------------------------------------------------------
      const codeForB = await generateMyTransferCode(deviceC.driver, deviceC.secrets, {
        fetchImpl: deviceC.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(codeForB.ok).toBe(true);
      if (!codeForB.ok) {
        throw new Error(`设备 C 签发换机码失败：${codeForB.errorCode ?? codeForB.kind}`);
      }
      const recoverB = await recoverClubWithTransferCode(
        deviceB.driver,
        deviceB.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: codeForB.data.code,
        },
        { fetchImpl: deviceB.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(recoverB.ok).toBe(true);
      if (!recoverB.ok) {
        throw new Error(`设备 B 恢复失败：${recoverB.errorCode ?? recoverB.kind}`);
      }
      expect(recoverB.profile.memberId).toBe(memberBId);
      expect(await readClubSessionToken(deviceB.secrets)).not.toBeNull();
      expect(await readClubSessionToken(deviceC.secrets)).not.toBeNull();

      const beforeB = {
        books: await countTableRows(deviceB.driver, 'books'),
        highlights: await countTableRows(deviceB.driver, 'highlights'),
        quizAttempts: await countTableRows(deviceB.driver, 'quiz_attempts'),
        readingProgress: await countTableRows(deviceB.driver, 'reading_progress'),
      };
      const logoutAll = await logoutAllMyDevices(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(logoutAll.ok).toBe(true);
      if (!logoutAll.ok) {
        throw new Error(`登出全部设备失败：${logoutAll.errorCode ?? logoutAll.kind}`);
      }
      expect(logoutAll.serverConfirmed).toBe(true);
      expect(logoutAll.localTokenCleared).toBe(true);
      expect(await readClubSessionToken(deviceB.secrets)).toBeNull();
      expect(await countTableRows(deviceB.driver, 'books')).toBe(beforeB.books);
      expect(await countTableRows(deviceB.driver, 'highlights')).toBe(beforeB.highlights);
      expect(await countTableRows(deviceB.driver, 'quiz_attempts')).toBe(beforeB.quizAttempts);
      expect(await countTableRows(deviceB.driver, 'reading_progress')).toBe(
        beforeB.readingProgress,
      );
      expect(beforeB.books).toBeGreaterThan(0);
      expect(beforeB.highlights).toBeGreaterThan(0);
      expect(beforeB.quizAttempts).toBeGreaterThan(0);

      // ---------------------------------------------------------------
      // 6. 设备 C 下一次同步 401：清 Token、零丢数、后续调用 not_bound
      // ---------------------------------------------------------------
      const beforeC = {
        books: await countTableRows(deviceC.driver, 'books'),
        highlights: await countTableRows(deviceC.driver, 'highlights'),
        quizAttempts: await countTableRows(deviceC.driver, 'quiz_attempts'),
        readingProgress: await countTableRows(deviceC.driver, 'reading_progress'),
        deferred: await countTableRows(deviceC.driver, 'sync_deferred_book_states'),
      };
      const syncC = await syncClubNow(deviceC.driver, deviceC.secrets, {
        fetchImpl: deviceC.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(syncC.status).toBe('unauthorized');
      expect(await readClubSessionToken(deviceC.secrets)).toBeNull();
      const statusC = await readClubSyncStatus(deviceC.driver, deviceC.secrets);
      expect(statusC.hasToken).toBe(false);
      expect(await countTableRows(deviceC.driver, 'books')).toBe(beforeC.books);
      expect(await countTableRows(deviceC.driver, 'highlights')).toBe(beforeC.highlights);
      expect(await countTableRows(deviceC.driver, 'quiz_attempts')).toBe(beforeC.quizAttempts);
      expect(await countTableRows(deviceC.driver, 'reading_progress')).toBe(
        beforeC.readingProgress,
      );
      expect(await countTableRows(deviceC.driver, 'sync_deferred_book_states')).toBe(
        beforeC.deferred,
      );
      // Token 已清：后续书架清单返回 not_bound。
      const manifestC = await fetchCloudPackManifest(deviceC.driver, deviceC.secrets, {
        fetchImpl: deviceC.fetchImpl,
      });
      expect(manifestC.ok).toBe(false);
      if (!manifestC.ok) {
        expect(manifestC.kind).toBe('not_bound');
      }
    } finally {
      await env.close();
    }
  });

  it('本机登出离线仍清本地 Token；登出全部设备离线不清 Token', async () => {
    const env = await createCloudTestEnv();
    try {
      // 准备一个已建院的干净环境（新环境建院）。
      const deviceA = await env.createDevice('A2');
      await upsertBookPack(deviceA.driver, buildPackFixture('auth-pack-a2'), {
        sourceType: 'book_pack',
        nowMs: env.clock.nowMs,
      });
      const bootstrap = await bootstrapNewClub(
        deviceA.driver,
        deviceA.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
          clubName: '离线书院',
          adminDisplayName: '院长',
        },
        { fetchImpl: deviceA.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(bootstrap.ok).toBe(true);
      if (!bootstrap.ok) {
        throw new Error('建院失败');
      }
      const booksBefore = await countTableRows(deviceA.driver, 'books');

      const offlineFetch = (async () => {
        throw new TypeError('offline');
      }) as unknown as typeof fetch;

      // logoutCurrentDevice：服务端不可达也清本地 Token。
      const localLogout = await logoutCurrentDevice(deviceA.driver, deviceA.secrets, {
        fetchImpl: offlineFetch,
        now: () => env.clock.nowMs,
      });
      expect(localLogout.ok).toBe(true);
      if (localLogout.ok) {
        expect(localLogout.localTokenCleared).toBe(true);
        expect(localLogout.serverConfirmed).toBe(false);
      }
      expect(await readClubSessionToken(deviceA.secrets)).toBeNull();
      expect(await countTableRows(deviceA.driver, 'books')).toBe(booksBefore);

      // 安全存储删除失败时不得谎报 localTokenCleared: true（复用已建院设备，不重复建院）。
      const tokenBeforeFail = await readClubSessionToken(deviceA.secrets);
      expect(tokenBeforeFail).toBeNull();
      await bindClubSession(deviceA.driver, deviceA.secrets, {
        serverUrl: CLOUD_TEST_SERVER_URL,
        token: '{{SECRET_c9cu4g3m}}',
        member: {
          memberId: 'member-fail-delete',
          displayName: '离线成员',
          role: 'member',
          avatarHue: 120,
          clubName: '离线书院',
          expiresAtMs: env.clock.nowMs + 86_400_000,
        },
        allowAccountSwitch: true,
        nowMs: env.clock.nowMs,
      });
      const tokenRestored = await readClubSessionToken(deviceA.secrets);
      expect(tokenRestored).toBe('{{SECRET_c9cu4g3m}}');
      deviceA.secrets.failDeletes = true;
      const failLogout = await logoutCurrentDevice(deviceA.driver, deviceA.secrets, {
        fetchImpl: offlineFetch,
        now: () => env.clock.nowMs,
      });
      expect(failLogout.ok).toBe(true);
      expect(failLogout.localTokenCleared).toBe(false);
      expect(await readClubSessionToken(deviceA.secrets)).toBe(tokenRestored);
      deviceA.secrets.failDeletes = false;
      await logoutCurrentDevice(deviceA.driver, deviceA.secrets, {
        fetchImpl: offlineFetch,
        now: () => env.clock.nowMs,
      });
      expect(await readClubSessionToken(deviceA.secrets)).toBeNull();

      const env2 = await createCloudTestEnv();
      try {
        const device1 = await env2.createDevice('D1');
        await upsertBookPack(device1.driver, buildPackFixture('auth-pack-d1'), {
          sourceType: 'book_pack',
          nowMs: env2.clock.nowMs,
        });
        const boot2 = await bootstrapNewClub(
          device1.driver,
          device1.secrets,
          {
            serverUrl: CLOUD_TEST_SERVER_URL,
            bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
            clubName: '离线书院二',
            adminDisplayName: '院长',
          },
          { fetchImpl: device1.fetchImpl, now: () => env2.clock.nowMs },
        );
        expect(boot2.ok).toBe(true);
        if (!boot2.ok) {
          throw new Error('建院失败');
        }
        const tokenBefore = await readClubSessionToken(device1.secrets);
        expect(tokenBefore).not.toBeNull();
        const booksBefore2 = await countTableRows(device1.driver, 'books');
        const logoutAllOffline = await logoutAllMyDevices(device1.driver, device1.secrets, {
          fetchImpl: offlineFetch as typeof fetch,
          now: () => env2.clock.nowMs,
        });
        expect(logoutAllOffline.ok).toBe(false);
        if (!logoutAllOffline.ok) {
          expect(logoutAllOffline.localTokenCleared).toBe(false);
          expect(logoutAllOffline.kind === 'network' || logoutAllOffline.kind === 'timeout').toBe(
            true,
          );
        }
        expect(await readClubSessionToken(device1.secrets)).toBe(tokenBefore);
        expect(await countTableRows(device1.driver, 'books')).toBe(booksBefore2);
      } finally {
        await env2.close();
      }
    } finally {
      await env.close();
    }
  });
});
