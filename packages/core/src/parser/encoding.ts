/**
 * 多编码中文 TXT 解码器（VAN-228）。
 *
 * 平台红线：全程纯 JS。UTF-8 / UTF-16 用码点手工解码，GB18030 / GBK 用
 * `text-encoding`（CJS，只能默认导出后解构）的 `TextDecoder`。生产代码
 * 绝不读取 `globalThis.TextDecoder` / `globalThis.TextEncoder`——Hermes
 * 内建 `TextEncoder` 但没有 `TextDecoder`，Workers 打包后也可能缺。测试会用
 * `vi.stubGlobal('TextDecoder', undefined)` 模拟 Hermes，本模块必须照常工作。
 *
 * 顶部三斜线引用只为本包外的编译宿主（如 apps/cloud 只 include 自己 src 的
 * tsconfig）提供 `text-encoding` 的类型声明，不影响运行时。
 *
 * 检测策略（见 `detectEncoding`）：
 * 1. BOM 优先（UTF-8 BOM、UTF-16LE/BE BOM）；
 * 2. UTF-8 严格合法性检查（非法则排除 utf-8 候选）；
 * 3. 剩余候选（gb18030 / gbk / utf-16le / utf-16be）全部用 `scoreText`
 *    按「可读字符占比」打分取最高；全不达标抛 `import.txt_encoding`。
 *
 * 大文件按 64KB 分块解码：每块先用 `safeSplitPoint` 找安全切点，把尾部
 * 不完整的多字节序列留到下一块，块间 `yieldNow` 让出主线程。
 */

/// <reference path="./text-encoding.d.ts" />

import textEncoding from 'text-encoding';

import {
  assertImportSize,
  createParseTicker,
  throwIfAborted,
  BookParseError,
  type ParserOptions,
} from './types';

const { TextDecoder: PolyTextDecoder } = textEncoding;

/** 支持的文本编码。`utf-8-bom` 仅指「带 UTF-8 BOM 的 UTF-8 文本」。 */
export type TextEncoding = 'utf-8' | 'utf-8-bom' | 'gb18030' | 'gbk' | 'utf-16le' | 'utf-16be';

/** `decodeTextBytes` 的产物。 */
export interface DecodedText {
  /** 实际使用的编码；BOM 已从 `text` 中剥除。 */
  readonly encoding: TextEncoding;
  /** 解码后的完整文本（含换行）。 */
  readonly text: string;
  /** 非阻断提示（目前恒为空数组，留给上层扩展）。 */
  readonly warnings: readonly string[];
  /** 解码过程中的让出次数。 */
  readonly yieldCount: number;
}

/** 打分候选：编码 + 该编码下的解码文本 + 得分。 */
interface EncodingCandidate {
  readonly encoding: TextEncoding;
  readonly text: string;
  score: number;
}

// ---------------------------------------------------------------------------
// 纯 JS 码点 / UTF-8 / UTF-16 解码
// ---------------------------------------------------------------------------

/**
 * 判断 UTF-8 字节序列是否合法，返回该序列的完整长度。
 *
 * 返回 0 表示从 `start` 起是不完整（被截断）或非法的序列。
 * `truncated` 为 true 时把「合法但需要更多字节」也算作非法——调用方用它
 * 区分「文件末尾的自然截断」（视为合法前缀）与「中途截断」（视为非法）。
 */
function utf8SequenceLength(bytes: Uint8Array, start: number, truncated: boolean): number {
  const first = bytes[start] as number;
  if (first < 0x80) return 1;
  if (first < 0xc2) return 0; // 0x80-0xBF 续字节开头 / 过载长形式
  if (first < 0xe0) {
    const b1 = bytes[start + 1];
    if (b1 === undefined) return truncated ? 0 : 2;
    if (b1 < 0x80 || b1 > 0xbf) return 0;
    return 2;
  }
  if (first < 0xf0) {
    const b1 = bytes[start + 1];
    if (b1 === undefined) return truncated ? 0 : 3;
    if (b1 < 0x80 || b1 > 0xbf) return 0;
    // 过载长形式：E0 A0 起、ED 9F-BF（代理区）
    if (first === 0xe0 && b1 < 0xa0) return 0;
    if (first === 0xed && b1 > 0x9f) return 0;
    const b2 = bytes[start + 2];
    if (b2 === undefined) return truncated ? 0 : 3;
    if (b2 < 0x80 || b2 > 0xbf) return 0;
    return 3;
  }
  if (first <= 0xf4) {
    const b1 = bytes[start + 1];
    if (b1 === undefined) return truncated ? 0 : 4;
    if (b1 < 0x80 || b1 > 0xbf) return 0;
    // 过载长形式：F0 90 之前、F4 90 之后（超出 U+10FFFF）
    if (first === 0xf0 && b1 < 0x90) return 0;
    if (first === 0xf4 && b1 > 0x8f) return 0;
    const b2 = bytes[start + 2];
    if (b2 === undefined) return truncated ? 0 : 4;
    if (b2 < 0x80 || b2 > 0xbf) return 0;
    const b3 = bytes[start + 3];
    if (b3 === undefined) return truncated ? 0 : 4;
    if (b3 < 0x80 || b3 > 0xbf) return 0;
    return 4;
  }
  return 0; // 0xF5-0xFF：UTF-8 不允许
}

