/**
 * 本地 SQLite 版本化迁移（VAN-239）。
 *
 * 设计：
 * - 迁移表 `LOCAL_SQLITE_MIGRATIONS` 的版本必须从 1 起连续，由 `@glint/core`
 *   的 `runSqliteMigrations` 做连续性与降级校验，App 不重复实现一套；
 * - 版本号存 `PRAGMA user_version`（事务性写入，失败可回滚）；
 * - 每条迁移的语句在同一事务内顺序执行，任一失败整条迁移回滚、版本不写；
 * - 所有 SQL 只依赖驱动抽象，真机 `expo-sqlite` 与 Node `node:sqlite` 同构。
 *
 * V1 的一次性建表覆盖 M3 离线闭环全部业务表：
 * books / chapters / knowledge_cards / questions / inspirations /
 * roleplay_scenarios / reading_progress / highlights / highlight_notes /
 * quiz_attempts / review_controls / card_progress / action_checkins /
 * roleplay_summaries / daily_reading_logs / sync_outbox / sync_acked_events /
 * sync_cursor / app_meta。
 */
import {
  runSqliteMigrations,
  type SqliteMigration,
  type SqliteMigrationRunResult,
  type SqliteMigrationRunnerAdapter,
} from '@glint/core';

import type { SqliteDriver, SqliteTransactionExecutor } from './driver';

/**
 * V1 全量 Schema。
 *
 * 关键索引设计：
 * - `idx_chapters_active_index` 是部分唯一索引（`WHERE archived = 0`）：
 *   书包升级时旧章先归档、新章再占用同一 `chapter_index` 不会冲突；
 * - 归档行（章节 / 题目 / 知识卡 / 灵感 / 对练）绝不物理删除，
 *   历史作答与划线永远可追溯；
 * - `sync_outbox.local_seq` 自增主键即客户端事件发生序，业务表直接落同一值。
 */
