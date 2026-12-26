/**
 * 轻阅读器持久化与前台计时服务（VAN-241）。
 *
 * 责任边界：
 * - `loadReaderSession`：一次读出书籍元信息、全部活跃章节（按 chapter_index 升序）、
 *   双进度锚点与本机滚动偏移、以及三档纸色 / 字号偏好；
 * - `saveReaderProgress`：同一事务内更新 `reading_progress`，并按真实变化分别入队
 *   `reading_progress_resume` / `reading_progress_furthest`；纯像素滚动不发事件；
 *   `mode === 'evidence_preview'` 时整笔跳过（为 VAN-242 只读查阅预留）；
 * - `resetReaderProgress`：`reset_epoch` 递增并清零双锚点，原子入队 reset + resume；
 * - `recordActiveReadingTime`：按本地日历日累计前台有效秒数，单日满 180 秒只发
 *   一条 `daily_reading` 事件（`reward_client_event_id` 唯一约束兜底）；
 * - `formatDeviceLocalDate`：设备本地日历日 `YYYY-MM-DD`。
 *
 * 平台无关：只面向 `SqliteDriver` 编写，真机 expo-sqlite 与 Node `node:sqlite`
 * 集成测试运行同一套 SQL。本文件不触碰任何原生 API。
 */
import {
  localDateSchema,
  mergeReadingFurthest,
  mergeReadingResume,
} from '@glint/core';

import {
  getReaderPreferences,
  setReaderPreferences,
  type ReaderFontFamily,
  type ReaderPreferences,
} from './app-meta';
import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import { executeAtomicSyncWrite } from './outbox';

/** 阅读器打开模式：正常阅读 / 只读查阅（VAN-242 预留）。 */
export type ReaderOpenMode = 'reading' | 'evidence_preview';

/** 单个进度锚点：重开轮次 + 章节 + 段落。 */
export interface ReaderAnchor {
  readonly resetEpoch: number;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
}

/** `reading_progress` 的完整读取结果。 */
export interface ReaderProgressState {
  readonly resetEpoch: number;
  /** 最远已读进度：同一轮次内只进不退。 */
  readonly furthest: ReaderAnchor;
  /** 上次续读落点：同一轮次内可前可后。 */
  readonly resume: ReaderAnchor;
  /** 本机像素滚动偏移（切后台 / 退出时落盘）。 */
  readonly localScrollOffset: number;
  /** 本机字符偏移（纯本机翻页恢复用，非负整数）。 */
  readonly localCharOffset: number;
  /** 本机锚点对应的正文内容哈希（纯本机翻页恢复用）。 */
  readonly localAnchorContentHash: string | null;
  readonly updatedAtMs: number;
}

/** 阅读器章节正文（`paragraphs_json` 已解析）。 */
export interface ReaderChapterContent {
  readonly id: string;
  readonly chapterIndex: number;
  readonly title: string;
  readonly paragraphs: readonly string[];
  readonly paragraphCount: number;
  readonly contentHash: string;
}

/** 打开阅读器所需的一次性会话快照。 */
export interface ReaderSession {
  readonly bookId: string;
  readonly title: string;
  readonly author: string;
  /** 书关联的书包 id（纯本地导入为 null）；用于亲友划线版本隔离。 */
  readonly packId: string | null;
  /** 书关联的书包版本（纯本地导入为 null）；用于亲友划线版本隔离。 */
  readonly packVersion: number | null;
  readonly chapters: readonly ReaderChapterContent[];
  readonly progress: ReaderProgressState;
  readonly preferences: ReaderPreferences;
}

/** `saveReaderProgress` 入参。 */
export interface SaveReaderProgressInput {
  readonly bookId: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly localScrollOffset: number;
  readonly localDate: string;
  readonly mode?: ReaderOpenMode;
  /**
   * 调用方打开阅读器时的轮次快照。
   *
   * 提供且小于库内当前 `reset_epoch` 时，本次写入被视为「旧轮次残余写入」，
   * 整笔跳过（不得把 reset 之后的进度写回旧位置）。缺省表示按当前轮次写入。
   */
  readonly resetEpoch?: number;
  /**
   * 分离推进的 `furthest` 锚点（VAN-320-3A）。
   *
   * 传入时：`resume` 仍用本次 `chapterIndex/paragraphIndex` 合并，
   * `furthest` 用本对象与当前 `furthest` 做只进不退合并；
   * 缺省时保持旧行为——`furthest` 也用本次 `chapterIndex/paragraphIndex`。
   */
  readonly furthestAnchor?: {
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
  };
  /** 本机字符偏移；缺省沿用库内当前值，非法/NaN/负数安全归 0。 */
  readonly localCharOffset?: number;
  /**
   * 本机锚点正文哈希；缺省沿用库内当前值，`null` 或空串清零为 null。
   * 纯本机列变化绝不触发任何云同步事件。
   */
  readonly localAnchorContentHash?: string | null;
  readonly nowMs?: number;
}

