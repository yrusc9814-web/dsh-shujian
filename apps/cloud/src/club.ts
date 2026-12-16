/**
 * 书院聚合 API（T-M4-B2）：书院总览（榜单 / 动态 / 拍一拍）、打卡点赞、共享划线。
 *
 * 权威周分计算与冻结归档复用 sync.ts 导出的服务函数，绝不本地重算积分规则。
 */

import { toShanghaiDate, toShanghaiWeekStart as weekStartOf } from '@glint/core/scoring';
import { Hono } from 'hono';

import { errorResponse, readJsonBody } from './http';
import { settleEndedSprints } from './sprints';
import { computeUnifiedMemberWeekScore, ensureFrozenWeeks, ensureWeekFrozen } from './sync';
import type { AppEnv } from './types';

/** weekStart 查询参数：严格 YYYY-MM-DD 形态（真实性由 toShanghaiWeekStart 校验）。 */
const WEEK_START_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** packId 安全校验（与 packs.ts 同口径）。 */
const PACK_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;

/** 榜单条目。 */
interface LeaderboardEntry {
  rank: number;
  memberId: string;
  displayName: string;
  avatarHue: number;
  role: string;
  dailyPoints: number;
  sprintBonusPoints: number;
  totalPoints: number;
  studyDayCount: number;
  latestReading: {
    bookKey: string;
    title: string | null;
    resetEpoch: number;
    chapterIndex: number;
    paragraphIndex: number;
    updatedAtMs: number;
  } | null;
  pokedTodayByMe: boolean;
}

/** 解析可选 weekStart 参数；非法返回 null（调用方 400）。 */
function parseWeekStartParam(raw: string | undefined, currentWeekStart: string): string | null {
  if (raw === undefined || raw === '') {
    return currentWeekStart;
  }
  if (!WEEK_START_PATTERN.test(raw)) {
    return null;
  }
  try {
    if (weekStartOf(raw) !== raw) {
      return null;
    }
  } catch {
    // RangeError：非法公历日期。
    return null;
  }
  return raw;
}

