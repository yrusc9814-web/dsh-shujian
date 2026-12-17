/**
 * Shared helpers for the cloud auth test suite (T-M4-B1).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { D1Stub } from './d1-stub.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
/** apps/cloud/tests/helpers -> apps/cloud */
export const CLOUD_DIR = resolve(dirname(THIS_FILE), '..', '..');
/** repo root */
export const REPO_ROOT = resolve(CLOUD_DIR, '..', '..');
/** apps/cloud/src/index.ts (the Worker source) */
const INDEX_TS = join(CLOUD_DIR, 'src', 'index.ts');

/**
 * Full schema of migrations/*.sql (all migration files, applied in filename order)
 * as a single SQL string.
 */
export function readMigrationSql() {
  const migrationsDir = join(CLOUD_DIR, 'migrations');
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  return files.map((name) => readFileSync(join(migrationsDir, name), 'utf8')).join('\n');
}

/**
 * Create an isolated environment: a fresh temp dir holding a SQLite file
 * seeded with the full migration set, plus a `createCloudApp` bound to it.
 *
 * @param {(ms: number) => number} now injected clock
 * @param {{ bootstrapSecret?: string, bookPacks?: unknown, bookPacksBackend?: string }} [options]
 */
export function createTestEnv(now, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'glint-cloud-test-'));
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'club.sqlite');
  const migrationSql = readMigrationSql();
  const db = new D1Stub(dbPath, { migrationSql });
  let appPromise = null;
  const loadApp = async () => {
    if (appPromise === null) {
      appPromise = import(INDEX_TS).then((mod) => mod.createCloudApp({ now }));
    }
    return appPromise;
  };
  return {
    dir,
    dbPath,
    db,
    /** Promise<Hono app> */
    app: loadApp,
    env: {
      DB: db,
      BOOTSTRAP_ADMIN_SECRET: options.bootstrapSecret ?? '',
      // 仅在显式传入书包存储时绑定 BOOK_PACKS（未传入时保持 503 场景可测）。
      ...(options.bookPacks !== undefined ? { BOOK_PACKS: options.bookPacks } : {}),
      // 仅在显式传入后端选择时设置 BOOK_PACKS_BACKEND（未传入时保持未配置 503 场景可测）。
      ...(options.bookPacksBackend !== undefined ? { BOOK_PACKS_BACKEND: options.bookPacksBackend } : {}),
    },
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** SHA-256 hex via Web Crypto, matching the Worker implementation. */
export async function sha256HexWebCrypto(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Crockford normalization mirroring the Worker (uppercase, O->0, I/L->1, strip separators). */
export function normalizeCodeLikeWorker(input) {
  return input
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replaceAll('O', '0')
    .replaceAll('I', '1')
    .replaceAll('L', '1');
}

/** POST helper returning parsed JSON + status. */
export async function postJson(app, path, body, env, headers = {}) {
  const request = new Request(`https://cloud.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await app.request(request, undefined, env);
  let json = null;
  try {
    json = await res.json();
  } catch {
    // no body
  }
  return { status: res.status, json };
}

export async function getJson(app, path, env, headers = {}) {
  const request = new Request(`https://cloud.test${path}`, { headers });
  const res = await app.request(request, undefined, env);
  let json = null;
  try {
    json = await res.json();
  } catch {
    // no body
  }
  return { status: res.status, json };
}

export async function deleteJson(app, path, env, headers = {}) {
  const request = new Request(`https://cloud.test${path}`, { method: 'DELETE', headers });
  const res = await app.request(request, undefined, env);
  let json = null;
  try {
    json = await res.json();
  } catch {
    // no body
  }
  return { status: res.status, json };
}

/** Bearer auth header. */
export function bearer(token) {
  return { Authorization: `Bearer ${token}` };
}

/**
 * Bootstrap a club (admin) with the given secret and return the session.
 * The clock must already be set to the desired `now` before calling.
 */
export async function bootstrapAdmin(envState, clubName = '测试书院', adminName = '院长') {
  const app = await envState.app();
  const res = await postJson(app, '/api/v1/auth/bootstrap', {
    bootstrapSecret: envState.env.BOOTSTRAP_ADMIN_SECRET,
    clubName,
    adminDisplayName: adminName,
  }, envState.env);
  if (res.status !== 200) {
    throw new Error(`bootstrap failed: ${res.status} ${JSON.stringify(res.json)}`);
  }
  return res.json;
}

/**
 * Full setup: bootstrap club + optionally create a member via invite code.
 * Returns { adminToken, memberId(s), invite } etc.
 */
export async function setupClubWithMember(envState, memberName = '成员甲') {
  const nowMs = envState.nowMs;
  const admin = await bootstrapAdmin(envState);
  const app = await envState.app();
  const inviteRes = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
  if (inviteRes.status !== 200) {
    throw new Error(`invite issue failed: ${inviteRes.status} ${JSON.stringify(inviteRes.json)}`);
  }
  const redeemRes = await postJson(app, '/api/v1/auth/redeem-invite', {
    code: inviteRes.json.code,
    displayName: memberName,
  }, envState.env);
  if (redeemRes.status !== 200) {
    throw new Error(`invite redeem failed: ${redeemRes.status} ${JSON.stringify(redeemRes.json)}`);
  }
  return { admin, invite: inviteRes.json, member: redeemRes.json };
}

/** Locate the wrangler bin (workspace first, then repo root). */
export function resolveWranglerBin() {
  const candidates = [
    join(CLOUD_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
    join(REPO_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('wrangler bin not found; run npm install first');
}

/** Find *.sqlite files under a directory (recursive). */
export function findSqliteFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdir(current);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(join(current, entry.name));
      else if (entry.isFile() && entry.name.endsWith('.sqlite')) out.push(join(current, entry.name));
    }
  }
  return out;
}

function readdir(dir) {
  return readdirSync(dir, { withFileTypes: true });
}

/** Dump every cell of every user table as strings (zero-plaintext assertions). */
export function dumpAllCells(rawDb) {
  const tables = rawDb
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name);
  const cells = [];
  const details = [];
  for (const table of tables) {
    const columns = rawDb.prepare(`PRAGMA table_info(${JSON.stringify(table).slice(1, -1)})`).all();
    const colNames = columns.map((column) => column.name);
    const rows = rawDb.prepare(`SELECT * FROM "${table}"`).all();
    for (const row of rows) {
      for (const col of colNames) {
        const value = row[col];
        if (value === null || value === undefined) continue;
        cells.push(String(value));
      }
    }
    details.push({ table, colNames, rowCount: rows.length });
  }
  return { tables, cells, details };
}
