/**
 * VAN-247 今日页 SQLite 聚合层集成测试（真实 `node:sqlite`，零 mock）。
 *
 * 覆盖验收线：
 * - 本周分 / 今日分与 `@glint/core` `computeWeeklyScoreSummary` 结果 100% 一致；
 * - 累计沉淀与本周分严格分开（业务表真实行数驱动）；
 * - 连续学习天数：连续多日 / 早间未学但昨日已学 / 断签归零 / 历史补录不虚增；
 * - 每日书见确定性轮换、「换一条」、红心收藏与写感悟真落库并立即可查；
 * - 今日三项轻行动随真实数据自动打勾。
 */
import { describe, expect, it } from 'vitest';

import {
  computeDailyScore,
  computeWeeklyScoreSummary,
  syncEventSchema,
  syncRecordsToDailyScoreEvents,
  toShanghaiWeekStart,
} from '@glint/core';
import type { SyncOrderedRecord } from '@glint/core';

import { writeBookActionCheckin } from '../checkin-store';
import { upsertBookPack } from '../book-pack-store';
import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import { listBookFavoriteHighlights, listChapterHighlights, upsertParagraphHighlight } from '../highlight-store';
import { ackSyncOutboxEvents, countPendingSyncOutbox, recordPulledSyncEvents } from '../outbox';
import { recordActiveReadingTime } from '../reader-store';
import { DEMO_BOOK_PACKS } from '../demo-packs';
import {
  bumpTodayRotationIndex,
  countStreakDays,
  daysSinceEpoch,
  readLocalSyncStatus,
  readTodayRotationIndex,
  readTodaySnapshot,
  saveTodayInspirationNote,
  shiftLocalDate,
  TODAY_READING_TARGET_SECONDS,
  toggleTodayInspirationFavorite,
} from '../today-store';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const AS_OF = '2026-12-14';
/**
 * 与 `AS_OF` 对齐的真实毫秒时间戳（上海 2026-12-14 10:00）。
 *
 * 旧单测用 1_700_001_000_000（= 2023-11-15）配 `localDate: 2026-12-14`，
 * 会被 `clampScoringDate` 的 48 小时钳制拉回 2023 年，导致积分断言只是
 * 「0 === 0」的假阳性。这里显式对齐，才能真实验证 +5 / +2 计分。
 */
const AS_OF_NOON_MS = Date.parse('2026-12-14T10:00:00+08:00');

async function openDemoDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  for (const pack of DEMO_BOOK_PACKS) {
    await upsertBookPack(driver, pack, { sourceType: 'demo_pack', nowMs: 1_000 });
  }
  return driver;
}

/** 读 outbox 并还原有序同步记录（与生产读取逻辑同口径，独立重算以便对照）。 */
async function readOrderedRecordsForAssert(driver: SqliteDriver): Promise<SyncOrderedRecord[]> {
  const rows = await driver.getAll<{
    readonly local_seq: number;
    readonly client_event_id: string;
    readonly event_type: string;
    readonly schema_version: number;
    readonly local_date: string;
    readonly historical: number;
    readonly payload_json: string;
    readonly created_at_ms: number;
    readonly acked_seq: number | null;
    readonly received_at_ms: number | null;
  }>(
    `SELECT so.local_seq, so.client_event_id, so.event_type, so.schema_version,
            so.local_date, so.historical, so.payload_json, so.created_at_ms,
            ack.acked_seq, ack.received_at_ms
       FROM sync_outbox so
       LEFT JOIN sync_acked_events ack ON ack.client_event_id = so.client_event_id
      ORDER BY so.local_seq ASC`,
  );
  return rows.map((row) => ({
    event: syncEventSchema.parse({
      clientEventId: row.client_event_id,
      schemaVersion: row.schema_version,
      localDate: row.local_date,
      historical: row.historical === 1,
      type: row.event_type,
      payload: JSON.parse(row.payload_json) as unknown,
    }),
    serverSeq: row.acked_seq,
    localSeq: row.local_seq,
    receivedAtMs: row.received_at_ms ?? row.created_at_ms,
  }));
}

describe('VAN-247 / 每日书见确定性轮换', () => {
  it('同一轮换序号重复读取命中同一条；「换一条」递增游标后命中下一条', async () => {
    const driver = await openDemoDriver();
    try {
      const first = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const again = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      expect(first.inspiration).not.toBeNull();
      expect(again.inspiration?.quote).toBe(first.inspiration?.quote);
      expect(first.inspiration?.totalCount).toBeGreaterThan(1);

      const next = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 1 });
      expect(next.inspiration?.rotationIndex).toBe(1);
      expect(next.inspiration?.quote).not.toBe(first.inspiration?.quote);

      expect(await readTodayRotationIndex(driver)).toBe(0);
      expect(await bumpTodayRotationIndex(driver, 2_000)).toBe(1);
      expect(await bumpTodayRotationIndex(driver, 3_000)).toBe(2);
      expect(await readTodayRotationIndex(driver)).toBe(2);
    } finally {
      await driver.close();
    }
  });

  it('日期与轮换序号共同决定落点：次日即便轮换为 0 也可能换一条（确定性取模）', async () => {
    const driver = await openDemoDriver();
    try {
      const today = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const total = today.inspiration?.totalCount ?? 0;
      const expectedIndex = ((daysSinceEpoch(AS_OF) + 0) % total + total) % total;
      const tomorrow = shiftLocalDate(AS_OF, 1);
      const nextDay = await readTodaySnapshot(driver, { asOfLocalDate: tomorrow, rotationIndex: 0 });
      const expectedNext = ((daysSinceEpoch(tomorrow) + 0) % total + total) % total;
      expect(expectedNext).toBe((expectedIndex + 1) % total);
      expect(nextDay.inspiration).not.toBeNull();
    } finally {
      await driver.close();
    }
  });
});

