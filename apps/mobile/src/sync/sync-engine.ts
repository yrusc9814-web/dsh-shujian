/**
 * 单飞解耦同步引擎（T-M4-B3 / VAN-251 / VAN-252）。
 *
 * 核心不变量：
 * 1. 进程内单飞锁：同一引擎并发 `syncNow()` 绝不并行跑两轮 Push/Pull；
 *    运行期间的后续请求合并为最多 1 次补跑，所有等待方共享最终结果；
 * 2. 任何时刻严禁 `DELETE sync_outbox` / `DELETE sync_acked_events`；
 *    Push ACK 与 Pull 入库复用 `ackSyncOutboxEvents` / `recordPulledSyncEvents`；
 * 3. Push 阶段绝不修改 `sync_cursor.last_server_seq`；
 * 4. 每一页 Pull 在单笔原子事务内完成「分流去重 → 记账 → 投影 → 推进游标」；
 * 5. 任何接口返回 401 时仅清 SecureStore Token、返回 unauthorized，
 *    绝不清空 / 删除任何 SQLite 学习表或账本表；
 * 6. Bootstrap 可断点续传：每页 ACK 立刻提交，第 2 页断网后下次无缝续传。
 */
import {
  SYNC_SCHEMA_VERSION,
  syncEventSchema,
  toShanghaiDate,
  toShanghaiWeekStart,
  type BootstrapCompleteRequest,
  type SyncEvent,
  type SyncPushAck,
  type SyncPushRequest,
} from '@glint/core';

import type { SecretKeyValueStore } from '../ai/ai-config-store';
import { ensureClientInstallId, readSyncCursor } from '../db/app-meta';
import type { SqliteDriver, SqliteTransactionExecutor } from '../db/driver';
import {
  ackSyncOutboxEvents,
  listPendingSyncOutbox,
  recordPulledSyncEvents,
  type PendingSyncOutboxEvent,
} from '../db/outbox';
import {
  clearClubSessionToken,
  readClubBootstrapState,
  readClubMemberProfile,
  readClubServerUrl,
  readClubSessionToken,
  writeClubBootstrapState,
  type ClubBootstrapState,
} from './club-config-store';
import { SyncHttpClient } from './http-client';
import { backfillBusinessFields, projectEventIntoLocal } from './pull-projector';

/** `SyncEngine` 配置。 */
export interface SyncEngineOptions {
  readonly driver: SqliteDriver;
  readonly secretStore: SecretKeyValueStore;
  /** 覆盖基础地址（缺省从 `app_meta.club_server_url` 读取）。 */
  readonly serverUrl?: string;
  /** 覆盖 Token（缺省从安全存储读取）。 */
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
  readonly requestTimeoutMs?: number;
  /** Push 每批条数（默认 100）。 */
  readonly batchSize?: number;
  /** Pull 每页条数（默认 200）。 */
  readonly pullLimit?: number;
  /** 覆盖 `Date.now()`（测试可注入）。 */
  readonly now?: () => number;
}

/** `syncNow()` 返回结构。 */
export interface SyncNowResult {
  readonly status: 'synced' | 'unauthorized' | 'offline' | 'not_configured';
  readonly errorCode?: string;
  readonly pushedEvents?: number;
  readonly pulledEvents?: number;
  readonly deferredEvents?: number;
  readonly sealed?: boolean;
  readonly ranFollowUp?: boolean;
}

interface SyncOutcome {
  readonly result: SyncNowResult;
  readonly unauthorized: boolean;
}

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_PULL_LIMIT = 200;

/**
 * 把一条本地书划线的 `shared_to_club` 归零（已是 0 时零写入）。
 *
 * 只翻共享位这一列：不改 `updated_at_ms`（避免把「同步兜底」伪装成用户编辑），
 * 不发任何事件，不触碰 `sync_outbox` / `sync_acked_events`。
 */
async function clearLocalBookHighlightShare(
  tx: SqliteTransactionExecutor,
  highlightId: unknown,
): Promise<void> {
  if (typeof highlightId !== 'string' || highlightId.trim().length === 0) {
    return;
  }
  await tx.run(
    'UPDATE highlights SET shared_to_club = 0 WHERE id = ? AND shared_to_club = 1',
    [highlightId],
  );
}

