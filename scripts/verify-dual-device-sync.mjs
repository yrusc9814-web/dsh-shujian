#!/usr/bin/env node
/**
 * T-M4-B3 / VAN-251 / VAN-252 双端同步实测验证脚本（`npm run verify:sync`）。
 *
 * 与单元测试（注入假云端）不同，本脚本把**真实的云端 Hono 应用**
 * （`apps/cloud/src/index.ts`）挂在真实 `node:sqlite` 的 D1Stub 上，
 * 用两台各自独立 SQLite + 独立安全存储的「设备」跑完整的
 * `SyncEngine` 同步闭环，每轮都是全新数据库（3 轮独立复跑）。
 *
 * 每轮覆盖：
 * 1. 入院前离线历史（7 条事件）→ bootstrap 分页推送第 2 页断网 → 续传封印；
 *    历史记录不计分（本地周分与书院榜均为 0），但首答去重槽位已被占用；
 * 2. `Promise.all` 双端并发写入 + 并发 sync（<1s），两端与云端周分收敛一致；
 * 3. Push 成功但 ACK 丢失 → 紧接 Pull 命中第 1 层去重：标 acked、回填 server_seq、零重复行；
 * 4. 延迟落表：B 未装书包时拉取书包域事件进入 `sync_deferred_book_states`，
 *    `upsertBookPack` 同事务重放（双槽批注、阅读进度、member_id 恒 NULL）；
 * 5. 双槽批注三态：双端写入、单槽更新、`null` 清空单槽（软删保留行）、
 *    删除划线、复活划线；
 * 6. 超过 48 小时的回溯事件按云端权威 `scoring_date` 硬钳制；
 * 7. Pull 第 1 页提交后第 2 页断网：已提交的 Push ACK 与第 1 页游标不回滚，重试无缝续传；
 * 8. 全库扫描无明文 Token、`sync_outbox` 无物理删行、bootstrap 不重复封印。
 *
 * 平台：仅使用仓库根 `node_modules` 里的 esbuild 把移动端 TS 模块打成临时 ESM，
 * 不新增依赖、不改动业务代码。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { D1Stub } from '../apps/cloud/tests/helpers/d1-stub.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROUNDS = 3;

/** 2026-12-16 12:00 Asia/Shanghai（周三；本周周一为 2026-12-14）。 */
const BASE_NOW_MS = Date.UTC(2026, 11, 16, 4, 0, 0);
const TODAY = '2026-12-16';
const HISTORY_DATE = '2026-12-12';
const CLAMP_LOCAL_DATE = '2026-12-10';
const BOOTSTRAP_SECRET = 'verify-dual-device-sync-secret';
const SERVER_URL = 'https://cloud.verify';

/** 被打包进临时 ESM 的 TS 入口：只导出验证所需的真实模块。 */
const ENTRY_SOURCE = `
export { createCloudApp } from '../apps/cloud/src/index';
export { runLocalMigrations } from '../apps/mobile/src/db/migrations';
export { openNodeSqliteTestDriver } from '../apps/mobile/src/db/__tests__/node-sqlite-driver';
export { buildPackFixture } from '../apps/mobile/src/db/__tests__/fixtures';
export { upsertBookPack } from '../apps/mobile/src/db/book-pack-store';
export { loadOrStartPracticeSession, submitObjectiveAttempt, advanceCardProgress } from '../apps/mobile/src/db/practice-store';
export { upsertParagraphHighlight, softDeleteHighlight } from '../apps/mobile/src/db/highlight-store';
export { writeBookActionCheckin } from '../apps/mobile/src/db/checkin-store';
export { saveReaderProgress } from '../apps/mobile/src/db/reader-store';
export { readTodaySnapshot } from '../apps/mobile/src/db/today-store';
export { listPendingSyncOutbox, countPendingSyncOutbox } from '../apps/mobile/src/db/outbox';
export { readSyncCursor } from '../apps/mobile/src/db/app-meta';
export { SyncEngine } from '../apps/mobile/src/sync/sync-engine';
export {
  bindClubSession,
  readClubBootstrapState,
  CLUB_SESSION_TOKEN_SECRET,
} from '../apps/mobile/src/sync/club-config-store';
export {
  computeWeeklyScoreSummary,
  syncRecordsToDailyScoreEvents,
  toShanghaiDate,
  toShanghaiWeekStart,
  clampScoringDate,
} from '@glint/core';
`;

class VerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VerificationError';
  }
}

function expect(condition, message) {
  if (!condition) {
    throw new VerificationError(message);
  }
}

/** 与 `SecretKeyValueStore` 结构一致的内存安全存储（每台设备独立实例）。 */
class MemorySecretStore {
  constructor() {
    this.map = new Map();
  }

  async getSecret(key) {
    return this.map.get(key) ?? null;
  }

  async setSecret(key, value) {
    this.map.set(key, value);
  }

  async deleteSecret(key) {
    this.map.delete(key);
  }
}

async function loadBundledRuntime() {
  const require = createRequire(import.meta.url);
  const esbuild = require('esbuild');
  const tmpDir = path.join(REPO_ROOT, '.tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}`;
  const entryPath = path.join(tmpDir, `verify-sync-entry-${suffix}.ts`);
  const bundlePath = path.join(tmpDir, `verify-sync-bundle-${suffix}.mjs`);
  fs.writeFileSync(entryPath, ENTRY_SOURCE, 'utf8');
  try {
    await esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: bundlePath,
      tsconfig: path.join(REPO_ROOT, 'apps', 'mobile', 'tsconfig.json'),
      logLevel: 'silent',
    });
    const mod = await import(pathToFileURL(bundlePath).href);
    return {
      mod,
      cleanup() {
        for (const file of [entryPath, bundlePath]) {
          try {
            fs.rmSync(file, { force: true });
          } catch {
            // 清理失败不覆盖主验证结果
          }
        }
      },
    };
  } catch (error) {
    for (const file of [entryPath, bundlePath]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // ignore
      }
    }
    throw error;
  }
}

function readCloudMigrationSql() {
  const dir = path.join(REPO_ROOT, 'apps', 'cloud', 'migrations');
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('\n');
}

