/**
 * 院长管理页纯逻辑（T-M4-B4）：错误分派、上传书包元信息解析与成功文案。
 *
 * 全部为纯函数（除 `@glint/core` 书包校验外零依赖），可在 Node 测试环境直接覆盖。
 */
import { parseAndNormalizeBookPack } from '@glint/core';

import { describeClubApiError, type ClubErrorLike } from './view-model';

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
