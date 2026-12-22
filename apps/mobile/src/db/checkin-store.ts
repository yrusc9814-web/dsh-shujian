/**
 * 打卡原子落库（VAN-240 / M3.5-B M-14）。
 *
 * 「书见于行」打卡一次写入两处，必须在同一笔事务内：
 * - `action_checkins` 业务行（离线也可见、可统计）；
 * - `sync_outbox` 同步事件（`type: 'action_checkin'`，联网后补传）。
 *
 * 复用 VAN-239 的 `executeAtomicSyncWrite`：协议校验失败 / 约束冲突 /
 * 主动抛错都会让整笔事务回滚，绝不出现「有打卡无事件」或反之。
 *
 * 每日封顶口径直接复用 `@glint/core` 的 `DAILY_SCORE_CAPS.action_checkin`
 * （每日前 2 次各 5 分、第 3 次起 0 分）：打卡记录与同步事件照常落库，
 * 只是 `awardedPoints` 诚实返回 0，让 UI 能温和提示「今天已满」。
 */
import { DAILY_SCORE_CAPS } from '@glint/core';

import type { SqliteDriver } from './driver';
import { executeAtomicSyncWrite } from './outbox';

/** 打卡来源动作 id（本单只接「书见于行」）。 */
export const BOOK_ACTION_ID = 'book_action';

/** 打卡写入结果。 */
export interface CheckinWriteResult {
  readonly clientEventId: string;
  readonly localSeq: number;
  readonly localDate: string;
  /**
   * 这一次打卡实际拿到的积分（来自核心上限表）：
   * 当日第 1 / 2 次为 5，第 3 次及以后为 0（记录与事件仍照常落库）。
   */
  readonly awardedPoints: number;
}

/**
 * 一条本地打卡回看记录（T-M5-UX2 / F1）。
 *
 * 数据源：`action_checkins` 本地业务行（含 `shared_to_club` 真实落库值）；
 * 书名通过 `book_id` 左连 `books.title`，未关联书时 `bookTitle` 为 null。
 */
export interface CheckinHistoryRecord {
  readonly clientEventId: string;
  readonly localDate: string;
  readonly bookId: string | null;
  readonly bookTitle: string | null;
  readonly note: string | null;
  readonly sharedToClub: boolean;
  readonly createdAtMs: number;
}

/** 本地打卡回看查询选项。 */
export interface ReadCheckinHistoryOptions {
  /** 最多返回条数；非法值回落 100，上限 500。 */
  readonly limit?: number;
}

/** 默认回看条数。 */
const DEFAULT_CHECKIN_HISTORY_LIMIT = 100;
/** 回看条数上限。 */
const MAX_CHECKIN_HISTORY_LIMIT = 500;

