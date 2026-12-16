/**
 * 同步 API（T-M4-B2）：POST /sync/push、GET /sync/pull、bootstrap 状态与封印，
 * 以及供 club.ts 复用的权威周分 / 冻结服务函数。
 *
 * 架构红线：积分规则只从 `@glint/core/scoring` 引用，本文件不重复定义任何
 * 计分标识符（check-arch.mjs 强检）；文件名不含 scoring。
 */

import {
  bootstrapCompleteRequestSchema,
  mergeReadingFurthest,
  SYNC_SCHEMA_VERSION,
  syncPushRequestSchema,
  syncRecordsToDailyScoreEvents,
} from '@glint/core/sync';
import type { SyncEvent } from '@glint/core/sync';
import { computeWeeklyScoreSummary } from '@glint/core/scoring';
// 积分日历工具用别名导入，规避重复定义红线（禁止本地定义 clampScoringDate 等）。
import {
  clampScoringDate as clampDate,
  toShanghaiDate,
  toShanghaiWeekStart as weekStartOf,
} from '@glint/core/scoring';
import { Hono } from 'hono';

import { errorResponse, readJsonBody } from './http';
import { settleEndedSprints, sumSprintBonusForWeek } from './sprints';
import type { AppEnv } from './types';

/** sync.migration_interrupted 的服务端约定文案（覆盖 @glint/core/copy 默认文案）。 */
const MIGRATION_INTERRUPTED_MESSAGE = '该设备的历史补录已完成封印，不可重复提交新的历史补录事件。';

/** 一天的毫秒数（上一周起点计算）。 */
const MS_PER_DAY = 86_400_000;

/** pull 单条默认/上限。 */
const PULL_DEFAULT_LIMIT = 200;
const PULL_MAX_LIMIT = 200;

/** D1 结果里 INSERT 的 changes 元信息。 */
type Meta = { changes: number };

/** 从 D1 run() 结果安全取 changes。 */
function changesOf(result: { meta?: Meta } | undefined): number {
  return result?.meta?.changes ?? 0;
}

/* ------------------------------------------------------------------ */
/* 权威周分 / 冻结服务函数（供 club.ts 复用）                            */
/* ------------------------------------------------------------------ */

/**
 * 计算某成员在某自然周（周一）的权威日常分与学习天数。
 * 全量读该成员 sync_events，经 core 的 sortSyncRecords 去重排序后映射为计分事件，
 * 再交给 computeWeeklyScoreSummary —— 冻结 / 去重 / 钳制全部是 core 内置逻辑。
 */
export async function computeMemberWeekSummary(
  db: D1Database,
  memberId: string,
  weekStart: string,
): Promise<{ dailyPoints: number; studyDayCount: number }> {
  const rows = await db
    .prepare('SELECT server_seq, payload_json, received_at_ms FROM sync_events WHERE member_id = ? ORDER BY server_seq ASC')
    .bind(memberId)
    .all<{ server_seq: number; payload_json: string; received_at_ms: number }>();
  const records = rows.results.map((row) => ({
    event: JSON.parse(row.payload_json) as SyncEvent,
    serverSeq: row.server_seq,
    localSeq: row.server_seq,
    receivedAtMs: row.received_at_ms,
  }));
  const scoreEvents = syncRecordsToDailyScoreEvents(records);
  const summary = computeWeeklyScoreSummary(scoreEvents, weekStart);
  return { dailyPoints: summary.totalPoints, studyDayCount: summary.studyDayCount };
}

/**
 * 统一周分入口（VAN-255）：日常分 + 已结算冲榜名次奖。
 *
 * 调用前应先确保 `settleEndedSprints` 已执行（幂等），保证
 * `sync.ts` 冻结与 `club.ts` 实时榜口径 100% 一致。
 */
export async function computeUnifiedMemberWeekScore(
  db: D1Database,
  memberId: string,
  weekStart: string,
  nowMs: number,
): Promise<{ dailyPoints: number; sprintBonusPoints: number; totalPoints: number; studyDayCount: number }> {
  await settleEndedSprints(db, nowMs);
  const summary = await computeMemberWeekSummary(db, memberId, weekStart);
  const sprintBonusPoints = await sumSprintBonusForWeek(db, memberId, weekStart);
  return {
    dailyPoints: summary.dailyPoints,
    sprintBonusPoints,
    totalPoints: summary.dailyPoints + sprintBonusPoints,
    studyDayCount: summary.studyDayCount,
  };
}

