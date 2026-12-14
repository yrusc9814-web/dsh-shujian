/**
 * 「业务落库 + `sync_outbox` 出站事件」原子封装（VAN-239 / M3.5-A）。
 *
 * 核心不变项：
 * - 入队同步事件与业务表写入发生在**同一个 SQLite 事务**内；
 * - `enqueueSyncEvent` 在入队前用 `@glint/core` 的 `syncEventSchema`
 *   做严格协议校验（非法 `localDate` / 未知字段 / 错误 type 一律拒绝），
 *   并立刻 `INSERT INTO sync_outbox` 拿到自增 `local_seq`；
 * - 业务表可以直接引用真实的 `local_seq` 与 `client_event_id` 写进去，
 *   保证离线记录与业务行一一对应；
 * - 任一步骤抛错（约束冲突 / 外部失败 / 协议校验失败 / 主动抛错）都会让
 *   整笔事务回滚：要么业务行与 outbox 同时落库，要么两者都是 0 新增。
 *
 * M3.5-A 新增的**持久事件账本**语义（SQLite Schema V2）：
 * - `origin`：`local`（本机产生）/ `remote`（跨设备拉取）；
 * - `delivery_state`：`pending`（待 Push）/ `acked`（已被服务端确认）/
 *   `pulled`（跨设备拉取入库）；
 * - 事件被确认后**绝不出队删除**：保留在 `sync_outbox` 里继续参与积分重放与
 *   「首次答对」永久去重（这是 V1 的隐式假设，V2 显式建模）；
 * - 投递计数只统计 `origin = 'local' AND delivery_state = 'pending'`；
 * - 远端拉取的事件以 `origin = 'remote', delivery_state = 'pulled'` 幂等入库，
 *   若同 id 已存在本机事件则只把其标记为 `acked`（绝不让远端副本覆盖本机载荷）。
 *
 * 平台无关：只用 `globalThis.crypto?.getRandomValues` 做 UUID 熵源，
 * 缺失时退化为本地混合种子伪随机（仅用于本机记录 id，不用于安全场景）。
 */
import { SYNC_SCHEMA_VERSION, syncEventSchema, type SyncEvent } from '@glint/core';

import type { SqliteDriver, SqliteTransactionExecutor } from './driver';

/** 对 union 逐个成员做 Omit（普通 `Omit` 会把判别字段抹掉）。 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** 协议里带默认值、业务层可省略的 payload 字段。 */
type DefaultedPayloadKey = 'sharedToClub' | 'selfRatedMastered';

/** payload 草稿：带默认值的字段可省略（`syncEventSchema.parse` 会补齐）。 */
type PayloadDraft<P> = P extends unknown
  ? Omit<P, DefaultedPayloadKey & keyof P> & Partial<Pick<P, DefaultedPayloadKey & keyof P>>
  : never;

/** 已成形的 payload 换成草稿态（对 union 逐个分发）。 */
type WithPayloadDraft<E> = E extends { readonly payload: infer P }
  ? Omit<E, 'payload'> & { readonly payload: PayloadDraft<P> }
  : never;

/**
 * 同步事件草稿：业务层只写业务字段。
 *
 * - `clientEventId` 省略时自动生成 UUID v4；
 * - `schemaVersion` 恒由本模块填 `SYNC_SCHEMA_VERSION`；
 * - `historical` 省略时默认为 `false`（真实发生事件，而非历史补录）；
 * - `sharedToClub` / `selfRatedMastered` 等带默认值的 payload 字段可省略。
 */
export type SyncEventDraft = DistributiveOmit<
  WithPayloadDraft<SyncEvent>,
  'clientEventId' | 'schemaVersion' | 'historical'
> & {
  readonly clientEventId?: string;
  readonly historical?: boolean;
};

/** 入队结果：业务表直接落库所需的真实 id 与自增序号。 */
export interface EnqueuedSyncEvent {
  /** 通过 `syncEventSchema.parse` 的完整协议事件（默认值已填）。 */
  readonly event: SyncEvent;
  /** SQLite 分配的 `sync_outbox.local_seq`（同一事务内单调递增）。 */
  readonly localSeq: number;
}

