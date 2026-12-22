/**
 * 粘贴长文草稿（阻断-4：离开后正文丢失）。
 *
 * 落点：SQLite `app_meta` 的单键 `pasted_article_draft`，值为
 * `{ title, body, updatedAtMs }` 的 JSON。只存用户输入的纯文本，不含任何凭据。
 *
 * 可靠性约定：
 * - 读：数据库未就绪 / 读失败 / 坏 JSON / 空内容 → 返回 `null`，表单照常打开；
 * - 写：防抖后写一次；失败静默（草稿是「尽力而为」，绝不能打断输入）；
 * - 清：保存成功后立即清掉；失败照旧保留，供用户重试。
 */
import { APP_META_KEYS, readAppMeta, writeAppMeta } from '../db/app-meta';
import type { SqliteDriver } from '../db/driver';

/** 草稿结构（与 JSON 一一对应）。 */
export interface PastedArticleDraft {
  readonly title: string;
  readonly body: string;
  readonly updatedAtMs: number;
}

/** 草稿防抖间隔（ms）。 */
export const PASTE_DRAFT_DEBOUNCE_MS = 450;

/** 草稿为「有内容」的条件：标题或正文至少一个非空白。 */
export function hasDraftContent(input: {
  readonly title?: unknown;
  readonly body?: unknown;
}): boolean {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  return title.length > 0 || body.length > 0;
}

/** 把任意 JSON 文本解析为草稿；坏 JSON / 结构不对 / 空内容 → null。 */
export function parsePasteDraft(raw: string | null): PastedArticleDraft | null {
  if (raw === null || raw.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const record = parsed as { title?: unknown; body?: unknown; updatedAtMs?: unknown };
  const title = typeof record.title === 'string' ? record.title : '';
  const body = typeof record.body === 'string' ? record.body : '';
  if (!hasDraftContent({ title, body })) {
    return null;
  }
  const updatedAtMs =
    typeof record.updatedAtMs === 'number' && Number.isFinite(record.updatedAtMs)
      ? record.updatedAtMs
      : 0;
  return { title, body, updatedAtMs };
}

/** 恢复出非空内容时才提示「已恢复上次没保存的内容」。 */
export function shouldShowRestoredHint(draft: PastedArticleDraft | null): boolean {
  return draft !== null;
}

/** 打开粘贴长文表单时，按读到的草稿决定初始字段内容与是否显示「已恢复」提示。 */
export interface PasteFormRestorePlan {
  readonly title: string;
  readonly body: string;
  readonly restored: boolean;
}

/**
 * 打开表单（含同一次使用中关掉再打开）时的统一恢复计划：
 * - 有草稿：字段用草稿内容，`restored = true`（显示「已恢复上次没保存的内容」）；
 * - 没草稿：字段清空、`restored = false`，绝不沿用上一次内存里的残留内容。
 */
export function planPasteFormOpen(draft: PastedArticleDraft | null): PasteFormRestorePlan {
  if (draft === null) {
    return { title: '', body: '', restored: false };
  }
  return {
    title: draft.title,
    body: draft.body,
    restored: shouldShowRestoredHint(draft),
  };
}

/**
 * 抽屉关闭时是否要把当前表单内容刷进草稿：
 * 只有本次真的打开 / 编辑过粘贴长文表单（`formTouched`）才写；
 * 否则用户只是开关了打卡抽屉，绝不能把冷启动留下的草稿误清掉。
 */
export function shouldFlushPasteDraftOnClose(input: {
  readonly formTouched: boolean;
}): boolean {
  return input.formTouched;
}

/** 读草稿：数据库未就绪或读失败一律返回 null，绝不抛错。 */
export async function readPasteDraft(
  driver: SqliteDriver | null,
): Promise<PastedArticleDraft | null> {
  if (driver === null) {
    return null;
  }
  try {
    return parsePasteDraft(await readAppMeta(driver, APP_META_KEYS.pastedArticleDraft));
  } catch {
    return null;
  }
}

/** 清除草稿；失败静默。 */
export async function clearPasteDraft(
  driver: SqliteDriver | null,
): Promise<void> {
  if (driver === null) {
    return;
  }
  try {
    await driver.run('DELETE FROM app_meta WHERE key = ?', [APP_META_KEYS.pastedArticleDraft]);
  } catch {
    // 草稿清理失败不影响主流程。
  }
}

/** 写草稿（幂等 upsert）；空内容等价于清除；失败静默。 */
export async function writePasteDraft(
  input: { readonly title: string; readonly body: string },
  driver: SqliteDriver | null,
  nowMs: number = Date.now(),
): Promise<void> {
  if (driver === null) {
    return;
  }
  if (!hasDraftContent(input)) {
    await clearPasteDraft(driver);
    return;
  }
  try {
    await writeAppMeta(
      driver,
      APP_META_KEYS.pastedArticleDraft,
      JSON.stringify({ title: input.title, body: input.body, updatedAtMs: nowMs }),
      nowMs,
    );
  } catch {
    // 草稿写入失败不应打断用户正在进行的输入。
  }
}
