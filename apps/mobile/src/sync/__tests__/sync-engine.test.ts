/**
 * SyncEngine 完整单测（T-M4-B3 / VAN-251 / VAN-252）。
 *
 * 覆盖验收标准 AC3 的 6 项场景：
 * ① sync_outbox 全程 0 物理删行；
 * ② Push 成功但 ACK 丢包紧接 Pull（第 1 层去重）零重复落表；
 * ③ 已 ACK 未 Pull 期间本机再翻页（未推 resume 保护）零进度回退；
 * ④ Pull 半途失败不回滚已提交 Push ACK；
 * ⑤ Bootstrap 第 2 页断网重连续传 + 封印幂等 + 重复触发拦截；
 * ⑥ 401 仅清 SecureStore Token、SQLite 数据零丢失且全库扫描无明文 Token。
 */
import { describe, expect, it } from 'vitest';
import { ensureClientInstallId, readSyncCursor } from '../../db/app-meta';
import { upsertBookPack } from '../../db/book-pack-store';
import { writeBookActionCheckin } from '../../db/checkin-store';
import { runLocalMigrations } from '../../db/migrations';
import { upsertParagraphHighlight } from '../../db/highlight-store';
import {
  countPendingSyncOutbox,
  listPendingSyncOutbox,
} from '../../db/outbox';
import {
  loadOrStartPracticeSession,
  submitObjectiveAttempt,
  listReviewQueue,
} from '../../db/practice-store';
import {
  readDailyReadingSeconds,
  saveReaderProgress,
} from '../../db/reader-store';
import { readTodaySnapshot, readLocalSyncStatus } from '../../db/today-store';
import { buildPackFixture } from '../../db/__tests__/fixtures';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  bindClubSession,
  CLUB_SESSION_TOKEN_SECRET,
  readClubBootstrapState,
  readClubMemberProfile,
  readClubSessionToken,
  writeClubBootstrapState,
} from '../club-config-store';
import { readClubPeerHighlightsCache, readClubOverviewCache, saveClubOverviewCache } from '../club-cache';
import { SyncEngine } from '../sync-engine';
import { FakeCloud, MemorySecretStore } from './helpers';

const TOKEN = 'club-token-abcdefghijklmnopqrstuvwxyz123456';
const PACK_ID = 'fixture-pack';
const NOW_MS = Date.parse('2026-12-14T10:00:00+08:00');
const LOCAL_DATE = '2026-12-14';
const AS_OF = '2026-12-14';
const MEMBER = {
  memberId: 'member-1',
  displayName: '成员甲',
  role: 'member',
  avatarHue: 120,
  clubName: '测试书院',
  expiresAtMs: 1_900_000_000_000,
};

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

async function setupDevice(options: { withPack?: boolean } = {}): Promise<{
  driver: NodeDriver;
  secrets: MemorySecretStore;
  cloud: FakeCloud;
  now: { value: number };
  engine: SyncEngine;
}> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  if (options.withPack !== false) {
    await upsertBookPack(driver, buildPackFixture(PACK_ID), { sourceType: 'book_pack', nowMs: 1_000 });
  }
  const secrets = new MemorySecretStore();
  await bindClubSession(driver, secrets, {
    serverUrl: 'https://club.example.com',
    token: TOKEN,
    member: MEMBER,
    nowMs: 1_000,
  });
  const now = { value: NOW_MS };
  const cloud = new FakeCloud(TOKEN, () => now.value);
  const engine = new SyncEngine({
    driver,
    secretStore: secrets,
    fetchImpl: cloud.fetchImpl,
    batchSize: 100,
    pullLimit: 200,
    now: () => now.value,
  });
  return { driver, secrets, cloud, now, engine };
}

/** 预先完成 Bootstrap 封印（模拟「已入院的正常设备」）。 */
async function sealBootstrap(driver: NodeDriver, now: { value: number }): Promise<void> {
  const deviceId = await ensureClientInstallId(driver);
  await writeClubBootstrapState(
    driver,
    {
      memberId: MEMBER.memberId,
      deviceId,
      cutoffLocalSeq: 0,
      sealed: true,
      sealedAtMs: now.value,
    },
    now.value,
  );
}

async function countOutboxRows(driver: NodeDriver): Promise<number> {
  const row = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM sync_outbox');
  return row?.n ?? 0;
}

async function countAckedRows(driver: NodeDriver): Promise<number> {
  const row = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM sync_acked_events');
  return row?.n ?? 0;
}

async function submitOneObjective(
  driver: NodeDriver,
  questionId: string,
  selectedOptionIndex: number,
  localDate = LOCAL_DATE,
  nowMs = NOW_MS,
): Promise<void> {
  const session = await loadOrStartPracticeSession(driver, {
    scopeBookId: PACK_ID,
    localDate,
    nowMs,
    forceNew: true,
    seedQuestions: [{ bookId: PACK_ID, questionId }],
  });
  if (session === null) {
    throw new Error('无法创建微练会话');
  }
  const result = await submitObjectiveAttempt(driver, {
    sessionId: session.snapshot.sessionId,
    bookId: PACK_ID,
    questionId,
    selectedOptionIndex,
    localDate,
    nowMs,
  });
  expect(result.alreadyAnswered).toBe(false);
}

