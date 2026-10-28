import { describe, it, expect } from 'vitest';

// 从 question-generator.ts 导出这个函数用于测试
// 这里先定义测试，实际需要在 question-generator.ts 中 export 这个函数

describe('Question Quality Filter', () => {
  // 模拟低质量过滤器逻辑
  function isLowQualityQuestion(question: {
    scenario: string;
    question: string;
    options: string[];
    correctAnswerIndex: number;
  }): { isLowQuality: boolean; reason?: string } {
    const { scenario, question: questionText, options, correctAnswerIndex } = question;

    // 1. 检查是否是章节回忆题
    if (
      /第[0-9一二三四五六七八九十]+章/.test(questionText) ||
      /根据第[0-9一二三四五六七八九十]+章/.test(questionText) ||
      /章节|原文|书中/.test(questionText)
    ) {
      return { isLowQuality: true, reason: '章节回忆题' };
    }

    // 2. 检查是否是定义背诵题
    if (
      /定义是|什么是.*的定义|下列.*定义/.test(questionText) ||
      /概念是|什么是.*的概念/.test(questionText)
    ) {
      // 除非是专业术语
      if (!/关键对话|安全感|对话氛围/.test(questionText)) {
        return { isLowQuality: true, reason: '定义背诵题' };
      }
    }

    // 3. 检查选项是否过于相似
    const uniqueOptions = new Set(options.map(o => o.toLowerCase().trim()));
    if (uniqueOptions.size < options.length) {
      return { isLowQuality: true, reason: '选项重复' };
    }

    // 4. 检查答案是否可从题干直接抄
    const correctAnswer = options[correctAnswerIndex];
    if (scenario.includes(correctAnswer) || questionText.includes(correctAnswer)) {
      return { isLowQuality: true, reason: '答案可从题干直接抄' };
    }

    // 5. 检查是否缺少现实场景
    if (scenario.length < 30) {
      return { isLowQuality: true, reason: '场景描述太短' };
    }

    // 6. 检查是否没有行动/判断
    if (
      !/(应该|最好|建议|首先|接下来|如何|怎么|处理|做法|回应|判断)/.test(questionText)
    ) {
      return { isLowQuality: true, reason: '缺少行动或判断' };
    }

    return { isLowQuality: false };
  }

  describe('Chapter Recall Detection', () => {
    it('should reject "第X章" questions', () => {
      const question = {
        scenario: '你正在阅读一本关于沟通技巧的书',
        question: '第3章主要讲了什么内容？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('章节回忆题');
    });

    it('should reject "根据第X章" questions', () => {
      const question = {
        scenario: '你正在阅读一本关于沟通技巧的书',
        question: '根据第五章的内容，作者提出了什么观点？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('章节回忆题');
    });

    it('should reject "书中" questions', () => {
      const question = {
        scenario: '你正在学习沟通技巧',
        question: '书中提到了哪些沟通原则？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('章节回忆题');
    });
  });

  describe('Definition Recall Detection', () => {
    it('should reject definition questions', () => {
      const question = {
        scenario: '你正在学习沟通理论',
        question: '什么是积极倾听的定义？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('定义背诵题');
    });

    it('should allow key concept questions', () => {
      const question = {
        scenario: '你在和同事讨论一个紧急项目，气氛越来越紧张，双方声音都提高了，周围同事开始注意到你们的争执',
        question: '这种情况符合关键对话的特征吗？你应该如何判断？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(false);
    });
  });

  describe('Scenario Quality Check', () => {
    it('should reject short scenarios', () => {
      const question = {
        scenario: '你在开会',
        question: '你应该怎么做？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('场景描述太短');
    });

    it('should accept detailed scenarios', () => {
      const question = {
        scenario: '你在团队会议上提出了一个新方案，但同事小李立即表示反对，情绪激动地指出方案的各种问题',
        question: '在这种情况下，你应该首先做什么？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(false);
    });
  });

  describe('Action/Judgment Check', () => {
    it('should reject questions without action words', () => {
      const question = {
        scenario: '你在和同事讨论一个项目，气氛越来越紧张，双方都有些激动，周围同事开始注意到你们的对话',
        question: '这种情况是什么？',
        options: ['A', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('缺少行动或判断');
    });

    it('should accept action questions', () => {
      const question = {
        scenario: '你在和同事讨论一个项目，气氛越来越紧张，双方都有些激动，对方开始指责你的方案不可行',
        question: '你应该首先做什么？',
        options: ['保持冷静', '立即反驳', '离开现场', '找领导'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(false);
    });
  });

  describe('Answer in Scenario Check', () => {
    it('should reject when answer is in scenario', () => {
      const question = {
        scenario: '你应该保持冷静并认真倾听对方的观点',
        question: '在这种情况下，你应该怎么做？',
        options: ['保持冷静并认真倾听对方的观点', 'B', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('答案可从题干直接抄');
    });
  });

  describe('Duplicate Options Check', () => {
    it('should reject duplicate options', () => {
      const question = {
        scenario: '你在和同事讨论一个项目，气氛越来越紧张',
        question: '你应该怎么做？',
        options: ['保持冷静', '保持冷静', 'C', 'D'],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(true);
      expect(result.reason).toBe('选项重复');
    });
  });

  describe('Good Quality Questions', () => {
    it('should accept driving-test style questions', () => {
      const question = {
        scenario: '你正在和客户讨论项目需求，客户突然提高音量说："你们怎么总是不明白我的意思！"你感觉到对话开始失控。',
        question: '这时你应该首先做什么？',
        options: [
          '暂停对话，先处理情绪问题',
          '继续解释你的理解',
          '指出客户沟通方式有问题',
          '立即同意客户的所有要求',
        ],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(false);
    });

    it('should accept mistake identification questions', () => {
      const question = {
        scenario: '小张在团队会议上被批评后，立即开始为自己辩解，越说越激动，完全没有听取他人的意见。',
        question: '小张的做法主要存在什么问题？',
        options: [
          '没有先控制自己的情绪',
          '辩解得不够充分',
          '没有找领导帮忙',
          '选错了辩解的时机',
        ],
        correctAnswerIndex: 0,
      };

      const result = isLowQualityQuestion(question);
      expect(result.isLowQuality).toBe(false);
    });
  });
});
