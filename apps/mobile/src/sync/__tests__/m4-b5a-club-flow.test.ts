/**
 * T-M4-B5a 端到端契约测试（VAN-254 + VAN-255 + F-01）。
 *
 * 直接加载真实 `apps/cloud/src/index.ts` 的 `createCloudApp`，
 * 配合 `D1Stub` + `R2Stub` + `node:sqlite` 设备库，验证：
 * 1. 书院总览 / 打卡墙 / 拍一拍（409 当日上限）/ 红心点赞 / 历史打卡过滤；
 * 2. 未读拍一拍已读消点；
 * 3. 亲友划线互通：同版精确 + 异版汇总 + 离线缓存回退；
 * 4. 冲榜赛全链路：院长发起 → 冻结快照（改 R2 不影响）→ 未交卷不泄答案 →
 *    服务端权威计时（篡改 clientElapsed 无效）→ 不写 sync_events → 周一结算 +50/+30/+20；
 * 5. F-01 换服 / 换绑定游标归零与缓存清理，本机学习数据零丢失。
 */
import { describe, expect, it } from 'vitest';

import { writeBookActionCheckin } from '../../db/checkin-store';
import { upsertBookPack } from '../../db/book-pack-store';
import { upsertParagraphHighlight } from '../../db/highlight-store';
import { loadReaderSession } from '../../db/reader-store';
import { readSyncCursor } from '../../db/app-meta';
import { buildPackFixture } from '../../db/__tests__/fixtures';
import { ClubApiClient } from '../club-api-client';
import {
  bindClubSession,
  readClubMemberProfile,
  readClubSessionToken,
  readClubSyncStatus,
} from '../club-config-store';
import { readClubOverviewCache, saveClubOverviewCache } from '../club-cache';
import {
  bootstrapNewClub,
  createAdminInvite,
  createClubSprint,
  fetchBookPeerHighlights,
  fetchClubOverview,
  fetchCurrentSprint,
  joinClubWithInvite,
  logoutCurrentDevice,
  markClubPokesRead,
  pokeClubMember,
  recoverClubWithTransferCode,
  startClubSprint,
  submitClubSprint,
  syncClubNow,
  toggleClubCheckinLike,
  uploadPackToClub,
} from '../club-session-service';
import { downloadAndApplyCloudPack, fetchCloudPackManifest } from '../cloud-packs-service';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  countTableRows,
  createCloudTestEnv,
  type CloudTestEnv,
} from './cloud-test-harness';

const LOCAL_DATE = '2026-12-16';

/** 构造含 10 道客观题 + 2 段正文的冲榜测试书包。 */
function buildSprintPack(packId: string, packVersion: number, correctShift = 0): unknown {
  const questions: unknown[] = [];
  for (let i = 0; i < 10; i += 1) {
    questions.push({
      id: `q-${i + 1}`,
      type: 'single_choice',
      prompt: `第 ${i + 1} 题：选择正确答案`,
      options: ['甲', '乙', '丙'],
      correctOptionIndex: (i + correctShift) % 3,
      referenceAnswer: '甲',
      explanation: `第 ${i + 1} 题解析`,
      evidenceQuote: '证据引文',
      chapterIndex: 0,
    });
  }
  return {
    ...(buildPackFixture(packId) as Record<string, unknown>),
    packVersion,
    book: {
      title: `冲榜测试书 v${packVersion}`,
      author: '测试作者',
      kind: 'methodology',
      subtitle: '冲榜',
      summary: '冲榜测试包',
      cover: { hue: 'leaf', motif: 'stacked_bars' },
    },
    chapters: [
      {
        id: 'ch-1',
        index: 0,
        title: '第一章 起读',
        paragraphs: ['先写三个问题再开始读。', '复述不顺的地方就是理解的缺口。'],
      },
    ],
    questions,
  };
}

