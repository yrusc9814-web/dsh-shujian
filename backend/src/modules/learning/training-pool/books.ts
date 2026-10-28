import type { PrismaClient } from '@prisma/client';

/**
 * 书籍列表扩展（GET /learning/practice-books 增量字段）。
 * 独立成文件且不 import learning/service.ts，避免与训练池模块形成循环依赖。
 */

export interface BookMetadataView {
  intro: string | null;
  tags: string[];
  audience: string | null;
  coreSkills: string[];
  enrichedAt: string | null;
}

export function parseBookMetadata(metadata: string | null | undefined): BookMetadataView {
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(metadata ?? '{}') as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  const stringArray = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
  return {
    intro: stringOrNull(parsed.intro),
    tags: stringArray(parsed.tags),
    audience: stringOrNull(parsed.audience),
    coreSkills: stringArray(parsed.coreSkills),
    enrichedAt: stringOrNull(parsed.enrichedAt),
  };
}

export interface PoolSummaryView {
  id: string;
  status: string;
  targetCount: number;
  readyCount: number;
  lastError: string | null;
  updatedAt: Date;
}

export function poolSummary(pool: { id: string; status: string; targetCount: number; readyCount: number; lastError: string | null; updatedAt: Date }): PoolSummaryView {
  return { id: pool.id, status: pool.status, targetCount: pool.targetCount, readyCount: pool.readyCount, lastError: pool.lastError, updatedAt: pool.updatedAt };
}

/**
 * 给书籍列表每本书增量附加 metadata、池摘要、展示字段和当前用户的池作答统计。
 * 原字段完全保留。userId 提供时池与作答按用户查询；未登录（无 userName）时这些用户字段为默认值。
 *
 * DEFECT02 字段语义区分：
 * - learnedCount（学习进度）是表现统计口径：只统计真正有效评分的作答（status='graded' 且 score 非null）；
 *   insufficient_evidence / grading_failed 仅保留作答历史，不计入进度。
 * - lastLearnedAt（最近学习时间）是作答历史完成状态：用于“继续学习”入口定位，保留全部已落库作答。
 */
export async function extendPracticeBooks<T extends { id: string }>(prisma: PrismaClient, books: T[], userId?: string): Promise<Array<T & { metadata: BookMetadataView; pool: PoolSummaryView | null; displayTitle: string | null; categoryId: string; lastLearnedAt: string | null; learnedCount: number }>> {
  const ids = books.map((book) => book.id);
  const [bookRows, pools, learnedStats, recentStats] = await Promise.all([
    ids.length ? prisma.book.findMany({ where: { id: { in: ids } }, select: { id: true, metadata: true, displayTitle: true, categoryId: true } }) : Promise.resolve([]),
    userId && ids.length ? prisma.bookTrainingPool.findMany({ where: { userId, bookId: { in: ids } }, orderBy: { createdAt: 'desc' } }) : Promise.resolve([]),
    userId && ids.length ? prisma.poolAnswerRecord.groupBy({ by: ['bookId'], where: { userId, bookId: { in: ids }, status: 'graded', score: { not: null } }, _count: { _all: true } }) : Promise.resolve([]),
    userId && ids.length ? prisma.poolAnswerRecord.groupBy({ by: ['bookId'], where: { userId, bookId: { in: ids } }, _max: { answeredAt: true } }) : Promise.resolve([]),
  ]);
  const bookById = new Map(bookRows.map((row) => [row.id, row]));
  const poolByBook = new Map<string, PoolSummaryView>();
  const learnedByBook = new Map(learnedStats.map((row) => [row.bookId, row._count._all]));
  const recentByBook = new Map(recentStats.map((row) => [row.bookId, row._max.answeredAt?.toISOString() ?? null]));
  for (const pool of pools) {
    if (!poolByBook.has(pool.bookId)) poolByBook.set(pool.bookId, poolSummary(pool));
  }
  return books.map((book) => {
    const row = bookById.get(book.id);
    return {
      ...book,
      metadata: parseBookMetadata(row?.metadata),
      pool: poolByBook.get(book.id) ?? null,
      displayTitle: row?.displayTitle ?? null,
      categoryId: row?.categoryId ?? 'other',
      lastLearnedAt: recentByBook.get(book.id) ?? null,
      learnedCount: learnedByBook.get(book.id) ?? 0,
    };
  });
}
