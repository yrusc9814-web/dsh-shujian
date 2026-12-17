/**
 * 云端 Worker 共享类型（T-M4-B2）。
 *
 * `index.ts` 对外 re-export `CloudEnv` / `CloudAppOptions`，
 * 保持 `import type { CloudEnv } from '../src/index.ts'` 的既有用法兼容。
 */

/** Worker 绑定环境。 */
export interface CloudEnv {
  DB: D1Database;
  /** 书包对象存储（T-M4-B2 书包 API 使用；未配置时书包路由 503）。 */
  BOOK_PACKS?: R2Bucket;
  /** 书包存储后端选择（T-M4-B5b）：`'d1'` 表示用 D1 分块存储替代 R2；仅在未绑定 BOOK_PACKS 时生效。 */
  BOOK_PACKS_BACKEND?: string;
  /** 建院密钥；未配置 / 为空时 bootstrap 一律 403。 */
  BOOTSTRAP_ADMIN_SECRET?: string;
}

/** createCloudApp 可注入的运行时依赖。 */
export interface CloudAppOptions {
  /** 返回当前毫秒时间戳，默认 Date.now（测试注入固定时钟）。 */
  now?: () => number;
}

/** Hono 环境：Bindings 为 CloudEnv，Variables 存放时钟与鉴权中间件注入的会话信息。 */
export type AppEnv = {
  Bindings: CloudEnv;
  Variables: {
    now: () => number;
    authMemberId: string;
    authSessionId: string;
    authRole: 'admin' | 'member';
  };
};

/** 统一错误响应体。 */
export interface ErrorBody {
  ok: false;
  errorCode: string;
  message: string;
  lockedUntilMs?: number;
}