/** `saveReaderProgress` 结果。 */
export interface SaveReaderProgressResult {
  /** false 表示查阅模式 / 旧轮次写入被跳过，数据库与 outbox 均未改动。 */
  readonly applied: boolean;
  readonly resetEpoch: number;
  readonly resume: ReaderAnchor;
  readonly furthest: ReaderAnchor;
  readonly localScrollOffset: number;
  readonly localCharOffset: number;
  readonly localAnchorContentHash: string | null;
  readonly queuedResume: boolean;
  readonly queuedFurthest: boolean;
}

/** `resetReaderProgress` 结果。 */
export interface ResetReaderProgressResult {
  readonly resetEpoch: number;
  readonly updatedAtMs: number;
}

/** `recordActiveReadingTime` 入参。 */
export interface RecordActiveReadingTimeInput {
  readonly bookId: string;
  readonly localDate: string;
  readonly deltaSeconds: number;
  readonly nowMs?: number;
}

/** `recordActiveReadingTime` 结果。 */
export interface RecordActiveReadingTimeResult {
  readonly localDate: string;
  readonly activeSeconds: number;
  /** 本次调用是否刚刚跨过 180 秒门槛并发出当日唯一一条积分事件。 */
  readonly newlyRewarded: boolean;
  /** 当日积分事件 id（已发过则为历史 id，未达门槛为 null）。 */
  readonly clientEventId: string | null;
}

/** 单次计时增量上限（秒）：防止宿主时钟异常或长阻塞一次灌入过多秒数。 */
export const MAX_ACTIVE_SECONDS_PER_FLUSH = 600;

/** 单日积分门槛（秒），与 `@glint/core` 的 `daily_reading` 规则保持一致。 */
export const DAILY_READING_REWARD_SECONDS = 180;

/* ------------------------------------------------------------------ */
/* SQLite 行类型                                                       */
/* ------------------------------------------------------------------ */

interface BookMetaRow {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly pack_id: string | null;
  readonly pack_version: number | null;
}

interface ChapterContentRow {
  readonly id: string;
  readonly chapter_index: number;
  readonly title: string;
  readonly paragraphs_json: string;
  readonly paragraph_count: number;
  readonly content_hash: string;
}

interface ProgressReadRow {
  readonly book_id: string;
  readonly reset_epoch: number;
  readonly furthest_reset_epoch: number;
  readonly furthest_chapter_index: number;
  readonly furthest_paragraph_index: number;
  readonly resume_reset_epoch: number;
  readonly resume_chapter_index: number;
  readonly resume_paragraph_index: number;
  readonly local_scroll_offset: number;
  readonly local_char_offset: number;
  readonly local_anchor_content_hash: string | null;
  readonly updated_at_ms: number;
}

interface DailyReadingRow {
  readonly local_date: string;
  readonly active_seconds: number;
  readonly reward_client_event_id: string | null;
}

/** 双进度表列（读取与 UPSERT 共用同一份顺序，避免漏列）。 */
const PROGRESS_COLUMNS = `book_id, reset_epoch,
  furthest_reset_epoch, furthest_chapter_index, furthest_paragraph_index,
  resume_reset_epoch, resume_chapter_index, resume_paragraph_index,
  local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms`;

/** 章节列。 */
const CHAPTER_COLUMNS = `id, chapter_index, title, paragraphs_json,
  paragraph_count, content_hash`;

/* ------------------------------------------------------------------ */
/* 纯工具                                                             */
/* ------------------------------------------------------------------ */

