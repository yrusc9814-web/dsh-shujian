#!/usr/bin/env node
/**
 * 管理员丢机应急 CLI：为指定活跃成员签发 10 分钟换机转移码（T-M4-B1）。
 *
 * 用法（仓库根目录）：
 *   npm run cloud:issue-transfer -- --member <id> [--local | --remote] [--persist-to <dir>]
 *
 * - 未指定 --remote 时默认 --local；
 * - memberId 严格校验 /^[A-Za-z0-9_-]{1,64}$/ 后才进入任何 SQL；
 * - 通过 wrangler d1 execute --json 查询 / 写库，明文码只在 stdout 打印一次；
 * - 库内只存 SHA-256 hex（64 位小写），与 Worker 端完全一致；
 * - Crockford Base32 8 位码生成与归一化逻辑与 Worker 保持一致。
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// 路径与常量
// ---------------------------------------------------------------------------

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLOUD_APP_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(CLOUD_APP_DIR, '..', '..');

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8;
/** 转移码有效期：10 分钟。 */
const TRANSFER_CODE_TTL_MS = 600_000;
const MEMBER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** CLI 退出码约定。 */
const EXIT_USAGE = 2;
const EXIT_MEMBER_NOT_FOUND = 3;
const EXIT_WRANGLER_FAILED = 4;
const EXIT_SQL_FAILED = 5;

// ---------------------------------------------------------------------------
// 码生成与归一化（与 Worker 端一致）
// ---------------------------------------------------------------------------

