/**
 * Glint Cloud Worker — 私有书院鉴权 / 换机 / 管理 API（T-M4-B1）。
 *
 * 安全铁律：
 * - 库内只保存 90 天 Bearer Token、8 位邀请码、8 位转移码的 SHA-256 hex（64 位小写），
 *   任何明文 Token / 明文码只出现在签发响应里，绝不落盘；
 * - 密码学操作统一使用全局 Web Crypto（Node >= 24 与 Cloudflare Workers 均可用）；
 * - 8 位码使用 Crockford Base32 字母表（无 I / L / O / U），生成与归一化两侧一致；
 * - 全局滑动窗口防穷举：邀请码与转移码共享失败计数，第 20 次失败立即熔断 1 小时。
 *
 * 架构红线：文案只从 `@glint/core/copy` 引用；积分规则不得在本应用内重复定义。
 */

import { EMPTY_STATE_COPY_MAP, ERROR_COPY_MAP, getErrorCopy } from '@glint/core/copy';
import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** Crockford Base32 字母表（32 字符，不含 I / L / O / U）。 */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** 8 位码长度。 */
const CODE_LENGTH = 8;
/** 90 天会话有效期（毫秒）。 */
const SESSION_TTL_MS = 90 * 86_400_000;
/** 转移码有效期：10 分钟。 */
const TRANSFER_CODE_TTL_MS = 600_000;
/** 邀请码有效期：24 小时。 */
const INVITE_CODE_TTL_MS = 24 * 3_600_000;
/** 全局防穷举滑动窗口：1 小时。 */
const RATE_LIMIT_WINDOW_MS = 3_600_000;
/** 窗口内允许的最大失败次数；第 20 次失败即熔断。 */
const RATE_LIMIT_MAX_FAILURES = 20;
/** 成员 id 最大长度。 */
const MEMBER_ID_MAX_LENGTH = 64;
/** displayName / clubName / note 的长度上限。 */
const DISPLAY_NAME_MAX_LENGTH = 40;
const CLUB_NAME_MAX_LENGTH = 40;
const NOTE_MAX_LENGTH = 120;
const DEVICE_LABEL_MAX_LENGTH = 60;
/** 文案：会话失效。 */
const SESSION_ENDED_COPY = ERROR_COPY_MAP['auth.session_ended'];

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** Worker 绑定环境。 */
export interface CloudEnv {
  DB: D1Database;
  /** 书包对象存储（后续任务使用，本任务不触碰）。 */
  BOOK_PACKS?: R2Bucket;
  /** 建院密钥；未配置 / 为空时 bootstrap 一律 403。 */
  BOOTSTRAP_ADMIN_SECRET?: string;
}

/** createCloudApp 可注入的运行时依赖。 */
export interface CloudAppOptions {
  /** 返回当前毫秒时间戳，默认 Date.now（测试注入固定时钟）。 */
  now?: () => number;
}

/** invite_codes 行（不含明文码与哈希）。 */
interface InviteCodeMetaRow {
  id: string;
  note: string | null;
  created_by_member_id: string;
  expires_at_ms: number;
  created_at_ms: number;
}

/** Hono 环境：Bindings 为 CloudEnv，Variables 存放时钟与鉴权中间件注入的会话信息。 */
type AppEnv = {
  Bindings: CloudEnv;
  Variables: {
    now: () => number;
    authMemberId: string;
    authSessionId: string;
    authRole: 'admin' | 'member';
  };
};

/** 统一错误响应体。 */
interface ErrorBody {
  ok: false;
  errorCode: string;
  message: string;
  lockedUntilMs?: number;
}

// ---------------------------------------------------------------------------
// 统一错误响应
// ---------------------------------------------------------------------------

/**
 * 统一错误 JSON：`{ ok: false, errorCode, message, lockedUntilMs? }`。
 * `errorCode` 必须是文案总表中的码（bootstrap 场景的 `auth.bootstrap_forbidden` 除外），
 * message 取自 `@glint/core/copy` 的中文文案。
 */
function errorResponse(status: number, errorCode: string, lockedUntilMs?: number): Response {
  const knownCopy = errorCode in ERROR_COPY_MAP ? getErrorCopy(errorCode as keyof typeof ERROR_COPY_MAP) : null;
  const body: ErrorBody = {
    ok: false,
    errorCode,
    // bootstrap_forbidden 不在文案总表，回退到会话失效文案。
    message: knownCopy !== null ? knownCopy.message : SESSION_ENDED_COPY.message,
  };
  if (lockedUntilMs !== undefined) body.lockedUntilMs = lockedUntilMs;
  return Response.json(body, { status });
}