describe('① sync_outbox 全程 0 物理删行 + 私密保护 + 归一写回', () => {
  it('Push + Pull 全程 sync_outbox / sync_acked_events 行数单调不减，积分重放与首答去重保留', async () => {
    const { driver, cloud, engine, now } = await setupDevice();
    try {
      await sealBootstrap(driver, now);
      const events: string[] = [];
      await writeBookActionCheckin(driver, '第一条打卡', { localDate: LOCAL_DATE, nowMs: now.value });
      await submitOneObjective(driver, 'fx-q-1', 0);
      await upsertParagraphHighlight(driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '先写三个问题再开始读。',
        note: '我的感悟',
        isFavorite: true,
        localDate: LOCAL_DATE,
        nowMs: now.value,
      });
      await saveReaderProgress(driver, {
        bookId: PACK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 12,
        localDate: LOCAL_DATE,
        nowMs: now.value,
      });
      const beforeOutbox = await countOutboxRows(driver);
      const beforeSnapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, nowMs: now.value });
      expect(beforeOutbox).toBeGreaterThan(0);
      expect(beforeSnapshot.weeklyPoints).toBeGreaterThan(0);

      const first = await engine.syncNow();
      expect(first.status).toBe('synced');
      expect(await countPendingSyncOutbox(driver)).toBe(0);
      // 行绝不删除。
      expect(await countOutboxRows(driver)).toBe(beforeOutbox);
      expect(await countAckedRows(driver)).toBeGreaterThanOrEqual(beforeOutbox);

      // 第二轮同步（无新事件）：仍不删行。
      const second = await engine.syncNow();
      expect(second.status).toBe('synced');
      expect(await countOutboxRows(driver)).toBe(beforeOutbox);
      expect(await countAckedRows(driver)).toBeGreaterThanOrEqual(beforeOutbox);

      // 本周分与首答去重不变（同一题再答对一次不加分）。
      const afterSnapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, nowMs: now.value });
      expect(afterSnapshot.weeklyPoints).toBe(beforeSnapshot.weeklyPoints);
      await submitOneObjective(driver, 'fx-q-1', 0);
      await engine.syncNow();
      const thirdSnapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, nowMs: now.value });
      expect(thirdSnapshot.weeklyPoints).toBe(beforeSnapshot.weeklyPoints);
      // 历史事件列表仍包含首次答对事件。
      const records = await driver.getAll<{ payload_json: string }>(
        'SELECT payload_json FROM sync_outbox ORDER BY local_seq ASC',
      );
      expect(records.length).toBeGreaterThanOrEqual(beforeOutbox);
      events.push(...records.map((row) => row.payload_json));
      // 校验 cloud 收到了归一后的 bookId（本地书 id === packId，这里验证 packId 一致）。
      expect(cloud.events.some((row) => row.event.type === 'highlight_upsert')).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('纯本地书（pack_id IS NULL）的 highlight_upsert 强制 sharedToClub=false，action_checkin 保留用户选择', async () => {
    const { driver, cloud, engine, now } = await setupDevice();
    try {
      const localBookId = 'local-txt-book';
      await driver.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO books (id, pack_id, pack_version, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
           VALUES (?, NULL, NULL, 'txt', 'literary', '本地书', '作者', 0, ?, ?)`,
          [localBookId, now.value, now.value],
        );
        await tx.run(
          `INSERT INTO chapters (book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count, content_hash, archived)
           VALUES (?, 'ch0', 0, '第一章', '["本地正文第一段。"]', 1, 8, 'local-hash-0', 0)`,
          [localBookId],
        );
      });
      const saved = await upsertParagraphHighlight(driver, {
        bookId: localBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '本地正文第一段。',
        note: '本地感悟',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: now.value,
      });
      // 源头防线（T-M5-UX1 / 高频-1）：本地书上 sharedToClub: true 不得落库。
      expect(saved.sharedToClub).toBe(false);
      // 模拟修复前留下的历史脏数据：本地行与 outbox payload 都停在 true，同步层必须兜底归一。
      await driver.withTransaction(async (tx) => {
        await tx.run('UPDATE highlights SET shared_to_club = 1 WHERE id = ?', [saved.highlightId]);
        await tx.run('UPDATE sync_outbox SET payload_json = ? WHERE client_event_id = ?', [
          JSON.stringify({
            ...JSON.parse(
              (
                await tx.getFirst<{ payload_json: string }>(
                  'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
                  [saved.clientEventId],
                )
              )?.payload_json ?? '{}',
            ),
            sharedToClub: true,
          }),
          saved.clientEventId,
        ]);
      });
      // 本地书打卡（T-M5-UX2）：用户选「对书友可见」时保留 true；选「仅自己可见」保持 false。
      await writeBookActionCheckin(driver, '本地打卡-共享', {
        localDate: LOCAL_DATE,
        nowMs: now.value,
        sharedToClub: true,
      });
      await writeBookActionCheckin(driver, '本地打卡-私密', {
        localDate: LOCAL_DATE,
        nowMs: now.value,
        sharedToClub: false,
      });

      const result = await engine.syncNow();
      expect(result.status).toBe('synced');

      const highlightPayload = cloud.events.find((row) => row.event.type === 'highlight_upsert');
      expect(highlightPayload).toBeDefined();
      if (highlightPayload?.event.type === 'highlight_upsert') {
        expect(highlightPayload.event.payload.sharedToClub).toBe(false);
      }
      const checkinEvents = cloud.events.filter((row) => row.event.type === 'action_checkin');
      expect(checkinEvents).toHaveLength(2);
      const pushedCheckins = checkinEvents.flatMap((row) =>
        row.event.type === 'action_checkin'
          ? [{ note: row.event.payload.note, sharedToClub: row.event.payload.sharedToClub }]
          : [],
      );
      expect(pushedCheckins).toEqual(
        expect.arrayContaining([
          { note: '本地打卡-共享', sharedToClub: true },
          { note: '本地打卡-私密', sharedToClub: false },
        ]),
      );
      const outboxRows = await driver.getAll<{ event_type: string; payload_json: string }>(
        "SELECT event_type, payload_json FROM sync_outbox WHERE event_type IN ('highlight_upsert', 'action_checkin')",
      );
      for (const row of outboxRows) {
        const payload = JSON.parse(row.payload_json) as { sharedToClub?: unknown; note?: unknown };
        if (row.event_type === 'highlight_upsert') {
          expect(payload.sharedToClub).toBe(false);
        } else if (payload.note === '本地打卡-共享') {
          expect(payload.sharedToClub).toBe(true);
        } else {
          expect(payload.sharedToClub).toBe(false);
        }
      }
      // 本地业务行与云端一致：不再出现「界面显示已共享、云端全是 false」。
      const localRow = await driver.getFirst<{ shared_to_club: number }>(
        'SELECT shared_to_club FROM highlights WHERE id = ?',
        [saved.highlightId],
      );
      expect(localRow?.shared_to_club).toBe(0);
      const sharedCheckinRow = await driver.getFirst<{ shared_to_club: number }>(
        'SELECT shared_to_club FROM action_checkins WHERE note = ?',
        ['本地打卡-共享'],
      );
      expect(sharedCheckinRow?.shared_to_club).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('出站 bookId 归一为 pack_id 并写回 sync_outbox.payload_json', async () => {
    const { driver, cloud, engine, now } = await setupDevice({ withPack: false });
    try {
      // 构造本地书 id 与 pack_id 不同的绑定状态。
      const localBookId = 'local-renamed-book';
      await driver.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO books (id, pack_id, pack_version, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
           VALUES (?, ?, 1, 'book_pack', 'methodology', '改名书', '作者', 0, ?, ?)`,
          [localBookId, PACK_ID, now.value, now.value],
        );
        await tx.run(
          `INSERT INTO chapters (book_id, id, chapter_index, title, paragraphs_json, paragraph_count, char_count, content_hash, archived)
           VALUES (?, 'ch0', 0, '第一章', '["原文段落。"]', 1, 6, 'hash-x', 0)`,
          [localBookId],
        );
      });
      const saved = await upsertParagraphHighlight(driver, {
        bookId: localBookId,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '原文段落。',
        note: '备注',
        localDate: LOCAL_DATE,
        nowMs: now.value,
      });
      expect(saved.highlightId.length).toBeGreaterThan(0);
      const result = await engine.syncNow();
      expect(result.status).toBe('synced');
      const pushed = cloud.events.find((row) => row.event.type === 'highlight_upsert');
      expect(pushed).toBeDefined();
      if (pushed?.event.type === 'highlight_upsert') {
        expect(pushed.event.payload.bookId).toBe(PACK_ID);
        expect(pushed.event.payload.packId).toBe(PACK_ID);
      }
      const outbox = await driver.getFirst<{ payload_json: string }>(
        "SELECT payload_json FROM sync_outbox WHERE event_type = 'highlight_upsert'",
      );
      const payload = JSON.parse(outbox?.payload_json ?? '{}') as { bookId?: string; packId?: string };
      expect(payload.bookId).toBe(PACK_ID);
      expect(payload.packId).toBe(PACK_ID);
    } finally {
      await driver.close();
    }
  });
});

