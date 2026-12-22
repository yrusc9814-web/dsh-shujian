/**
 * T-M5-UX1-FIX-A-round2 第 2 项复现测试：
 * 飞行模式下打卡（本地保存成功、提示「本周还有 1 条积分在本机等确认」），
 * 恢复联网后必须能自动触发同步：事件推送并确认、待同步提示消失。
 *
 * 修复前缺失：今日页打卡落库后没有任何后台同步触发；恢复联网 / 杀进程重进 /
 * 书院页刷新也不会检查并补传 pending outbox，事件一直停在 `sync_outbox` 里。
 */
import { describe, expect, it, vi } from 'vitest';

import { writeBookActionCheckin } from '../../db/checkin-store';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  countPendingSyncOutbox,
  executeAtomicSyncWrite,
  listPendingSyncOutbox,
} from '../../db/outbox';
import { readTodaySnapshot } from '../../db/today-store';
import { bindClubSession } from '../club-config-store';
import { syncClubNow } from '../club-session-service';
import {
  createDriverPendingSyncScheduler,
  createPendingSyncScheduler,
  flushPendingSyncOnce,
} from '../pending-sync';
import { FakeCloud, MemorySecretStore } from './helpers';

const TOKEN = 'club-token-abcdefghijklmnopqrstuvwxyz123456';
const NOW_MS = Date.parse('2026-12-22T10:00:00+08:00');
const LOCAL_DATE = '2026-12-22';
const MEMBER = {
  memberId: 'member-offline',
  displayName: '离线书友',
  role: 'member',
  avatarHue: 120,
  clubName: '测试书院',
  expiresAtMs: 1_900_000_000_000,
} as const;

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

interface Device {
  readonly driver: NodeDriver;
  readonly secrets: MemorySecretStore;
  readonly cloud: FakeCloud;
  setOnline(online: boolean): void;
  readonly fetchImpl: typeof fetch;
}

/** 打开内存库，绑定书院并完成首次密封（模拟已入院的正常设备）。 */
async function openJoinedDevice(): Promise<Device> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  const secrets = new MemorySecretStore();
  await bindClubSession(driver, secrets, {
    serverUrl: 'https://club.example.com',
    token: TOKEN,
    member: MEMBER,
    nowMs: NOW_MS,
  });
  const cloud = new FakeCloud(TOKEN, () => NOW_MS);
  let online = true;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!online) {
      throw new TypeError('offline');
    }
    return cloud.fetchImpl(input, init);
  }) as typeof fetch;
  // 首次同步完成 bootstrap 密封。
  const first = await syncClubNow(driver, secrets, {
    fetchImpl,
    now: () => NOW_MS,
  });
  expect(first.status).toBe('synced');
  return {
    driver,
    secrets,
    cloud,
    fetchImpl,
    setOnline(next: boolean) {
      online = next;
    },
  };
}

async function readToday(device: Device) {
  return readTodaySnapshot(device.driver, {
    asOfLocalDate: LOCAL_DATE,
    nowMs: NOW_MS,
  });
}