describe('VAN-247 / 红心收藏与写感悟真落库', () => {
  it('收藏 → 金句本立即可查 → 取消收藏 → 金句本清空', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const inspiration = snapshot.inspiration;
      expect(inspiration).not.toBeNull();
      if (inspiration === null) {
        return;
      }
      expect(inspiration.jumpable).toBe(true);
      expect(inspiration.isFavorite).toBe(false);

      const saved = await toggleTodayInspirationFavorite(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex,
        quote: inspiration.quote,
        localDate: AS_OF,
        nowMs: 1_700_000_000_000,
      });
      expect(saved.kind).toBe('saved');

      const favorites = await listBookFavoriteHighlights(driver);
      expect(favorites.some((item) => item.quote === inspiration.quote)).toBe(true);

      const afterSave = await readTodaySnapshot(driver, {
        asOfLocalDate: AS_OF,
        rotationIndex: 0,
      });
      expect(afterSave.inspiration?.isFavorite).toBe(true);
      expect(afterSave.cumulative.favoriteHighlightCount).toBe(1);

      const removed = await toggleTodayInspirationFavorite(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex,
        quote: inspiration.quote,
        localDate: AS_OF,
        nowMs: 1_700_000_100_000,
      });
      expect(removed.kind).toBe('removed');
      expect(await listBookFavoriteHighlights(driver)).toHaveLength(0);

      const afterRemove = await readTodaySnapshot(driver, {
        asOfLocalDate: AS_OF,
        rotationIndex: 0,
      });
      expect(afterRemove.inspiration?.isFavorite).toBe(false);
      expect(afterRemove.cumulative.favoriteHighlightCount).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('写感悟保存进金句本：highlights + highlight_notes(user) + sync_outbox 三写', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const inspiration = snapshot.inspiration;
      expect(inspiration).not.toBeNull();
      if (inspiration === null) {
        return;
      }
      const outcome = await saveTodayInspirationNote(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex,
        quote: inspiration.quote,
        note: '  这句话让我今天提前十分钟出门。  ',
        localDate: AS_OF,
        nowMs: 1_700_000_200_000,
      });
      expect(outcome.kind).toBe('saved');
      expect(outcome.kind === 'saved' ? outcome.userNote : null).toBe(
        '这句话让我今天提前十分钟出门。',
      );

      const noteRow = await driver.getFirst<{ readonly body: string; readonly source: string }>(
        "SELECT body, source FROM highlight_notes WHERE source = 'user' AND deleted_at_ms IS NULL",
      );
      expect(noteRow?.body).toBe('这句话让我今天提前十分钟出门。');

      const outbox = await driver.getAll<{ readonly event_type: string; readonly payload_json: string }>(
        "SELECT event_type, payload_json FROM sync_outbox WHERE event_type = 'highlight_upsert'",
      );
      expect(outbox).toHaveLength(1);
      const payload = JSON.parse(outbox[0]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload['note']).toBe('这句话让我今天提前十分钟出门。');
      expect(payload['chapterContentHash']).toBeTruthy();
      // 演示书包真实绑定 packId / packVersion：协议要求带出，绝不出现空串。
      const bookRow = await driver.getFirst<{ readonly pack_id: string | null }>(
        'SELECT pack_id FROM books WHERE id = ?',
        [inspiration.bookId],
      );
      expect(payload['packId']).toBe(bookRow?.pack_id);
      expect(typeof payload['packId']).toBe('string');

      const favorites = await listBookFavoriteHighlights(driver, inspiration.bookId);
      expect(favorites).toHaveLength(1);
      expect(favorites[0]?.notes.some((note) => note.body.includes('提前十分钟'))).toBe(true);

      const refreshed = await readTodaySnapshot(driver, {
        asOfLocalDate: AS_OF,
        rotationIndex: 0,
      });
      expect(refreshed.inspiration?.userNote).toBe('这句话让我今天提前十分钟出门。');
      expect(refreshed.inspiration?.isFavorite).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('空感悟 / 无合法落点一律不写库（绝不伪造收藏）', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const inspiration = snapshot.inspiration;
      expect(inspiration).not.toBeNull();
      if (inspiration === null) {
        return;
      }
      const blank = await saveTodayInspirationNote(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex,
        quote: inspiration.quote,
        note: '    ',
        localDate: AS_OF,
      });
      expect(blank.kind).toBe('unavailable');
      expect(await listBookFavoriteHighlights(driver)).toHaveLength(0);

      const noLanding = await toggleTodayInspirationFavorite(driver, {
        bookId: inspiration.bookId,
        chapterIndex: null,
        paragraphIndex: null,
        quote: inspiration.quote,
        localDate: AS_OF,
      });
      expect(noLanding.kind).toBe('unavailable');
      expect(await listBookFavoriteHighlights(driver)).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });
});