/**
 * 归档任意早于当前周的过去周：对全部 active 成员计算并 INSERT OR IGNORE 冻结快照。
 * `weekStart >= currentWeekStart` 时是当前周 / 未来周，不做任何事。
 */
export async function ensureWeekFrozen(db: D1Database, weekStart: string, nowMs: number): Promise<void> {
  const currentWeekStart = weekStartOf(toShanghaiDate(nowMs));
  if (weekStart >= currentWeekStart) {
    return;
  }
  await freezeWeekForAllMembers(db, weekStart, nowMs);
}

/**
 * 幂等归档上一周：补齐 `frozen_weekly_scores` 中上周尚缺快照的成员。
 * 不以「该周已有任意行」整体跳过 —— 归档部分中断（只写了部分成员）后，
 * 再次调用必须续跑补齐剩余成员，而不是永远跳过整周。
 */
export async function ensureFrozenWeeks(db: D1Database, nowMs: number): Promise<void> {
  // 上周同一时刻的上海日期必然落在上一周，weekStart 即上周一。
  const prevWeekStart = weekStartOf(toShanghaiDate(nowMs - 7 * MS_PER_DAY));
  await freezeWeekForAllMembers(db, prevWeekStart, nowMs);
}

/**
 * 对全部 active 成员归档指定周（INSERT OR IGNORE，幂等）。
 * 只查询尚无该周快照的成员：已有快照的成员绝不重算覆盖，归档中断后可续跑补齐。
 */
