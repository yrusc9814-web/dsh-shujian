import fp from 'fastify-plugin';
import { ZodError } from 'zod';

/**
 * AI 上游错误由 service 层（throwUpstreamError / createMessage）挂在 error 上的元数据。
 * error-handler 据此把归一化的 userMessage / upstreamStatus / retryable / provider / model /
 * traceId / localFallbackAvailable 展开进 JSON error envelope，与 SSE error 帧字段逐字同构。
 */
type AiErrorMetadata = {
  statusCode?: number;
  aiCode?: string;
  aiUpstreamStatus?: number | null;
  aiRetryable?: boolean;
  aiProvider?: string | null;
  aiModel?: string | null;
  aiTraceId?: string | null;
  /** B-2：runtime CAS 冲突（409 AI_CONFIG_VERSION_CONFLICT）可携带最新安全 runtime 投影。 */
  aiRuntime?: unknown;
};

/**
 * Prisma schema 落后于代码的已知错误：
 * - P2021：table does not exist（缺表，例如缺 migration 未应用的表）。
 * - P2022：column does not exist（缺列）。
 * 映射为 503 + code DB_NEEDS_MIGRATION，让「数据库结构未升级」成为第一诊断，
 * 而不是泛化的 500 INTERNAL_ERROR。不泄漏密钥；Prisma 消息里的表/列名可透出。
 *
 * 有意不映射 P2010（不要把 P2010 加进下面的判断，见 tests/error-handler-p2010.test.ts）：
 * - P2010 是 Prisma 对 raw SQL 执行失败的**通用**码，同一码混装多种成因：
 *   no such table / no such column / SQL syntax error / UNIQUE constraint failed。
 * - migration 未就绪在 model 层查询已经是 P2021/P2022，由本处映射覆盖；helper 抛出的 P2010
 *   由 /health /ready 就地 catch 消化（DB_NEEDS_MIGRATION / DB_UNAVAILABLE），到不了 error-handler；
 *   `SELECT 1` 不引用业务表，缺业务表也不会失败。
 * - 因此把 P2010 无条件映射为 DB_NEEDS_MIGRATION 会把 syntax error 与 UNIQUE 冲突误报成
 *   「请先运行 db:migrate」，把真实成因指向错误的修复动作。
 * - 若未来 raw SQL 确实引用了只存在于未应用 ALTER 中的列，正确做法是窄条件
 *   （code === 'P2010' 且 message 匹配 /no such (table|column)/i），绝不做全量映射。
 */
type PrismaSchemaErrorLike = Error & { code?: string; meta?: { table?: string; column?: string } };

export default fp(async (app) => {
  app.setErrorHandler((error: Error & AiErrorMetadata, request, reply) => {
    if (error instanceof ZodError) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '请求参数无效', requestId: request.id, details: error.issues } });
    }
    const prismaCode = (error as { code?: unknown }).code;
    if (prismaCode === 'P2021' || prismaCode === 'P2022') {
      const schemaError = error as PrismaSchemaErrorLike;
      const { table, column } = schemaError.meta ?? {};
      const missing = table ? `表 ${table}` : column ? `列 ${column}` : null;
      const message = `数据库结构未升级到当前代码${missing ? `（缺少 ${missing}）` : ''}。请先备份数据库，再运行 npm run db:migrate（本服务不会自动迁移）。`;
      request.log.warn({ requestId: request.id, prismaCode, table: table ?? null, column: column ?? null }, 'database schema behind code');
      return reply.status(503).send({
        error: {
          code: 'DB_NEEDS_MIGRATION',
          message,
          requestId: request.id,
          status: 503,
          aiCode: null,
          upstreamStatus: null,
          userMessage: message,
          // 迁移前重试无意义：显式不可重试（区别于既有 5xx retryable 语义）。
          retryable: false,
          provider: null,
          model: null,
          traceId: null,
          localFallbackAvailable: false,
        },
      });
    }
    const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;
    const known = (statusCode >= 400 && statusCode < 500) || statusCode === 502 || statusCode === 503 || statusCode === 504;
    if (known) request.log.warn({ requestId: request.id, statusCode }, 'request rejected');
    else request.log.error({ err: error, requestId: request.id }, 'request failed');
    const message = known ? error.message : '服务器内部错误';
    const isAiError = typeof error.aiCode === 'string';
    return reply.status(statusCode).send({
      error: {
        code: known ? (statusCode === 504 ? 'TIMEOUT' : 'REQUEST_ERROR') : 'INTERNAL_ERROR',
        message,
        requestId: request.id,
        status: statusCode,
        // AI 专用 code（UNAUTHORIZED/PAYMENT_REQUIRED/…）：SSE error 帧的 code 即它，JSON 路由同源透出
        aiCode: error.aiCode ?? null,
        upstreamStatus: typeof error.aiUpstreamStatus === 'number' ? error.aiUpstreamStatus : null,
        userMessage: message,
        retryable: typeof error.aiRetryable === 'boolean' ? error.aiRetryable : statusCode === 408 || statusCode === 429 || statusCode >= 500,
        provider: error.aiProvider ?? null,
        model: error.aiModel ?? null,
        traceId: error.aiTraceId ?? null,
        localFallbackAvailable: isAiError,
      },
      // B-2：runtime CAS 冲突随响应携带最新安全投影（绝不含 apiUrl/Key/credentialRef；仅冲突错误设置）
      ...(error.aiRuntime !== undefined ? { runtime: error.aiRuntime } : {}),
    });
  });
});