/** SHA-256 hex（64 位小写），与 Worker 端 Web Crypto 实现完全一致。 */
function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** 8 位 Crockford Base32 码：每字节 `& 31` 直接映射到字母表（32 是 2^5 的因数，均匀无偏）。 */
function generateCode() {
  const bytes = randomBytes(CODE_LENGTH);
  let raw = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    raw += CODE_ALPHABET[bytes[i] & 31];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

// ---------------------------------------------------------------------------
// wrangler 定位与执行
// ---------------------------------------------------------------------------

/** 依次查找 workspace / 根 node_modules 里的 wrangler bin（避免 npx 网络与 shell 转义问题）。 */
function resolveWranglerBin() {
  const candidates = [
    path.join(CLOUD_APP_DIR, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
    path.join(REPO_ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 执行 `wrangler d1 execute glint-club-db ...`。
 * SQL 通过临时文件 `--file` 传入，彻底绕开 Windows 引号转义；用完即删。
 * 返回 `{ ok, parsed }`；parsed 为稳健提取后的 JSON（兼容数组或 { results } 形态）。
 */
function runD1Execute({ sql, mode, persistTo }) {
  const wranglerBin = resolveWranglerBin();
  if (wranglerBin === null) {
    process.stderr.write('[issue-transfer] 未找到 wrangler（node_modules/wrangler/bin/wrangler.js）。请先 npm install。\n');
    return { ok: false, exitCode: EXIT_WRANGLER_FAILED };
  }

  const args = ['d1', 'execute', 'glint-club-db'];
  args.push(mode === 'remote' ? '--remote' : '--local');
  args.push('--json');
  if (persistTo !== undefined) {
    args.push('--persist-to');
    args.push(persistTo);
  }
  args.push('--file');

  const tempDir = mkdtempSync(path.join(tmpdir(), 'glint-issue-transfer-'));
  const sqlFile = path.join(tempDir, 'statement.sql');
  let stdout = '';
  let stderr = '';
  try {
    writeFileSync(sqlFile, sql, 'utf8');
    args.push(sqlFile);

    const result = spawnSync(process.execPath, [wranglerBin, ...args], {
      cwd: CLOUD_APP_DIR,
      encoding: 'utf8',
      windowsHide: true,
    });
    stdout = result.stdout ?? '';
    stderr = result.stderr ?? '';

    if (result.error !== undefined) {
      process.stderr.write(`[issue-transfer] 无法启动 wrangler：${result.error.message}\n`);
      return { ok: false, exitCode: EXIT_WRANGLER_FAILED };
    }
    if (result.status !== 0) {
      process.stderr.write(`[issue-transfer] wrangler d1 execute 退出码 ${result.status}：\n${stderr || stdout}\n`);
      return { ok: false, exitCode: EXIT_WRANGLER_FAILED };
    }

    const parsed = extractJson(stdout);
    if (parsed === null) {
      process.stderr.write(`[issue-transfer] 无法从 wrangler 输出中提取 JSON：\n${stdout.slice(0, 2000)}\n`);
      return { ok: false, exitCode: EXIT_WRANGLER_FAILED };
    }
    return { ok: true, parsed };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** 从 wrangler 输出稳健提取 JSON：跳过普通日志，寻找首个 `[` 或 `{`。 */
function extractJson(text) {
  const candidates = [];
  const arrayStart = text.indexOf('[');
  const objectStart = text.indexOf('{');
  if (arrayStart !== -1) candidates.push(arrayStart);
  if (objectStart !== -1) candidates.push(objectStart);
  candidates.sort((a, b) => a - b);
  for (const start of candidates) {
    try {
      return JSON.parse(text.slice(start));
    } catch {
      // 尝试下一个起点。
    }
  }
  return null;
}

/** 归一化 d1 execute --json 的输出为 rows 数组（兼容 [{ results }] 与 { results }）。 */
function extractRows(parsed) {
  if (Array.isArray(parsed)) {
    for (let i = parsed.length - 1; i >= 0; i--) {
      const entry = parsed[i];
      if (entry && Array.isArray(entry.results)) return entry.results;
    }
    return [];
  }
  if (parsed && Array.isArray(parsed.results)) return parsed.results;
  return [];
}

// ---------------------------------------------------------------------------
// SQL 构造（memberId 已严格校验为 [A-Za-z0-9_-]，纯安全 ASCII，可安全内联）
// ---------------------------------------------------------------------------

function buildLookupSql(memberId) {
  return `SELECT id, display_name, status FROM members WHERE id = '${memberId}';`;
}

function buildIssueSql({ memberId, codeId, codeHash, expiresAtMs, createdAtMs }) {
  return [
    `UPDATE transfer_codes SET revoked_at_ms = ${createdAtMs} WHERE target_member_id = '${memberId}' AND used_at_ms IS NULL AND revoked_at_ms IS NULL;`,
    `INSERT INTO transfer_codes (id, code_hash, target_member_id, issued_by_type, issued_by_member_id, expires_at_ms, created_at_ms) `
      + `VALUES ('${codeId}', '${codeHash}', '${memberId}', 'cli', NULL, ${expiresAtMs}, ${createdAtMs});`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { member: null, remote: false, persistTo: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--member') {
      const value = argv[i + 1];
      if (value === undefined) {
        process.stderr.write('[issue-transfer] --member 需要一个参数。\n');
        process.exit(EXIT_USAGE);
      }
      options.member = value;
      i++;
    } else if (arg === '--remote') {
      options.remote = true;
    } else if (arg === '--local') {
      options.remote = false;
    } else if (arg === '--persist-to') {
      const value = argv[i + 1];
      if (value === undefined) {
        process.stderr.write('[issue-transfer] --persist-to 需要一个目录参数。\n');
        process.exit(EXIT_USAGE);
      }
      options.persistTo = value;
      i++;
    } else {
      process.stderr.write(`[issue-transfer] 未知参数：${arg}\n`);
      process.exit(EXIT_USAGE);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.member === null) {
    process.stderr.write('用法：npm run cloud:issue-transfer -- --member <id> [--local | --remote] [--persist-to <dir>]\n');
    process.exit(EXIT_USAGE);
  }
  if (!MEMBER_ID_PATTERN.test(options.member)) {
    process.stderr.write('[issue-transfer] --member 只允许 1-64 位字母、数字、下划线或连字符。\n');
    process.exit(EXIT_USAGE);
  }

  const mode = options.remote ? 'remote' : 'local';
  const nowMs = Date.now();
  const expiresAtMs = nowMs + TRANSFER_CODE_TTL_MS;

  // 1) 确认目标成员存在且 active。
  const lookup = runD1Execute({ sql: buildLookupSql(options.member), mode, persistTo: options.persistTo });
  if (!lookup.ok) {
    process.exit(lookup.exitCode);
  }
  const rows = extractRows(lookup.parsed);
  const member = rows.find((row) => row && row.id === options.member);
  if (member === undefined) {
    process.stderr.write(`[issue-transfer] 成员不存在：${options.member}\n`);
    process.exit(EXIT_MEMBER_NOT_FOUND);
  }
  if (member.status !== 'active') {
    process.stderr.write(`[issue-transfer] 成员当前状态为 ${member.status}，只有 active 成员可以签发转移码。\n`);
    process.exit(EXIT_MEMBER_NOT_FOUND);
  }

  // 2) 作废旧未用转移码并写入新码（只存 SHA-256 hex，与 Worker 端一致：
  //    哈希输入为无横线 8 位规范形式）。
  const code = generateCode();
  const codeHash = sha256Hex(code.replace('-', ''));
  const codeId = crypto.randomUUID();
  const issue = runD1Execute({
    sql: buildIssueSql({ memberId: options.member, codeId, codeHash, expiresAtMs, createdAtMs: nowMs }),
    mode,
    persistTo: options.persistTo,
  });
  if (!issue.ok) {
    process.exit(issue.exitCode);
  }

  // 3) 输出明文码与过期时间。
  const expiresIso = new Date(expiresAtMs).toISOString();
  process.stdout.write(`转移码：${code}\n`);
  process.stdout.write(`成员：${options.member}（${member.display_name ?? ''}）\n`);
  process.stdout.write(`过期时间：${expiresIso}（${expiresAtMs} ms）\n`);
  process.stdout.write('请在 10 分钟内于新设备输入该码完成换机。\n');
}

/** 仅直接执行时运行主流程；导出内部函数便于单测。 */
const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

export { extractJson, extractRows, generateCode, sha256Hex };

if (isDirectRun) {
  main();
}
