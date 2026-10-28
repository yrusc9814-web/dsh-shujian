import type { PrismaClient } from '@prisma/client';
import { practiceUser } from '../service.js';

const ACTIVE_DISPLAY_STATUSES = ['queued', 'generating', 'partial'];

/** Returns one latest in-progress pool per book for the current practice user. */
export async function listActivePools(prisma: PrismaClient, userName: string) {
  const user = await practiceUser(prisma, userName);
  const pools = await prisma.bookTrainingPool.findMany({
    where: { userId: user.id, status: { in: ACTIVE_DISPLAY_STATUSES } },
    orderBy: { createdAt: 'desc' },
    include: { book: { select: { id: true, title: true, displayTitle: true } } },
  });
  const latestByBook = new Map<string, typeof pools[number]>();
  for (const pool of pools) {
    if (!latestByBook.has(pool.bookId)) latestByBook.set(pool.bookId, pool);
  }
  return {
    items: [...latestByBook.values()].map((pool) => ({
      bookId: pool.bookId,
      title: pool.book.displayTitle ?? pool.book.title,
      status: pool.status,
      readyCount: pool.readyCount,
      targetCount: pool.targetCount,
      updatedAt: pool.updatedAt.toISOString(),
    })),
  };
}