/** 设备本地日历日 `YYYY-MM-DD`（年-月-日，按设备时区，不依赖 UTC）。 */
export function formatDeviceLocalDate(date: Date = new Date()): string {
  const year = `${date.getFullYear()}`.padStart(4, '0');
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const day = `${date.getDate()}`.padStart(2, '0');
  const formatted = `${year}-${month}-${day}`;
  const parsed = localDateSchema.safeParse(formatted);
  if (!parsed.success) {
    throw new Error(`设备本地日期不合法：${formatted}`);
  }
  return formatted;
}

/** 非负整数校验：进度索引是业务主键级输入，非法直接抛错。 */
function requireNonNegativeInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负整数，收到：${String(value)}`);
  }
  return value;
}

/** 像素偏移钳制为非负有限数（留 3 位小数，避免无意义的浮点尾数）。 */
function normalizeScrollOffset(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.round(value * 1000) / 1000);
}

/** 本机字符偏移归一化为非负整数；非法 / NaN / 负数安全归 0。 */
function normalizeCharOffset(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** 本机锚点正文哈希归一化：仅接受非空字符串，空串 / 非字符串归 null。 */
function normalizeAnchorContentHash(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** 解析 `paragraphs_json`：非数组 / 损坏值一律回落空数组，绝不让 UI 崩溃。 */
function parseParagraphs(json: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** `(resetEpoch, chapterIndex, paragraphIndex)` 字典序比较。 */
function compareAnchors(a: ReaderAnchor, b: ReaderAnchor): number {
  if (a.resetEpoch !== b.resetEpoch) {
    return a.resetEpoch - b.resetEpoch;
  }
  if (a.chapterIndex !== b.chapterIndex) {
    return a.chapterIndex - b.chapterIndex;
  }
  return a.paragraphIndex - b.paragraphIndex;
}

/** 同一轮次内锚点完全一致（用于判断是否需要发事件）。 */
function sameAnchor(a: ReaderAnchor, b: ReaderAnchor): boolean {
  return compareAnchors(a, b) === 0;
}

/** 行 → 进度状态；缺行时视为初始态。 */
function toProgressState(row: ProgressReadRow | null): ReaderProgressState {
  if (row === null) {
    return {
      resetEpoch: 0,
      furthest: { resetEpoch: 0, chapterIndex: 0, paragraphIndex: 0 },
      resume: { resetEpoch: 0, chapterIndex: 0, paragraphIndex: 0 },
      localScrollOffset: 0,
      localCharOffset: 0,
      localAnchorContentHash: null,
      updatedAtMs: 0,
    };
  }
  return {
    resetEpoch: Math.max(0, Math.floor(row.reset_epoch)),
    furthest: {
      resetEpoch: Math.max(0, Math.floor(row.furthest_reset_epoch)),
      chapterIndex: Math.max(0, Math.floor(row.furthest_chapter_index)),
      paragraphIndex: Math.max(0, Math.floor(row.furthest_paragraph_index)),
    },
    resume: {
      resetEpoch: Math.max(0, Math.floor(row.resume_reset_epoch)),
      chapterIndex: Math.max(0, Math.floor(row.resume_chapter_index)),
      paragraphIndex: Math.max(0, Math.floor(row.resume_paragraph_index)),
    },
    localScrollOffset: normalizeScrollOffset(row.local_scroll_offset),
    localCharOffset: normalizeCharOffset(row.local_char_offset),
    localAnchorContentHash: normalizeAnchorContentHash(row.local_anchor_content_hash),
    updatedAtMs: row.updated_at_ms,
  };
}

/** 读当前进度行（同一事务内使用）。 */
async function readProgressRow(
  executor: SqliteTransactionExecutor,
  bookId: string,
): Promise<ProgressReadRow | null> {
  return executor.getFirst<ProgressReadRow>(
    `SELECT ${PROGRESS_COLUMNS} FROM reading_progress WHERE book_id = ?`,
    [bookId],
  );
}

/** 双进度 UPSERT：缺行时补建，绝不假设导入器一定初始化过。 */
async function upsertProgress(
  executor: SqliteTransactionExecutor,
  input: {
    readonly bookId: string;
    readonly resetEpoch: number;
    readonly furthest: ReaderAnchor;
    readonly resume: ReaderAnchor;
    readonly localScrollOffset: number;
    readonly localCharOffset: number;
    readonly localAnchorContentHash: string | null;
    readonly nowMs: number;
  },
): Promise<void> {
  await executor.run(
    `INSERT INTO reading_progress (
       book_id, reset_epoch,
       furthest_reset_epoch, furthest_chapter_index, furthest_paragraph_index,
       resume_reset_epoch, resume_chapter_index, resume_paragraph_index,
       local_scroll_offset, local_char_offset, local_anchor_content_hash, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(book_id) DO UPDATE SET
       reset_epoch = excluded.reset_epoch,
       furthest_reset_epoch = excluded.furthest_reset_epoch,
       furthest_chapter_index = excluded.furthest_chapter_index,
       furthest_paragraph_index = excluded.furthest_paragraph_index,
       resume_reset_epoch = excluded.resume_reset_epoch,
       resume_chapter_index = excluded.resume_chapter_index,
       resume_paragraph_index = excluded.resume_paragraph_index,
       local_scroll_offset = excluded.local_scroll_offset,
       local_char_offset = excluded.local_char_offset,
       local_anchor_content_hash = excluded.local_anchor_content_hash,
       updated_at_ms = excluded.updated_at_ms`,
    [
      input.bookId,
      input.resetEpoch,
      input.furthest.resetEpoch,
      input.furthest.chapterIndex,
      input.furthest.paragraphIndex,
      input.resume.resetEpoch,
      input.resume.chapterIndex,
      input.resume.paragraphIndex,
      input.localScrollOffset,
      input.localCharOffset,
      input.localAnchorContentHash,
      input.nowMs,
    ],
  );
}

/* ------------------------------------------------------------------ */
/* 读取会话                                                           */
/* ------------------------------------------------------------------ */

/**
 * 读取一本书的完整阅读会话。
 *
 * 书籍不存在或已归档时返回 null；章节按 `chapter_index ASC` 排序，
 * 正文只做 JSON 解析，绝不截断（2 万字长章也原样返回）。
 */
export async function loadReaderSession(
  driver: SqliteDriver,
  bookId: string,
): Promise<ReaderSession | null> {
  const book = await driver.getFirst<BookMetaRow>(
    'SELECT id, title, author, pack_id, pack_version FROM books WHERE id = ? AND archived = 0',
    [bookId],
  );
  if (book === null) {
    return null;
  }
  const rows = await driver.getAll<ChapterContentRow>(
    `SELECT ${CHAPTER_COLUMNS} FROM chapters
      WHERE book_id = ? AND archived = 0
      ORDER BY chapter_index ASC`,
    [bookId],
  );
  const chapters: ReaderChapterContent[] = rows.map((row) => {
    const paragraphs = parseParagraphs(row.paragraphs_json);
    return {
      id: row.id,
      chapterIndex: row.chapter_index,
      title: row.title,
      paragraphs,
      paragraphCount: paragraphs.length,
      contentHash: row.content_hash,
    };
  });
  const progressRow = await driver.getFirst<ProgressReadRow>(
    `SELECT ${PROGRESS_COLUMNS} FROM reading_progress WHERE book_id = ?`,
    [bookId],
  );
  const preferences = await getReaderPreferences(driver);
  return {
    bookId: book.id,
    title: book.title,
    author: book.author,
    packId: book.pack_id,
    packVersion: book.pack_version,
    chapters,
    progress: toProgressState(progressRow),
    preferences,
  };
}

/**
 * 写出阅读器偏好（纸色 / 字号 / 字体 / 翻页模式），返回落库后的完整偏好。
 *
 * 只是 `setReaderPreferences` 的语义化包装：阅读器 UI 通过本模块统一访问偏好，
 * 不直接依赖 `app-meta` 的内部实现。
 */
export async function saveReaderPreferences(
  driver: SqliteDriver,
  patch: {
    readonly paperTheme?: ReaderPreferences['paperTheme'];
    readonly fontSize?: number;
    readonly fontFamily?: ReaderFontFamily;
    readonly turnMode?: ReaderPreferences['turnMode'];
  },
  nowMs: number = Date.now(),
): Promise<ReaderPreferences> {
  return setReaderPreferences(driver, patch, nowMs);
}

/* ------------------------------------------------------------------ */
/* 字体偏好（VAN-319）                                                 */
/* ------------------------------------------------------------------ */

/** 阅读器字体类型（re-export；注册表与增删函数由 `../db` 统一出口提供）。 */
export type { ReaderFontFamily, ReaderCustomFont } from './app-meta';

/* ------------------------------------------------------------------ */
/* 双进度锚点保存                                                     */
/* ------------------------------------------------------------------ */

/**
 * 保存阅读进度（章节 / 段落 / 本机滚动偏移 / 本机字符锚点）。
 *
 * 规则：
 * - `mode === 'evidence_preview'` 直接跳过：不改 `reading_progress`、不推高
 *   `furthest`、不改 `resume`、不入队任何同步事件；
 * - 同一轮次内 `resume` 采纳最新位置（可回翻），`furthest` 取字典序最大（只进不退）；
 *   传入 `furthestAnchor` 时，`furthest` 按该锚点独立合并，可与 `resume` 分离推进；
 * - 仅当 `resume` 锚点实际变化才入队 `reading_progress_resume`；
 *   仅当 `furthest` 严格前进才入队 `reading_progress_furthest`；
 * - 纯像素滚动 / 字符偏移 / 锚点哈希只更新本机列与 `updated_at_ms`，绝不发任何事件；
 * - 所有写入与事件入队在同一笔事务内完成。
 */
export async function saveReaderProgress(
  driver: SqliteDriver,
  input: SaveReaderProgressInput,
): Promise<SaveReaderProgressResult> {
  const mode = input.mode ?? 'reading';
  const chapterIndex = requireNonNegativeInt(input.chapterIndex, 'chapterIndex');
  const paragraphIndex = requireNonNegativeInt(input.paragraphIndex, 'paragraphIndex');
  const localScrollOffset = normalizeScrollOffset(input.localScrollOffset);
  const localCharOffsetInput =
    input.localCharOffset === undefined
      ? undefined
      : normalizeCharOffset(input.localCharOffset);
  const localAnchorHashInput =
    input.localAnchorContentHash === undefined
      ? undefined
      : normalizeAnchorContentHash(input.localAnchorContentHash);
  const furthestAnchor =
    input.furthestAnchor === undefined
      ? undefined
      : {
          chapterIndex: requireNonNegativeInt(
            input.furthestAnchor.chapterIndex,
            'furthestAnchor.chapterIndex',
          ),
          paragraphIndex: requireNonNegativeInt(
            input.furthestAnchor.paragraphIndex,
            'furthestAnchor.paragraphIndex',
          ),
        };
  if (input.resetEpoch !== undefined) {
    requireNonNegativeInt(input.resetEpoch, 'resetEpoch');
  }
  if (mode === 'evidence_preview') {
    const current = toProgressState(
      await driver.getFirst<ProgressReadRow>(
        `SELECT ${PROGRESS_COLUMNS} FROM reading_progress WHERE book_id = ?`,
        [input.bookId],
      ),
    );
    return {
      applied: false,
      resetEpoch: current.resetEpoch,
      resume: current.resume,
      furthest: current.furthest,
      localScrollOffset: current.localScrollOffset,
      localCharOffset: current.localCharOffset,
      localAnchorContentHash: current.localAnchorContentHash,
      queuedResume: false,
      queuedFurthest: false,
    };
  }

  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const book = await tx.getFirst<{ active: number }>(
        'SELECT 1 AS active FROM books WHERE id = ? AND archived = 0',
        [input.bookId],
      );
      const current = toProgressState(await readProgressRow(tx, input.bookId));
      // 删除或重置前排队的后台 flush 可能迟到，仍返回库中已有的进度。
      if (book === null || (input.resetEpoch !== undefined && input.resetEpoch < current.resetEpoch)) {
        return {
          applied: false,
          resetEpoch: current.resetEpoch,
          resume: current.resume,
          furthest: current.furthest,
          localScrollOffset: current.localScrollOffset,
          localCharOffset: current.localCharOffset,
          localAnchorContentHash: current.localAnchorContentHash,
          queuedResume: false,
          queuedFurthest: false,
        };
      }
      const epoch = current.resetEpoch;
      const incoming: ReaderAnchor = {
        resetEpoch: epoch,
        chapterIndex,
        paragraphIndex,
      };
      const nextResume = mergeReadingResume(
        { ...current.resume, resetEpoch: current.resume.resetEpoch },
        incoming,
      );
      const furthestIncoming: ReaderAnchor =
        furthestAnchor === undefined
          ? incoming
          : {
              resetEpoch: epoch,
              chapterIndex: furthestAnchor.chapterIndex,
              paragraphIndex: furthestAnchor.paragraphIndex,
            };
      const nextFurthest = mergeReadingFurthest(
        { ...current.furthest, resetEpoch: current.furthest.resetEpoch },
        furthestIncoming,
      );
      const resumeChanged = !sameAnchor(nextResume, current.resume);
      const furthestAdvanced = compareAnchors(nextFurthest, current.furthest) > 0;
      // 未变化的锚点沿用旧值，避免把「被拒绝的旧轮次」原样写回去。
      const resume = resumeChanged ? nextResume : current.resume;
      const furthest = furthestAdvanced ? nextFurthest : current.furthest;
      // 本机列缺省沿用当前值；纯本机变化不触发任何云事件。
      const localCharOffset =
        localCharOffsetInput === undefined ? current.localCharOffset : localCharOffsetInput;
      const localAnchorContentHash =
        localAnchorHashInput === undefined ? current.localAnchorContentHash : localAnchorHashInput;

      await upsertProgress(tx, {
        bookId: input.bookId,
        resetEpoch: epoch,
        furthest,
        resume,
        localScrollOffset,
        localCharOffset,
        localAnchorContentHash,
        nowMs,
      });

      let queuedResume = false;
      let queuedFurthest = false;
      if (resumeChanged) {
        await enqueueSyncEvent({
          type: 'reading_progress_resume',
          localDate: input.localDate,
          payload: {
            bookId: input.bookId,
            chapterIndex: resume.chapterIndex,
            paragraphIndex: resume.paragraphIndex,
            resetEpoch: resume.resetEpoch,
          },
        });
        queuedResume = true;
      }
      if (furthestAdvanced) {
        await enqueueSyncEvent({
          type: 'reading_progress_furthest',
          localDate: input.localDate,
          payload: {
            bookId: input.bookId,
            chapterIndex: furthest.chapterIndex,
            paragraphIndex: furthest.paragraphIndex,
            resetEpoch: furthest.resetEpoch,
          },
        });
        queuedFurthest = true;
      }

      return {
        applied: true,
        resetEpoch: epoch,
        resume,
        furthest,
        localScrollOffset,
        localCharOffset,
        localAnchorContentHash,
        queuedResume,
        queuedFurthest,
      };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 从头重读                                                           */
/* ------------------------------------------------------------------ */

/**
 * 显式「从头重读」：`reset_epoch` 递增，双锚点全部回到 `(nextEpoch, 0, 0)`。
 *
 * 递增 epoch 后，旧轮次（更低 resetEpoch）的事件合并时会被
 * `mergeReadingResume` / `mergeReadingFurthest` 拒绝，绝不可能覆盖新轮次。
 */
export async function resetReaderProgress(
  driver: SqliteDriver,
  input: { readonly bookId: string; readonly localDate: string; readonly nowMs?: number },
): Promise<ResetReaderProgressResult> {
  const localDate = localDateSchema.parse(input.localDate);
  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const book = await tx.getFirst<{ active: number }>(
        'SELECT 1 AS active FROM books WHERE id = ? AND archived = 0',
        [input.bookId],
      );
      const row = await readProgressRow(tx, input.bookId);
      const currentEpoch = row === null ? 0 : Math.max(0, Math.floor(row.reset_epoch));
      if (book === null) {
        return { resetEpoch: currentEpoch, updatedAtMs: row?.updated_at_ms ?? 0 };
      }
      const nextEpoch = currentEpoch + 1;
      const origin: ReaderAnchor = {
        resetEpoch: nextEpoch,
        chapterIndex: 0,
        paragraphIndex: 0,
      };
      await upsertProgress(tx, {
        bookId: input.bookId,
        resetEpoch: nextEpoch,
        furthest: origin,
        resume: origin,
        localScrollOffset: 0,
        localCharOffset: 0,
        localAnchorContentHash: null,
        nowMs,
      });
      await enqueueSyncEvent({
        type: 'reading_progress_reset',
        localDate,
        payload: { bookId: input.bookId, resetEpoch: nextEpoch },
      });
      await enqueueSyncEvent({
        type: 'reading_progress_resume',
        localDate,
        payload: {
          bookId: input.bookId,
          chapterIndex: 0,
          paragraphIndex: 0,
          resetEpoch: nextEpoch,
        },
      });
      return { resetEpoch: nextEpoch, updatedAtMs: nowMs };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 前台有效阅读计时                                                   */
/* ------------------------------------------------------------------ */

/** 读当日计时行（同一事务内使用）。 */
async function readDailyRow(
  executor: SqliteTransactionExecutor,
  localDate: string,
): Promise<DailyReadingRow | null> {
  return executor.getFirst<DailyReadingRow>(
    'SELECT local_date, active_seconds, reward_client_event_id FROM daily_reading_logs WHERE local_date = ?',
    [localDate],
  );
}

/** 只读当前当日累计（不写库）。 */
export async function readDailyReadingSeconds(
  driver: SqliteDriver,
  localDate: string,
): Promise<number> {
  const row = await readDailyRow(driver, localDateSchema.parse(localDate));
  return Math.max(0, Math.floor(row?.active_seconds ?? 0));
}

/** 当日计时状态：累计秒数 + 已发出的积分事件 id（同日唯一）。 */
export interface DailyReadingState {
  readonly activeSeconds: number;
  readonly rewardClientEventId: string | null;
}

/**
 * 只读当日计时与领奖状态（不写库）。
 *
 * 阅读器用它决定前台计时刷库节奏：已领奖后回到 5 秒批处理，
 * 未领奖时才按每秒判定是否跨过门槛。
 */
export async function readDailyReadingState(
  driver: SqliteDriver,
  localDate: string,
): Promise<DailyReadingState> {
  const row = await readDailyRow(driver, localDateSchema.parse(localDate));
  return {
    activeSeconds: Math.max(0, Math.floor(row?.active_seconds ?? 0)),
    rewardClientEventId: row?.reward_client_event_id ?? null,
  };
}

/**
 * 累计前台有效阅读秒数。
 *
 * - `deltaSeconds <= 0` 直接只读返回，不产生任何写入；
 * - 单次增量取整并钳制到 `MAX_ACTIVE_SECONDS_PER_FLUSH`；
 * - 当天累计首次跨过 180 秒时，原子入队唯一一条 `daily_reading` 事件，
 *   并把事件 id 写进 `daily_reading_logs.reward_client_event_id`；
 * - 同日继续阅读只累加秒数，`newlyRewarded` 恒为 false，绝不重复发分。
 */
export async function recordActiveReadingTime(
  driver: SqliteDriver,
  input: RecordActiveReadingTimeInput,
): Promise<RecordActiveReadingTimeResult> {
  const localDate = localDateSchema.parse(input.localDate);
  const delta = Number.isFinite(input.deltaSeconds)
    ? Math.min(
        MAX_ACTIVE_SECONDS_PER_FLUSH,
        Math.max(0, Math.round(input.deltaSeconds)),
      )
    : 0;
  if (delta <= 0) {
    const row = await readDailyRow(driver, localDate);
    return {
      localDate,
      activeSeconds: Math.max(0, Math.floor(row?.active_seconds ?? 0)),
      newlyRewarded: false,
      clientEventId: row?.reward_client_event_id ?? null,
    };
  }

  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const row = await readDailyRow(tx, localDate);
      const previous = Math.max(0, Math.floor(row?.active_seconds ?? 0));
      const next = previous + delta;
      let rewardClientEventId = row?.reward_client_event_id ?? null;
      let newlyRewarded = false;
      if (rewardClientEventId === null && next >= DAILY_READING_REWARD_SECONDS) {
        const { event } = await enqueueSyncEvent({
          type: 'daily_reading',
          localDate,
          payload: { bookId: input.bookId, activeSeconds: next },
        });
        rewardClientEventId = event.clientEventId;
        newlyRewarded = true;
      }
      await tx.run(
        `INSERT INTO daily_reading_logs (
           local_date, active_seconds, reward_client_event_id, updated_at_ms
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT(local_date) DO UPDATE SET
           active_seconds = excluded.active_seconds,
           reward_client_event_id = excluded.reward_client_event_id,
           updated_at_ms = excluded.updated_at_ms`,
        [localDate, next, rewardClientEventId, nowMs],
      );
      return {
        localDate,
        activeSeconds: next,
        newlyRewarded,
        clientEventId: rewardClientEventId,
      };
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}
