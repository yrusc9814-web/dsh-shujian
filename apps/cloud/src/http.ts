/**
 * 云端 Worker HTTP 共享设施（T-M4-B2）：错误响应、哈希、Token、输入校验、鉴权中间件。
 *
 * 自 index.ts（T-M4-B1）原样迁出，行为 100% 保持：
 * - `errorResponse` 新增第 4 个可选参数 `messageOverride`（T-M4-B2 的
 *   `sync.migration_interrupted` 等场景需要覆盖默认文案），原有调用不受影响。
 */

import { ERROR_COPY_MAP, getErrorCopy } from '@glint/core/copy';
import type { MiddlewareHandler } from 'hono';

import type { AppEnv, ErrorBody } from './types';

/** 文案：会话失效（bootstrap_forbidden 等不在文案总表的码回退使用）。 */
const SESSION_ENDED_COPY = ERROR_COPY_MAP['auth.session_ended'];

/** 90 天会话有效期（毫秒）；requireAuth 滑动续期使用。 */
export const SESSION_TTL_MS = 90 * 86_400_000;

// ---------------------------------------------------------------------------
// 统一错误响应
// ---------------------------------------------------------------------------

/**
 * 统一错误 JSON：`{ ok: false, errorCode, message, lockedUntilMs? }`。
 * `errorCode` 必须是文案总表中的码（bootstrap 场景的 `auth.bootstrap_forbidden` 除外），
 * message 默认取自 `@glint/core/copy` 的中文文案；`messageOverride` 提供时优先使用
 * （T-M4-B2：`sync.migration_interrupted` 的封印拦截文案与服务端约定文案不同）。
 */
export function errorResponse(
  status: number,
  errorCode: string,
  lockedUntilMs?: number,
  messageOverride?: string,
): Response {
  const knownCopy = errorCode in ERROR_COPY_MAP ? getErrorCopy(errorCode as keyof typeof ERROR_COPY_MAP) : null;
  const body: ErrorBody = {
    ok: false,
    errorCode,
    // bootstrap_forbidden 不在文案总表，回退到会话失效文案。
    message: messageOverride ?? (knownCopy !== null ? knownCopy.message : SESSION_ENDED_COPY.message),
  };
  if (lockedUntilMs !== undefined) body.lockedUntilMs = lockedUntilMs;
  return Response.json(body, { status });
}

// ---------------------------------------------------------------------------
// 哈希
// ---------------------------------------------------------------------------

/** 字节转小写 hex。 */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** SHA-256 hex（64 位小写），Node 与 Workers 均可用全局 crypto.subtle。 */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return bytesToHex(new Uint8Array(digest));
}

/** 对任意字节做 SHA-256 hex（T-M4-B2 书包上传使用，输入是原始字节而非文本）。 */
export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(digest));
}

/** 64 位 hex 随机 Token（32 字节 = 256 bit 熵）。 */
export function generateTokenHex(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

/** 非空且长度合理的文本（按 UTF-16 code unit 计）。 */
export function isValidText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}

/** avatarHue 必须是 0-360 的有限数字。 */
export function isValidAvatarHue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 360;
}

/** 设备标签：字符串则截断保存，否则 null。 */
export function normalizeDeviceLabel(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, 60) : null;
}

/** Bearer Token 提取；只接受可见 ASCII 且长度 32-128。 */
export function extractBearerToken(headerValue: string | undefined): string | null {
  if (headerValue === undefined) return null;
  const match = /^Bearer\s+([\x21-\x7e]{32,128})$/.exec(headerValue);
  return match?.[1] ?? null;
}

/** 读取并解析 JSON 请求体；失败或非对象返回 null。 */
export async function readJsonBody(req: { json: () => Promise<unknown> }): Promise<Record<string, unknown> | null> {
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

export function requireAuth(): MiddlewareHandler<AppEnv> {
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

export function requireAdmin(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.get('authRole') !== 'admin') {
      // 权限边界复用会话失效文案（文案总表中无单独的权限错误码）。
      return errorResponse(403, 'auth.session_ended');
    }
    await next();
  };
}
