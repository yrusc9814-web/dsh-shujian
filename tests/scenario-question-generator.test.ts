import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateScenarioQuestions, type ScenarioQuestionInput } from '../backend/src/modules/learning/scenario-question-generator.js';
import { createLearningAiClient, type LearningAiClient } from '../backend/src/modules/learning/ai-client.js';

describe('Scenario Question Generator', () => {
  let generateStructuredSpy: ReturnType<typeof vi.fn>;
  let client: LearningAiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    generateStructuredSpy = vi.fn();
    client = createLearningAiClient(async () => ({ content: '{}', protocol: 'dsh' }));
    client = { ...client, generateStructured: generateStructuredSpy };
  });

  const mockKnowledgePoint = {
    title: '识别关键对话',
    principle: '当对话同时具备高风险、不同观点、激烈情绪时，就是关键对话',
    trigger: '当你感觉到对话气氛紧张',
    signals: ['双方声音变大', '对方开始打断', '心跳加速'],
    wrongPatterns: ['误以为只是普通争论', '忽视情绪信号'],
    recommendedAction: '暂停对话，先处理情绪',
    reasoning: '情绪和安全感比内容更重要',
    boundaries: '如果对方需要冷静，不要强行继续',
    sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪']
  };

  describe('generateScenarioQuestions', () => {
    it('should generate valid scenario questions', async () => {
      const input: ScenarioQuestionInput = {
        client,
        knowledgePointId: 'kp-1',
        bookId: 'book-1',
        knowledgePoint: mockKnowledgePoint,
        count: 1
      };

      generateStructuredSpy.mockResolvedValue({
        questions: [
          {
            type: 'next_action',
            scenario: '你在团队会议上提出一个新方案，你的同事小李立刻打断你说："这个想法根本不可行，你考虑过成本吗？"语气有些激动。其他同事开始低头看手机，气氛变得紧张。',
            question: '这时你应该首先做什么？',
            options: [
              '立即解释方案的成本效益',
              '暂停讨论，先确认小李的具体担忧',
              '请求会议主持人控制秩序',
              '忽略小李的反对，继续讲完'
            ],
            correctAnswerIndex: 1,
            explanation: '这是关键对话场景，应该先处理安全感',
            commonMistake: '很多人会急于自我辩护',
            sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪']
          }
        ]
      });

      const result = await generateScenarioQuestions(input);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('next_action');
      expect(result[0].scenario.length).toBeGreaterThan(50);
      expect(result[0].options).toHaveLength(4);
    });

    it('should reject questions with unverified quotes', async () => {
      const input: ScenarioQuestionInput = {
        client,
        knowledgePointId: 'kp-1',
        bookId: 'book-1',
        knowledgePoint: mockKnowledgePoint,
        count: 1
      };

      generateStructuredSpy.mockResolvedValue({
        questions: [
          {
            type: 'next_action',
            scenario: '你在开会时遇到了冲突。这个场景描述足够长，超过了五十个字符，满足了最小长度要求。',
            question: '你应该怎么做？',
            options: ['选项A', '选项B', '选项C'],
            correctAnswerIndex: 0,
            explanation: '解释',
            commonMistake: '错误',
            sourceQuotes: ['这是完全伪造的引用，不在原文中'] // 伪造引用
          }
        ]
      });

      const result = await generateScenarioQuestions(input);

      expect(result).toHaveLength(0); // 应该被拒绝
    });

    it('should reject low quality questions', async () => {
      const input: ScenarioQuestionInput = {
        client,
        knowledgePointId: 'kp-1',
        bookId: 'book-1',
        knowledgePoint: mockKnowledgePoint,
        count: 1
      };

      generateStructuredSpy.mockResolvedValue({
        questions: [
          {
            type: 'next_action',
            scenario: '短场景', // 太短
            question: '第几章提到了关键对话？', // 章节回忆题
            options: ['第1章', '第2章', '第3章'],
            correctAnswerIndex: 0,
            explanation: '解释',
            commonMistake: '错误',
            sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪']
          }
        ]
      });

      const result = await generateScenarioQuestions(input);

      expect(result).toHaveLength(0); // 应该因为低质量被拒绝
    });

    it('should reject duplicate scenarios', async () => {
      const existingScenario = '你在团队会议上提出一个新方案，你的同事小李立刻打断你说："这个想法根本不可行"';

      const input: ScenarioQuestionInput = {
        client,
        knowledgePointId: 'kp-1',
        bookId: 'book-1',
        knowledgePoint: mockKnowledgePoint,
        count: 1,
        existingScenarios: [existingScenario]
      };

      generateStructuredSpy.mockResolvedValue({
        questions: [
          {
            type: 'next_action',
            scenario: '你在团队会议上提出新方案，同事小李打断你说这个想法不可行', // 相似场景
            question: '你应该怎么做？',
            options: [
              '立即解释方案的成本效益',
              '暂停讨论，先确认小李的具体担忧',
              '请求会议主持人控制秩序',
              '忽略小李的反对，继续讲完'
            ],
            correctAnswerIndex: 1,
            explanation: '解释',
            commonMistake: '错误',
            sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪']
          }
        ]
      });

      const result = await generateScenarioQuestions(input);

      expect(result).toHaveLength(0); // 应该因为场景重复被拒绝
    });

    it('should accept questions with valid types', async () => {
      const input: ScenarioQuestionInput = {
        client,
        knowledgePointId: 'kp-1',
        bookId: 'book-1',
        knowledgePoint: mockKnowledgePoint,
        count: 1
      };

      const validTypes = ['judgment', 'action', 'mistake_identification', 'dialogue_response', 'sequence', 'boundary'];

      for (const type of validTypes) {
        generateStructuredSpy.mockResolvedValue({
          questions: [
            {
              type: type as any,
              scenario: '这是一个足够长的场景描述，超过了五十个字符的最小要求，并且包含了具体的情境信息。',
              question: '你应该怎么判断？',
              options: ['选项A', '选项B', '选项C'],
              correctAnswerIndex: 0,
              explanation: '这是解释',
              commonMistake: '这是常见错误',
              sourceQuotes: ['关键对话有三个特征：高风险、不同观点、激烈情绪']
            }
          ]
        });

        const result = await generateScenarioQuestions(input);
        expect(result).toHaveLength(1);
        expect(result[0].type).toBe(type);
      }
    });

    it('should handle AI returning no questions', async () => {
      const input: ScenarioQuestionInput = {
        client,
        knowledgePointId: 'kp-1',
        bookId: 'book-1',
        knowledgePoint: mockKnowledgePoint,
        count: 1
      };

      generateStructuredSpy.mockResolvedValue({
        questions: []
      });

      const result = await generateScenarioQuestions(input);

      expect(result).toEqual([]);
    });

    it('should verify quotes flexibly', async () => {
      const input: ScenarioQuestionInput = {
        client,
        knowledgePointId: 'kp-1',
        bookId: 'book-1',
        knowledgePoint: mockKnowledgePoint,
        count: 1
      };

      generateStructuredSpy.mockResolvedValue({
        questions: [
          {
            type: 'next_action',
            scenario: '这是一个足够长的场景描述，超过了五十个字符的最小要求，并且包含了具体的情境信息。',
            question: '你应该怎么做？',
            options: ['选项A', '选项B', '选项C'],
            correctAnswerIndex: 0,
            explanation: '解释',
            commonMistake: '错误',
            sourceQuotes: ['关键对话有三个特征'] // 部分引用
          }
        ]
      });

      const result = await generateScenarioQuestions(input);

      expect(result).toHaveLength(1); // 应该通过部分匹配
    });
  });
});