/** 原子写上下文：回调里唯一合法的 SQL 入口。 */
export interface AtomicSyncWriteContext {
  /** 本事务唯一合法的 SQL 入口（驱动层强制）。 */
  readonly tx: SqliteTransactionExecutor;
  /** 入队一条同步事件并拿到真实 `local_seq` / `client_event_id`。 */
  enqueueSyncEvent(draft: SyncEventDraft): Promise<EnqueuedSyncEvent>;
  /** 本笔事务统一使用的毫秒时间戳（测试可注入固定值）。 */
  readonly nowMs: number;
}

/** `executeAtomicSyncWrite` 可选参数。 */
export interface AtomicSyncWriteOptions {
  /** 覆盖 `Date.now()`：同笔事务内所有 `created_at_ms` 使用同一值。 */
  readonly nowMs?: number;
}

/** SQLite 行 → `lastInsertRowId` 取值（node:sqlite 可能返回 bigint）。 */
function toSafeInteger(value: unknown, label: string): number {
  const numeric = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(numeric)) {
    throw new Error(`${label} 不是安全整数：${String(value)}`);
  }
  return numeric;
}

/** 判断入参是完整驱动（可用 `withTransaction` 开顶层事务）还是事务执行器。 */
function isDriver(value: SqliteDriver | SqliteTransactionExecutor): value is SqliteDriver {
  return 'withTransaction' in value;
}

/**
 * 在事务中执行「业务写入 + outbox 入队」。
 *
 * @param driverOrTx 完整驱动 → 开启新的顶层事务（排进 FIFO 队列）；
 *                   事务执行器 → 自动用 `withSavepoint` 包一层局部作用域，
 *                   调用方回滚时连同本笔一起撤销。
 *
 * @example
 * await executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
 *   const { event, localSeq } = await enqueueSyncEvent({
 *     type: 'quiz_attempt',
 *     localDate: '2026-12-13',
 *     payload: { bookId, questionId, questionType, status, isCorrect, aiScore, selfRatedMastered },
 *   });
 *   await tx.run(
 *     'INSERT INTO quiz_attempts (client_event_id, local_seq, ...) VALUES (?, ?, ...)',
 *     [event.clientEventId, localSeq, ...],
 *   );
 * });
 */