// ---------------------------------------------------------------------------
// 哈希与 8 位 Crockford Base32 码
// ---------------------------------------------------------------------------

/** 字节转小写 hex。 */
function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** hex 转 Uint8Array（要求合法偶数长度 hex）。 */
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)!;
  }
  return out;
}

/** SHA-256 hex（64 位小写），Node 与 Workers 均可用全局 crypto.subtle。 */
async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/** 64 位 hex 随机 Token（32 字节 = 256 bit 熵）。 */
function generateTokenHex(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * 8 位 Crockford Base32 码：每字节 `& 31` 直接映射到字母表。
 * 32 是 2^5 的因数，`& 31` 均匀无偏，无需拒绝采样。
 * 返回原始 8 位（无横线）；哈希入库时同样使用该无横线形式，
 * 与兑换路径 `normalizeCode` 的输出保持一致。
 */
function generateCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  let raw = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    raw += CODE_ALPHABET[(bytes[i] ?? 0) & 31];
  }
  return raw;
}

/** `XXXX-XXXX` 展示格式。 */
function formatCode(raw: string): string {
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * 输入归一化：去所有空白与连字符、转大写、O→0、I/L→1。
 * 归一化后必须恰为 8 位合法 Crockford 字符（U 等非法字符判无效）。
 */
function normalizeCode(input: string): string | null {
  const cleaned = input
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replaceAll('O', '0')
    .replaceAll('I', '1')
    .replaceAll('L', '1');
  if (cleaned.length !== CODE_LENGTH) return null;
  for (const char of cleaned) {
    if (!CODE_ALPHABET.includes(char)) return null;
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

/** 非空且长度合理的文本（按 UTF-16 code unit 计）。 */
function isValidText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

/** avatarHue 必须是 0-360 的有限数字。 */
function isValidAvatarHue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 360;
}

/** Bearer Token 提取；只接受可见 ASCII 且长度 32-128。 */
function extractBearerToken(headerValue: string | undefined): string | null {
  if (headerValue === undefined) return null;
  const match = /^Bearer\s+([\x21-\x7e]{32,128})$/.exec(headerValue);
  return match?.[1] ?? null;
}

/** 读取并解析 JSON 请求体；失败或非对象返回 null。 */
async function readJsonBody(req: { json: () => Promise<unknown> }): Promise<Record<string, unknown> | null> {
  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 鉴权中间件
// ---------------------------------------------------------------------------

function requireAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = extractBearerToken(c.req.header('Authorization'));
    const now = c.var.now();
    if (token === null) {
      return errorResponse(401, 'auth.session_ended');
    }
    const tokenHash = await sha256Hex(token);
    const session = await c.env.DB.prepare(
      'SELECT s.id AS session_id, s.member_id AS member_id, s.expires_at_ms AS expires_at_ms, '
        + 'm.status AS member_status, m.role AS member_role '
        + 'FROM sessions AS s INNER JOIN members AS m ON m.id = s.member_id WHERE s.token_hash = ?',
    )
      .bind(tokenHash)
      .first<{ session_id: string; member_id: string; expires_at_ms: number; member_status: string; member_role: string }>();
    if (
      session === null ||
      session.expires_at_ms <= now ||
      session.member_status !== 'active' ||
      (session.member_role !== 'admin' && session.member_role !== 'member')
    ) {
      return errorResponse(401, 'auth.session_ended');
    }
    // 滑动续期：每次成功鉴权都会把会话续到 90 天后。
    await c.env.DB.prepare('UPDATE sessions SET expires_at_ms = ?, last_seen_at_ms = ? WHERE id = ?')
      .bind(now + SESSION_TTL_MS, now, session.session_id)
      .run();
    c.set('authMemberId', session.member_id);
    c.set('authSessionId', session.session_id);
    c.set('authRole', session.member_role === 'admin' ? 'admin' : 'member');
    await next();
  };
}

function requireAdmin(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.get('authRole') !== 'admin') {
      // 权限边界复用会话失效文案（文案总表中无单独的权限错误码）。
      return errorResponse(403, 'auth.session_ended');
    }
    await next();
  };
}

// ---------------------------------------------------------------------------
// 兑换共享：全局滑动窗口防穷举（邀请码 + 转移码共用）
// ---------------------------------------------------------------------------

