/**
 * 「本地共享位 / 同步 payload」一致性（T-M5-UX1 / 高频-1）。
 *
 * 复现路径：纯本地导入书（`books.pack_id IS NULL`）上把划线标成共享 → 修复前：
 * 本地行是 1、界面显示「已共享」，而 `SyncEngine` 归一化后云端收到 false，本地行没跟着改。
 *
 * 修复后两层防线：
 * 1. 源头：`upsertParagraphHighlight` 在本地书上拒绝写入 sharedToClub=true（见 db 测试）；
 * 2. 兜底：同步归一化把 outbox payload 改成 false 时，同一事务里把 `highlights.shared_to_club`
 *    也归零，保证本地库 / 界面 / 实际同步值三者一致。
 *
 * 修复前第 1 条用例会在「本地行 = 0」处失败，正好抓住不一致。
 */
import { describe, expect, it } from 'vitest';

import { runLocalMigrations } from '../../db/migrations';
import { upsertParagraphHighlight } from '../../db/highlight-store';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { bindClubSession } from '../club-config-store';
import { SyncEngine } from '../sync-engine';
import { FakeCloud, MemorySecretStore } from './helpers';

const TOKEN = 'club-token-abcdefghijklmnopqrstuvwxyz123456';
const LOCAL_DATE = '2026-12-22';
const NOW_MS = Date.parse('2026-12-22T10:00:00+08:00');
const LOCAL_BOOK_ID = 'share-local-book';
const MEMBER = {
  memberId: 'member-share',
  displayName: '共享测试',
  role: 'member',
  avatarHue: 120,
  clubName: '测试书院',
  expiresAtMs: 1_900_000_000_000,
} as const;

type NodeDriver = Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;

interface HighlightStateRow {
  readonly shared_to_club: number;
  readonly client_event_id: string | null;
}

interface HighlightPayload {
  readonly highlightId?: string;
  readonly sharedToClub?: unknown;
  readonly bookId?: string;
  readonly packId?: string;
}

/** 打开内存库并插入一本书（`packId` 为 null 即纯本地导入书）。 */
async function openDevice(packId: string | null): Promise<{
  driver: NodeDriver;
  cloud: FakeCloud;
  engine: SyncEngine;
}> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  await driver.withTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO books (
         id, pack_id, pack_version, source_type, kind, title, author,
         archived, imported_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, 'txt', 'literary', '共享测试书', '作者', 0, ?, ?)`,
      [LOCAL_BOOK_ID, packId, packId === null ? null : 1, NOW_MS, NOW_MS],
    );
    await tx.run(
      `INSERT INTO chapters (
         book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
         char_count, content_hash, archived
       ) VALUES (?, 'ch0', 0, '第一章', ?, 2, 12, 'share-hash-0', 0)`,
      [LOCAL_BOOK_ID, JSON.stringify(['本地正文第一段。', '本地正文第二段。'])],
    );
  });
  const secrets = new MemorySecretStore();
  await bindClubSession(driver, secrets, {
    serverUrl: 'https://club.example.com',
    token: TOKEN,
    member: MEMBER,
    nowMs: NOW_MS,
  });
  const cloud = new FakeCloud(TOKEN, () => NOW_MS);
  const engine = new SyncEngine({
    driver,
    secretStore: secrets,
    fetchImpl: cloud.fetchImpl,
    batchSize: 100,
    pullLimit: 200,
    now: () => NOW_MS,
  });
  return { driver, cloud, engine };
}

async function readLocalState(
  driver: NodeDriver,
  highlightId: string,
): Promise<HighlightStateRow | null> {
  return driver.getFirst<HighlightStateRow>(
    'SELECT shared_to_club, client_event_id FROM highlights WHERE id = ?',
    [highlightId],
  );
}

async function readOutboxPayload(
  driver: NodeDriver,
  clientEventId: string,
): Promise<HighlightPayload | null> {
  const row = await driver.getFirst<{ payload_json: string }>(
    'SELECT payload_json FROM sync_outbox WHERE client_event_id = ?',
    [clientEventId],
  );
  return row === null ? null : (JSON.parse(row.payload_json) as HighlightPayload);
}

describe('本地书共享位与同步 payload 一致', () => {
  it('本地书被标成共享：同步归一化后云端=false、outbox=false、本地行=0（三者一致）', async () => {
    const { driver, cloud, engine } = await openDevice(null);
    try {
      // 真实入口：过去这样写会得到「本地行 1 + payload true」，面板随即显示「已共享」。
      const saved = await upsertParagraphHighlight(driver, {
        bookId: LOCAL_BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '本地正文第一段。',
        note: '只写给自己看的话',
        isFavorite: true,
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW_MS,
      });

      const result = await engine.syncNow();
      expect(result.status).toBe('synced');

      // 云端：只收到 false。
      const pushed = cloud.events.filter((row) => row.event.type === 'highlight_upsert');
      expect(pushed).toHaveLength(1);
      expect((pushed[0]?.event.payload as HighlightPayload).sharedToClub).toBe(false);

      // 本地 outbox：payload 是 false，行本身没有被删除。
      const outbox = await readOutboxPayload(driver, saved.clientEventId);
      expect(outbox).not.toBeNull();
      expect(outbox?.sharedToClub).toBe(false);

      // 本地业务行：与云端一致，不再停留在 1。
      const local = await readLocalState(driver, saved.highlightId);
      expect(local).not.toBeNull();
      expect(local?.shared_to_club).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('历史脏数据（本地行已是 1、事件已被确认）：下一次同步也把本地行归零', async () => {
    const { driver, cloud, engine } = await openDevice(null);
    try {
      const first = await upsertParagraphHighlight(driver, {
        bookId: LOCAL_BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '本地正文第一段。',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW_MS,
      });
      await engine.syncNow();
      // 模拟修复前留下的脏数据：把本地行改回 1（事件已 ack，outbox 里不再有待推事件）。
      await driver.run('UPDATE highlights SET shared_to_club = 1 WHERE id = ?', [first.highlightId]);
      expect((await readLocalState(driver, first.highlightId))?.shared_to_club).toBe(1);

      const second = await engine.syncNow();
      expect(second.status).toBe('synced');
      // 没有待推事件时不会重复推送。
      expect(cloud.events.filter((row) => row.event.type === 'highlight_upsert')).toHaveLength(1);
      expect((await readLocalState(driver, first.highlightId))?.shared_to_club).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('书包书（pack_id 非空）的共享位在同步时原样保留', async () => {
    const { driver, cloud, engine } = await openDevice('share-pack');
    try {
      const saved = await upsertParagraphHighlight(driver, {
        bookId: LOCAL_BOOK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: '本地正文第一段。',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: NOW_MS,
      });
      const result = await engine.syncNow();
      expect(result.status).toBe('synced');
      const pushed = cloud.events.filter((row) => row.event.type === 'highlight_upsert');
      expect(pushed).toHaveLength(1);
      const payload = pushed[0]?.event.payload as HighlightPayload;
      expect(payload.bookId).toBe('share-pack');
      expect(payload.packId).toBe('share-pack');
      expect(payload.sharedToClub).toBe(true);
      expect((await readLocalState(driver, saved.highlightId))?.shared_to_club).toBe(1);
    } finally {
      await driver.close();
    }
  });
});
