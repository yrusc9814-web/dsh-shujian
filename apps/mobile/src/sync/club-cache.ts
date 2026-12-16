/**
 * 书院只读缓存读写（T-M4-B3 / VAN-251）。
 *
 * 两张缓存表与个人学习账本物理隔离：`club_overview_cache` 存书院概览
 * （周榜 / 动态墙 / 未读拍一拍），`club_peer_highlights_cache` 存同书院
 * 成员共享划线。只用于离线秒开，不参与个人积分 / 首次答对去重。
 */
import type { SqliteDriver } from '../db/driver';

/** `GET /api/v1/club/overview` 的缓存快照。 */
export interface ClubOverviewCacheInput {
  readonly weekStart: string;
  readonly clubName: string | null;
  readonly isFrozen: boolean;
  readonly serverNowMs: number;
  readonly shanghaiDate: string;
  readonly leaderboard: readonly unknown[];
  readonly feed: readonly unknown[];
  readonly unreadPokes: readonly unknown[];
  readonly unreadPokeCount: number;
  readonly updatedAtMs?: number;
}

/** `GET /api/v1/club/books/:packId/highlights` 的单条缓存。 */
export interface ClubPeerHighlightCacheInput {
  readonly packId: string;
  readonly highlightId: string;
  readonly memberId: string;
  readonly displayName: string;
  readonly avatarHue: number;
  readonly packVersion: number | null;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly chapterContentHash: string;
  readonly quote: string;
  readonly userNote: string | null;
  readonly updatedAtMs: number;
}

