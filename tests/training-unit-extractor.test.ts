import { describe, it, expect, vi, beforeEach } from 'vitest';
import { extractTrainingUnits, type TrainingUnitInput } from '../backend/src/modules/learning/training-unit-extractor.js';
import { createLearningAiClient, type LearningAiClient } from '../backend/src/modules/learning/ai-client.js';

describe('Training Unit Extractor', () => {
  let generateStructuredSpy: ReturnType<typeof vi.fn>;
  let client: LearningAiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    generateStructuredSpy = vi.fn();
    client = createLearningAiClient(async () => ({ content: '{}', protocol: 'dsh' }));
    client = { ...client, generateStructured: generateStructuredSpy };
  });

  describe('extractTrainingUnits', () => {
    it('should extract valid training units', async () => {
      const input: TrainingUnitInput = {
        client,
        bookId: 'book-1',
        chapterId: 'chapter-1',
        evidenceChunks: [
          {
            id: 'evidence-1',
            content: '关键对话有三个特征：高风险、不同观点、激烈情绪。当对话从问题讨论变成人身攻击时，你就知道对话已经不再安全。',
            locator: '第1章'
          }
        ]
      };

      generateStructuredSpy.mockResolvedValue({
        units: [
          {
            title: '识别关键对话',
            principle: '当对话同时具备高风险、不同观点、激烈情绪时，就是关键对话',
            trigger: '当你感觉到对话气氛紧张',
            signals: ['双方声音变大', '对方开始打断'],
            wrongPatterns: ['误以为只是普通争论', '忽视情绪信号'],
            recommendedAction: '暂停对话，先处理情绪',
            reasoning: '情绪和安全感比内容更重要',
            boundaries: '如果对方需要冷静，不要强行继续',
            difficulty: 2,
            sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪']
          }
        ]
      });

      const result = await extractTrainingUnits(input);

      expect(result).toHaveLength(1);
      expect(result[0].title).toBe('识别关键对话');
      expect(result[0].sourceQuotes).toHaveLength(1);
      expect(result[0].sourceChunkIds).toEqual(['evidence-1']);
    });

    it('should reject units with unverified quotes', async () => {
      const input: TrainingUnitInput = {
        client,
        bookId: 'book-1',
        chapterId: 'chapter-1',
        evidenceChunks: [
          {
            id: 'evidence-1',
            content: '这是真实的内容。',
          }
        ]
      };

      generateStructuredSpy.mockResolvedValue({
        units: [
          {
            title: '测试知识点',
            principle: '测试原则',
            trigger: '测试触发',
            signals: ['信号1'],
            wrongPatterns: ['错误1'],
            recommendedAction: '测试行动',
            reasoning: '测试原因',
            boundaries: '测试边界',
            difficulty: 1,
            sourceQuotes: ['这是伪造的引用，不存在于原文'] // 故意伪造
          }
        ]
      });

      const result = await extractTrainingUnits(input);

      expect(result).toHaveLength(0); // 应该被拒绝
    });

    it('should reject duplicate titles', async () => {
      const input: TrainingUnitInput = {
        client,
        bookId: 'book-1',
        chapterId: 'chapter-1',
        evidenceChunks: [
          {
            id: 'evidence-1',
            content: '关键对话有三个特征：高风险、不同观点、激烈情绪。',
          }
        ],
        existingTitles: ['识别关键对话'] // 已存在
      };

      generateStructuredSpy.mockResolvedValue({
        units: [
          {
            title: '识别关键对话', // 重复
            principle: '测试原则',
            trigger: '测试触发',
            signals: ['信号1'],
            wrongPatterns: ['错误1'],
            recommendedAction: '测试行动',
            reasoning: '测试原因',
            boundaries: '测试边界',
            difficulty: 1,
            sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪']
          }
        ]
      });

      const result = await extractTrainingUnits(input);

      expect(result).toHaveLength(0); // 应该因为重复被拒绝
    });

    it('should handle normalized quotes with punctuation differences', async () => {
      const input: TrainingUnitInput = {
        client,
        bookId: 'book-1',
        chapterId: 'chapter-1',
        evidenceChunks: [
          {
            id: 'evidence-1',
            content: '关键对话有三个特征：高风险、不同观点、激烈情绪。',
          }
        ]
      };

      generateStructuredSpy.mockResolvedValue({
        units: [
          {
            title: '测试知识点',
            principle: '测试原则',
            trigger: '测试触发',
            signals: ['信号1'],
            wrongPatterns: ['错误1'],
            recommendedAction: '测试行动',
            reasoning: '测试原因',
            boundaries: '测试边界',
            difficulty: 1,
            sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪。'] // 完全相同的标点
          }
        ]
      });

      const result = await extractTrainingUnits(input);

      expect(result).toHaveLength(1); // 应该通过标准化验证
      expect(result[0].sourceQuotes).toHaveLength(1);
    });

    it('should return empty array when no evidence chunks', async () => {
      const input: TrainingUnitInput = {
        client,
        bookId: 'book-1',
        chapterId: 'chapter-1',
        evidenceChunks: []
      };

      const result = await extractTrainingUnits(input);

      expect(result).toEqual([]);
      expect(generateStructuredSpy).not.toHaveBeenCalled();
    });

    it('should handle AI returning no units', async () => {
      const input: TrainingUnitInput = {
        client,
        bookId: 'book-1',
        chapterId: 'chapter-1',
        evidenceChunks: [
          {
            id: 'evidence-1',
            content: '测试内容',
          }
        ]
      };

      generateStructuredSpy.mockResolvedValue({
        units: []
      });

      const result = await extractTrainingUnits(input);

      expect(result).toEqual([]);
    });
  });
});