async function freezeWeekForAllMembers(db: D1Database, weekStart: string, nowMs: number): Promise<void> {
  // VAN-255：冻结前统一幂等结算所有已结束赛事的冲榜名次奖。
  await settleEndedSprints(db, nowMs);
  const members = await db
    .prepare(
      "SELECT m.id FROM members m WHERE m.status = 'active' "
        + 'AND NOT EXISTS (SELECT 1 FROM frozen_weekly_scores f WHERE f.week_start = ? AND f.member_id = m.id)',
    )
    .bind(weekStart)
    .all<{ id: string }>();
  for (const member of members.results) {
    const summary = await computeMemberWeekSummary(db, member.id, weekStart);
    const sprintBonusPoints = await sumSprintBonusForWeek(db, member.id, weekStart);
    const totalPoints = summary.dailyPoints + sprintBonusPoints;
    await db
      .prepare(
        'INSERT OR IGNORE INTO frozen_weekly_scores (week_start, member_id, daily_points, sprint_bonus_points, total_points, study_day_count, frozen_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(weekStart, member.id, summary.dailyPoints, sprintBonusPoints, totalPoints, summary.studyDayCount, nowMs)
      .run();
  }
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

/** 创建 /api/v1/sync 子应用（内部全部路由已在 requireAuth 之下挂载）。 */
export function createSyncRoutes() {
  const sync = new Hono<AppEnv>();

  // -- POST /sync/push -------------------------------------------------------
  sync.post('/push', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.get('authMemberId');
    const body = await readJsonBody(c.req);
    if (body === null) {
      return errorResponse(400, 'sync.failed_retry');
    }
    const parsed = syncPushRequestSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(400, 'sync.failed_retry');
    }

    // Bootstrap 封印拦截（在任何写入之前）：请求带 historical 事件且该设备已封印时，
    // 只允许「全部已入库」的幂等重试；出现任何一条新的 historical 事件则整批 409 零写入。
    const hasHistorical = parsed.data.events.some((event) => event.historical === true);
    if (hasHistorical) {
      const seal = await c.env.DB.prepare(
        'SELECT member_id FROM bootstrap_seals WHERE member_id = ? AND device_id = ?',
      )
        .bind(memberId, parsed.data.deviceId)
        .first<{ member_id: string }>();
      if (seal !== null) {
        const known = await c.env.DB.prepare('SELECT client_event_id, historical FROM sync_events WHERE member_id = ?')
          .bind(memberId)
          .all<{ client_event_id: string; historical: number }>();
        const knownHistoricalIds = new Set(
          known.results.filter((row) => row.historical === 1).map((row) => row.client_event_id),
        );
        const hasNewHistorical = parsed.data.events.some(
          (event) => event.historical === true && !knownHistoricalIds.has(event.clientEventId),
        );
        if (hasNewHistorical) {
          return errorResponse(409, 'sync.migration_interrupted', undefined, MIGRATION_INTERRUPTED_MESSAGE);
        }
        // 全部 historical 事件都已入库：继续走正常幂等处理，返回原 acks。
      }
    }

    const acks: Array<{ clientEventId: string; serverSeq: number; scoringDate: string; receivedAtMs: number }> = [];
    for (const event of parsed.data.events) {
      const scoringDate = clampDate(event.localDate, nowMs);
      const payloadJson = JSON.stringify(event);
      const insert = await c.env.DB.prepare(
        'INSERT OR IGNORE INTO sync_events (member_id, device_id, client_event_id, schema_version, event_type, local_date, historical, payload_json, scoring_date, received_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
        .bind(
          memberId,
          parsed.data.deviceId,
          event.clientEventId,
          event.schemaVersion,
          event.type,
          event.localDate,
          event.historical ? 1 : 0,
          payloadJson,
          scoringDate,
          nowMs,
        )
        .run();
      // 查回权威行：重复提交（changes=0）原样返回库内值，绝不改写、绝不重复写投影。
      const row = await c.env.DB.prepare(
        'SELECT server_seq, scoring_date, received_at_ms FROM sync_events WHERE member_id = ? AND client_event_id = ?',
      )
        .bind(memberId, event.clientEventId)
        .first<{ server_seq: number; scoring_date: string; received_at_ms: number }>();
      if (row === null) {
        // 极端并发下理论不可达（INSERT OR IGNORE 后必然可查回），防御性拒绝整批。
        return errorResponse(500, 'sync.failed_retry');
      }
      // 仅当本次真正入库时才更新投影（投影的 server_seq 用库内真实自增序号）。
      if (changesOf(insert) === 1) {
        await applyProjection(c.env.DB, memberId, event, nowMs, row.scoring_date, row.server_seq);
      }
      acks.push({
        clientEventId: event.clientEventId,
        serverSeq: row.server_seq,
        scoringDate: row.scoring_date,
        receivedAtMs: row.received_at_ms,
      });
    }

    const latest = await c.env.DB.prepare('SELECT COALESCE(MAX(server_seq), 0) AS latest FROM sync_events WHERE member_id = ?')
      .bind(memberId)
      .first<{ latest: number }>();
    return c.json({
      schemaVersion: SYNC_SCHEMA_VERSION,
      acks,
      latestServerSeq: latest?.latest ?? 0,
    });
  });

  // -- GET /sync/pull --------------------------------------------------------
  sync.get('/pull', async (c) => {
    const memberId = c.get('authMemberId');
    const sinceRaw = c.req.query('since');
    let since = 0;
    if (sinceRaw !== undefined && sinceRaw !== '') {
      if (!/^\d+$/.test(sinceRaw) || !Number.isSafeInteger(Number(sinceRaw))) {
        return errorResponse(400, 'sync.failed_retry');
      }
      since = Number(sinceRaw);
      if (since < 0) {
        return errorResponse(400, 'sync.failed_retry');
      }
    }
    const limitRaw = c.req.query('limit');
    let limit = PULL_DEFAULT_LIMIT;
    if (limitRaw !== undefined && limitRaw !== '') {
      if (!/^\d+$/.test(limitRaw) || !Number.isSafeInteger(Number(limitRaw))) {
        return errorResponse(400, 'sync.failed_retry');
      }
      const parsedLimit = Number(limitRaw);
      if (parsedLimit <= 0) {
        return errorResponse(400, 'sync.failed_retry');
      }
      limit = Math.min(parsedLimit, PULL_MAX_LIMIT);
    }

    const rows = await c.env.DB.prepare(
      'SELECT server_seq, payload_json, scoring_date, received_at_ms FROM sync_events WHERE member_id = ? AND server_seq > ? ORDER BY server_seq ASC LIMIT ?',
    )
      .bind(memberId, since, limit + 1)
      .all<{ server_seq: number; payload_json: string; scoring_date: string; received_at_ms: number }>();
    const hasMore = rows.results.length > limit;
    const pageRows = hasMore ? rows.results.slice(0, limit) : rows.results;
    const events = pageRows.map((row) => ({
      serverSeq: row.server_seq,
      event: JSON.parse(row.payload_json) as SyncEvent,
      scoringDate: row.scoring_date,
      receivedAtMs: row.received_at_ms,
      memberId,
    }));
    const latest = await c.env.DB.prepare('SELECT COALESCE(MAX(server_seq), 0) AS latest FROM sync_events WHERE member_id = ?')
      .bind(memberId)
      .first<{ latest: number }>();
    return c.json({
      schemaVersion: SYNC_SCHEMA_VERSION,
      events,
      latestServerSeq: latest?.latest ?? 0,
      hasMore,
    });
  });

  // -- GET /sync/bootstrap/status --------------------------------------------
  sync.get('/bootstrap/status', async (c) => {
    const memberId = c.get('authMemberId');
    const rawDeviceId = c.req.query('deviceId');
    const deviceId = typeof rawDeviceId === 'string' ? rawDeviceId.trim() : '';
    if (deviceId.length === 0 || deviceId.length > 128) {
      return errorResponse(400, 'sync.failed_retry');
    }
    const seal = await c.env.DB.prepare(
      'SELECT completed_at_ms FROM bootstrap_seals WHERE member_id = ? AND device_id = ?',
    )
      .bind(memberId, deviceId)
      .first<{ completed_at_ms: number }>();
    return c.json({
      ok: true,
      deviceId,
      sealed: seal !== null,
      completedAtMs: seal?.completed_at_ms ?? null,
    });
  });

  // -- POST /sync/bootstrap/complete ------------------------------------------
  sync.post('/bootstrap/complete', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.get('authMemberId');
    const body = await readJsonBody(c.req);
    if (body === null) {
      return errorResponse(400, 'sync.failed_retry');
    }
    const parsed = bootstrapCompleteRequestSchema.safeParse(body);
    if (!parsed.success) {
      return errorResponse(400, 'sync.failed_retry');
    }
    // INSERT OR IGNORE + changes 判定首次：并发下只有一个请求真正封印。
    const claim = await c.env.DB.prepare(
      'INSERT OR IGNORE INTO bootstrap_seals (member_id, device_id, completed_at_ms, sealed_at_ms) VALUES (?, ?, ?, ?)',
    )
      .bind(memberId, parsed.data.deviceId, parsed.data.completedAtMs, nowMs)
      .run();
    if (changesOf(claim) === 1) {
      return c.json({
        ok: true,
        sealed: true,
        alreadySealed: false,
        completedAtMs: parsed.data.completedAtMs,
      });
    }
    const existing = await c.env.DB.prepare(
      'SELECT completed_at_ms FROM bootstrap_seals WHERE member_id = ? AND device_id = ?',
    )
      .bind(memberId, parsed.data.deviceId)
      .first<{ completed_at_ms: number }>();
    return c.json({
      ok: false,
      errorCode: 'sync.migration_interrupted',
      message: MIGRATION_INTERRUPTED_MESSAGE,
      alreadySealed: true,
      completedAtMs: existing?.completed_at_ms ?? parsed.data.completedAtMs,
    }, 409);
  });

  return sync;
}