/** 从字节流里按标准 UTF-8 语义读一个码点；返回 -1 表示不完整或非法。 */
function readUtf8CodePoint(bytes: Uint8Array, start: number): number {
  const len = utf8SequenceLength(bytes, start, true);
  if (len === 0) return -1;
  const first = bytes[start] as number;
  if (len === 1) return first;
  const b1 = bytes[start + 1] as number;
  if (len === 2) return ((first & 0x1f) << 6) | (b1 & 0x3f);
  const b2 = bytes[start + 2] as number;
  if (len === 3) return ((first & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
  const b3 = bytes[start + 3] as number;
  return ((first & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
}

/**
 * 无 BOM UTF-8 严格合法性检查（O(n)，不分配额外数组）。
 * `trailingIncompleteAsValid`：文件末尾的不完整序列按合法前缀处理。
 */
function isStrictUtf8(bytes: Uint8Array, trailingIncompleteAsValid: boolean): boolean {
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const seqLen = utf8SequenceLength(bytes, i, !trailingIncompleteAsValid);
    if (seqLen === 0) return false;
    i += seqLen;
  }
  return true;
}

/**
 * UTF-16 码元 → 码点（含代理对合并）。
 * 返回 -1 表示孤立代理；`truncated` 表示末尾只剩一个码元，调用方按需豁免。
 */
function readUtf16CodePoint(
  bytes: Uint8Array,
  offset: number,
  littleEndian: boolean,
  truncated: boolean,
): number {
  const lo = bytes[offset] as number;
  // 调用方（decodeUtf16Segment / decodeUtf16Sample）都用 `while (i + 1 < to)`
  // 保证 offset+1 落在范围内，这里不会越界。
  const hi = bytes[offset + 1] as number;
  const unit = littleEndian ? lo | (hi << 8) : (lo << 8) | hi;
  if (unit < 0xd800 || unit > 0xdfff) return unit;
  // 代理区：必须有下一个码元组成合法对
  const lo2 = bytes[offset + 2];
  const hi2 = bytes[offset + 3];
  if (lo2 === undefined || hi2 === undefined) return truncated ? unit : -1;
  const next = littleEndian ? lo2 | (hi2 << 8) : (lo2 << 8) | hi2;
  if (unit >= 0xdc00) return -1; // 孤立低代理开头
  if (next < 0xdc00 || next > 0xdfff) return -1; // 高代理后不是低代理
  return 0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00);
}

/** 判断码点是否「可读」（CJK、ASCII 可打印、常用中文标点、空白）。 */
function isReadableCodePoint(code: number): boolean {
  return (
    (code >= 0x20 && code <= 0x7e) || // ASCII 可打印
    (code >= 0x4e00 && code <= 0x9fff) || // CJK 统一表意
    (code >= 0x3400 && code <= 0x4dbf) || // CJK 扩展 A
    (code >= 0x20000 && code <= 0x2ebef) || // CJK 扩展 B-F
    (code >= 0xf900 && code <= 0xfaff) || // CJK 兼容表意
    (code >= 0x3000 && code <= 0x303f) || // CJK 标点（。、《》等）
    (code >= 0xff00 && code <= 0xffef) || // 全角字符
    (code >= 0x2010 && code <= 0x2027) || // 连接号、引号、省略号、破折号
    code === 0x00b7 || // 间隔号
    (code >= 0x09 && code <= 0x0d) || // 制表、换行类空白
    code === 0x00a0 ||
    code === 0x3000 // 全角空格
  );
}

/** 判断码点是否应重罚（U+FFFD、控制字符、韩文、私用区、罕见块）。 */
function isPenalizedCodePoint(code: number): boolean {
  return (
    code === 0xfffd ||
    (code >= 0x00 && code <= 0x08) || // C0 控制字符（不含制表换行）
    (code >= 0x0e && code <= 0x1f) ||
    code === 0x7f ||
    (code >= 0xac00 && code <= 0xd7af) || // 韩文音节
    (code >= 0x1100 && code <= 0x11ff) || // 韩文字母
    (code >= 0x3130 && code <= 0x318f) || // 韩文兼容字母
    (code >= 0xe000 && code <= 0xf8ff) || // 私用区
    (code >= 0xfff0 && code <= 0xfffe) // 半角/特殊呈现区的异常位
  );
}

/**
 * 判断 UTF-16 样本是否值得当作候选。
 *
 * 只要求「对齐到偶数字节后至少 2 字节」：无 BOM 的英文 / 中英双语 / 多空行
 * UTF-16LE 的 0x00 码元占比会高达 0.4~1.0，再用「0x00 密度上限」筛选会
 * 把完全合法的英文 UTF-16 直接淘汰。误放进来的 GBK / 随机字节候选由
 * `scoreText` 的可读占比打分准确淘汰（GBK 被误读成 UTF-16LE 会满屏韩文，
 * 触发重罚；随机字节会满屏控制字符 / U+FFFD）。
 *
 * 末尾可能因截断多出 1 字节（奇数长度）：对齐到偶数字节后照常参与探测，
 * 与 `decodeUtf16Sample` 的对齐逻辑保持一致。
 */
function utf16Plausible(bytes: Uint8Array): boolean {
  return bytes.length - (bytes.length % 2) >= 2;
}

// ---------------------------------------------------------------------------
// scoreText：可读占比打分（供多候选比较，导出便于测试）
// ---------------------------------------------------------------------------

/** 章节标题粗匹配（只用于探测打分，给标题行少量加成）。 */
const PROBE_CHAPTER_PATTERN =
  /^(?:第\s*[0-9一二三四五六七八九十百千万零〇]+\s*[章节回卷集部篇节]|序章|序言|前言|引言|楔子|后记|尾声|附录|番外|大结局|正文|章节\s*[0-9一二三四五六七八九十百千万零〇]+|(?:chapter|part)\s+(?:[0-9]+|one|two|three|four|five|six|seven|eight|nine|ten))(?:\s*[:：.．、-]?\s*\S.*)?$/i;

/**
 * 按码点逐个给文本打「可读性」分（0~120，越高越像人类可读文本）。
 *
 * 权重含义（以码点数为分母）：
 * - 可读码点（CJK / ASCII 可打印 / 常用标点 / 空白）合计 +90 封顶；
 * - CJK 表意字额外 +15 封顶（中文文本的强先验）；
 * - 常用中文标点 / 全角字符：+12 封顶；
 * - 空白：+5 封顶；
 * - 章节标题行：每行 +3（上限 12）——标题是强先验；
 * - U+FFFD：-1.5 / 码点，控制字符 -0.8 / 码点，韩文/私用区等罕见块
 *   -0.6 / 码点（占比乘 60 折算成百分制扣分）。
 *
 * GBK 被误读成 UTF-16LE 会产生大量韩文，UTF-16LE 被误读成 GB18030
 * 会产生大量 NUL 控制符，这两类典型错判都靠重罚拉开分差。
 */
export function scoreText(text: string): number {
  if (text.length === 0) return -Infinity;
  let readable = 0;
  let cjk = 0;
  let punct = 0;
  let space = 0;
  let penalty = 0;
  let total = 0;
  // 码点遍历复用 iterateCodePoints：孤立代理按 U+FFFD 处理，代理对合并。
  for (const code of iterateCodePoints(text)) {
    total += 1;
    if (isReadableCodePoint(code)) {
      readable += 1;
      if (code >= 0x4e00 && code <= 0x9fff) {
        cjk += 1;
      } else if (
        (code >= 0x3000 && code <= 0x303f) ||
        (code >= 0xff00 && code <= 0xffef) ||
        (code >= 0x2010 && code <= 0x2027)
      ) {
        punct += 1;
      } else if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x00a0 || code === 0x3000) {
        space += 1;
      }
    } else if (isPenalizedCodePoint(code)) {
      if (code === 0xfffd) penalty += 1.5;
      else if (code < 0x20 || code === 0x7f) penalty += 0.8;
      else penalty += 0.6;
    }
  }
  const lines = text.split('\n');
  let chapterBonus = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length <= 80 && PROBE_CHAPTER_PATTERN.test(trimmed)) {
      chapterBonus += 3;
    }
  }
  const n = total;
  return (
    (readable / n) * 90 +
    (cjk / n) * 15 +
    (punct / n) * 12 +
    (space / n) * 5 +
    Math.min(12, chapterBonus) -
    (penalty / n) * 60
  );
}

