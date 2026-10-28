import type { PrismaClient } from '@prisma/client';

/**
 * Mastery 评分策略
 *
 * 简单、可解释的规则：
 * - 首次：0
 * - 答对：+20
 * - 连续答对：额外 +10
 * - 答错：-15
 * - 长期未复习：进入待复习队列
 */

export interface MasteryUpdate {
  userId: string;
  knowledgePointId: string;
  isCorrect: boolean;
}

/**
 * 更新掌握度
 */
export async function updateMastery(
  prisma: PrismaClient,
  update: MasteryUpdate
): Promise<void> {
  const { userId, knowledgePointId, isCorrect } = update;

  // 查找或创建 Mastery 记录
  let mastery = await prisma.knowledgeMastery.findUnique({
    where: {
      userId_knowledgePointId: {
        userId,
        knowledgePointId,
      },
    },
  });

  const now = new Date();

  if (!mastery) {
    // 首次练习 - 需要获取 KnowledgePoint 来获取 bookId, chapterId, evidenceId
    const kp = await prisma.knowledgePoint.findUnique({
      where: { id: knowledgePointId },
      select: { bookId: true, evidenceId: true },
    });

    if (!kp) {
      throw new Error(`KnowledgePoint ${knowledgePointId} not found`);
    }

    // 获取 evidence 来获取 chapterId
    const evidence = await prisma.bookEvidenceChunk.findUnique({
      where: { id: kp.evidenceId },
      select: { chapterId: true },
    });

    if (!evidence?.chapterId) {
      throw new Error(`Evidence ${kp.evidenceId} has no chapterId`);
    }

    await prisma.knowledgeMastery.create({
      data: {
        userId,
        knowledgePointId,
        bookId: kp.bookId,
        chapterId: evidence.chapterId,
        evidenceId: kp.evidenceId,
        appearanceCount: 1,
        correctCount: isCorrect ? 1 : 0,
        consecutiveCorrect: isCorrect ? 1 : 0,
        masteryScore: isCorrect ? 20 : 0,
        lastPracticedAt: now,
        nextReviewAt: calculateNextReview(now, isCorrect ? 20 : 0),
        status: 'practicing',
      },
    });
    return;
  }

  // 更新现有记录
  const newAppearanceCount = mastery.appearanceCount + 1;
  const newCorrectCount = mastery.correctCount + (isCorrect ? 1 : 0);

  let newConsecutiveCorrect = isCorrect
    ? mastery.consecutiveCorrect + 1
    : 0;

  // 计算分数变化
  let scoreChange = 0;
  if (isCorrect) {
    scoreChange = 20;
    // 连续答对额外奖励
    if (newConsecutiveCorrect >= 2) {
      scoreChange += 10;
    }
  } else {
    scoreChange = -15;
  }

  const newScore = Math.max(0, Math.min(100, mastery.masteryScore + scoreChange));

  await prisma.knowledgeMastery.update({
    where: {
      userId_knowledgePointId: {
        userId,
        knowledgePointId,
      },
    },
    data: {
      appearanceCount: newAppearanceCount,
      correctCount: newCorrectCount,
      consecutiveCorrect: newConsecutiveCorrect,
      masteryScore: newScore,
      lastPracticedAt: now,
      nextReviewAt: calculateNextReview(now, newScore),
    },
  });
}

/**
 * 计算下次复习时间
 *
 * 策略：
 * - 0-20 分：1 天后
 * - 21-40 分：2 天后
 * - 41-60 分：4 天后
 * - 61-80 分：7 天后
 * - 81-100 分：14 天后
 */
function calculateNextReview(from: Date, score: number): Date {
  let daysLater: number;

  if (score <= 20) {
    daysLater = 1;
  } else if (score <= 40) {
    daysLater = 2;
  } else if (score <= 60) {
    daysLater = 4;
  } else if (score <= 80) {
    daysLater = 7;
  } else {
    daysLater = 14;
  }

  const next = new Date(from);
  next.setDate(next.getDate() + daysLater);
  return next;
}

/**
 * 获取用户的掌握度统计
 */
export async function getMasteryStats(
  prisma: PrismaClient,
  userId: string,
  bookId: string
): Promise<{
  total: number;
  mastered: number; // >= 80
  practicing: number; // 20-79
  struggling: number; // < 20
  dueForReview: number;
}> {
  const masteries = await prisma.knowledgeMastery.findMany({
    where: {
      userId,
      knowledgePoint: {
        bookId,
      },
    },
    select: {
      masteryScore: true,
      nextReviewAt: true,
    },
  });

  const now = new Date();

  const stats = {
    total: masteries.length,
    mastered: 0,
    practicing: 0,
    struggling: 0,
    dueForReview: 0,
  };

  for (const m of masteries) {
    if (m.masteryScore >= 80) {
      stats.mastered++;
    } else if (m.masteryScore >= 20) {
      stats.practicing++;
    } else {
      stats.struggling++;
    }

    if (m.nextReviewAt && m.nextReviewAt <= now) {
      stats.dueForReview++;
    }
  }

  return stats;
}

/**
 * 获取待复习的知识点
 */
export async function getKnowledgePointsDueForReview(
  prisma: PrismaClient,
  userId: string,
  bookId: string,
  limit: number = 10
): Promise<Array<{
  id: string;
  title: string;
  masteryScore: number;
  lastPracticedAt: Date;
}>> {
  const now = new Date();

  const masteries = await prisma.knowledgeMastery.findMany({
    where: {
      userId,
      knowledgePoint: {
        bookId,
      },
      nextReviewAt: {
        lte: now,
      },
    },
    select: {
      knowledgePointId: true,
      masteryScore: true,
      lastPracticedAt: true,
      knowledgePoint: {
        select: {
          id: true,
          title: true,
        },
      },
    },
    orderBy: [
      { masteryScore: 'asc' }, // 分数低的优先
      { lastPracticedAt: 'asc' }, // 最久没练的优先
    ],
    take: limit,
  });

  return masteries.map(m => ({
    id: m.knowledgePoint.id,
    title: m.knowledgePoint.title,
    masteryScore: m.masteryScore,
    lastPracticedAt: m.lastPracticedAt ?? new Date(0),
  }));
}

/**
 * 获取未练习的知识点
 */
export async function getUnpracticedKnowledgePoints(
  prisma: PrismaClient,
  userId: string,
  bookId: string,
  limit: number = 10
): Promise<Array<{
  id: string;
  title: string;
  difficulty: string;
}>> {
  // 找到用户已经练习过的知识点
  const practicedIds = await prisma.knowledgeMastery.findMany({
    where: {
      userId,
      knowledgePoint: {
        bookId,
      },
    },
    select: {
      knowledgePointId: true,
    },
  });

  const practicedIdSet = new Set(practicedIds.map(p => p.knowledgePointId));

  // 找到未练习的知识点
  const unpracticed = await prisma.knowledgePoint.findMany({
    where: {
      bookId,
      id: {
        notIn: Array.from(practicedIdSet),
      },
    },
    select: {
      id: true,
      title: true,
      difficulty: true,
    },
    orderBy: [
      { difficulty: 'asc' }, // 简单的优先
    ],
    take: limit,
  });

  return unpracticed.map(kp => ({
    id: kp.id,
    title: kp.title,
    difficulty: String(kp.difficulty),
  }));
}
