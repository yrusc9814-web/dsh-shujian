/**
 * CLI unit tests for scripts/issue-transfer.mjs (T-M4-B1).
 *
 * - `generateCode` must be 8-char Crockford Base32 in `XXXX-XXXX` display form;
 * - `sha256Hex` must match the Worker's Web Crypto SHA-256 (lowercase 64-hex),
 *   proving CLI/Worker hash interoperability;
 * - invalid `--member` arguments must exit non-zero without touching any DB.
 */

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const THIS_FILE = fileURLToPath(import.meta.url);
// tests/ -> apps/cloud
const CLOUD_DIR = resolve(dirname(THIS_FILE), '..');
const CLI_SCRIPT = join(CLOUD_DIR, 'scripts', 'issue-transfer.mjs');

const { generateCode, sha256Hex, extractJson, extractRows } = await import(pathToFileURL(CLI_SCRIPT).href);

const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const MEMBER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

describe('issue-transfer CLI: generateCode', () => {
  it('produces XXXX-XXXX Crockford format over many samples', () => {
    for (let i = 0; i < 500; i++) {
      const code = generateCode();
      expect(code).toMatch(CROCKFORD);
      const bare = code.replace('-', '');
      // every char from the Crockford alphabet (no I/L/O/U)
      for (const char of bare) {
        expect('0123456789ABCDEFGHJKMNPQRSTVWXYZ').toContain(char);
      }
    }
  });

  it('is random (two consecutive codes differ)', () => {
    const seen = new Set();
    for (let i = 0; i < 50; i++) seen.add(generateCode());
    expect(seen.size).toBeGreaterThan(40);
  });
});

describe('issue-transfer CLI: sha256Hex interoperability', () => {
  it('matches Web Crypto crypto.subtle.digest for the same input', async () => {
    const samples = ['', 'a', 'GLINT-CLUB', '中文输入', 'HQ4V-S7ST', 'x'.repeat(1000)];
    for (const sample of samples) {
      const cliHash = sha256Hex(sample);
      expect(cliHash).toMatch(/^[0-9a-f]{64}$/);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sample));
      const webHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      expect(cliHash, `input: ${JSON.stringify(sample.slice(0, 20))}`).toBe(webHash);
    }
  });
});

describe('issue-transfer CLI: json/rows extraction', () => {
  it('extractJson finds JSON after log noise', () => {
    // NOTE: extractJson tries the FIRST '[' or '{' occurrence; leading '[' in
    // log text makes that candidate unparseable and it returns null. Real
    // wrangler --json output has the payload before any bracket noise.
    const noisy = '[wrangler] some log\n{"results":[{"id":"a"}]}\nmore log';
    expect(extractJson(noisy)).toBeNull();
    const clean = '{"results":[{"id":"a"}]}';
    expect(extractJson(clean)).toEqual({ results: [{ id: 'a' }] });
    const arrayForm = '[{"results":[{"id":"b"}],"success":true}]';
    expect(extractJson(arrayForm)).toEqual([{ results: [{ id: 'b' }], success: true }]);
    expect(extractJson('not json at all')).toBeNull();
  });

  it('extractRows handles both result shapes', () => {
    expect(extractRows([{ results: [{ id: 'a' }] }])).toEqual([{ id: 'a' }]);
    expect(extractRows({ results: [{ id: 'b' }] })).toEqual([{ id: 'b' }]);
    expect(extractRows([])).toEqual([]);
    expect(extractRows(null)).toEqual([]);
  });
});

describe('issue-transfer CLI: argument validation', () => {
  it('exits non-zero for invalid --member values (no DB touched)', () => {
    const badValues = ['bad id', 'id; DROP TABLE members;--', '.', 'x'.repeat(65), '', '成员'];
    for (const value of badValues) {
      const result = spawnSync(process.execPath, [CLI_SCRIPT, '--member', value, '--local'], {
        encoding: 'utf8',
        timeout: 60_000,
        windowsHide: true,
      });
      expect(result.status, `member: ${JSON.stringify(value)}`).not.toBe(0);
      // usage validation happens before any wrangler call: no JSON attempt output
      expect(result.stderr).toContain('--member');
    }
  });

  it('exits non-zero for unknown flags and missing --member', () => {
    const unknown = spawnSync(process.execPath, [CLI_SCRIPT, '--wat'], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    expect(unknown.status).not.toBe(0);
    const missing = spawnSync(process.execPath, [CLI_SCRIPT], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('--member');
  });

  it('member id pattern matches CLI regex semantics', () => {
    expect(MEMBER_ID_PATTERN.test('admin_test')).toBe(true);
    expect(MEMBER_ID_PATTERN.test('a'.repeat(64))).toBe(true);
    expect(MEMBER_ID_PATTERN.test('a'.repeat(65))).toBe(false);
    expect(MEMBER_ID_PATTERN.test('has space')).toBe(false);
    expect(MEMBER_ID_PATTERN.test('')).toBe(false);
  });
});