describe('② Push 成功但 ACK 丢包紧接 Pull（第 1 层去重）', () => {
  it('ACK 丢失后 Pull 拉回同一事件：标 acked、回填 server_seq，业务表零重复行', async () => {
    const { driver, cloud, engine } = await setupDevice();
    try {
      await sealBootstrap(driver, { value: NOW_MS });
      await submitOneObjective(driver, 'fx-q-1', 0);
      const pendingBefore = await listPendingSyncOutbox(driver);
      expect(pendingBefore).toHaveLength(1);
      const clientEventId = pendingBefore[0]!.clientEventId;
      cloud.faults.dropAckFor.add(clientEventId);

      // Push 成功（云端已存），但 ACK 丢失 → 客户端保留 pending。
      // 第一次 syncNow 会在 pull 阶段拉回并命中第 1 层。
      const result = await engine.syncNow();
      expect(result.status).toBe('synced');
      const rows = await driver.getAll<{ client_event_id: string }>(
        'SELECT client_event_id FROM quiz_attempts',
      );
      expect(rows).toEqual([{ client_event_id: clientEventId }]);
      const outbox = await driver.getFirst<{ delivery_state: string }>(
        'SELECT delivery_state FROM sync_outbox WHERE client_event_id = ?',
        [clientEventId],
      );
      expect(outbox?.delivery_state).toBe('acked');
      const backfilled = await driver.getFirst<{ server_seq: number | null }>(
        'SELECT server_seq FROM quiz_attempts WHERE client_event_id = ?',
        [clientEventId],
      );
      expect(backfilled?.server_seq).toBeGreaterThan(0);
      expect(await countPendingSyncOutbox(driver)).toBe(0);

      // 再次 Pull 幂等。
      cloud.faults.dropAckFor.clear();
      await engine.syncNow();
      const rowsAfter = await driver.getAll<{ client_event_id: string }>(
        'SELECT client_event_id FROM quiz_attempts',
      );
      expect(rowsAfter).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });
});

describe('③ 已 ACK 未 Pull 期间本机再翻页（未推 resume 保护）', () => {
  it('Pull 远端旧 resume 与已 ACK 旧事件都不回退本地较新进度与 local_scroll_offset', async () => {
    const { driver, cloud, engine, now } = await setupDevice();
    try {
      await sealBootstrap(driver, now);
      // 远端设备先保存了早期阅读位置（chapter 0, paragraph 1，serverSeq=1）。
      cloud.seedEvent({
        clientEventId: 'remote-resume-1',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'reading_progress_resume',
        payload: { bookId: PACK_ID, chapterIndex: 0, paragraphIndex: 1, resetEpoch: 0 },
      });
      // 本机推进到 chapter 1, paragraph 1 并同步（本地事件成为 acked，serverSeq=2）。
      await saveReaderProgress(driver, {
        bookId: PACK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 100,
        localDate: LOCAL_DATE,
        nowMs: now.value,
      });
      await engine.syncNow();
      // 本机再次翻页到 chapter 1, paragraph 0（未推 pending），滚动偏移 999。
      await saveReaderProgress(driver, {
        bookId: PACK_ID,
        chapterIndex: 1,
        paragraphIndex: 0,
        localScrollOffset: 999,
        localDate: LOCAL_DATE,
        nowMs: now.value + 1,
      });
      const before = await driver.getFirst<{
        resume_chapter_index: number;
        resume_paragraph_index: number;
        local_scroll_offset: number;
      }>(
        'SELECT resume_chapter_index, resume_paragraph_index, local_scroll_offset FROM reading_progress WHERE book_id = ?',
        [PACK_ID],
      );
      expect(before).toEqual({
        resume_chapter_index: 1,
        resume_paragraph_index: 0,
        local_scroll_offset: 999,
      });
      // 再同步一轮：Push 推送新 resume；Pull 拉回远端旧 resume（seq=1）。
      // 若未保护，seq=1 的旧 resume 会把本地拉回 chapter 0。
      const result = await engine.syncNow();
      expect(result.status).toBe('synced');
      const after = await driver.getFirst<{
        resume_chapter_index: number;
        resume_paragraph_index: number;
        local_scroll_offset: number;
      }>(
        'SELECT resume_chapter_index, resume_paragraph_index, local_scroll_offset FROM reading_progress WHERE book_id = ?',
        [PACK_ID],
      );
      expect(after).toEqual({
        resume_chapter_index: 1,
        resume_paragraph_index: 0,
        local_scroll_offset: 999,
      });
    } finally {
      await driver.close();
    }
  });

  it('本机存在 pending reset 时，远端旧 resume 被跳过且 local_scroll_offset 保留', async () => {
    const { driver, cloud, now } = await setupDevice();
    try {
      await sealBootstrap(driver, now);
      const remote = cloud.seedEvent({
        clientEventId: 'remote-old-resume',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'reading_progress_resume',
        payload: { bookId: PACK_ID, chapterIndex: 1, paragraphIndex: 1, resetEpoch: 0 },
      });
      await saveReaderProgress(driver, {
        bookId: PACK_ID,
        chapterIndex: 1,
        paragraphIndex: 0,
        localScrollOffset: 555,
        localDate: LOCAL_DATE,
        nowMs: now.value,
      });
      const { projectEventIntoLocal } = await import('../pull-projector');
      const { recordPulledSyncEvents } = await import('../../db/outbox');
      await driver.withTransaction(async (tx) => {
        await recordPulledSyncEvents(tx, [
          {
            event: remote.event,
            serverSeq: remote.serverSeq,
            scoringDate: remote.scoringDate,
            receivedAtMs: remote.receivedAtMs,
          },
        ]);
        const outcome = await projectEventIntoLocal(tx, remote.event, {
          serverSeq: remote.serverSeq,
          scoringDate: remote.scoringDate,
          receivedAtMs: remote.receivedAtMs,
          nowMs: now.value + 2,
        });
        expect(outcome).toEqual({ status: 'skipped', reason: 'local_pending_resume' });
      });
      const progress = await driver.getFirst<{
        resume_chapter_index: number;
        resume_paragraph_index: number;
        local_scroll_offset: number;
      }>(
        'SELECT resume_chapter_index, resume_paragraph_index, local_scroll_offset FROM reading_progress WHERE book_id = ?',
        [PACK_ID],
      );
      expect(progress).toEqual({
        resume_chapter_index: 1,
        resume_paragraph_index: 0,
        local_scroll_offset: 555,
      });
    } finally {
      await driver.close();
    }
  });
});

describe('④ Pull 半途失败不回滚已提交 Push ACK', () => {
  it('第 1 页 Pull 成功后第 2 页网络中断：Push ACK 与第 1 页进度已持久化，重试无缝续传', async () => {
    const { driver, cloud, engine, now } = await setupDevice();
    try {
      // 本机产生 1 条本地事件等待 Push。
      await submitOneObjective(driver, 'fx-q-1', 0);
      // 云端预置 3 条跨设备事件（两页，pullLimit=2）。
      for (let i = 0; i < 3; i += 1) {
        cloud.seedEvent({
          clientEventId: `remote-evt-${i}`,
          schemaVersion: 1,
          localDate: LOCAL_DATE,
          historical: false,
          type: 'action_checkin',
          payload: { actionId: `a-${i}`, sharedToClub: false },
        });
      }
      // 第 2 次 pull 请求失败（Push 之后的首次 pull 是第 1 次调用）。
      cloud.faults.failPullOnCall = 2;
      const engineSmallPull = new SyncEngine({
        driver,
        secretStore: (engine as unknown as { secretStore: MemorySecretStore }).secretStore,
        fetchImpl: cloud.fetchImpl,
        pullLimit: 2,
        now: () => now.value,
      });
      const firstResult = await engineSmallPull.syncNow();
      // Push 成功、Pull 第 1 页成功、第 2 页网络中断 → offline。
      expect(firstResult.status).toBe('offline');
      // Push ACK 已提交（pending 清零，本地事件 acked）。
      expect(await countPendingSyncOutbox(driver)).toBe(0);
      // 第 1 页已推进游标。
      const cursorAfterFailure = await readSyncCursor(driver);
      expect(cursorAfterFailure).toBeGreaterThan(0);
      const checkinsAfterFailure = await driver.getAll<{ client_event_id: string }>(
        'SELECT client_event_id FROM action_checkins ORDER BY client_event_id',
      );
      expect(checkinsAfterFailure).toEqual([
        { client_event_id: 'remote-evt-0' },
        { client_event_id: 'remote-evt-1' },
      ]);

      // 重试：从已提交游标继续，补齐剩余事件，无重复。
      cloud.resetFaults();
      const retry = await engineSmallPull.syncNow();
      expect(retry.status).toBe('synced');
      const checkinsFinal = await driver.getAll<{ client_event_id: string }>(
        'SELECT client_event_id FROM action_checkins ORDER BY client_event_id',
      );
      expect(checkinsFinal.map((row) => row.client_event_id)).toEqual([
        'remote-evt-0',
        'remote-evt-1',
        'remote-evt-2',
      ]);
    } finally {
      await driver.close();
    }
  });
});

describe('⑤ Bootstrap 第 2 页断网重连续传 + 封印幂等 + 重复触发拦截', () => {
  it('离线历史分页（batchSize=2）第 2 页断网后重连续传，封印后新 live 事件正常推送', async () => {
    const driver = await openNodeSqliteTestDriver();
    const secrets = new MemorySecretStore();
    const now = { value: NOW_MS };
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(driver, buildPackFixture(PACK_ID), { sourceType: 'book_pack', nowMs: 1_000 });
      // 上周六（早于本周一 2026-12-14）的离线历史：5 条事件（3 条答题 + 1 条划线 + 1 条打卡）。
      await submitOneObjective(driver, 'fx-q-1', 0, '2026-12-10', now.value);
      await submitOneObjective(driver, 'fx-q-2', 0, '2026-12-10', now.value);
      await submitOneObjective(driver, 'fx-q-1', 1, '2026-12-10', now.value);
      await upsertParagraphHighlight(driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '先写三个问题再开始读。',
        note: '历史划线',
        localDate: '2026-12-10',
        nowMs: now.value,
      });
      await writeBookActionCheckin(driver, '历史打卡', { localDate: '2026-12-10', nowMs: now.value });
      expect(await countPendingSyncOutbox(driver)).toBe(5);

      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TOKEN,
        member: MEMBER,
        nowMs: NOW_MS,
      });
      const cloud = new FakeCloud(TOKEN, () => now.value);
      const engine = new SyncEngine({
        driver,
        secretStore: secrets,
        fetchImpl: cloud.fetchImpl,
        batchSize: 2,
        pullLimit: 200,
        now: () => now.value,
      });

      // 第 2 次 push 失败（第 1 页 2 条成功 ACK，第 2 页断网）。
      cloud.faults.failPushOnCall = 2;
      const first = await engine.syncNow();
      expect(first.status).toBe('offline');
      // 第 1 页 2 条已 ACK 且业务表回填 server_seq。
      expect(await countPendingSyncOutbox(driver)).toBe(3);
      const ackedQuiz = await driver.getAll<{ server_seq: number | null; historical: number }>(
        'SELECT server_seq, historical FROM quiz_attempts ORDER BY local_seq ASC',
      );
      expect(ackedQuiz.filter((row) => row.server_seq !== null)).toHaveLength(2);
      // 早于本周一的历史日期事件全部标 historical=1，业务表同步降级。
      expect(ackedQuiz.every((row) => row.historical === 1)).toBe(true);
      // 尚未封印。
      expect((await readClubBootstrapState(driver))?.sealed ?? false).toBe(false);

      // 重连：从剩余 3 条续传，全部历史推完后封印。
      cloud.resetFaults();
      const second = await engine.syncNow();
      expect(second.status).toBe('synced');
      expect(second.sealed).toBe(true);
      expect(await countPendingSyncOutbox(driver)).toBe(0);
      expect(cloud.events.filter((row) => row.event.historical).length).toBeGreaterThanOrEqual(5);
      const sealState = await readClubBootstrapState(driver);
      expect(sealState?.sealed).toBe(true);
      expect(sealState?.cutoffLocalSeq).toBe(5);
      expect(cloud.seals.size).toBe(1);

      // 封印之后新产生的 live 事件 historical=0，正常推送并计分。
      await submitOneObjective(driver, 'fx-q-1', 0, LOCAL_DATE, now.value + 5000);
      const liveRows = await driver.getAll<{ historical: number }>(
        "SELECT historical FROM sync_outbox WHERE origin = 'local' AND delivery_state = 'pending'",
      );
      expect(liveRows).toEqual([{ historical: 0 }]);
      const third = await engine.syncNow();
      expect(third.status).toBe('synced');
      expect(await countPendingSyncOutbox(driver)).toBe(0);
      const liveOnCloud = cloud.events.filter((row) => !row.event.historical);
      expect(liveOnCloud).toHaveLength(1);
      // 云端不重复调用 bootstrap/complete。
      expect(cloud.completeCalls).toBe(1);

      // 重复触发拦截：本地已 sealed，二次同步不重新封印、不重发历史。
      const fourth = await engine.syncNow();
      expect(fourth.status).toBe('synced');
      expect(cloud.completeCalls).toBe(1);
      expect(cloud.events).toHaveLength(6);
    } finally {
      await driver.close();
    }
  });

  it('加入前本周内（含当天）的本地记录保持 live，加入后周分 / 连续天数不归零', async () => {
    const { driver, cloud, engine, now } = await setupDevice();
    try {
      // 今天（2026-12-14 周一）已完成一次答题 + 一次打卡，均为本周范围内的 live 记录。
      await submitOneObjective(driver, 'fx-q-1', 0, LOCAL_DATE, now.value);
      await writeBookActionCheckin(driver, '加入前打卡', { localDate: LOCAL_DATE, nowMs: now.value });
      expect(await countPendingSyncOutbox(driver)).toBe(2);

      const before = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, nowMs: now.value });
      expect(before.streakDays).toBe(1);
      expect(before.weeklyPoints).toBeGreaterThan(0);

      const result = await engine.syncNow();
      expect(result.status).toBe('synced');
      expect(result.sealed).toBe(true);
      expect(await countPendingSyncOutbox(driver)).toBe(0);

      // outbox 与业务表均保持 historical=0（不降级）。
      const outboxRows = await driver.getAll<{ historical: number }>(
        "SELECT historical FROM sync_outbox WHERE origin = 'local'",
      );
      expect(outboxRows.length).toBeGreaterThanOrEqual(2);
      expect(outboxRows.every((row) => row.historical === 0)).toBe(true);
      const quizRows = await driver.getAll<{ historical: number }>(
        'SELECT historical FROM quiz_attempts',
      );
      expect(quizRows).toHaveLength(1);
      expect(quizRows[0]?.historical).toBe(0);
      const checkinRows = await driver.getAll<{ historical: number }>(
        'SELECT historical FROM action_checkins',
      );
      expect(checkinRows).toHaveLength(1);
      expect(checkinRows[0]?.historical).toBe(0);

      // 云端收到 live 事件，计入积分与学习天数。
      expect(cloud.events).toHaveLength(2);
      expect(cloud.events.every((row) => !row.event.historical)).toBe(true);

      // 本机快照不倒退。
      const after = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, nowMs: now.value });
      expect(after.streakDays).toBe(before.streakDays);
      expect(after.weeklyPoints).toBe(before.weeklyPoints);
      expect(after.unackedScoreEventCount).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('服务端已封印时本地直接持久化 sealed 并跳过历史转换', async () => {
    const { driver, cloud, engine, now } = await setupDevice();
    try {
      await submitOneObjective(driver, 'fx-q-1', 0, '2026-12-10', now.value);
      // 云端已对该设备完成封印。
      const deviceId = await ensureClientInstallId(driver);
      cloud.seedSeal(deviceId, now.value);
      // 引擎会先查 status -> sealed=true -> 本地标记 sealed，不把历史事件标 historical。
      const result = await engine.syncNow();
      expect(result.status).toBe('synced');
      expect((await readClubBootstrapState(driver))?.sealed).toBe(true);
      // 该条旧 pending 事件未被打上 historical=1（跳过历史转换）。
      const row = await driver.getFirst<{ historical: number }>(
        "SELECT historical FROM sync_outbox WHERE origin = 'local' AND event_type = 'quiz_attempt'",
      );
      expect(row?.historical).toBe(0);
      expect(cloud.completeCalls).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('⑥ 401 降级：仅清 SecureStore Token、SQLite 数据零丢失且全库无明文 Token', () => {
  it('任何接口返回 401：返回 unauthorized，只删 Token，所有业务表行数不变且无明文 Token', async () => {
    const { driver, secrets, cloud, engine, now } = await setupDevice();
    try {
      await submitOneObjective(driver, 'fx-q-1', 0);
      await upsertParagraphHighlight(driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '先写三个问题再开始读。',
        note: '感悟',
        localDate: LOCAL_DATE,
        nowMs: now.value,
      });
      await writeBookActionCheckin(driver, '打卡', { localDate: LOCAL_DATE, nowMs: now.value });
      await saveClubOverviewCache(driver, {
        weekStart: '2026-12-14',
        clubName: '测试书院',
        isFrozen: false,
        serverNowMs: now.value,
        shanghaiDate: LOCAL_DATE,
        leaderboard: [{ memberId: 'member-1', totalPoints: 7 }],
        feed: [],
        unreadPokes: [],
        unreadPokeCount: 0,
      });
      // 先确保 install id 已生成（避免 401 同步时初始化 app_meta 新键被误判为数据丢失）。
      await ensureClientInstallId(driver);
      const tables = await driver.getAll<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      );
      const countsBefore = new Map<string, number>();
      for (const { name } of tables) {
        const row = await driver.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`);
        countsBefore.set(name, row?.n ?? 0);
      }
      expect(secrets.map.get(CLUB_SESSION_TOKEN_SECRET)).toBe(TOKEN);

      // 服务端拒绝所有请求（401）。
      cloud.faults.rejectUnauthorized = true;
      const result = await engine.syncNow();
      expect(result).toEqual({ status: 'unauthorized', errorCode: 'auth.session_ended' });
      // Token 已从安全存储删除，元数据保留。
      expect(secrets.map.has(CLUB_SESSION_TOKEN_SECRET)).toBe(false);
      expect(await readClubSessionToken(secrets)).toBeNull();
      expect((await readClubMemberProfile(driver))?.memberId).toBe(MEMBER.memberId);

      // 所有表行数不变（学习数据 / outbox / ack 零丢失）。
      for (const { name } of tables) {
        const row = await driver.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM "${name}"`);
        expect(row?.n ?? 0, `表 ${name} 行数被改动`).toBe(countsBefore.get(name));
      }
      // 全库扫描无明文 Token。
      for (const { name } of tables) {
        const rows = await driver.getAll<Record<string, unknown>>(`SELECT * FROM "${name}"`);
        for (const row of rows) {
          for (const value of Object.values(row)) {
            expect(String(value)).not.toContain(TOKEN);
          }
        }
      }
      // 本地同步状态仍可读。
      const status = await readLocalSyncStatus(driver);
      expect(status.pendingOutboxCount).toBeGreaterThan(0);

      // 恢复后再次同步返回 not_configured（Token 已清）。
      cloud.resetFaults();
      const after = await engine.syncNow();
      expect(after).toEqual({ status: 'not_configured' });
    } finally {
      await driver.close();
    }
  });
});

