/**
 * 本机元数据与阅读器偏好（VAN-239）。
 *
 * `app_meta` 是键值表，只存本机配置：
 * - `client_install_id`：首次冷启生成并永久复用（同步协议里的设备身份基础）；
 * - `demo_books_seed_version`：示范书包预置版本（由 bootstrap 写入）；
 * - `reader_paper_theme` / `reader_font_size`：阅读器三档纸色与字号
 *   （VAN-241 直接调用；字号钳制为 14..28 的整数，默认 17）；
 * - `reader_font_family` / `reader_custom_fonts`：阅读器字体偏好与自定义字体
 *   注册表（VAN-319；内置档 system/song/kai/fangsong，自定义走 `custom:<uuid>`，
 *   二进制本体不进 SQLite，这里只存 `{id,displayName,format,sizeBytes,addedAtMs}`
 *   元数据，上限 8 条）；
 * - `reader_turn_mode`：阅读翻页模式（VAN-320 阶段 3B；`scroll` / `slide` / `curl`
 *   三档，缺省或非法值一律安全回落 `scroll`；`slide` 与 `curl` 同属分页翻阅）。
 *
 * 所有写入都是幂等 upsert；并发调用由驱动的事务串行队列兜底。
 */
import type { SqliteDriver, SqliteTransactionExecutor } from './driver';
import { generateUuidV4 } from './outbox';

/** RFC 4122 UUID（含 v4）的宽松校验：8-4-4-4-12 十六进制，大小写均可。 */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 校验字符串是否为合法 UUID（8-4-4-4-12 十六进制）。 */
export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && UUID_RE.test(value);
}

/** `app_meta` 的已知键。 */
export const APP_META_KEYS = {
  clientInstallId: 'client_install_id',
  demoBooksSeedVersion: 'demo_books_seed_version',
  dismissedDemoPackIds: 'dismissed_demo_pack_ids',
  readerPaperTheme: 'reader_paper_theme',
  readerFontSize: 'reader_font_size',
  readerFontFamily: 'reader_font_family',
  readerCustomFonts: 'reader_custom_fonts',
  readerTurnMode: 'reader_turn_mode',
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

/** 阅读器翻页模式（VAN-320 阶段 3B：上下滚动 / 左右滑页 / 仿真翻页三档）。 */
export type ReaderTurnMode = 'scroll' | 'slide' | 'curl';

/** 合法翻页模式清单（顺序与 UI 档位一致）。 */
export const READER_TURN_MODES: readonly ReaderTurnMode[] = ['scroll', 'slide', 'curl'];

/** 默认翻页模式。 */
export const DEFAULT_READER_TURN_MODE: ReaderTurnMode = 'scroll';

/** 翻页模式合法性校验：只认 `'scroll' | 'slide' | 'curl'`，其余一律 false。 */
export function isReaderTurnMode(value: unknown): value is ReaderTurnMode {
  return value === 'scroll' || value === 'slide' || value === 'curl';
}

/** 是否为分页翻阅模式（左右滑页 / 仿真翻页）；除 `scroll` 外都同属分页。 */
export function isPagedTurnMode(mode: ReaderTurnMode): mode is 'slide' | 'curl' {
  return mode !== 'scroll';
}

/** 阅读器内置字体档（VAN-319）。 */
export type ReaderFontBuiltin = 'system' | 'song' | 'kai' | 'fangsong';

/** 自定义字体文件格式。 */
export type ReaderCustomFontFormat = 'ttf' | 'otf';

/** 自定义字体注册表项：字体二进制本体存文件系统，这里只存元数据。 */
export interface ReaderCustomFont {
  /** `custom:<uuid>` 中的 uuid 段，全局唯一。 */
  readonly id: string;
  readonly displayName: string;
  readonly format: ReaderCustomFontFormat;
  /** 字体文件字节数（仅展示用）。 */
  readonly sizeBytes: number;
  /** 导入时刻的宿主毫秒时间戳。 */
  readonly addedAtMs: number;
}

/**
 * 阅读器字体取值：
 * - 内置档：`system` / `song` / `kai` / `fangsong`；
 * - 自定义：`custom:<合法 uuid>`，指向 `reader_custom_fonts` 注册表项。
 */
export type ReaderFontFamily = ReaderFontBuiltin | `custom:${string}`;

/** 阅读器偏好。 */
export interface ReaderPreferences {
  readonly paperTheme: ReaderPaperTheme;
  readonly fontSize: number;
  readonly fontFamily: ReaderFontFamily;
  readonly turnMode: ReaderTurnMode;
}

/** 字号允许区间与默认值（16 进制无关，纯产品参数）。 */
export const READER_FONT_SIZE_MIN = 14;
export const READER_FONT_SIZE_MAX = 28;
export const READER_FONT_SIZE_DEFAULT = 17;

/** 默认偏好。 */
export const DEFAULT_READER_PREFERENCES: ReaderPreferences = Object.freeze({
  paperTheme: 'white',
  fontSize: READER_FONT_SIZE_DEFAULT,
  fontFamily: 'system',
  turnMode: DEFAULT_READER_TURN_MODE,
});

/** 自定义字体注册表条数上限：超过后拒绝再导入。 */
export const READER_CUSTOM_FONT_LIMIT = 8;
export const READER_CUSTOM_FONT_MAX_BYTES = 25 * 1024 * 1024;

const READER_PAPER_THEMES: readonly ReaderPaperTheme[] = ['white', 'warm', 'night'];

const READER_FONT_BUILTINS: readonly ReaderFontBuiltin[] = ['system', 'song', 'kai', 'fangsong'];

function isReaderPaperTheme(value: string): value is ReaderPaperTheme {
  return (READER_PAPER_THEMES as readonly string[]).includes(value);
}

/** 内置字体档校验。 */
export function isReaderFontBuiltin(value: unknown): value is ReaderFontBuiltin {
  return (READER_FONT_BUILTINS as readonly string[]).includes(value as string);
}

/**
 * 自定义字体引用校验：`custom:<合法 uuid>`。
 * 注意：只验证格式合法，不验证 uuid 是否仍在注册表中（读取路径自愈）。
 */
export function isCustomFontFamilyRef(value: unknown): value is `custom:${string}` {
  return (
    typeof value === 'string' &&
    value.startsWith('custom:') &&
    isValidUuid(value.slice('custom:'.length))
  );
}

/** `ReaderFontFamily` 合法性校验（内置档或 `custom:<uuid>`）。 */
export function isReaderFontFamily(value: unknown): value is ReaderFontFamily {
  return isReaderFontBuiltin(value) || isCustomFontFamilyRef(value);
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

export async function readDismissedDemoPackIds(
  executor: SqliteTransactionExecutor,
): Promise<ReadonlySet<string>> {
  const raw = await readAppMeta(executor, APP_META_KEYS.dismissedDemoPackIds);
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((id): id is string => typeof id === 'string'));
      }
    } catch {
      // 无法读取旧值时从空清单开始。
    }
  }
  return new Set();
}