const V1_STATEMENTS: readonly string[] = [
  /* ---------------- books ---------------- */
  `CREATE TABLE books (
    id TEXT PRIMARY KEY NOT NULL,
    pack_id TEXT UNIQUE,
    pack_version INTEGER,
    source_type TEXT NOT NULL CHECK (source_type IN ('demo_pack', 'book_pack', 'epub', 'txt', 'pasted_article')),
    kind TEXT NOT NULL CHECK (kind IN ('literary', 'methodology')),
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    subtitle TEXT,
    summary TEXT,
    cover_hue TEXT,
    cover_motif TEXT,
    chapter_count INTEGER NOT NULL DEFAULT 0,
    question_count INTEGER NOT NULL DEFAULT 0,
    card_count INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    imported_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );`,

  /* ---------------- chapters ---------------- */
  `CREATE TABLE chapters (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    chapter_index INTEGER NOT NULL CHECK (chapter_index >= 0),
    title TEXT NOT NULL,
    paragraphs_json TEXT NOT NULL,
    paragraph_count INTEGER NOT NULL DEFAULT 0,
    char_count INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    PRIMARY KEY (book_id, id)
  );`,
  `CREATE UNIQUE INDEX idx_chapters_active_index ON chapters(book_id, chapter_index) WHERE archived = 0;`,

  /* ---------------- knowledge_cards ---------------- */
  `CREATE TABLE knowledge_cards (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    front_trigger TEXT NOT NULL,
    back_insight TEXT NOT NULL,
    common_pitfall TEXT,
    action_step TEXT,
    chapter_index INTEGER,
    evidence_quote TEXT,
    evidence_chapter_index INTEGER,
    evidence_paragraph_index INTEGER,
    aligned_chapter_index INTEGER,
    aligned_paragraph_index INTEGER,
    related_question_ids_json TEXT NOT NULL DEFAULT '[]',
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    PRIMARY KEY (book_id, id)
  );`,

  /* ---------------- questions ---------------- */
  `CREATE TABLE questions (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL CHECK (type IN ('single_choice', 'true_false', 'subjective')),
    prompt TEXT NOT NULL,
    options_json TEXT,
    correct_option_index INTEGER,
    correct_boolean INTEGER CHECK (correct_boolean IN (0, 1) OR correct_boolean IS NULL),
    rubric_json TEXT,
    reference_answer TEXT NOT NULL,
    explanation TEXT NOT NULL,
    evidence_quote TEXT NOT NULL,
    chapter_index INTEGER,
    evidence_chapter_index INTEGER,
    evidence_paragraph_index INTEGER,
    aligned_chapter_index INTEGER,
    aligned_paragraph_index INTEGER,
    alignment_status TEXT NOT NULL DEFAULT 'unaligned' CHECK (alignment_status IN ('direct', 'exact', 'chapter_fallback', 'unmatched', 'unaligned')),
    content_hash TEXT NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    PRIMARY KEY (book_id, id)
  );`,
  `CREATE INDEX idx_questions_book_archived ON questions(book_id, archived);`,

  /* ---------------- inspirations ---------------- */
  `CREATE TABLE inspirations (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    quote TEXT NOT NULL,
    note TEXT,
    chapter_index INTEGER,
    evidence_chapter_index INTEGER,
    evidence_paragraph_index INTEGER,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    PRIMARY KEY (book_id, id)
  );`,

  /* ---------------- roleplay_scenarios ---------------- */
  `CREATE TABLE roleplay_scenarios (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    context TEXT NOT NULL,
    opponent_opening TEXT NOT NULL,
    goal TEXT NOT NULL,
    rubric_json TEXT,
    related_card_id TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    PRIMARY KEY (book_id, id)
  );`,

  /* ---------------- reading_progress ---------------- */
  `CREATE TABLE reading_progress (
    book_id TEXT PRIMARY KEY NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    reset_epoch INTEGER NOT NULL DEFAULT 0 CHECK (reset_epoch >= 0),
    furthest_reset_epoch INTEGER NOT NULL DEFAULT 0,
    furthest_chapter_index INTEGER NOT NULL DEFAULT 0,
    furthest_paragraph_index INTEGER NOT NULL DEFAULT 0,
    resume_reset_epoch INTEGER NOT NULL DEFAULT 0,
    resume_chapter_index INTEGER NOT NULL DEFAULT 0,
    resume_paragraph_index INTEGER NOT NULL DEFAULT 0,
    local_scroll_offset REAL NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
  );`,

  /* ---------------- highlights / highlight_notes ---------------- */
  `CREATE TABLE highlights (
    id TEXT PRIMARY KEY NOT NULL,
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    member_id TEXT,
    chapter_index INTEGER NOT NULL,
    paragraph_index INTEGER NOT NULL,
    quote TEXT NOT NULL,
    pack_id TEXT,
    pack_version INTEGER,
    chapter_content_hash TEXT NOT NULL,
    detached_to_chapter_summary INTEGER NOT NULL DEFAULT 0 CHECK (detached_to_chapter_summary IN (0, 1)),
    is_favorite INTEGER NOT NULL DEFAULT 1 CHECK (is_favorite IN (0, 1)),
    shared_to_club INTEGER NOT NULL DEFAULT 0 CHECK (shared_to_club IN (0, 1)),
    client_event_id TEXT NOT NULL,
    server_seq INTEGER,
    deleted_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX idx_highlights_book_chapter ON highlights(book_id, chapter_index);`,
  `CREATE INDEX idx_highlights_book_content_hash ON highlights(book_id, chapter_content_hash);`,
  `CREATE INDEX idx_highlights_client_event ON highlights(client_event_id);`,
  `CREATE TABLE highlight_notes (
    id TEXT PRIMARY KEY NOT NULL,
    highlight_id TEXT NOT NULL REFERENCES highlights(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'ai_companion')),
    deleted_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX idx_highlight_notes_highlight ON highlight_notes(highlight_id);`,

  /* ---------------- quiz_attempts / review_controls ---------------- */
  `CREATE TABLE quiz_attempts (
    client_event_id TEXT PRIMARY KEY NOT NULL,
    local_seq INTEGER NOT NULL,
    server_seq INTEGER,
    book_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    question_type TEXT NOT NULL CHECK (question_type IN ('single_choice', 'true_false', 'subjective')),
    status TEXT NOT NULL CHECK (status IN ('graded', 'insufficient_evidence')),
    is_correct INTEGER CHECK (is_correct IN (0, 1) OR is_correct IS NULL),
    selected_option_index INTEGER,
    selected_boolean INTEGER,
    user_answer_text TEXT,
    ai_score REAL,
    ai_feedback TEXT,
    self_rated_mastered INTEGER NOT NULL DEFAULT 0 CHECK (self_rated_mastered IN (0, 1)),
    answered_local_date TEXT NOT NULL,
    scoring_date TEXT,
    historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
    created_at_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX idx_quiz_attempts_book_question ON quiz_attempts(book_id, question_id);`,
  `CREATE INDEX idx_quiz_attempts_local_seq ON quiz_attempts(local_seq);`,
  `CREATE TABLE review_controls (
    client_event_id TEXT PRIMARY KEY NOT NULL,
    local_seq INTEGER NOT NULL,
    server_seq INTEGER,
    book_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('pause', 'resume')),
    local_date TEXT NOT NULL,
    historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
    created_at_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX idx_review_controls_book_question ON review_controls(book_id, question_id);`,

  /* ---------------- card_progress / action_checkins / roleplay_summaries / daily_reading_logs ---------------- */
  `CREATE TABLE card_progress (
    book_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('unseen', 'viewed', 'understood')),
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (book_id, card_id)
  );`,
  `CREATE TABLE action_checkins (
    client_event_id TEXT PRIMARY KEY NOT NULL,
    local_seq INTEGER NOT NULL,
    server_seq INTEGER,
    action_id TEXT NOT NULL,
    book_id TEXT,
    title TEXT,
    note TEXT,
    shared_to_club INTEGER NOT NULL DEFAULT 0 CHECK (shared_to_club IN (0, 1)),
    local_date TEXT NOT NULL,
    scoring_date TEXT,
    historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
    created_at_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX idx_action_checkins_local_date ON action_checkins(local_date);`,
  `CREATE TABLE roleplay_summaries (
    client_event_id TEXT PRIMARY KEY NOT NULL,
    local_seq INTEGER NOT NULL,
    server_seq INTEGER,
    book_id TEXT,
    scenario_id TEXT NOT NULL,
    turns INTEGER NOT NULL CHECK (turns >= 3),
    score INTEGER CHECK (score IS NULL OR (score >= 0 AND score <= 10)),
    highlight_feedback TEXT,
    improvement_tip TEXT,
    transcript_json TEXT NOT NULL DEFAULT '[]',
    local_date TEXT NOT NULL,
    scoring_date TEXT,
    historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
    created_at_ms INTEGER NOT NULL
  );`,
  `CREATE TABLE daily_reading_logs (
    local_date TEXT PRIMARY KEY NOT NULL,
    active_seconds INTEGER NOT NULL DEFAULT 0 CHECK (active_seconds >= 0),
    reward_client_event_id TEXT,
    scoring_date TEXT,
    server_seq INTEGER,
    updated_at_ms INTEGER NOT NULL
  );`,

  /* ---------------- sync_outbox / sync_acked_events / sync_cursor / app_meta ---------------- */
  `CREATE TABLE sync_outbox (
    local_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    client_event_id TEXT NOT NULL UNIQUE,
    event_type TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    local_date TEXT NOT NULL,
    historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
    payload_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX idx_sync_outbox_created_at ON sync_outbox(created_at_ms);`,
  `CREATE TABLE sync_acked_events (
    client_event_id TEXT PRIMARY KEY NOT NULL,
    acked_seq INTEGER NOT NULL,
    scoring_date TEXT NOT NULL,
    received_at_ms INTEGER NOT NULL
  );`,
  `CREATE TABLE sync_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_server_seq INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
  );`,
  `CREATE TABLE app_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  );`,
];

