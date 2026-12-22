/**
 * 今日页真实 SQLite 聚合服务（VAN-247）。
 *
 * 责任边界：
 * - 只面向 `SqliteDriver`，Node `node:sqlite` 与真机 `expo-sqlite` 跑同一套 SQL；
 * - 所有积分与自然周计算**直接从 `@glint/core` import**（`computeDailyScore` /
 *   `computeWeeklyScoreSummary` / `syncRecordsToDailyScoreEvents` / `syncEventSchema` /
 *   `toShanghaiWeekStart`），本文件绝不重复实现一套计分口径；
 * - 「本周分」与「累计已练」严格分开：前者来自 `sync_outbox` 事件重放，
 *   后者来自业务表真实行数，两者不混用、不互相推算；
 * - 收藏 / 感悟一律复用 `highlight-store` 的原子写（`upsertParagraphHighlight` /
 *   `setHighlightFavorite`），**取消收藏只翻收藏位、绝不软删划线**，
 *   保证「今日书见」与「我的收藏金句本」即时互通且批注零丢失；
 * - 任何一行坏数据（非法 payload、坏 JSON、越界落点）都只跳过该行，绝不整页抛错。
 *
 * 平台无关：本文件不 import 任何原生模块，也不触碰 React。
 */
import {
  computeDailyScore,
  computeWeeklyScoreSummary,
  isPosterHue,
  localDateSchema,
  POSTER_MOTIFS,
  resolvePosterHue,
  resolvePosterMotif,
  syncEventSchema,
  syncRecordsToDailyScoreEvents,
  toShanghaiDate,
  toShanghaiWeekStart,
} from '@glint/core';
import type { DailyScoreEvent, PosterHue, PosterMotif, SyncOrderedRecord } from '@glint/core';

import type { SqliteDriver } from './driver';
import {
  isAnchoredHighlight,
  setHighlightFavorite,
  upsertParagraphHighlight,
  type HighlightNoteRecord,
} from './highlight-store';
import { countPendingSyncOutbox } from './outbox';
import { listLibraryBooks } from './library-store';
import { listReviewQueue } from './practice-store';

/** 今日沉浸阅读目标：读满 3 分钟自动打勾。 */
export const TODAY_READING_TARGET_SECONDS = 180;
/** 「5 题随堂微练」的默认题量（与训练场默认组卷一致）。 */
export const TODAY_QUICK_PRACTICE_LIMIT = 5;

/** `app_meta` 里的今日书见轮换游标（非敏感配置）。 */
export const TODAY_ROTATION_META_KEY = 'today_inspiration_rotation';

/* ------------------------------------------------------------------ */
/* 对外视图模型                                                        */
/* ------------------------------------------------------------------ */

/** 累计沉淀（与「本周分」清晰分开）。 */
export interface TodayCumulativeStats {
  /** 累计掌握题数：任一次答对或自评掌握的去重题数。 */
  readonly masteredQuestionCount: number;
  /** 累计已答次数：`quiz_attempts` 行数。 */
  readonly answeredAttemptCount: number;
  /** 累计领悟知识卡数：`card_progress.status = 'understood'`。 */
  readonly understoodCardCount: number;
  /** 累计完成对练场次：`roleplay_summaries` 行数。 */
  readonly roleplaySessionCount: number;
  /** 累计收藏金句数：活跃且 `is_favorite = 1`。 */
  readonly favoriteHighlightCount: number;
}

/** 每日书见当前展示的一条灵感。 */
export interface TodayInspirationView {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
  /** 灵感行自身 id（M-16：草稿按 `bookId + inspirationId` 精确隔离）。 */
  readonly inspirationId: string;
  readonly quote: string;
  /** 书里自带的导读 / 批注（若书包提供）。 */
  readonly note: string | null;
  /** 有效落点；无法跳原文时为 null。 */
  readonly chapterIndex: number | null;
  readonly paragraphIndex: number | null;
  /** 落点章节标题（无标题时回落「第 N 章」）。 */
  readonly chapterLabel: string | null;
  /** 是否有合法章节落点可跳原文 / 可写划线批注。 */
  readonly jumpable: boolean;
  /** 当前段落是否已在收藏金句本中。 */
  readonly isFavorite: boolean;
  /** 用户已写的感悟（同段 `user` 批注）。 */
  readonly userNote: string | null;
  /** 命中收藏时对应的活跃划线 id。 */
  readonly highlightId: string | null;
  /** 全库活跃灵感总数（供「换一条」语义与测试）。 */
  readonly totalCount: number;
  /** 本次取模使用的轮换序号。 */
  readonly rotationIndex: number;
}

/** 今日主线推荐。 */
export interface TodayRecommendation {
  readonly kind: 'continue_reading' | 'start_reading';
  readonly bookId: string;
  readonly bookTitle: string;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
  /** 最近续读章节（0 起）。 */
  readonly chapterIndex: number;
  readonly chapterLabel: string;
  /** 0..1 的真实阅读进度。 */
  readonly progress: number;
  /** 进度百分比整数（0..100）。 */
  readonly progressPercent: number;
}

/** 今日三项轻行动里的一项。 */
export interface TodayActionState {
  readonly done: boolean;
  readonly meta: string;
}

