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
          title: '书见于行',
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
          '书见于行',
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