/** 兑换前熔断预检：命中则直接 429，不验证也不消耗任何码。 */
async function ensureNotRateLocked(db: D1Database, now: number): Promise<Response | null> {
  const meta = await db
    .prepare('SELECT redeem_locked_until_ms FROM club_meta WHERE id = 1')
    .first<{ redeem_locked_until_ms: number }>();
  if (meta !== null && meta.redeem_locked_until_ms > now) {
    return errorResponse(429, 'auth.temp_locked', meta.redeem_locked_until_ms);
  }
  const windowRow = await db
    .prepare('SELECT COUNT(*) AS failures FROM rate_limit_failures WHERE failed_at_ms > ?')
    .bind(now - RATE_LIMIT_WINDOW_MS)
    .first<{ failures: number }>();
  if ((windowRow?.failures ?? 0) >= RATE_LIMIT_MAX_FAILURES) {
    const lockedUntilMs = now + RATE_LIMIT_WINDOW_MS;
    await db.prepare('UPDATE club_meta SET redeem_locked_until_ms = ?, updated_at_ms = ? WHERE id = 1').bind(lockedUntilMs, now).run();
    return errorResponse(429, 'auth.temp_locked', lockedUntilMs);
  }
  return null;
}

/**
 * 兑换失败记一次。窗口 `(now - 1h, now]` 内失败总数达到 20 时立即熔断并返回 429；
 * 前 19 次返回 null，由调用方返回具体码类别的 400。
 */
async function recordRedeemFailure(db: D1Database, now: number): Promise<Response | null> {
  const results = await db.batch([
    db.prepare('INSERT INTO rate_limit_failures (failed_at_ms) VALUES (?)').bind(now),
    db
      .prepare(
        'UPDATE club_meta SET redeem_locked_until_ms = CASE WHEN '
          + '(SELECT COUNT(*) FROM rate_limit_failures WHERE failed_at_ms > ?) >= ? THEN ? ELSE redeem_locked_until_ms END, '
          + 'updated_at_ms = ? WHERE id = 1',
      )
      .bind(now - RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_FAILURES, now + RATE_LIMIT_WINDOW_MS, now),
    db
      .prepare('SELECT COUNT(*) AS failures FROM rate_limit_failures WHERE failed_at_ms > ?')
      .bind(now - RATE_LIMIT_WINDOW_MS),
  ]);
  const countResult = results[2] as D1Result<{ failures: number }> | undefined;
  const failures = countResult?.results?.[0]?.failures ?? 0;
  if (failures >= RATE_LIMIT_MAX_FAILURES) {
    const lockedUntilMs = now + RATE_LIMIT_WINDOW_MS;
    return errorResponse(429, 'auth.temp_locked', lockedUntilMs);
  }
  return null;
}

/** 设备标签：字符串则截断保存，否则 null。 */
function normalizeDeviceLabel(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, DEVICE_LABEL_MAX_LENGTH) : null;
}

// ---------------------------------------------------------------------------
// 应用工厂
// ---------------------------------------------------------------------------

/**
 * 创建书院鉴权应用。`now` 可注入固定时钟（测试用），默认 Date.now。
 * 默认导出 `createCloudApp()` 的 Hono 实例即 Worker `fetch` 入口。
 */