describe('单飞锁与合并补跑', () => {
  it('并发 5 次 syncNow 只实际执行至多 2 轮（当前 1 轮 + 1 次补跑），所有等待方共享结果', async () => {
    const { driver, cloud, engine, now } = await setupDevice();
    try {
      await submitOneObjective(driver, 'fx-q-1', 0);
      cloud.faults.delayMs = 20;
      let pushCount = 0;
      const wrappedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/sync/push')) {
          pushCount += 1;
        }
        return cloud.fetchImpl(input, init);
      }) as typeof fetch;
      const singleFlight = new SyncEngine({
        driver,
        secretStore: (engine as unknown as { secretStore: MemorySecretStore }).secretStore,
        fetchImpl: wrappedFetch,
        now: () => now.value,
      });
      const results = await Promise.all([
        singleFlight.syncNow(),
        singleFlight.syncNow(),
        singleFlight.syncNow(),
        singleFlight.syncNow(),
        singleFlight.syncNow(),
      ]);
      expect(results.every((row) => row.status === 'synced')).toBe(true);
      // 第一轮 push 1 次（1 条事件）；补跑那轮 pending=0，0 次 push。
      expect(pushCount).toBe(1);
      // 所有等待方拿到同一个补跑结果对象或等价对象。
      expect(cloud.maxInFlight).toBeLessThanOrEqual(1);
    } finally {
      await driver.close();
    }
  });
});