/** 取本机本地日历日 `YYYY-MM-DD`（按设备时区，不依赖 UTC）。 */
export function localDateOf(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 写入一次「书见于行」打卡。
 *
 * @param note 已 trim 的备注；空串表示只打卡不留言（协议里省略 `note`）。
 */
export async function writeBookActionCheckin(
  driver: SqliteDriver,
  note: string,
  options: {
    readonly nowMs?: number;
    readonly localDate?: string;
    /** 可选分享到书院动态，缺省 false（既有调用方 100% 兼容）。 */
    readonly sharedToClub?: boolean;
  } = {},
): Promise<CheckinWriteResult> {
  const trimmed = note.trim();
  const localDate = options.localDate ?? localDateOf(new Date(options.nowMs ?? Date.now()));
  const sharedToClub = options.sharedToClub === true;
  const cap = DAILY_SCORE_CAPS.action_checkin;
  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      // 插入前计数：同一事务内读到的就是「这一次之前」的真实条数。
      const priorRow = await tx.getFirst<{ readonly value: number }>(
        `SELECT COUNT(*) AS value FROM action_checkins
          WHERE local_date = ? AND historical = 0`,
        [localDate],
      );
      const priorCount = Math.max(0, Math.floor(priorRow?.value ?? 0));
      const awardedPoints = priorCount < cap.maxEventsPerDay ? cap.pointsPerEvent : 0;

      const { event, localSeq } = await enqueueSyncEvent({
        type: 'action_checkin',
        localDate,
        payload: {
          actionId: BOOK_ACTION_ID,
          title: '读书打卡',
          ...(trimmed.length > 0 ? { note: trimmed } : {}),
          sharedToClub,
        },
      });
      await tx.run(
        `INSERT INTO action_checkins (
           client_event_id, local_seq, action_id, title, note,
           shared_to_club, local_date, historical, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [
          event.clientEventId,
          localSeq,
          BOOK_ACTION_ID,
          '读书打卡',
          trimmed.length > 0 ? trimmed : null,
          sharedToClub ? 1 : 0,
          localDate,
          nowMs,
        ],
      );
      return { clientEventId: event.clientEventId, localSeq, localDate, awardedPoints };
    },
    options.nowMs === undefined ? {} : { nowMs: options.nowMs },
  );
}

/**
 * 读取自己的打卡回看列表（F1）：
 * - 只读本地 `action_checkins`（`historical = 0`），按日期倒序、同日按写入时间倒序；
 * - 「是否对书友可见」直接取业务行 `shared_to_club`（写入时真实保存的值）；
 * - 书名用 `book_id` 左连 `books.title`（未关联时返回 null，由 UI 给自然占位）。
 */
export async function readCheckinHistory(
  driver: SqliteDriver,
  options: ReadCheckinHistoryOptions = {},
): Promise<CheckinHistoryRecord[]> {
  const requested = options.limit;
  const limit =
    typeof requested === 'number' && Number.isSafeInteger(requested) && requested > 0
      ? Math.min(requested, MAX_CHECKIN_HISTORY_LIMIT)
      : DEFAULT_CHECKIN_HISTORY_LIMIT;
  const rows = await driver.getAll<{
    readonly client_event_id: string;
    readonly local_date: string;
    readonly book_id: string | null;
    readonly book_title: string | null;
    readonly note: string | null;
    readonly shared_to_club: number;
    readonly created_at_ms: number;
  }>(
    `SELECT ac.client_event_id, ac.local_date, ac.book_id, b.title AS book_title,
            ac.note, ac.shared_to_club, ac.created_at_ms
       FROM action_checkins ac
       LEFT JOIN books b ON b.id = ac.book_id
      WHERE ac.historical = 0
      ORDER BY ac.local_date DESC, ac.created_at_ms DESC, ac.local_seq DESC
      LIMIT ?`,
    [limit],
  );
  return rows.map((row) => ({
    clientEventId: row.client_event_id,
    localDate: row.local_date,
    bookId: row.book_id,
    bookTitle: row.book_title,
    note: row.note,
    sharedToClub: row.shared_to_club === 1,
    createdAtMs: row.created_at_ms,
  }));
}

/**
 * 本次写入时间之后是否真的落了一条本地打卡（F1 保存结果判定用）。
 * 只看本地 `action_checkins`，读失败 / 无匹配返回 false。
 */
export async function hasLocalCheckinSince(
  driver: SqliteDriver,
  options: {
    readonly sinceMs: number;
    readonly localDate?: string;
  },
): Promise<boolean> {
  if (!Number.isFinite(options.sinceMs)) {
    return false;
  }
  const localDate = options.localDate ?? localDateOf();
  try {
    const row = await driver.getFirst<{ readonly client_event_id: string }>(
      `SELECT client_event_id FROM action_checkins
        WHERE historical = 0 AND local_date = ? AND created_at_ms >= ?
        ORDER BY local_seq DESC
        LIMIT 1`,
      [localDate, Math.floor(options.sinceMs)],
    );
    return row !== null;
  } catch {
    return false;
  }
}

/**
 * 把刚写入的本地打卡关联到推荐书目（F1 书名展示用）。
 *
 * 只更新「本次写入时间之后、尚未关联书目」的最新一条 `action_checkins.book_id`，
 * 不触碰 `sync_outbox` / `sync_acked_events`，也不改表结构。
 * 找不到匹配行（例如写入失败）时安静返回 false。
 */
export async function bindLatestCheckinBook(
  driver: SqliteDriver,
  options: {
    readonly bookId: string;
    readonly sinceMs: number;
    readonly localDate?: string;
  },
): Promise<boolean> {
  const bookId = options.bookId.trim();
  if (bookId.length === 0) {
    return false;
  }
  if (!Number.isFinite(options.sinceMs)) {
    return false;
  }
  const localDate = options.localDate ?? localDateOf();
  const target = await driver.getFirst<{ readonly client_event_id: string }>(
    `SELECT client_event_id FROM action_checkins
      WHERE historical = 0 AND book_id IS NULL AND local_date = ? AND created_at_ms >= ?
      ORDER BY local_seq DESC
      LIMIT 1`,
    [localDate, Math.floor(options.sinceMs)],
  );
  if (target === null) {
    return false;
  }
  await driver.run('UPDATE action_checkins SET book_id = ? WHERE client_event_id = ?', [
    bookId,
    target.client_event_id,
  ]);
  return true;
}
