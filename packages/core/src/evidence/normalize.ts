/**
 * 证据引文归一化（VAN-229）。
 *
 * 迁移自 `archive/shujian-legacy` 的
 * `backend/src/modules/learning/evidence-verification.ts`。
 *
 * 旧版第 49-56 行的弯引号映射是 no-op Bug：
 * ```ts
 * .replace(/'/g, "'")   // 目标字符被写成了直引号自身
 * .replace(/'/g, "'")
 * .replace(/"/g, '"')
 * .replace(/"/g, '"')
 * ```
 * 即 U+2018 / U+2019 / U+201C / U+201D 这四个弯引号被错误地写成了
 * 直引号自身，替换前后完全相同，导致 AI 生成的弯引号引文永远无法与
 * 原文（直引号）逐字命中。本实现用显式 `\u` 转义真正完成映射。
 *
 * 平台无关：只用 `String.prototype.normalize` / `replace` / `trim`，
 * 不依赖任何 Node 专属 API，可运行于 Hermes、Cloudflare Workers 与 Node。
 *
 * 所有特殊标点一律使用 `\uXXXX` 转义书写，严禁在源码中直接粘贴智能引号，
 * 避免编码损坏再次引入同类 Bug。
 */

/** 连字符 / 破折号族：统一成 ASCII `-`。 */
const HYPHEN_PATTERN = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

/** 书名号 / 直角引号族：统一成 ASCII 双引号。 */
const QUOTE_BRACKET_PATTERN = /[\u300A\u300B\u300C\u300D\u300E\u300F]/g;

/**
 * 空白族：`\s` 已覆盖大部分，这里再显式兜底 NBSP、各类窄空格、全角空格与 BOM。
 */
const WHITESPACE_PATTERN =
  /[\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]+/g;

/**
 * 把引文与候选原文归一化到同一形态，供逐字（substring）校验使用。
 *
 * 顺序固定：
 * 1. `NFKC`（全角字母数字/标点转半角，兼容分解）；
 * 2. 弯引号 → 直引号（旧 Bug 修复点）；
 * 3. 常见中英文标点统一；
 * 4. 连字符 / 破折号统一；
 * 5. 省略号统一为 `...`；
 * 6. 折叠全部空白为单个半角空格并 `trim()`。
 *
 * 不删除任何标点：标点参与逐字校验，删掉会削弱校验强度。
 * 不改变字母 / 汉字本身（`NFKC` 的全角→半角属于期望行为）。
 */
export function normalizeForEvidence(text: string): string {
  return (
    text
      .normalize('NFKC')
      // 2) 弯引号修复：单弯引号 → '，双弯引号 → "
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      // 3) 常见中英文标点
      .replace(/\uFF0C/g, ',')
      .replace(/\u3002/g, '.')
      .replace(/\u3001/g, ',')
      .replace(/\uFF1B/g, ';')
      .replace(/\uFF1A/g, ':')
      .replace(/\uFF1F/g, '?')
      .replace(/\uFF01/g, '!')
      .replace(/\uFF08/g, '(')
      .replace(/\uFF09/g, ')')
      .replace(/\u3010/g, '[')
      .replace(/\u3011/g, ']')
      .replace(QUOTE_BRACKET_PATTERN, '"')
      // 4) 连字符 / 破折号
      .replace(HYPHEN_PATTERN, '-')
      // 5) 省略号
      .replace(/\u2026+/g, '...')
      .replace(/\.{2,}/g, '...')
      // 6) 空白折叠
      .replace(WHITESPACE_PATTERN, ' ')
      .trim()
  );
}
