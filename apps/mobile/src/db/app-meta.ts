/**
 * 本机元数据与阅读器偏好（VAN-239）。
 *
 * `app_meta` 是键值表，只存本机配置：
 * - `client_install_id`：首次冷启生成并永久复用（同步协议里的设备身份基础）；
 * - `demo_books_seed_version`：示范书包预置版本（由 bootstrap 写入）；
 * - `reader_paper_theme` / `reader_font_size`：阅读器三档纸色与字号
 *   （VAN-241 直接调用；字号钳制为 14..28 的整数，默认 17）。
 *
 * 所有写入都是幂等 upsert；并发调用由驱动的事务串行队列兜底。
 */
import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import { generateUuidV4 } from './outbox';

/** `app_meta` 的已知键。 */
export const APP_META_KEYS = {
  clientInstallId: 'client_install_id',
  demoBooksSeedVersion: 'demo_books_seed_version',
  readerPaperTheme: 'reader_paper_theme',
  readerFontSize: 'reader_font_size',
  // ---- AI 非敏感配置（VAN-243）----
  // 只存 provider / 基址 / 模型名；API Key 一律走 expo-secure-store，
  // 绝不进入 SQLite 任何表（见 `src/ai/ai-config-store.ts`）。
  aiProvider: 'ai_provider',
  aiBaseUrl: 'ai_base_url',
  aiModel: 'ai_model',
  // ---- 训练场微练断点续练（VAN-244）----
  // 只存当前未完成微练会话快照（JSON），与 quiz_attempts 同事务落盘，
  // 强杀重启后凭它恢复题序、游标与已答记录，绝不重复判分。
  practiceActiveSession: 'practice_active_session',
  // ---- 主观题草稿持久表（M3.5-D / C-B01）----
  // 按 answerKey 存 `{ text, signature, updatedAtMs }`：题包热升级重抽或切换会话时，
  // 未变题的主观草稿绝不丢失；判分内容变更（signature 不匹配）时自动忽略/清理，绝不串题。
  practiceQuestionDrafts: 'practice_question_drafts',
  // ---- 今日书见轮换游标（VAN-247）----
  // 只存「换一条」递增到的轮换序号（非负整数），与日期取模后确定性选出当前灵感；
  // 清空 / 非法值一律回落 0，绝不因为一条坏数据让今日页整页读不出来。
  todayInspirationRotation: 'today_inspiration_rotation',
  // ---- 每日学习提醒（VAN-247）----
  // 只存 `{ enabled, hour, minute, scheduledNotificationId }` 非敏感配置：
  // 零 API Key、零推送 token、零 FCM；通知权限本身仍由系统管理。
  dailyReminderConfig: 'daily_reminder_config',
  // ---- 书院同步非敏感元数据（T-M4-B3 / VAN-251 / VAN-252）----
  // 90 天 Bearer Token 绝不写这里（只进 SecretKeyValueStore）；
  // 这里只存书院基址、脱敏成员资料与 Bootstrap 封印状态。
  clubServerUrl: 'club_server_url',
  clubMemberProfile: 'club_member_profile',
  clubBootstrapState: 'club_bootstrap_state',
  // ---- 粘贴长文草稿（阻断-4）----
  // 只存 `{ title, body, updatedAtMs }` 的纯文本草稿（JSON），不涉任何凭据；
  // 保存成功后清除；读取失败 / 坏 JSON 一律当作没有草稿，绝不阻塞表单。
  pastedArticleDraft: 'pasted_article_draft',
} as const;

/** 阅读器纸色档位（与阅读器三档护眼纸色一一对应：纯白 / 暖米 / 夜读墨绿）。 */
export type ReaderPaperTheme = 'white' | 'warm' | 'night';

/** 阅读器偏好。 */
export interface ReaderPreferences {
  readonly paperTheme: ReaderPaperTheme;
  readonly fontSize: number;
}

/** 字号允许区间与默认值（16 进制无关，纯产品参数）。 */
export const READER_FONT_SIZE_MIN = 14;
export const READER_FONT_SIZE_MAX = 28;
export const READER_FONT_SIZE_DEFAULT = 17;

/** 默认偏好。 */
export const DEFAULT_READER_PREFERENCES: ReaderPreferences = Object.freeze({
  paperTheme: 'white',
  fontSize: READER_FONT_SIZE_DEFAULT,
});

const READER_PAPER_THEMES: readonly ReaderPaperTheme[] = ['white', 'warm', 'night'];

function isReaderPaperTheme(value: string): value is ReaderPaperTheme {
  return (READER_PAPER_THEMES as readonly string[]).includes(value);
}

/** 把任意输入钳制为 14..28 的整数；非有限值回落默认字号。 */
export function clampReaderFontSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return READER_FONT_SIZE_DEFAULT;
  }
  const rounded = Math.round(value);
  if (rounded < READER_FONT_SIZE_MIN) {
    return READER_FONT_SIZE_MIN;
  }
  if (rounded > READER_FONT_SIZE_MAX) {
    return READER_FONT_SIZE_MAX;
  }
  return rounded;
}