describe('飞行模式打卡 → 恢复联网自动补传', () => {
  it('离线打卡后恢复联网触发同步：事件推送并确认、outbox 保留 acked 行、待同步提示消失', async () => {
    const device = await openJoinedDevice();
    try {
      // 1. 飞行模式：本地打卡落库（本地得分 +5、出现「待确认」）。
      device.setOnline(false);
      const written = await writeBookActionCheckin(device.driver, '飞行模式下打的卡', {
        localDate: LOCAL_DATE,
        nowMs: NOW_MS,
      });
      expect(written.awardedPoints).toBe(5);
      expect(await countPendingSyncOutbox(device.driver)).toBe(1);
      const offlineSnapshot = await readToday(device);
      expect(offlineSnapshot.weeklyPoints).toBe(5);
      expect(offlineSnapshot.unackedScoreEventCount).toBe(1);

      // 离线时触发一次：返回 offline，事件仍在等待。
      const first = await flushPendingSyncOnce(device.driver, device.secrets, {
        fetchImpl: device.fetchImpl,
        now: () => NOW_MS,
      });
      expect(first.status).toBe('offline');
      expect(await countPendingSyncOutbox(device.driver)).toBe(1);
      expect(device.cloud.events).toHaveLength(0);

      // 2. 关掉飞行模式：恢复联网后触发同步 → 事件被推送并确认。
      device.setOnline(true);
      const synced = await flushPendingSyncOnce(device.driver, device.secrets, {
        fetchImpl: device.fetchImpl,
        now: () => NOW_MS,
      });
      expect(synced.status).toBe('synced');
      expect(synced.pushedEvents).toBe(1);
      expect(await countPendingSyncOutbox(device.driver)).toBe(0);

      const pushed = device.cloud.events.filter((row) => row.event.type === 'action_checkin');
      expect(pushed).toHaveLength(1);
      expect(pushed[0]?.clientEventId).toBe(written.clientEventId);
      expect(pushed[0]?.event.historical).toBe(false);

      // 红线：sync_outbox / sync_acked_events 不删行，只把状态置为 acked。
      const outboxRow = await device.driver.getFirst<{
        readonly delivery_state: string;
        readonly client_event_id: string;
      }>('SELECT delivery_state, client_event_id FROM sync_outbox WHERE client_event_id = ?', [
        written.clientEventId,
      ]);
      expect(outboxRow?.delivery_state).toBe('acked');
      const ackedRow = await device.driver.getFirst<{ readonly client_event_id: string }>(
        'SELECT client_event_id FROM sync_acked_events WHERE client_event_id = ?',
        [written.clientEventId],
      );
      expect(ackedRow?.client_event_id).toBe(written.clientEventId);

      // 3. 同步完成后再读今日页：服务端已确认，待同步提示消失，积分保留。
      const onlineSnapshot = await readToday(device);
      expect(onlineSnapshot.weeklyPoints).toBe(5);
      expect(onlineSnapshot.unackedScoreEventCount).toBe(0);
    } finally {
      await device.driver.close();
    }
  });

  it('调度器：离线轮询失败不报错，恢复联网后下一次 tick 自动补传并刷新快照', async () => {
    const device = await openJoinedDevice();
    const { driver } = device;
    try {
      device.setOnline(false);
      await writeBookActionCheckin(driver, '离线打卡', {
        localDate: LOCAL_DATE,
        nowMs: NOW_MS,
      });
      expect((await readToday(device)).unackedScoreEventCount).toBe(1);

      const intervalCallbacks: Array<() => void> = [];
      let syncedCount = 0;
      const scheduler = createDriverPendingSyncScheduler({
        driver,
        secretStore: device.secrets,
        fetchImpl: device.fetchImpl,
        now: () => NOW_MS,
        intervalMs: 20_000,
        setIntervalImpl: ((callback: () => void) => {
          intervalCallbacks.push(callback);
          return intervalCallbacks.length as unknown as ReturnType<typeof setInterval>;
        }) as unknown as typeof setInterval,
        clearIntervalImpl: (() => undefined) as unknown as typeof clearInterval,
        onSynced: async () => {
          syncedCount += 1;
        },
      });

      // 启动后立刻检查一次：离线失败，不抛错。
      scheduler.start();
      await scheduler.triggerNow();
      expect(await countPendingSyncOutbox(driver)).toBe(1);
      expect(syncedCount).toBe(0);
      expect(device.cloud.events).toHaveLength(0);
      expect(intervalCallbacks.length).toBe(1);

      // 关掉飞行模式：下一次轮询 tick 自动补传。
      device.setOnline(true);
      const tick = intervalCallbacks[0];
      expect(tick).toBeDefined();
      tick?.();
      // 等待异步 tick 完成。
      await vi.waitFor(() => {
        expect(syncedCount).toBe(1);
      }, { timeout: 2000 });
      expect(await countPendingSyncOutbox(driver)).toBe(0);
      expect(device.cloud.events.filter((row) => row.event.type === 'action_checkin')).toHaveLength(1);

      // 快照重读后待同步提示消失。
      const snapshot = await readToday(device);
      expect(snapshot.unackedScoreEventCount).toBe(0);
      expect(snapshot.weeklyPoints).toBe(5);
      scheduler.stop();
    } finally {
      await device.driver.close();
    }
  });

  it('边界：本地书 action_checkin 也能推送；重复触发 / 并发触发幂等且不重复上云', async () => {
    const device = await openJoinedDevice();
    const { driver } = device;
    try {
      // 造一本纯本地书（pack_id IS NULL），写入一条带 bookId 的 action_checkin。
      const localBookId = 'local-book-offline';
      await driver.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO books (id, pack_id, pack_version, source_type, kind, title, author, archived, imported_at_ms, updated_at_ms)
           VALUES (?, NULL, NULL, 'txt', 'literary', '本地书', '作者', 0, ?, ?)`,
          [localBookId, NOW_MS, NOW_MS],
        );
      });
      await executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
        const { event, localSeq } = await enqueueSyncEvent({
          type: 'action_checkin',
          localDate: LOCAL_DATE,
          payload: {
            actionId: 'book_action',
            bookId: localBookId,
            title: '书见于行',
            note: '本地书打卡',
            sharedToClub: true,
          },
        });
        await tx.run(
          `INSERT INTO action_checkins (
             client_event_id, local_seq, action_id, title, note,
             shared_to_club, local_date, historical, created_at_ms
           ) VALUES (?, ?, 'book_action', '书见于行', '本地书打卡', 1, ?, 0, ?)`,
          [event.clientEventId, localSeq, LOCAL_DATE, nowMs],
        );
      });
      expect(await countPendingSyncOutbox(driver)).toBe(1);

      // 并发触发两次：共享同一轮同步（单飞）。
      const [a, b] = await Promise.all([
        flushPendingSyncOnce(driver, device.secrets, { fetchImpl: device.fetchImpl, now: () => NOW_MS }),
        flushPendingSyncOnce(driver, device.secrets, { fetchImpl: device.fetchImpl, now: () => NOW_MS }),
      ]);
      expect(a.status).toBe('synced');
      expect(b.status).toBe('synced');
      expect(await countPendingSyncOutbox(driver)).toBe(0);

      const pushed = device.cloud.events.filter((row) => row.event.type === 'action_checkin');
      expect(pushed).toHaveLength(1);
      if (pushed[0]?.event.type === 'action_checkin') {
        // 本地书的 action_checkin 不再被强制改为 false，按用户选择保留 sharedToClub=true 并正常推送。
        expect(pushed[0].event.payload.sharedToClub).toBe(true);
      }
      expect(await listPendingSyncOutbox(driver)).toHaveLength(0);

      // 重复同步：没有 pending 时不再上云。
      const again = await flushPendingSyncOnce(driver, device.secrets, {
        fetchImpl: device.fetchImpl,
        now: () => NOW_MS,
      });
      expect(again.status).toBe('synced');
      expect(device.cloud.events.filter((row) => row.event.type === 'action_checkin')).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });

  it('调度器：isActive=false 时后台不请求；恢复 active 后按 interval 自动补传；stop 后停止', async () => {
    let active = false;
    const timerCallback: { current: (() => void) | null } = { current: null };
    let stopped = false;
    let syncCalls = 0;
    let pending = true;
    const scheduler = createPendingSyncScheduler({
      hasPending: async () => pending,
      syncOnce: async () => {
        syncCalls += 1;
        pending = false;
        return { status: 'synced', pushedEvents: 1 };
      },
      isActive: () => active,
      intervalMs: 1_000,
      setIntervalImpl: ((callback: () => void) => {
        timerCallback.current = callback;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval,
      clearIntervalImpl: (() => {
        stopped = true;
      }) as unknown as typeof clearInterval,
    });

    scheduler.start();
    await scheduler.triggerNow();
    expect(syncCalls).toBe(0);

    active = true;
    await scheduler.triggerNow();
    expect(syncCalls).toBe(1);

    pending = true;
    timerCallback.current?.();
    await vi.waitFor(() => {
      expect(syncCalls).toBe(2);
    }, { timeout: 2_000 });

    scheduler.stop();
    expect(stopped).toBe(true);
    pending = true;
    timerCallback.current?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(syncCalls).toBe(2);
  });
});

describe('今日页 / 书院页接线（防回归）', () => {
  it('use-today 打卡成功后触发后台补传，并在 AppState active 时补传', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const source = readFileSync(resolve(import.meta.dirname, '../../today/use-today.ts'), 'utf8');
    expect(source).toContain('createDriverPendingSyncScheduler');
    expect(source).toContain('triggerNow');
    expect(source).toMatch(/writeBookActionCheckin[\s\S]*?triggerNow/su);
  });

  it('use-club-tab 刷新总览前先补传 pending 事件', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const source = readFileSync(resolve(import.meta.dirname, '../../club/use-club-tab.ts'), 'utf8');
    expect(source).toContain('flushPendingSyncOnce');
  });
});