export async function dismissDemoPackId(
  executor: SqliteTransactionExecutor,
  packId: string,
  nowMs: number,
): Promise<void> {
  const ids = await readDismissedDemoPackIds(executor);
  if (!ids.has(packId)) {
    await writeAppMeta(executor, APP_META_KEYS.dismissedDemoPackIds, JSON.stringify([...ids, packId]), nowMs);
  }
}

export async function clearDismissedDemoPackId(
  executor: SqliteTransactionExecutor,
  packId: string,
  nowMs: number = Date.now(),
): Promise<void> {
  const ids = await readDismissedDemoPackIds(executor);
  if (ids.has(packId)) {
    const remaining = [...ids].filter((id) => id !== packId);
    await writeAppMeta(executor, APP_META_KEYS.dismissedDemoPackIds, JSON.stringify(remaining), nowMs);
  }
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

/** 读取阅读器偏好，缺省或非法值回落默认档位。 */
export async function getReaderPreferences(driver: SqliteDriver): Promise<ReaderPreferences> {
  return readPreferences(driver);
}

/**
 * 写入阅读器偏好（部分更新）：
 * - 非法纸色回落到默认 `white`；
 * - 字号先四舍五入再钳制到 14..28；
 * - `fontFamily` 非法回落 `system`；`custom:` 引用必须指向注册表中现存项
 *   （且仅在 patch 显式给出 fontFamily 时才校验），否则回落 `system`，
 *   绝不复活已删除的字体；
 * - `turnMode` 非法回落 `scroll`；仅 patch 显式传入 `turnMode` 时才写库，
 *   避免旧调用方只改纸色 / 字号时覆盖已有翻页模式。
 */
export async function setReaderPreferences(
  driver: SqliteDriver,
  patch: {
    readonly paperTheme?: ReaderPaperTheme;
    readonly fontSize?: number;
    readonly fontFamily?: ReaderFontFamily;
    readonly turnMode?: ReaderTurnMode;
  },
  nowMs: number = Date.now(),
): Promise<ReaderPreferences> {
  return driver.withTransaction(async (tx) => {
    const current = await readPreferences(tx);
    const paperTheme =
      patch.paperTheme !== undefined && isReaderPaperTheme(patch.paperTheme)
        ? patch.paperTheme
        : patch.paperTheme === undefined
          ? current.paperTheme
          : DEFAULT_READER_PREFERENCES.paperTheme;
    const fontSize =
      patch.fontSize === undefined ? current.fontSize : clampReaderFontSize(patch.fontSize);
    let fontFamily = current.fontFamily;
    if (patch.fontFamily !== undefined) {
      if (isReaderFontBuiltin(patch.fontFamily)) {
        fontFamily = patch.fontFamily;
      } else if (isCustomFontFamilyRef(patch.fontFamily)) {
        const id = patch.fontFamily.slice('custom:'.length);
        const fonts = await readCustomFontsInTx(tx);
        fontFamily = fonts.some((font) => font.id === id)
          ? patch.fontFamily
          : DEFAULT_READER_PREFERENCES.fontFamily;
      } else {
        fontFamily = DEFAULT_READER_PREFERENCES.fontFamily;
      }
    }
    const turnMode =
      patch.turnMode !== undefined && isReaderTurnMode(patch.turnMode)
        ? patch.turnMode
        : patch.turnMode === undefined
          ? current.turnMode
          : DEFAULT_READER_TURN_MODE;
    const next: ReaderPreferences = { paperTheme, fontSize, fontFamily, turnMode };
    await writeAppMeta(tx, APP_META_KEYS.readerPaperTheme, next.paperTheme, nowMs);
    await writeAppMeta(tx, APP_META_KEYS.readerFontSize, String(next.fontSize), nowMs);
    if (patch.fontFamily !== undefined) {
      await writeAppMeta(tx, APP_META_KEYS.readerFontFamily, next.fontFamily, nowMs);
    }
    if (patch.turnMode !== undefined) {
      await writeAppMeta(tx, APP_META_KEYS.readerTurnMode, next.turnMode, nowMs);
    }
    return next;
  });
}

async function readPreferences(executor: SqliteTransactionExecutor): Promise<ReaderPreferences> {
  const rows = await executor.getAll<{ key: string; value: string }>(
    'SELECT key, value FROM app_meta WHERE key IN (?, ?, ?, ?)',
    [
      APP_META_KEYS.readerPaperTheme,
      APP_META_KEYS.readerFontSize,
      APP_META_KEYS.readerFontFamily,
      APP_META_KEYS.readerTurnMode,
    ],
  );
  let { paperTheme, fontSize, fontFamily, turnMode } = DEFAULT_READER_PREFERENCES;
  for (const { key, value } of rows) {
    if (key === APP_META_KEYS.readerPaperTheme && isReaderPaperTheme(value)) {
      paperTheme = value;
    } else if (key === APP_META_KEYS.readerFontSize) {
      fontSize = clampReaderFontSize(Number(value));
    } else if (key === APP_META_KEYS.readerFontFamily && isReaderFontFamily(value)) {
      fontFamily = value;
    } else if (key === APP_META_KEYS.readerTurnMode && isReaderTurnMode(value)) {
      turnMode = value;
    }
  }
  return { paperTheme, fontSize, fontFamily, turnMode };
}

/* ------------------------------------------------------------------ */
/* 自定义字体注册表（VAN-319）                                         */
/* ------------------------------------------------------------------ */

function normalizeCustomFont(item: unknown): ReaderCustomFont | null {
  if (typeof item !== 'object' || item === null) return null;
  const { id, displayName, format, sizeBytes, addedAtMs } = item as Record<string, unknown>;
  if (
    !isValidUuid(id) ||
    typeof displayName !== 'string' || displayName.trim().length === 0 ||
    (format !== 'ttf' && format !== 'otf') ||
    typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 1 || sizeBytes > READER_CUSTOM_FONT_MAX_BYTES ||
    typeof addedAtMs !== 'number' || !Number.isSafeInteger(addedAtMs) || addedAtMs < 0
  ) {
    return null;
  }
  return { id, displayName: displayName.trim(), format, sizeBytes, addedAtMs };
}

/** 读取至多八条合法、互不重复的字体元数据。 */
export function parseCustomFontRegistry(raw: string | null): readonly ReaderCustomFont[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const fonts: ReaderCustomFont[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    const font = normalizeCustomFont(item);
    if (font === null) continue;
    const id = font.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    fonts.push(font);
    if (fonts.length === READER_CUSTOM_FONT_LIMIT) break;
  }
  return fonts.sort((a, b) => a.addedAtMs - b.addedAtMs);
}

async function readCustomFontsInTx(executor: SqliteTransactionExecutor): Promise<readonly ReaderCustomFont[]> {
  return parseCustomFontRegistry(await readAppMeta(executor, APP_META_KEYS.readerCustomFonts));
}

/** 读取自定义字体注册表（坏 JSON / 脏项跳过，按导入先后升序）。 */
export async function getReaderCustomFonts(
  driver: SqliteDriver,
): Promise<readonly ReaderCustomFont[]> {
  return readCustomFontsInTx(driver);
}

/**
 * 注册自定义字体并可选立即选中（原子提交）。
 *
 * 规则：
 * - `font.id` 必须是合法 uuid；重复导入同一 id 报错（去重：注册表不重复收项）；
 * - 注册表满 `READER_CUSTOM_FONT_LIMIT` 条时拒绝导入；
 * - `options.select === true` 时同一事务内把 `reader_font_family` 写成 `custom:<id>`；
 * - `options.select === false`（缺省）不触碰当前选中偏好。
 */
export async function addReaderCustomFont(
  driver: SqliteDriver,
  font: ReaderCustomFont,
  options: { readonly select?: boolean } = {},
): Promise<void> {
  const clean = normalizeCustomFont(font);
  if (clean === null) throw new Error('字体信息无效，请重新选择文件');
  await driver.withTransaction(async (tx) => {
    const fonts = await readCustomFontsInTx(tx);
    if (fonts.some((existing) => existing.id.toLowerCase() === clean.id.toLowerCase())) {
      throw new Error('这款自定义字体已存在');
    }
    if (fonts.length >= READER_CUSTOM_FONT_LIMIT) {
      throw new Error(`自定义字体已达 ${READER_CUSTOM_FONT_LIMIT} 款上限，删除一款后可以继续导入`);
    }
    await writeAppMeta(
      tx,
      APP_META_KEYS.readerCustomFonts,
      JSON.stringify([...fonts, clean]),
    );
    if (options.select === true) {
      await writeAppMeta(
        tx,
        APP_META_KEYS.readerFontFamily,
        `custom:${clean.id}`,
      );
    }
  });
}

/**
 * 删除自定义字体注册项（原子提交）。
 *
 * - 注册表项不存在时静默返回（幂等）；
 * - 当前 `reader_font_family` 正指向该字体时，同一事务内先回落写 `system`
 *   再移除注册项（先写 system 保证任何读侧自愈看到的都是合法状态）。
 */
export async function removeReaderCustomFont(
  driver: SqliteDriver,
  id: string,
): Promise<void> {
  if (!isValidUuid(id)) {
    throw new Error(`自定义字体 id 必须是合法 uuid，收到：${String(id)}`);
  }
  await driver.withTransaction(async (tx) => {
    const fonts = await readCustomFontsInTx(tx);
    if (!fonts.some((font) => font.id === id)) {
      return;
    }
    const currentFamily = await readAppMeta(tx, APP_META_KEYS.readerFontFamily);
    if (currentFamily === `custom:${id}`) {
      await writeAppMeta(tx, APP_META_KEYS.readerFontFamily, DEFAULT_READER_PREFERENCES.fontFamily);
    }
    await writeAppMeta(
      tx,
      APP_META_KEYS.readerCustomFonts,
      JSON.stringify(fonts.filter((font) => font.id !== id)),
    );
  });
}

/**
 * 仅当当前选中字体等于 `fontFamily` 时，原子回落到 `system`；否则不改动。
 *
 * 供打开阅读器时自愈使用：发现引用的注册项已被删除时调用本函数回落，
 * 返回是否发生了回落（false 表示当前选中的不是该字体，未做任何写入）。
 */
export async function resetReaderFontFamilyIfSelected(
  driver: SqliteDriver,
  fontFamily: ReaderFontFamily,
): Promise<boolean> {
  return driver.withTransaction(async (tx) => {
    const current = await readAppMeta(tx, APP_META_KEYS.readerFontFamily);
    if (current !== fontFamily) {
      return false;
    }
    await writeAppMeta(tx, APP_META_KEYS.readerFontFamily, DEFAULT_READER_PREFERENCES.fontFamily);
    return true;
  });
}