// ---------------------------------------------------------------------------
// BOM 与编码探测
// ---------------------------------------------------------------------------

const UTF8_BOM_FIRST = 0xef;
const UTF8_BOM_SECOND = 0xbb;
const UTF8_BOM_THIRD = 0xbf;

/** BOM 长度；无 BOM 返回 0。（导出供切章器与测试使用） */
export function bomLength(bytes: Uint8Array): number {
  if (
    bytes.length >= 3 &&
    bytes[0] === UTF8_BOM_FIRST &&
    bytes[1] === UTF8_BOM_SECOND &&
    bytes[2] === UTF8_BOM_THIRD
  ) {
    return 3;
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 2;
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 2;
  return 0;
}

/** 按标签构造 GBK/GB18030 解码器（纯 JS polyfill，不读全局 TextDecoder）。 */
function createGbDecoder(label: 'gb18030' | 'gbk', fatal: boolean): InstanceType<typeof PolyTextDecoder> {
  return new PolyTextDecoder(label, { fatal });
}

/** GBK 空间判定：样本里是否存在 GB18030 四字节序列 [81-FE][30-39][81-FE][30-39]。 */
function hasGb18030FourByteSequence(bytes: Uint8Array): boolean {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    const b1 = bytes[i];
    const b2 = bytes[i + 1];
    const b3 = bytes[i + 2];
    const b4 = bytes[i + 3];
    if (
      b1 !== undefined &&
      b2 !== undefined &&
      b3 !== undefined &&
      b4 !== undefined &&
      b1 >= 0x81 &&
      b1 <= 0xfe &&
      b2 >= 0x30 &&
      b2 <= 0x39 &&
      b3 >= 0x81 &&
      b3 <= 0xfe &&
      b4 >= 0x30 &&
      b4 <= 0x39
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 区分 gbk 与 gb18030：`text-encoding` 里两者共用同一个解码器
 * （WHATWG 规范：gbk 的 decoder 就是 gb18030 的 decoder），
 * 只能靠字节指纹——四字节序列 [81-FE][30-39][81-FE][30-39] 的第二字节
 * 0x30-0x39 不在 GBK 双字节空间（次字节 0x40-0xFE 除 0x7F）内，
 * 是 GB18030 扩展的可靠标志。
 *
 * 本函数只用于「GB 系严格解码全可读」的成功路径；解码不可读时统一按
 * gb18030 兜底（其解码器覆盖 GBK 全部码位），不经过这里。
 */
function gbLabelFor(bytes: Uint8Array): 'gbk' | 'gb18030' {
  return hasGb18030FourByteSequence(bytes) ? 'gb18030' : 'gbk';
}

/** 码点遍历辅助（代理对合并；孤立代理按 U+FFFD 处理）。 */
function* iterateCodePoints(text: string): Generator<number> {
  for (let i = 0; i < text.length; ) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        yield 0x10000 + ((unit - 0xd800) << 10) + (next - 0xdc00);
        i += 2;
        continue;
      }
    }
    yield unit >= 0xd800 && unit <= 0xdfff ? 0xfffd : unit;
    i += 1;
  }
}

