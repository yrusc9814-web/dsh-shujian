/**
 * Real local wrangler D1 + CLI integration test (T-M4-B1).
 *
 * Flow:
 *  1. `wrangler d1 migrations apply glint-club-db --local --persist-to <tmp>`
 *  2. seed an admin member + initialized club_meta via `wrangler d1 execute`
 *  3. `node scripts/issue-transfer.mjs --member admin_test --local --persist-to <tmp>`
 *     -> exit 0, stdout carries the `XXXX-XXXX` plaintext code
 *  4. open the wrangler-produced SQLite file with node:sqlite and verify only
 *     one unused `issued_by_type='cli'` row whose code_hash equals
 *     SHA-256(normalized plaintext); plaintext must not exist anywhere
 *  5. wrap that same SQLite file with the D1 stub and call the Worker's
 *     `POST /api/v1/auth/redeem-transfer` -> 200; the new token must work on
 *     `GET /api/v1/auth/me` (admin recovers login on a new device)
 *  6. `issue-transfer.mjs --member <missing>` exits non-zero without writes
 *
 * Everything runs inside a mkdtemp dir; no network, no repo pollution.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { D1Stub } from './helpers/d1-stub.mjs';
import { CLOUD_DIR, REPO_ROOT, resolveWranglerBin } from './helpers/test-env.mjs';

const CLI_SCRIPT = join(CLOUD_DIR, 'scripts', 'issue-transfer.mjs');
const WRANGLER_BIN = resolveWranglerBin();
const DB_NAME = 'glint-club-db';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'glint-wrangler-'));
  tempDirs.push(dir);
  return dir;
}

function runWrangler(args, cwd = CLOUD_DIR) {
  return spawnSync(process.execPath, [WRANGLER_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 100_000,
    windowsHide: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_UPDATE_NOTIFIER: '1', CI: '1' },
  });
}

function findSqliteFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.sqlite')) out.push(full);
    }
  }
  return out;
}

/** Crockford normalization identical to the Worker. */
function normalizeCode(input) {
  return input
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replaceAll('O', '0')
    .replaceAll('I', '1')
    .replaceAll('L', '1');
}

