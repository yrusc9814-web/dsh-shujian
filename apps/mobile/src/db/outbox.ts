/**
 * 「业务落库 + `sync_outbox` 出队」单事务原子封装（VAN-239）。
 *
 * 核心不变量：
 * - 入队同步事件与业务表写入发生在**同一个 SQLite 事务**内；
 * - `enqueueSyncEvent` 在入队当下就用 `@glint/core` 的 `syncEventSchema`
 *   做严格协议校验（非法 `localDate` / 未知字段 / 错误 type 一律拒绝），
 *   并立刻 `INSERT INTO sync_outbox` 拿到自增 `local_seq`；
 * - 业务表可以直接把真实的 `local_seq` 与 `client_event_id` 写进去，
 *   保证离线事件与业务行一一对应；
 * - 任一步抛错（约束冲突 / 外键失败 / 协议校验失败 / 主动抛错）都会让
 *   整笔事务回滚：要么业务行与 outbox 同时落盘，要么两边都是 0 新增。
 *
 * 平台无关：只用 `globalThis.crypto?.getRandomValues` 做 UUID 随机源，
 * 缺失时退化为本地混合种子伪随机（只用于本机事件 id，不用于安全场景）。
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

/** 把成员的 payload 换成草稿形状（对 union 逐个分发）。 */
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
  /** 通过 `syncEventSchema.parse` 的完整协议事件（默认值已填充）。 */
  readonly event: SyncEvent;
  /** SQLite 分配的自增 `sync_outbox.local_seq`（同一事务内单调递增）。 */
  readonly localSeq: number;
}

/** 原子写事务回调上下文。 */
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

/**
 * 在单笔事务中执行「业务写入 + outbox 入队」。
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
  driver: SqliteDriver,
  work: (context: AtomicSyncWriteContext) => Promise<T>,
  options: AtomicSyncWriteOptions = {},
): Promise<T> {
  return driver.withTransaction(async (tx) => {
    const nowMs = options.nowMs ?? Date.now();
    const enqueue = async (draft: SyncEventDraft): Promise<EnqueuedSyncEvent> => {
      const clientEventId = draft.clientEventId?.trim() || generateUuidV4();
      const candidate = {
        ...draft,
        clientEventId,
        schemaVersion: SYNC_SCHEMA_VERSION,
        historical: draft.historical ?? false,
      };
      // 严格协议校验：失败即抛错 → 外层 ROLLBACK，业务行与 outbox 一起回滚。
      const event = syncEventSchema.parse(candidate);
      const result = await tx.run(
        `INSERT INTO sync_outbox
           (client_event_id, event_type, schema_version, local_date, historical, payload_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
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
  });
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

/** 填充 16 字节随机值；无 CSPRNG 时使用 xorshift32 混合种子。 */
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