/* ------------------------------------------------------------------ */
/* 投影写入（仅 changes === 1 的新入库事件调用）                         */
/* ------------------------------------------------------------------ */

/** 把一条新入库事件写入书院投影（阅读进度 / 打卡 / 划线 / 拍一拍）。 */
async function applyProjection(
  db: D1Database,
  memberId: string,
  event: SyncEvent,
  nowMs: number,
  scoringDate: string,
  serverSeq: number,
): Promise<void> {
  switch (event.type) {
    case 'reading_progress_furthest': {
      const { bookId, resetEpoch, chapterIndex, paragraphIndex } = event.payload;
      const existing = await db
        .prepare('SELECT reset_epoch, chapter_index, paragraph_index FROM club_reading_states WHERE member_id = ? AND book_key = ?')
        .bind(memberId, bookId)
        .first<{ reset_epoch: number; chapter_index: number; paragraph_index: number }>();
      const merged = existing === null
        ? { resetEpoch, chapterIndex, paragraphIndex }
        : mergeReadingFurthest(
            { resetEpoch: existing.reset_epoch, chapterIndex: existing.chapter_index, paragraphIndex: existing.paragraph_index },
            { resetEpoch, chapterIndex, paragraphIndex },
          );
      await db
        .prepare(
          'INSERT INTO club_reading_states (member_id, book_key, reset_epoch, chapter_index, paragraph_index, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT (member_id, book_key) DO UPDATE SET reset_epoch = excluded.reset_epoch, chapter_index = excluded.chapter_index, paragraph_index = excluded.paragraph_index, updated_at_ms = excluded.updated_at_ms',
        )
        .bind(memberId, bookId, merged.resetEpoch, merged.chapterIndex, merged.paragraphIndex, nowMs)
        .run();
      return;
    }
    case 'reading_progress_reset': {
      const { bookId, resetEpoch } = event.payload;
      const existing = await db
        .prepare('SELECT reset_epoch FROM club_reading_states WHERE member_id = ? AND book_key = ?')
        .bind(memberId, bookId)
        .first<{ reset_epoch: number }>();
      if (existing !== null && resetEpoch < existing.reset_epoch) {
        // 旧轮次的重置：忽略。
        return;
      }
      await db
        .prepare(
          'INSERT INTO club_reading_states (member_id, book_key, reset_epoch, chapter_index, paragraph_index, updated_at_ms) VALUES (?, ?, ?, 0, 0, ?) '
            + 'ON CONFLICT (member_id, book_key) DO UPDATE SET reset_epoch = excluded.reset_epoch, chapter_index = 0, paragraph_index = 0, updated_at_ms = excluded.updated_at_ms',
        )
        .bind(memberId, bookId, resetEpoch, nowMs)
        .run();
      return;
    }
    case 'action_checkin': {
      // historical 事件绝不可写入动态墙。
      if (event.historical !== false || event.payload.sharedToClub !== true) {
        return;
      }
      const checkinId = `${memberId}:${event.clientEventId}`;
      await db
        .prepare(
          'INSERT OR IGNORE INTO club_checkins (id, member_id, server_seq, action_id, book_id, title, note, scoring_date, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          checkinId,
          memberId,
          serverSeq,
          event.payload.actionId,
          event.payload.bookId ?? null,
          event.payload.title ?? null,
          event.payload.note ?? null,
          scoringDate,
          nowMs,
        )
        .run();
      return;
    }
    case 'highlight_upsert': {
      if (event.historical !== false) {
        return;
      }
      const payload = event.payload;
      const existing = await db
        .prepare('SELECT pack_id, note, user_note FROM club_highlights WHERE member_id = ? AND highlight_id = ?')
        .bind(memberId, payload.highlightId)
        .first<{ pack_id: string | null; note: string | null; user_note: string | null }>();
      const shared = payload.sharedToClub ? 1 : 0;
      const packId = payload.packId ?? existing?.pack_id ?? payload.bookId;
      const note = payload.note !== undefined ? payload.note : (existing?.note ?? null);
      const userNote = payload.userNote !== undefined ? payload.userNote : (existing?.user_note ?? null);
      await db
        .prepare(
          'INSERT INTO club_highlights (member_id, highlight_id, book_id, pack_id, pack_version, chapter_index, paragraph_index, chapter_content_hash, quote, note, user_note, shared_to_club, deleted_at_ms, server_seq, updated_at_ms) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
            + 'ON CONFLICT (member_id, highlight_id) DO UPDATE SET book_id = excluded.book_id, pack_id = excluded.pack_id, pack_version = excluded.pack_version, '
            + 'chapter_index = excluded.chapter_index, paragraph_index = excluded.paragraph_index, chapter_content_hash = excluded.chapter_content_hash, quote = excluded.quote, '
            + 'note = excluded.note, user_note = excluded.user_note, shared_to_club = excluded.shared_to_club, deleted_at_ms = excluded.deleted_at_ms, '
            + 'server_seq = excluded.server_seq, updated_at_ms = excluded.updated_at_ms',
        )
        .bind(
          memberId,
          payload.highlightId,
          payload.bookId,
          packId,
          payload.packVersion ?? null,
          payload.chapterIndex,
          payload.paragraphIndex,
          payload.chapterContentHash,
          payload.quote,
          note,
          userNote,
          shared,
          shared === 1 ? null : nowMs,
          serverSeq,
          nowMs,
        )
        .run();
      return;
    }
    case 'highlight_delete': {
      if (event.historical !== false) {
        return;
      }
      await db
        .prepare(
          'UPDATE club_highlights SET shared_to_club = 0, deleted_at_ms = ?, updated_at_ms = ?, server_seq = ? WHERE member_id = ? AND highlight_id = ?',
        )
        .bind(nowMs, nowMs, serverSeq, memberId, event.payload.highlightId)
        .run();
      return;
    }
    case 'club_poke': {
      if (event.historical !== false) {
        return;
      }
      const toMemberId = event.payload.toMemberId;
      if (toMemberId === memberId) {
        return;
      }
      const target = await db.prepare("SELECT id FROM members WHERE id = ? AND status = 'active'").bind(toMemberId).first<{ id: string }>();
      if (target === null) {
        return;
      }
      const pokeDate = toShanghaiDate(nowMs);
      // 当日已拍（唯一约束）静默忽略，绝不阻塞整批 ACK。
      await db
        .prepare('INSERT OR IGNORE INTO club_pokes (id, from_member_id, to_member_id, poke_date, created_at_ms) VALUES (?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), memberId, toMemberId, pokeDate, nowMs)
        .run();
      return;
    }
    default:
      // 其余类型不写投影。
      return;
  }
}