export function createCloudApp(options: CloudAppOptions = {}) {
  const now = options.now ?? Date.now;

  const app = new Hono<AppEnv>();

  // 注入时钟（含默认实例），所有 handler 通过 c.var.now() 取时间。
  app.use('*', async (c, next) => {
    c.set('now', now);
    await next();
  });

  // -- 健康检查 -------------------------------------------------------------
  app.get('/health', (c) =>
    c.json({
      ok: true,
      service: 'glint-cloud',
      copyCatalog: {
        errors: Object.keys(ERROR_COPY_MAP).length,
        emptyStates: Object.keys(EMPTY_STATE_COPY_MAP).length,
      },
    }),
  );

  // -- 会话状态 -------------------------------------------------------------
  app.get('/api/v1/auth/status', async (c) => {
    const meta = await c.env.DB.prepare('SELECT club_initialized, club_name FROM club_meta WHERE id = 1').first<{
      club_initialized: number;
      club_name: string | null;
    }>();
    return c.json({
      ok: true,
      initialized: (meta?.club_initialized ?? 0) === 1,
      clubName: meta?.club_name ?? null,
    });
  });

  // -- 建院（bootstrap） ------------------------------------------------------
  app.post('/api/v1/auth/bootstrap', async (c) => {
    const env = c.env;
    const nowMs = c.var.now();
    const body = await readJsonBody(c.req);
    if (
      body === null ||
      !isValidText(body.bootstrapSecret, 256) ||
      !isValidText(body.clubName, CLUB_NAME_MAX_LENGTH) ||
      !isValidText(body.adminDisplayName, DISPLAY_NAME_MAX_LENGTH) ||
      (body.avatarHue !== undefined && !isValidAvatarHue(body.avatarHue))
    ) {
      return errorResponse(400, 'auth.bootstrap_forbidden');
    }

    // 恒定时间比较：两侧先 SHA-256，再做 32 字节逐位异或汇总。
    // secret 未配置 / 为空时直接 403，且比较仍完整执行，不提前泄露差异。
    const configuredSecret = env.BOOTSTRAP_ADMIN_SECRET ?? '';
    const secretConfigured = configuredSecret.length > 0;
    const providedHash = await sha256Hex(body.bootstrapSecret);
    const configuredHash = await sha256Hex(secretConfigured ? configuredSecret : 'unconfigured');
    const providedBytes = hexToBytes(providedHash);
    const configuredBytes = hexToBytes(configuredHash);
    let diff = 0;
    for (let i = 0; i < 32; i++) {
      diff |= (providedBytes[i] ?? 0) ^ (configuredBytes[i] ?? 0);
    }
    if (!secretConfigured || diff !== 0) {
      return errorResponse(403, 'auth.bootstrap_forbidden');
    }

    // 原子条件写防并发二次建院。
    const claim = await env.DB.prepare(
      'UPDATE club_meta SET club_initialized = 1, club_name = ?, created_at_ms = ?, updated_at_ms = ? WHERE id = 1 AND club_initialized = 0',
    )
      .bind(body.clubName.trim(), nowMs, nowMs)
      .run();
    if (claim.meta.changes !== 1) {
      return errorResponse(403, 'auth.bootstrap_forbidden');
    }

    const adminId = crypto.randomUUID();
    const avatarHue = body.avatarHue !== undefined && isValidAvatarHue(body.avatarHue) ? body.avatarHue : 200;
    await env.DB.prepare(
      "INSERT INTO members (id, display_name, role, avatar_hue, status, created_at_ms, updated_at_ms) VALUES (?, ?, 'admin', ?, 'active', ?, ?)",
    )
      .bind(adminId, body.adminDisplayName.trim(), avatarHue, nowMs, nowMs)
      .run();

    const token = generateTokenHex();
    const expiresAtMs = nowMs + SESSION_TTL_MS;
    await env.DB.prepare(
      'INSERT INTO sessions (id, member_id, token_hash, device_label, created_at_ms, last_seen_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(crypto.randomUUID(), adminId, await sha256Hex(token), normalizeDeviceLabel(body.deviceLabel), nowMs, nowMs, expiresAtMs)
      .run();

    return c.json({
      ok: true,
      token,
      expiresAtMs,
      member: { id: adminId, displayName: body.adminDisplayName.trim(), role: 'admin', avatarHue, status: 'active' },
    });
  });

  // -- 邀请码兑换 -------------------------------------------------------------
  app.post('/api/v1/auth/redeem-invite', async (c) => {
    const env = c.env;
    const nowMs = c.var.now();
    const locked = await ensureNotRateLocked(env.DB, nowMs);
    if (locked !== null) return locked;

    const body = await readJsonBody(c.req);
    if (
      body === null ||
      typeof body.code !== 'string' ||
      !isValidText(body.displayName, DISPLAY_NAME_MAX_LENGTH) ||
      (body.avatarHue !== undefined && !isValidAvatarHue(body.avatarHue))
    ) {
      return errorResponse(400, 'auth.invite_invalid');
    }
    const normalized = normalizeCode(body.code);
    if (normalized === null) {
      const failureResponse = await recordRedeemFailure(env.DB, nowMs);
      return failureResponse ?? errorResponse(400, 'auth.invite_invalid');
    }

    // 原子条件消费，防并发双花。
    const codeHash = await sha256Hex(normalized);
    const memberId = crypto.randomUUID();
    const claim = await env.DB.prepare(
      'UPDATE invite_codes SET used_by_member_id = ?, used_at_ms = ? WHERE code_hash = ? AND used_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms > ?',
    )
      .bind(memberId, nowMs, codeHash, nowMs)
      .run();
    if (claim.meta.changes !== 1) {
      const failureResponse = await recordRedeemFailure(env.DB, nowMs);
      return failureResponse ?? errorResponse(400, 'auth.invite_invalid');
    }

    const avatarHue = body.avatarHue !== undefined && isValidAvatarHue(body.avatarHue) ? body.avatarHue : 200;
    await env.DB.prepare(
      "INSERT INTO members (id, display_name, role, avatar_hue, status, created_at_ms, updated_at_ms) VALUES (?, ?, 'member', ?, 'active', ?, ?)",
    )
      .bind(memberId, body.displayName.trim(), avatarHue, nowMs, nowMs)
      .run();

    const token = generateTokenHex();
    const expiresAtMs = nowMs + SESSION_TTL_MS;
    await env.DB.prepare(
      'INSERT INTO sessions (id, member_id, token_hash, device_label, created_at_ms, last_seen_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(crypto.randomUUID(), memberId, await sha256Hex(token), normalizeDeviceLabel(body.deviceLabel), nowMs, nowMs, expiresAtMs)
      .run();

    return c.json({
      ok: true,
      token,
      expiresAtMs,
      member: { id: memberId, displayName: body.displayName.trim(), role: 'member', avatarHue, status: 'active' },
    });
  });

  // -- 转移码兑换（换机） -------------------------------------------------------
  app.post('/api/v1/auth/redeem-transfer', async (c) => {
    const env = c.env;
    const nowMs = c.var.now();
    const locked = await ensureNotRateLocked(env.DB, nowMs);
    if (locked !== null) return locked;

    const body = await readJsonBody(c.req);
    if (
      body === null ||
      typeof body.code !== 'string' ||
      (body.revokeOtherSessions !== undefined && typeof body.revokeOtherSessions !== 'boolean')
    ) {
      return errorResponse(400, 'auth.transfer_invalid');
    }
    const normalized = normalizeCode(body.code);
    if (normalized === null) {
      const failureResponse = await recordRedeemFailure(env.DB, nowMs);
      return failureResponse ?? errorResponse(400, 'auth.transfer_invalid');
    }

    // 先查码与目标成员状态（不消耗），再原子条件消费。
    const codeHash = await sha256Hex(normalized);
    const codeRow = await env.DB.prepare(
      'SELECT id, target_member_id FROM transfer_codes WHERE code_hash = ? AND used_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms > ?',
    )
      .bind(codeHash, nowMs)
      .first<{ id: string; target_member_id: string }>();
    if (codeRow === null) {
      const failureResponse = await recordRedeemFailure(env.DB, nowMs);
      return failureResponse ?? errorResponse(400, 'auth.transfer_invalid');
    }
    const targetMember = await env.DB.prepare('SELECT id, display_name, role, avatar_hue, status FROM members WHERE id = ?')
      .bind(codeRow.target_member_id)
      .first<{ id: string; display_name: string; role: string; avatar_hue: number; status: string }>();
    if (targetMember === null || targetMember.status !== 'active') {
      const failureResponse = await recordRedeemFailure(env.DB, nowMs);
      return failureResponse ?? errorResponse(400, 'auth.transfer_invalid');
    }

    // 原子条件消费：同一条 SQL 同时校验码未用/未撤销/未过期且目标成员仍 active，
    // 闭合“查到 active 后、消费前成员被移除”的竞态。
    const consume = await env.DB.prepare(
      'UPDATE transfer_codes SET used_at_ms = ? WHERE id = ? AND used_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms > ? '
        + "AND EXISTS (SELECT 1 FROM members WHERE id = transfer_codes.target_member_id AND status = 'active')",
    )
      .bind(nowMs, codeRow.id, nowMs)
      .run();
    if (consume.meta.changes !== 1) {
      const failureResponse = await recordRedeemFailure(env.DB, nowMs);
      return failureResponse ?? errorResponse(400, 'auth.transfer_invalid');
    }

    const token = generateTokenHex();
    const tokenHash = await sha256Hex(token);
    const expiresAtMs = nowMs + SESSION_TTL_MS;
    const statements: D1PreparedStatement[] = [];
    if (body.revokeOtherSessions === true) {
      statements.push(env.DB.prepare('DELETE FROM sessions WHERE member_id = ?').bind(targetMember.id));
    }
    // 条件插入：消费成功后若成员被移除，changes 为 0，不签发可用 token。
    statements.push(
      env.DB.prepare(
        'INSERT INTO sessions (id, member_id, token_hash, device_label, created_at_ms, last_seen_at_ms, expires_at_ms) '
          + "SELECT ?, ?, ?, ?, ?, ?, ? FROM members WHERE id = ? AND status = 'active'",
      ).bind(crypto.randomUUID(), targetMember.id, tokenHash, normalizeDeviceLabel(body.deviceLabel), nowMs, nowMs, expiresAtMs, targetMember.id),
    );
    const sessionResults = await env.DB.batch(statements);
    const insertResult = sessionResults[sessionResults.length - 1];
    if (insertResult === undefined || insertResult.meta.changes !== 1) {
      // 转移码已消费，但目标成员已不再 active：拒绝返回 token。
      const failureResponse = await recordRedeemFailure(env.DB, nowMs);
      return failureResponse ?? errorResponse(400, 'auth.transfer_invalid');
    }

    return c.json({
      ok: true,
      token,
      expiresAtMs,
      member: {
        id: targetMember.id,
        displayName: targetMember.display_name,
        role: targetMember.role,
        avatarHue: targetMember.avatar_hue,
        status: targetMember.status,
      },
    });
  });

  // -- 以下均需 Bearer Token ---------------------------------------------------
  const authed = new Hono<AppEnv>();
  authed.use('*', requireAuth());

  authed.get('/me', async (c) => {
    const member = await c.env.DB.prepare('SELECT id, display_name, role, avatar_hue, status, created_at_ms, updated_at_ms FROM members WHERE id = ?')
      .bind(c.get('authMemberId'))
      .first<{ id: string; display_name: string; role: string; avatar_hue: number; status: string; created_at_ms: number; updated_at_ms: number }>();
    if (member === null) {
      return errorResponse(401, 'auth.session_ended');
    }
    const clubMeta = await c.env.DB.prepare('SELECT club_name FROM club_meta WHERE id = 1').first<{ club_name: string | null }>();
    const session = await c.env.DB.prepare('SELECT expires_at_ms FROM sessions WHERE id = ?')
      .bind(c.get('authSessionId'))
      .first<{ expires_at_ms: number }>();
    return c.json({
      ok: true,
      member: {
        id: member.id,
        displayName: member.display_name,
        role: member.role,
        avatarHue: member.avatar_hue,
        status: member.status,
        createdAtMs: member.created_at_ms,
        updatedAtMs: member.updated_at_ms,
      },
      clubName: clubMeta?.club_name ?? null,
      session: { id: c.get('authSessionId'), expiresAtMs: session?.expires_at_ms ?? null },
    });
  });

  authed.post('/logout', async (c) => {
    await c.env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(c.get('authSessionId')).run();
    return c.json({ ok: true });
  });

  authed.post('/logout-all', async (c) => {
    await c.env.DB.prepare('DELETE FROM sessions WHERE member_id = ?').bind(c.get('authMemberId')).run();
    return c.json({ ok: true });
  });

  // 本人申请换机转移码：先作废旧未用码，再签发 10 分钟新码。
  authed.post('/transfer-codes', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.get('authMemberId');
    const code = generateCode();
    const codeId = crypto.randomUUID();
    const expiresAtMs = nowMs + TRANSFER_CODE_TTL_MS;
    const results = await c.env.DB.batch([
      c.env.DB.prepare('UPDATE transfer_codes SET revoked_at_ms = ? WHERE target_member_id = ? AND used_at_ms IS NULL AND revoked_at_ms IS NULL').bind(nowMs, memberId),
      c.env.DB.prepare(
        "INSERT INTO transfer_codes (id, code_hash, target_member_id, issued_by_type, issued_by_member_id, expires_at_ms, created_at_ms) VALUES (?, ?, ?, 'self', ?, ?, ?)",
      ).bind(codeId, await sha256Hex(code), memberId, memberId, expiresAtMs, nowMs),
    ]);
    const revoke = results[0];
    const insert = results[1];
    if (revoke === undefined || insert === undefined || insert.meta.changes !== 1) {
      return errorResponse(500, 'sync.failed_retry');
    }
    return c.json({ ok: true, code: formatCode(code), id: codeId, expiresAtMs });
  });

  // -- 管理员接口 -------------------------------------------------------------
  const admin = new Hono<AppEnv>();
  admin.use('*', requireAuth());
  admin.use('*', requireAdmin());

  admin.get('/overview', async (c) => {
    const nowMs = c.var.now();
    const members = await c.env.DB.prepare(
      'SELECT id, display_name, role, avatar_hue, status, created_at_ms, updated_at_ms, removed_at_ms FROM members ORDER BY created_at_ms ASC',
    ).all<{
      id: string;
      display_name: string;
      role: string;
      avatar_hue: number;
      status: string;
      created_at_ms: number;
      updated_at_ms: number;
      removed_at_ms: number | null;
    }>();
    const sessionCounts = await c.env.DB.prepare('SELECT member_id, COUNT(*) AS active_sessions FROM sessions GROUP BY member_id').all<{
      member_id: string;
      active_sessions: number;
    }>();
    const sessionCountByMember = new Map<string, number>();
    for (const row of sessionCounts.results) {
      sessionCountByMember.set(row.member_id, row.active_sessions);
    }
    // 有效未用邀请码元数据：不含明文码与哈希。
    const invites = await c.env.DB.prepare(
      'SELECT id, note, created_by_member_id, expires_at_ms, created_at_ms FROM invite_codes '
        + 'WHERE used_at_ms IS NULL AND revoked_at_ms IS NULL AND expires_at_ms > ? ORDER BY created_at_ms DESC',
    )
      .bind(nowMs)
      .all<InviteCodeMetaRow>();
    const meta = await c.env.DB.prepare('SELECT redeem_locked_until_ms FROM club_meta WHERE id = 1').first<{ redeem_locked_until_ms: number }>();
    const recentFailures = await c.env.DB.prepare('SELECT COUNT(*) AS failures FROM rate_limit_failures WHERE failed_at_ms > ?')
      .bind(nowMs - RATE_LIMIT_WINDOW_MS)
      .first<{ failures: number }>();
    return c.json({
      ok: true,
      members: members.results.map((m) => ({
        id: m.id,
        displayName: m.display_name,
        role: m.role,
        avatarHue: m.avatar_hue,
        status: m.status,
        createdAtMs: m.created_at_ms,
        updatedAtMs: m.updated_at_ms,
        removedAtMs: m.removed_at_ms,
        activeSessions: sessionCountByMember.get(m.id) ?? 0,
      })),
      invites: invites.results.map((i) => ({
        id: i.id,
        note: i.note,
        createdByMemberId: i.created_by_member_id,
        expiresAtMs: i.expires_at_ms,
        createdAtMs: i.created_at_ms,
      })),
      rateLimit: {
        redeemLockedUntilMs: meta?.redeem_locked_until_ms ?? 0,
        windowFailureCount: recentFailures?.failures ?? 0,
      },
    });
  });

  // 签发 24 小时邀请码。
  admin.post('/invites', async (c) => {
    const nowMs = c.var.now();
    const body = await readJsonBody(c.req);
    if (body !== null && body.note !== undefined && !isValidText(body.note, NOTE_MAX_LENGTH)) {
      return errorResponse(400, 'auth.invite_invalid');
    }
    const code = generateCode();
    const inviteId = crypto.randomUUID();
    const expiresAtMs = nowMs + INVITE_CODE_TTL_MS;
    const note = body !== null && typeof body.note === 'string' ? body.note.trim() : null;
    const insert = await c.env.DB.prepare(
      'INSERT INTO invite_codes (id, code_hash, created_by_member_id, note, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
    )
      .bind(inviteId, await sha256Hex(code), c.get('authMemberId'), note, expiresAtMs, nowMs)
      .run();
    if (insert.meta.changes !== 1) {
      return errorResponse(500, 'sync.failed_retry');
    }
    return c.json({ ok: true, code: formatCode(code), id: inviteId, expiresAtMs });
  });

  // 作废未用邀请码。
  admin.delete('/invites/:inviteId', async (c) => {
    const nowMs = c.var.now();
    const revoke = await c.env.DB.prepare('UPDATE invite_codes SET revoked_at_ms = ? WHERE id = ? AND used_at_ms IS NULL AND revoked_at_ms IS NULL')
      .bind(nowMs, c.req.param('inviteId'))
      .run();
    if (revoke.meta.changes !== 1) {
      return errorResponse(404, 'auth.invite_invalid');
    }
    return c.json({ ok: true });
  });

  // 解除全局熔断：清零锁定与失败计数；可选一并作废未用邀请码。
  admin.post('/rate-limit/reset', async (c) => {
    const nowMs = c.var.now();
    const body = await readJsonBody(c.req);
    if (body !== null && body.revokeOpenInvites !== undefined && typeof body.revokeOpenInvites !== 'boolean') {
      return errorResponse(400, 'auth.invite_invalid');
    }
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE club_meta SET redeem_locked_until_ms = 0, updated_at_ms = ? WHERE id = 1').bind(nowMs),
      c.env.DB.prepare('DELETE FROM rate_limit_failures'),
    ]);
    if (body?.revokeOpenInvites === true) {
      await c.env.DB.prepare('UPDATE invite_codes SET revoked_at_ms = ? WHERE used_at_ms IS NULL AND revoked_at_ms IS NULL').bind(nowMs).run();
    }
    return c.json({ ok: true });
  });

  // 为活跃成员代发 10 分钟转移码（先作废其旧未用码）。
  admin.post('/members/:memberId/transfer-code', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.req.param('memberId');
    if (memberId.length === 0 || memberId.length > MEMBER_ID_MAX_LENGTH) {
      return errorResponse(404, 'auth.transfer_invalid');
    }
    const member = await c.env.DB.prepare("SELECT id FROM members WHERE id = ? AND status = 'active'").bind(memberId).first<{ id: string }>();
    if (member === null) {
      return errorResponse(404, 'auth.transfer_invalid');
    }
    const code = generateCode();
    const codeId = crypto.randomUUID();
    const expiresAtMs = nowMs + TRANSFER_CODE_TTL_MS;
    const results = await c.env.DB.batch([
      c.env.DB.prepare('UPDATE transfer_codes SET revoked_at_ms = ? WHERE target_member_id = ? AND used_at_ms IS NULL AND revoked_at_ms IS NULL').bind(nowMs, memberId),
      c.env.DB.prepare(
        "INSERT INTO transfer_codes (id, code_hash, target_member_id, issued_by_type, issued_by_member_id, expires_at_ms, created_at_ms) VALUES (?, ?, ?, 'admin', ?, ?, ?)",
      ).bind(codeId, await sha256Hex(code), memberId, c.get('authMemberId'), expiresAtMs, nowMs),
    ]);
    const insert = results[1];
    if (insert === undefined || insert.meta.changes !== 1) {
      return errorResponse(500, 'sync.failed_retry');
    }
    return c.json({ ok: true, code: formatCode(code), id: codeId, expiresAtMs });
  });

  // 移除成员：标 removed 并物理删除其全部 sessions 与未用转移码。
  admin.delete('/members/:memberId', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.req.param('memberId');
    if (memberId === c.get('authMemberId')) {
      return errorResponse(400, 'auth.session_ended');
    }
    if (memberId.length === 0 || memberId.length > MEMBER_ID_MAX_LENGTH) {
      return errorResponse(404, 'auth.session_ended');
    }
    const results = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE members SET status = 'removed', removed_at_ms = ?, updated_at_ms = ? WHERE id = ? AND status = 'active'").bind(nowMs, nowMs, memberId),
      c.env.DB.prepare('DELETE FROM sessions WHERE member_id = ?').bind(memberId),
      c.env.DB.prepare('DELETE FROM transfer_codes WHERE target_member_id = ? AND used_at_ms IS NULL').bind(memberId),
    ]);
    const demote = results[0];
    if (demote === undefined || demote.meta.changes !== 1) {
      return errorResponse(404, 'auth.session_ended');
    }
    return c.json({ ok: true });
  });

  // 移交书院所有权：原子 batch 将目标活跃成员升为 admin、自己降为 member。
  admin.post('/transfer-ownership', async (c) => {
    const nowMs = c.var.now();
    const body = await readJsonBody(c.req);
    if (body === null || typeof body.toMemberId !== 'string' || body.toMemberId.length === 0 || body.toMemberId.length > MEMBER_ID_MAX_LENGTH) {
      return errorResponse(400, 'auth.session_ended');
    }
    const toMemberId = body.toMemberId;
    if (toMemberId === c.get('authMemberId')) {
      return errorResponse(400, 'auth.session_ended');
    }
    const target = await c.env.DB.prepare("SELECT id FROM members WHERE id = ? AND status = 'active'").bind(toMemberId).first<{ id: string }>();
    if (target === null) {
      return errorResponse(404, 'auth.session_ended');
    }
    const results = await c.env.DB.batch([
      c.env.DB.prepare("UPDATE members SET role = 'admin', updated_at_ms = ? WHERE id = ? AND status = 'active'").bind(nowMs, toMemberId),
      c.env.DB.prepare("UPDATE members SET role = 'member', updated_at_ms = ? WHERE id = ? AND status = 'active'").bind(nowMs, c.get('authMemberId')),
    ]);
    const promote = results[0];
    const demote = results[1];
    if (promote === undefined || promote.meta.changes !== 1 || demote === undefined || demote.meta.changes !== 1) {
      // batch 为事务性：目标升级或自身降级任一未命中即整体回滚，此处只可能是并发移除等极端情况。
      return errorResponse(500, 'sync.failed_retry');
    }
    return c.json({ ok: true });
  });

  app.route('/api/v1/auth', authed);
  app.route('/api/v1/admin', admin);

  return app;
}

/** Worker 默认实例（wrangler 入口约定：default export 需带 fetch）。 */
export const app = createCloudApp();

export default app;