/**
 * V2：持久同步事件账本 + 待推送状态分离（M3.5-A）。
 *
 * 背景：V1 的 `sync_outbox` 兼任「待推送队列」与「积分重放账本」，
 * 一旦 Push 后出队就会丢失历史分数与「首次答对」永久去重所需的凭据。
 * V2 用两列把两种语义拆开：
 * - `origin`：`local`（本机产生）/ `remote`（跨设备拉取）；
 * - `delivery_state`：`pending`（待 Push）/ `acked`（服务端已确认）/
 *   `pulled`（拉取入库）。
 *
 * 为了让老库 100% 能升级成功，在建唯一索引之前先做**确定性数据归一**
 * （只软删 / 解绑重复标记，绝不删除任何正文或历史行）：
 * - `highlight_notes`：同一划线 + 同一来源若历史上意外存在多条活跃批注，
 *   保留「最后更新」的一条，其余软删（正文完整保留，仅退出双槽位）；
 * - `daily_reading_logs`：同一奖励事件若被重复挂到多个阅读日，保留最早
 *   绑定的一行，其余解绑（避免升级后用户再次获得 180s 奖励）。
 *
 * 三处一致性索引：
 * - `idx_sync_outbox_delivery`：待推送扫描走 `(delivery_state, local_seq)`；
 * - `idx_daily_reading_reward_event`：同一条 `daily_reading` 奖励事件
 *   绝不重复挂到两个阅读日；
 * - `idx_highlight_notes_active_slot`：同一划线的同一来源（user /
 *   ai_companion）至多一条活跃批注，双槽位写入天然互不干扰。
 *
 * 归一实现刻意避开窗口函数：用临时表 + `NOT EXISTS` 选出「每组保留行」，
 * 再对其它活跃行做软删——不依赖 SQLite 3.25+ 的窗口函数编译选项。
 */
