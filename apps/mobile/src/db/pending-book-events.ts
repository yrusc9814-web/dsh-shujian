/**
 * 出站事件按书归一（T-VAN-318 / AC3 / D03 / D04）。
 *
 * 从 `sync-engine.normalizePendingPayloads` 抽出的单书归一原语：
 * 把某本书待推 `sync_outbox` 行里残留的本地 bookId 归一为 `pack_id`（保留事件元数据语义），
 * 供「移除本机书籍内容」在同一笔原子事务里清理 bookId → packId 归一路径使用。
 *
 * 语义红线（与 sync-engine 原实现同口径）：
 * - 只处理 `origin = 'local' AND delivery_state = 'pending'` 的行，事件元数据
 *   （`client_event_id` / `local_date` / `historical` / `created_at_ms`）绝不改动；
 * - 书包书（`pack_id` 非空）路径：payload `bookId !== pack_id` 时归一为 `packId`，
 *   `highlight_upsert` 同步补齐 `packId`；共享位照原样保留（书包书允许共享）；
 * - 纯本地书（`pack_id IS NULL`）的 `sharedToClub` 归零防线仍在 sync-engine 的
 *   `normalizePendingPayloads`（含 `clearLocalBookHighlightShare`）与源头写入端；
 * - 归一后的完整事件再经 `syncEventSchema` 严格校验：不合法的行只跳过该行，
 *   绝不让坏行阻塞其余归一；
 * - 只更新 `sync_outbox.payload_json`，绝不修改行数与元数据列；
 * - 本文件不套事务：调用方（`executeAtomicSyncWrite` / `withTransaction`）已持有事务。
 */
import { SYNC_SCHEMA_VERSION, syncEventSchema } from '@glint/core';

import type { SqliteTransactionExecutor } from './driver';

/** 归一目标：本地书 id + 该书已绑定的书包 id。 */
export interface NormalizePendingOutboxEventsForBookInput {
  readonly bookId: string;
  readonly packId: string;
}

/** 归一结果统计。 */
export interface NormalizePendingOutboxEventsForBookResult {
  /** 归一（payload 已改写）的行数。 */
  readonly normalized: number;
  /** 坏 JSON / 协议校验失败被跳过的行数。 */
  readonly skipped: number;
}

function parsePayload(payloadJson: string): Record<string, unknown> | null {
  try {
    const payload: unknown = JSON.parse(payloadJson);
    if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
      return payload as Record<string, unknown>;
    }
  } catch {
    // 坏 JSON 走 skipped 统计。
  }
  return null;
}

/** 按同步协议把本地书籍标识归一到书包。 */
export function normalizeBookEventPayload(
  payload: Record<string, unknown>,
  eventType: string,
  packId: string,
): void {
  payload.bookId = packId;
  if (eventType === 'highlight_upsert') {
    payload.packId = packId;
  }
}

/**
 * 把某本书待推 outbox 事件里的本地 bookId 归一为 packId（不套事务）。
 *
 * 逐行处理 `origin = 'local' AND delivery_state = 'pending'` 的事件：
 * - 事件类型不限（`highlight_upsert` / `action_checkin` / 阅读进度等都覆盖）；
 * - payload `bookId === bookId` 时归一为 `packId`；`highlight_upsert` 同步补齐 `packId`；
 * - 归一后的事件按 `syncEventSchema` 严格校验，失败只跳过该行；
 * - 仅更新 `payload_json`，行数与事件元数据（`client_event_id` / `local_date` /
 *   `historical` / `created_at_ms`）原样保留。
 */
export async function normalizePendingOutboxEventsForBook(
  tx: SqliteTransactionExecutor,
  input: NormalizePendingOutboxEventsForBookInput,
): Promise<NormalizePendingOutboxEventsForBookResult> {
  const bookId = input.bookId.trim();
  const packId = input.packId.trim();
  let normalized = 0;
  let skipped = 0;
  if (bookId.length === 0 || packId.length === 0 || bookId === packId) {
    return { normalized, skipped };
  }
  const rows = await tx.getAll<{
    readonly local_seq: number;
    readonly client_event_id: string;
    readonly event_type: string;
    readonly local_date: string;
    readonly historical: number;
    readonly payload_json: string;
  }>(
    `SELECT local_seq, client_event_id, event_type, local_date, historical, payload_json
       FROM sync_outbox
      WHERE origin = 'local' AND delivery_state = 'pending'`,
  );
  for (const row of rows) {
    const payload = parsePayload(row.payload_json);
    if (payload === null) {
      skipped += 1;
      continue;
    }
    if (payload.bookId !== bookId) {
      continue;
    }
    normalizeBookEventPayload(payload, row.event_type, packId);
    const parsed = syncEventSchema.safeParse({
      clientEventId: row.client_event_id,
      schemaVersion: SYNC_SCHEMA_VERSION,
      localDate: row.local_date,
      historical: row.historical === 1,
      type: row.event_type,
      payload,
    });
    if (!parsed.success) {
      skipped += 1;
      continue;
    }
    await tx.run('UPDATE sync_outbox SET payload_json = ? WHERE local_seq = ?', [
      JSON.stringify(parsed.data.payload),
      row.local_seq,
    ]);
    normalized += 1;
  }
  return { normalized, skipped };
}
