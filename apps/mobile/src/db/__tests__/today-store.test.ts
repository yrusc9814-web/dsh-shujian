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
import { listBookFavoriteHighlights } from '../highlight-store';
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

      // 造两条真实业务写入：打卡 + 阅读 180s。
      await writeBookActionCheckin(driver, '把书里的方法用在今天的会议里', {
        localDate: AS_OF,
        nowMs: 1_700_001_000_000,
      });
      await recordActiveReadingTime(driver, {
        bookId,
        localDate: AS_OF,
        deltaSeconds: TODAY_READING_TARGET_SECONDS,
        nowMs: 1_700_001_100_000,
      });

      const records = await readOrderedRecordsForAssert(driver);
      const events = syncRecordsToDailyScoreEvents(records);
      const daily = computeDailyScore(events);
      const weekly = computeWeeklyScoreSummary(events, toShanghaiWeekStart(AS_OF));

      const snapshot = await readTodaySnapshot(driver, { asOfLocalDate: AS_OF });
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

  it('readLocalSyncStatus 反映 outbox / ack / 设备 id', async () => {
    const driver = await openDemoDriver();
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
