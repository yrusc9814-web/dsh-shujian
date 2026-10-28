/**
 * Evidence Verification
 *
 * 验证 AI 生成的引文是否真实存在于原文中
 *
 * 原则：
 * - 允许格式归一化（全角/半角、标点、空白、Unicode）
 * - 禁止语义相似替代
 * - 归一化后必须逐字匹配
 */

/**
 * Unicode 归一化
 */
function normalizeUnicode(text: string): string {
  return text.normalize('NFKC');
}

/**
 * 标点符号归一化
 * 将中英文标点统一
 */
function normalizePunctuation(text: string): string {
  return text
    // 中文逗号 → 英文逗号
    .replace(/，/g, ',')
    // 中文句号 → 英文句号
    .replace(/。/g, '.')
    // 中文分号 → 英文分号
    .replace(/；/g, ';')
    // 中文冒号 → 英文冒号
    .replace(/：/g, ':')
    // 中文问号 → 英文问号
    .replace(/？/g, '?')
    // 中文感叹号 → 英文感叹号
    .replace(/！/g, '!')
    // 中文左括号 → 英文左括号
    .replace(/（/g, '(')
    // 中文右括号 → 英文右括号
    .replace(/）/g, ')')
    // 中文左方括号 → 英文左方括号
    .replace(/【/g, '[')
    // 中文右方括号 → 英文右方括号
    .replace(/】/g, ']')
    // 中文左书名号 → 英文双引号
    .replace(/《/g, '"')
    // 中文右书名号 → 英文双引号
    .replace(/》/g, '"')
    // 中文左单引号 → 英文单引号
    .replace(/'/g, "'")
    // 中文右单引号 → 英文单引号
    .replace(/'/g, "'")
    // 中文左双引号 → 英文双引号
    .replace(/"/g, '"')
    // 中文右双引号 → 英文双引号
    .replace(/"/g, '"')
    // 省略号归一化
    .replace(/…+/g, '...')  // 中文省略号 → 三点
    .replace(/\.{2,}/g, '...'); // 多个点 → 三点
}

/**
 * 空白符归一化
 * 将所有空白字符（空格、NBSP、制表符、换行）统一为单个空格
 */
function normalizeWhitespace(text: string): string {
  return text
    // 所有类型的空白字符 → 单个空格
    .replace(/[\s  　]+/g, ' ')
    .trim();
}

/**
 * 完整归一化
 */
export function normalizeText(text: string): string {
  return normalizeWhitespace(
    normalizePunctuation(
      normalizeUnicode(text)
    )
  );
}

/**
 * 别名：用于比较的归一化
 */
export const normalizeForComparison = normalizeText;

/**
 * 验证引文是否存在于原文中
 *
 * @param quote - AI 生成的引文
 * @param sourceText - 原文（Evidence Chunk content）
 * @returns 是否匹配
 */
export function verifyQuote(quote: string, sourceText: string): boolean {
  const normalizedQuote = normalizeText(quote);
  const normalizedSource = normalizeText(sourceText);

  return normalizedSource.includes(normalizedQuote);
}

/**
 * 批量验证引文
 *
 * @param quotes - AI 生成的引文列表
 * @param sourceTexts - 原文列表（可能来自多个 Evidence Chunk）
 * @returns 每个引文的验证结果
 */
export function verifyQuotes(
  quotes: string[],
  sourceTexts: string[]
): Array<{ quote: string; verified: boolean; matchedSource?: string }> {
  return quotes.map(quote => {
    const normalizedQuote = normalizeText(quote);

    for (const sourceText of sourceTexts) {
      const normalizedSource = normalizeText(sourceText);
      if (normalizedSource.includes(normalizedQuote)) {
        return { quote, verified: true, matchedSource: sourceText };
      }
    }

    return { quote, verified: false };
  });
}

/**
 * 找到引文在原文中的位置（用于调试）
 */
export function findQuotePosition(quote: string, sourceText: string): number | null {
  const normalizedQuote = normalizeText(quote);
  const normalizedSource = normalizeText(sourceText);

  const position = normalizedSource.indexOf(normalizedQuote);
  return position >= 0 ? position : null;
}