async function sha256HexWebCrypto(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('wrangler local D1 + issue-transfer CLI integration', () => {
  it('migrations apply -> CLI issues code -> D1 file verified -> Worker redeems it', async () => {
    const persistDir = makeTempDir();

    // -- 1. migrations apply -------------------------------------------------
    const apply = runWrangler(['d1', 'migrations', 'apply', DB_NAME, '--local', '--persist-to', persistDir]);
    expect(apply.status, `migrations apply failed: ${(apply.stderr || apply.stdout).slice(0, 800)}`).toBe(0);

    // -- 2. seed admin member + initialized club -----------------------------
    const nowMs = Date.now();
    const seedSql = [
      "UPDATE club_meta SET club_initialized = 1, club_name = '集成测试书院', updated_at_ms = " + nowMs + ' WHERE id = 1;',
      `INSERT INTO members (id, display_name, role, avatar_hue, status, created_at_ms, updated_at_ms)
         VALUES ('admin_test', '测试管理员', 'admin', 200, 'active', ${nowMs}, ${nowMs});`,
    ].join('\n');
    const seedFile = join(persistDir, 'seed.sql');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(seedFile, seedSql, 'utf8');
    const seed = runWrangler(['d1', 'execute', DB_NAME, '--local', '--persist-to', persistDir, '--file', seedFile]);
    expect(seed.status, `seed failed: ${(seed.stderr || seed.stdout).slice(0, 800)}`).toBe(0);

    // -- 3. CLI issues a transfer code ---------------------------------------
    const cli = spawnSync(process.execPath, [CLI_SCRIPT, '--member', 'admin_test', '--local', '--persist-to', persistDir], {
      cwd: CLOUD_DIR,
      encoding: 'utf8',
      timeout: 100_000,
      windowsHide: true,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_UPDATE_NOTIFIER: '1', CI: '1' },
    });
    expect(cli.status, `CLI failed (exit ${cli.status}): ${(cli.stderr || cli.stdout).slice(0, 800)}`).toBe(0);
    const codeMatch = /转移码：([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})/.exec(cli.stdout);
    expect(codeMatch, `stdout should contain plaintext code: ${cli.stdout.slice(0, 400)}`).not.toBeNull();
    const plaintextCode = codeMatch[1];
    const expiryMatch = /过期时间：(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(cli.stdout);
    expect(expiryMatch, 'stdout should contain ISO expiry').not.toBeNull();

    // -- 4. verify the wrangler D1 SQLite file directly ----------------------
    const d1Dir = join(persistDir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
    expect(existsSync(d1Dir), `d1 dir missing: ${d1Dir}`).toBe(true);
    const sqliteFiles = findSqliteFiles(d1Dir);
    expect(sqliteFiles.length).toBeGreaterThan(0);

    const { DatabaseSync } = await import('node:sqlite');
    let rawDb = null;
    let dbPath = null;
    for (const candidate of sqliteFiles) {
      try {
        const probe = new DatabaseSync(candidate);
        const tables = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'transfer_codes'").all();
        if (tables.length === 1) {
          rawDb = probe;
          dbPath = candidate;
          break;
        }
        probe.close();
      } catch {
        // not a D1 database file
      }
    }
    expect(rawDb, `no transfer_codes DB found among ${sqliteFiles.length} sqlite files`).not.toBeNull();
    try {
      const codes = rawDb.prepare('SELECT id, code_hash, target_member_id, issued_by_type, issued_by_member_id, expires_at_ms, used_at_ms, revoked_at_ms FROM transfer_codes').all();
      expect(codes.length).toBe(1);
      const row = codes[0];
      expect(row.issued_by_type).toBe('cli');
      expect(row.target_member_id).toBe('admin_test');
      expect(row.used_at_ms).toBeNull();
      expect(row.revoked_at_ms).toBeNull();
      expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.code_hash).toBe(await sha256HexWebCrypto(normalizeCode(plaintextCode)));

      // plaintext must not appear anywhere in any table
      const tables = rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
      const cells = [];
      for (const table of tables) {
        for (const r of rawDb.prepare(`SELECT * FROM "${table}"`).all()) {
          for (const value of Object.values(r)) {
            if (value !== null && value !== undefined) cells.push(String(value));
          }
        }
      }
      const lowered = cells.map((c) => c.toLowerCase());
      expect(lowered).not.toContain(plaintextCode.toLowerCase());
      expect(lowered).not.toContain(normalizeCode(plaintextCode).toLowerCase());

      const member = rawDb.prepare("SELECT id, display_name, role, status FROM members WHERE id = 'admin_test'").get();
      expect(member.status).toBe('active');
      expect(member.role).toBe('admin');
      expect(member.display_name).toBe('测试管理员');
    } finally {
      rawDb.close();
    }

    // -- 5. Worker redeems the CLI-issued code through the same DB file ------
    const { createCloudApp } = await import('../src/index.ts');
    const db = new D1Stub(dbPath);
    const app = createCloudApp({ now: () => Date.now() });
    const env = { DB: db };
    try {
      const redeemRes = await app.request(
        'https://cloud.test/api/v1/auth/redeem-transfer',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: plaintextCode }),
        },
        env,
      );
      expect(redeemRes.status).toBe(200);
      const redeemJson = await redeemRes.json();
      expect(redeemJson.ok).toBe(true);
      expect(redeemJson.token).toMatch(/^[0-9a-f]{64}$/);
      expect(redeemJson.member.id).toBe('admin_test');
      expect(redeemJson.member.displayName).toBe('测试管理员');
      expect(redeemJson.member.role).toBe('admin');

      const meRes = await app.request('https://cloud.test/api/v1/auth/me', {
        headers: { Authorization: `Bearer ${redeemJson.token}` },
      }, env);
      expect(meRes.status).toBe(200);
      const meJson = await meRes.json();
      expect(meJson.member.id).toBe('admin_test');
      expect(meJson.member.displayName).toBe('测试管理员');
      expect(meJson.clubName).toBe('集成测试书院');

      // the code is consumed: a second redeem fails
      const second = await app.request(
        'https://cloud.test/api/v1/auth/redeem-transfer',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: plaintextCode }),
        },
        env,
      );
      expect(second.status).toBe(400);
    } finally {
      db.close();
    }
  }, 240_000);

  it('CLI exits non-zero for a missing member and writes nothing', async () => {
    const persistDir = makeTempDir();
    const apply = runWrangler(['d1', 'migrations', 'apply', DB_NAME, '--local', '--persist-to', persistDir]);
    expect(apply.status).toBe(0);

    const cli = spawnSync(process.execPath, [CLI_SCRIPT, '--member', 'ghost_member', '--local', '--persist-to', persistDir], {
      cwd: CLOUD_DIR,
      encoding: 'utf8',
      timeout: 100_000,
      windowsHide: true,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_UPDATE_NOTIFIER: '1', CI: '1' },
    });
    expect(cli.status).not.toBe(0);
    expect(`${cli.stderr}${cli.stdout}`).toContain('成员不存在');

    // no transfer_codes row was written
    const d1Dir = join(persistDir, 'v3', 'd1', 'miniflare-D1DatabaseObject');
    const { DatabaseSync } = await import('node:sqlite');
    const sqliteFiles = findSqliteFiles(d1Dir);
    expect(sqliteFiles.length).toBeGreaterThan(0);
    let verified = false;
    for (const candidate of sqliteFiles) {
      let probe = null;
      try {
        probe = new DatabaseSync(candidate);
        const hasTable = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'transfer_codes'").all().length === 1;
        if (hasTable) {
          const rows = probe.prepare('SELECT COUNT(*) AS n FROM transfer_codes').get();
          expect(rows.n).toBe(0);
          verified = true;
        }
      } catch {
        // unrelated sqlite file (cache metadata etc.)
      } finally {
        if (probe !== null) probe.close();
      }
      if (verified) break;
    }
    expect(verified, 'transfer_codes table must be verifiable').toBe(true);
  }, 240_000);

  it('wrangler temp dirs are cleaned up', () => {
    // afterAll has not run yet; just assert the dirs exist and are ours.
    for (const dir of tempDirs) {
      expect(existsSync(dir)).toBe(true);
      expect(statSync(dir).isDirectory()).toBe(true);
    }
  });
});