async function requestJson(app, env, method, pathname, token, body) {
  const headers = {};
  if (token !== null && token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const request = new Request(`https://cloud.verify${pathname}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const response = await app.request(request, undefined, env);
  let json = null;
  try {
    json = await response.json();
  } catch {
    // 无响应体
  }
  return { status: response.status, json };
}

/** 每台设备独立的传输层：真实转发到云端 Hono app，并支持注入断网 / 丢 ACK。 */
function createTransport({ app, env, label, sharedStats }) {
  const stats = {
    pushCalls: 0,
    pullCalls: 0,
    statusCalls: 0,
    completeCalls: 0,
  };
  const faults = {
    failPushOnCall: null,
    failPullOnCall: null,
    dropAckFor: new Set(),
  };
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init.method ?? 'GET').toUpperCase();
    const pathname = new URL(url).pathname;
    sharedStats.inFlight += 1;
    if (sharedStats.inFlight > sharedStats.maxInFlight) {
      sharedStats.maxInFlight = sharedStats.inFlight;
    }
    try {
      // 让出一次微任务，使 Promise.all 下的双端请求真实交叠。
      await Promise.resolve();
      if (pathname === '/api/v1/sync/push' && method === 'POST') {
        stats.pushCalls += 1;
        if (faults.failPushOnCall !== null && stats.pushCalls === faults.failPushOnCall) {
          throw new TypeError(`[${label}] simulated network drop (push #${stats.pushCalls})`);
        }
      }
      if (pathname === '/api/v1/sync/pull' && method === 'GET') {
        stats.pullCalls += 1;
        if (faults.failPullOnCall !== null && stats.pullCalls === faults.failPullOnCall) {
          throw new TypeError(`[${label}] simulated network drop (pull #${stats.pullCalls})`);
        }
      }
      if (pathname === '/api/v1/sync/bootstrap/status' && method === 'GET') {
        stats.statusCalls += 1;
      }
      if (pathname === '/api/v1/sync/bootstrap/complete' && method === 'POST') {
        stats.completeCalls += 1;
      }
      const headers = {};
      if (init.headers !== undefined && init.headers !== null) {
        for (const [key, value] of Object.entries(init.headers)) {
          headers[key] = String(value);
        }
      }
      const request = new Request(url, {
        method,
        headers,
        ...(init.body === undefined || init.body === null ? {} : { body: init.body }),
      });
      const response = await app.request(request, undefined, env);
      if (pathname === '/api/v1/sync/push' && method === 'POST' && faults.dropAckFor.size > 0) {
        const body = await response.clone().json();
        if (Array.isArray(body?.acks)) {
          const filtered = body.acks.filter((ack) => !faults.dropAckFor.has(ack.clientEventId));
          if (filtered.length !== body.acks.length) {
            return new Response(JSON.stringify({ ...body, acks: filtered }), {
              status: response.status,
              headers: { 'content-type': 'application/json' },
            });
          }
        }
      }
      return response;
    } finally {
      sharedStats.inFlight -= 1;
    }
  };
  return { fetchImpl, stats, faults };
}

function buildVerificationPack(rt, packId) {
  const pack = rt.buildPackFixture(packId);
  pack.questions.push(
    {
      id: 'fx-q-4',
      type: 'single_choice',
      prompt: '预读阶段要先写下什么？',
      options: ['三个问题', '好词好句', '作者生平'],
      correctOptionIndex: 0,
      referenceAnswer: '三个问题。',
      explanation: '原文要求先写三个问题再开始读。',
      evidenceQuote: '先写三个问题再开始读。',
      chapterIndex: 0,
      evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
    },
    {
      id: 'fx-q-5',
      type: 'single_choice',
      prompt: '知识卡片需要配什么？',
      options: ['一张插画', '一条原文证据', '一段读后感'],
      correctOptionIndex: 1,
      referenceAnswer: '一条原文证据。',
      explanation: '卡片要配一条原文证据。',
      evidenceQuote: '卡片要配一条原文证据。',
      chapterIndex: 1,
      evidenceLocator: { chapterIndex: 1, paragraphIndex: 1 },
    },
  );
  return pack;
}

