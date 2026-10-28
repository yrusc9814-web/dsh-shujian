import { describe, it, expect, afterEach } from 'vitest';
import { updateMastery, getMasteryStats } from '../backend/src/modules/learning/mastery.js';
import { learningFixture, cleanupLearningFixtures } from './learning-test-fixture.js';

afterEach(async () => {
  await cleanupLearningFixtures();
});

describe('Mastery System', () => {
  const testUserId = 'test-user-mastery';
  const testBookId = 'test-book-mastery';
  const testChapterId = 'test-chapter-mastery';
  const testEvidenceId = 'test-evidence-mastery';
  const testKnowledgePointId = 'test-kp-mastery';

  async function setupTestData(prisma: any) {
    // 创建测试用户
    await prisma.user.create({
      data: {
        id: testUserId,
        externalKey: 'test-external-key-mastery',
        displayName: 'Test User',
      },
    });

    // 创建测试数据
    await prisma.book.create({
      data: {
        id: testBookId,
        title: 'Test Book',
        normalizedTitle: 'test-book',
        userId: testUserId,
      },
    });

    const edition = await prisma.bookEdition.create({
      data: {
        bookId: testBookId,
        language: 'zh-CN',
      },
    });

    await prisma.bookChapter.create({
      data: {
        id: testChapterId,
        editionId: edition.id,
        number: 1,
        title: 'Test Chapter',
      },
    });

    const source = await prisma.bookSource.create({
      data: {
        editionId: edition.id,
        type: 'file',
        url: 'test://test',
        provider: 'test',
        licenseStatus: 'owned',
        accessStatus: 'available',
      },
    });

    await prisma.bookEvidenceChunk.create({
      data: {
        id: testEvidenceId,
        sourceId: source.id,
        chapterId: testChapterId,
        kind: 'text',
        content: 'Test content',
        provenance: 'test',
      },
    });

    await prisma.knowledgePoint.create({
      data: {
        id: testKnowledgePointId,
        bookId: testBookId,
        evidenceId: testEvidenceId,
        title: 'Test Knowledge Point',
        content: 'Test content',
      },
    });
  }

  describe('updateMastery', () => {
    it('should create mastery on first attempt (correct)', async () => {
      const { client: prisma } = await learningFixture();
      await setupTestData(prisma);

      await updateMastery(prisma, {
        userId: testUserId,
        knowledgePointId: testKnowledgePointId,
        isCorrect: true,
      });

      const mastery = await prisma.knowledgeMastery.findUnique({
        where: {
          userId_knowledgePointId: {
            userId: testUserId,
            knowledgePointId: testKnowledgePointId,
          },
        },
      });

      expect(mastery).toBeDefined();
      expect(mastery?.appearanceCount).toBe(1);
      expect(mastery?.correctCount).toBe(1);
      expect(mastery?.consecutiveCorrect).toBe(1);
      expect(mastery?.masteryScore).toBe(20);
    });

    it('should create mastery on first attempt (wrong)', async () => {
      const { client: prisma } = await learningFixture();
      await setupTestData(prisma);

      await updateMastery(prisma, {
        userId: testUserId,
        knowledgePointId: testKnowledgePointId,
        isCorrect: false,
      });

      const mastery = await prisma.knowledgeMastery.findUnique({
        where: {
          userId_knowledgePointId: {
            userId: testUserId,
            knowledgePointId: testKnowledgePointId,
          },
        },
      });

      expect(mastery).toBeDefined();
      expect(mastery?.appearanceCount).toBe(1);
      expect(mastery?.correctCount).toBe(0);
      expect(mastery?.consecutiveCorrect).toBe(0);
      expect(mastery?.masteryScore).toBe(0);
    });

    it('should increase score on consecutive correct answers', async () => {
      const { client: prisma } = await learningFixture();
      await setupTestData(prisma);

      // 第一次答对
      await updateMastery(prisma, {
        userId: testUserId,
        knowledgePointId: testKnowledgePointId,
        isCorrect: true,
      });

      // 第二次答对
      await updateMastery(prisma, {
        userId: testUserId,
        knowledgePointId: testKnowledgePointId,
        isCorrect: true,
      });

      const mastery = await prisma.knowledgeMastery.findUnique({
        where: {
          userId_knowledgePointId: {
            userId: testUserId,
            knowledgePointId: testKnowledgePointId,
          },
        },
      });

      expect(mastery?.consecutiveCorrect).toBe(2);
      expect(mastery?.masteryScore).toBe(20 + 20 + 10); // 第一次+20, 第二次+20+10(连续奖励)
    });

    it('should reset consecutive on wrong answer', async () => {
      const { client: prisma } = await learningFixture();
      await setupTestData(prisma);

      // 答对
      await updateMastery(prisma, {
        userId: testUserId,
        knowledgePointId: testKnowledgePointId,
        isCorrect: true,
      });

      // 答错
      await updateMastery(prisma, {
        userId: testUserId,
        knowledgePointId: testKnowledgePointId,
        isCorrect: false,
      });

      const mastery = await prisma.knowledgeMastery.findUnique({
        where: {
          userId_knowledgePointId: {
            userId: testUserId,
            knowledgePointId: testKnowledgePointId,
          },
        },
      });

      expect(mastery?.consecutiveCorrect).toBe(0);
      expect(mastery?.masteryScore).toBe(20 - 15); // +20 then -15
    });

    it('should not go below 0', async () => {
      const { client: prisma } = await learningFixture();
      await setupTestData(prisma);

      await updateMastery(prisma, {
        userId: testUserId,
        knowledgePointId: testKnowledgePointId,
        isCorrect: false,
      });

      const mastery = await prisma.knowledgeMastery.findUnique({
        where: {
          userId_knowledgePointId: {
            userId: testUserId,
            knowledgePointId: testKnowledgePointId,
          },
        },
      });

      expect(mastery?.masteryScore).toBe(0);
    });

    it('should not go above 100', { timeout: 10000 }, async () => {
      const { client: prisma } = await learningFixture();
      await setupTestData(prisma);

      // 多次答对直到超过 100
      for (let i = 0; i < 10; i++) {
        await updateMastery(prisma, {
          userId: testUserId,
          knowledgePointId: testKnowledgePointId,
          isCorrect: true,
        });
      }

      const mastery = await prisma.knowledgeMastery.findUnique({
        where: {
          userId_knowledgePointId: {
            userId: testUserId,
            knowledgePointId: testKnowledgePointId,
          },
        },
      });

      expect(mastery?.masteryScore).toBeLessThanOrEqual(100);
    });
  });

  describe('getMasteryStats', () => {
    it('should return empty stats for no mastery', { timeout: 10000 }, async () => {
      const { client: prisma } = await learningFixture();
      await setupTestData(prisma);

      const stats = await getMasteryStats(prisma, testUserId, testBookId);

      expect(stats.total).toBe(0);
      expect(stats.mastered).toBe(0);
      expect(stats.practicing).toBe(0);
      expect(stats.struggling).toBe(0);
      expect(stats.dueForReview).toBe(0);
    });
  });
});