export async function executeAtomicSyncWrite<T>(
  driverOrTx: SqliteDriver | SqliteTransactionExecutor,
  work: (context: AtomicSyncWriteContext) => Promise<T>,
  options: AtomicSyncWriteOptions = {},
): Promise<T> {
  const runInScope = async (tx: SqliteTransactionExecutor): Promise<T> => {
    const nowMs = options.nowMs ?? Date.now();
    const enqueue = async (draft: SyncEventDraft): Promise<EnqueuedSyncEvent> => {
      const clientEventId = draft.clientEventId?.trim() || generateUuidV4();
      const candidate = {
        ...draft,
        clientEventId,
        schemaVersion: SYNC_SCHEMA_VERSION,
        historical: draft.historical ?? false,
      };
      // 严格协议校验：失败即抛错 → 外层回滚，业务行与 outbox 一起撤销。
      const event = syncEventSchema.parse(candidate);
      const result = await tx.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms, origin, delivery_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 'pending')`,
        [
          event.clientEventId,
          event.type,
          event.schemaVersion,
          event.localDate,
          event.historical ? 1 : 0,
          JSON.stringify(event.payload),
          nowMs,
        ],
      );
      const localSeq = toSafeInteger(result.lastInsertRowId, 'sync_outbox.local_seq');
      if (localSeq < 1) {
        throw new Error(`sync_outbox.local_seq 非正数：${String(result.lastInsertRowId)}`);
      }
      return { event, localSeq };
    };

    return work({ tx, enqueueSyncEvent: enqueue, nowMs });
  };

  if (isDriver(driverOrTx)) {
    return driverOrTx.withTransaction(runInScope);
  }
  return driverOrTx.withSavepoint(runInScope);
}

/* ------------------------------------------------------------------ */
/* 持久事件账本原语（Schema V2）                                        */
/* ------------------------------------------------------------------ */

/** 待 Push 的本地事件（账本视图）。 */
export interface PendingSyncOutboxEvent {
  readonly localSeq: number;
  readonly clientEventId: string;
  readonly eventType: string;
  readonly localDate: string;
  readonly historical: boolean;
  readonly payload: unknown;
  readonly createdAtMs: number;
}

/** 一条 Push 回执（服务端权威归日 + 收到时间）。 */
export interface SyncOutboxAck {
  readonly clientEventId: string;
  readonly ackedSeq: number;
  readonly scoringDate: string;
  readonly receivedAtMs: number;
}

/** 一条从云端拉回的远端事件。 */
export interface PulledSyncEventRecord {
  readonly event: SyncEvent;
  readonly serverSeq: number;
  readonly scoringDate: string;
  readonly receivedAtMs: number;
}

/** 待 Push 事件计数：只算本机产生且尚未被服务端确认的事件。 */
export async function countPendingSyncOutbox(
  driver: SqliteDriver | SqliteTransactionExecutor,
): Promise<number> {
  const row = await driver.getFirst<{ readonly value: number }>(
    `SELECT COUNT(*) AS value FROM sync_outbox
      WHERE origin = 'local' AND delivery_state = 'pending'`,
  );
  const value = typeof row?.value === 'number' ? row.value : Number(row?.value ?? 0);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** `listPendingSyncOutbox` 选项（M3.5-C / R-M10）。 */
export interface ListPendingSyncOutboxOptions {
  /** 本批最多返回多少条合法事件（默认 200，上限 1000）。 */
  readonly limit?: number;
  /** 从该 `local_seq` 之后开始扫描（默认 0 = 从头）。 */
  readonly afterLocalSeq?: number;
}

/**
 * 按 `local_seq ASC` 读取待 Push 事件（供 Push 分批上传）。
 *
 * 安全语义（M3.5-C / R-M10）：
 * - `schema_version` 一律读真实列（与 `today-store` 完全同口径），绝不硬编码覆盖；
 * - 队首即便有坏 JSON / 协议不合法的行，也只跳过该行，并**继续向后扫描**，
 *   直到凑够 `safeLimit` 条合法事件或扫描到底 —— 单条坏行绝不把后面的正常
 *   待同步事件堵死。
 */
export async function listPendingSyncOutbox(
  driver: SqliteDriver | SqliteTransactionExecutor,
  limitOrOptions: number | ListPendingSyncOutboxOptions = 200,
): Promise<PendingSyncOutboxEvent[]> {
  const options = typeof limitOrOptions === 'number' ? { limit: limitOrOptions } : limitOrOptions;
  const rawLimit = options.limit ?? 200;
  const safeLimit =
    Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 200;
  const rawAfter = options.afterLocalSeq ?? 0;
  let cursor = Number.isSafeInteger(rawAfter) && rawAfter > 0 ? rawAfter : 0;
  const events: PendingSyncOutboxEvent[] = [];
  // 逐批向后扫描：每批最多 safeLimit 行；跳过坏行后仍不足时继续推进游标。
  for (;;) {
    const rows = await driver.getAll<{
      readonly local_seq: number;
      readonly client_event_id: string;
      readonly event_type: string;
      readonly schema_version: number;
      readonly local_date: string;
      readonly historical: number;
      readonly payload_json: string;
      readonly created_at_ms: number;
    }>(
      `SELECT local_seq, client_event_id, event_type, schema_version, local_date,
              historical, payload_json, created_at_ms
         FROM sync_outbox
        WHERE origin = 'local' AND delivery_state = 'pending' AND local_seq > ?
        ORDER BY local_seq ASC
        LIMIT ?`,
      [cursor, safeLimit],
    );
    if (rows.length === 0) {
      break;
    }
    for (const row of rows) {
      // 坏 JSON 只跳过该行，绝不阻断整批 Push。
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
      events.push({
        localSeq: row.local_seq,
        clientEventId: row.client_event_id,
        eventType: row.event_type,
        localDate: row.local_date,
        historical: row.historical === 1,
        payload: parsed.data.payload,
        createdAtMs: row.created_at_ms,
      });
      if (events.length >= safeLimit) {
        return events;
      }
    }
    if (rows.length < safeLimit) {
      break;
    }
    const last = rows[rows.length - 1];
    if (last === undefined || last.local_seq <= cursor) {
      // 防御：游标不前进则结束，绝不死循环。
      break;
    }
    cursor = last.local_seq;
  }
  return events;
}

/**
 * 记录 Push 回执（单事务）。
 *
 * - **只处理账本里真实存在的本机事件**：未知 / 非本机（远端拉取）的
 *   `clientEventId` 一律跳过，绝不让一份错配回执污染积分归属账本；
 * - upsert `sync_acked_events`（保留服务端权威 `scoringDate` / `receivedAtMs`）；
 * - 重复回执也直接覆盖为最新一次权威值（服务端 `acked_seq` 单调，重复回执
 *   语义上等价，保留最新即可）；
 * - 把 `sync_outbox.delivery_state` 更新为 `'acked'`，**事件本体保留在账本里**
 *   继续参与积分重放与「首次答对」永久去重，绝不因 Push 出队而丢失历史分数。
 *
 * 空数组直接返回 0（不开启事务）。
 */
export async function ackSyncOutboxEvents(
  driver: SqliteDriver | SqliteTransactionExecutor,
  acks: readonly SyncOutboxAck[],
): Promise<number> {
  if (acks.length === 0) {
    return 0;
  }
  const run = async (tx: SqliteTransactionExecutor): Promise<number> => {
    let applied = 0;
    for (const ack of acks) {
      const clientEventId = ack.clientEventId.trim();
      if (clientEventId.length === 0) {
        continue;
      }
      const ackedSeq = toSafeInteger(ack.ackedSeq, 'sync_acked_events.acked_seq');
      const receivedAtMs = toSafeInteger(ack.receivedAtMs, 'sync_acked_events.received_at_ms');
      // 回执必须能对应一条真实的**本机**事件；`origin = 'remote'` 的拉取事件
      // 已经在 `recordPulledSyncEvents` 里写过 ack，不再接受外部回执改写。
      const known = await tx.getFirst<{ readonly client_event_id: string }>(
        `SELECT client_event_id FROM sync_outbox
          WHERE client_event_id = ? AND origin = 'local'`,
        [clientEventId],
      );
      if (known === null) {
        continue;
      }
      await tx.run(
        `INSERT INTO sync_acked_events (client_event_id, acked_seq, scoring_date, received_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(client_event_id) DO UPDATE SET
           acked_seq = excluded.acked_seq,
           scoring_date = excluded.scoring_date,
           received_at_ms = excluded.received_at_ms`,
        [clientEventId, ackedSeq, ack.scoringDate, receivedAtMs],
      );
      const updated = await tx.run(
        `UPDATE sync_outbox SET delivery_state = 'acked'
          WHERE client_event_id = ?`,
        [clientEventId],
      );
      applied += updated.changes;
    }
    return applied;
  };
  if (isDriver(driver)) {
    return driver.withTransaction(run);
  }
  return driver.withSavepoint(run);
}

/**
 * 记录一次 Pull 拉回的远端事件（单事务、幂等）。
 *
 * - 每条先经 `syncEventSchema.parse` 校验，非法事件整批拒绝（协议契约不猜）；
 * - 以 `origin = 'remote', delivery_state = 'pulled'` 幂等写入 `sync_outbox`；
 * - 若该 `client_event_id` 已是本机事件，仅把本机事件的投递状态标记为
 *   `'acked'`（服务端已见过），**绝不覆盖本机载荷**；
 * - 同时 upsert `sync_acked_events`，让远端事件的积分归属日与首答去重
 *   与 Push 回执走同一条口径。
 */
export async function recordPulledSyncEvents(
  driver: SqliteDriver | SqliteTransactionExecutor,
  records: readonly PulledSyncEventRecord[],
): Promise<number> {
  if (records.length === 0) {
    return 0;
  }
  // 先做全量协议校验，避免事务里做到一半才发现坏数据。
  const validated = records.map((record) => {
    const event = syncEventSchema.parse(record.event);
    const serverSeq = toSafeInteger(record.serverSeq, 'sync_pull_event.serverSeq');
    if (serverSeq < 1) {
      throw new Error(`sync_pull_event.serverSeq 非正数：${String(record.serverSeq)}`);
    }
    const receivedAtMs = toSafeInteger(record.receivedAtMs, 'sync_pull_event.receivedAtMs');
    if (receivedAtMs < 0) {
      throw new Error(`sync_pull_event.receivedAtMs 为负数：${String(record.receivedAtMs)}`);
    }
    return { event, serverSeq, receivedAtMs, scoringDate: record.scoringDate };
  });

  const run = async (tx: SqliteTransactionExecutor): Promise<number> => {
    for (const record of validated) {
      const { event } = record;
      await tx.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical,
            payload_json, created_at_ms, origin, delivery_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'remote', 'pulled')
         ON CONFLICT(client_event_id) DO UPDATE SET
           delivery_state = CASE
             WHEN sync_outbox.origin = 'local' THEN 'acked'
             ELSE 'pulled'
           END`,
        [
          event.clientEventId,
          event.type,
          event.schemaVersion,
          event.localDate,
          event.historical ? 1 : 0,
          JSON.stringify(event.payload),
          record.receivedAtMs,
        ],
      );
      await tx.run(
        `INSERT INTO sync_acked_events (client_event_id, acked_seq, scoring_date, received_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(client_event_id) DO UPDATE SET
           acked_seq = excluded.acked_seq,
           scoring_date = excluded.scoring_date,
           received_at_ms = excluded.received_at_ms`,
        [event.clientEventId, record.serverSeq, record.scoringDate, record.receivedAtMs],
      );
    }
    return validated.length;
  };
  if (isDriver(driver)) {
    return driver.withTransaction(run);
  }
  return driver.withSavepoint(run);
}