/** 打分及格线：低于它视为乱码。 */
const MIN_SCORE = 55;

/**
 * 样本中 NUL 字节的占比。
 *
 * 真实 UTF-8 / GBK 文本几乎不含 NUL（GBK 双字节次字节不会是 0x00）；
 * 而无 BOM 的 ASCII 英文 UTF-16LE 是「字符 + 0x00」交替，占比接近 0.5。
 * 因此 NUL 高占比可以作为「这不是 UTF-8 文本」的强信号。
 *
 * 调用方保证 `bytes` 非空（空样本在 `detectEncoding` 已先行抛错）。
 */
function nulByteRatio(bytes: Uint8Array): number {
  let zeros = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0) zeros += 1;
  }
  return zeros / bytes.length;
}

/** 判定「NUL 高占比」的阈值：超过它就不再走 UTF-8 快速通道。 */
const MAX_UTF8_NUL_RATIO = 0.1;

/**
 * 只探测编码，不做大文本解码（内部最多解 256KB 样本）。
 *
 * - BOM 优先；
 * - 无 BOM 且严格 UTF-8 合法 **且 NUL 占比低** → utf-8
 *   （无 BOM 英文 UTF-16LE 的字节序列也是合法 UTF-8，但 NUL 占比 ≈0.5，
 *   必须交给后续 UTF-16 候选打分，不能被 UTF-8 快速通道抢走）；
 * - 否则把 gb18030 / gbk / utf-16le / utf-16be 一起打分，GBK 与 GB18030
 *   用「GBK 严格解码全可读」区分；UTF-16 候选只做偶数字节对齐检查
 *   （无 BOM 的英文 / 双语 UTF-16LE 允许 0x00 高占比，由打分淘汰乱码）；
 * - 全不达标（最高分 < MIN_SCORE 或样本为空）抛 `import.txt_encoding`。
 */
