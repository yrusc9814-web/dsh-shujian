/**
 * 冲榜赛本机答题草稿持久化（可用性修复 阻断-1 / 任务 9）。
 *
 * 背景：答题中按物理返回或中途离开，倒计时照走、回来已超时 0 分交卷，
 * 已答题全部丢失。草稿每次「选择答案 / 切换题目」都异步 upsert 到
 * `app_meta`（key = `sprint_quiz_draft`），重新进入且 `/start` 返回题目后
 * 按 sprintId + 当前题目集合恢复，强杀重启也能找回已答内容。
 *
 * 红线：
 * - 写入失败静默吞掉，绝不打断答题流程；
 * - 生产代码零 `node:*` / `process` / `Buffer`；
 * - 生命周期：交卷成功或检测到 alreadySubmitted 即清空（写空串，读取侧把
 *   空串当「无草稿」——`app_meta` 无 delete API）。
 */
import type { SqliteTransactionExecutor } from '../db/driver';
import { readAppMeta, writeAppMeta } from '../db/app-meta';
import {
  deserializeSprintQuizDraft,
  serializeSprintQuizDraft,
} from './sprint-view-model';
import type { SprintQuizDraft } from './sprint-view-model';

/** `app_meta` 里冲榜赛答题草稿的 key（新增常量）。 */
export const APP_META_KEY_SPRINT_QUIZ_DRAFT = 'sprint_quiz_draft';

/** 写入草稿（upsert）；驱动或写入失败静默返回，绝不抛错打断答题。 */
export async function saveSprintQuizDraft(
  executor: SqliteTransactionExecutor,
  draft: SprintQuizDraft,
): Promise<void> {
  try {
    const serialized = serializeSprintQuizDraft(draft);
    if (serialized.length === 0) {
      // 空草稿无需落库：读取侧把空串 / 缺失一律当「无草稿」。
      return;
    }
    await writeAppMeta(executor, APP_META_KEY_SPRINT_QUIZ_DRAFT, serialized, Date.now());
  } catch {
    // 静默：草稿是尽力而为的兜底，绝不能影响答题主流程。
  }
}

/** 读取草稿；无草稿 / 空串 / 坏 JSON 一律返回 null。 */
export async function loadSprintQuizDraft(
  executor: SqliteTransactionExecutor,
): Promise<SprintQuizDraft | null> {
  try {
    const raw = await readAppMeta(executor, APP_META_KEY_SPRINT_QUIZ_DRAFT);
    return deserializeSprintQuizDraft(raw);
  } catch {
    return null;
  }
}

/** 清空草稿（交卷成功 / alreadySubmitted 时调用）；`app_meta` 无 delete API，写空串。 */
export async function clearSprintQuizDraft(
  executor: SqliteTransactionExecutor,
): Promise<void> {
  try {
    await writeAppMeta(executor, APP_META_KEY_SPRINT_QUIZ_DRAFT, '', Date.now());
  } catch {
    // 静默：清不掉也只是下次进来读到坏结构被过滤，不影响主流程。
  }
}
