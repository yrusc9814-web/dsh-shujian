/**
 * 同步引擎测试辅助：内存安全存储 + 可注入故障的假云端（实现同步协议）。
 */
import {
  clampScoringDate,
  syncEventSchema,
  SYNC_SCHEMA_VERSION,
  type SyncEvent,
} from '@glint/core';

import type { SecretKeyValueStore } from '../../ai/ai-config-store';

/** 内存版 `SecretKeyValueStore`（测试专用）。 */
export class MemorySecretStore implements SecretKeyValueStore {
  readonly map = new Map<string, string>();
  failReads = false;
  failWrites = false;
  failDeletes = false;
  readCount = 0;
  writeCount = 0;
  deleteCount = 0;

  async getSecret(key: string): Promise<string | null> {
    this.readCount += 1;
    if (this.failReads) {
      throw new Error('Keystore 不可用');
    }
    return this.map.get(key) ?? null;
  }

  async setSecret(key: string, value: string): Promise<void> {
    this.writeCount += 1;
    if (this.failWrites) {
      throw new Error('Keystore 写入失败');
    }
    this.map.set(key, value);
  }

  async deleteSecret(key: string): Promise<void> {
    this.deleteCount += 1;
    if (this.failDeletes) {
      throw new Error('Keystore 删除失败');
    }
    this.map.delete(key);
  }
}

export interface FakeStoredEvent {
  readonly serverSeq: number;
  readonly clientEventId: string;
  readonly event: SyncEvent;
  readonly scoringDate: string;
  readonly receivedAtMs: number;
  readonly deviceId: string;
}

export interface FakeCloudFaults {
  failPushOnCall: number | null;
  failPullOnCall: number | null;
  dropAckFor: Set<string>;
  rejectUnauthorized: boolean;
  delayMs: number;
}

/** 模拟云端同步 API（/sync/push、/sync/pull、/sync/bootstrap/*）。 */
export class FakeCloud {
  readonly token: string;
  now: () => number;
  readonly events: FakeStoredEvent[] = [];
  readonly seals = new Map<string, { completedAtMs: number; sealedAtMs: number }>();
  readonly requestLog: string[] = [];
  readonly faults: FakeCloudFaults = {
    failPushOnCall: null,
    failPullOnCall: null,
    dropAckFor: new Set<string>(),
    rejectUnauthorized: false,
    delayMs: 0,
  };
  pushCalls = 0;
  pullCalls = 0;
  statusCalls = 0;
  completeCalls = 0;
  inFlight = 0;
  maxInFlight = 0;
  private nextSeq = 1;

  constructor(token: string, now: () => number = Date.now) {
    this.token = token;
    this.now = now;
  }

  resetFaults(): void {
    this.faults.failPushOnCall = null;
    this.faults.failPullOnCall = null;
    this.faults.dropAckFor.clear();
    this.faults.rejectUnauthorized = false;
    this.faults.delayMs = 0;
  }

  /** 直接向云端注入一条已存事件（模拟另一台设备已推送）。 */
  seedEvent(event: SyncEvent, deviceId = 'seed-device'): FakeStoredEvent {
    const existing = this.events.find((item) => item.clientEventId === event.clientEventId);
    if (existing !== undefined) {
      return existing;
    }
    const receivedAtMs = this.now();
    const stored: FakeStoredEvent = {
      serverSeq: this.nextSeq,
      clientEventId: event.clientEventId,
      event,
      scoringDate: clampScoringDate(event.localDate, receivedAtMs),
      receivedAtMs,
      deviceId,
    };
    this.nextSeq += 1;
    this.events.push(stored);
    return stored;
  }