export function detectEncoding(bytes: Uint8Array): TextEncoding {
  const bom = bomLength(bytes);
  if (bom === 3) return 'utf-8-bom';
  if (bom === 2) return bytes[0] === 0xff ? 'utf-16le' : 'utf-16be';

  const sample = bytes.subarray(0, Math.min(bytes.length, 256 * 1024));
  if (sample.length === 0) {
    throw new BookParseError('import.txt_encoding', '文件为空，无法识别文本编码');
  }

  // 无 BOM UTF-8（含纯 ASCII）：严格合法 + NUL 占比低才直接判定，无需打分。
  if (isStrictUtf8(sample, true) && nulByteRatio(sample) <= MAX_UTF8_NUL_RATIO) {
    return 'utf-8';
  }

  const candidates: EncodingCandidate[] = [];
  const decodeUtf16Sample = (littleEndian: boolean): string => {
    // 样本按 2 字节对齐，末尾单码元按截断豁免。
    const aligned = sample.length - (sample.length % 2);
    const output: string[] = [];
    let i = 0;
    while (i + 1 < aligned) {
      const remaining = aligned - i;
      const code = readUtf16CodePoint(sample, i, littleEndian, remaining === 2);
      if (code < 0) return '\uFFFD'.repeat(aligned >> 1);
      appendCodePoint(output, code);
      i += code < 0x10000 ? 2 : 4;
    }
    return output.join('');
  };

  const pushUtf16Candidate = (encoding: TextEncoding): void => {
    // UTF-16 候选只做「对齐后可探测」检查（不设 0x00 密度上限，见 utf16Plausible）；
    // GBK / 随机字节由 scoreText 的可读占比打分淘汰。
    if (utf16Plausible(sample)) {
      const text = decodeUtf16Sample(encoding === 'utf-16le');
      candidates.push({ encoding, text, score: scoreText(text) });
    } else {
      // 对齐后不足 2 字节（0x00 单字节样本等）：无条件劣后，最终由 MIN_SCORE 拦下。
      candidates.push({ encoding, text: '\uFFFD', score: -Infinity });
    }
  };

  pushUtf16Candidate('utf-16le');
  pushUtf16Candidate('utf-16be');
  // GB 系（gbk / gb18030）共用同一个解码器，先试严格解码判定可读性。
  let gbText = '';
  let gbClean = false;
  try {
    gbText = createGbDecoder('gb18030', true).decode(sample);
    gbClean = true;
    for (const code of iterateCodePoints(gbText)) {
      if (!isReadableCodePoint(code)) {
        gbClean = false;
        break;
      }
    }
  } catch {
    // strict 解码失败（含 GB18030 四字节扩展或损坏字节）→ 退化成 lenient 解码
    // （polyfill 的 lenient 模式对任意 Uint8Array 输入都不会抛）。
    gbClean = false;
    gbText = createGbDecoder('gb18030', false).decode(sample);
  }
  if (gbClean) {
    // 严格解码全可读：指纹决定 gbk / gb18030。
    return gbLabelFor(sample);
  }
  // 严格解码不可读：一律按 gb18030 兜底（其解码器覆盖 GBK 全部码位），
  // 由可读性打分决定是否胜出；GBK 作为同解码器的劣后候选。
  candidates.push({ encoding: 'gb18030', text: gbText, score: scoreText(gbText) });
  candidates.push({ encoding: 'gbk', text: gbText, score: -Infinity });

  let best = candidates[0] as EncodingCandidate;
  for (const candidate of candidates) {
    if (candidate.score > best.score) {
      best = candidate;
    }
  }
  if (best.score < MIN_SCORE) {
    throw new BookParseError('import.txt_encoding', '文本编码无法识别，读出来会乱码');
  }
  return best.encoding;
}

