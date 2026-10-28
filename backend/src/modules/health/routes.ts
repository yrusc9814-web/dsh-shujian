import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { checkSchemaReadiness, getDatabaseFilePath } from '../../db/schema-readiness.js';

/**
 * 健康 / 就绪诊断（Human Acceptance 防线的一部分）：
 *
 * - GET /health 是 liveness：进程活着 + DB 能 SELECT 1 即 200。数据库结构落后于代码
 *   （缺 required migration）**不**让探活整体挂掉——否则连「进程是否活着」都看不出来；
 *   但必须通过 database.schema 字段显式暴露 needs_migration 与 pendingMigrations。
 * - GET /ready 是 readiness（验收探活）：schema 未就绪（缺迁移）或 DB 不可达 → HTTP 503，
 *   body 带 code: 'DB_NEEDS_MIGRATION'（或 DB 不可达码）；全部就绪 → 200。
 * - 两者的 database.file 暴露 `PRAGMA database_list` 里连接**实际**打开的 sqlite 文件，
 *   用于诊断「运行时连的库 ≠ CLI 目标库」的 split-brain（只读字段，验收脚本据此判定 FAIL）。
 */
async function databaseFile(prisma: PrismaClient): Promise<string | null> {
  try {
    return await getDatabaseFilePath(prisma);
  } catch {
    return null; // 诊断字段不得影响 liveness / readiness 判定
  }
}

export async function healthRoutes(app: FastifyInstance, prisma: PrismaClient) {
  app.get('/health', async (request, reply) => {
    const started = performance.now();
    try {
      await prisma.$queryRaw`SELECT 1`;
      const [readiness, file] = await Promise.all([checkSchemaReadiness(prisma), databaseFile(prisma)]);
      const latencyMs = Math.round(performance.now() - started);
      if (!readiness.ok) {
        // 复用既有 degraded 语义（进程/DB 活着但降级），不发明冲突的顶层 status。
        return {
          status: 'degraded',
          service: { status: 'ok' },
          database: { status: 'needs_migration', file, latencyMs, schema: { status: 'needs_migration', pendingMigrations: readiness.pending } },
          requestId: request.id,
        };
      }
      return {
        status: 'ok',
        service: { status: 'ok' },
        database: { status: 'ok', file, latencyMs, schema: { status: 'ok', pendingMigrations: [] } },
        requestId: request.id,
      };
    } catch {
      return reply.status(503).send({ status: 'degraded', service: { status: 'ok' }, database: { status: 'error', file: null }, requestId: request.id });
    }
  });

  app.get('/ready', async (request, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      return reply.status(503).send({
        status: 'not_ready',
        code: 'DB_UNAVAILABLE',
        message: '数据库不可达',
        database: { status: 'error', file: null },
        requestId: request.id,
      });
    }
    const file = await databaseFile(prisma);
    let readiness;
    try {
      readiness = await checkSchemaReadiness(prisma);
    } catch (error) {
      // 意外错误（非 P2021，如连接中断）：不能误判为就绪。
      request.log.warn({ requestId: request.id, err: error }, 'schema readiness check failed');
      return reply.status(503).send({
        status: 'not_ready',
        code: 'DB_UNAVAILABLE',
        message: '数据库结构检查失败',
        database: { status: 'error', file },
        requestId: request.id,
      });
    }
    if (!readiness.ok) {
      return reply.status(503).send({
        status: 'not_ready',
        code: readiness.code,
        message: readiness.message,
        database: { status: 'needs_migration', file, schema: { status: 'needs_migration', pendingMigrations: readiness.pending } },
        requestId: request.id,
      });
    }
    return {
      status: 'ready',
      code: 'READY',
      database: { status: 'ok', file, schema: { status: 'ok', pendingMigrations: [] } },
      requestId: request.id,
    };
  });
}