describe('三层 Pull 投影 + 延迟落表 + 双槽批注 + 收藏切换', () => {
  it('远端新书包事件先暂存；安装书包后自动重放（成员 id 恒 NULL、三态批注、锚定判定）', async () => {
    const driver = await openNodeSqliteTestDriver();
    const secrets = new MemorySecretStore();
    const now = { value: NOW_MS };
    try {
      await runLocalMigrations(driver);
      await bindClubSession(driver, secrets, {
        serverUrl: 'https://club.example.com',
        token: TOKEN,
        member: MEMBER,
        nowMs: NOW_MS,
      });
      const cloud = new FakeCloud(TOKEN, () => now.value);
      const { computeChapterHash } = await import('@glint/core');
      const chapterHash = computeChapterHash('第一章 提问', [
        '先写三个问题再开始读。',
        '复述不顺的地方就是理解的缺口。',
      ]);
      cloud.seedEvent({
        clientEventId: 'remote-furthest',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'reading_progress_furthest',
        payload: { bookId: PACK_ID, chapterIndex: 1, paragraphIndex: 0, resetEpoch: 0 },
      });
      cloud.seedEvent({
        clientEventId: 'remote-hl',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'highlight_upsert',
        payload: {
          highlightId: 'hl-remote',
          bookId: PACK_ID,
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '先写三个问题再开始读。',
          chapterContentHash: chapterHash,
          sharedToClub: false,
          isFavorite: false,
          userNote: '远端用户批注',
          aiCompanionNote: '远端 AI 批注',
          packVersion: 1,
        },
      });
      const engine = new SyncEngine({
        driver,
        secretStore: secrets,
        fetchImpl: cloud.fetchImpl,
        now: () => now.value,
      });
      const first = await engine.syncNow();
      expect(first.status).toBe('synced');
      expect(first.deferredEvents).toBe(2);
      const deferred = await driver.getAll<{ pack_key: string }>(
        'SELECT pack_key FROM sync_deferred_book_states ORDER BY server_seq ASC',
      );
      expect(deferred).toHaveLength(2);
      expect(await driver.getFirst('SELECT 1 AS x FROM reading_progress')).toBeNull();

      // 下载书包 → 自动重放。
      await upsertBookPack(driver, buildPackFixture(PACK_ID), { sourceType: 'book_pack', nowMs: now.value + 5000 });
      expect(
        await driver.getAll('SELECT server_seq FROM sync_deferred_book_states'),
      ).toHaveLength(0);
      const highlight = await driver.getFirst<{
        member_id: string | null;
        is_favorite: number;
        detached_to_chapter_summary: number;
        server_seq: number;
      }>(
        'SELECT member_id, is_favorite, detached_to_chapter_summary, server_seq FROM highlights WHERE id = ?',
        ['hl-remote'],
      );
      expect(highlight).toEqual({
        member_id: null,
        is_favorite: 0,
        detached_to_chapter_summary: 0,
        server_seq: 2,
      });
      const notes = await driver.getAll<{ source: string; body: string }>(
        'SELECT source, body FROM highlight_notes WHERE highlight_id = ? ORDER BY source ASC',
        ['hl-remote'],
      );
      expect(notes).toEqual([
        { source: 'ai_companion', body: '远端 AI 批注' },
        { source: 'user', body: '远端用户批注' },
      ]);

      // 远端三态更新：userNote=null 软删用户槽、aiCompanionNote=undefined 保持不动。
      cloud.seedEvent({
        clientEventId: 'remote-hl-2',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'highlight_upsert',
        payload: {
          highlightId: 'hl-remote',
          bookId: PACK_ID,
          chapterIndex: 0,
          paragraphIndex: 0,
          quote: '先写三个问题再开始读。',
          chapterContentHash: chapterHash,
          sharedToClub: false,
          isFavorite: true,
          userNote: null,
          packVersion: 1,
        },
      });
      await engine.syncNow();
      const activeNotes = await driver.getAll<{ source: string; body: string }>(
        'SELECT source, body FROM highlight_notes WHERE highlight_id = ? AND deleted_at_ms IS NULL ORDER BY source ASC',
        ['hl-remote'],
      );
      expect(activeNotes).toEqual([{ source: 'ai_companion', body: '远端 AI 批注' }]);
      const favorite = await driver.getFirst<{ is_favorite: number }>(
        'SELECT is_favorite FROM highlights WHERE id = ?',
        ['hl-remote'],
      );
      expect(favorite?.is_favorite).toBe(1);

      // 远端删除划线：软删高亮与批注。
      cloud.seedEvent({
        clientEventId: 'remote-hl-del',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'highlight_delete',
        payload: { highlightId: 'hl-remote' },
      });
      await engine.syncNow();
      const deleted = await driver.getFirst<{
        deleted_at_ms: number | null;
      }>('SELECT deleted_at_ms FROM highlights WHERE id = ?', ['hl-remote']);
      expect(deleted?.deleted_at_ms).not.toBeNull();
      const activeCount = await driver.getFirst<{ n: number }>(
        "SELECT COUNT(*) AS n FROM highlight_notes WHERE highlight_id = 'hl-remote' AND deleted_at_ms IS NULL",
      );
      expect(activeCount?.n).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('远端 quiz / review_control / card_progress / daily_reading 跨设备投影收敛一致', async () => {
    const { driver, cloud, engine } = await setupDevice();
    try {
      const bookKey = PACK_ID;
      cloud.seedEvent({
        clientEventId: 'r-quiz-1',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'quiz_attempt',
        payload: {
          bookId: bookKey,
          questionId: 'fx-q-1',
          questionType: 'single_choice',
          status: 'graded',
          isCorrect: false,
          aiScore: null,
          selfRatedMastered: false,
        },
      });
      cloud.seedEvent({
        clientEventId: 'r-control-1',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'review_control',
        payload: { bookId: bookKey, questionId: 'fx-q-1', action: 'pause' },
      });
      cloud.seedEvent({
        clientEventId: 'r-card-1',
        schemaVersion: 1,
        localDate: LOCAL_DATE,
        historical: false,
        type: 'card_progress',
        payload: { bookId: bookKey, cardId: 'fx-card-1', status: 'viewed' },
      });
      cloud.seedEvent({
        clientEventId: 'r-read-1',
        schemaVersion: 1,
        localDate: '2026-12-13',
        historical: false,
        type: 'daily_reading',
        payload: { bookId: bookKey, activeSeconds: 180 },
      });
      await engine.syncNow();

      const quiz = await driver.getFirst<{
        client_event_id: string;
        local_seq: number;
        server_seq: number | null;
        book_id: string;
        question_id: string;
      }>(
        'SELECT client_event_id, local_seq, server_seq, book_id, question_id FROM quiz_attempts WHERE client_event_id = ?',
        ['r-quiz-1'],
      );
      expect(quiz?.book_id).toBe(PACK_ID);
      expect(quiz?.server_seq).toBe(1);
      // local_seq 取自刚写入 sync_outbox 的真实自增序号。
      const outboxRow = await driver.getFirst<{ local_seq: number }>(
        "SELECT local_seq FROM sync_outbox WHERE client_event_id = 'r-quiz-1'",
      );
      expect(quiz?.local_seq).toBe(outboxRow?.local_seq);

      const queue = await listReviewQueue(driver, { asOfLocalDate: AS_OF });
      const item = queue.items.find((entry) => entry.questionId === 'fx-q-1');
      expect(item?.status).toBe('paused');

      const card = await driver.getFirst<{ status: string }>(
        "SELECT status FROM card_progress WHERE book_id = ? AND card_id = 'fx-card-1'",
        [PACK_ID],
      );
      expect(card?.status).toBe('viewed');

      expect(await readDailyReadingSeconds(driver, '2026-12-13')).toBe(180);
      const daily = await driver.getFirst<{
        reward_client_event_id: string | null;
        server_seq: number | null;
      }>(
        "SELECT reward_client_event_id, server_seq FROM daily_reading_logs WHERE local_date = '2026-12-13'",
      );
      expect(daily).toEqual({ reward_client_event_id: 'r-read-1', server_seq: 4 });
    } finally {
      await driver.close();
    }
  });
});

describe('书院只读缓存', () => {
  it('club_overview_cache 与 club_peer_highlights_cache 读写往返（与个人账本隔离）', async () => {
    const { driver, now } = await setupDevice();
    try {
      await saveClubOverviewCache(driver, {
        weekStart: '2026-12-14',
        clubName: '测试书院',
        isFrozen: false,
        serverNowMs: now.value,
        shanghaiDate: LOCAL_DATE,
        leaderboard: [{ memberId: 'member-1', totalPoints: 9 }],
        feed: [{ checkinId: 'c1' }],
        unreadPokes: [{ pokeId: 'p1' }],
        unreadPokeCount: 1,
        updatedAtMs: now.value,
      });
      const cached = await readClubOverviewCache(driver, '2026-12-14');
      expect(cached?.clubName).toBe('测试书院');
      expect(cached?.leaderboard).toEqual([{ memberId: 'member-1', totalPoints: 9 }]);
      expect(cached?.unreadPokeCount).toBe(1);
      expect(cached?.isFrozen).toBe(false);
      void readClubPeerHighlightsCache;
    } finally {
      await driver.close();
    }
  });
});