// ---------------------------------------------------------------------------
// 分块解码
// ---------------------------------------------------------------------------

/** 解码会话：保存编码、余量字节与输出文本。 */
interface DecodeSession {
  readonly encoding: TextEncoding;
  readonly littleEndian: boolean;
  carry: Uint8Array | null;
  readonly output: string[];
}

/** 新建解码会话；BOM 已由调用方剥除。 */
function createSession(encoding: TextEncoding): DecodeSession {
  return {
    encoding,
    littleEndian: encoding !== 'utf-16be',
    carry: null,
    output: [],
  };
}

/**
 * GB 系（GBK / GB18030）从 carry 起点开始的完整序列重扫。
 *
 * carry 里存的是「上一块尾部的不完整序列前缀」，因此必须从 carry
 * 开头逐序列解析，才能知道拼接后的数据在何处切成完整序列。
 * 返回最后一个完整序列的结束位置（该位置之前可立即解码）。
 */
function gbCompleteScan(data: Uint8Array, allowFourByte: boolean): number {
  let lastComplete = 0;
  let i = 0;
  const len = data.length;
  while (i < len) {
    const b = data[i] as number;
    if (b < 0x80 || b === 0x80) {
      // 0x00-0x7F ASCII；0x80 在 GB18030 里是单字节 €
      i += 1;
      lastComplete = i;
      continue;
    }
    if (b >= 0x81 && b <= 0xfe) {
      const b2 = data[i + 1];
      if (b2 === undefined) break; // 不完整：等下一块
      if (allowFourByte && b2 >= 0x30 && b2 <= 0x39) {
        // 四字节序列 [81-FE][30-39][81-FE][30-39]
        const b3 = data[i + 2];
        const b4 = data[i + 3];
        if (b3 === undefined || b4 === undefined) break;
        if (b3 >= 0x81 && b3 <= 0xfe && b4 >= 0x30 && b4 <= 0x39) {
          i += 4;
          lastComplete = i;
          continue;
        }
        i += 1; // 非法四字节：按单字节 U+FFFD 前进
        lastComplete = i;
        continue;
      }
      if ((b2 >= 0x40 && b2 <= 0x7e) || (b2 >= 0x80 && b2 <= 0xfe)) {
        i += 2; // 合法双字节
        lastComplete = i;
        continue;
      }
      i += 1; // 非法次字节：按单字节 U+FFFD 前进
      lastComplete = i;
      continue;
    }
    // 0xFF 等非法字节：单字节 U+FFFD 前进
    i += 1;
    lastComplete = i;
  }
  return lastComplete;
}

/**
 * 安全切点：返回「从 0 到该位置的字节可立即解码」，位置之后的尾部字节
 * 全部留到下一块。落点必须避开多字节序列中间。
 *
 * - UTF-8：从末尾回看 ≤3 个 10xxxxxx 续字节，找到首字节后按其要求长度
 *   判断该序列是否完整，不完整则把整段序列让出；
 * - UTF-16：奇数余量让出 1 字节；末码元是高代理且后随码元不足成对时，
 *   再让出 2 字节（代理对不拆开）；
 * - GBK：从尾部识别不完整的双字节序列；
 * - GB18030：GBK 规则 + 四字节序列 `[81-FE][30-39][81-FE][30-39]`。
 *   GB 系在有 carry 时必须从 carry 起点重扫（carry 是不完整前缀，
 *   例如「四字节序列的后两字节」单独看会被误判成非法双字节）；
 *   无 carry 时只需检查尾部 ≤3 字节。
 */
