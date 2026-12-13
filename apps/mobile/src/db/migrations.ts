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

/** 本地 SQLite 迁移表（VAN-239 起，V1 为离线闭环全量 Schema）。 */
export const LOCAL_SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: 'v1_initial_offline_schema',
    statements: V1_STATEMENTS,
  },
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
