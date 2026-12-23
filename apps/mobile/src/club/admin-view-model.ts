/**
 * 院长管理页纯逻辑（T-M4-B4）：错误分派、上传书包元信息解析与成功文案。
 *
 * 全部为纯函数（除 `@glint/core` 书包校验外零依赖），可在 Node 测试环境直接覆盖。
 */
import { parseAndNormalizeBookPack } from '@glint/core';

import { formatClubCode } from './invite-code';
import {
  describeClubApiError,
  formatInviteExpiry,
  type ClubErrorLike,
} from './view-model';

/** 院长管理 API 错误输入（含可选 HTTP 状态码）。 */
export interface AdminErrorInput extends ClubErrorLike {
  readonly status?: number | null;
}

/** 院长管理 API 错误分派结果。 */
export interface AdminErrorDecision {
  /** 是否会话失效（需要清空明文码并关闭管理页回到设置页）。 */
  readonly sessionInvalid: boolean;
  /** 展示给院长的统一中文提示。 */
  readonly message: string;
}

/** 会话失效统一文案。 */
const SESSION_INVALID_MESSAGE = '会话已失效，请重新加入书院';

/**
 * 院长管理 API 错误 → 是否会话失效 + 统一提示。
 *
 * - `kind === 'unauthorized'` 或 HTTP 403（权限边界拒绝）一律视为会话失效；
 * - 其余错误按 `describeClubApiError` 生成温和文案（含限流、网络、版本降级等）。
 */
export function resolveAdminError(error: AdminErrorInput, nowMs: number): AdminErrorDecision {
  const sessionInvalid =
    error.kind === 'unauthorized' ||
    error.errorCode === 'auth.session_ended' ||
    error.status === 401 ||
    error.status === 403;
  return {
    sessionInvalid,
    message: sessionInvalid ? SESSION_INVALID_MESSAGE : describeClubApiError(error, nowMs),
  };
}

/** 上传书包解析出的最小元信息。 */
export interface AdminUploadPackMeta {
  readonly packId: string;
  readonly packVersion: number;
  readonly title: string;
}

/**
 * 校验 `.glint.json` 原始对象并取出上传所需元信息；任何校验失败返回 null。
 */
export function parseAdminUploadPack(raw: unknown): AdminUploadPackMeta | null {
  try {
    const { pack } = parseAndNormalizeBookPack(raw);
    return {
      packId: pack.packId,
      packVersion: pack.packVersion,
      title: pack.book.title,
    };
  } catch {
    return null;
  }
}

/** 上传成功胶囊文案。 */
export function describeAdminUploadSuccess(title: string, packVersion: number): string {
  return `《${title}》已发布到书院云端（v${packVersion}）`;
}

/** 邀请信息分享文案输入（T-M5-UX3 UX-06）。 */
export interface AdminInviteShareInput {
  /** 本地配置中保存的书院服务地址；未读到时为 null。 */
  readonly serverUrl: string | null;
  /** 云端返回的 8 位邀请码。 */
  readonly code: string;
  /** 邀请码过期时间戳（毫秒）。 */
  readonly expiresAtMs: number;
  /** 当前时间戳（毫秒），用于生成剩余有效期。 */
  readonly nowMs: number;
}

/**
 * 构建可直接发微信 / 复制给亲友的邀请信息。
 *
 * 包含完整书院地址、8 位邀请码（XXXX-XXXX）与有效期；地址缺失时保留明确
 * 的兜底文字，但仍输出邀请码与有效期，避免分享出空白消息。
 */
export function buildAdminInviteShareMessage(input: AdminInviteShareInput): string {
  const normalizedUrl =
    typeof input.serverUrl === 'string'
      ? input.serverUrl.trim().replace(/\/+$/u, '')
      : '';
  const addressLine =
    normalizedUrl.length > 0
      ? `书院地址：${normalizedUrl}`
      : '书院地址：请向院长确认';
  return [
    '来加入我的书院吧！',
    addressLine,
    `邀请码：${formatClubCode(input.code)}`,
    `有效期：${formatInviteExpiry(input.expiresAtMs, input.nowMs)}`,
  ].join('\n');
}