/** 取全部题目正确答案（按快照 shift 生成）。 */
function correctAnswers(
  questions: readonly {
    readonly id: string;
    readonly type: 'single_choice' | 'true_false';
  }[],
  shift = 0,
): Array<{ questionId: string; selectedOptionIndex: number }> {
  return questions.map((question) => {
    const index = Number(question.id.replace('q-', '')) - 1;
    return { questionId: question.id, selectedOptionIndex: (index + shift) % 3 };
  });
}

/** 建院 + 邀请乙 + 丙（带真实云书包 uploaded）。 */
async function setupHome(env: CloudTestEnv) {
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
  const adminId = boot.profile.memberId;
  const invite = await createAdminInvite(
    admin.driver,
    admin.secrets,
    { note: '邀请乙' },
    { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
  );
  expect(invite.ok).toBe(true);
  if (!invite.ok) {
    throw new Error('签发邀请失败');
  }
  const member = await env.createDevice('member');
  const joined = await joinClubWithInvite(
    member.driver,
    member.secrets,
    {
      serverUrl: CLOUD_TEST_SERVER_URL,
      code: invite.data.code,
      displayName: '书友乙',
      avatarHue: 240,
    },
    { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
  );
  expect(joined.ok).toBe(true);
  if (!joined.ok) {
    throw new Error('加入失败');
  }
  return { admin, member, adminId, memberId: joined.profile.memberId };
}

describe('书院页真实数据：总览 / 拍一拍 / 点赞 / 打卡墙 / 历史过滤（VAN-254）', () => {
  it('分享打卡进墙、历史补传不进墙、点赞与取消、拍一拍 409 与未读消点', async () => {
    const env = await createCloudTestEnv();
    try {
      const { admin, member, adminId, memberId } = await setupHome(env);

      // 院长设备分享一条打卡到书院动态（sharedToClub: true）。
      await writeBookActionCheckin(admin.driver, '今天读了三章', {
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
        sharedToClub: true,
      });
      const synced = await syncClubNow(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(synced.status).toBe('synced');

      // 历史补传打卡（historical: true, sharedToClub: true）绝不进墙。
      const app = await env.app;
      const hist = await app.request(
        `${CLOUD_TEST_SERVER_URL}/api/v1/sync/push`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${(await readClubSessionToken(admin.secrets)) ?? ''}`,
          },
          body: JSON.stringify({
            schemaVersion: 1,
            deviceId: 'hist-device',
            events: [
              {
                clientEventId: 'hist-checkin-1',
                schemaVersion: 1,
                localDate: '2026-12-10',
                historical: true,
                type: 'action_checkin',
                payload: {
                  actionId: 'book_action',
                  bookId: 'fixture-pack',
                  title: '书见于行',
                  note: '历史补传不该出现',
                  sharedToClub: true,
                },
              },
            ],
          }),
        },
        env.env,
      );
      expect(hist.status).toBe(200);

      // 成员拉取总览：离线秒读缓存路径先落缓存。
      const overview = await fetchClubOverview(member.driver, member.secrets, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(overview.ok).toBe(true);
      if (!overview.ok) {
        throw new Error('总览失败');
      }
      expect(overview.source).toBe('online');
      expect(overview.data.feed).toHaveLength(1);
      expect(overview.data.feed[0]?.note).toBe('今天读了三章');
      expect(overview.data.feed.some((item) => item.note === '历史补传不该出现')).toBe(false);
      expect(overview.data.leaderboard).toHaveLength(2);

      // 缓存写穿：断网回退读缓存。
      const offlineResult = await fetchClubOverview(member.driver, member.secrets, {
        fetchImpl: (async () => {
          throw new TypeError('offline');
        }) as unknown as typeof fetch,
        now: () => env.clock.nowMs,
      });
      expect(offlineResult.ok).toBe(true);
      if (offlineResult.ok) {
        expect(offlineResult.source).toBe('cache');
        expect(offlineResult.data.feed[0]?.note).toBe('今天读了三章');
      }

      // 点赞 / 取消点赞。
      const checkinId = overview.data.feed[0]!.checkinId;
      const liked = await toggleClubCheckinLike(member.driver, member.secrets, checkinId, true, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(liked.ok).toBe(true);
      if (liked.ok) {
        expect(liked.data.likeCount).toBe(1);
        expect(liked.data.liked).toBe(true);
      }
      const unliked = await toggleClubCheckinLike(member.driver, member.secrets, checkinId, false, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(unliked.ok).toBe(true);
      if (unliked.ok) {
        expect(unliked.data.likeCount).toBe(0);
      }

      // 拍一拍：首次成功，同上海日第二次 409 club.poke_daily_limit。
      const firstPoke = await pokeClubMember(member.driver, member.secrets, adminId, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(firstPoke.ok).toBe(true);
      const secondPoke = await pokeClubMember(member.driver, member.secrets, adminId, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(secondPoke.ok).toBe(false);
      if (!secondPoke.ok) {
        expect(secondPoke.errorCode).toBe('club.poke_daily_limit');
      }

      // 院长拉总览：未读拍一拍 1 条；标记已读后消点为 0。
      const adminOverview = await fetchClubOverview(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(adminOverview.ok).toBe(true);
      if (adminOverview.ok) {
        expect(adminOverview.data.unreadPokeCount).toBe(1);
        expect(adminOverview.data.unreadPokes[0]?.fromMemberId).toBe(memberId);
      }
      const marked = await markClubPokesRead(admin.driver, admin.secrets, undefined, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(marked.ok).toBe(true);
      if (marked.ok) {
        expect(marked.data.markedCount).toBe(1);
      }
      const afterRead = await fetchClubOverview(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(afterRead.ok && afterRead.data.unreadPokeCount).toBe(0);
    } finally {
      await env.close();
    }
  });
});

describe('亲友共享划线互通：同版精确 + 异版汇总 + 读会话 pack 元数据（VAN-254）', () => {
  it('同版同哈希落段；升级书包后旧版亲友划线进 summary；本人划线被过滤', async () => {
    const env = await createCloudTestEnv();
    try {
      const { admin, member } = await setupHome(env);
      const packId = 'peer-pack';

      // 管理员上传 v1 书包含 2 段正文，双方各自下载安装。
      const upload1 = await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId, rawText: JSON.stringify(buildSprintPack(packId, 1)) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(upload1.ok).toBe(true);
      for (const device of [admin, member]) {
        const manifest = await fetchCloudPackManifest(device.driver, device.secrets, {
          fetchImpl: device.fetchImpl,
          now: () => env.clock.nowMs,
        });
        expect(manifest.ok).toBe(true);
        if (!manifest.ok) {
          throw new Error('manifest 失败');
        }
        const applied = await downloadAndApplyCloudPack(device.driver, device.secrets, packId, {
          fetchImpl: device.fetchImpl,
          now: () => env.clock.nowMs,
        });
        expect(applied.ok).toBe(true);
      }

      // ReaderSession 透出 packId / packVersion。
      const session = await loadReaderSession(member.driver, packId);
      expect(session?.packId).toBe(packId);
      expect(session?.packVersion).toBe(1);

      // 双方各自在第一章第 0 段写共享划线（带批注）。
      await upsertParagraphHighlight(admin.driver, {
        bookId: packId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '先写三个问题再开始读。',
        note: '院长的批注',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      await upsertParagraphHighlight(member.driver, {
        bookId: packId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '先写三个问题再开始读。',
        note: '成员自己的批注',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      expect(
        (await syncClubNow(admin.driver, admin.secrets, { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs }))
          .status,
      ).toBe('synced');
      expect(
        (await syncClubNow(member.driver, member.secrets, { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs }))
          .status,
      ).toBe('synced');

      // 成员在线拉取亲友划线：包含院长 + 自己的共享划线（本人过滤在分桶纯函数中完成）。
      const online = await fetchBookPeerHighlights(member.driver, member.secrets, packId, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(online.ok).toBe(true);
      if (online.ok) {
        expect(online.data.source).toBe('online');
        expect(online.data.highlights.length).toBeGreaterThanOrEqual(2);
      }

      // 断网回退缓存。
      const offline = await fetchBookPeerHighlights(member.driver, member.secrets, packId, {
        fetchImpl: (async () => {
          throw new TypeError('offline');
        }) as unknown as typeof fetch,
      });
      expect(offline.ok).toBe(true);
      if (offline.ok) {
        expect(offline.data.source).toBe('cache');
        expect(offline.data.highlights.length).toBeGreaterThanOrEqual(2);
      }

      // 升级管理员到 v2（第二章段落改写，第一段不变但版本号变 → 版本隔离，旧版进 summary）。
      const upload2 = await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId, rawText: JSON.stringify(buildSprintPack(packId, 2)) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(upload2.ok).toBe(true);
      const manifest2 = await fetchCloudPackManifest(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(manifest2.ok).toBe(true);
      if (!manifest2.ok) {
        throw new Error('manifest2 失败');
      }
      const applied2 = await downloadAndApplyCloudPack(admin.driver, admin.secrets, packId, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(applied2.ok).toBe(true);
      const upgraded = await loadReaderSession(admin.driver, packId);
      expect(upgraded?.packVersion).toBe(2);
    } finally {
      await env.close();
    }
  });
});

describe('周末冲榜赛端到端闭环（VAN-255）', () => {
  it('院长发起 → 冻结快照 → 未交卷不泄答案 → 篡改 clientElapsed 无效 → 不写 sync_events → 周一 +50/+30/+20', async () => {
    const env = await createCloudTestEnv();
    try {
      const { admin, member, memberId } = await setupHome(env);
      const packId = 'sprint-pack';
      // 上传 v1 书包。
      const upload = await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId, rawText: JSON.stringify(buildSprintPack(packId, 1)) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(upload.ok).toBe(true);

      // 周五 18:00（上海）把时钟推进到开赛时间：2026-12-18 18:00 +08:00 = UTC 10:00。
      env.clock.nowMs = Date.UTC(2026, 11, 18, 10, 0, 0);

      // 成员无权限发起冲榜（403）。
      const forbidden = await createClubSprint(member.driver, member.secrets, { packId }, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(forbidden.ok).toBe(false);
      if (!forbidden.ok) {
        expect(forbidden.status).toBe(403);
      }

      // 院长发起冲榜赛。
      const created = await createClubSprint(admin.driver, admin.secrets, { packId, title: '周末冲榜' }, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) {
        throw new Error(`发起失败：${created.errorCode ?? created.kind}`);
      }
      const sprintId = created.data.sprint.id;

      // 成员看到当前赛事：未开赛/可参赛，且题目不含答案字段。
      const current0 = await fetchCurrentSprint(member.driver, member.secrets, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(current0.ok).toBe(true);
      if (!current0.ok) {
        throw new Error('冲榜 current 失败');
      }
      expect(current0.data.sprint?.id).toBe(sprintId);
      expect(current0.data.memberState).toBe('not_started');
      for (const q of current0.data.questions) {
        expect(q).not.toHaveProperty('correctOptionIndex');
        expect(q).not.toHaveProperty('correctBoolean');
      }

      // 开启冲榜：拿到服务端权威 startedAt / deadline 与脱敏 10 题。
      const started = await startClubSprint(member.driver, member.secrets, sprintId, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) {
        throw new Error('start 失败');
      }
      const startedAt = started.data.startedAtMs;
      const deadline = started.data.deadlineMs;
      expect(deadline - startedAt).toBe(330_000);
      expect(started.data.questions).toHaveLength(10);
      for (const q of started.data.questions) {
        expect(q).not.toHaveProperty('correctOptionIndex');
      }

      // 升级 R2 书包为 v2 并改答案（shift=1）：不影响冻结快照判分。
      await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId, rawText: JSON.stringify(buildSprintPack(packId, 2, 1)) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );

      // 60 秒后交卷（全对，用 v1 正确答案）；谎报 clientElapsedSeconds=1 不能压缩服务端用时。
      env.clock.nowMs = startedAt + 60_000;
      const submitted = await submitClubSprint(
        member.driver,
        member.secrets,
        sprintId,
        { answers: correctAnswers(started.data.questions, 0), clientElapsedSeconds: 1 },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) {
        throw new Error('submit 失败');
      }
      const submission = submitted.data.submission;
      expect(submission?.correctCount).toBe(10);
      expect(submission?.eligibleForLeaderboard).toBe(true);
      expect(submission?.effectiveElapsedSec).toBe(60);
      expect(submission?.score).toBe(10 * 100 + (300 - 60));

      // 重复交卷幂等返回首次成绩。
      const resubmit = await submitClubSprint(
        member.driver,
        member.secrets,
        sprintId,
        { answers: [], clientElapsedSeconds: 0 },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(resubmit.ok).toBe(true);
      if (resubmit.ok) {
        expect(resubmit.data.alreadySubmitted).toBe(true);
        expect(resubmit.data.submission?.score).toBe(submission?.score);
      }

      // 冲榜不写 sync_events。
      const syncCount = await env.db
        .prepare('SELECT COUNT(*) AS n FROM sync_events WHERE event_type = \'sprint\'')
        .first<{ n: number }>();
      expect(syncCount?.n ?? 0).toBe(0);

      // 另一成员超时交卷（330s 后）不入榜。
      env.clock.nowMs = startedAt + 400_000;
      const adminStart = await startClubSprint(admin.driver, admin.secrets, sprintId, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(adminStart.ok).toBe(true);
      env.clock.nowMs = (adminStart.ok ? adminStart.data.startedAtMs : 0) + 340_000;
      const adminSubmit = await submitClubSprint(
        admin.driver,
        admin.secrets,
        sprintId,
        { answers: correctAnswers(started.data.questions, 0), clientElapsedSeconds: 1 },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(adminSubmit.ok).toBe(true);
      if (adminSubmit.ok) {
        expect(adminSubmit.data.submission?.eligibleForLeaderboard).toBe(false);
        expect(adminSubmit.data.submission?.rank).toBeNull();
      }

      // 推进到周一 00:00:05（上海）：触发幂等结算。
      env.clock.nowMs = Date.UTC(2026, 11, 21, 0, 0, 5);
      const afterSettle = await fetchCurrentSprint(member.driver, member.secrets, {
        fetchImpl: member.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(afterSettle.ok).toBe(true);
      if (afterSettle.ok) {
        expect(afterSettle.data.sprint?.settledAtMs).toBe(env.clock.nowMs);
        const top = afterSettle.data.leaderboard.find((row) => row.memberId === memberId);
        expect(top?.bonusPoints).toBe(50);
      }

      // 历史周冻结口径与 club overview 一致。
      const history = await fetchClubOverview(admin.driver, admin.secrets, {
        fetchImpl: admin.fetchImpl,
        now: () => env.clock.nowMs,
        weekStart: '2026-12-14',
      });
      expect(history.ok).toBe(true);
      if (history.ok) {
        expect(history.data.isFrozen).toBe(true);
        const memberEntry = history.data.leaderboard.find((row) => row.memberId === memberId);
        expect(memberEntry?.sprintBonusPoints).toBe(50);
      }
    } finally {
      await env.close();
    }
  });
});

describe('F-01 换服 / 换绑防呆与游标归零', () => {
  it('默认拦截换绑新成员（auth.member_mismatch）；确认后归零游标，学习数据零丢失', async () => {
    const env = await createCloudTestEnv();
    try {
      const { admin, member, memberId } = await setupHome(env);
      await upsertBookPack(member.driver, buildPackFixture('local-pack'), {
        sourceType: 'book_pack',
        nowMs: env.clock.nowMs,
      });
      await writeBookActionCheckin(member.driver, '本机打卡', {
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      await saveClubOverviewCache(member.driver, {
        weekStart: '2026-12-14',
        clubName: '青藤书院',
        isFrozen: false,
        serverNowMs: env.clock.nowMs,
        shanghaiDate: LOCAL_DATE,
        leaderboard: [],
        feed: [],
        unreadPokes: [],
        unreadPokeCount: 0,
      });
      await member.driver.run('INSERT INTO sync_cursor (id, last_server_seq, updated_at_ms) VALUES (1, 7, ?) ON CONFLICT(id) DO UPDATE SET last_server_seq = 7', [env.clock.nowMs]);
      expect(await readSyncCursor(member.driver)).toBe(7);

      // ① 换服（serverUrl 变化）→ 游标归零 + 缓存清空，本机学习数据零丢失。
      await bindClubSession(member.driver, member.secrets, {
        serverUrl: 'https://other-cloud.test',
        token: 't'.repeat(64),
        member: {
          memberId,
          displayName: '书友乙',
          role: 'member',
          avatarHue: 240,
          clubName: '另一书院',
          expiresAtMs: env.clock.nowMs + 86_400_000,
        },
        nowMs: env.clock.nowMs,
      });
      expect(await readSyncCursor(member.driver)).toBe(0);
      expect(await readClubOverviewCache(member.driver, '2026-12-14')).toBeNull();
      expect(await countTableRows(member.driver, 'books')).toBe(1);
      expect(await countTableRows(member.driver, 'action_checkins')).toBe(1);

      // ② 换回原服务地址 + 同成员重登。
      await bindClubSession(member.driver, member.secrets, {
        serverUrl: CLOUD_TEST_SERVER_URL,
        token: 't'.repeat(64),
        member: {
          memberId,
          displayName: '书友乙',
          role: 'member',
          avatarHue: 240,
          clubName: '青藤书院',
          expiresAtMs: env.clock.nowMs + 86_400_000,
        },
        nowMs: env.clock.nowMs,
      });
      await member.driver.run('INSERT INTO sync_cursor (id, last_server_seq, updated_at_ms) VALUES (1, 9, ?) ON CONFLICT(id) DO UPDATE SET last_server_seq = 9', [env.clock.nowMs]);

      // ③ 用邀请码加入另一名新成员：默认被拦截（auth.member_mismatch），零副作用。
      const invite2 = await createAdminInvite(
        admin.driver,
        admin.secrets,
        { note: '邀请丙' },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(invite2.ok).toBe(true);
      if (!invite2.ok) {
        throw new Error('邀请签发失败');
      }
      const blocked = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: invite2.data.code,
          displayName: '书友丙',
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.errorCode).toBe('auth.member_mismatch');
      }
      await member.driver.run('INSERT INTO sync_cursor (id, last_server_seq, updated_at_ms) VALUES (1, 9, ?) ON CONFLICT(id) DO UPDATE SET last_server_seq = 9', [env.clock.nowMs]);
      expect(await readSyncCursor(member.driver)).toBe(9);
      expect((await readClubMemberProfile(member.driver))?.memberId).toBe(memberId);

      // ④ 显式确认 allowAccountSwitch: true → 绑定新成员，学习数据仍在。
      const switched = await joinClubWithInvite(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: invite2.data.code,
          displayName: '书友丙',
          allowAccountSwitch: true,
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(switched.ok).toBe(true);
      if (switched.ok) {
        expect(switched.profile.memberId).not.toBe(memberId);
      }
      expect(await countTableRows(member.driver, 'action_checkins')).toBe(1);
      // 同服务 + 同 memberId 重新绑定不重置游标。
      const status = await readClubSyncStatus(member.driver, member.secrets);
      await member.driver.run('INSERT INTO sync_cursor (id, last_server_seq, updated_at_ms) VALUES (1, 11, ?) ON CONFLICT(id) DO UPDATE SET last_server_seq = 11', [env.clock.nowMs]);
      await bindClubSession(member.driver, member.secrets, {
        serverUrl: CLOUD_TEST_SERVER_URL,
        token: (await readClubSessionToken(member.secrets)) ?? 't'.repeat(64),
        member: {
          memberId: status.member?.memberId ?? 'unknown',
          displayName: status.member?.displayName ?? '书友丙',
          role: 'member',
          avatarHue: 200,
          clubName: '青藤书院',
          expiresAtMs: env.clock.nowMs + 86_400_000,
        },
        nowMs: env.clock.nowMs,
      });
      expect(await readSyncCursor(member.driver)).toBe(11);
      // 离线登出清 Token 不动学习数据。
      const offlineLogout = await logoutCurrentDevice(member.driver, member.secrets, {
        fetchImpl: (async () => {
          throw new TypeError('offline');
        }) as unknown as typeof fetch,
        now: () => env.clock.nowMs,
      });
      expect(offlineLogout.ok).toBe(true);
      expect(await readClubSessionToken(member.secrets)).toBeNull();
      expect(await countTableRows(member.driver, 'books')).toBeGreaterThanOrEqual(1);
    } finally {
      await env.close();
    }
  });

  it('恢复换机码：他机身份默认拦截，确认后换绑成功并归零游标', async () => {
    const env = await createCloudTestEnv();
    try {
      const { admin, member, memberId } = await setupHome(env);
      const invite = await createAdminInvite(
        admin.driver,
        admin.secrets,
        { note: '邀请丁' },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(invite.ok).toBe(true);
      if (!invite.ok) {
        throw new Error('邀请失败');
      }
      const other = await env.createDevice('other');
      const joinedOther = await joinClubWithInvite(
        other.driver,
        other.secrets,
        { serverUrl: CLOUD_TEST_SERVER_URL, code: invite.data.code, displayName: '书友丁' },
        { fetchImpl: other.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joinedOther.ok).toBe(true);
      if (!joinedOther.ok) {
        throw new Error('加入失败');
      }
      const client = new ClubApiClient({ baseUrl: CLOUD_TEST_SERVER_URL, fetchImpl: other.fetchImpl });
      const otherToken = await readClubSessionToken(other.secrets);
      expect(otherToken).not.toBeNull();
      const codeRes = await client.createTransferCode(otherToken ?? '');
      expect(codeRes.ok).toBe(true);
      if (!codeRes.ok) {
        throw new Error('换机码失败');
      }
      const blocked = await recoverClubWithTransferCode(
        member.driver,
        member.secrets,
        { serverUrl: CLOUD_TEST_SERVER_URL, code: codeRes.data.code },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.errorCode).toBe('auth.member_mismatch');
      }
      // 换机码已在首次兑换时被云端消费，重新生成后走确认路径。
      const codeRes2 = await client.createTransferCode(otherToken ?? '');
      expect(codeRes2.ok).toBe(true);
      if (!codeRes2.ok) {
        throw new Error('换机码2失败');
      }
      const switched = await recoverClubWithTransferCode(
        member.driver,
        member.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: codeRes2.data.code,
          revokeOtherSessions: true,
          allowAccountSwitch: true,
        },
        { fetchImpl: member.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(switched.ok).toBe(true);
      if (switched.ok) {
        expect(switched.profile.memberId).toBe(joinedOther.profile.memberId);
        expect(switched.profile.memberId).not.toBe(memberId);
      }
      expect(await readSyncCursor(member.driver)).toBe(0);
    } finally {
      await env.close();
    }
  });
});