/**
 * 兜底归一：本地书（`books.pack_id IS NULL`）上残留的 `shared_to_club = 1` 一律归零。
 *
 * 覆盖「事件早已被确认、outbox 里不再有待推行」的历史脏数据——这类行不会再经过
 * `normalizePendingPayloads`，只能靠这条定向 UPDATE 修正。仍受 `member_id IS NULL`
 * 约束，绝不动书友的划线。
 */
async function normalizeLocalBookHighlightShares(driver: SqliteDriver): Promise<void> {
  await driver.withTransaction(async (tx) => {
    await tx.run(
      `UPDATE highlights
          SET shared_to_club = 0
        WHERE shared_to_club = 1
          AND member_id IS NULL
          AND book_id IN (SELECT id FROM books WHERE pack_id IS NULL)`,
    );
  });
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * 将出站事件归一为云端口径并写回 `sync_outbox.payload_json`：
 * - `payload.bookId` 若对应本地书存在非空 `pack_id` 且 `bookId !== pack_id`，
 *   归一为 `pack_id`（`highlight_upsert` 同步补齐 `packId`）；
 * - 本地书 `pack_id IS NULL`（纯本地导入）时，`highlight_upsert` 仍强制
 *   `sharedToClub = false`；`action_checkin` 不再强制，按用户选择的
 *   `sharedToClub` 原样上传（T-M5-UX2：已加入书院时打卡默认对书友可见）。
 *
 * 一致性红线（T-M5-UX1 / 高频-1）：`highlight_upsert` payload 被强制改成
 * `sharedToClub = false` 时，必须在同一笔事务里把对应 `highlights.shared_to_club`
 * 也归零。否则本地行停在 1、面板读本地行显示「已共享」，而云端收到的永远是
 * false——本地库 / 界面 / 实际同步值三者分叉。只改共享位，绝不动
 * `sync_outbox` / `sync_acked_events` 的行本身。
 */
async function normalizePendingPayloads(
  driver: SqliteDriver,
  events: readonly PendingSyncOutboxEvent[],
): Promise<Map<number, SyncEvent>> {
  const normalized = new Map<number, SyncEvent>();
  if (events.length === 0) {
    return normalized;
  }
  await driver.withTransaction(async (tx) => {
    for (const item of events) {
      let payload: unknown;
      try {
        payload = JSON.parse(JSON.stringify(item.payload));
      } catch {
        continue;
      }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        continue;
      }
      const record = payload as Record<string, unknown>;
      let changed = false;
      if (typeof record.bookId === 'string' && record.bookId.trim().length > 0) {
        const rawBookId = record.bookId;
        const book = await tx.getFirst<{
          readonly id: string;
          readonly pack_id: string | null;
        }>('SELECT id, pack_id FROM books WHERE id = ?', [rawBookId]);
        const resolvedPackId =
          book !== null && book.pack_id !== null && book.pack_id.trim().length > 0
            ? book.pack_id
            : null;
        if (book !== null && book.pack_id === null) {
          if (item.eventType === 'highlight_upsert') {
            if (record.sharedToClub !== false) {
              record.sharedToClub = false;
              changed = true;
            }
            await clearLocalBookHighlightShare(tx, record.highlightId);
          }
          // action_checkin：不再强制 false，保留用户选择（打卡默认值由写入端决定）。
        } else if (resolvedPackId !== null && rawBookId !== resolvedPackId) {
          record.bookId = resolvedPackId;
          if (item.eventType === 'highlight_upsert') {
            record.packId = resolvedPackId;
          }
          changed = true;
        }
      }
      const candidate = {
        clientEventId: item.clientEventId,
        schemaVersion: SYNC_SCHEMA_VERSION,
        localDate: item.localDate,
        historical: item.historical,
        type: item.eventType,
        payload: record,
      };
      const parsed = syncEventSchema.safeParse(candidate);
      if (!parsed.success) {
        continue;
      }
      if (changed) {
        await tx.run(
          'UPDATE sync_outbox SET payload_json = ? WHERE local_seq = ?',
          [JSON.stringify(parsed.data.payload), item.localSeq],
        );
      }
      normalized.set(item.localSeq, parsed.data);
    }
  });
  return normalized;
}