const V2_STATEMENTS: readonly string[] = [
  `ALTER TABLE sync_outbox ADD COLUMN origin TEXT NOT NULL DEFAULT 'local' CHECK (origin IN ('local', 'remote'));`,
  `ALTER TABLE sync_outbox ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'acked', 'pulled'));`,
  // 老库回填：已被确认过的事件直接标 acked，避免升级后重复推送历史事件。
  `UPDATE sync_outbox SET delivery_state = 'acked'
    WHERE client_event_id IN (SELECT client_event_id FROM sync_acked_events);`,
  `CREATE INDEX idx_sync_outbox_delivery ON sync_outbox(delivery_state, local_seq);`,

  /* ---------- 归一 1：同一划线同来源的多条活跃批注 ---------- */
  `CREATE TEMP TABLE _v2_active_note_keep (id TEXT PRIMARY KEY NOT NULL);`,
  `INSERT INTO _v2_active_note_keep (id)
    SELECT n.id FROM highlight_notes n
     WHERE n.deleted_at_ms IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM highlight_notes m
          WHERE m.deleted_at_ms IS NULL
            AND m.highlight_id = n.highlight_id
            AND m.source = n.source
            AND (
              m.updated_at_ms > n.updated_at_ms
              OR (m.updated_at_ms = n.updated_at_ms AND m.created_at_ms > n.created_at_ms)
              OR (
                m.updated_at_ms = n.updated_at_ms
                AND m.created_at_ms = n.created_at_ms
                AND m.id < n.id
              )
            )
       );`,
  `UPDATE highlight_notes
      SET deleted_at_ms = updated_at_ms
    WHERE deleted_at_ms IS NULL
      AND id NOT IN (SELECT id FROM _v2_active_note_keep);`,
  `DROP TABLE _v2_active_note_keep;`,

  /* ---------- 归一 2：同一奖励事件被重复挂到多个阅读日 ---------- */
  `CREATE TEMP TABLE _v2_reward_keep (local_date TEXT PRIMARY KEY NOT NULL);`,
  `INSERT INTO _v2_reward_keep (local_date)
    SELECT l.local_date FROM daily_reading_logs l
     WHERE l.reward_client_event_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM daily_reading_logs m
          WHERE m.reward_client_event_id = l.reward_client_event_id
            AND (
              m.updated_at_ms < l.updated_at_ms
              OR (m.updated_at_ms = l.updated_at_ms AND m.local_date < l.local_date)
            )
       );`,
  `UPDATE daily_reading_logs
      SET reward_client_event_id = NULL
    WHERE reward_client_event_id IS NOT NULL
      AND local_date NOT IN (SELECT local_date FROM _v2_reward_keep);`,
  `DROP TABLE _v2_reward_keep;`,

  /* ---------- 唯一索引（归一之后必定可建） ---------- */
  `CREATE UNIQUE INDEX idx_daily_reading_reward_event
    ON daily_reading_logs(reward_client_event_id)
    WHERE reward_client_event_id IS NOT NULL;`,
  `CREATE UNIQUE INDEX idx_highlight_notes_active_slot
    ON highlight_notes(highlight_id, source)
    WHERE deleted_at_ms IS NULL;`,
];