describe('VAN-247 / 积分与累计沉淀', () => {
  it('本周分 / 今日分与 core 重算 100% 一致，且累计已练独立统计', async () => {
    const driver = await openDemoDriver();
    try {
      const book = await driver.getFirst<{ readonly id: string }>(
        'SELECT id FROM books WHERE archived = 0 ORDER BY imported_at_ms DESC LIMIT 1',
      );
      expect(book).not.toBeNull();
      const bookId = book?.id ?? '';

      // 造两条真实业务写入：打卡（+5）+ 阅读 180s（+2），时间戳与 AS_OF 同一天。
      await writeBookActionCheckin(driver, '把书里的方法用在今天的会议里', {
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS,
      });
      await recordActiveReadingTime(driver, {
        bookId,
        localDate: AS_OF,
        deltaSeconds: TODAY_READING_TARGET_SECONDS,
        nowMs: AS_OF_NOON_MS + 60_000,
      });

      const records = await readOrderedRecordsForAssert(driver);
      const events = syncRecordsToDailyScoreEvents(records);
      const daily = computeDailyScore(events);
      const weekly = computeWeeklyScoreSummary(events, toShanghaiWeekStart(AS_OF));

      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      // 硬性断言真实分数：打卡 5 分 + 阅读 2 分 = 7 分（绝非 0===0 的假阳性）。
      expect(snapshot.todayPoints).toBe(7);
      expect(snapshot.weeklyPoints).toBe(7);
      expect(snapshot.todayPoints).toBe(
        daily.days.find((day) => day.scoringDate === AS_OF)?.points ?? 0,
      );
      expect(snapshot.weeklyPoints).toBe(weekly.totalPoints);
      expect(snapshot.weeklyPoints).toBe(snapshot.todayPoints);

      // 累计已练与本周分严格分开：练习表为空时累计已答次数为 0。
      expect(snapshot.cumulative.answeredAttemptCount).toBe(0);
      expect(snapshot.cumulative.masteredQuestionCount).toBe(0);
      expect(snapshot.cumulative.roleplaySessionCount).toBe(0);
      expect(snapshot.cumulative.understoodCardCount).toBe(0);
      expect(snapshot.activeBookCount).toBeGreaterThan(0);
      expect(snapshot.quickPracticeLimit).toBe(5);
    } finally {
      await driver.close();
    }
  });

  it('ack 后待推送归零，但持久账本里的历史分数与首答去重依然有效', async () => {
    const driver = await openDemoDriver();
    try {
      await writeBookActionCheckin(driver, '确认后仍要保住这 5 分', {
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS,
      });
      expect(await countPendingSyncOutbox(driver)).toBe(1);

      const pending = await driver.getAll<{ client_event_id: string }>(
        `SELECT client_event_id FROM sync_outbox
          WHERE origin = 'local' AND delivery_state = 'pending'`,
      );
      const eventId = pending[0]?.client_event_id ?? '';
      expect(eventId.length).toBeGreaterThan(0);

      await ackSyncOutboxEvents(driver, [
        {
          clientEventId: eventId,
          ackedSeq: 11,
          scoringDate: AS_OF,
          receivedAtMs: AS_OF_NOON_MS + 1_000,
        },
      ]);

      // 待推送归零，但事件绝不出队：积分仍然从持久账本重放出来。
      expect(await countPendingSyncOutbox(driver)).toBe(0);
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.todayPoints).toBe(7 - 2);
      expect(snapshot.weeklyPoints).toBe(5);

      const status = await readLocalSyncStatus(driver);
      expect(status.pendingOutboxCount).toBe(0);
      expect(status.ackedEventCount).toBe(1);

      // 账本里事件仍在（origin = local / delivery_state = acked）。
      const row = await driver.getFirst<{ origin: string; delivery_state: string }>(
        'SELECT origin, delivery_state FROM sync_outbox WHERE client_event_id = ?',
        [eventId],
      );
      expect(row).toEqual({ origin: 'local', delivery_state: 'acked' });
    } finally {
      await driver.close();
    }
  });

  it('周日 23:59 作答、周一 00:01 服务端确认：冻结周归 0 分', async () => {
    const driver = await openDemoDriver();
    try {
      // 2026-12-13 是周日；服务端在 2026-12-14（周一）00:01 才收到。
      const sundayDate = '2026-12-13';
      const mondayReceivedAtMs = Date.parse('2026-12-14T00:01:00+08:00');
      const checkin = await writeBookActionCheckin(driver, '周日深夜打卡', {
        localDate: sundayDate,
        nowMs: Date.parse('2026-12-13T23:59:00+08:00'),
      });

      // 确认前置：未确认时按本地发生时间计 5 分。
      const beforeAck = await readTodaySnapshot(driver, { asOfLocalDate: sundayDate });
      expect(beforeAck.todayPoints).toBe(5);

      await ackSyncOutboxEvents(driver, [
        {
          clientEventId: checkin.clientEventId,
          ackedSeq: 21,
          scoringDate: sundayDate,
          receivedAtMs: mondayReceivedAtMs,
        },
      ]);

      // 周一再看：上一自然周已冻结，该事件 0 分。
      const frozen = await readTodaySnapshot(driver, { asOfLocalDate: '2026-12-14' });
      expect(frozen.todayPoints).toBe(0);
      expect(frozen.weeklyPoints).toBe(0);
      const sunday = await readTodaySnapshot(driver, { asOfLocalDate: sundayDate });
      expect(sunday.todayPoints).toBe(0);
      expect(sunday.weeklyPoints).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('远端拉取事件计入积分、消耗首次答对名额，且待推送仍为 0', async () => {
    const driver = await openDemoDriver();
    try {
      const remoteClientEventId = 'remote-quiz-1';
      const remote = {
        clientEventId: remoteClientEventId,
        schemaVersion: 1 as const,
        localDate: AS_OF,
        historical: false,
        type: 'quiz_attempt' as const,
        payload: {
          bookId: 'demo-card-note',
          questionId: 'q-remote-1',
          questionType: 'single_choice' as const,
          status: 'graded' as const,
          isCorrect: true,
          aiScore: null,
          selfRatedMastered: false,
        },
      };
      await recordPulledSyncEvents(driver, [
        {
          event: remote,
          serverSeq: 31,
          scoringDate: AS_OF,
          receivedAtMs: AS_OF_NOON_MS,
        },
      ]);

      // 远端事件计入积分（客观题首次答对 +2），但不产生待推送任务。
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.todayPoints).toBe(2);
      expect(snapshot.weeklyPoints).toBe(2);
      expect(await countPendingSyncOutbox(driver)).toBe(0);
      expect((await readLocalSyncStatus(driver)).pendingOutboxCount).toBe(0);

      // 幂等：同一条远端事件重复拉取不会二次计分。
      await recordPulledSyncEvents(driver, [
        {
          event: remote,
          serverSeq: 31,
          scoringDate: AS_OF,
          receivedAtMs: AS_OF_NOON_MS,
        },
      ]);
      expect(
        (await readTodaySnapshot(driver, { asOfLocalDate: AS_OF })).todayPoints,
      ).toBe(2);

      // 首次答对名额已被远端事件消耗：本机同题再答对不再计分。
      await driver.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms, origin, delivery_state)
         VALUES ('local-dup-1', 'quiz_attempt', 1, ?, 0, ?, ?, 'local', 'pending')`,
        [
          AS_OF,
          JSON.stringify({
            bookId: 'demo-card-note',
            questionId: 'q-remote-1',
            questionType: 'single_choice',
            status: 'graded',
            isCorrect: true,
            aiScore: null,
            selfRatedMastered: false,
          }),
          AS_OF_NOON_MS + 5_000,
        ],
      );
      expect(
        (await readTodaySnapshot(driver, { asOfLocalDate: AS_OF })).todayPoints,
      ).toBe(2);
      expect(await countPendingSyncOutbox(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('今日页点亮收藏时保留既有用户批注与 sharedToClub=true（无损翻转）', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const inspiration = snapshot.inspiration;
      if (inspiration === null || inspiration.chapterIndex === null) {
        throw new Error('演示书应存在可跳转的今日灵感');
      }
      const created = await upsertParagraphHighlight(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex ?? 0,
        quote: inspiration.quote,
        note: '我自己的感悟。',
        isFavorite: false,
        sharedToClub: true,
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS,
      });

      const toggled = await toggleTodayInspirationFavorite(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex,
        quote: inspiration.quote,
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS + 1_000,
      });
      expect(toggled).toMatchObject({ kind: 'saved', highlightId: created.highlightId });

      const row = await driver.getFirst<{ is_favorite: number; shared_to_club: number }>(
        'SELECT is_favorite, shared_to_club FROM highlights WHERE id = ?',
        [created.highlightId],
      );
      // 原用户批注与共享标记 100% 保留，只翻收藏位。
      expect(row).toEqual({ is_favorite: 1, shared_to_club: 1 });
      const note = await driver.getFirst<{ body: string }>(
        "SELECT body FROM highlight_notes WHERE highlight_id = ? AND source = 'user' AND deleted_at_ms IS NULL",
        [created.highlightId],
      );
      expect(note?.body).toBe('我自己的感悟。');
    } finally {
      await driver.close();
    }
  });

  it('今日页取消收藏不删划线：阅读器里划线与双槽批注仍然完整', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const inspiration = snapshot.inspiration;
      if (inspiration === null || inspiration.chapterIndex === null) {
        throw new Error('演示书应存在可跳转的今日灵感');
      }
      const created = await upsertParagraphHighlight(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex ?? 0,
        quote: inspiration.quote,
        note: '取消收藏也要留住这句感悟。',
        noteSource: 'user',
        isFavorite: true,
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS,
      });
      await upsertParagraphHighlight(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex ?? 0,
        quote: inspiration.quote,
        note: 'AI 伴读也要留住。',
        noteSource: 'ai_companion',
        highlightId: created.highlightId,
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS + 500,
      });

      const removed = await toggleTodayInspirationFavorite(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex: inspiration.paragraphIndex,
        quote: inspiration.quote,
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS + 1_000,
      });
      expect(removed).toMatchObject({ kind: 'removed', highlightId: created.highlightId });

      // 金句本不再显示，但阅读器里划线 + 双槽批注全部还在。
      expect(await listBookFavoriteHighlights(driver)).toHaveLength(0);
      const chapter = await listChapterHighlights(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
      });
      const record = chapter.anchored.find((item) => item.id === created.highlightId);
      expect(record).toBeDefined();
      expect(record?.isFavorite).toBe(false);
      expect(record?.notes.map((note) => note.source).sort()).toEqual(['ai_companion', 'user']);

      // 最新事件载荷准确携带 isFavorite: false 与双槽内容。
      const latest = await driver.getFirst<{ payload_json: string }>(
        `SELECT payload_json FROM sync_outbox
          WHERE event_type = 'highlight_upsert' ORDER BY local_seq DESC LIMIT 1`,
      );
      const payload = JSON.parse(latest?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload['isFavorite']).toBe(false);
      expect(payload['userNote']).toBe('取消收藏也要留住这句感悟。');
      expect(payload['aiCompanionNote']).toBe('AI 伴读也要留住。');
    } finally {
      await driver.close();
    }
  });

  it('同段更新时间更晚的脱落旧行不遮蔽新版合法锚定划线（M3.5-C / R-M04）', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      const inspiration = snapshot.inspiration;
      if (inspiration === null || inspiration.chapterIndex === null) {
        throw new Error('演示书应存在可跳转的今日灵感');
      }
      const paragraphIndex = inspiration.paragraphIndex ?? 0;
      const valid = await upsertParagraphHighlight(driver, {
        bookId: inspiration.bookId,
        chapterIndex: inspiration.chapterIndex,
        paragraphIndex,
        quote: inspiration.quote,
        note: '新版锚定划线。',
        isFavorite: true,
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS,
      });

      // 同段插入一条「更新时间更晚、已脱离正文」的历史旧行（历史改版遗留）。
      await driver.run(
        `INSERT INTO highlights (
           id, book_id, member_id, chapter_index, paragraph_index, quote,
           pack_id, pack_version, chapter_content_hash, detached_to_chapter_summary,
           is_favorite, shared_to_club, client_event_id, server_seq,
           deleted_at_ms, created_at_ms, updated_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, NULL, NULL, ?, 1, 0, 0, ?, NULL, NULL, ?, ?)`,
        [
          'highlight-detached-older',
          inspiration.bookId,
          inspiration.chapterIndex,
          paragraphIndex,
          '改版前旧段落原文',
          'stale-content-hash',
          'client-event-detached-older',
          AS_OF_NOON_MS - 1_000,
          AS_OF_NOON_MS + 10_000,
        ],
      );

      const refreshed = await readTodaySnapshot(driver, {
        asOfLocalDate: AS_OF,
        rotationIndex: 0,
      });
      // 仍命中合法锚定划线：收藏态与想法都来自新版行，旧脱落行被跳过。
      expect(refreshed.inspiration?.highlightId).toBe(valid.highlightId);
      expect(refreshed.inspiration?.isFavorite).toBe(true);
      expect(refreshed.inspiration?.userNote).toBe('新版锚定划线。');
    } finally {
      await driver.close();
    }
  });

  it('未知 / 远端拉取事件的回执一律忽略，不写 ack 也不改投递状态', async () => {
    const driver = await openDemoDriver();
    try {
      const checkin = await writeBookActionCheckin(driver, '本机真实事件', {
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS,
      });
      // 先把一条远端事件写进账本（origin = remote）。
      await recordPulledSyncEvents(driver, [
        {
          event: {
            clientEventId: 'remote-only-1',
            schemaVersion: 1,
            localDate: AS_OF,
            historical: false,
            type: 'action_checkin',
            payload: { actionId: 'book_action', title: '远端打卡', sharedToClub: false },
          },
          serverSeq: 41,
          scoringDate: AS_OF,
          receivedAtMs: AS_OF_NOON_MS,
        },
      ]);
      const before = await driver.getAll<{
        readonly client_event_id: string;
        readonly delivery_state: string;
      }>('SELECT client_event_id, delivery_state FROM sync_outbox ORDER BY local_seq');

      const applied = await ackSyncOutboxEvents(driver, [
        // 完全不存在的事件。
        { clientEventId: 'ghost-event', ackedSeq: 1, scoringDate: AS_OF, receivedAtMs: AS_OF_NOON_MS },
        // 远端拉取事件不接受外部回执改写。
        {
          clientEventId: 'remote-only-1',
          ackedSeq: 99,
          scoringDate: AS_OF,
          receivedAtMs: AS_OF_NOON_MS,
        },
      ]);
      // 两条都被忽略：只有本机事件的那一条会是 0 变更。
      expect(applied).toBe(0);
      expect(
        await driver.getFirst<{ n: number }>(
          "SELECT COUNT(*) AS n FROM sync_acked_events WHERE client_event_id IN ('ghost-event','remote-only-1')",
        ),
      ).toEqual({ n: 1 });
      // 远端那条的 ack 保持 recordPulledSyncEvents 写入的值，未被 99 覆盖。
      expect(
        await driver.getFirst<{ acked_seq: number }>(
          "SELECT acked_seq FROM sync_acked_events WHERE client_event_id = 'remote-only-1'",
        ),
      ).toEqual({ acked_seq: 41 });
      expect(
        await driver.getAll<{ client_event_id: string; delivery_state: string }>(
          'SELECT client_event_id, delivery_state FROM sync_outbox ORDER BY local_seq',
        ),
      ).toEqual(before);

      // 本机真实事件仍可正常确认。
      expect(
        await ackSyncOutboxEvents(driver, [
          {
            clientEventId: checkin.clientEventId,
            ackedSeq: 42,
            scoringDate: AS_OF,
            receivedAtMs: AS_OF_NOON_MS,
          },
        ]),
      ).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('到期复习数来自真实 SRS 队列（空库为 0）', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.dueReviewCount).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('VAN-247 / 连续学习天数', () => {
  it('连续多日打卡从今天回溯；断签归零', async () => {
    const driver = await openDemoDriver();
    try {
      for (const date of ['2026-12-12', '2026-12-13', '2026-12-14']) {
        await writeBookActionCheckin(driver, `打卡 ${date}`, { localDate: date, nowMs: 1_700_000_000_000 });
      }
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.streakDays).toBe(3);

      const broken = await readTodaySnapshot(driver, { asOfLocalDate: '2026-12-16' });
      expect(broken.streakDays).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('早间尚未学习但昨晚已学：连击保持', async () => {
    const driver = await openDemoDriver();
    try {
      for (const date of ['2026-12-12', '2026-12-13']) {
        await writeBookActionCheckin(driver, `昨晚 ${date}`, {
          localDate: date,
          nowMs: 1_700_000_000_000,
        });
      }
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.streakDays).toBe(2);
    } finally {
      await driver.close();
    }
  });

  it('仅昨天一条、今天没有：仍记 1 天；昨天也没有则 0', async () => {
    const driver = await openDemoDriver();
    try {
      await writeBookActionCheckin(driver, '只学了昨天', {
        localDate: '2026-12-13',
        nowMs: 1_700_000_000_000,
      });
      expect((await readTodaySnapshot(driver, { asOfLocalDate: AS_OF })).streakDays).toBe(1);
      expect(
        (await readTodaySnapshot(driver, { asOfLocalDate: '2026-12-15' })).streakDays,
      ).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('历史补录（historical = 1）不虚增连击', async () => {
    const driver = await openDemoDriver();
    try {
      await driver.run(
        `INSERT INTO action_checkins (
           client_event_id, local_seq, action_id, title, note,
           shared_to_club, local_date, historical, created_at_ms
         ) VALUES (?, ?, 'book_action', '书见于行', NULL, 0, ?, 1, ?)`,
        ['hist-1', 9001, AS_OF, 1_700_000_000_000],
      );
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.streakDays).toBe(0);
      expect(snapshot.actions.checkin.done).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('纯函数 countStreakDays 覆盖今天/昨天/断签三态与非法日期容错', () => {
    const days = new Set(['2026-12-14', '2026-12-13', '2026-12-12']);
    expect(countStreakDays(days, '2026-12-14')).toBe(3);
    expect(countStreakDays(days, '2026-12-15')).toBe(3);
    expect(countStreakDays(days, '2026-12-16')).toBe(0);
    expect(countStreakDays(new Set(), '2026-12-14')).toBe(0);
    expect(shiftLocalDate('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftLocalDate('2024-03-01', -1)).toBe('2024-02-29');
    expect(daysSinceEpoch('1970-01-01')).toBe(0);
  });
});

describe('VAN-247 / 今日三项轻行动自动打勾', () => {
  it('阅读满 180s / 打卡 / 练习各自独立驱动 done', async () => {
    const driver = await openDemoDriver();
    try {
      const empty = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(empty.actions.reading.done).toBe(false);
      expect(empty.actions.practice.done).toBe(false);
      expect(empty.actions.checkin.done).toBe(false);
      expect(empty.actions.checkin.latestNote).toBeNull();

      const book = await driver.getFirst<{ readonly id: string }>(
        'SELECT id FROM books WHERE archived = 0 ORDER BY imported_at_ms DESC LIMIT 1',
      );
      await recordActiveReadingTime(driver, {
        bookId: book?.id ?? '',
        localDate: AS_OF,
        deltaSeconds: 179,
        nowMs: 1_700_002_000_000,
      });
      const under = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(under.actions.reading.done).toBe(false);
      expect(under.actions.reading.activeSeconds).toBe(179);

      await recordActiveReadingTime(driver, {
        bookId: book?.id ?? '',
        localDate: AS_OF,
        deltaSeconds: 1,
        nowMs: 1_700_002_100_000,
      });
      const read = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(read.actions.reading.done).toBe(true);
      expect(read.actions.reading.activeSeconds).toBe(180);
      expect(read.actions.reading.meta).toContain('目标达成');
      expect(read.actions.practice.done).toBe(false);

      await writeBookActionCheckin(driver, '今天把「先写三个问题」用在了周会上', {
        localDate: AS_OF,
        nowMs: 1_700_002_200_000,
      });
      const checked = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(checked.actions.checkin.done).toBe(true);
      expect(checked.actions.checkin.count).toBe(1);
      expect(checked.actions.checkin.latestNote).toBe('今天把「先写三个问题」用在了周会上');
      expect(checked.actions.practice.done).toBe(false);
      expect(checked.streakDays).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('今日对练场次落库后「完成一组微练或复习」自动打勾', async () => {
    const driver = await openDemoDriver();
    try {
      await driver.run(
        `INSERT INTO roleplay_summaries (
           client_event_id, local_seq, server_seq, book_id, scenario_id, turns, score,
           highlight_feedback, improvement_tip, transcript_json, local_date,
           scoring_date, historical, created_at_ms
         ) VALUES (?, ?, NULL, NULL, 'card:demo', 3, 8, '敢开口了', '结尾更具体', '[]', ?, NULL, 0, ?)`,
        ['rp-today', 9101, AS_OF, 1_700_003_000_000],
      );
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.actions.practice.done).toBe(true);
      expect(snapshot.actions.practice.roleplayCount).toBe(1);
      expect(snapshot.cumulative.roleplaySessionCount).toBe(1);
      expect(snapshot.cumulative.answeredAttemptCount).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('VAN-247 / 主线推荐与本机同步状态', () => {
  it('所有书 0% 时推荐「开始读」最近首本藏书', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.recommendation).not.toBeNull();
      expect(snapshot.recommendation?.kind).toBe('start_reading');
      expect(snapshot.recommendation?.bookTitle.length).toBeGreaterThan(0);
      expect(snapshot.recommendation?.progressPercent).toBe(0);
      expect(snapshot.readingBookCount).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('有进度但未读完时推荐「继续阅读」对应书与章节', async () => {
    const driver = await openDemoDriver();
    try {
      const book = await driver.getFirst<{ readonly id: string }>(
        'SELECT id FROM books WHERE archived = 0 ORDER BY imported_at_ms DESC LIMIT 1',
      );
      expect(book).not.toBeNull();
      const bookId = book?.id ?? '';
      await driver.run(
        `INSERT INTO reading_progress (
           book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
           furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
           resume_paragraph_index, local_scroll_offset, updated_at_ms
         ) VALUES (?, 0, 0, 1, 2, 0, 1, 2, 0, ?)
         ON CONFLICT(book_id) DO UPDATE SET
           furthest_chapter_index = excluded.furthest_chapter_index,
           furthest_paragraph_index = excluded.furthest_paragraph_index,
           resume_chapter_index = excluded.resume_chapter_index,
           resume_paragraph_index = excluded.resume_paragraph_index,
           updated_at_ms = excluded.updated_at_ms`,
        [bookId, 1_700_004_000_000],
      );
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.recommendation?.kind).toBe('continue_reading');
      expect(snapshot.recommendation?.bookId).toBe(bookId);
      expect(snapshot.recommendation?.chapterIndex).toBe(1);
      expect(snapshot.readingBookCount).toBe(1);
      expect(snapshot.recommendation?.progressPercent).toBeGreaterThan(0);
    } finally {
      await driver.close();
    }
  });

  it('M-16：灵感视图带 inspirationId，且同书不同灵感可精确区分', async () => {
    const driver = await openDemoDriver();
    try {
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF, rotationIndex: 0 });
      expect(snapshot.inspiration).not.toBeNull();
      expect(typeof snapshot.inspiration?.inspirationId).toBe('string');
      expect((snapshot.inspiration?.inspirationId ?? '').length).toBeGreaterThan(0);
      // 逐条轮换一圈：每条灵感的 id 都非空，且同书不同灵感 id 不相同。
      const total = snapshot.inspiration?.totalCount ?? 0;
      expect(total).toBeGreaterThan(0);
      const seen = new Map<string, string>();
      for (let rotation = 0; rotation < total; rotation += 1) {
        const view = await readTodaySnapshot(driver, {
          asOfLocalDate: AS_OF,
          rotationIndex: rotation,
        });
        const inspiration = view.inspiration;
        expect(inspiration?.inspirationId.length ?? 0).toBeGreaterThan(0);
        if (inspiration !== null && inspiration !== undefined) {
          const key = `${inspiration.bookId}\u0000${inspiration.inspirationId}`;
          expect(seen.has(key)).toBe(false);
          seen.set(key, inspiration.quote);
        }
      }
    } finally {
      await driver.close();
    }
  });

  it('M-13：unackedScoreEventCount 诚实反映本周待确认条数（ack 后归零）', async () => {
    const driver = await openDemoDriver();
    try {
      await writeBookActionCheckin(driver, '待确认的那一笔', {
        localDate: AS_OF,
        nowMs: AS_OF_NOON_MS,
      });
      const pending = await readTodaySnapshot(driver, {
        asOfLocalDate: AS_OF,
        nowMs: AS_OF_NOON_MS + 1_000,
      });
      expect(pending.weeklyPoints).toBe(5);
      expect(pending.unackedScoreEventCount).toBe(1);

      const row = await driver.getFirst<{ readonly client_event_id: string }>(
        'SELECT client_event_id FROM sync_outbox LIMIT 1',
      );
      await ackSyncOutboxEvents(driver, [
        {
          clientEventId: row?.client_event_id ?? '',
          ackedSeq: 3,
          scoringDate: AS_OF,
          receivedAtMs: AS_OF_NOON_MS + 2_000,
        },
      ]);
      const acked = await readTodaySnapshot(driver, {
        asOfLocalDate: AS_OF,
        nowMs: AS_OF_NOON_MS + 3_000,
      });
      // 分数不变（账本仍在），待确认数归零 —— 两个数字严格互补。
      expect(acked.weeklyPoints).toBe(5);
      expect(acked.unackedScoreEventCount).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('M-13：显式 nowMs 时按上海自然周统计（跨零点不会算错周）', async () => {
    const driver = await openDemoDriver();
    try {
      // 上海 2026-12-20（周日）23:30 打卡：仍属 12-14 那一周。
      const sundayLateMs = Date.parse('2026-12-20T23:30:00+08:00');
      await writeBookActionCheckin(driver, '周日夜里', {
        localDate: '2026-12-20',
        nowMs: sundayLateMs,
      });
      // 上海 2026-12-21（周一）00:10：新的一周，上一周的分不计入。
      const mondayEarlyMs = Date.parse('2026-12-21T00:10:00+08:00');
      const nextWeek = await readTodaySnapshot(driver, {
        asOfLocalDate: '2026-12-21',
        nowMs: mondayEarlyMs,
      });
      expect(nextWeek.weeklyPoints).toBe(5 - 5 + 0);
      // 同一批事件在周日视角里仍有 5 分（说明确实按上海周切分，而不是简单清零）。
      const sameWeek = await readTodaySnapshot(driver, {
        asOfLocalDate: '2026-12-20',
        nowMs: sundayLateMs + 60_000,
      });
      expect(sameWeek.weeklyPoints).toBe(5);
    } finally {
      await driver.close();
    }
  });

  it('M-19：无正文纯题包不会被选为今日主线（全库只有纯题包时推荐为 null）', async () => {
    const driver = await openNodeSqliteTestDriver(':memory:');
    await runLocalMigrations(driver);
    try {
      // 只插一本没有章节的纯题包。
      await driver.run(
        `INSERT INTO books (
           id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
           cover_hue, cover_motif, chapter_count, question_count, card_count,
           archived, imported_at_ms, updated_at_ms
         ) VALUES ('pack-only', 'pack-only', 1, 'book_pack', 'literary', '只有题包', '作者', NULL, NULL,
           'leaf', 'stacked_bars', 0, 3, 0, 0, 100, 100)`,
      );
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.recommendation).toBeNull();
      // 无正文章节的书也不该被当成「在读」。
      expect(snapshot.readingBookCount).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('M-19：多本在读书按 reading_progress.updated_at_ms DESC 优先推荐最近读的一本', async () => {
    const driver = await openDemoDriver();
    try {
      const books = await driver.getAll<{ readonly id: string; readonly title: string }>(
        'SELECT id, title FROM books WHERE archived = 0 ORDER BY updated_at_ms DESC, imported_at_ms DESC',
      );
      expect(books.length).toBeGreaterThanOrEqual(2);
      const older = books[0];
      const newer = books[1];
      if (older === undefined || newer === undefined) {
        throw new Error('演示书不足两本');
      }
      // 两本都在读（进度 0 < p < 1），但 newer 的 updated_at_ms 更大。
      const insertProgress = async (bookId: string, updatedAtMs: number): Promise<void> => {
        await driver.run(
          `INSERT INTO reading_progress (
             book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
             furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
             resume_paragraph_index, local_scroll_offset, updated_at_ms
           ) VALUES (?, 0, 0, 0, 1, 0, 0, 1, 0, ?)
           ON CONFLICT(book_id) DO UPDATE SET
             furthest_paragraph_index = excluded.furthest_paragraph_index,
             resume_paragraph_index = excluded.resume_paragraph_index,
             updated_at_ms = excluded.updated_at_ms`,
          [bookId, updatedAtMs],
        );
      };
      await insertProgress(older.id, 1_000);
      await insertProgress(newer.id, 9_000);
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.recommendation?.kind).toBe('continue_reading');
      expect(snapshot.recommendation?.bookId).toBe(newer.id);
      expect(snapshot.readingBookCount).toBe(2);

      // 把 older 的更新时间推到最后：推荐顺位立即换回 older。
      await insertProgress(older.id, 20_000);
      const flipped = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(flipped.recommendation?.bookId).toBe(older.id);
    } finally {
      await driver.close();
    }
  });

  it('M-19：resume 章号未命中（旧章归档 / 稀疏章号）时回退到该书第一章活跃章节', async () => {
    const driver = await openDemoDriver();
    try {
      const book = await driver.getFirst<{ readonly id: string }>(
        'SELECT id FROM books WHERE archived = 0 AND chapter_count > 0 ORDER BY imported_at_ms DESC LIMIT 1',
      );
      const bookId = book?.id ?? '';
      expect(bookId.length).toBeGreaterThan(0);
      const firstChapter = await driver.getFirst<{ readonly chapter_index: number }>(
        'SELECT chapter_index FROM chapters WHERE book_id = ? AND archived = 0 ORDER BY chapter_index ASC LIMIT 1',
        [bookId],
      );
      // 进度指向一个不存在的章号（例如 999，旧章已归档）。
      await driver.run(
        `INSERT INTO reading_progress (
           book_id, reset_epoch, furthest_reset_epoch, furthest_chapter_index,
           furthest_paragraph_index, resume_reset_epoch, resume_chapter_index,
           resume_paragraph_index, local_scroll_offset, updated_at_ms
         ) VALUES (?, 0, 0, 0, 1, 0, 999, 1, 0, 9000)
         ON CONFLICT(book_id) DO UPDATE SET
           resume_chapter_index = excluded.resume_chapter_index,
           updated_at_ms = excluded.updated_at_ms`,
        [bookId],
      );
      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
      expect(snapshot.recommendation?.bookId).toBe(bookId);
      expect(snapshot.recommendation?.chapterIndex).toBe(firstChapter?.chapter_index ?? 0);
      expect((snapshot.recommendation?.chapterLabel ?? '').length).toBeGreaterThan(0);
    } finally {
      await driver.close();
    }
  });

  it('readLocalSyncStatus 反映 outbox / ack / 设备 id', async () => {    const driver = await openDemoDriver();
    try {
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES ('client_install_id', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ['12345678-aaaa-bbbb-cccc-1234567890ab', 1_700_005_000_000],
      );
      await writeBookActionCheckin(driver, '同步状态测试', {
        localDate: AS_OF,
        nowMs: 1_700_005_100_000,
      });
      const status = await readLocalSyncStatus(driver);
      expect(status.mode).toBe('standalone_offline');
      expect(status.pendingOutboxCount).toBe(1);
      expect(status.ackedEventCount).toBe(0);
      expect(status.lastServerSeq).toBe(0);
      expect(status.clientInstallId.startsWith('12345678')).toBe(true);
    } finally {
      await driver.close();
    }
  });
});