/**
 * 书院同步引擎。
 */
export class SyncEngine {
  private readonly driver: SqliteDriver;
  private readonly secretStore: SecretKeyValueStore;
  private readonly serverUrlOverride: string | undefined;
  private readonly tokenOverride: string | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly requestTimeoutMs: number | undefined;
  private readonly batchSize: number;
  private readonly pullLimit: number;
  private readonly now: () => number;

  private currentRun: Promise<SyncNowResult> | null = null;
  private queuedRun: Promise<SyncNowResult> | null = null;

  constructor(options: SyncEngineOptions) {
    this.driver = options.driver;
    this.secretStore = options.secretStore;
    this.serverUrlOverride = options.serverUrl;
    this.tokenOverride = options.token;
    this.fetchImpl = options.fetchImpl;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.batchSize = positiveInt(options.batchSize, DEFAULT_BATCH_SIZE);
    this.pullLimit = positiveInt(options.pullLimit, DEFAULT_PULL_LIMIT);
    this.now = options.now ?? Date.now;
  }

  /**
   * 触发一轮完整同步（Bootstrap → Push → Pull）。
   *
   * 并发调用时共享正在运行的那一轮；运行期间到来的调用合并为最多 1 次补跑，
   * 补跑结束后所有等待方拿到同一个最终结果。
   */
  syncNow(): Promise<SyncNowResult> {
    if (this.currentRun === null) {
      return this.startCurrentRun();
    }
    // 正在运行：后续请求合并为最多 1 次紧随其后的补跑，所有等待方共享结果。
    if (this.queuedRun === null) {
      const previous = this.currentRun;
      const queued = (async (): Promise<SyncNowResult> => {
        try {
          await previous;
        } catch {
          // 上一轮异常不影响补跑
        }
        if (this.currentRun !== null) {
          return this.currentRun;
        }
        return this.startCurrentRun();
      })();
      this.queuedRun = queued;
      void queued.finally(() => {
        if (this.queuedRun === queued) {
          this.queuedRun = null;
        }
      }).catch(() => undefined);
    }
    return this.queuedRun;
  }

  private startCurrentRun(): Promise<SyncNowResult> {
    const run = this.runOnce()
      .then((outcome) => outcome.result)
      .finally(() => {
        if (this.currentRun === run) {
          this.currentRun = null;
        }
      });
    this.currentRun = run;
    return run;
  }

  private async handleUnauthorized(): Promise<SyncOutcome> {
    try {
      await clearClubSessionToken(this.secretStore);
    } catch {
      // 清除 Token 失败也仍返回 unauthorized，不丢数据。
    }
    return {
      result: { status: 'unauthorized', errorCode: 'auth.session_ended' },
      unauthorized: true,
    };
  }

  private async runOnce(): Promise<SyncOutcome> {
    const serverUrl = await this.resolveServerUrl();
    const token = await this.resolveToken();
    if (serverUrl === null || token === null) {
      return {
        result: { status: 'not_configured' },
        unauthorized: false,
      };
    }
    const client = new SyncHttpClient({
      baseUrl: serverUrl,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.requestTimeoutMs === undefined ? {} : { timeoutMs: this.requestTimeoutMs }),
    });

    let pushedEvents = 0;
    let pulledEvents = 0;
    let deferredEvents = 0;
    let sealed = false;

    // 1. Bootstrap（历史事件分级 + 逐页 ACK + 封印）
    const bootstrap = await this.runBootstrap(client, token);
    if (bootstrap.kind === 'unauthorized') {
      return this.handleUnauthorized();
    }
    if (bootstrap.kind === 'error') {
      return {
        result: { status: 'offline', errorCode: bootstrap.errorCode },
        unauthorized: false,
      };
    }
    pushedEvents += bootstrap.pushedEvents;
    sealed = bootstrap.sealed;

