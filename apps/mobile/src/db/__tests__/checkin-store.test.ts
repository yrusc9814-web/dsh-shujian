/**
 * VAN-240 真 SQLite 集成测试：「书见于行」打卡原子落库。
 *
 * 断言：
 * - `action_checkins` 与 `sync_outbox` 在同一笔事务内成对出现；
 * - `sync_outbox` 事件类型为 `action_checkin`，载荷与业务行一致；
 * - 空备注省略 `note`，不写空串；
 * - 协议校验失败时整笔回滚（0 业务行 / 0 事件）。
 */
import { describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../driver';
import {
  bindLatestCheckinBook,
  BOOK_ACTION_ID,
  hasLocalCheckinSince,
  localDateOf,
  readCheckinHistory,
  writeBookActionCheckin,
} from '../checkin-store';
import { runLocalMigrations } from '../migrations';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

async function openMigratedDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return driver;
}

describe('VAN-240：书见于行打卡原子落库', () => {
  it('业务行与 outbox 事件成对写入，载荷一致', async () => {
    const driver = await openMigratedDriver();
    try {
      const result = await writeBookActionCheckin(driver, '  读到一句好话  ', {
        nowMs: 1_700_000_000_000,
        localDate: '2026-12-13',
      });
      expect(result.localDate).toBe('2026-12-13');
      expect(result.localSeq).toBeGreaterThan(0);

      const checkin = await driver.getFirst<{
        client_event_id: string;
        local_seq: number;
        action_id: string;
        title: string;
        note: string | null;
        local_date: string;
        shared_to_club: number;
      }>(
        'SELECT client_event_id, local_seq, action_id, title, note, local_date, shared_to_club FROM action_checkins',
      );
      expect(checkin?.client_event_id).toBe(result.clientEventId);
      expect(checkin?.local_seq).toBe(result.localSeq);
      expect(checkin?.action_id).toBe(BOOK_ACTION_ID);
      expect(checkin?.title).toBe('读书打卡');
      expect(checkin?.note).toBe('读到一句好话');
      expect(checkin?.local_date).toBe('2026-12-13');
      expect(checkin?.shared_to_club).toBe(0);

      const outbox = await driver.getFirst<{
        client_event_id: string;
        event_type: string;
        local_date: string;
        payload_json: string;
        schema_version: number;
      }>('SELECT client_event_id, event_type, local_date, payload_json, schema_version FROM sync_outbox');
      expect(outbox?.client_event_id).toBe(result.clientEventId);
      expect(outbox?.event_type).toBe('action_checkin');
      expect(outbox?.local_date).toBe('2026-12-13');
      expect(outbox?.schema_version).toBeGreaterThan(0);
      const payload = JSON.parse(outbox?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload['actionId']).toBe(BOOK_ACTION_ID);
      expect(payload['note']).toBe('读到一句好话');
      expect(payload['sharedToClub']).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('空备注省略 note 字段，业务行写 NULL', async () => {
    const driver = await openMigratedDriver();
    try {
      await writeBookActionCheckin(driver, '   ', { localDate: '2026-12-14' });
      const checkin = await driver.getFirst<{ note: string | null }>(
        'SELECT note FROM action_checkins',
      );
      expect(checkin?.note).toBeNull();
      const outbox = await driver.getFirst<{ payload_json: string }>(
        'SELECT payload_json FROM sync_outbox',
      );
      const payload = JSON.parse(outbox?.payload_json ?? '{}') as Record<string, unknown>;
      expect(Object.hasOwn(payload, 'note')).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('非法本地日期让整笔事务回滚：0 业务行 / 0 事件', async () => {
    const driver = await openMigratedDriver();
    try {
      let caught = false;
      try {
        await writeBookActionCheckin(driver, '随便', { localDate: '2026-13-40' });
      } catch {
        caught = true;
      }
      expect(caught).toBe(true);
      const counts = await driver.getFirst<{ checkins: number; outbox: number }>(
        `SELECT
           (SELECT COUNT(*) FROM action_checkins) AS checkins,
           (SELECT COUNT(*) FROM sync_outbox) AS outbox`,
      );
      expect(counts).toEqual({ checkins: 0, outbox: 0 });
    } finally {
      await driver.close();
    }
  });

  it('localDateOf 使用设备本地时区并固定两位月日', () => {
    const date = new Date(2026, 0, 5, 9, 30, 0);
    expect(localDateOf(date)).toBe('2026-01-05');
  });

  it('M-14：同日第 1 / 2 次各得 5 分，第 3 次起 0 分（记录与事件照常落库）', async () => {
    const driver = await openMigratedDriver();
    try {
      const localDate = '2026-12-14';
      const first = await writeBookActionCheckin(driver, '第一次', { localDate, nowMs: 1_000 });
      expect(first.awardedPoints).toBe(5);
      const second = await writeBookActionCheckin(driver, '', { localDate, nowMs: 2_000 });
      expect(second.awardedPoints).toBe(5);
      const third = await writeBookActionCheckin(driver, '第三次', { localDate, nowMs: 3_000 });
      expect(third.awardedPoints).toBe(0);
      const fourth = await writeBookActionCheckin(driver, '第四次', { localDate, nowMs: 4_000 });
      expect(fourth.awardedPoints).toBe(0);

      // 记录与同步事件一律照常落库：封顶只是「不发分」，不是「不记账」。
      const rows = await driver.getAll<{ readonly note: string | null }>(
        'SELECT note FROM action_checkins WHERE local_date = ? ORDER BY created_at_ms ASC',
        [localDate],
      );
      expect(rows).toHaveLength(4);
      expect(rows.map((row) => row.note)).toEqual(['第一次', null, '第三次', '第四次']);
      const events = await driver.getAll<{ readonly event_type: string }>(
        "SELECT event_type FROM sync_outbox WHERE event_type = 'action_checkin'",
      );
      expect(events).toHaveLength(4);

      // 换一天重新计数：前两次仍各得 5 分。
      const nextDay = await writeBookActionCheckin(driver, '隔天', {
        localDate: '2026-12-15',
        nowMs: 5_000,
      });
      expect(nextDay.awardedPoints).toBe(5);

      // historical = 1 的历史行不占当日名额（本日已有 4 条，仍应为 0）。
      await driver.run(
        `INSERT INTO action_checkins (
           client_event_id, local_seq, action_id, title, note,
           shared_to_club, local_date, historical, created_at_ms
         ) VALUES ('hist-1', 999, 'book_action', '书见于行', NULL, 0, ?, 1, 10)`,
        [localDate],
      );
      const afterHistorical = await writeBookActionCheckin(driver, '同日后补', {
        localDate,
        nowMs: 6_000,
      });
      expect(afterHistorical.awardedPoints).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('M-14：历史行不占当日名额（当日只有 historical 时仍可拿满前两次）', async () => {
    const driver = await openMigratedDriver();
    try {
      const localDate = '2026-12-16';
      await driver.run(
        `INSERT INTO action_checkins (
           client_event_id, local_seq, action_id, title, note,
           shared_to_club, local_date, historical, created_at_ms
         ) VALUES ('hist-2', 998, 'book_action', '书见于行', NULL, 0, ?, 1, 10)`,
        [localDate],
      );
      const first = await writeBookActionCheckin(driver, '第一条', { localDate, nowMs: 1_000 });
      const second = await writeBookActionCheckin(driver, '第二条', { localDate, nowMs: 2_000 });
      expect([first.awardedPoints, second.awardedPoints]).toEqual([5, 5]);
    } finally {
      await driver.close();
    }
  });
});

describe('T-M5-UX2 F1：我的打卡本地回看', () => {
  it('按日期倒序返回自己的打卡，真实带出 shared_to_club 与关联书名', async () => {
    const driver = await openMigratedDriver();
    try {
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, imported_at_ms, updated_at_ms)
         VALUES ('book-shan', 'txt', 'literary', '山月记', '中岛敦', 1, 1)`,
      );
      await writeBookActionCheckin(driver, '昨天这条只有自己看', {
        localDate: '2026-12-21',
        nowMs: 1_000,
        sharedToClub: false,
      });
      const target = await writeBookActionCheckin(driver, '今天这条分享给书友', {
        localDate: '2026-12-22',
        nowMs: 2_000,
        sharedToClub: true,
      });
      await driver.run('UPDATE action_checkins SET book_id = ? WHERE client_event_id = ?', [
        'book-shan',
        target.clientEventId,
      ]);
      // 历史归档行不进入回看。
      await driver.run(
        `INSERT INTO action_checkins (
           client_event_id, local_seq, action_id, title, note,
           shared_to_club, local_date, historical, created_at_ms
         ) VALUES ('hist-old', 999, 'book_action', '读书打卡', '旧数据', 1, '2026-12-20', 1, 10)`,
      );

      const rows = await readCheckinHistory(driver);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({
        clientEventId: target.clientEventId,
        localDate: '2026-12-22',
        bookId: 'book-shan',
        bookTitle: '山月记',
        note: '今天这条分享给书友',
        sharedToClub: true,
        createdAtMs: 2_000,
      });
      expect(rows[1]).toMatchObject({
        localDate: '2026-12-21',
        bookTitle: null,
        note: '昨天这条只有自己看',
        sharedToClub: false,
      });
    } finally {
      await driver.close();
    }
  });

  it('同一天多条按写入时间倒序；limit 生效', async () => {
    const driver = await openMigratedDriver();
    try {
      await writeBookActionCheckin(driver, '早', { localDate: '2026-12-22', nowMs: 1_000 });
      await writeBookActionCheckin(driver, '晚', { localDate: '2026-12-22', nowMs: 2_000 });
      const all = await readCheckinHistory(driver);
      expect(all.map((row) => row.note)).toEqual(['晚', '早']);
      const limited = await readCheckinHistory(driver, { limit: 1 });
      expect(limited.map((row) => row.note)).toEqual(['晚']);
    } finally {
      await driver.close();
    }
  });

  it('bindLatestCheckinBook 只关联本次新写入且未关联书目的那条', async () => {
    const driver = await openMigratedDriver();
    try {
      await driver.run(
        `INSERT INTO books (id, source_type, kind, title, author, imported_at_ms, updated_at_ms)
         VALUES ('book-shan', 'txt', 'literary', '山月记', '中岛敦', 1, 1)`,
      );
      await writeBookActionCheckin(driver, '旧打卡', { localDate: '2026-12-22', nowMs: 1_000 });
      const sinceMs = 1_500;
      await writeBookActionCheckin(driver, '新打卡', { localDate: '2026-12-22', nowMs: 2_000 });

      const bound = await bindLatestCheckinBook(driver, {
        bookId: 'book-shan',
        sinceMs,
        localDate: '2026-12-22',
      });
      expect(bound).toBe(true);

      const rows = await readCheckinHistory(driver);
      expect(rows[0]?.note).toBe('新打卡');
      expect(rows[0]?.bookTitle).toBe('山月记');
      expect(rows[1]?.note).toBe('旧打卡');
      expect(rows[1]?.bookTitle).toBeNull();

      // 没有本次新写入的行时不再改动旧行。
      const again = await bindLatestCheckinBook(driver, {
        bookId: 'book-shan',
        sinceMs: 9_999,
        localDate: '2026-12-22',
      });
      expect(again).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('hasLocalCheckinSince 区分本次写入与未写入', async () => {
    const driver = await openMigratedDriver();
    try {
      expect(
        await hasLocalCheckinSince(driver, { sinceMs: 1_500, localDate: '2026-12-22' }),
      ).toBe(false);
      await writeBookActionCheckin(driver, '本次', { localDate: '2026-12-22', nowMs: 2_000 });
      expect(
        await hasLocalCheckinSince(driver, { sinceMs: 1_500, localDate: '2026-12-22' }),
      ).toBe(true);
      expect(
        await hasLocalCheckinSince(driver, { sinceMs: 2_500, localDate: '2026-12-22' }),
      ).toBe(false);
    } finally {
      await driver.close();
    }
  });
});