/** 创建 /api/v1/club 子应用（requireAuth 已在挂载点之上）。 */
export function createClubRoutes() {
  const club = new Hono<AppEnv>();

  // -- GET /club/overview -------------------------------------------------------
  club.get('/overview', async (c) => {
    const nowMs = c.var.now();
    const authMemberId = c.get('authMemberId');
    const db = c.env.DB;
    const todayShanghai = toShanghaiDate(nowMs);
    const currentWeekStart = weekStartOf(todayShanghai);
    const weekStart = parseWeekStartParam(c.req.query('weekStart'), currentWeekStart);
    if (weekStart === null) {
      return errorResponse(400, 'sync.failed_retry');
    }

    // VAN-255：先幂等结算所有已结束冲榜赛，保证实时榜与冻结口径一致。
    await settleEndedSprints(db, nowMs);
    // 幂等归档上周；请求历史周时确保该周已冻结。
    await ensureFrozenWeeks(db, nowMs);
    if (weekStart < currentWeekStart) {
      await ensureWeekFrozen(db, weekStart, nowMs);
    }

    const members = await db
      .prepare("SELECT id, display_name, role, avatar_hue, created_at_ms FROM members WHERE status = 'active'")
      .all<{ id: string; display_name: string; role: string; avatar_hue: number; created_at_ms: number }>();

    const isFrozen = weekStart < currentWeekStart;
    // 内部临时结构额外携带 createdAtMs 用于稳定排序；对外 JSON 只输出规范字段。
    const ranked: Array<{ entry: LeaderboardEntry; createdAtMs: number }> = [];
    for (const member of members.results) {
      let dailyPoints: number;
      let sprintBonusPoints: number;
      let studyDayCount: number;
      if (isFrozen) {
        // 已存在的冻结快照永远直接读，绝不重新计算覆盖。
        const frozen = await db
          .prepare(
            'SELECT daily_points, sprint_bonus_points, total_points, study_day_count FROM frozen_weekly_scores WHERE week_start = ? AND member_id = ?',
          )
          .bind(weekStart, member.id)
          .first<{ daily_points: number; sprint_bonus_points: number; total_points: number; study_day_count: number }>();
        if (frozen !== null) {
          dailyPoints = frozen.daily_points;
          sprintBonusPoints = frozen.sprint_bonus_points;
          studyDayCount = frozen.study_day_count;
        } else {
          // 后来加入的新成员没有快照：补算并落冻结行（含该周已结算冲榜加分）。
          const unified = await computeUnifiedMemberWeekScore(db, member.id, weekStart, nowMs);
          dailyPoints = unified.dailyPoints;
          studyDayCount = unified.studyDayCount;
          sprintBonusPoints = unified.sprintBonusPoints;
          await db
            .prepare(
              'INSERT OR IGNORE INTO frozen_weekly_scores (week_start, member_id, daily_points, sprint_bonus_points, total_points, study_day_count, frozen_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
            )
            .bind(weekStart, member.id, dailyPoints, sprintBonusPoints, unified.totalPoints, studyDayCount, nowMs)
            .run();
        }
      } else {
        // 当前周实时榜：日常分 + 已结算冲榜加分（统一入口）。
        const unified = await computeUnifiedMemberWeekScore(db, member.id, weekStart, nowMs);
        dailyPoints = unified.dailyPoints;
        studyDayCount = unified.studyDayCount;
        sprintBonusPoints = unified.sprintBonusPoints;
      }

      const latestReadingRow = await db
        .prepare(
          'SELECT book_key, reset_epoch, chapter_index, paragraph_index, updated_at_ms FROM club_reading_states WHERE member_id = ? ORDER BY updated_at_ms DESC LIMIT 1',
        )
        .bind(member.id)
        .first<{ book_key: string; reset_epoch: number; chapter_index: number; paragraph_index: number; updated_at_ms: number }>();
      let latestReading: LeaderboardEntry['latestReading'] = null;
      if (latestReadingRow !== null) {
        const titleRow = await db
          .prepare(
            'SELECT title FROM club_checkins WHERE member_id = ? AND book_id = ? AND title IS NOT NULL ORDER BY created_at_ms DESC LIMIT 1',
          )
          .bind(member.id, latestReadingRow.book_key)
          .first<{ title: string }>();
        latestReading = {
          bookKey: latestReadingRow.book_key,
          title: titleRow?.title ?? null,
          resetEpoch: latestReadingRow.reset_epoch,
          chapterIndex: latestReadingRow.chapter_index,
          paragraphIndex: latestReadingRow.paragraph_index,
          updatedAtMs: latestReadingRow.updated_at_ms,
        };
      }

      const pokedToday = await db
        .prepare('SELECT 1 AS hit FROM club_pokes WHERE from_member_id = ? AND to_member_id = ? AND poke_date = ?')
        .bind(authMemberId, member.id, todayShanghai)
        .first<{ hit: number }>();

      ranked.push({
        entry: {
          rank: 0,
          memberId: member.id,
          displayName: member.display_name,
          avatarHue: member.avatar_hue,
          role: member.role,
          dailyPoints,
          sprintBonusPoints,
          totalPoints: dailyPoints + sprintBonusPoints,
          studyDayCount,
          latestReading,
          pokedTodayByMe: pokedToday !== null,
        },
        createdAtMs: member.created_at_ms,
      });
    }
    // 规范排序：totalPoints DESC → studyDayCount DESC → createdAtMs ASC → memberId ASC（稳定兜底）。
    ranked.sort(
      (a, b) =>
        b.entry.totalPoints - a.entry.totalPoints ||
        b.entry.studyDayCount - a.entry.studyDayCount ||
        a.createdAtMs - b.createdAtMs ||
        a.entry.memberId.localeCompare(b.entry.memberId),
    );
    const leaderboard = ranked.map((item, index) => {
      item.entry.rank = index + 1;
      return item.entry;
    });

    const feedRows = await db
      .prepare(
        'SELECT c.id AS checkin_id, c.member_id, c.action_id, c.book_id, c.title, c.note, c.scoring_date, c.created_at_ms, '
          + 'm.display_name, m.avatar_hue, '
          + '(SELECT COUNT(*) FROM club_checkin_likes l INNER JOIN members lm ON lm.id = l.member_id WHERE l.checkin_id = c.id AND lm.status = \'active\') AS like_count, '
          + 'EXISTS(SELECT 1 FROM club_checkin_likes l WHERE l.checkin_id = c.id AND l.member_id = ?) AS liked_by_me '
          + 'FROM club_checkins c INNER JOIN members m ON m.id = c.member_id '
          + "WHERE m.status = 'active' "
          + 'ORDER BY c.created_at_ms DESC, c.server_seq DESC LIMIT 50',
      )
      .bind(authMemberId)
      .all<{
        checkin_id: string;
        member_id: string;
        action_id: string;
        book_id: string | null;
        title: string | null;
        note: string | null;
        scoring_date: string;
        created_at_ms: number;
        display_name: string;
        avatar_hue: number;
        like_count: number;
        liked_by_me: number;
      }>();
    const feed = feedRows.results.map((row) => ({
      checkinId: row.checkin_id,
      memberId: row.member_id,
      displayName: row.display_name,
      avatarHue: row.avatar_hue,
      actionId: row.action_id,
      bookId: row.book_id,
      title: row.title,
      note: row.note,
      scoringDate: row.scoring_date,
      createdAtMs: row.created_at_ms,
      likeCount: row.like_count,
      likedByMe: row.liked_by_me === 1,
    }));

    const pokeRows = await db
      .prepare(
        'SELECT p.id AS poke_id, p.from_member_id, p.poke_date, p.created_at_ms, m.display_name, m.avatar_hue '
          + 'FROM club_pokes p INNER JOIN members m ON m.id = p.from_member_id '
          + 'WHERE p.to_member_id = ? AND p.read_at_ms IS NULL '
          + 'ORDER BY p.created_at_ms DESC',
      )
      .bind(authMemberId)
      .all<{ poke_id: string; from_member_id: string; poke_date: string; created_at_ms: number; display_name: string; avatar_hue: number }>();
    const unreadPokes = pokeRows.results.map((row) => ({
      pokeId: row.poke_id,
      fromMemberId: row.from_member_id,
      displayName: row.display_name,
      avatarHue: row.avatar_hue,
      pokeDate: row.poke_date,
      createdAtMs: row.created_at_ms,
    }));

    const clubMeta = await db.prepare('SELECT club_name FROM club_meta WHERE id = 1').first<{ club_name: string | null }>();

    return c.json({
      ok: true,
      clubName: clubMeta?.club_name ?? null,
      weekStart,
      isFrozen,
      serverNowMs: nowMs,
      shanghaiDate: todayShanghai,
      leaderboard,
      feed,
      unreadPokes,
      unreadPokeCount: unreadPokes.length,
    });
  });

  // -- POST /club/pokes ----------------------------------------------------------
  club.post('/pokes', async (c) => {
    const nowMs = c.var.now();
    const authMemberId = c.get('authMemberId');
    const body = await readJsonBody(c.req);
    if (
      body === null ||
      typeof body.toMemberId !== 'string' ||
      body.toMemberId.trim().length === 0 ||
      body.toMemberId.length > 64
    ) {
      return errorResponse(400, 'sync.failed_retry');
    }
    const toMemberId = body.toMemberId;
    if (toMemberId === authMemberId) {
      return errorResponse(400, 'sync.failed_retry', undefined, '不能拍一拍自己。');
    }
    const target = await c.env.DB.prepare("SELECT id FROM members WHERE id = ? AND status = 'active'").bind(toMemberId).first<{ id: string }>();
    if (target === null) {
      return errorResponse(404, 'sync.failed_retry', undefined, '成员不存在或已离开书院。');
    }
    const pokeDate = toShanghaiDate(nowMs);
    const pokeId = crypto.randomUUID();
    const insert = await c.env.DB.prepare(
      'INSERT OR IGNORE INTO club_pokes (id, from_member_id, to_member_id, poke_date, created_at_ms) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(pokeId, authMemberId, toMemberId, pokeDate, nowMs)
      .run();
    if ((insert.meta.changes ?? 0) === 0) {
      return Response.json(
        { ok: false, errorCode: 'club.poke_daily_limit', message: '今天已经拍过这位书友啦，明天再来打招呼吧。' },
        { status: 409 },
      );
    }
    return c.json({ ok: true, pokeId, pokeDate });
  });

  // -- POST /club/pokes/read -------------------------------------------------------
  club.post('/pokes/read', async (c) => {
    const nowMs = c.var.now();
    const authMemberId = c.get('authMemberId');
    const body = await readJsonBody(c.req);
    if (body !== null && body.upToCreatedAtMs !== undefined) {
      const upTo = body.upToCreatedAtMs;
      if (typeof upTo !== 'number' || !Number.isFinite(upTo) || !Number.isInteger(upTo) || upTo < 0) {
        return errorResponse(400, 'sync.failed_retry');
      }
      const result = await c.env.DB.prepare(
        'UPDATE club_pokes SET read_at_ms = ? WHERE to_member_id = ? AND read_at_ms IS NULL AND created_at_ms <= ?',
      )
        .bind(nowMs, authMemberId, upTo)
        .run();
      return c.json({ ok: true, markedCount: result.meta.changes ?? 0 });
    }
    // body 为 null（空 body）或 {}：标记全部未读。
    const result = await c.env.DB.prepare('UPDATE club_pokes SET read_at_ms = ? WHERE to_member_id = ? AND read_at_ms IS NULL')
      .bind(nowMs, authMemberId)
      .run();
    return c.json({ ok: true, markedCount: result.meta.changes ?? 0 });
  });

  // -- POST /club/checkins/:checkinId/like -------------------------------------------
  club.post('/checkins/:checkinId/like', async (c) => {
    const nowMs = c.var.now();
    const authMemberId = c.get('authMemberId');
    const checkinId = c.req.param('checkinId');
    const body = await readJsonBody(c.req);
    let liked = true;
    if (body !== null && body.liked !== undefined) {
      if (typeof body.liked !== 'boolean') {
        return errorResponse(400, 'sync.failed_retry');
      }
      liked = body.liked;
    }
    const checkin = await c.env.DB.prepare(
      'SELECT c.id FROM club_checkins c INNER JOIN members m ON m.id = c.member_id WHERE c.id = ? AND m.status = \'active\'',
    )
      .bind(checkinId)
      .first<{ id: string }>();
    if (checkin === null) {
      return errorResponse(404, 'sync.failed_retry', undefined, '打卡记录不存在。');
    }
    if (liked) {
      await c.env.DB.prepare('INSERT OR IGNORE INTO club_checkin_likes (checkin_id, member_id, created_at_ms) VALUES (?, ?, ?)')
        .bind(checkinId, authMemberId, nowMs)
        .run();
    } else {
      await c.env.DB.prepare('DELETE FROM club_checkin_likes WHERE checkin_id = ? AND member_id = ?')
        .bind(checkinId, authMemberId)
        .run();
    }
    const countRow = await c.env.DB.prepare(
      'SELECT COUNT(*) AS total FROM club_checkin_likes l INNER JOIN members lm ON lm.id = l.member_id '
        + "WHERE l.checkin_id = ? AND lm.status = 'active'",
    )
      .bind(checkinId)
      .first<{ total: number }>();
    return c.json({ ok: true, checkinId, liked, likeCount: countRow?.total ?? 0 });
  });

  // -- GET /club/books/:packId/highlights ----------------------------------------------
  club.get('/books/:packId/highlights', async (c) => {
    const packId = c.req.param('packId');
    if (!PACK_ID_PATTERN.test(packId) || packId.includes('..')) {
      return errorResponse(400, 'import.glint_json_invalid');
    }
    const rows = await c.env.DB.prepare(
      'SELECT h.highlight_id, h.member_id, m.display_name, m.avatar_hue, COALESCE(h.pack_id, h.book_id) AS pack_id, h.pack_version, '
        + 'h.chapter_index, h.paragraph_index, h.chapter_content_hash, h.quote, h.user_note, h.updated_at_ms '
        + 'FROM club_highlights h INNER JOIN members m ON m.id = h.member_id '
        + "WHERE m.status = 'active' AND h.shared_to_club = 1 AND h.deleted_at_ms IS NULL AND (h.pack_id = ? OR h.book_id = ?) "
        + 'ORDER BY h.updated_at_ms DESC, h.highlight_id ASC',
    )
      .bind(packId, packId)
      .all<{
        highlight_id: string;
        member_id: string;
        display_name: string;
        avatar_hue: number;
        pack_id: string;
        pack_version: number | null;
        chapter_index: number;
        paragraph_index: number;
        chapter_content_hash: string;
        quote: string;
        user_note: string | null;
        updated_at_ms: number;
      }>();
    const highlights = rows.results.map((row) => ({
      highlightId: row.highlight_id,
      memberId: row.member_id,
      displayName: row.display_name,
      avatarHue: row.avatar_hue,
      packId: row.pack_id,
      packVersion: row.pack_version,
      chapterIndex: row.chapter_index,
      paragraphIndex: row.paragraph_index,
      chapterContentHash: row.chapter_content_hash,
      quote: row.quote,
      userNote: row.user_note,
      updatedAtMs: row.updated_at_ms,
    }));
    return c.json({ ok: true, packId, highlights });
  });

  return club;
}