  seedSeal(deviceId: string, completedAtMs = this.now()): void {
    this.seals.set(deviceId, { completedAtMs, sealedAtMs: completedAtMs });
  }

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  private async maybeDelay(): Promise<void> {
    this.inFlight += 1;
    if (this.inFlight > this.maxInFlight) {
      this.maxInFlight = this.inFlight;
    }
    try {
      if (this.faults.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.faults.delayMs));
      }
    } finally {
      this.inFlight -= 1;
    }
  }

  readonly fetchImpl: typeof fetch = async (input, init) => {
    await this.maybeDelay();
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    this.requestLog.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? headers.authorization ?? '';
    const providedToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (this.faults.rejectUnauthorized || providedToken !== this.token) {
      return this.json(401, { ok: false, errorCode: 'auth.session_ended', message: '登录已失效' });
    }
    if (url.pathname === '/api/v1/sync/push' && init?.method === 'POST') {
      this.pushCalls += 1;
      if (this.faults.failPushOnCall === this.pushCalls) {
        throw new TypeError('网络中断（push）');
      }
      const body = JSON.parse(String(init.body ?? '{}')) as {
        schemaVersion: number;
        deviceId: string;
        events: unknown[];
      };
      const parsedEvents: SyncEvent[] = [];
      for (const raw of body.events) {
        const parsed = syncEventSchema.safeParse(raw);
        if (!parsed.success) {
          return this.json(400, { ok: false, errorCode: 'sync.failed_retry', message: '非法事件' });
        }
        parsedEvents.push(parsed.data);
      }
      const seal = this.seals.get(body.deviceId);
      if (seal !== undefined) {
        const knownHistoricalIds = new Set(
          this.events.filter((row) => row.event.historical).map((row) => row.clientEventId),
        );
        const hasNewHistorical = parsedEvents.some(
          (event) => event.historical && !knownHistoricalIds.has(event.clientEventId),
        );
        if (hasNewHistorical) {
          return this.json(409, {
            ok: false,
            errorCode: 'sync.migration_interrupted',
            message: '该设备的历史补录已完成封印，不可重复提交新的历史补录事件。',
          });
        }
      }
      const receivedAtMs = this.now();
      const acks: Array<{
        clientEventId: string;
        serverSeq: number;
        scoringDate: string;
        receivedAtMs: number;
      }> = [];
      for (const event of parsedEvents) {
        const stored = this.seedEvent(event, body.deviceId);
        stored.receivedAtMs === receivedAtMs;
        if (!this.faults.dropAckFor.has(event.clientEventId)) {
          acks.push({
            clientEventId: event.clientEventId,
            serverSeq: stored.serverSeq,
            scoringDate: stored.scoringDate,
            receivedAtMs: stored.receivedAtMs,
          });
        }
      }
      const latestServerSeq = this.events.reduce((max, row) => Math.max(max, row.serverSeq), 0);
      return this.json(200, { schemaVersion: SYNC_SCHEMA_VERSION, acks, latestServerSeq });
    }
    if (url.pathname === '/api/v1/sync/pull' && (init?.method ?? 'GET') === 'GET') {
      this.pullCalls += 1;
      if (this.faults.failPullOnCall === this.pullCalls) {
        throw new TypeError('网络中断（pull）');
      }
      const since = Number(url.searchParams.get('since') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '200');
      const remaining = this.events
        .filter((row) => row.serverSeq > since)
        .sort((a, b) => a.serverSeq - b.serverSeq);
      const page = remaining.slice(0, limit);
      const hasMore = remaining.length > limit;
      return this.json(200, {
        schemaVersion: SYNC_SCHEMA_VERSION,
        events: page.map((row) => ({
          serverSeq: row.serverSeq,
          event: row.event,
          scoringDate: row.scoringDate,
          receivedAtMs: row.receivedAtMs,
        })),
        latestServerSeq: this.events.reduce((max, row) => Math.max(max, row.serverSeq), 0),
        hasMore,
      });
    }
    if (url.pathname === '/api/v1/sync/bootstrap/status') {
      this.statusCalls += 1;
      const deviceId = url.searchParams.get('deviceId') ?? '';
      const seal = this.seals.get(deviceId);
      return this.json(200, {
        ok: true,
        deviceId,
        sealed: seal !== undefined,
        completedAtMs: seal?.completedAtMs ?? null,
      });
    }
    if (url.pathname === '/api/v1/sync/bootstrap/complete' && init?.method === 'POST') {
      this.completeCalls += 1;
      const body = JSON.parse(String(init.body ?? '{}')) as {
        schemaVersion: number;
        deviceId: string;
        completedAtMs: number;
      };
      if (!this.seals.has(body.deviceId)) {
        this.seals.set(body.deviceId, {
          completedAtMs: body.completedAtMs,
          sealedAtMs: this.now(),
        });
        return this.json(200, {
          ok: true,
          sealed: true,
          alreadySealed: false,
          completedAtMs: body.completedAtMs,
        });
      }
      const existing = this.seals.get(body.deviceId)!;
      return this.json(409, {
        ok: false,
        errorCode: 'sync.migration_interrupted',
        message: '该设备的历史补录已完成封印，不可重复提交新的历史补录事件。',
        alreadySealed: true,
        completedAtMs: existing.completedAtMs,
      });
    }
    return this.json(404, { ok: false, errorCode: 'not_found', message: '未找到路由' });
  };
}
