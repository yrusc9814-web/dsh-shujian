/**
 * XHTML / HTML 正文抽取（VAN-227）。
 *
 * 单遍字符状态机（O(n)）：块级标签当段落边界，剔除 script / style / 注释，
 * 按 `yieldChunkBytes`（默认 64KB）分块推进并 `await ticker.yieldNow()`，
 * 保证单章 2MB 的 HTML 也不会长时间阻塞主线程。
 *
 * 平台红线：无 `node:*` / `Buffer` / 原生 `TextDecoder`，实体解码为纯 JS 实现。
 */

import { createParseTicker, type ParseTicker, type ParserOptions } from './types';

// ---------------------------------------------------------------------------
// HTML 实体解码
// ---------------------------------------------------------------------------

/** 常用命名实体表（键不含前导 `&` 与结尾 `;`）。 */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: '\u00A0',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ldquo: '\u201C',
  rdquo: '\u201D',
  lsquo: '\u2018',
  rsquo: '\u2019',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  middot: '\u00B7',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  times: '\u00D7',
  divide: '\u00F7',
  laquo: '\u00AB',
  raquo: '\u00BB',
  deg: '\u00B0',
  plusmn: '\u00B1',
  frac12: '\u00BD',
  sup2: '\u00B2',
  sup3: '\u00B3',
};

/** 实体体（`&` 与 `;` 之间）的最大长度，超过视为普通文本。 */
const MAX_ENTITY_BODY_LENGTH = 32;

/**
 * 解码 HTML 实体：命名实体 + 十进制 `&#123;` + 十六进制 `&#x1F600;`。
 * 非法码点（越界、代理区）不产出孤代理，替换为 U+FFFD；未知实体原样保留。
 */
export function decodeHtmlEntities(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch !== '&') {
      out += ch;
      i += 1;
      continue;
    }
    const semicolon = text.indexOf(';', i + 1);
    if (semicolon < 0 || semicolon - i - 1 > MAX_ENTITY_BODY_LENGTH) {
      // 没有配对分号或实体体过长：按普通文本处理，只消费 `&` 本身。
      out += ch;
      i += 1;
      continue;
    }
    const body = text.slice(i + 1, semicolon);
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const digits = isHex ? body.slice(2) : body.slice(1);
      if (digits.length === 0 || !/^[0-9a-fA-F]+$/.test(digits)) {
        out += ch;
        i += 1;
        continue;
      }
      const code = Number.parseInt(digits, isHex ? 16 : 10);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        // 越界码点或代理区：不能产出孤代理，替换为 U+FFFD。
        out += '\uFFFD';
      } else if (code < 0x10000) {
        out += String.fromCharCode(code);
      } else {
        const shifted = code - 0x10000;
        out += String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff));
      }
      i = semicolon + 1;
      continue;
    }
    const mapped = NAMED_ENTITIES[body];
    if (mapped === undefined) {
      out += ch;
      i += 1;
      continue;
    }
    out += mapped;
    i = semicolon + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 单遍 XHTML 状态机
// ---------------------------------------------------------------------------

/** 块级标签集合：开标签与闭标签都视为段落边界。 */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'blockquote',
  'br',
  'tr',
  'section',
  'article',
]);

/** 内部文本整体丢弃的容器标签。 */
const DROP_TAGS: ReadonlySet<string> = new Set(['script', 'style']);

type ScanState = 'text' | 'tag' | 'comment' | 'drop' | 'title';

/** 抽取结果：标题提示 + 段落列表 + 让出次数。 */
export interface XhtmlExtraction {
  readonly title?: string;
  readonly paragraphs: string[];
  readonly yieldCount: number;
}

/** 折叠连续空白（`\s` 已涵盖全角空格 U+3000，这里显式列出以表明意图）并去首尾。 */
function normalizeParagraph(raw: string): string {
  return raw.replace(/[\s\u3000]+/g, ' ').trim();
}

function isBlockTag(name: string): boolean {
  return BLOCK_TAGS.has(name);
}

function isTagWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/** `<title>` 内容清洗：实体解码 + 空白折叠；空标题返回 undefined。 */
function cleanTitleText(raw: string): string | undefined {
  const cleaned = normalizeParagraph(decodeHtmlEntities(raw));
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * 抽取 XHTML / HTML 中的段落文本。
 *
 * - 块级标签（p/div/h1-h6/li/blockquote/br/tr/section/article）是段落边界；
 *   `em` / `span` / `a` 等内联标签不会切段；
 * - `script` / `style` 内部内容与注释整体剔除，未闭合残片安全收尾；
 * - `<title>` 文本作为标题提示；`fallbackTitleHint` 在无标题时兜底；
 * - 每处理约 `chunkBytes` 字符让出一次；进度用字符下标近似
 *   「已处理字节 / 总字节」语义（1 字符 ≈ 1-4 字节，比例口径一致）；
 * - 文本切片不切裂代理对：切点落在高代理位后且紧跟低代理位时后退 1。
 */
export async function extractXhtmlParagraphs(
  html: string,
  options: ParserOptions & { fallbackTitleHint?: string } = {},
  // 上层可传入共享 ticker，把整本书的让出次数汇总到同一计数器。
  sharedTicker?: ParseTicker,
): Promise<XhtmlExtraction> {
  const ticker = sharedTicker ?? createParseTicker(options);
  const chunkBytes = ticker.chunkBytes;

  let title: string | undefined;
  const paragraphs: string[] = [];
  let parts: string[] = [];
  let partsLength = 0;

  let state: ScanState = 'text';
  let tagName = '';
  let nameClosed = false;
  let sawSlash = false;
  let dropTag = '';

  // 调用方保证 text 非空（单字符或非空切片），无需再判空。
  const appendRaw = (text: string): void => {
    parts.push(text);
    partsLength += text.length;
  };

  /** 段落收尾：实体解码 + 空白折叠，空段丢弃。 */
  const flushParagraph = (): void => {
    if (partsLength === 0) return;
    const raw = parts.join('');
    parts = [];
    partsLength = 0;
    const text = normalizeParagraph(decodeHtmlEntities(raw));
    if (text.length > 0) paragraphs.push(text);
  };

  const totalChars = html.length;
  let processedChars = 0;
  let i = 0;

  while (i < totalChars) {
    // 每处理约 chunkBytes 字符让出一次（先查取消、上报进度、再让出）。
    if (i - processedChars >= chunkBytes) {
      await ticker.yieldNow(processedChars, totalChars);
      processedChars = i;
    }
    const ch = html[i] as string;

    if (state === 'text') {
      if (ch === '<') {
        const next = i + 1 < totalChars ? (html[i + 1] as string) : '';
        if (next === '!' && html[i + 2] === '-' && html[i + 3] === '-') {
          // 注释起点 `<!--`。
          state = 'comment';
          i += 4;
          continue;
        }
        if (next === '') {
          // '<' 是最后一个字符：按字面文本处理。
          appendRaw(ch);
          i += 1;
          continue;
        }
        if (/[a-zA-Z!?]/.test(next) || next === '/') {
          // 标签 / 闭标签 / DOCTYPE / 处理指令：进入标签态（段落边界在 '>' 处判定）。
          state = 'tag';
          tagName = '';
          nameClosed = false;
          sawSlash = false;
          i += 1;
          continue;
        }
        // `<3`、`< ` 等不是标签的形态：按字面文本保留。
        appendRaw(ch);
        i += 1;
        continue;
      }
      // 文本串批量推进：吃到下一个 '<' 或让出粒度上限为止。
      const limit = Math.min(i + chunkBytes, totalChars);
      let end = i;
      while (end < limit && html[end] !== '<') end += 1;
      // 切点不落在代理对中间：高代理位后紧跟低代理位时后退一个字符。
      if (end > i && end < totalChars) {
        const prevCode = html.charCodeAt(end - 1);
        if (prevCode >= 0xd800) {
          if (prevCode <= 0xdbff) {
            const nextCode = html.charCodeAt(end);
            if (nextCode >= 0xdc00 && nextCode <= 0xdfff) end -= 1;
          }
        }
      }
      appendRaw(html.slice(i, end));
      i = end;
      continue;
    }

    if (state === 'comment') {
      if (ch === '-' && html[i + 1] === '-' && html[i + 2] === '>') {
        state = 'text';
        i += 3;
      } else {
        i += 1;
      }
      continue;
    }

    if (state === 'tag') {
      if (ch === '>') {
        let rawName = tagName.toLowerCase();
        // 自闭合 '/>'：剥掉尾部 '/'（如 'br/' → 'br'），保证块级判定不受影响。
        if (rawName.endsWith('/') && !rawName.startsWith('/')) {
          rawName = rawName.slice(0, -1);
        }
        const isClosing = rawName.startsWith('/');
        const name = isClosing ? rawName.slice(1) : rawName;
        const selfClosing = sawSlash && !isClosing;
        if (DROP_TAGS.has(name) && !isClosing && !selfClosing) {
          state = 'drop';
          dropTag = name;
          i += 1;
          continue;
        }
        if (name === 'title' && !isClosing && !selfClosing) {
          state = 'title';
          title = '';
          i += 1;
          continue;
        }
        if (isBlockTag(name)) {
          // 块级标签（开或闭）都是段落边界；内联标签不打断当前段。
          flushParagraph();
        }
        state = 'text';
        i += 1;
        continue;
      }
      if (ch === '/') {
        // 记入标签名前缀（'</p' 收集为 '/p'）；同时标记可能的自闭合 '/>'。
        if (!nameClosed) tagName += ch;
        sawSlash = true;
        i += 1;
        continue;
      }
      if (isTagWhitespace(ch)) {
        // 属性区开始：标签名收集结束。
        nameClosed = true;
        i += 1;
        continue;
      }
      if (nameClosed) {
        // 属性区里的普通字符；`/` 后又出现属性字符说明不是自闭合。
        sawSlash = false;
      } else {
        tagName += ch;
      }
      i += 1;
      continue;
    }

    if (state === 'title') {
      if (ch === '<') {
        // 期待 `</title>`；由标签态统一处理。
        state = 'tag';
        tagName = '';
        nameClosed = false;
        sawSlash = false;
        i += 1;
        continue;
      }
      // title 在进入 title 态时已初始化为 ''，这里只会是字符串拼接。
      title += ch;
      i += 1;
      continue;
    }

    // state === 'drop'：吞掉 script/style 内部内容，直到出现匹配的闭标签。
    if (ch === '<') {
      const probe = html.slice(i, i + dropTag.length + 2).toLowerCase();
      if (probe === `</${dropTag}`) {
        // 进入标签态；'/' 与标签名由标签态统一收集，保证 isClosing 判定正确。
        state = 'tag';
        tagName = '';
        nameClosed = false;
        sawSlash = false;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  // EOF 收尾：未闭合注释 / drop 残片安全丢弃，正文正常出段。
  flushParagraph();

  // title 有内容但清洗后为空（如全空白）同样回退到 fallbackTitleHint。
  const cleanedTitle = title !== undefined && title.length > 0 ? cleanTitleText(title) : undefined;
  const finalTitle = cleanedTitle ?? options.fallbackTitleHint;

  return {
    title: finalTitle,
    paragraphs,
    yieldCount: ticker.yieldCount,
  };
}