/**
 * 生成 RFC 4122 v4 UUID（36 字符小写）。
 *
 * 优先 `globalThis.crypto.getRandomValues`；不可用时退化为本地混合种子
 * 伪随机（时间 + 计数器 + Math.random），仅保证唯一性量级，不用于安全场景。
 * 不依赖任何原生包，可在 Hermes 与 Node 同构运行。
 */
export function generateUuidV4(): string {
  const bytes = new Uint8Array(16);
  fillRandomBytes(bytes);
  // RFC 4122：版本位 4、变体位 10xx。
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 检测可用的 CSPRNG；不可用返回 null。 */
function resolveRandomSource(): ((bytes: Uint8Array) => void) | null {
  const crypto = (globalThis as {
    crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array };
  }).crypto;
  const getRandomValues = crypto?.getRandomValues;
  if (typeof getRandomValues !== 'function') {
    return null;
  }
  return (bytes: Uint8Array): void => {
    getRandomValues.call(crypto, bytes);
  };
}

let fallbackSeed = 0x9e3779b9;
let fallbackCounter = 0;

/** 填充 16 字节随机值；无 CSPRNG 时使用 xorshift32 回退实现。 */
function fillRandomBytes(bytes: Uint8Array): void {
  const source = resolveRandomSource();
  if (source !== null) {
    source(bytes);
    return;
  }
  fallbackCounter = (fallbackCounter + 1) >>> 0;
  fallbackSeed ^= (Date.now() & 0xffffffff) >>> 0;
  fallbackSeed ^= (Math.floor(Math.random() * 0x100000000) >>> 0) + fallbackCounter;
  for (let i = 0; i < bytes.length; i += 1) {
    let x = fallbackSeed;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    fallbackSeed = x;
    bytes[i] = x & 0xff;
  }
}
