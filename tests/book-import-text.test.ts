import { describe, expect, it } from 'vitest';
import { parseTxt } from '../backend/src/modules/book-import/text.js';

describe('本地 TXT 解析', () => {
  const body = Array.from({ length: 40 }, (_, index) => `这是第 ${index + 1} 段用于验证自动导入、章节切分与证据构建的中文正文内容。它包含足够的自然语言文字，并保持稳定的段落结构。`).join('\n\n');

  it('自动识别 UTF-8 BOM、书名作者和中文章节', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`书名：测试书籍\n作者：测试作者\n\n第一章 开始\n\n${body}\n\n第二章 继续\n\n${body}`, 'utf8')]);
    const parsed = parseTxt(bytes, '01_测试书籍_精校版.txt');
    expect(parsed.detectedEncoding).toBe('utf-8-bom');
    expect(parsed.title).toBe('测试书籍');
    expect(parsed.authors).toEqual(['测试作者']);
    expect(parsed.chapters.length).toBeGreaterThan(1);
    expect(parsed.characterCount).toBeGreaterThan(500);
  });

  it('无章节时建立正文章节，并保守过滤纯页码', () => {
    const parsed = parseTxt(Buffer.from(`${body}\n\n12\n\n${body}`, 'utf8'), '无章节 TXT下载.txt');
    expect(parsed.chapters).toHaveLength(1);
    expect(parsed.chapters[0].title).toBe('正文');
    expect(parsed.excludedCount).toBeGreaterThan(0);
  });

  it('正文不足时不生成半成品', () => {
    expect(() => parseTxt(Buffer.from('短文本', 'utf8'), '短文本.txt')).toThrow('书籍正文过短');
  });
});