/** 今日真实进度清单（自动由 SQLite 完成态驱动，不可手动刷分）。 */
export interface TodayActions {
  readonly reading: {
    readonly done: boolean;
    readonly activeSeconds: number;
    readonly targetSeconds: number;
    readonly meta: string;
  };
  readonly practice: {
    readonly done: boolean;
    readonly attemptCount: number;
    readonly roleplayCount: number;
    readonly meta: string;
  };
  readonly checkin: {
    readonly done: boolean;
    readonly count: number;
    /** 今日最近一条打卡摘要（标题 + 备注）。 */
    readonly latestNote: string | null;
    readonly meta: string;
  };
}

/** 今日页完整快照。 */
export interface TodaySnapshot {
  readonly asOfLocalDate: string;
  readonly generatedAtMs: number;
  readonly streakDays: number;
  /** 本自然周（上海时间周一 00:00 起）累计得分。 */
  readonly weeklyPoints: number;
  /**
   * 本机待确认（尚未被云端 ack）的积分事件数（M-13）。
   *
   * 与 `weeklyPoints` 互补：前者是已计入本周分的真实得分，后者诚实地告诉用户
   * 「还有多少条积分在等确认」，绝不把两者混成一个数字。
   */
  readonly unackedScoreEventCount: number;
  /** 今日得分。 */
  readonly todayPoints: number;
  readonly dueReviewCount: number;
  readonly activeBookCount: number;
  /** 已开始但未读完的在读书数。 */
  readonly readingBookCount: number;
  readonly cumulative: TodayCumulativeStats;
  readonly inspiration: TodayInspirationView | null;
  readonly recommendation: TodayRecommendation | null;
  readonly actions: TodayActions;
  readonly quickPracticeLimit: number;
}

/** 本机同步状态摘要（供设置页消费）。 */
export interface LocalSyncStatus {
  readonly mode: 'standalone_offline';
  readonly pendingOutboxCount: number;
  readonly ackedEventCount: number;
  readonly lastServerSeq: number;
  readonly clientInstallId: string;
}

/** 收藏 / 感悟写入结果。 */
export type TodayFavoriteOutcome =
  | {
      readonly kind: 'saved';
      readonly highlightId: string;
      readonly userNote: string | null;
    }
  | { readonly kind: 'removed'; readonly highlightId: string | null }
  /** 该灵感没有合法章节落点：不写库、不伪造收藏。 */
  | { readonly kind: 'unavailable' };

/* ------------------------------------------------------------------ */
/* 纯工具                                                              */
/* ------------------------------------------------------------------ */