/** 读取单个 meta 值；不存在返回 null。 */
export async function readAppMeta(
  executor: SqliteTransactionExecutor,
  key: string,
): Promise<string | null> {
  const row = await executor.getFirst<{ value: string }>(
    'SELECT value FROM app_meta WHERE key = ?',
    [key],
  );
  return row?.value ?? null;
}

/** upsert 单个 meta 值。 */
export async function writeAppMeta(
  executor: SqliteTransactionExecutor,
  key: string,
  value: string,
  nowMs: number = Date.now(),
): Promise<void> {
  await executor.run(
    `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    [key, value, nowMs],
  );
}

/**
 * 确保 `client_install_id` 存在并返回。
 *
 * 首次调用生成 RFC 4122 v4 UUID 并写库；后续调用永远读回同一个值
 * （重复调用不会覆盖，除非外部主动清库）。
 */
export async function ensureClientInstallId(driver: SqliteDriver): Promise<string> {
  return driver.withTransaction(async (tx) => {
    const existing = await readAppMeta(tx, APP_META_KEYS.clientInstallId);
    if (existing !== null && existing.trim().length > 0) {
      return existing;
    }
    const generated = generateUuidV4();
    await writeAppMeta(tx, APP_META_KEYS.clientInstallId, generated, Date.now());
    return generated;
  });
}

/** 幂等初始化 `sync_cursor (id = 1, last_server_seq = 0)`。 */
export async function ensureSyncCursorInitialized(driver: SqliteDriver): Promise<void> {
  await driver.withTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO sync_cursor (id, last_server_seq, updated_at_ms) VALUES (1, 0, ?)
         ON CONFLICT(id) DO NOTHING`,
      [Date.now()],
    );
  });
}

/** 读取同步游标（不存在返回 0，兼容库尚未初始化的只读调用）。 */
export async function readSyncCursor(driver: SqliteDriver): Promise<number> {
  const row = await driver.getFirst<{ last_server_seq: number }>(
    'SELECT last_server_seq FROM sync_cursor WHERE id = 1',
  );
  return row?.last_server_seq ?? 0;
}

/** 读取阅读器偏好：缺省或非法值一律回落到默认值，永不抛错。 */
export async function getReaderPreferences(driver: SqliteDriver): Promise<ReaderPreferences> {
  const rows = await driver.getAll<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key IN (?, ?)',
    [APP_META_KEYS.readerPaperTheme, APP_META_KEYS.readerFontSize],
  );
  let paperTheme: ReaderPaperTheme = DEFAULT_READER_PREFERENCES.paperTheme;
  let fontSize: number = DEFAULT_READER_PREFERENCES.fontSize;
  for (const row of rows) {
    if (row.key === APP_META_KEYS.readerPaperTheme && isReaderPaperTheme(row.value)) {
      paperTheme = row.value;
    } else if (row.key === APP_META_KEYS.readerFontSize) {
      fontSize = clampReaderFontSize(Number(row.value));
    }
  }
  return { paperTheme, fontSize };
}

/**
 * 写入阅读器偏好（部分更新）：
 * - 非法纸色回落到默认 `white`；
 * - 字号先四舍五入再钳制到 14..28。
 */
export async function setReaderPreferences(
  driver: SqliteDriver,
  patch: { readonly paperTheme?: ReaderPaperTheme; readonly fontSize?: number },
  nowMs: number = Date.now(),
): Promise<ReaderPreferences> {
  return driver.withTransaction(async (tx) => {
    const current = await readPreferencesInTx(tx);
    const next: ReaderPreferences = {
      paperTheme:
        patch.paperTheme !== undefined && isReaderPaperTheme(patch.paperTheme)
          ? patch.paperTheme
          : patch.paperTheme === undefined
            ? current.paperTheme
            : DEFAULT_READER_PREFERENCES.paperTheme,
      fontSize:
        patch.fontSize === undefined
          ? current.fontSize
          : clampReaderFontSize(patch.fontSize),
    };
    await writeAppMeta(tx, APP_META_KEYS.readerPaperTheme, next.paperTheme, nowMs);
    await writeAppMeta(tx, APP_META_KEYS.readerFontSize, String(next.fontSize), nowMs);
    return next;
  });
}

/** 事务内读取偏好（避免 set 时嵌套驱动顶层调用）。 */
async function readPreferencesInTx(
  tx: SqliteTransactionExecutor,
): Promise<ReaderPreferences> {
  const rows = await tx.getAll<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key IN (?, ?)',
    [APP_META_KEYS.readerPaperTheme, APP_META_KEYS.readerFontSize],
  );
  let paperTheme: ReaderPaperTheme = DEFAULT_READER_PREFERENCES.paperTheme;
  let fontSize: number = DEFAULT_READER_PREFERENCES.fontSize;
  for (const row of rows) {
    if (row.key === APP_META_KEYS.readerPaperTheme && isReaderPaperTheme(row.value)) {
      paperTheme = row.value;
    } else if (row.key === APP_META_KEYS.readerFontSize) {
      fontSize = clampReaderFontSize(Number(row.value));
    }
  }
  return { paperTheme, fontSize };
}
