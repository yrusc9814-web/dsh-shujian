import { describe, it, expect } from 'vitest';
import { verifyQuote, verifyQuotes } from '../backend/src/modules/learning/evidence-verification.js';

describe('Evidence Verification', () => {
  describe('verifyQuote', () => {
    it('should verify exact match', () => {
      const quote = '这是一段测试文本';
      const source = '前面的内容。这是一段测试文本。后面的内容。';
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should handle full-width vs half-width', () => {
      const quote = '这是一段测试文本123';
      const source = '这是一段测试文本１２３';
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should normalize Chinese punctuation', () => {
      const quote = '你好，世界！这是：测试；内容？';
      const source = '你好,世界!这是:测试;内容?';
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should normalize whitespace', () => {
      const quote = '这是  一段   测试\n文本';
      const source = '这是 一段 测试 文本';
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should normalize NBSP', () => {
      const quote = '这是 测试';
      const source = '这是 测试'; // NBSP (U+00A0)
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should normalize Chinese quotes', () => {
      const quote = '他说："你好"';
      const source = '他说:"你好"';
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should normalize brackets', () => {
      const quote = '这是（测试）内容';
      const source = '这是(测试)内容';
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should reject non-existent quote', () => {
      const quote = '这段文字不存在';
      const source = '这是另外的内容';
      expect(verifyQuote(quote, source)).toBe(false);
    });

    it('should reject paraphrased quote', () => {
      const quote = '这是一个测试';
      const source = '这是一次测试'; // 相似但不完全一样
      expect(verifyQuote(quote, source)).toBe(false);
    });

    it('should handle real book quote', () => {
      const quote = '关键对话有三个特征：高风险、不同观点、激烈情绪。';
      const source = `
        什么是关键对话？关键对话有三个特征：高风险、不同观点、激烈情绪。
        当你面临这些情况时，你需要特别小心。
      `;
      expect(verifyQuote(quote, source)).toBe(true);
    });

    it('should handle complex punctuation normalization', () => {
      const quote = '作者提出："我们应该……保持冷静。"';
      const source = '作者提出:"我们应该...保持冷静."';
      expect(verifyQuote(quote, source)).toBe(true);
    });
  });

  describe('verifyQuotes', () => {
    it('should verify multiple quotes', () => {
      const quotes = [
        '第一段引文',
        '第二段引文',
        '不存在的引文',
      ];
      const sources = [
        '前文。第一段引文。后文。',
        '其他内容。第二段引文。结尾。',
      ];

      const results = verifyQuotes(quotes, sources);

      expect(results).toHaveLength(3);
      expect(results[0].verified).toBe(true);
      expect(results[1].verified).toBe(true);
      expect(results[2].verified).toBe(false);
    });

    it('should identify matched source', () => {
      const quotes = ['测试引文'];
      const sources = [
        '第一个来源',
        '包含测试引文的来源',
      ];

      const results = verifyQuotes(quotes, sources);

      expect(results[0].verified).toBe(true);
      expect(results[0].matchedSource).toBe('包含测试引文的来源');
    });
  });
});
