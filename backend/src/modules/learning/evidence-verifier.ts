/**
 * Evidence Verification - 引文核验
 * Phase B: 确保 AI 生成的引文真实存在于原文中
 */

export interface VerificationOptions {
  strictMode?: boolean; // 严格模式（默认 true）
}

/**
 * 标准化文本用于核验
 *
 * 处理：
 * 1. Unicode normalization (NFC)
 * 2. 全角→半角（排除中文标点）
 * 3. 中英文标点统一
 * 4. 空白符标准化
 * 5. 去除首尾空白
 */
export function normalizeForVerification(text: string): string {
  // 1. Unicode NFC normalization
  let normalized = text.normalize('NFC');

  // 2. 全角→半角（仅数字字母）
  normalized = normalized.replace(/[！-～]/g, (char) => {
    const code = char.charCodeAt(0);
    // 全角字符范围 0xFF01-0xFF5E 对应半角 0x21-0x7E
    // 但保留中文标点（在其它步骤处理）
    if (code >= 0xff01 && code <= 0xff5e) {
      const halfWidth = String.fromCharCode(code - 0xfee0);
      // 只转换数字字母，不转换标点
      if (/[0-9A-Za-z]/.test(halfWidth)) {
        return halfWidth;
      }
    }
    return char;
  });

  // 3. 中英文标点统一
  const punctuationMap: Record<string, string> = {
    // 逗号
    '，': ',',
    '、': ',',
    // 句号
    '。': '.',
    // 冒号
    '：': ':',
    // 分号
    '；': ';',
    // 问号
    '？': '?',
    // 感叹号
    '！': '!',
    // 括号
    '（': '(',
    '）': ')',
    '【': '[',
    '】': ']',
    '《': '<',
    '》': '>',
    // 引号
    '\u201c': '"',  // 左双引号
    '\u201d': '"',  // 右双引号
    '\u2018': "'",  // 左单引号
    '\u2019': "'",  // 右单引号
    '「': '"',
    '」': '"',
    '『': '"',
    '』': '"',
    // 破折号
    '—': '-',
    '–': '-',
    // 省略号
    '…': '...',
    '⋯': '...',
  };

  for (const [cn, en] of Object.entries(punctuationMap)) {
    normalized = normalized.replaceAll(cn, en);
  }

  // 4. 空白符标准化
  normalized = normalized
    // NBSP → 普通空格
    .replace(/ /g, ' ')
    // 其它 Unicode 空白 → 普通空格
    .replace(/[ -​  　]/g, ' ')
    // 制表符 → 空格
    .replace(/\t/g, ' ')
    // 换行符 → 空格
    .replace(/[\r\n]+/g, ' ')
    // 多个空格 → 单空格
    .replace(/ +/g, ' ')
    // 去除首尾空白
    .trim();

  return normalized;
}

/**
 * 验证引文是否存在于原文中
 *
 * @param quote - AI 生成的引文
 * @param evidence - 书本原文
 * @param options - 验证选项
 * @returns 是否验证通过
 */
export function verifyQuote(
  quote: string,
  evidence: string,
  options?: VerificationOptions
): boolean {
  const strictMode = options?.strictMode ?? true;

  if (!strictMode) {
    // 非严格模式：简单包含检查
    return evidence.includes(quote);
  }

  // 严格模式：标准化后检查
  const normalizedQuote = normalizeForVerification(quote);
  const normalizedEvidence = normalizeForVerification(evidence);

  // 空引文不通过
  if (!normalizedQuote) {
    return false;
  }

  return normalizedEvidence.includes(normalizedQuote);
}

/**
 * 批量验证多个引文
 *
 * @returns 验证结果数组，与输入顺序对应
 */
export function verifyQuotes(
  quotes: string[],
  evidence: string,
  options?: VerificationOptions
): boolean[] {
  return quotes.map((quote) => verifyQuote(quote, evidence, options));
}

/**
 * 验证引文并返回详细信息
 */
export interface VerificationResult {
  verified: boolean;
  normalizedQuote: string;
  normalizedEvidence: string;
  reason?: string;
}

export function verifyQuoteDetailed(
  quote: string,
  evidence: string,
  options?: VerificationOptions
): VerificationResult {
  const strictMode = options?.strictMode ?? true;
  const normalizedQuote = normalizeForVerification(quote);
  const normalizedEvidence = normalizeForVerification(evidence);

  if (!normalizedQuote) {
    return {
      verified: false,
      normalizedQuote,
      normalizedEvidence,
      reason: '引文为空',
    };
  }

  if (!strictMode && evidence.includes(quote)) {
    return {
      verified: true,
      normalizedQuote,
      normalizedEvidence,
    };
  }

  const verified = normalizedEvidence.includes(normalizedQuote);

  return {
    verified,
    normalizedQuote,
    normalizedEvidence,
    reason: verified ? undefined : '引文在原文中不存在',
  };
}
