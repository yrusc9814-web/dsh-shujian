import { PrismaClient } from '@prisma/client';
import { config } from '../config.js';
import { defaultPrismaSchemaDir, resolveSqliteDatabaseUrl } from './database-url.js';

/**
 * 构造 PrismaClient。
 *
 * 关键点：传给 PrismaClient 的 sqlite URL 一律先解析成**绝对** `file:` 路径。
 * Prisma Client 会把相对 `file:` URL 相对「generate 时 schema 所在目录」解析，
 * 一旦 client 是从别处（例如临时 schema 副本）生成的，运行时就会静默连到错误的库文件，
 * 与 `prisma migrate status --schema prisma/schema.prisma` 指向的库分叉。
 */
export function createPrismaClient(
  databaseUrl?: string,
  schemaDir: string = defaultPrismaSchemaDir(),
) {
  const url = resolveSqliteDatabaseUrl(databaseUrl ?? config.databaseUrl, schemaDir);
  return new PrismaClient({ datasources: { db: { url } } });
}

export const prisma = createPrismaClient();