/** `YYYY-MM-DD` → 1970-01-01 起的天数（纯整数计算，不依赖本机时区）。 */
export function daysSinceEpoch(localDate: string): number {
  const year = Number(localDate.slice(0, 4));
  const month = Number(localDate.slice(5, 7));
  const day = Number(localDate.slice(8, 10));
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** `YYYY-MM-DD` 平移若干自然日（负数为向前），返回同格式日期。 */
export function shiftLocalDate(localDate: string, days: number): string {
  const shifted = new Date((daysSinceEpoch(localDate) + days) * 86_400_000);
  const year = shifted.getUTCFullYear();
  const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0');
  const day = `${shifted.getUTCDate()}`.padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : fallback;
}

/** 书包里的 `cover_motif` 若是合法枚举值就用它，否则按 bookId 确定性推导。 */
function resolveMotif(bookId: string, raw: string | null): PosterMotif {
  if (raw !== null && (POSTER_MOTIFS as readonly string[]).includes(raw)) {
    return raw as PosterMotif;
  }
  return resolvePosterMotif(bookId);
}

function trimmedOrNull(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function firstUserNote(notes: readonly HighlightNoteRecord[]): string | null {
  for (const note of notes) {
    if (note.source !== 'user') {
      continue;
    }
    const body = note.body.trim();
    if (body.length > 0) {
      return body;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 计分事件重放                                                        */
/* ------------------------------------------------------------------ */

interface OutboxRow {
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
}

/**
 * 从 `sync_outbox LEFT JOIN sync_acked_events` 还原有序同步记录。
 *
 * - `serverSeq`：已确认取 `acked_seq`，未确认保持 null；
 * - `receivedAtMs`：已确认取服务端收到时间，未确认回落本地发生时间；
 * - 单行 payload 非法只跳过该行（`safeParse`），不让一条坏数据拖垮今日页。
 */
async function readOrderedRecords(driver: SqliteDriver): Promise<SyncOrderedRecord[]> {
  const rows = await driver.getAll<OutboxRow>(
    `SELECT so.local_seq, so.client_event_id, so.event_type, so.schema_version,
            so.local_date, so.historical, so.payload_json, so.created_at_ms,
            ack.acked_seq, ack.received_at_ms
       FROM sync_outbox so
       LEFT JOIN sync_acked_events ack ON ack.client_event_id = so.client_event_id
      ORDER BY so.local_seq ASC`,
  );
  const records: SyncOrderedRecord[] = [];
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    const parsed = syncEventSchema.safeParse({
      clientEventId: row.client_event_id,
      schemaVersion: row.schema_version,
      localDate: row.local_date,
      historical: row.historical === 1,
      type: row.event_type,
      payload,
    });
    if (!parsed.success) {
      continue;
    }
    records.push({
      event: parsed.data,
      serverSeq: row.acked_seq === null ? null : row.acked_seq,
      localSeq: row.local_seq,
      receivedAtMs: row.received_at_ms ?? row.created_at_ms,
    });
  }
  return records;
}

/* ------------------------------------------------------------------ */
/* 连续学习天数                                                        */
/* ------------------------------------------------------------------ */

interface DayRow {
  readonly local_date: string;
}

/**
 * 汇总全库非历史补录的真实学习活跃日集合。
 *
 * 数据来源（全部只认 `historical = 0`）：
 * - `quiz_attempts.answered_local_date`；
 * - `action_checkins.local_date`；
 * - `roleplay_summaries.local_date`；
 * - `daily_reading_logs.active_seconds > 0`（若该日奖励事件已标历史补录则剔除）；
 * - 计分事件重放后 `days` 里有得分的那一天（防御性补齐）。
 */
async function readActiveStudyDays(
  driver: SqliteDriver,
  scoreEvents: readonly DailyScoreEvent[],
): Promise<Set<string>> {
  const days = new Set<string>();
  const groups = [
    'SELECT DISTINCT answered_local_date AS local_date FROM quiz_attempts WHERE historical = 0',
    'SELECT DISTINCT local_date FROM action_checkins WHERE historical = 0',
    'SELECT DISTINCT local_date FROM roleplay_summaries WHERE historical = 0',
    `SELECT l.local_date AS local_date
       FROM daily_reading_logs l
       LEFT JOIN sync_outbox so ON so.client_event_id = l.reward_client_event_id
      WHERE l.active_seconds > 0 AND COALESCE(so.historical, 0) = 0`,
  ] as const;
  for (const sql of groups) {
    const rows = await driver.getAll<DayRow>(sql);
    for (const row of rows) {
      if (/^\d{4}-\d{2}-\d{2}$/u.test(row.local_date)) {
        days.add(row.local_date);
      }
    }
  }
  for (const day of computeDailyScore(scoreEvents).days) {
    if (day.points > 0) {
      days.add(day.scoringDate);
    }
  }
  return days;
}

/**
 * 确定性连击规则：
 * - 今天已有学习记录：从今天向前回溯连续自然日天数；
 * - 今天尚未开始但昨天有记录：从昨天向前回溯（早间打开 App 不把昨晚连击误显示为 0）；
 * - 今昨两天均无记录：0。
 */
export function countStreakDays(activeDays: ReadonlySet<string>, asOfLocalDate: string): number {
  let cursor: string;
  if (activeDays.has(asOfLocalDate)) {
    cursor = asOfLocalDate;
  } else {
    const yesterday = shiftLocalDate(asOfLocalDate, -1);
    if (!activeDays.has(yesterday)) {
      return 0;
    }
    cursor = yesterday;
  }
  let streak = 0;
  while (activeDays.has(cursor)) {
    streak += 1;
    cursor = shiftLocalDate(cursor, -1);
  }
  return streak;
}

/* ------------------------------------------------------------------ */
/* 累计沉淀与业务表统计                                                */
/* ------------------------------------------------------------------ */

interface CountRow {
  readonly value: number;
}

async function readCount(driver: SqliteDriver, sql: string, params: readonly (string | number)[] = []): Promise<number> {
  const row = await driver.getFirst<CountRow>(sql, params);
  return toNonNegativeInt(row?.value);
}

async function readCumulativeStats(driver: SqliteDriver): Promise<TodayCumulativeStats> {
  const masteredQuestionCount = await readCount(
    driver,
    `SELECT COUNT(*) AS value FROM (
       SELECT book_id, question_id FROM quiz_attempts
        WHERE is_correct = 1 OR self_rated_mastered = 1
        GROUP BY book_id, question_id
     )`,
  );
  const answeredAttemptCount = await readCount(driver, 'SELECT COUNT(*) AS value FROM quiz_attempts');
  const understoodCardCount = await readCount(
    driver,
    `SELECT COUNT(*) AS value FROM card_progress WHERE status = 'understood'`,
  );
  const roleplaySessionCount = await readCount(
    driver,
    'SELECT COUNT(*) AS value FROM roleplay_summaries',
  );
  const favoriteHighlightCount = await readCount(
    driver,
    `SELECT COUNT(*) AS value FROM highlights h
       JOIN books b ON b.id = h.book_id AND b.archived = 0
      WHERE h.deleted_at_ms IS NULL AND h.is_favorite = 1 AND h.member_id IS NULL`,
  );
  return {
    masteredQuestionCount,
    answeredAttemptCount,
    understoodCardCount,
    roleplaySessionCount,
    favoriteHighlightCount,
  };
}

interface ReadingLogRow {
  readonly active_seconds: number;
}

async function readTodayReadingSeconds(driver: SqliteDriver, localDate: string): Promise<number> {
  const row = await driver.getFirst<ReadingLogRow>(
    'SELECT active_seconds FROM daily_reading_logs WHERE local_date = ?',
    [localDate],
  );
  return toNonNegativeInt(row?.active_seconds);
}

interface TodayPracticeRow {
  readonly attempt_count: number;
  readonly roleplay_count: number;
}

async function readTodayPractice(driver: SqliteDriver, localDate: string): Promise<TodayPracticeRow> {
  const attempts = await readCount(
    driver,
    'SELECT COUNT(*) AS value FROM quiz_attempts WHERE historical = 0 AND answered_local_date = ?',
    [localDate],
  );
  const roleplays = await readCount(
    driver,
    'SELECT COUNT(*) AS value FROM roleplay_summaries WHERE historical = 0 AND local_date = ?',
    [localDate],
  );
  return { attempt_count: attempts, roleplay_count: roleplays };
}

interface TodayCheckinRow {
  readonly count: number;
  readonly latest_title: string | null;
  readonly latest_note: string | null;
}

async function readTodayCheckin(driver: SqliteDriver, localDate: string): Promise<TodayCheckinRow> {
  const count = await readCount(
    driver,
    'SELECT COUNT(*) AS value FROM action_checkins WHERE historical = 0 AND local_date = ?',
    [localDate],
  );
  const latest = await driver.getFirst<{
    readonly title: string | null;
    readonly note: string | null;
  }>(
    `SELECT title, note FROM action_checkins
      WHERE historical = 0 AND local_date = ?
      ORDER BY created_at_ms DESC, local_seq DESC
      LIMIT 1`,
    [localDate],
  );
  return {
    count,
    latest_title: latest?.title ?? null,
    latest_note: latest?.note ?? null,
  };
}

/* ------------------------------------------------------------------ */
/* 今日书见灵感池                                                      */
/* ------------------------------------------------------------------ */

interface InspirationRow {
  readonly book_id: string;
  readonly id: string;
  readonly quote: string;
  readonly note: string | null;
  readonly chapter_index: number | null;
  readonly evidence_chapter_index: number | null;
  readonly evidence_paragraph_index: number | null;
  readonly book_title: string;
  readonly cover_hue: string | null;
  readonly cover_motif: string | null;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
}

interface ChapterAnchorRow {
  readonly chapter_index: number;
  readonly title: string;
  readonly paragraph_count: number;
  readonly content_hash: string;
}

interface FavoriteRow {
  readonly id: string;
  readonly chapter_index: number;
  readonly paragraph_index: number;
  readonly is_favorite: number;
  readonly chapter_content_hash: string;
  readonly detached_to_chapter_summary: number;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
}

async function readInspirationPool(driver: SqliteDriver): Promise<InspirationRow[]> {
  return driver.getAll<InspirationRow>(
    `SELECT i.book_id, i.id, i.quote, i.note, i.chapter_index,
            i.evidence_chapter_index, i.evidence_paragraph_index,
            b.title AS book_title, b.cover_hue, b.cover_motif,
            b.pack_id, b.pack_version
       FROM inspirations i
       JOIN books b ON b.id = i.book_id AND b.archived = 0
      WHERE i.archived = 0
      ORDER BY i.book_id ASC, i.sort_order ASC, i.id ASC`,
  );
}

/** 校验落点：章节必须活跃且段落下标在章内。 */
async function resolveLanding(
  driver: SqliteDriver,
  row: InspirationRow,
): Promise<{ readonly chapter: ChapterAnchorRow; readonly paragraphIndex: number } | null> {
  const chapterIndex = row.evidence_chapter_index ?? row.chapter_index;
  const paragraphIndex = row.evidence_paragraph_index;
  if (chapterIndex === null || paragraphIndex === null) {
    return null;
  }
  if (!Number.isInteger(chapterIndex) || chapterIndex < 0) {
    return null;
  }
  if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0) {
    return null;
  }
  const chapter = await driver.getFirst<ChapterAnchorRow>(
    `SELECT chapter_index, title, paragraph_count, content_hash FROM chapters
      WHERE book_id = ? AND chapter_index = ? AND archived = 0`,
    [row.book_id, chapterIndex],
  );
  if (chapter === null || paragraphIndex >= Math.max(0, chapter.paragraph_count)) {
    return null;
  }
  return { chapter, paragraphIndex };
}

/**
 * 读取同段「真实可挂载」的活跃划线（任意收藏态），按更新时间优先取最新一条。
 *
 * 安全红线（M3.5-A / M-05）：
 * - 只认本机所有权（`member_id IS NULL`）与未软删行；
 * - 必须同时满足当前活跃章节的 `content_hash` 一致、未标
 *   `detached_to_chapter_summary`、书包 id / 版本兼容（复用
 *   `isAnchoredHighlight` 的同一口径）；
 * - 绝不把章节改写后「已脱离正文」的旧批注错挂到新版同坐标灵感上；
 * - M3.5-C：同段常驻 1~2 条历史行，遍历全部候选并返回**第一条通过锚定校验**的记录，
 *   避免更新时间戳更晚的脱落旧行遮蔽新版合法划线。
 */
async function readParagraphHighlight(
  driver: SqliteDriver,
  params: {
    readonly bookId: string;
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
    readonly chapterContentHash: string;
    readonly chapterParagraphCount: number;
    readonly packId: string | null;
    readonly packVersion: number | null;
  },
): Promise<{ readonly highlightId: string; readonly isFavorite: boolean; readonly userNote: string | null } | null> {
  const rows = await driver.getAll<FavoriteRow>(
    `SELECT id, chapter_index, paragraph_index, is_favorite, chapter_content_hash,
            detached_to_chapter_summary, pack_id, pack_version
       FROM highlights
      WHERE book_id = ? AND chapter_index = ? AND paragraph_index = ?
        AND deleted_at_ms IS NULL AND member_id IS NULL
      ORDER BY updated_at_ms DESC, created_at_ms DESC`,
    [params.bookId, params.chapterIndex, params.paragraphIndex],
  );
  const row = rows.find((candidate) =>
    isAnchoredHighlight(
      {
        detachedToChapterSummary: candidate.detached_to_chapter_summary === 1,
        chapterContentHash: candidate.chapter_content_hash,
        paragraphIndex: candidate.paragraph_index,
        packId: candidate.pack_id,
        packVersion: candidate.pack_version,
      },
      {
        packId: params.packId,
        packVersion: params.packVersion,
        contentHash: params.chapterContentHash,
        paragraphCount: params.chapterParagraphCount,
      },
    ),
  );
  if (row === undefined) {
    return null;
  }
  const note = await driver.getFirst<{ readonly body: string }>(
    `SELECT body FROM highlight_notes
      WHERE highlight_id = ? AND source = 'user' AND deleted_at_ms IS NULL
      ORDER BY updated_at_ms DESC
      LIMIT 1`,
    [row.id],
  );
  return {
    highlightId: row.id,
    isFavorite: row.is_favorite === 1,
    userNote: trimmedOrNull(note?.body ?? null),
  };
}

async function buildInspiration(
  driver: SqliteDriver,
  row: InspirationRow,
  rotationIndex: number,
  totalCount: number,
): Promise<TodayInspirationView> {
  const hue: PosterHue =
    row.cover_hue !== null && isPosterHue(row.cover_hue)
      ? row.cover_hue
      : resolvePosterHue(row.book_id);
  const motif = resolveMotif(row.book_id, row.cover_motif);
  const landing = await resolveLanding(driver, row);
  if (landing === null) {
    return {
      bookId: row.book_id,
      bookTitle: row.book_title,
      hue,
      motif,
      inspirationId: row.id,
      quote: row.quote,
      note: trimmedOrNull(row.note),
      chapterIndex: null,
      paragraphIndex: null,
      chapterLabel: null,
      jumpable: false,
      isFavorite: false,
      userNote: null,
      highlightId: null,
      totalCount,
      rotationIndex,
    };
  }
  const existing = await readParagraphHighlight(driver, {
    bookId: row.book_id,
    chapterIndex: landing.chapter.chapter_index,
    paragraphIndex: landing.paragraphIndex,
    chapterContentHash: landing.chapter.content_hash,
    chapterParagraphCount: landing.chapter.paragraph_count,
    packId: row.pack_id,
    packVersion: row.pack_version,
  });
  const chapterTitle = landing.chapter.title.trim();
  return {
    bookId: row.book_id,
    bookTitle: row.book_title,
    hue,
    motif,
    inspirationId: row.id,
    quote: row.quote,
    note: trimmedOrNull(row.note),
    chapterIndex: landing.chapter.chapter_index,
    paragraphIndex: landing.paragraphIndex,
    chapterLabel:
      chapterTitle.length > 0
        ? chapterTitle
        : `第 ${landing.chapter.chapter_index + 1} 章`,
    jumpable: true,
    isFavorite: existing?.isFavorite === true,
    userNote: existing?.userNote ?? null,
    highlightId: existing?.highlightId ?? null,
    totalCount,
    rotationIndex,
  };
}

/* ------------------------------------------------------------------ */
/* 主线推荐                                                            */
/* ------------------------------------------------------------------ */

interface ResumeRow {
  readonly book_id: string;
  readonly resume_chapter_index: number;
  readonly updated_at_ms: number;
}

/**
 * 今日主线：优先「最近真正在读且未读完」，否则「最近首本藏书开始读」。
 *
 * 进度与书名一律复用 `listLibraryBooks` 的真实聚合（不重写一套进度公式）。
 *
 * M-19 三条硬规则：
 * 1. 只有 `chapterCount > 0` 的书才可推荐 —— 全库只有无正文纯题包时返回 `null`，
 *    绝不把用户推进空阅读器；
 * 2. 在读书按 `reading_progress.updated_at_ms DESC` 优先（同一毫秒时保持
 *    `readableBooks` 原顺序），确保「刚刚真正在读的那本」排第一顺位；
 * 3. 章节标题按 `resume_chapter_index` 精确命中；稀疏章号 / 旧章归档时优雅
 *    回退到该书第一章活跃章节。
 */
async function buildRecommendation(driver: SqliteDriver): Promise<TodayRecommendation | null> {
  const books = await listLibraryBooks(driver);
  const readableBooks = books.filter((book) => book.chapterCount > 0);
  if (readableBooks.length === 0) {
    return null;
  }
  const progressRows = await driver.getAll<ResumeRow>(
    'SELECT book_id, resume_chapter_index, updated_at_ms FROM reading_progress',
  );
  const progressByBook = new Map<string, ResumeRow>();
  for (const row of progressRows) {
    progressByBook.set(row.book_id, row);
  }
  const inProgressCandidates = readableBooks.filter(
    (book) => book.progress > 0 && book.progress < 1,
  );
  // 最近真实阅读时间：缺进度行按 0（排最后）；`sort` 稳定，同毫秒保持原顺序。
  const sortedInProgress = [...inProgressCandidates].sort((a, b) => {
    const aMs = progressByBook.get(a.id)?.updated_at_ms;
    const bMs = progressByBook.get(b.id)?.updated_at_ms;
    return (Number.isFinite(bMs) ? (bMs as number) : 0) -
      (Number.isFinite(aMs) ? (aMs as number) : 0);
  });
  const inProgress = sortedInProgress[0];
  const target = inProgress ?? readableBooks[0];
  if (target === undefined) {
    return null;
  }
  const resumeChapterIndex = progressByBook.get(target.id)?.resume_chapter_index;
  const resume = toNonNegativeInt(resumeChapterIndex);
  const resumeChapter =
    inProgress === undefined
      ? null
      : await driver.getFirst<ChapterAnchorRow>(
          `SELECT chapter_index, title, paragraph_count FROM chapters
            WHERE book_id = ? AND chapter_index = ? AND archived = 0`,
          [target.id, resume],
        );
  // 稀疏章号 / 旧章归档：精确未命中时回退到该书第一章活跃章节。
  const fallbackChapter =
    resumeChapter ??
    (await driver.getFirst<ChapterAnchorRow>(
      `SELECT chapter_index, title, paragraph_count FROM chapters
        WHERE book_id = ? AND archived = 0
        ORDER BY chapter_index ASC
        LIMIT 1`,
      [target.id],
    ));
  const chapterIndex = fallbackChapter?.chapter_index ?? 0;
  const chapterTitle = fallbackChapter?.title.trim() ?? '';
  const progressPercent = Math.round(Math.min(1, Math.max(0, target.progress)) * 100);
  return {
    kind: inProgress === undefined ? 'start_reading' : 'continue_reading',
    bookId: target.id,
    bookTitle: target.title,
    hue: target.hue,
    motif: target.motif,
    chapterIndex,
    chapterLabel:
      chapterTitle.length > 0 ? chapterTitle : `第 ${chapterIndex + 1} 章`,
    progress: target.progress,
    progressPercent,
  };
}

/* ------------------------------------------------------------------ */
/* 今日快照                                                            */
/* ------------------------------------------------------------------ */

/** `readTodaySnapshot` 选项。 */
export interface ReadTodaySnapshotOptions {
  /** 设备本地自然日（`YYYY-MM-DD`），决定「今日」「书见轮换」与连击口径。 */
  readonly asOfLocalDate: string;
  /** 「换一条」递增后的轮换序号；非法值回落 0。 */
  readonly rotationIndex?: number;
  readonly nowMs?: number;
}

/**
 * 读取今日页完整快照（纯读，不写库）。
 *
 * 一次调用内完成：计分事件重放 → 今日 / 本周得分 → 连击 → 到期复习 →
 * 累计沉淀 → 今日书见 → 主线推荐 → 三项轻行动。任一步失败都会向上抛出，
 * 由 hook 层兜底为温和占位（绝不静默伪造数据）。
 *
 * M-13：`week` 一律按**上海时区**的自然周统计：
 * - 显式传入 `options.nowMs` 时用 `toShanghaiWeekStart(toShanghaiDate(nowMs))`，
 *   跨零点 / 跨时区都不会把「昨天（上海）的分」算进新一周；
 * - 未传（确定性单测只给 `asOfLocalDate`）时回落 `toShanghaiWeekStart(asOfLocalDate)`。
 */
export async function readTodaySnapshot(
  driver: SqliteDriver,
  options: ReadTodaySnapshotOptions,
): Promise<TodaySnapshot> {
  const asOfLocalDate = localDateSchema.parse(options.asOfLocalDate);
  const rotationIndex = toNonNegativeInt(options.rotationIndex);
  const nowMs = options.nowMs ?? Date.now();
  const weekStart =
    options.nowMs === undefined
      ? toShanghaiWeekStart(asOfLocalDate)
      : toShanghaiWeekStart(toShanghaiDate(options.nowMs));

  const records = await readOrderedRecords(driver);
  const scoreEvents = syncRecordsToDailyScoreEvents(records);
  const daily = computeDailyScore(scoreEvents);
  // M-13：诚实区分「已计入本周分」与「本机待确认」。本周有效计分事件里
  // 尚未被云端 ack（serverSeq === null）的条数单独暴露给 UI。
  const unackedEventIds = new Set<string>();
  for (const record of records) {
    if (record.serverSeq === null) {
      unackedEventIds.add(record.event.clientEventId);
    }
  }
  const week = computeWeeklyScoreSummary(scoreEvents, weekStart, { unackedEventIds });
  const todayPoints = daily.days.find((day) => day.scoringDate === asOfLocalDate)?.points ?? 0;

  const activeDays = await readActiveStudyDays(driver, scoreEvents);
  const streakDays = countStreakDays(activeDays, asOfLocalDate);

  const reviewQueue = await listReviewQueue(driver, { asOfLocalDate });
  const cumulative = await readCumulativeStats(driver);

  const books = await listLibraryBooks(driver);
  const readingBookCount = books.filter((book) => book.progress > 0 && book.progress < 1).length;

  const pool = await readInspirationPool(driver);
  let inspiration: TodayInspirationView | null = null;
  if (pool.length > 0) {
    const index =
      (((daysSinceEpoch(asOfLocalDate) + rotationIndex) % pool.length) + pool.length) % pool.length;
    const picked = pool[index];
    if (picked !== undefined) {
      inspiration = await buildInspiration(driver, picked, rotationIndex, pool.length);
    }
  }

  const recommendation = await buildRecommendation(driver);

  const activeSeconds = await readTodayReadingSeconds(driver, asOfLocalDate);
  const practiceRow = await readTodayPractice(driver, asOfLocalDate);
  const checkinRow = await readTodayCheckin(driver, asOfLocalDate);
  const readingDone = activeSeconds >= TODAY_READING_TARGET_SECONDS;
  const practiceDone = practiceRow.attempt_count + practiceRow.roleplay_count > 0;
  const checkinDone = checkinRow.count > 0;
  const latestCheckinText =
    trimmedOrNull(checkinRow.latest_note) ??
    (trimmedOrNull(checkinRow.latest_title) === null ? null : '读书打卡');

  return {
    asOfLocalDate,
    generatedAtMs: nowMs,
    streakDays,
    weeklyPoints: week.totalPoints,
    unackedScoreEventCount: week.unackedCount,
    todayPoints,
    dueReviewCount: reviewQueue.summary.dueCount,
    activeBookCount: books.length,
    readingBookCount,
    cumulative,
    inspiration,
    recommendation,
    actions: {
      reading: {
        done: readingDone,
        activeSeconds,
        targetSeconds: TODAY_READING_TARGET_SECONDS,
        meta: readingDone
          ? `今日已读 ${Math.floor(activeSeconds / 60)} 分钟，目标达成`
          : `今日已读 ${Math.floor(activeSeconds / 60)} 分 ${activeSeconds % 60} 秒 · 目标 3 分钟`,
      },
      practice: {
        done: practiceDone,
        attemptCount: practiceRow.attempt_count,
        roleplayCount: practiceRow.roleplay_count,
        meta: practiceDone
          ? `今日已答 ${practiceRow.attempt_count} 题 · 对练 ${practiceRow.roleplay_count} 场`
          : '今日还没有练习记录，去练习页做一组小测',
      },
      checkin: {
        done: checkinDone,
        count: checkinRow.count,
        latestNote: latestCheckinText,
        meta: checkinDone
          ? `今日已记 ${checkinRow.count} 条${latestCheckinText === null ? '' : ` · ${latestCheckinText}`}`
          : '把书里的一句话落到今天的一件小事上',
      },
    },
    quickPracticeLimit: TODAY_QUICK_PRACTICE_LIMIT,
  };
}

/* ------------------------------------------------------------------ */
/* 轮换游标                                                            */
/* ------------------------------------------------------------------ */

/** 读取今日书见轮换游标；缺失 / 非法一律回落 0。 */
export async function readTodayRotationIndex(driver: SqliteDriver): Promise<number> {
  const row = await driver.getFirst<{ readonly value: string }>(
    'SELECT value FROM app_meta WHERE key = ?',
    [TODAY_ROTATION_META_KEY],
  );
  if (row === null) {
    return 0;
  }
  const parsed = Number(row.value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/** 递增并持久化轮换游标，返回递增后的值（「换一条」用）。 */
export async function bumpTodayRotationIndex(
  driver: SqliteDriver,
  nowMs: number = Date.now(),
): Promise<number> {
  return driver.withTransaction(async (tx) => {
    const row = await tx.getFirst<{ readonly value: string }>(
      'SELECT value FROM app_meta WHERE key = ?',
      [TODAY_ROTATION_META_KEY],
    );
    const current = row === null ? 0 : Number(row.value);
    const base = Number.isSafeInteger(current) && current >= 0 ? current : 0;
    const next = base + 1;
    await tx.run(
      `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
      [TODAY_ROTATION_META_KEY, String(next), nowMs],
    );
    return next;
  });
}

/* ------------------------------------------------------------------ */
/* 收藏 / 感悟（真落库）                                               */
/* ------------------------------------------------------------------ */

/** `toggleTodayInspirationFavorite` 入参。 */
export interface ToggleTodayFavoriteInput {
  readonly bookId: string;
  readonly chapterIndex: number | null;
  readonly paragraphIndex: number | null;
  readonly quote: string;
  readonly localDate: string;
  readonly nowMs?: number;
}

/**
 * 红心收藏 / 取消收藏。
 *
 * - 无合法落点：返回 `{ kind: 'unavailable' }`，不写任何行；
 * - 同段已有活跃划线：已收藏则 `setHighlightFavorite(isFavorite: false)`
 *   （**只翻收藏位**，划线本体与 user / ai_companion 双槽批注 100% 保留），
 *   未收藏则原地翻回 `isFavorite: true`；
 * - 同段没有划线：新建一条 `isFavorite: true` 的划线。
 */
export async function toggleTodayInspirationFavorite(
  driver: SqliteDriver,
  input: ToggleTodayFavoriteInput,
): Promise<TodayFavoriteOutcome> {
  const localDate = localDateSchema.parse(input.localDate);
  if (input.chapterIndex === null || input.paragraphIndex === null) {
    return { kind: 'unavailable' };
  }
  const anchor = await readInspirationAnchor(driver, input.bookId, input.chapterIndex, input.paragraphIndex);
  if (anchor === null) {
    return { kind: 'unavailable' };
  }
  const existing = await readParagraphHighlight(driver, {
    bookId: input.bookId,
    chapterIndex: input.chapterIndex,
    paragraphIndex: input.paragraphIndex,
    chapterContentHash: anchor.contentHash,
    chapterParagraphCount: anchor.paragraphCount,
    packId: anchor.packId,
    packVersion: anchor.packVersion,
  });
  if (existing !== null) {
    // 已有活跃划线：只改收藏位，绝不软删（取消收藏不等于删掉用户的心血）。
    const result = await setHighlightFavorite(driver, {
      highlightId: existing.highlightId,
      isFavorite: !existing.isFavorite,
      localDate,
      ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
    });
    if (!existing.isFavorite) {
      return {
        kind: 'saved',
        highlightId: existing.highlightId,
        userNote: existing.userNote,
      };
    }
    return {
      kind: 'removed',
      highlightId: result.updated ? existing.highlightId : null,
    };
  }
  const saved = await upsertParagraphHighlight(driver, {
    bookId: input.bookId,
    chapterIndex: input.chapterIndex,
    paragraphIndex: input.paragraphIndex,
    quote: input.quote,
    isFavorite: true,
    noteSource: 'user',
    localDate,
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
  });
  return {
    kind: 'saved',
    highlightId: saved.highlightId,
    userNote: firstUserNote(saved.notes),
  };
}

/** `saveTodayInspirationNote` 入参。 */
export interface SaveTodayInspirationNoteInput {
  readonly bookId: string;
  readonly chapterIndex: number | null;
  readonly paragraphIndex: number | null;
  readonly quote: string;
  readonly note: string;
  readonly localDate: string;
  readonly nowMs?: number;
}

/**
 * 写感悟并保存进金句本：同事务写入 `highlights`（收藏）+ `highlight_notes`
 * （`source = 'user'`）+ `sync_outbox`，保存后金句本与阅读器立即可见。
 *
 * 空感悟不写库（返回 `unavailable`，由 UI 提示先写一点再保存）。
 */
export async function saveTodayInspirationNote(
  driver: SqliteDriver,
  input: SaveTodayInspirationNoteInput,
): Promise<TodayFavoriteOutcome> {
  const localDate = localDateSchema.parse(input.localDate);
  const note = input.note.trim();
  if (note.length === 0) {
    return { kind: 'unavailable' };
  }
  if (input.chapterIndex === null || input.paragraphIndex === null) {
    return { kind: 'unavailable' };
  }
  const saved = await upsertParagraphHighlight(driver, {
    bookId: input.bookId,
    chapterIndex: input.chapterIndex,
    paragraphIndex: input.paragraphIndex,
    quote: input.quote,
    note,
    noteSource: 'user',
    isFavorite: true,
    localDate,
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
  });
  return {
    kind: 'saved',
    highlightId: saved.highlightId,
    userNote: firstUserNote(saved.notes),
  };
}

/* ------------------------------------------------------------------ */
/* 本机同步状态                                                        */
/* ------------------------------------------------------------------ */

/**
 * 读取今日灵感对应的活跃章节锚点（供收藏切换校验正文是否仍可挂载）。
 *
 * 返回 null 表示章节已归档 / 落点越界：此时一律不写任何行。
 */
async function readInspirationAnchor(
  driver: SqliteDriver,
  bookId: string,
  chapterIndex: number,
  paragraphIndex: number,
): Promise<{
  readonly contentHash: string;
  readonly paragraphCount: number;
  readonly packId: string | null;
  readonly packVersion: number | null;
} | null> {
  const chapter = await driver.getFirst<{
    readonly content_hash: string;
    readonly paragraph_count: number;
  }>(
    `SELECT content_hash, paragraph_count FROM chapters
      WHERE book_id = ? AND chapter_index = ? AND archived = 0`,
    [bookId, chapterIndex],
  );
  if (chapter === null) {
    return null;
  }
  if (paragraphIndex >= Math.max(0, chapter.paragraph_count)) {
    return null;
  }
  const book = await driver.getFirst<{
    readonly pack_id: string | null;
    readonly pack_version: number | null;
  }>('SELECT pack_id, pack_version FROM books WHERE id = ? AND archived = 0', [bookId]);
  if (book === null) {
    return null;
  }
  return {
    contentHash: chapter.content_hash,
    paragraphCount: chapter.paragraph_count,
    packId: book.pack_id,
    packVersion: book.pack_version,
  };
}

/** 读取本机离线模式 / 待同步队列 / 设备短码（供设置页消费）。 */
export async function readLocalSyncStatus(driver: SqliteDriver): Promise<LocalSyncStatus> {
  // 待推送只统计「本机产生且尚未被服务端确认」的事件；
  // 已确认 / 远端拉取的历史事件仍留在持久账本里参与积分重放，但不再计为待办。
  const pending = await countPendingSyncOutbox(driver);
  const acked = await readCount(driver, 'SELECT COUNT(*) AS value FROM sync_acked_events');
  const cursor = await driver.getFirst<{ readonly last_server_seq: number }>(
    'SELECT last_server_seq FROM sync_cursor WHERE id = 1',
  );
  const install = await driver.getFirst<{ readonly value: string }>(
    "SELECT value FROM app_meta WHERE key = 'client_install_id'",
  );
  return {
    mode: 'standalone_offline',
    pendingOutboxCount: pending,
    ackedEventCount: acked,
    lastServerSeq: toNonNegativeInt(cursor?.last_server_seq),
    clientInstallId: install?.value ?? '',
  };
}
