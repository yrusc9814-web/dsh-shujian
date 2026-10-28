import { describe, it, expect, afterEach, vi } from 'vitest';
import { extractTrainingUnits } from '../backend/src/modules/learning/training-unit-extractor.js';
import { generateScenarioQuestions } from '../backend/src/modules/learning/scenario-question-generator.js';
import { updateMastery, getMasteryStats } from '../backend/src/modules/learning/mastery.js';
import * as aiClient from '../backend/src/modules/learning/ai-http-client.js';
import { learningFixture, cleanupLearningFixtures } from './learning-test-fixture.js';

afterEach(async () => {
  await cleanupLearningFixtures();
});

describe('Phase B Integration Test', () => {
  const testUserId = 'test-user-phase-b';
  const testBookId = 'test-book-phase-b';
  const testChapterId = 'test-chapter-phase-b';

  let generateStructuredSpy: any;

  async function setupTestData(prisma: any) {

    // 创建测试 User
    await prisma.user.upsert({
      where: { id: testUserId },
      create: {
        id: testUserId,
        externalKey: 'phase-b-external-key',
        displayName: 'Phase B Test User',
      },
      update: {},
    });

    // 创建测试所需的外键依赖
    // 确保 Book 存在
    await prisma.book.upsert({
      where: { id: testBookId },
      create: {
        id: testBookId,
        title: 'Phase B 测试书',
        normalizedTitle: 'phase-b-测试书',
        authors: '[]',
        language: 'zh-CN',
      },
      update: {},
    });

    // 创建 BookEdition
    const edition = await prisma.bookEdition.upsert({
      where: { id: 'edition-phase-b' },
      create: {
        id: 'edition-phase-b',
        bookId: testBookId,
        language: 'zh-CN',
        format: 'text',
      },
      update: {},
    });

    // 创建 BookChapter
    await prisma.bookChapter.upsert({
      where: { id: testChapterId },
      create: {
        id: testChapterId,
        editionId: edition.id,
        number: 1,
        title: '测试章节',
        availability: 'full',
      },
      update: {},
    });

    // 创建 BookSource
    const source = await prisma.bookSource.upsert({
      where: { id: 'source-phase-b' },
      create: {
        id: 'source-phase-b',
        editionId: edition.id,
        type: 'full_text',
        url: 'https://test.example.com/phase-b',
        provider: 'test',
        licenseStatus: 'public_domain',
        accessStatus: 'available',
        grade: 'A',
        retrievalStatus: 'verified',
      },
      update: {},
    });

    // 创建 BookEvidenceChunk
    await prisma.bookEvidenceChunk.upsert({
      where: { id: 'evidence-1' },
      create: {
        id: 'evidence-1',
        sourceId: source.id,
        chapterId: testChapterId,
        kind: 'text_chunk',
        content: '在关键对话中，当对方开始沉默或暴力应对时，你需要营造安全感。安全感的建立需要两个条件：共同目的和相互尊重。',
        contentHash: 'test-hash-1',
        characterCount: 60,
        provenance: 'test-provenance',
        isActive: true,
      },
      update: {},
    });

    await prisma.bookEvidenceChunk.upsert({
      where: { id: 'evidence-2' },
      create: {
        id: 'evidence-2',
        sourceId: source.id,
        chapterId: testChapterId,
        kind: 'text_chunk',
        content: '如果对方感到不被尊重，他们会进入防御状态。此时你应该道歉，承认自己的错误，并重建相互尊重。',
        contentHash: 'test-hash-2',
        characterCount: 50,
        provenance: 'test-provenance',
        isActive: true,
      },
      update: {},
    });

    // Mock AI calls
    generateStructuredSpy = vi.spyOn(aiClient, 'generateStructured');
  }

  it('should complete full flow: Evidence → TrainingUnit → Question → Practice → Mastery', async () => {
    const { client: prisma } = await learningFixture();
    await setupTestData(prisma);
    
    // Mock AI config
    const mockConfig = {
      url: 'https://mock-ai.example.com',
      model: 'mock-model',
      apiKey: 'mock-api-key',
    };
    
    // === 阶段 1: 从 Evidence 提炼 TrainingUnit ===
    const evidenceInput = {
      config: mockConfig,
      bookId: testBookId,
      chapterId: testChapterId,
      evidenceChunks: [
        {
          id: 'evidence-1',
          content: '在关键对话中，当对方开始沉默或暴力应对时，你需要营造安全感。安全感的建立需要两个条件：共同目的和相互尊重。',
        },
        {
          id: 'evidence-2',
          content: '如果对方感到不被尊重，他们会进入防御状态。此时你应该道歉，承认自己的错误，并重建相互尊重。',
        }
      ]
    };

    // Mock TrainingUnit extraction
    generateStructuredSpy.mockResolvedValueOnce({
      units: [
        {
          title: '营造安全感',
          principle: '在对话陷入僵局时，优先营造安全感',
          trigger: '对方开始沉默、暴力应对或进入防御状态',
          signals: ['对方不说话', '对方语气激烈', '对方回避眼神接触'],
          wrongPatterns: ['继续说服', '提高音量', '指责对方'],
          recommendedAction: '暂停对话，重建共同目的和相互尊重',
          reasoning: '只有在安全的环境下，人们才愿意开放交流',
          boundaries: '如果对方有人身安全风险，应优先保护自己',
          difficulty: 2,
          sourceQuotes: ['在关键对话中，当对方开始沉默或暴力应对时，你需要营造安全感。']
        }
      ]
    });

    const trainingUnits = await extractTrainingUnits(evidenceInput);

    expect(trainingUnits).toHaveLength(1);
    expect(trainingUnits[0].title).toBe('营造安全感');
    expect(trainingUnits[0].sourceQuotes).toHaveLength(1);

    // 写入数据库
    const createdKP = await prisma.knowledgePoint.create({
      data: {
        id: 'kp-phase-b-1',
        bookId: testBookId,
        evidenceId: 'evidence-1',
        title: trainingUnits[0].title,
        content: trainingUnits[0].principle, // 使用 principle 作为 content
        principle: trainingUnits[0].principle,
        trigger: trainingUnits[0].trigger,
        signals: JSON.stringify(trainingUnits[0].signals),
        wrongPatterns: JSON.stringify(trainingUnits[0].wrongPatterns),
        recommendedAction: trainingUnits[0].recommendedAction,
        reasoning: trainingUnits[0].reasoning,
        boundaries: trainingUnits[0].boundaries,
        difficulty: trainingUnits[0].difficulty,
        sourceChapterIds: JSON.stringify([testChapterId]),
        sourceChunkIds: JSON.stringify(['evidence-1']),
        sourceQuotes: JSON.stringify(trainingUnits[0].sourceQuotes),
      }
    });

    expect(createdKP.id).toBe('kp-phase-b-1');

    // === 阶段 2: 从 TrainingUnit 生成 Question ===
    const questionInput = {
      config: mockConfig,
      knowledgePointId: createdKP.id,
      bookId: testBookId,
      knowledgePoint: {
        title: createdKP.title,
        principle: createdKP.principle || '',
        trigger: createdKP.trigger || '',
        signals: JSON.parse(createdKP.signals || '[]'),
        wrongPatterns: JSON.parse(createdKP.wrongPatterns || '[]'),
        recommendedAction: createdKP.recommendedAction || '',
        reasoning: createdKP.reasoning || '',
        boundaries: createdKP.boundaries || '',
        sourceQuotes: JSON.parse(createdKP.sourceQuotes || '[]'),
      },
      count: 2
    };

    // Mock Question generation
    generateStructuredSpy.mockResolvedValueOnce({
      questions: [
        {
          type: 'scenario_judgment',
          scenario: '你和同事在讨论项目方案时，对方突然不说话了，眼神回避，双臂交叉抱在胸前。',
          question: '这种情况下，你应该首先做什么？',
          options: [
            '继续阐述你的方案，说服对方',
            '提高音量，让对方注意听',
            '暂停讨论，重建安全感',
            '指出对方的防御姿态'
          ],
          correctAnswerIndex: 2,
          explanation: '对方的肢体语言表明已经进入防御状态，此时继续推进会适得其反。应该暂停，重建共同目的和相互尊重。',
          commonMistake: '很多人会继续说服，认为只要把道理讲清楚对方就会理解，但这会让对方更加防御。',
          sourceQuotes: ['在关键对话中，当对方开始沉默或暴力应对时，你需要营造安全感。']
        },
        {
          type: 'next_action',
          scenario: '你的伴侣因为你忘记重要纪念日而生气，现在语气激烈地指责你不重视这段关系。',
          question: '下一步最合适的做法是什么？',
          options: [
            '解释你最近工作很忙',
            '道歉并承认错误',
            '指出对方反应过度',
            '转移话题缓和气氛'
          ],
          correctAnswerIndex: 1,
          explanation: '对方感到不被尊重，此时应该真诚道歉，重建相互尊重，而不是辩解或指责。',
          commonMistake: '很多人会本能地解释或辩护，但这会让对方觉得你在推卸责任。',
          sourceQuotes: ['在关键对话中，当对方开始沉默或暴力应对时，你需要营造安全感。']
        }
      ]
    });

    const questions = await generateScenarioQuestions(questionInput);

    expect(questions).toHaveLength(2);
    expect(questions[0].type).toBe('scenario_judgment');
    expect(questions[0].scenario.length).toBeGreaterThan(30);
    expect(questions[1].type).toBe('next_action');

    // 创建 LearningSession
    await prisma.learningSession.create({
      data: {
        id: 'test-session-phase-b',
        userId: testUserId,
        bookId: testBookId,
        localDate: '2026-08-20',
        timezone: 'Asia/Shanghai',
        topic: 'Phase B Integration Test',
        questionCount: 2,
        newQuestionCount: 2,
        reviewQuestionCount: 0,
        status: 'ready',
      }
    });

    // 写入数据库
    const createdQuestions = await Promise.all(
      questions.map((q, index) =>
        prisma.learningQuestion.create({
          data: {
            id: `q-phase-b-${index + 1}`,
            sessionId: 'test-session-phase-b',
            bookId: testBookId,
            chapterId: testChapterId,
            evidenceId: 'evidence-1',
            evidenceHash: 'test-evidence-hash',
            sourceGrade: 'verified',
            sequence: index + 1,
            type: q.type,
            category: 'scenario_judgment',
            scenario: q.scenario,
            prompt: q.question,
            options: JSON.stringify(q.options),
            referenceAnswer: String(q.correctAnswerIndex),
            explanation: q.explanation,
            commonMistake: q.commonMistake || '',
            scoringRule: 'exact_match',
            difficulty: 'medium',
            knowledgePointId: createdKP.id,
            sourceChunkIds: JSON.stringify(['evidence-1']),
            sourceQuotes: JSON.stringify(q.sourceQuotes || []),
          }
        })
      )
    );

    expect(createdQuestions).toHaveLength(2);

    // === 阶段 3: 用户答题并更新 Mastery ===
    // 第一次答对
    console.log('Calling updateMastery with:', {
      userId: testUserId,
      knowledgePointId: createdKP.id,
      isCorrect: true,
    });

    await updateMastery(prisma, {
      userId: testUserId,
      knowledgePointId: createdKP.id,
      isCorrect: true,
    });

    let mastery = await prisma.knowledgeMastery.findUnique({
      where: {
        userId_knowledgePointId: {
          userId: testUserId,
          knowledgePointId: createdKP.id,
        },
      },
    });

    console.log('Mastery after first attempt:', mastery);

    expect(mastery?.appearanceCount).toBe(1);
    expect(mastery?.correctCount).toBe(1);
    expect(mastery?.masteryScore).toBe(20);

    // 第二次答对（连续答对）
    await updateMastery(prisma, {
      userId: testUserId,
      knowledgePointId: createdKP.id,
      isCorrect: true,
    });

    mastery = await prisma.knowledgeMastery.findUnique({
      where: {
        userId_knowledgePointId: {
          userId: testUserId,
          knowledgePointId: createdKP.id,
        },
      },
    });

    expect(mastery?.appearanceCount).toBe(2);
    expect(mastery?.correctCount).toBe(2);
    expect(mastery?.consecutiveCorrect).toBe(2);
    expect(mastery?.masteryScore).toBe(50); // 20 + 20 + 10 (连续奖励)

    // === 阶段 4: 获取统计 ===
    const stats = await getMasteryStats(prisma, testUserId, testBookId);

    expect(stats.total).toBe(1);
    expect(stats.practicing).toBe(1); // score 50, 在 20-79 之间
  });
});