export function safeSplitPoint(bytes: Uint8Array, pos: number, encoding: TextEncoding): number {
  if (pos <= 0) return pos;
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    let end = pos;
    if (end % 2 !== 0) end -= 1; // 奇数余量：留 1 字节
    // 末码元是高代理、且下一码元不在本块内 → 把高代理码元也让出。
    if (end >= 2) {
      const lo = bytes[end - 2] as number;
      const hi = bytes[end - 1] as number;
      const unit = encoding === 'utf-16le' ? lo | (hi << 8) : (lo << 8) | hi;
      if (unit >= 0xd800 && unit <= 0xdbff) end -= 2;
    }
    return Math.max(0, end);
  }
  if (encoding === 'gb18030' || encoding === 'gbk') {
    // GB 系切点必须落在序列边界上：从尾部回看识别「不完整序列」。
    // 注意这是保守检查：尾字节 0x81-0xFE 既可能是双字节第二字节也可能是
    // 下一序列首字节，只看尾部无法区分——歧义时宁可多让出（宁可 carry
    // 到下一块，也不切裂序列）。精确切割由 feedChunk 的 gbCompleteScan
    // （从头重扫）负责；本函数只用于「无 carry 起点」的场景与测试。
    // 尾部模式（从后往前）：
    //   ...[81-FE]             → 1 字节让出（双/四字节首，或上序列的尾——歧义保守）
    //   ...[81-FE][30-39]      → 2 字节让出（四字节前两字节；GBK 无此模式）
    const last = bytes[pos - 1];
    if (last !== undefined && last >= 0x81 && last <= 0xfe) return pos - 1;
    const m1 = bytes[pos - 2];
    if (m1 !== undefined && m1 >= 0x81 && m1 <= 0xfe && last !== undefined && last >= 0x30 && last <= 0x39) {
      // [81-FE][30-39]：四字节前两字节（GBK 里 0x30-0x39 不是合法次字节）
      return pos - 2;
    }
    return pos;
  }
  // UTF-8：从末尾回看 ≤3 个续字节，找到首字节后判断序列是否完整。
  for (let back = 1; back <= 3; back += 1) {
    const b = bytes[pos - back];
    if (b === undefined) break;
    if (b >= 0x80 && b <= 0xbf) continue; // 续字节，继续回看
    // b 是某个序列的首字节（或 ASCII/非法字节）
    if (b < 0x80 || b > 0xf4) return pos; // ASCII 或非法：切在这里安全
    const required = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
    const available = back; // 从首字节到 pos-1 的字节数
    if (available < required) return pos - back; // 序列被切断，整段让出
    return pos; // 序列完整，切点安全
  }
  return pos; // 连续 ≥4 个续字节：非法序列，按块尾正常处理
}

/** 把码点转成 JS 字符串片段（追加到输出数组）。 */
function appendCodePoint(output: string[], code: number): void {
  if (code < 0x10000) {
    output.push(String.fromCharCode(code));
  } else {
    output.push(
      String.fromCharCode(((code - 0x10000) >> 10) + 0xd800, ((code - 0x10000) & 0x3ff) + 0xdc00),
    );
  }
}

/** UTF-8 段解码：段内字节要么完整合法，要么按 U+FFFD 兜底，绝不产生孤立代理。 */
function decodeUtf8Segment(bytes: Uint8Array, from: number, to: number): string {
  const output: string[] = [];
  let i = from;
  while (i < to) {
    const code = readUtf8CodePoint(bytes, i);
    if (code >= 0) {
      appendCodePoint(output, code);
      i += utf8SequenceLength(bytes, i, true);
      continue;
    }
    output.push('\uFFFD');
    i += 1;
  }
  return output.join('');
}

/** UTF-16 段解码：切点已保证码元对齐；孤立代理按 U+FFFD 兜底。 */
function decodeUtf16Segment(
  bytes: Uint8Array,
  from: number,
  to: number,
  littleEndian: boolean,
): string {
  const output: string[] = [];
  let i = from;
  while (i + 1 < to) {
    const remaining = to - i;
    const code = readUtf16CodePoint(bytes, i, littleEndian, remaining === 2);
    if (code >= 0) {
      appendCodePoint(output, code);
      i += code < 0x10000 ? 2 : 4;
    } else {
      output.push('\uFFFD');
      i += 2;
    }
  }
  return output.join('');
}