async function runRound(round, rt, migrationSql) {
  let assertions = 0;
  const check = (condition, message) => {
    assertions += 1;
    expect(condition, message);
  };

  const roundDir = fs.mkdtempSync(path.join(os.tmpdir(), `glint-verify-sync-r${round}-`));
  const cloudDbPath = path.join(roundDir, 'cloud.sqlite');
  const deviceAPath = path.join(roundDir, 'device-a.sqlite');
  const deviceBPath = path.join(roundDir, 'device-b.sqlite');

  const clock = { nowMs: BASE_NOW_MS };
  const app = rt.createCloudApp({ now: () => clock.nowMs });
  const env = {
    DB: new D1Stub(cloudDbPath, { migrationSql }),
    BOOTSTRAP_ADMIN_SECRET: BOOTSTRAP_SECRET,
  };

  let driverA = null;
  let driverB = null;
  let secretsA = null;
  let secretsB = null;

  const startedAt = performance.now();
  try {
    const weekStart = rt.toShanghaiWeekStart(rt.toShanghaiDate(BASE_NOW_MS));
    check(weekStart === '2026-12-14', `week start = 2026-12-14 (got ${weekStart})`);
    check(rt.clampScoringDate(CLAMP_LOCAL_DATE, BASE_NOW_MS) === '2026-12-14',
      'clamp lower bound for 2026-12-10 is 2026-12-14');
    check(rt.toShanghaiDate(BASE_NOW_MS) === TODAY, `BASE_NOW_MS falls on ${TODAY}`);

    /* ---------------- 0. 云端书院 + 成员双会话 ---------------- */
    const boot = await requestJson(app, env, 'POST', '/api/v1/auth/bootstrap', null, {
      bootstrapSecret: BOOTSTRAP_SECRET,
      clubName: '双端验证书院',
      adminDisplayName: '院主',
    });
    check(boot.status === 200 && boot.json?.ok === true, `cloud bootstrap (${boot.status})`);

    const invite = await requestJson(app, env, 'POST', '/api/v1/admin/invites', boot.json.token, {});
    check(invite.status === 200 && typeof invite.json?.code === 'string', `issue invite (${invite.status})`);

    const redeem = await requestJson(app, env, 'POST', '/api/v1/auth/redeem-invite', null, {
      code: invite.json.code,
      displayName: '双端成员',
    });
    check(redeem.status === 200 && redeem.json?.ok === true, `redeem invite (${redeem.status})`);
    const tokenA = redeem.json.token;
    const member = redeem.json.member;

    const transfer = await requestJson(app, env, 'POST', '/api/v1/auth/transfer-codes', tokenA, {});
    check(transfer.status === 200 && typeof transfer.json?.code === 'string', `issue transfer code (${transfer.status})`);
    const redeem2 = await requestJson(app, env, 'POST', '/api/v1/auth/redeem-transfer', null, {
      code: transfer.json.code,
    });
    check(
      redeem2.status === 200 && redeem2.json?.ok === true && redeem2.json?.member?.id === member.id,
      `second device token for same member (${redeem2.status})`,
    );
    const tokenB = redeem2.json.token;
    check(tokenA !== tokenB, 'two devices hold distinct session tokens');

    const memberProfile = {
      memberId: member.id,
      displayName: member.displayName,
      role: member.role,
      avatarHue: member.avatarHue,
      clubName: '双端验证书院',
      expiresAtMs: redeem.json.expiresAtMs ?? null,
    };
    const packId = `dual-sync-pack-r${round}`;

    const getOverview = async () => {
      const res = await requestJson(app, env, 'GET', '/api/v1/club/overview', tokenA);
      check(res.status === 200 && res.json?.ok === true, `club overview (${res.status})`);
      const entry = res.json.leaderboard.find((row) => row.memberId === member.id);
      check(entry !== undefined, 'member appears on leaderboard');
      return entry;
    };
    const cloudEventCount = async () => {
      const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM sync_events WHERE member_id = ?')
        .bind(member.id)
        .first();
      return Number(row?.n ?? 0);
    };
    const expectedSummary = async () => {
      const res = await requestJson(app, env, 'GET', '/api/v1/sync/pull?since=0&limit=200', tokenA);
      check(res.status === 200 && Array.isArray(res.json?.events), `pull all events (${res.status})`);
      const records = res.json.events.map((entry) => ({
        event: entry.event,
        serverSeq: entry.serverSeq,
        localSeq: entry.serverSeq,
        receivedAtMs: entry.receivedAtMs,
      }));
      const scoreEvents = rt.syncRecordsToDailyScoreEvents(records);
      return rt.computeWeeklyScoreSummary(scoreEvents, weekStart);
    };
    const todayPoints = async (driver) => {
      const snap = await rt.readTodaySnapshot(driver, {
        asOfLocalDate: TODAY,
        nowMs: clock.nowMs,
      });
      return snap.weeklyPoints;
    };
    const countOutboxRows = async (driver) => {
      const row = await driver.getFirst('SELECT COUNT(*) AS n FROM sync_outbox');
      return Number(row?.n ?? 0);
    };
    const countRows = async (driver, table) => {
      const row = await driver.getFirst(`SELECT COUNT(*) AS n FROM "${table}"`);
      return Number(row?.n ?? 0);
    };
    const scanNoPlaintextToken = async (executor, tokens, label) => {
      const isD1 = typeof executor.prepare === 'function' && typeof executor.getAll !== 'function';
      const tables = isD1
        ? (await executor
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
            .all()).results
        : await executor.getAll(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
          );
      for (const { name } of tables) {
        const rows = isD1
          ? (await executor.prepare(`SELECT * FROM "${name}"`).all()).results
          : await executor.getAll(`SELECT * FROM "${name}"`);
        for (const row of rows) {
          for (const value of Object.values(row)) {
            if (value === null || value === undefined) {
              continue;
            }
            const text = String(value);
            for (const token of tokens) {
              check(!text.includes(token), `${label}: table ${name} must not contain plaintext token`);
            }
          }
        }
      }
    };

    /* ---------------- 1. 设备 A：入院前离线历史 → 分页断网 → 续传封印 ---------------- */
    driverA = await rt.openNodeSqliteTestDriver(deviceAPath);
    await rt.runLocalMigrations(driverA);
    secretsA = new MemorySecretStore();

    await rt.upsertBookPack(driverA, buildVerificationPack(rt, packId), {
      sourceType: 'book_pack',
      nowMs: clock.nowMs,
    });

    const submitObjective = async (driver, questionId, selection, localDate, nowMs) => {
      const session = await rt.loadOrStartPracticeSession(driver, {
        scopeBookId: packId,
        localDate,
        nowMs,
        forceNew: true,
        seedQuestions: [{ bookId: packId, questionId }],
      });
      check(session !== null, `practice session created for ${questionId}`);
      const result = await rt.submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: packId,
        questionId,
        ...selection,
        localDate,
        nowMs,
      });
      check(result.alreadyAnswered === false, `fresh objective answer ${questionId}`);
      return result;
    };

    await submitObjective(driverA, 'fx-q-1', { selectedOptionIndex: 0 }, HISTORY_DATE, clock.nowMs);
    await submitObjective(driverA, 'fx-q-2', { selectedBoolean: false }, HISTORY_DATE, clock.nowMs);
    const histHl = await rt.upsertParagraphHighlight(driverA, {
      highlightId: 'hl-a-history',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 0,
      quote: '先写三个问题再开始读。',
      note: '历史用户批注',
      noteSource: 'user',
      isFavorite: true,
      sharedToClub: false,
      localDate: HISTORY_DATE,
      nowMs: clock.nowMs,
    });
    check(histHl.created === true, 'history highlight created');
    await rt.upsertParagraphHighlight(driverA, {
      highlightId: 'hl-a-history',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 0,
      quote: '先写三个问题再开始读。',
      note: '历史AI批注',
      noteSource: 'ai_companion',
      localDate: HISTORY_DATE,
      nowMs: clock.nowMs,
    });
    await rt.saveReaderProgress(driverA, {
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      localScrollOffset: 40,
      localDate: HISTORY_DATE,
      nowMs: clock.nowMs,
    });
    await rt.writeBookActionCheckin(driverA, '历史打卡', {
      localDate: HISTORY_DATE,
      nowMs: clock.nowMs,
    });

    const historyPending = await rt.listPendingSyncOutbox(driverA, 1000);
    check(historyPending.length === 7, `device A pre-join history event count = 7 (got ${historyPending.length})`);
    const outboxAHistory = await countOutboxRows(driverA);

    await rt.bindClubSession(driverA, secretsA, {
      serverUrl: SERVER_URL,
      token: tokenA,
      member: memberProfile,
      nowMs: clock.nowMs,
    });

    const sharedStats = { inFlight: 0, maxInFlight: 0 };
    const transportA = createTransport({ app, env, label: 'device-a', sharedStats });
    const transportB = createTransport({ app, env, label: 'device-b', sharedStats });
    const engineA = new rt.SyncEngine({
      driver: driverA,
      secretStore: secretsA,
      fetchImpl: transportA.fetchImpl,
      batchSize: 2,
      pullLimit: 3,
      now: () => clock.nowMs,
    });
    let engineB = null;

    // 第 2 次 push 断网：第 1 页（2 条）已 ACK 落库，第 2 页失败。
    transportA.faults.failPushOnCall = transportA.stats.pushCalls + 2;
    const partial = await engineA.syncNow();
    transportA.faults.failPushOnCall = null;
    check(partial.status === 'offline', `bootstrap page-2 failure -> offline (got ${partial.status})`);
    check((await rt.countPendingSyncOutbox(driverA)) === 5,
      `bootstrap page-2 failure keeps remaining 5 pending (got ${await rt.countPendingSyncOutbox(driverA)})`);
    const ackedQuizzes = await driverA.getAll(
      'SELECT server_seq, historical FROM quiz_attempts ORDER BY local_seq ASC',
    );
    check(
      ackedQuizzes.length === 2 &&
        ackedQuizzes.every((row) => row.server_seq !== null && row.historical === 1),
      'first bootstrap page ACK persisted on quiz attempts with historical=1',
    );
    check((await rt.readClubBootstrapState(driverA))?.sealed === false, 'not sealed after page-2 failure');
    const sealCountMid = await env.DB.prepare('SELECT COUNT(*) AS n FROM bootstrap_seals WHERE member_id = ?')
      .bind(member.id)
      .first();
    check(Number(sealCountMid?.n ?? 0) === 0, 'cloud has no seal while bootstrap interrupted');

    // 重连续传 → 封印。
    const sealed = await engineA.syncNow();
    check(sealed.status === 'synced' && sealed.sealed === true, `bootstrap resume seals (${sealed.status})`);
    check((await rt.countPendingSyncOutbox(driverA)) === 0, 'device A pending drained after seal');
    const stateA = await rt.readClubBootstrapState(driverA);
    check(stateA?.sealed === true && stateA.cutoffLocalSeq === 7, 'local bootstrap state sealed with cutoff 7');
    const sealsA = await env.DB.prepare('SELECT device_id FROM bootstrap_seals WHERE member_id = ?')
      .bind(member.id)
      .all();
    check(sealsA.results.length === 1, `cloud has exactly 1 seal for device A (got ${sealsA.results.length})`);
    const histRows = await env.DB.prepare(
      'SELECT historical, COUNT(*) AS n FROM sync_events WHERE member_id = ? GROUP BY historical',
    )
      .bind(member.id)
      .all();
    check(
      histRows.results.length === 1 &&
        Number(histRows.results[0]?.historical) === 1 &&
        Number(histRows.results[0]?.n) === 7,
      `cloud stored 7 historical events (got ${JSON.stringify(histRows.results)})`,
    );
    check(transportA.stats.completeCalls === 1, 'bootstrap complete called exactly once');

    // 历史记录不计分：本地周分与云端榜均为 0。
    const aPointsAfterSeal = await todayPoints(driverA);
    check(aPointsAfterSeal === 0, `device A weekly points = 0 after historical seal (got ${aPointsAfterSeal})`);
    const overviewAfterSeal = await getOverview();
    check(overviewAfterSeal.dailyPoints === 0,
      `cloud leaderboard ignores historical events (got ${overviewAfterSeal.dailyPoints})`);

    /* ---------------- 2. 设备 B：全新入院（先不装书包）→ 延迟落表 ---------------- */
    driverB = await rt.openNodeSqliteTestDriver(deviceBPath);
    await rt.runLocalMigrations(driverB);
    secretsB = new MemorySecretStore();
    await rt.bindClubSession(driverB, secretsB, {
      serverUrl: SERVER_URL,
      token: tokenB,
      member: memberProfile,
      nowMs: clock.nowMs,
    });
    engineB = new rt.SyncEngine({
      driver: driverB,
      secretStore: secretsB,
      fetchImpl: transportB.fetchImpl,
      batchSize: 3,
      pullLimit: 2,
      now: () => clock.nowMs,
    });

    const bFirst = await engineB.syncNow();
    check(bFirst.status === 'synced', `device B first sync (${bFirst.status})`);
    check(bFirst.deferredEvents === 4, `device B deferred 4 book-scoped events (got ${bFirst.deferredEvents})`);
    const deferredRows = await driverB.getAll('SELECT pack_key FROM sync_deferred_book_states');
    check(
      deferredRows.length === 4 && deferredRows.every((row) => row.pack_key === packId),
      `deferred buffer has 4 pack-scoped rows (got ${deferredRows.length})`,
    );
    check((await countRows(driverB, 'reading_progress')) === 0, 'no reading_progress before pack installed');
    check((await countRows(driverB, 'highlights')) === 0, 'no highlights before pack installed');
    const bQuizRows = await driverB.getAll('SELECT historical FROM quiz_attempts ORDER BY local_seq ASC');
    check(
      bQuizRows.length === 2 && bQuizRows.every((row) => row.historical === 1),
      'device B imported 2 historical quiz attempts without FK errors',
    );

    // 装书包 → 同事务重放延迟事件。
    const installedB = await rt.upsertBookPack(driverB, buildVerificationPack(rt, packId), {
      sourceType: 'book_pack',
      nowMs: clock.nowMs,
    });
    check(installedB.action === 'inserted', `device B pack inserted (${installedB.action})`);
    check((await countRows(driverB, 'sync_deferred_book_states')) === 0, 'deferred buffer drained after upsertBookPack');
    const progressB = await driverB.getFirst(
      `SELECT resume_chapter_index, resume_paragraph_index, furthest_chapter_index, furthest_paragraph_index
         FROM reading_progress WHERE book_id = ?`,
      [packId],
    );
    check(
      progressB !== null &&
        progressB.resume_chapter_index === 0 &&
        progressB.resume_paragraph_index === 1 &&
        progressB.furthest_chapter_index === 0 &&
        progressB.furthest_paragraph_index === 1,
      `deferred reading progress replayed (got ${JSON.stringify(progressB)})`,
    );
    const hlHistB = await driverB.getFirst(
      'SELECT member_id, deleted_at_ms FROM highlights WHERE id = ?',
      ['hl-a-history'],
    );
    check(
      hlHistB !== null && hlHistB.member_id === null && hlHistB.deleted_at_ms === null,
      'deferred historical highlight replayed with member_id NULL',
    );
    const histNotesB = await driverB.getAll(
      `SELECT source, body FROM highlight_notes
        WHERE highlight_id = ? AND deleted_at_ms IS NULL ORDER BY source ASC`,
      ['hl-a-history'],
    );
    check(
      histNotesB.length === 2 &&
        histNotesB[0].source === 'ai_companion' &&
        histNotesB[0].body === '历史AI批注' &&
        histNotesB[1].source === 'user' &&
        histNotesB[1].body === '历史用户批注',
      `deferred dual-slot notes replayed (got ${JSON.stringify(histNotesB)})`,
    );

    /* ---------------- 3. 双端 Promise.all 并发写入 + 并发 sync（<1s） ---------------- */
    await rt.writeBookActionCheckin(driverA, '并发打卡甲', { localDate: TODAY, nowMs: clock.nowMs });
    await rt.saveReaderProgress(driverA, {
      bookId: packId,
      chapterIndex: 1,
      paragraphIndex: 1,
      localScrollOffset: 120,
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await submitObjective(driverA, 'fx-q-4', { selectedOptionIndex: 0 }, TODAY, clock.nowMs);

    await rt.advanceCardProgress(driverB, {
      bookId: packId,
      cardId: 'fx-card-1',
      status: 'viewed',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await rt.upsertParagraphHighlight(driverB, {
      highlightId: 'hl-b-live',
      bookId: packId,
      chapterIndex: 1,
      paragraphIndex: 0,
      quote: '一张卡片只写一个想法。',
      note: '乙的划线批注',
      noteSource: 'user',
      isFavorite: true,
      sharedToClub: false,
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await submitObjective(driverB, 'fx-q-4', { selectedOptionIndex: 0 }, TODAY, clock.nowMs);

    const concurrentStart = performance.now();
    const [rA1, rB1] = await Promise.all([engineA.syncNow(), engineB.syncNow()]);
    const concurrentMs = performance.now() - concurrentStart;
    check(rA1.status === 'synced' && rB1.status === 'synced',
      `concurrent sync statuses synced (A=${rA1.status}, B=${rB1.status})`);
    check(concurrentMs < 1000, `concurrent Promise.all sync under 1s (got ${concurrentMs.toFixed(1)}ms)`);

    // 收敛轮：确保两端都拉到对方的并发写入。
    const [rA2, rB2] = await Promise.all([engineA.syncNow(), engineB.syncNow()]);
    check(rA2.status === 'synced' && rB2.status === 'synced', 'second concurrent convergence round synced');
    // 再顺序兜底一轮，避免两侧 pull 早于对方 push 的最坏交错。
    for (const engine of [engineA, engineB]) {
      const result = await engine.syncNow();
      check(result.status === 'synced', 'settled after concurrent round');
    }

    const aPointsConcurrent = await todayPoints(driverA);
    const bPointsConcurrent = await todayPoints(driverB);
    const cloudConcurrent = await getOverview();
    check(
      aPointsConcurrent === 7 && bPointsConcurrent === 7 && cloudConcurrent.dailyPoints === 7,
      `converged weekly points = 7 after concurrent round (A=${aPointsConcurrent}, B=${bPointsConcurrent}, cloud=${cloudConcurrent.dailyPoints})`,
    );
    const q4CountA = await driverA.getFirst("SELECT COUNT(*) AS n FROM quiz_attempts WHERE question_id = 'fx-q-4'");
    const q4CountB = await driverB.getFirst("SELECT COUNT(*) AS n FROM quiz_attempts WHERE question_id = 'fx-q-4'");
    check(Number(q4CountA?.n) === 2 && Number(q4CountB?.n) === 2,
      'both concurrent q-4 attempts kept once per device (2 rows each)');
    const summaryConcurrent = await expectedSummary();
    check(summaryConcurrent.totalPoints === 7 && summaryConcurrent.studyDayCount === 1,
      `core summary matches concurrent state (got ${summaryConcurrent.totalPoints})`);

    /* ---------------- 4. 历史首答槽位已被占用：再答 q-1 不加分 ---------------- */
    await submitObjective(driverA, 'fx-q-1', { selectedOptionIndex: 0 }, TODAY, clock.nowMs);
    for (const engine of [engineA, engineB, engineA, engineB]) {
      const result = await engine.syncNow();
      check(result.status === 'synced', 'sync after historical-slot probe');
    }
    const aPointsSlot = await todayPoints(driverA);
    const bPointsSlot = await todayPoints(driverB);
    const cloudSlot = await getOverview();
    check(
      aPointsSlot === 7 && bPointsSlot === 7 && cloudSlot.dailyPoints === 7,
      `historical first-answer slot consumed -> live q-1 adds 0 (A=${aPointsSlot}, B=${bPointsSlot}, cloud=${cloudSlot.dailyPoints})`,
    );
    const q1CountA = await driverA.getFirst("SELECT COUNT(*) AS n FROM quiz_attempts WHERE question_id = 'fx-q-1'");
    check(Number(q1CountA?.n) === 2, 'live q-1 retry recorded as a second row');

    /* ---------------- 5. 超过 48 小时的任务按云端 scoring_date 硬钳制 ---------------- */
    const clampedDate = rt.clampScoringDate(CLAMP_LOCAL_DATE, clock.nowMs);
    await submitObjective(driverA, 'fx-q-5', { selectedOptionIndex: 1 }, CLAMP_LOCAL_DATE, clock.nowMs);
    const rClamp = await engineA.syncNow();
    check(rClamp.status === 'synced', 'sync after clamped local-date event');
    const q5Attempt = await driverA.getFirst(
      "SELECT client_event_id, scoring_date, answered_local_date FROM quiz_attempts WHERE question_id = 'fx-q-5' ORDER BY local_seq DESC LIMIT 1",
    );
    check(
      q5Attempt !== null &&
        q5Attempt.answered_local_date === CLAMP_LOCAL_DATE &&
        q5Attempt.scoring_date === clampedDate,
      `device A q-5 scoring_date clamped to ${clampedDate} (got ${q5Attempt?.scoring_date})`,
    );
    const q5Ack = await driverA.getFirst(
      'SELECT scoring_date FROM sync_acked_events WHERE client_event_id = ?',
      [q5Attempt?.client_event_id ?? ''],
    );
    check(q5Ack?.scoring_date === clampedDate, 'sync_acked_events stores clamped scoring_date');
    const cloudQ5 = await env.DB.prepare(
      "SELECT scoring_date FROM sync_events WHERE member_id = ? AND event_type = 'quiz_attempt' AND payload_json LIKE '%fx-q-5%'",
    )
      .bind(member.id)
      .first();
    check(cloudQ5?.scoring_date === clampedDate,
      `cloud sync_events scoring_date clamped to ${clampedDate} (got ${cloudQ5?.scoring_date})`);
    for (const engine of [engineB, engineA, engineB]) {
      const result = await engine.syncNow();
      check(result.status === 'synced', 'sync after clamped event convergence');
    }
    const bQ5 = await driverB.getFirst(
      "SELECT scoring_date FROM quiz_attempts WHERE question_id = 'fx-q-5' ORDER BY local_seq DESC LIMIT 1",
    );
    check(bQ5?.scoring_date === clampedDate, 'device B projected clamped scoring_date');
    const aPointsClamp = await todayPoints(driverA);
    const bPointsClamp = await todayPoints(driverB);
    const cloudClamp = await getOverview();
    check(
      aPointsClamp === 9 && bPointsClamp === 9 && cloudClamp.dailyPoints === 9,
      `clamped event counted in current week -> 9 (A=${aPointsClamp}, B=${bPointsClamp}, cloud=${cloudClamp.dailyPoints})`,
    );

    /* ---------------- 6. 丢 ACK → 紧接 Pull 第 1 层去重 ---------------- */
    // 设备 B 把知识点卡片推进到 understood，并同步两端（非计分事件）。
    const adv = await rt.advanceCardProgress(driverB, {
      bookId: packId,
      cardId: 'fx-card-1',
      status: 'understood',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    check(adv.updated === true, 'device B advanced card to understood');
    for (const engine of [engineA, engineB, engineA, engineB]) {
      const result = await engine.syncNow();
      check(result.status === 'synced', 'sync after card understood');
    }
    const cardOnA = await driverA.getFirst(
      "SELECT status FROM card_progress WHERE book_id = ? AND card_id = 'fx-card-1'",
      [packId],
    );
    check(cardOnA?.status === 'understood', `device A converged card status understood (got ${cardOnA?.status})`);
    // A 产生一条新的非计分事件（高亮 upsert），用于验证丢 ACK 后 Pull 第 1 层去重。
    const lostHl = await rt.upsertParagraphHighlight(driverA, {
      highlightId: 'hl-lost-ack',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '丢 ACK 事件',
      noteSource: 'user',
      isFavorite: true,
      sharedToClub: false,
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    const lostPending = await rt.listPendingSyncOutbox(driverA, 1000);
    const lostEvent = lostPending.find((row) => row.clientEventId === lostHl.clientEventId);
    check(lostEvent !== undefined, 'lost-ack pending event present in outbox');
    const cursorBeforeLost = await rt.readSyncCursor(driverA);
    transportA.faults.dropAckFor.add(lostHl.clientEventId);
    const lostResult = await engineA.syncNow();
    transportA.faults.dropAckFor.delete(lostHl.clientEventId);
    check(lostResult.status === 'synced', `dropped ACK sync still synced via pull (${lostResult.status})`);
    check((await rt.countPendingSyncOutbox(driverA)) === 0, 'layer-1 pull cleared pending outbox');
    const lostOutbox = await driverA.getFirst(
      'SELECT delivery_state FROM sync_outbox WHERE client_event_id = ?',
      [lostHl.clientEventId],
    );
    check(lostOutbox?.delivery_state === 'acked', `outbox row marked acked by layer-1 pull (got ${lostOutbox?.delivery_state})`);
    const lostAck = await driverA.getFirst(
      'SELECT acked_seq FROM sync_acked_events WHERE client_event_id = ?',
      [lostHl.clientEventId],
    );
    check(typeof lostAck?.acked_seq === 'number' && lostAck.acked_seq > 0 && lostAck.acked_seq > cursorBeforeLost,
      `server_seq backfilled for dropped ACK event (got ${lostAck?.acked_seq})`);
    const lostHlRows = await driverA.getAll('SELECT id FROM highlights WHERE id = ?', ['hl-lost-ack']);
    check(lostHlRows.length === 1, 'layer-1 pull projects zero duplicate highlight rows');

    /* ---------------- 7. 双槽批注：双端写入 / 单槽更新 / null 清空 / 删除 / 复活 ---------------- */
    const syncBoth = async () => {
      for (const engine of [engineA, engineB, engineA, engineB]) {
        const result = await engine.syncNow();
        check(result.status === 'synced', 'syncBoth round synced');
      }
    };
    await rt.upsertParagraphHighlight(driverA, {
      highlightId: 'hl-dual',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '甲用户批注',
      noteSource: 'user',
      isFavorite: true,
      sharedToClub: false,
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await rt.upsertParagraphHighlight(driverA, {
      highlightId: 'hl-dual',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '甲AI批注',
      noteSource: 'ai_companion',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await syncBoth();
    const dualNotesB = await driverB.getAll(
      `SELECT source, body FROM highlight_notes
        WHERE highlight_id = 'hl-dual' AND deleted_at_ms IS NULL ORDER BY source ASC`,
    );
    check(
      dualNotesB.length === 2 &&
        dualNotesB[0].source === 'ai_companion' &&
        dualNotesB[0].body === '甲AI批注' &&
        dualNotesB[1].source === 'user' &&
        dualNotesB[1].body === '甲用户批注',
      `device B received both highlight note slots (got ${JSON.stringify(dualNotesB)})`,
    );
    const dualRowB = await driverB.getFirst('SELECT member_id FROM highlights WHERE id = ?', ['hl-dual']);
    check(dualRowB?.member_id === null, 'remote highlight keeps member_id NULL on device B');

    // B 更新 user 槽。
    await rt.upsertParagraphHighlight(driverB, {
      highlightId: 'hl-dual',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '乙改用户批注',
      noteSource: 'user',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await syncBoth();
    const dualNotesA1 = await driverA.getAll(
      `SELECT source, body FROM highlight_notes
        WHERE highlight_id = 'hl-dual' AND deleted_at_ms IS NULL ORDER BY source ASC`,
    );
    check(
      dualNotesA1.length === 2 &&
        dualNotesA1[0].source === 'ai_companion' &&
        dualNotesA1[0].body === '甲AI批注' &&
        dualNotesA1[1].source === 'user' &&
        dualNotesA1[1].body === '乙改用户批注',
      `device A converged user-slot update (got ${JSON.stringify(dualNotesA1)})`,
    );

    // B 清空 ai 槽（三态 null）：仅软删该槽，行保留。
    await rt.upsertParagraphHighlight(driverB, {
      highlightId: 'hl-dual',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: null,
      noteSource: 'ai_companion',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await syncBoth();
    const dualNotesA2 = await driverA.getAll(
      `SELECT source, body FROM highlight_notes
        WHERE highlight_id = 'hl-dual' AND deleted_at_ms IS NULL ORDER BY source ASC`,
    );
    check(
      dualNotesA2.length === 1 &&
        dualNotesA2[0].source === 'user' &&
        dualNotesA2[0].body === '乙改用户批注',
      `null clears only the ai_companion slot on device A (got ${JSON.stringify(dualNotesA2)})`,
    );
    const aiSlotA = await driverA.getFirst(
      "SELECT deleted_at_ms FROM highlight_notes WHERE highlight_id = 'hl-dual' AND source = 'ai_companion'",
    );
    check(aiSlotA !== null && aiSlotA.deleted_at_ms !== null, 'cleared ai_companion note row kept with deleted_at_ms');
    const dualTotalA = await driverA.getFirst(
      "SELECT COUNT(*) AS n FROM highlight_notes WHERE highlight_id = 'hl-dual'",
    );
    check(Number(dualTotalA?.n) === 2, 'soft-cleared note slot row is preserved (2 rows total)');

    // A 删除划线 → B 软删高亮与全部批注。
    const del = await rt.softDeleteHighlight(driverA, {
      highlightId: 'hl-dual',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    check(del.deleted === true, 'device A soft deleted highlight');
    await syncBoth();
    const delRowB = await driverB.getFirst('SELECT deleted_at_ms FROM highlights WHERE id = ?', ['hl-dual']);
    check(delRowB?.deleted_at_ms !== null && delRowB?.deleted_at_ms !== undefined,
      'device B highlight soft deleted');
    const activeNotesAfterDel = await driverB.getFirst(
      "SELECT COUNT(*) AS n FROM highlight_notes WHERE highlight_id = 'hl-dual' AND deleted_at_ms IS NULL",
    );
    check(Number(activeNotesAfterDel?.n) === 0, 'device B has no active notes after highlight delete');

    // B 复活划线（带 user 批注）→ A 恢复高亮，ai 槽仍保持已清空。
    await rt.upsertParagraphHighlight(driverB, {
      highlightId: 'hl-dual',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '乙复活批注',
      noteSource: 'user',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await syncBoth();
    const revivedA = await driverA.getFirst(
      'SELECT deleted_at_ms FROM highlights WHERE id = ?',
      ['hl-dual'],
    );
    check(revivedA?.deleted_at_ms === null, 'device A revived highlight (deleted_at_ms NULL)');
    const revivedNotesA = await driverA.getAll(
      `SELECT source, body FROM highlight_notes
        WHERE highlight_id = 'hl-dual' AND deleted_at_ms IS NULL ORDER BY source ASC`,
    );
    check(
      revivedNotesA.length === 1 &&
        revivedNotesA[0].source === 'user' &&
        revivedNotesA[0].body === '乙复活批注',
      `device A revived user slot only (got ${JSON.stringify(revivedNotesA)})`,
    );
    const aPointsDual = await todayPoints(driverA);
    check(aPointsDual === 9, `highlight round trips do not change points (got ${aPointsDual})`);

    /* ---------------- 8. Pull 半途失败：已提交 Push ACK 与第 1 页游标不回滚 ---------------- */
    await syncBoth();
    const cursorBBefore = await rt.readSyncCursor(driverB);
    const countBSyncCursor = cursorBBefore;
    const checkinsBBefore = await countRows(driverB, 'action_checkins');
    const outboxBBefore = await countOutboxRows(driverB);

    await rt.writeBookActionCheckin(driverA, '分页打卡一', { localDate: TODAY, nowMs: clock.nowMs });
    await rt.writeBookActionCheckin(driverA, '分页打卡二', { localDate: TODAY, nowMs: clock.nowMs });
    await rt.writeBookActionCheckin(driverA, '分页打卡三', { localDate: TODAY, nowMs: clock.nowMs });
    await rt.upsertParagraphHighlight(driverA, {
      highlightId: 'hl-late',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '分页用户批注',
      noteSource: 'user',
      isFavorite: true,
      sharedToClub: false,
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    await rt.upsertParagraphHighlight(driverA, {
      highlightId: 'hl-late',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '分页AI批注',
      noteSource: 'ai_companion',
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    check((await rt.countPendingSyncOutbox(driverA)) === 5, 'device A has 5 new events for paged pull');
    const pushed5 = await engineA.syncNow();
    check(pushed5.status === 'synced' && pushed5.pushedEvents === 5,
      `device A pushed 5 events (got ${pushed5.pushedEvents})`);

    // B 先产生一条本地待推事件（验证 Push ACK 在 Pull 失败时已持久化）。
    await rt.upsertParagraphHighlight(driverB, {
      highlightId: 'hl-b-retry',
      bookId: packId,
      chapterIndex: 0,
      paragraphIndex: 1,
      quote: '复述不顺的地方就是理解的缺口。',
      note: '乙重试划线',
      noteSource: 'user',
      isFavorite: true,
      sharedToClub: false,
      localDate: TODAY,
      nowMs: clock.nowMs,
    });
    check((await rt.countPendingSyncOutbox(driverB)) === 1, 'device B has 1 pending event before failed pull');

    transportB.faults.failPullOnCall = transportB.stats.pullCalls + 2;
    const failedPull = await engineB.syncNow();
    transportB.faults.failPullOnCall = null;
    check(failedPull.status === 'offline', `mid-pull failure returns offline (got ${failedPull.status})`);
    check((await rt.countPendingSyncOutbox(driverB)) === 0,
      'Push ACK committed before Pull failure (pending outbox drained)');
    const bRetryRow = await driverB.getFirst(
      'SELECT server_seq FROM highlights WHERE id = ?',
      ['hl-b-retry'],
    );
    check(typeof bRetryRow?.server_seq === 'number' && bRetryRow.server_seq > 0,
      'Push ACK backfilled server_seq on device B own highlight');
    const cursorBAfterFail = await rt.readSyncCursor(driverB);
    check(cursorBAfterFail === countBSyncCursor + 2,
      `device B cursor advanced exactly 2 after page-1 commit (expected ${countBSyncCursor + 2}, got ${cursorBAfterFail})`);
    const checkinsBAfterFail = await countRows(driverB, 'action_checkins');
    check(checkinsBAfterFail === checkinsBBefore + 2,
      `page-1 projected 2 checkins before failure (got +${checkinsBAfterFail - checkinsBBefore})`);
    const hlLateBeforeRetry = await driverB.getFirst('SELECT id FROM highlights WHERE id = ?', ['hl-late']);
    check(hlLateBeforeRetry === null, 'page-2 highlight not yet applied after mid-pull failure');
    check((await countOutboxRows(driverB)) >= outboxBBefore,
      'sync_outbox row count non-decreasing across failed pull');

    // 重试：从已提交游标续传，无重复。
    const retryResult = await engineB.syncNow();
    check(retryResult.status === 'synced', `device B retry after mid-pull failure synced (${retryResult.status})`);
    const cursorBAfterRetry = await rt.readSyncCursor(driverB);
    check(cursorBAfterRetry === countBSyncCursor + 6,
      `device B cursor caught up to +6 after retry (expected ${countBSyncCursor + 6}, got ${cursorBAfterRetry})`);
    const checkinsBAfterRetry = await countRows(driverB, 'action_checkins');
    check(checkinsBAfterRetry === checkinsBBefore + 3,
      `device B applied all 3 checkins after retry (got +${checkinsBAfterRetry - checkinsBBefore})`);
    const dupCheckinsB = await driverB.getFirst(
      'SELECT COUNT(*) - COUNT(DISTINCT client_event_id) AS dup FROM action_checkins',
    );
    check(Number(dupCheckinsB?.dup ?? 0) === 0, 'no duplicate action_checkins after paged retry');
    const lateNotesB = await driverB.getAll(
      `SELECT source, body FROM highlight_notes
        WHERE highlight_id = 'hl-late' AND deleted_at_ms IS NULL ORDER BY source ASC`,
    );
    check(
      lateNotesB.length === 2 &&
        lateNotesB[0].source === 'ai_companion' &&
        lateNotesB[0].body === '分页AI批注' &&
        lateNotesB[1].source === 'user' &&
        lateNotesB[1].body === '分页用户批注',
      `device B applied page-2 highlight notes after retry (got ${JSON.stringify(lateNotesB)})`,
    );

    // 最终收敛：A 拉回 B 的 hl-b-retry，两端与云端一致。
    await syncBoth();
    await syncBoth();
    const finalA = await todayPoints(driverA);
    const finalB = await todayPoints(driverB);
    const finalCloud = await getOverview();
    const finalSummary = await expectedSummary();
    check(
      finalA === 14 && finalB === 14 && finalCloud.dailyPoints === 14 && finalSummary.totalPoints === 14,
      `final converged weekly points = 14 (A=${finalA}, B=${finalB}, cloud=${finalCloud.dailyPoints}, core=${finalSummary.totalPoints})`,
    );
    const hlBRetryOnA = await driverA.getFirst('SELECT id FROM highlights WHERE id = ?', ['hl-b-retry']);
    check(hlBRetryOnA !== null, 'device A pulled B recovery highlight');
    const hlLateOnB = await driverB.getFirst('SELECT id FROM highlights WHERE id = ?', ['hl-late']);
    check(hlLateOnB !== null, 'device B has late highlight after retry');

    /* ---------------- 9. 收尾不变量：无删行 / 不重复封印 / 无明文 Token ---------------- */
    const totalCloudEvents = await cloudEventCount();
    const totalOutboxA = await countOutboxRows(driverA);
    const totalOutboxB = await countOutboxRows(driverB);
    check(totalOutboxA === totalCloudEvents, `device A outbox has all ${totalCloudEvents} events (got ${totalOutboxA})`);
    check(totalOutboxB === totalCloudEvents, `device B outbox has all ${totalCloudEvents} events (got ${totalOutboxB})`);
    check(totalOutboxA >= outboxAHistory, 'device A outbox rows never physically deleted');
    check((await rt.countPendingSyncOutbox(driverA)) === 0 && (await rt.countPendingSyncOutbox(driverB)) === 0,
      'both devices have zero pending outbox at end');
    check(transportA.stats.completeCalls === 1, `device A bootstrap complete never repeated (got ${transportA.stats.completeCalls})`);
    check(transportB.stats.completeCalls === 1, `device B bootstrap complete never repeated (got ${transportB.stats.completeCalls})`);
    const cloudSealsFinal = await env.DB.prepare('SELECT device_id FROM bootstrap_seals WHERE member_id = ?')
      .bind(member.id)
      .all();
    check(cloudSealsFinal.results.length === 2, `cloud has 2 device seals (got ${cloudSealsFinal.results.length})`);

    await scanNoPlaintextToken(driverA, [tokenA, tokenB, boot.json.token], 'device A SQLite');
    await scanNoPlaintextToken(driverB, [tokenA, tokenB, boot.json.token], 'device B SQLite');
    await scanNoPlaintextToken(env.DB, [tokenA, tokenB, boot.json.token], 'cloud SQLite');
    const secretsAKeys = [...secretsA.map.keys()];
    const secretsBKeys = [...secretsB.map.keys()];
    check(
      secretsAKeys.length === 1 &&
        secretsA.map.get(rt.CLUB_SESSION_TOKEN_SECRET) === tokenA &&
        secretsBKeys.length === 1 &&
        secretsB.map.get(rt.CLUB_SESSION_TOKEN_SECRET) === tokenB,
      'session tokens live only in each device secure store',
    );

    const elapsedMs = performance.now() - startedAt;
    return {
      round,
      assertions,
      elapsedMs,
      concurrentMs,
      maxInFlight: sharedStats.maxInFlight,
      weeklyPoints: finalA,
      serverEvents: totalCloudEvents,
      outboxRowsA: totalOutboxA,
      outboxRowsB: totalOutboxB,
    };
  } finally {
    for (const [name, driver] of [['device A', driverA], ['device B', driverB]]) {
      if (driver !== null) {
        try {
          await driver.close();
        } catch (error) {
          console.error(`[warn] failed to close ${name} driver: ${String(error)}`);
        }
      }
    }
    void secretsA;
    void secretsB;
    try {
      env.DB.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(roundDir, { recursive: true, force: true });
    } catch {
      // Windows 下 WAL 临时文件偶尔延迟释放，清理失败不掩盖验证结果
    }
  }
}

async function main() {
  const migrationSql = readCloudMigrationSql();
  const { mod: rt, cleanup } = await loadBundledRuntime();
  const results = [];
  try {
    for (let round = 1; round <= ROUNDS; round += 1) {
      const result = await runRound(round, rt, migrationSql);
      results.push(result);
      console.log(
        `[round ${result.round}/${ROUNDS}] ok | ${result.assertions} assertions | ` +
          `${result.elapsedMs.toFixed(1)} ms | concurrent=${result.concurrentMs.toFixed(1)} ms | ` +
          `maxInFlight=${result.maxInFlight} | weeklyPoints=${result.weeklyPoints} | ` +
          `serverEvents=${result.serverEvents} | outbox=A:${result.outboxRowsA}/B:${result.outboxRowsB}`,
      );
    }
  } finally {
    cleanup();
  }
  const totalAssertions = results.reduce((sum, row) => sum + row.assertions, 0);
  const totalMs = results.reduce((sum, row) => sum + row.elapsedMs, 0);
  console.log('');
  console.log(
    `[ok] verify:sync — ${results.length}/${ROUNDS} fresh-DB rounds passed, ` +
      `${totalAssertions} assertions, ${totalMs.toFixed(1)} ms total`,
  );
}

main().catch((error) => {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`[fail] verify:sync — ${message}`);
  process.exitCode = 1;
});