/** 缓存读取结果（坏 JSON 回空数组，永不抛错）。 */
export interface ClubOverviewCacheRecord {
  readonly weekStart: string;
  readonly clubName: string | null;
  readonly isFrozen: boolean;
  readonly serverNowMs: number;
  readonly shanghaiDate: string;
  readonly leaderboard: readonly unknown[];
  readonly feed: readonly unknown[];
  readonly unreadPokes: readonly unknown[];
  readonly unreadPokeCount: number;
  readonly updatedAtMs: number;
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 覆盖写入一周的书院概览缓存（单事务）。 */
export async function saveClubOverviewCache(
  driver: SqliteDriver,
  input: ClubOverviewCacheInput,
): Promise<void> {
  const updatedAtMs = input.updatedAtMs ?? Date.now();
  await driver.withTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO club_overview_cache (
         week_start, club_name, is_frozen, server_now_ms, shanghai_date,
         leaderboard_json, feed_json, unread_pokes_json, unread_poke_count, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(week_start) DO UPDATE SET
         club_name = excluded.club_name,
         is_frozen = excluded.is_frozen,
         server_now_ms = excluded.server_now_ms,
         shanghai_date = excluded.shanghai_date,
         leaderboard_json = excluded.leaderboard_json,
         feed_json = excluded.feed_json,
         unread_pokes_json = excluded.unread_pokes_json,
         unread_poke_count = excluded.unread_poke_count,
         updated_at_ms = excluded.updated_at_ms`,
      [
        input.weekStart,
        input.clubName,
        input.isFrozen ? 1 : 0,
        input.serverNowMs,
        input.shanghaiDate,
        JSON.stringify(input.leaderboard),
        JSON.stringify(input.feed),
        JSON.stringify(input.unreadPokes),
        input.unreadPokeCount,
        updatedAtMs,
      ],
    );
  });
}

/** 读取指定周的书院概览缓存；不存在返回 null。 */
export async function readClubOverviewCache(
  driver: SqliteDriver,
  weekStart: string,
): Promise<ClubOverviewCacheRecord | null> {
  const row = await driver.getFirst<{
    readonly week_start: string;
    readonly club_name: string | null;
    readonly is_frozen: number;
    readonly server_now_ms: number;
    readonly shanghai_date: string;
    readonly leaderboard_json: string;
    readonly feed_json: string;
    readonly unread_pokes_json: string;
    readonly unread_poke_count: number;
    readonly updated_at_ms: number;
  }>('SELECT * FROM club_overview_cache WHERE week_start = ?', [weekStart]);
  if (row === null) {
    return null;
  }
  return {
    weekStart: row.week_start,
    clubName: row.club_name,
    isFrozen: row.is_frozen === 1,
    serverNowMs: row.server_now_ms,
    shanghaiDate: row.shanghai_date,
    leaderboard: parseJsonArray(row.leaderboard_json),
    feed: parseJsonArray(row.feed_json),
    unreadPokes: parseJsonArray(row.unread_pokes_json),
    unreadPokeCount: row.unread_poke_count,
    updatedAtMs: row.updated_at_ms,
  };
}

/** 覆盖写入某书包的书院共享划线缓存（单事务，先清后写）。 */
export async function saveClubPeerHighlightsCache(
  driver: SqliteDriver,
  packId: string,
  highlights: readonly ClubPeerHighlightCacheInput[],
): Promise<void> {
  await driver.withTransaction(async (tx) => {
    await tx.run('DELETE FROM club_peer_highlights_cache WHERE pack_id = ?', [packId]);
    for (const item of highlights) {
      await tx.run(
        `INSERT INTO club_peer_highlights_cache (
           pack_id, highlight_id, member_id, display_name, avatar_hue, pack_version,
           chapter_index, paragraph_index, chapter_content_hash, quote, user_note, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pack_id, highlight_id) DO UPDATE SET
           member_id = excluded.member_id,
           display_name = excluded.display_name,
           avatar_hue = excluded.avatar_hue,
           pack_version = excluded.pack_version,
           chapter_index = excluded.chapter_index,
           paragraph_index = excluded.paragraph_index,
           chapter_content_hash = excluded.chapter_content_hash,
           quote = excluded.quote,
           user_note = excluded.user_note,
           updated_at_ms = excluded.updated_at_ms`,
        [
          item.packId,
          item.highlightId,
          item.memberId,
          item.displayName,
          item.avatarHue,
          item.packVersion,
          item.chapterIndex,
          item.paragraphIndex,
          item.chapterContentHash,
          item.quote,
          item.userNote,
          item.updatedAtMs,
        ],
      );
    }
  });
}

/** 读取某书包（可选某章）的书院共享划线缓存。 */
export async function readClubPeerHighlightsCache(
  driver: SqliteDriver,
  packId: string,
  chapterIndex?: number,
): Promise<ClubPeerHighlightCacheInput[]> {
  const rows =
    chapterIndex === undefined
      ? await driver.getAll<{
          readonly pack_id: string;
          readonly highlight_id: string;
          readonly member_id: string;
          readonly display_name: string;
          readonly avatar_hue: number;
          readonly pack_version: number | null;
          readonly chapter_index: number;
          readonly paragraph_index: number;
          readonly chapter_content_hash: string;
          readonly quote: string;
          readonly user_note: string | null;
          readonly updated_at_ms: number;
        }>(
          `SELECT pack_id, highlight_id, member_id, display_name, avatar_hue, pack_version,
                  chapter_index, paragraph_index, chapter_content_hash, quote, user_note, updated_at_ms
             FROM club_peer_highlights_cache
            WHERE pack_id = ?
            ORDER BY chapter_index ASC, paragraph_index ASC, highlight_id ASC`,
          [packId],
        )
      : await driver.getAll<{
          readonly pack_id: string;
          readonly highlight_id: string;
          readonly member_id: string;
          readonly display_name: string;
          readonly avatar_hue: number;
          readonly pack_version: number | null;
          readonly chapter_index: number;
          readonly paragraph_index: number;
          readonly chapter_content_hash: string;
          readonly quote: string;
          readonly user_note: string | null;
          readonly updated_at_ms: number;
        }>(
          `SELECT pack_id, highlight_id, member_id, display_name, avatar_hue, pack_version,
                  chapter_index, paragraph_index, chapter_content_hash, quote, user_note, updated_at_ms
             FROM club_peer_highlights_cache
            WHERE pack_id = ? AND chapter_index = ?
            ORDER BY paragraph_index ASC, highlight_id ASC`,
          [packId, chapterIndex],
        );
  return rows.map((row) => ({
    packId: row.pack_id,
    highlightId: row.highlight_id,
    memberId: row.member_id,
    displayName: row.display_name,
    avatarHue: row.avatar_hue,
    packVersion: row.pack_version,
    chapterIndex: row.chapter_index,
    paragraphIndex: row.paragraph_index,
    chapterContentHash: row.chapter_content_hash,
    quote: row.quote,
    userNote: row.user_note,
    updatedAtMs: row.updated_at_ms,
  }));
}