/** 把一批字节推进解码会话：安全切点切割、解码头部、余量存入 carry。 */
function feedChunk(session: DecodeSession, chunk: Uint8Array): void {
  let data: Uint8Array;
  if (session.carry !== null && session.carry.length > 0) {
    data = new Uint8Array(session.carry.length + chunk.length);
    data.set(session.carry, 0);
    data.set(chunk, session.carry.length);
    session.carry = null;
  } else {
    data = chunk;
  }

  let split: number;
  if (session.encoding === 'gb18030' || session.encoding === 'gbk') {
    // GB 系：切点必须落在序列边界上。有 carry 或尾部疑似不完整序列时
    // 从头重扫（数据 ≤ 块 + 3 字节，代价可控）；否则无需切割。
    split = gbCompleteScan(data, session.encoding === 'gb18030');
  } else {
    split = safeSplitPoint(data, data.length, session.encoding);
  }
  const head = data.subarray(0, split);
  const tail = data.subarray(split);

  if (head.length > 0) {
    session.output.push(decodeAllBytes(session, head));
  }
  session.carry = tail.length > 0 ? tail : null;
}

/**
 * 收尾：合并所有分块输出。
 *
 * 中间块让出的 carry 由「最后一块」的合并路径统一解码
 * （见 `decodeTextBytes` 的 `isLastChunk` 分支），因此到达这里时
 * `carry` 恒为空——本函数只做拼接。
 */
function finishSession(session: DecodeSession): string {
  return session.output.join('');
}

/** 按会话编码解码一整段字节（不做切点切割，调用方保证对齐）。 */
function decodeAllBytes(session: DecodeSession, data: Uint8Array): string {
  if (session.encoding === 'utf-8') return decodeUtf8Segment(data, 0, data.length);
  if (session.encoding === 'utf-16le' || session.encoding === 'utf-16be') {
    return decodeUtf16Segment(data, 0, data.length, session.littleEndian);
  }
  return new PolyTextDecoder(session.encoding, { fatal: false }).decode(data);
}

/**
 * 多编码解码入口：探测编码 → 按 64KB 分块 + 安全切点解码 → BOM 剥除 →
 * 质量复检（U+FFFD 占比 > 1% 或可读占比 < 60% 抛 `import.txt_encoding`）。
 *
 * `yieldChunkBytes` 可覆写（测试用它制造块边界）；每块之间让出主线程，
 * 取消在让出点生效。
 */
export async function decodeTextBytes(bytes: Uint8Array, options?: ParserOptions): Promise<DecodedText> {
  assertImportSize(bytes);
  throwIfAborted(options?.signal);
  const ticker = createParseTicker(options);
  const warnings: string[] = [];

  const encoding = detectEncoding(bytes);
  const bom = bomLength(bytes);
  const total = bytes.length;
  const session = createSession(encoding === 'utf-8-bom' ? 'utf-8' : encoding);

  let consumed = bom;
  while (consumed < total) {
    throwIfAborted(options?.signal);
    const size = Math.min(ticker.chunkBytes, total - consumed);
    const isLastChunk = consumed + size >= total;
    if (isLastChunk) {
      // 最后一块不再做切点切割：末尾若真有截断序列，按 U+FFFD 兜底
      // 且不把它误判成编码错误（截断是文件问题，不是识别问题）。
      if (session.carry !== null && session.carry.length > 0) {
        const merged = new Uint8Array(session.carry.length + size);
        merged.set(session.carry, 0);
        merged.set(bytes.subarray(consumed, consumed + size), session.carry.length);
        session.carry = null;
        session.output.push(decodeAllBytes(session, merged));
      } else {
        session.output.push(decodeAllBytes(session, bytes.subarray(consumed, consumed + size)));
      }
    } else {
      feedChunk(session, bytes.subarray(consumed, consumed + size));
    }
    consumed += size;
    await ticker.yieldNow(consumed, total);
  }

  const text = finishSession(session);

  // ---- 质量复检：U+FFFD / 控制字符占比 ----
  let fffd = 0;
  let control = 0;
  let readable = 0;
  let totalChars = 0;
  for (const code of iterateCodePoints(text)) {
    totalChars += 1;
    if (isReadableCodePoint(code)) {
      readable += 1;
      continue;
    }
    if (code === 0xfffd) fffd += 1;
    else if (isPenalizedCodePoint(code)) control += 1;
  }
  if (totalChars === 0 || fffd / totalChars > 0.01 || readable / totalChars < 0.6) {
    throw new BookParseError('import.txt_encoding', '解码后乱码过多，可能是编码识别错误');
  }

  return { encoding, text, warnings, yieldCount: ticker.yieldCount };
}
