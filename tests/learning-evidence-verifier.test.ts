import { describe, it, expect } from 'vitest';

/**
 * Evidence Verifier - Quote Normalization and Verification
 * Phase B 要求：严格验证 AI 生成的引文是否真实存在于原文中
 */

// Normalization function to be implemented
function normalizeForVerification(text: string): string {
  let normalized = text;

  // Unicode normalization
  normalized = normalized.normalize('NFKC');

  // Replace full-width punctuation with half-width
  normalized = normalized.replace(/,/g, ',');
  normalized = normalized.replace(/:/g, ':');
  normalized = normalized.replace(/;/g, ';');
  normalized = normalized.replace(/!/g, '!');
  normalized = normalized.replace(/\?/g, '?');

  // Normalize parentheses
  normalized = normalized.replace(/（/g, '(');
  normalized = normalized.replace(/）/g, ')');

  // Normalize quotes - double quotes
  normalized = normalized.replace(/[“”]/g, '"');
  // Normalize quotes - single quotes
  normalized = normalized.replace(/[‘’]/g, "'");
  // Normalize Japanese quotes
  normalized = normalized.replace(/[「」]/g, '"');
  normalized = normalized.replace(/[『』]/g, '"');

  // Replace NBSP with regular space
  normalized = normalized.replace(/ /g, ' ');

  // Normalize whitespace
  normalized = normalized.replace(/\s+/g, ' ');

  // Trim
  normalized = normalized.trim();

  return normalized;
}

describe('Evidence Verifier - Quote Normalization', () => {
  describe('normalizeForVerification', () => {
    it('should handle basic text unchanged', () => {
      expect(normalizeForVerification('hello world')).toBe('hello world');
      expect(normalizeForVerification('simple text')).toBe('simple text');
    });

    it('should normalize Unicode', () => {
      // NFKC normalization
      expect(normalizeForVerification('ﬁ')).toBe('fi'); // fi ligature
    });

    it('should normalize full-width to half-width punctuation', () => {
      expect(normalizeForVerification('hello,world')).toBe('hello,world');
      expect(normalizeForVerification('title:subtitle')).toBe('title:subtitle');
      expect(normalizeForVerification('first;second')).toBe('first;second');
    });

    it('should normalize parentheses', () => {
      expect(normalizeForVerification('text(note)')).toBe('text(note)');
    });

    it('should normalize quotes', () => {
      // Test using character codes to avoid encoding issues
      const leftDouble = String.fromCharCode(0x201C);
      const rightDouble = String.fromCharCode(0x201D);
      const leftSingle = String.fromCharCode(0x2018);
      const rightSingle = String.fromCharCode(0x2019);
      const leftCorner = String.fromCharCode(0x300C);
      const rightCorner = String.fromCharCode(0x300D);

      expect(normalizeForVerification(leftDouble + 'quote' + rightDouble)).toBe('"quote"');
      expect(normalizeForVerification(leftSingle + 'quote' + rightSingle)).toBe("'quote'");
      expect(normalizeForVerification(leftCorner + 'quote' + rightCorner)).toBe('"quote"');
    });

    it('should replace NBSP with space', () => {
      expect(normalizeForVerification('word word')).toBe('word word');
    });

    it('should collapse multiple spaces', () => {
      expect(normalizeForVerification('word  word')).toBe('word word');
      expect(normalizeForVerification('word   \t  word')).toBe('word word');
    });

    it('should trim whitespace', () => {
      expect(normalizeForVerification('  text  ')).toBe('text');
      expect(normalizeForVerification('\ntext\n')).toBe('text');
    });

    it('should handle complex real-world cases', () => {
      const input = '  "Hello, world!" said John. ';
      const expected = '"Hello, world!" said John.';
      expect(normalizeForVerification(input)).toBe(expected);
    });
  });
});

describe('Evidence Verifier - Quote Verification Logic', () => {
  it('should verify exact match after normalization', () => {
    const sourceText = 'This is the original text from the book.';
    const quote = 'original text';

    const normalizedSource = normalizeForVerification(sourceText);
    const normalizedQuote = normalizeForVerification(quote);

    expect(normalizedSource).toContain(normalizedQuote);
  });

  it('should reject quotes not in source', () => {
    const sourceText = 'This is the original text.';
    const fakeQuote = 'fabricated content';

    const normalizedSource = normalizeForVerification(sourceText);
    const normalizedQuote = normalizeForVerification(fakeQuote);

    expect(normalizedSource).not.toContain(normalizedQuote);
  });

  it('should accept quotes with different punctuation styles', () => {
    const sourceText = 'The author said, "This is important."';
    const quote = '"This is important."'; // Using different quote marks

    const normalizedSource = normalizeForVerification(sourceText);
    const normalizedQuote = normalizeForVerification(quote);

    expect(normalizedSource).toContain(normalizedQuote);
  });
});