    // 2. Push（与 Pull 事务解耦；绝不修改 sync_cursor）
    const push = await this.runPush(client, token);
    if (push.kind === 'unauthorized') {
      return this.handleUnauthorized();
    }
    if (push.kind === 'error') {
      return {
        result: { status: 'offline', errorCode: push.errorCode, pushedEvents, sealed },
        unauthorized: false,
      };
    }
    pushedEvents += push.pushedEvents;

    // 3. Pull（循环到 hasMore === false）
    const pull = await this.runPull(client, token);
    if (pull.kind === 'unauthorized') {
      return this.handleUnauthorized();
    }
    if (pull.kind === 'error') {
      return {
        result: {
          status: 'offline',
          errorCode: pull.errorCode,
          pushedEvents,
          pulledEvents,
          sealed,
        },
        unauthorized: false,
      };
    }
    pulledEvents += pull.pulledEvents;
    deferredEvents += pull.deferredEvents;

    return {
      result: {
        status: 'synced',
        pushedEvents,
        pulledEvents,
        deferredEvents,
        sealed,
      },
      unauthorized: false,
    };
  }

  private async resolveServerUrl(): Promise<string | null> {
    if (this.serverUrlOverride !== undefined) {
      const trimmed = this.serverUrlOverride.trim();
      return trimmed.length > 0 ? trimmed.replace(/\/+$/u, '') : null;
    }
    return readClubServerUrl(this.driver);
  }

  private async resolveToken(): Promise<string | null> {
    if (this.tokenOverride !== undefined) {
      const trimmed = this.tokenOverride.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return readClubSessionToken(this.secretStore);
  }

  /* ------------------------------------------------------------------ */
  /* Bootstrap                                                           */
  /* ------------------------------------------------------------------ */

  private async runBootstrap(
    client: SyncHttpClient,
    token: string,
  ): Promise<
    | { kind: 'ok'; pushedEvents: number; sealed: boolean }
    | { kind: 'unauthorized' }
    | { kind: 'error'; errorCode: string }
  > {
    const deviceId = await ensureClientInstallId(this.driver);
    const profile = await readClubMemberProfile(this.driver);
    const memberId = profile?.memberId ?? '';
    const storedState = await readClubBootstrapState(this.driver);
    const matchesCurrent =
      storedState !== null &&
      storedState.memberId === memberId &&
      (storedState.deviceId === null || storedState.deviceId === deviceId);
    let state: ClubBootstrapState = matchesCurrent
      ? storedState
      : {
          memberId,
          deviceId,
          cutoffLocalSeq: null,
          sealed: false,
          sealedAtMs: null,
        };
    if (state.sealed) {
      return { kind: 'ok', pushedEvents: 0, sealed: true };
    }

    // 1) 查询服务端封印状态
    const status = await client.bootstrapStatus(token, deviceId);
    if (!status.ok) {
      if (status.kind === 'unauthorized') {
        return { kind: 'unauthorized' };
      }
      return {
        kind: 'error',
        errorCode: status.kind === 'http' ? status.errorCode ?? 'sync.failed_retry' : status.kind,
      };
    }
    if (status.data.sealed) {
      const sealedAtMs = this.now();
      await this.driver.withTransaction(async (tx) => {
        await writeClubBootstrapState(
          tx,
          {
            memberId,
            deviceId,
            cutoffLocalSeq: state.cutoffLocalSeq ?? 0,
            sealed: true,
            sealedAtMs,
          },
          sealedAtMs,
        );
      });
      return { kind: 'ok', pushedEvents: 0, sealed: true };
    }

    // 2) 若本地尚未记录当前 (memberId, deviceId) 的 cutoffLocalSeq：快照并标记历史事件。
    //
    // T-M5-UX1-FIX-A-round2 / 高频-4：历史降级只针对「本周一（上海时区）之前」的
    // 历史日期事件；本周内（含今天）的本地记录保持 live，正常推送并计分 / 计学习天数。
    // - 上周及更早离线产生的事件（如 2026-12-12 上周六）→ `historical = 1`，不计分；
    // - 加入书院前本周内（如 2026-12-16 当天）已有的打卡 / 答题 / 划线 → 保持 live，
    //   否则加入后本机连续天数与周积分会从 1 天 / 5 分倒退成 0 天 / 0 分。
    if (state.cutoffLocalSeq === null) {
      const weekStartLocalDate = toShanghaiWeekStart(toShanghaiDate(this.now()));
      const snapshot = await this.driver.withTransaction(async (tx) => {
        const maxRow = await tx.getFirst<{ readonly max_seq: number | null }>(
          `SELECT MAX(local_seq) AS max_seq FROM sync_outbox
            WHERE origin = 'local' AND delivery_state = 'pending'`,
        );
        const rawMax = maxRow?.max_seq ?? 0;
        const cutoffLocalSeq =
          typeof rawMax === 'number' && Number.isSafeInteger(rawMax) && rawMax > 0 ? rawMax : 0;
        await tx.run(
          `UPDATE sync_outbox SET historical = 1
            WHERE origin = 'local' AND delivery_state = 'pending' AND local_seq <= ?
              AND local_date < ?`,
          [cutoffLocalSeq, weekStartLocalDate],
        );
        // 历史事件中与业务表对应的行同步置 historical = 1。
        await tx.run(
          `UPDATE quiz_attempts SET historical = 1
            WHERE client_event_id IN (
              SELECT client_event_id FROM sync_outbox
               WHERE origin = 'local' AND delivery_state = 'pending'
                 AND local_seq <= ? AND historical = 1
            )`,
          [cutoffLocalSeq],
        );
        await tx.run(
          `UPDATE review_controls SET historical = 1
            WHERE client_event_id IN (
              SELECT client_event_id FROM sync_outbox
               WHERE origin = 'local' AND delivery_state = 'pending'
                 AND local_seq <= ? AND historical = 1
            )`,
          [cutoffLocalSeq],
        );
        await tx.run(
          `UPDATE action_checkins SET historical = 1
            WHERE client_event_id IN (
              SELECT client_event_id FROM sync_outbox
               WHERE origin = 'local' AND delivery_state = 'pending'
                 AND local_seq <= ? AND historical = 1
            )`,
          [cutoffLocalSeq],
        );
        await tx.run(
          `UPDATE roleplay_summaries SET historical = 1
            WHERE client_event_id IN (
              SELECT client_event_id FROM sync_outbox
               WHERE origin = 'local' AND delivery_state = 'pending'
                 AND local_seq <= ? AND historical = 1
            )`,
          [cutoffLocalSeq],
        );
        const nextState: ClubBootstrapState = {
          memberId,
          deviceId,
          cutoffLocalSeq,
          sealed: false,
          sealedAtMs: null,
        };
        await writeClubBootstrapState(tx, nextState, this.now());
        return nextState;
      });
      state = snapshot;
    }
    const cutoffLocalSeq = state.cutoffLocalSeq ?? 0;

    // 3) 分页推送 local_seq <= cutoffLocalSeq 的待推历史事件
    let pushedEvents = 0;
    for (;;) {
      const pending = await listPendingSyncOutbox(this.driver, 1000);
      const historical = pending
        .filter((item) => item.historical && item.localSeq <= cutoffLocalSeq)
        .slice(0, this.batchSize);
      if (historical.length === 0) {
        break;
      }
      const pushed = await this.pushBatch(client, token, deviceId, historical);
      if (pushed.kind === 'unauthorized') {
        return { kind: 'unauthorized' };
      }
      if (pushed.kind === 'error') {
        return { kind: 'error', errorCode: pushed.errorCode };
      }
      if (pushed.pushedEvents === 0) {
        break;
      }
      pushedEvents += pushed.pushedEvents;
    }

    // 4) 历史事件清零后调用 bootstrap/complete
    const completeBody: BootstrapCompleteRequest = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      deviceId,
      completedAtMs: this.now(),
    };
    const complete = await client.bootstrapComplete(token, completeBody);
    if (!complete.ok) {
      if (complete.kind === 'unauthorized') {
        return { kind: 'unauthorized' };
      }
      return {
        kind: 'error',
        errorCode: complete.kind === 'http' ? complete.errorCode ?? 'sync.failed_retry' : complete.kind,
      };
    }
    const sealedAtMs = this.now();
    await this.driver.withTransaction(async (tx) => {
      await writeClubBootstrapState(
        tx,
        {
          memberId,
          deviceId,
          cutoffLocalSeq,
          sealed: true,
          sealedAtMs: complete.data.completedAtMs ?? sealedAtMs,
        },
        sealedAtMs,
      );
    });
    return { kind: 'ok', pushedEvents, sealed: true };
  }

  /* ------------------------------------------------------------------ */
  /* Push                                                                */
  /* ------------------------------------------------------------------ */

  private async runPush(
    client: SyncHttpClient,
    token: string,
  ): Promise<
    | { kind: 'ok'; pushedEvents: number }
    | { kind: 'unauthorized' }
    | { kind: 'error'; errorCode: string }
  > {
    const deviceId = await ensureClientInstallId(this.driver);
    let pushedEvents = 0;
    // 归一化前先清掉本地书残留的共享位：保证「本地库 = 即将上行 / 已上行的值」。
    await normalizeLocalBookHighlightShares(this.driver);
    for (;;) {
      const pending = await listPendingSyncOutbox(this.driver, 1000);
      const live = pending.filter((item) => !item.historical).slice(0, this.batchSize);
      if (live.length === 0) {
        break;
      }
      const pushed = await this.pushBatch(client, token, deviceId, live);
      if (pushed.kind === 'unauthorized') {
        return { kind: 'unauthorized' };
      }
      if (pushed.kind === 'error') {
        return { kind: 'error', errorCode: pushed.errorCode };
      }
      if (pushed.pushedEvents === 0) {
        break;
      }
      pushedEvents += pushed.pushedEvents;
    }
    return { kind: 'ok', pushedEvents };
  }

  /**
   * 推送一批事件并在独立事务内落 ACK + 回填业务表。
   */
  private async pushBatch(
    client: SyncHttpClient,
    token: string,
    deviceId: string,
    events: readonly PendingSyncOutboxEvent[],
  ): Promise<
    | { kind: 'ok'; pushedEvents: number }
    | { kind: 'unauthorized' }
    | { kind: 'error'; errorCode: string }
  > {
    if (events.length === 0) {
      return { kind: 'ok', pushedEvents: 0 };
    }
    const normalized = await normalizePendingPayloads(this.driver, events);
    const outgoing: SyncEvent[] = [];
    const eventByClientId = new Map<string, SyncEvent>();
    for (const item of events) {
      const resolved = normalized.get(item.localSeq);
      if (resolved === undefined) {
        continue;
      }
      outgoing.push(resolved);
      eventByClientId.set(resolved.clientEventId, resolved);
    }
    if (outgoing.length === 0) {
      return { kind: 'ok', pushedEvents: 0 };
    }
    const request: SyncPushRequest = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      deviceId,
      events: outgoing,
    };
    const response = await client.push(token, request);
    if (!response.ok) {
      if (response.kind === 'unauthorized') {
        return { kind: 'unauthorized' };
      }
      return {
        kind: 'error',
        errorCode: response.kind === 'http' ? response.errorCode ?? 'sync.failed_retry' : response.kind,
      };
    }
    const acks: SyncPushAck[] = response.data.acks;
    await this.driver.withTransaction(async (tx) => {
      await ackSyncOutboxEvents(
        tx,
        acks.map((ack) => ({
          clientEventId: ack.clientEventId,
          ackedSeq: ack.serverSeq,
          scoringDate: ack.scoringDate,
          receivedAtMs: ack.receivedAtMs,
        })),
      );
      for (const ack of acks) {
        const event = eventByClientId.get(ack.clientEventId);
        if (event === undefined) {
          continue;
        }
        await backfillBusinessFields(tx, event, ack.serverSeq, ack.scoringDate);
      }
    });
    return { kind: 'ok', pushedEvents: acks.length };
  }

  /* ------------------------------------------------------------------ */
  /* Pull                                                                */
  /* ------------------------------------------------------------------ */

  private async runPull(
    client: SyncHttpClient,
    token: string,
  ): Promise<
    | { kind: 'ok'; pulledEvents: number; deferredEvents: number }
    | { kind: 'unauthorized' }
    | { kind: 'error'; errorCode: string }
  > {
    let pulledEvents = 0;
    let deferredEvents = 0;
    for (;;) {
      const since = await readSyncCursor(this.driver);
      const response = await client.pull(token, since, this.pullLimit);
      if (!response.ok) {
        if (response.kind === 'unauthorized') {
          return { kind: 'unauthorized' };
        }
        return {
          kind: 'error',
          errorCode: response.kind === 'http' ? response.errorCode ?? 'sync.failed_retry' : response.kind,
        };
      }
      const page = response.data;
      if (page.events.length > 0) {
        const applied = await this.applyPullPage(page.events);
        pulledEvents += page.events.length;
        deferredEvents += applied.deferred;
      }
      if (!page.hasMore) {
        break;
      }
      if (page.events.length === 0) {
        break;
      }
    }
    return { kind: 'ok', pulledEvents, deferredEvents };
  }

  /**
   * 单笔原子事务处理一页 Pull：
   * 「先查本机状态分流 → recordPulledSyncEvents 记账 → 第 3 层投影 → 推进游标」。
   */
  private async applyPullPage(
    pullEvents: readonly {
      readonly serverSeq: number;
      readonly event: SyncEvent;
      readonly scoringDate: string;
      readonly receivedAtMs: number;
    }[],
  ): Promise<{ readonly deferred: number }> {
    const nowMs = this.now();
    return this.driver.withTransaction(async (tx) => {
      let deferred = 0;
      let maxServerSeq = 0;
      for (const record of pullEvents) {
        const event = record.event;
        const { clientEventId } = event;
        // 分流：在 recordPulledSyncEvents 之前先看本机状态。
        const outboxRow = await tx.getFirst<{
          readonly origin: string;
          readonly delivery_state: string;
        }>(
          'SELECT origin, delivery_state FROM sync_outbox WHERE client_event_id = ?',
          [clientEventId],
        );
        const ackedRow = await tx.getFirst<{ readonly client_event_id: string }>(
          'SELECT client_event_id FROM sync_acked_events WHERE client_event_id = ?',
          [clientEventId],
        );
        const layer1 =
          outboxRow !== null &&
          outboxRow.origin === 'local' &&
          outboxRow.delivery_state === 'pending';
        const layer2 =
          !layer1 &&
          (ackedRow !== null ||
            (outboxRow !== null && outboxRow.delivery_state !== 'pending'));

        await recordPulledSyncEvents(tx, [
          {
            event,
            serverSeq: record.serverSeq,
            scoringDate: record.scoringDate,
            receivedAtMs: record.receivedAtMs,
          },
        ]);

        if (layer1 || layer2) {
          // 第 1 / 2 层：仅回填业务表权威字段，跳过业务状态重放。
          await backfillBusinessFields(tx, event, record.serverSeq, record.scoringDate);
        } else {
          // 第 3 层：跨设备新事件投影。
          const outcome = await projectEventIntoLocal(tx, event, {
            serverSeq: record.serverSeq,
            scoringDate: record.scoringDate,
            receivedAtMs: record.receivedAtMs,
            nowMs,
          });
          if (outcome.status === 'deferred') {
            deferred += 1;
          }
        }
        if (record.serverSeq > maxServerSeq) {
          maxServerSeq = record.serverSeq;
        }
      }
      if (maxServerSeq > 0) {
        const cursorRow = await tx.getFirst<{ readonly last_server_seq: number }>(
          'SELECT last_server_seq FROM sync_cursor WHERE id = 1',
        );
        const currentSince = cursorRow?.last_server_seq ?? 0;
        const nextCursor = Math.max(currentSince, maxServerSeq);
        await tx.run(
          `INSERT INTO sync_cursor (id, last_server_seq, updated_at_ms) VALUES (1, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               last_server_seq = MAX(sync_cursor.last_server_seq, excluded.last_server_seq),
               updated_at_ms = excluded.updated_at_ms`,
          [nextCursor, nowMs],
        );
      }
      return { deferred };
    });
  }
}

/** 便捷构造。 */
export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  return new SyncEngine(options);
}