/**
 * V3：书院只读缓存 + 延迟落表缓冲（T-M4-B3 / VAN-251 / VAN-252）。
 *
 * 两张物理隔离的缓存表供书院页离线秒开；`sync_deferred_book_states`
 * 暂存远端拉回但本机尚未下载对应书包的外键依赖事件（阅读进度 / 划线 /
 * 双槽批注）。等 `upsertBookPack` 入库对应书包后，同事务内按
 * `server_seq ASC` 自动重放并清空该书包的暂存行。
 */
const V3_STATEMENTS: readonly string[] = [
  /* ---------- 延迟落表缓冲（外键依赖事件） ---------- */
  `CREATE TABLE sync_deferred_book_states (
    server_seq INTEGER PRIMARY KEY NOT NULL,
    client_event_id TEXT NOT NULL UNIQUE,
    pack_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    local_date TEXT NOT NULL,
    historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
    payload_json TEXT NOT NULL,
    scoring_date TEXT NOT NULL,
    received_at_ms INTEGER NOT NULL
  );`,
  `CREATE INDEX idx_sync_deferred_pack_seq ON sync_deferred_book_states(pack_key, server_seq ASC);`,

  /* ---------- 书院只读缓存（与个人账本物理隔离） ---------- */
  `CREATE TABLE club_overview_cache (
    week_start TEXT PRIMARY KEY NOT NULL,
    club_name TEXT,
    is_frozen INTEGER NOT NULL DEFAULT 0 CHECK (is_frozen IN (0, 1)),
    server_now_ms INTEGER NOT NULL,
    shanghai_date TEXT NOT NULL,
    leaderboard_json TEXT NOT NULL DEFAULT '[]',
    feed_json TEXT NOT NULL DEFAULT '[]',
    unread_pokes_json TEXT NOT NULL DEFAULT '[]',
    unread_poke_count INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
  );`,
  `CREATE TABLE club_peer_highlights_cache (
    pack_id TEXT NOT NULL,
    highlight_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar_hue INTEGER NOT NULL,
    pack_version INTEGER,
    chapter_index INTEGER NOT NULL,
    paragraph_index INTEGER NOT NULL,
    chapter_content_hash TEXT NOT NULL,
    quote TEXT NOT NULL,
    user_note TEXT,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (pack_id, highlight_id)
  );`,
  `CREATE INDEX idx_club_peer_highlights_pack_chapter ON club_peer_highlights_cache(pack_id, chapter_index);`,
];

/**
 * V4：阅读器本机精确锚点（VAN-320-3A）。
 *
 * 背景：翻页模式需要记住「本机滚动/字符偏移 + 锚点正文哈希」，用于在
 * 正文未变时恢复到精确位置；这两列是**纯本机状态**，不进入云同步协议。
 * - `local_char_offset`：本机字符偏移，非负整数，默认 0；
 * - `local_anchor_content_hash`：本机锚点对应正文哈希，默认 NULL。
 *
 * 老 V3 库升级后既有行无损：新列由 SQLite 按默认值补齐（0 / NULL）。
 */
const V4_STATEMENTS: readonly string[] = [
  `ALTER TABLE reading_progress ADD COLUMN local_char_offset INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE reading_progress ADD COLUMN local_anchor_content_hash TEXT;`,
];

