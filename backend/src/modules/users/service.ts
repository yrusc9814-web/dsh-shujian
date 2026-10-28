import type { PrismaClient } from '@prisma/client';

// 只读身份探测：枚举 local:user:* 前缀用户并给出其承载数据的证据（不创建/修改/删除任何 User）。
// hasUserData 只统计书见保留数据；learningProfile/learningPreferences 不计（practiceUser 任意读写即自动建行，
// 计入会让空历史假阳性）；tasks/dailyReviews/weekReviews/waterRecords 属已删除产品域，作为兼容键固定 0、不参与判定。
export async function probeIdentityUsers(prisma: PrismaClient) {
  const users = await prisma.user.findMany({
    where: { externalKey: { startsWith: 'local:user:' } },
    orderBy: { createdAt: 'asc' },
    include: {
      _count: {
        select: {
          books: true,
          learningSessions: true,
          answerAttempts: true,
          gradingRecords: true,
          reviewItems: true,
          answerRecords: true,
          masteryRecords: true,
          learningDays: true,
          learningPaths: true,
          inspirationDays: true,
          inspirations: true,
          monthlyReports: true,
          legacyBooks: true,
          legacyNotes: true,
          legacyQuotes: true,
          bookImports: true,
          bookTrainingPools: true,
          trainingRuns: true,
          poolGradingRecords: true,
          poolAnswerRecords: true,
        },
      },
    },
  });
  return {
    localUsers: users.map((u) => {
      const c = u._count;
      const counts = {
        books: c.books,
        learningSessions: c.learningSessions,
        answerAttempts: c.answerAttempts,
        gradingRecords: c.gradingRecords,
        reviewItems: c.reviewItems,
        answerRecords: c.answerRecords,
        masteryRecords: c.masteryRecords,
        learningDays: c.learningDays,
        learningPaths: c.learningPaths,
        inspirationDays: c.inspirationDays,
        inspirations: c.inspirations,
        monthlyReports: c.monthlyReports,
        legacyBooks: c.legacyBooks,
        legacyNotes: c.legacyNotes,
        legacyQuotes: c.legacyQuotes,
        bookImports: c.bookImports,
        bookTrainingPools: c.bookTrainingPools,
        trainingRuns: c.trainingRuns,
        poolGradingRecords: c.poolGradingRecords,
        poolAnswerRecords: c.poolAnswerRecords,
        // 已删除产品域兼容键：固定 0（保持响应形状，不查询已删域模型，不参与 hasUserData）。
        tasks: 0,
        dailyReviews: 0,
        weekReviews: 0,
        waterRecords: 0,
      };
      const hasUserData = [
        counts.books, counts.learningSessions, counts.answerAttempts, counts.gradingRecords,
        counts.reviewItems, counts.answerRecords, counts.masteryRecords, counts.learningDays,
        counts.learningPaths, counts.inspirationDays, counts.inspirations, counts.monthlyReports,
        counts.legacyBooks, counts.legacyNotes, counts.legacyQuotes, counts.bookImports,
        counts.bookTrainingPools, counts.trainingRuns, counts.poolGradingRecords, counts.poolAnswerRecords,
      ].reduce((a, b) => a + b, 0) > 0;
      return { externalKey: u.externalKey, displayName: u.displayName, createdAt: u.createdAt, hasUserData, counts };
    }),
    split: users.length > 1,
  };
}
