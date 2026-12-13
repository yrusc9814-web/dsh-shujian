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
import { BOOK_ACTION_ID, localDateOf, writeBookActionCheckin } from '../checkin-store';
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
      expect(checkin?.title).toBe('书见于行');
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
});