/** 本地 SQLite 迁移表（VAN-239 起，V1 离线闭环，V2 持久账本，V3 书院缓存与延迟同步，V4 本机精确锚点）。 */
export const LOCAL_SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: 'v1_initial_offline_schema',
    statements: V1_STATEMENTS,
  },
  {
    version: 2,
    name: 'v2_persistent_sync_event_ledger',
    statements: V2_STATEMENTS,
  },
  {
    version: 3,
    name: 'v3_club_cache_and_deferred_sync',
    statements: V3_STATEMENTS,
  },
  {
    version: 4,
    name: 'v4_reader_local_char_anchor',
    statements: V4_STATEMENTS,
  },
];

/** 当前客户端支持的最高 schema 版本（V4）。 */
export const LOCAL_SQLITE_SCHEMA_VERSION = 4;

/** V3 新增表（测试与诊断共用）。 */
export const LOCAL_V3_TABLES: readonly string[] = [
  'sync_deferred_book_states',
  'club_overview_cache',
  'club_peer_highlights_cache',
];

/**
 * `@glint/core` 迁移执行器的 SQLite 适配器。
 *
 * `run` / `setSchemaVersion` 只允许在 `transaction` 回调作用域内执行，
 * 并强制走该事务的 `tx`：既满足「一个迁移一个事务」，也避免真实驱动
 * 在事务进行中拒绝顶层写入。
 */
export class SqliteMigrationAdapter implements SqliteMigrationRunnerAdapter {
  private readonly driver: SqliteDriver;
  private currentTx: SqliteTransactionExecutor | null = null;

  constructor(driver: SqliteDriver) {
    this.driver = driver;
  }

  async getSchemaVersion(): Promise<number> {
    const row = await this.driver.getFirst<{ user_version: unknown }>('PRAGMA user_version;');
    const raw = row?.user_version ?? 0;
    const value = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`PRAGMA user_version 读回值非法：${JSON.stringify(raw)}`);
    }
    return value;
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.driver.withTransaction(async (tx) => {
      const previous = this.currentTx;
      this.currentTx = tx;
      try {
        return await work();
      } finally {
        this.currentTx = previous;
      }
    });
  }

  async run(statement: string): Promise<void> {
    const tx = this.requireTx('run');
    await tx.exec(statement);
  }

  async setSchemaVersion(version: number): Promise<void> {
    if (!Number.isInteger(version) || version < 0) {
      throw new Error(`拒绝写入非法 schema 版本：${String(version)}`);
    }
    const tx = this.requireTx('setSchemaVersion');
    // PRAGMA 不支持绑定参数；version 已校验为非负整数，拼接安全。
    await tx.exec(`PRAGMA user_version = ${version};`);
  }

  private requireTx(method: string): SqliteTransactionExecutor {
    if (this.currentTx === null) {
      throw new Error(`迁移适配器 ${method}() 必须在 transaction() 回调内调用`);
    }
    return this.currentTx;
  }
}

/** 构造迁移适配器（与 `@glint/core` 的 `runSqliteMigrations` 配套）。 */
export function createSqliteMigrationAdapter(driver: SqliteDriver): SqliteMigrationRunnerAdapter {
  return new SqliteMigrationAdapter(driver);
}

/**
 * 执行本地迁移（幂等）：
 * 空库 -> 应用到 V1；已是最新 -> `appliedVersions` 为空；
 * 版本高于本地最高版本 -> `@glint/core` 拒绝降级并抛错。
 */
export async function runLocalMigrations(
  driver: SqliteDriver,
): Promise<SqliteMigrationRunResult> {
  return runSqliteMigrations(createSqliteMigrationAdapter(driver), LOCAL_SQLITE_MIGRATIONS);
}

/** V1 建表完成后应存在的全部业务表（测试与诊断共用）。 */
export const LOCAL_V1_TABLES: readonly string[] = [
  'books',
  'chapters',
  'knowledge_cards',
  'questions',
  'inspirations',
  'roleplay_scenarios',
  'reading_progress',
  'highlights',
  'highlight_notes',
  'quiz_attempts',
  'review_controls',
  'card_progress',
  'action_checkins',
  'roleplay_summaries',
  'daily_reading_logs',
  'sync_outbox',
  'sync_acked_events',
  'sync_cursor',
  'app_meta',
];
