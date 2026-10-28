import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { codePointLength, normalizeEvidenceText, planEvidenceChunks } from '../backend/src/modules/books/evidence.js';

describe('evidence chunk coverage', () => {
  it('rebalances a short tail without dropping text or exceeding size bounds', () => {
    const paragraphs = Array.from({ length: 10 }, (_, index) => ({ sequence: index + 1, locator: `chapter:1:paragraph:${index + 1}`, content: `${'证'.repeat(119)}${index + 1}。` }));
    paragraphs[9].content += '章节末尾标记';
    const chunks = planEvidenceChunks(paragraphs);
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => chunk.content).join('').replace(/\s/g, '')).toBe(paragraphs.map((paragraph) => normalizeEvidenceText(paragraph.content)).join(''));
    expect(chunks.at(-1)!.content).toContain('章节末尾标记');
    for (const chunk of chunks) {
      expect(chunk.characterCount).toBe(codePointLength(chunk.content));
      expect(chunk.characterCount).toBeGreaterThanOrEqual(500);
      expect(chunk.characterCount).toBeLessThanOrEqual(1200);
      expect(chunk.locator).toBe(`chapter:1:paragraph:${chunk.paragraphStart}`);
      expect(chunk.contentHash).toBe(createHash('sha256').update(chunk.content).digest('hex'));
      for (const index of [chunk.paragraphStart, chunk.paragraphEnd]) {
        expect(chunk.content).toContain(paragraphs[index - 1].content);
      }
    }
    expect(chunks.at(-1)!.paragraphEnd).toBe(10);
  });

  it.each([1201, 1230, 2401, 3601, 12001])('covers a %i-codepoint paragraph including its tail', (length) => {
    const content = '𠮷'.repeat(length - 5) + '终章尾标记';
    const chunks = planEvidenceChunks([{ sequence: 7, locator: 'chapter:2:p7', content }]);
    expect(chunks.map((chunk) => chunk.content).join('')).toBe(content);
    expect(chunks.every((chunk) => chunk.characterCount >= 500 && chunk.characterCount <= 1200)).toBe(true);
    expect(chunks.every((chunk) => chunk.paragraphStart === 7 && chunk.paragraphEnd === 7 && chunk.locator === 'chapter:2:p7')).toBe(true);
  });

  it.each([[400, 1100], [499, 701], [701, 499], [1100, 100, 1100], [100, 200, 1100, 100], [1100, 100, 100]])('preserves short paragraph groups %j anywhere in a long chapter', (...lengths) => {
    const paragraphs = lengths.map((length, index) => ({ sequence: index + 1, locator: `p${index + 1}`, content: String.fromCharCode(0x4e00 + index).repeat(length) }));
    const chunks = planEvidenceChunks(paragraphs);
    expect(chunks.map((chunk) => chunk.content).join('').replace(/\s/g, '')).toBe(paragraphs.map((paragraph) => paragraph.content).join(''));
    expect(chunks.every((chunk) => chunk.characterCount >= 500 && chunk.characterCount <= 1200)).toBe(true);
    for (const chunk of chunks) {
      expect(chunk.locator).toBe(`p${chunk.paragraphStart}`);
      expect(chunk.content).toContain(paragraphs[chunk.paragraphStart - 1].content[0]);
      expect(chunk.content).toContain(paragraphs[chunk.paragraphEnd - 1].content[0]);
    }
  });

  it('retains the rejection boundary for chapters shorter than 500 codepoints', () => {
    expect(planEvidenceChunks([{ sequence: 1, content: '短'.repeat(499) }])).toEqual([]);
    expect(planEvidenceChunks([{ sequence: 1, content: '证'.repeat(500) }])).toHaveLength(1);
  });
});
