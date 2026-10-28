import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { projectRoot } from '../project-root.js';

/**
 * 数据库 schema 就绪度只读检查（Human Acceptance / Deployment Readiness 防线）。
 *
 * 用途：
 * - 运行时诊断（/health、/ready）：判断「代码比数据库新、缺 required migration」。
 * - 验收脚本（scripts/acceptance-readiness.ts）交叉验证 `prisma migrate status`。
 *
 * 纯只读：不 spawn prisma CLI、不写库、绝不在 helper 内 migrate。
 */

export type SchemaReadinessResult =
  | { ok: true }
  | { ok: false; code: 'DB_NEEDS_MIGRATION'; pending: string[]; message: string };

/** 只需 $queryRawUnsafe 的最小面，方便运行时客户端与脚本共用同一实现。 */
type RawQueryable = Pick<PrismaClient, '$queryRawUnsafe'>;

/**
 * 通过 `PRAGMA database_list` 读出连接**实际**打开的 sqlite 文件路径（诊断 split-brain）。
 *
 * 只取 `main` 行的 `file`，且仅接受 string：Prisma 可能把 `seq` 这类整数列返回成 BigInt，
 * 直接把整行塞进 JSON 会序列化失败。文件不存在（内存库 / 未落盘）时返回 null。
 */
export async function getDatabaseFilePath(prisma: RawQueryable): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>('PRAGMA database_list');
  const list = Array.isArray(rows) ? rows : [];
  const main = list.find((row) => String(row.name ?? '') === 'main') ?? list[0];
  if (!main) return null;
  const file = main.file;
  return typeof file === 'string' && file.length > 0 ? file : null;
}

export function isPrismaErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

/**
 * 判定「_prisma_migrations 不存在」的 Prisma 错误：
 * - P2021：查询引擎生成 SQL 时 table does not exist。
 * - P2010 + "no such table"：$queryRaw 原始 SQL 对缺表的报错（SQLite 实际路径）。
 */
function isMissingMigrationsTable(error: unknown): boolean {
  if (isPrismaErrorCode(error, 'P2021')) return true;
  if (isPrismaErrorCode(error, 'P2010')) {
    const message = error instanceof Error ? error.message : '';
    return /no such table/i.test(message);
  }
  return false;
}

/** 列出 migrations 目录下的迁移子目录名（忽略 migration_lock.toml 等非目录项），按字典序。 */
export function listMigrationDirectories(migrationsDir: string): string[] {
  return readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function buildMessage(pending: string[]): string {
  const list = pending.map((name) => `  - ${name}`).join('\n');
  return `数据库结构落后于当前代码：还有 ${pending.length} 个 required migration 未应用：\n${list}\n请先备份数据库，再运行 npm run db:migrate 升级结构（本检查只读，不会自动迁移）。`;
}

/**
 * 判定 schema 是否就绪：
 * 1. 列出 migrations 目录子目录名（忽略 migration_lock.toml 和非目录）。
 * 2. 查询 `_prisma_migrations`：migration_name where finished_at IS NOT NULL AND rolled_back_at IS NULL。
 * 3. pending = 目录有、库没有。
 * 4. `_prisma_migrations` 不存在（Prisma P2021）→ 视为 needs migration，pending = 全部目录。
 *
 * @param prisma 已连接到目标库的 PrismaClient（检查的就是它实际连的库）。
 * @param migrationsDir migrations 目录路径，默认仓库根下的 prisma/migrations（任意 cwd 语义一致）。
 */
export async function checkSchemaReadiness(prisma: PrismaClient, migrationsDir: string = join(projectRoot(), 'prisma', 'migrations')): Promise<SchemaReadinessResult> {
  // 先列目录：目录缺失是部署配置错误，直接抛错（fail fast），不掩盖成「无 pending」。
  const directories = listMigrationDirectories(migrationsDir);

  let applied: ReadonlySet<string>;
  try {
    // sqlite_master 探测（任何 sqlite 库上必然成功，不依赖 Prisma 错误码）：_prisma_migrations 不存在
    // → 库从未迁移（或结构残缺），pending = 全部目录。
    const migrationTable = await prisma.$queryRaw<Array<{ name: string }>>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'
    `;
    if (migrationTable.length === 0) {
      return { ok: false, code: 'DB_NEEDS_MIGRATION', pending: directories, message: buildMessage(directories) };
    }
    const rows = await prisma.$queryRaw<Array<{ migration_name: string }>>`
      SELECT migration_name
      FROM _prisma_migrations
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
    `;
    applied = new Set(rows.map((row) => row.migration_name));
  } catch (error) {
    // 兜底（探测与查询之间的竞态/引擎差异）：仍按「缺迁移表」处理。
    if (isMissingMigrationsTable(error)) {
      return { ok: false, code: 'DB_NEEDS_MIGRATION', pending: directories, message: buildMessage(directories) };
    }
    throw error;
  }

  const pending = directories.filter((name) => !applied.has(name));
  if (pending.length > 0) {
    return { ok: false, code: 'DB_NEEDS_MIGRATION', pending, message: buildMessage(pending) };
  }
  return { ok: true };
}
