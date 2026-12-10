/**
 * 安全流式按需 EPUB 解析器（VAN-227）。
 *
 * 流程（任何正文解压之前先完成目录级预检）：
 * 1. `assertImportSize`（25MB 红线）+ PK 魔数校验；
 * 2. `readZipDirectory`：条目数 / 路径穿越 / DRM / 声明体积与压缩比预检；
 * 3. 可选读取 `mimetype`（不一致只记 warning，不阻断）；
 * 4. `META-INF/container.xml` → OPF 路径；
 * 5. OPF：dc:title / dc:creator / manifest / spine；
 * 6. 可选 nav / ncx 提取章节标题；
 * 7. 按 Spine 顺序逐章按需解压 XHTML，解析完立即丢弃原始字节。
 *
 * 平台红线：无 `node:*` / `Buffer` / `process` / 原生 `TextDecoder`。
 */

import { computeChapterHash } from '../book-pack/hash';
import {
  assertImportSize,
  BookParseError,
  countCharacters,
  createParseTicker,
  summarizeChapters,
  throwIfAborted,
  type ImportChapter,
  type ParsedBook,
  type ParseInput,
  type ParserOptions,
} from './types';
import { readZipDirectory, readZipEntry } from './zip';
import { decodeHtmlEntities, extractXhtmlParagraphs } from './xhtml';

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 把字节切片按 UTF-8 解码为文本（zip.ts 提供的纯 JS 解码器）。 */
import { decodeUtf8Bytes } from './zip';

/** OPF href 相对路径解析：纯 JS join + normalize（禁用 node:path）。 */
function resolveHref(baseDir: string, href: string): string {
  const combined =
    baseDir.length === 0 ? href : `${baseDir.replace(/\/+$/, '')}/${href}`;
  const segments = combined.split('/');
  const stack: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join('/');
}

/** `decodeURIComponent` 的安全包装：非法百分号编码返回原值，不抛异常。 */
function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 提取属性串（` id="x" href="y"`）里某个属性的第一个值（双/单引号皆可）。 */
function extractXmlAttribute(attrs: string, attribute: string): string | undefined {
  // 属性名前必须是串首或空白，避免把 `x-id=` 误当 `id=` 匹配。
  const attrPattern = new RegExp(`(?:^|\\s)${attribute}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i');
  const attrMatch = attrPattern.exec(attrs);
  const value = attrMatch?.[2] ?? attrMatch?.[3];
  return value === undefined || value.length === 0 ? undefined : value;
}

/** 在 XML 里找第一个 `<rootfile ...>` 形态标签的属性。 */
function extractXmlTagAttribute(xml: string, tagName: string, attribute: string): string | undefined {
  const tagPattern = new RegExp(`<${tagName}\\b[^>]*>`, 'i');
  const tagMatch = tagPattern.exec(xml);
  if (tagMatch === null || tagMatch[0] === undefined) return undefined;
  return extractXmlAttribute(tagMatch[0], attribute);
}

/** 提取某标签的全部出现（非贪婪，处理 `<dc:title>文本</dc:title>` 形态）。 */
function extractXmlTexts(xml: string, tagName: string): string[] {
  const pattern = new RegExp(
    `<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`,
    'gi',
  );
  const results: string[] = [];
  // matchAll 命中时捕获组 [1] 必有值（可能为空串）。
  for (const match of xml.matchAll(pattern)) {
    results.push(match[1] as string);
  }
  return results;
}

/**
 * 剥除嵌套内联 XML 标签（`<span>` / `<sup>` / `<em>` 等）后解码实体。
 *
 * 顺序很关键：先剥标签再解实体，否则 `&lt;span&gt;` 这类被转义的字面文本
 * 会被误解成标签（安全风险）或先解出 `<` 再被误剥（丢内容）。
 */
function stripXmlTags(raw: string): string {
  return raw.replace(/<[^>]+>/g, '');
}

/** OPF 元数据 / 目录文本清洗：剥标签 → 实体解码 → 空白折叠 → trim → 截断保护。 */
function cleanXmlText(raw: string, maxLength = 200): string {
  return decodeHtmlEntities(stripXmlTags(raw))
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/** 找到 `<nav epub:type="toc">` 区块（大小写不敏感，属性顺序 / 引号样式不限）。 */
function extractTocNavBlock(navHtml: string): string {
  const navPattern = /<nav\b[^>]*epub:type\s*=\s*["']toc["'][^>]*>[\s\S]*?<\/nav>/i;
  const match = navPattern.exec(navHtml);
  return match === null ? navHtml : (match[0] as string);
}

// ---------------------------------------------------------------------------
// container.xml / OPF 解析
// ---------------------------------------------------------------------------

/** 从 container.xml 提取 rootfile 的 full-path；含 DOCTYPE 拒绝（XXE 风险）。 */
function parseContainerXml(xml: string): string {
  // XML 声明与 DOCTYPE 大小写不敏感：统一小写后再查，避免 `<!doctype` 绕过。
  if (xml.toLowerCase().includes('<!doctype')) {
    throw new BookParseError('import.unsupported_format', 'container.xml 含 DOCTYPE，拒绝解析（防 XXE）');
  }
  const rootfile = extractXmlTagAttribute(xml, 'rootfile', 'full-path');
  if (rootfile === undefined) {
    throw new BookParseError('import.unsupported_format', 'container.xml 中找不到 rootfile 的 full-path');
  }
  return rootfile;
}

/** manifest 里的一个 item。 */
interface ManifestItem {
  readonly id: string;
  readonly href: string;
  readonly mediaType: string;
  readonly properties: string;
}

/** spine 里的一个 itemref。 */
interface SpineItemRef {
  readonly idref: string;
}

/** 从 OPF 提取元数据与结构。 */
interface OpfDocument {
  readonly title: string | undefined;
  readonly creators: readonly string[];
  readonly manifest: readonly ManifestItem[];
  readonly spine: readonly SpineItemRef[];
  readonly tocAttr: string | undefined;
}

function parseOpf(xml: string): OpfDocument {
  const title = extractXmlTexts(xml, 'dc:title')[0];
  const creators = extractXmlTexts(xml, 'dc:creator');
  const manifest: ManifestItem[] = [];
  const manifestMatch = /<manifest\b[^>]*>([\s\S]*?)<\/manifest>/i.exec(xml);
  // matchAll 命中时捕获组 [1] 必有值（可能为空串），无需 ?? 兜底。
  const manifestInner = manifestMatch?.[1];
  if (manifestInner !== undefined) {
    const itemPattern = /<item\b([^>]*)>/gi;
    for (const itemMatch of manifestInner.matchAll(itemPattern)) {
      const attrs = itemMatch[1] as string;
      const id = extractXmlAttribute(attrs, 'id');
      const href = extractXmlAttribute(attrs, 'href');
      const mediaType = extractXmlAttribute(attrs, 'media-type');
      const properties = extractXmlAttribute(attrs, 'properties');
      if (id !== undefined && href !== undefined) {
        manifest.push({
          id,
          href: safeDecodeURIComponent(href),
          mediaType: mediaType ?? '',
          properties: properties ?? '',
        });
      }
    }
  }
  const spine: SpineItemRef[] = [];
  let tocAttr: string | undefined;
  const spineMatch = /<spine\b([^>]*)>([\s\S]*?)<\/spine>/i.exec(xml);
  const spineAttrs = spineMatch?.[1];
  const spineInner = spineMatch?.[2];
  if (spineAttrs !== undefined && spineInner !== undefined) {
    tocAttr = extractXmlAttribute(spineAttrs, 'toc');
    const itemrefPattern = /<itemref\b([^>]*)>/gi;
    for (const refMatch of spineInner.matchAll(itemrefPattern)) {
      const idref = extractXmlAttribute(refMatch[1] as string, 'idref');
      if (idref !== undefined) {
        spine.push({ idref });
      }
    }
  }
  return {
    title: title === undefined ? undefined : cleanXmlText(title),
    creators: creators.map((creator) => cleanXmlText(creator)).filter((c) => c.length > 0),
    manifest,
    spine,
    tocAttr,
  };
}

// ---------------------------------------------------------------------------
// 章节标题：nav 优先，ncx 兜底
// ---------------------------------------------------------------------------

/**
 * 从 nav XHTML 提取目录条目文本：优先 `<nav epub:type="toc">` 区块
 * （无 toc 时回退全文），再逐条提取 `<a>` 链接内部文本。
 *
 * `<a>` 内常嵌 `<span>` 等内联标签、实体（`&amp;`）也需要解码，
 * 统一交给 `cleanXmlText` 处理（剥标签 + 解实体 + 折叠空白）。
 */
function extractNavTitles(navHtml: string): string[] {
  const scope = extractTocNavBlock(navHtml);
  const titles: string[] = [];
  const pattern = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
  // matchAll 命中时捕获组 [1] 必有值（可能为空串）。
  for (const match of scope.matchAll(pattern)) {
    const cleaned = cleanXmlText(match[1] as string, 200);
    if (cleaned.length > 0) titles.push(cleaned);
  }
  return titles;
}

/** 从 ncx 提取 `<navPoint><navLabel><text>` 文本（按出现顺序）。 */
function extractNcxTitles(ncxXml: string): string[] {
  const titles: string[] = [];
  const pattern = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  // matchAll 命中时捕获组 [1] 必有值（可能为空串）。
  for (const match of ncxXml.matchAll(pattern)) {
    const cleaned = cleanXmlText(match[1] as string, 200);
    if (cleaned.length > 0) titles.push(cleaned);
  }
  return titles;
}

/** 章节标题是否需要兜底：空、或超过 120 字符。 */
function needsTitleFallback(title: string | undefined): boolean {
  return title === undefined || title.length === 0 || title.length > 120;
}

/** 「目录 / 版权 / 广告」等非正文章节的开头匹配（大小写不敏感）。 */
const NON_CONTENT_PREFIX = /^(目录|contents|版权|copyright|广告|download)/i;

/** 与前文重复判定：正文前 2000 字符完全一致。 */
function isDuplicateChapter(paragraphs: readonly string[], seen: readonly string[]): boolean {
  const head = paragraphs.join('\n').slice(0, 2000);
  return seen.some((existing) => existing === head);
}

/** 章节正文是否有效：非空、≥ 80 码点、非目录/版权/广告、非重复。 */
function isUsableChapter(paragraphs: readonly string[], seenHeads: readonly string[]): boolean {
  if (paragraphs.length === 0) return false;
  const text = paragraphs.join('');
  if (countCharacters(text) < 80) return false;
  const head = text.slice(0, 20);
  if (NON_CONTENT_PREFIX.test(head)) return false;
  return !isDuplicateChapter(paragraphs, seenHeads);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 解析 EPUB 字节为统一输出模型。
 *
 * - 目录级预检（条目数 / 路径 / DRM / 声明体积与压缩比）在正文解压前完成；
 * - 按 container → OPF → nav/ncx → spine 顺序按需解压，每章解析完即丢弃原始字节；
 * - 取消在每章之间与每次 64KB 数据之间生效，统一抛 `AbortError` + `import.cancelled`。
 */
export async function parseEpub(input: ParseInput, options: ParserOptions = {}): Promise<ParsedBook> {
  // 1. 体积红线 + 魔数校验。
  assertImportSize(input.bytes);
  if (
    input.bytes.byteLength < 4 ||
    (input.bytes[0] as number) !== 0x50 ||
    (input.bytes[1] as number) !== 0x4b ||
    (input.bytes[2] as number) !== 0x03 ||
    (input.bytes[3] as number) !== 0x04
  ) {
    throw new BookParseError('import.unsupported_format', '不是有效的 EPUB（ZIP）文件头');
  }

  const ticker = createParseTicker(options);

  // 2. 目录级预检（同步，含全部安全防线）。
  const directory = readZipDirectory(input.bytes, options);

  // 3. mimetype 校验：缺失 / 不匹配只记 warning，不阻断。
  let mimetypeWarning = false;
  const mimetypeEntry = directory.get('mimetype');
  if (mimetypeEntry !== undefined) {
    const mimetypeBytes = await readZipEntry(input.bytes, directory, 'mimetype', options, ticker);
    const mimetype = decodeUtf8Bytes(mimetypeBytes).trim();
    if (mimetype !== 'application/epub+zip') {
      mimetypeWarning = true;
    }
  } else {
    mimetypeWarning = true;
  }
  if (mimetypeWarning) {
    // 非致命：部分制书工具会省略或写错 mimetype，这里不阻断导入。
    ticker.progress(0, 0);
  }

  // 4. container.xml → OPF 路径。
  const containerEntry = directory.get('META-INF/container.xml');
  if (containerEntry === undefined) {
    throw new BookParseError('import.unsupported_format', 'EPUB 缺少 META-INF/container.xml');
  }
  const containerBytes = await readZipEntry(input.bytes, directory, 'META-INF/container.xml', options, ticker);
  const opfPath = parseContainerXml(decodeUtf8Bytes(containerBytes));

  // 5. OPF 解析。
  const opfEntry = directory.get(opfPath);
  if (opfEntry === undefined) {
    throw new BookParseError('import.unsupported_format', `container.xml 指向的 OPF 不存在：${opfPath}`);
  }
  const opfBytes = await readZipEntry(input.bytes, directory, opfPath, options, ticker);
  const opf = parseOpf(decodeUtf8Bytes(opfBytes));

  // href 相对 OPF 所在目录解析。
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const resolveManifestHref = (href: string): string =>
    resolveHref(opfDir, href);

  const manifestById = new Map<string, ManifestItem>();
  for (const item of opf.manifest) {
    manifestById.set(item.id, item);
  }

  // nav 文档：manifest 里 properties 含 nav 的第一个。
  const navItem = opf.manifest.find(
    (item) => item.properties.split(/\s+/).includes('nav') && isHtmlMediaType(item.mediaType),
  );

  // ncx 文档：spine[toc] 优先，其次 manifest 里 media-type 为 ncx 的。
  const tocId = opf.tocAttr;
  const ncxItem =
    (tocId !== undefined ? manifestById.get(tocId) : undefined) ??
    opf.manifest.find((item) => item.mediaType === 'application/x-dtbncx+xml');

  // 6. 章节标题来源：nav 优先，ncx 兜底，最后 `第N章`。
  let tocTitles: readonly string[] = [];
  if (navItem !== undefined) {
    const navPath = resolveManifestHref(navItem.href);
    const navEntry = directory.get(navPath);
    if (navEntry !== undefined) {
      const navBytes = await readZipEntry(input.bytes, directory, navPath, options, ticker);
      tocTitles = extractNavTitles(decodeUtf8Bytes(navBytes));
    }
  }
  if (tocTitles.length === 0 && ncxItem !== undefined) {
    const ncxPath = resolveManifestHref(ncxItem.href);
    const ncxEntry = directory.get(ncxPath);
    if (ncxEntry !== undefined) {
      const ncxBytes = await readZipEntry(input.bytes, directory, ncxPath, options, ticker);
      tocTitles = extractNcxTitles(decodeUtf8Bytes(ncxBytes));
    }
  }

  // 7. 按 Spine 顺序逐章解析。
  const chapters: ImportChapter[] = [];
  const seenHeads: string[] = [];
  let chapterIndex = 0;

  for (const spineRef of opf.spine) {
    // 章节之间也检查取消。
    throwIfAborted(options.signal);
    const item = manifestById.get(spineRef.idref);
    if (item === undefined || !isHtmlMediaType(item.mediaType)) continue;
    const chapterPath = resolveManifestHref(item.href);
    const entry = directory.get(chapterPath);
    if (entry === undefined) continue; // 条目不存在：跳过。

    const htmlBytes = await readZipEntry(input.bytes, directory, chapterPath, options, ticker);
    const html = decodeUtf8Bytes(htmlBytes);
    // 原始字节已不再需要（decodeUtf8Bytes 已产出新字符串），交给 GC。

    const extraction = await extractXhtmlParagraphs(html, options, ticker);

    if (!isUsableChapter(extraction.paragraphs, seenHeads)) continue;
    seenHeads.push(extraction.paragraphs.join('\n').slice(0, 2000));

    // 标题：tocTitles 按出现顺序与「被采纳的 spine 项」对齐。
    const tocTitle = tocTitles[chapterIndex];
    const fallback = `第${chapterIndex + 1}章`;
    const rawTitle = needsTitleFallback(tocTitle) ? undefined : tocTitle;
    const title = rawTitle ?? fallback;

    const chapter: ImportChapter = {
      id: `epub-ch-${chapterIndex + 1}`,
      index: chapterIndex,
      title,
      paragraphs: extraction.paragraphs,
      contentHash: computeChapterHash(title, extraction.paragraphs),
    };
    chapters.push(chapter);
    chapterIndex += 1;
  }

  // 8. 全书有效性：至少一个可用章节且总码点数 ≥ 500。
  let totalCodePoints = 0;
  for (const chapter of chapters) {
    for (const paragraph of chapter.paragraphs) {
      totalCodePoints += countCharacters(paragraph);
      if (totalCodePoints >= 500) break;
    }
    if (totalCodePoints >= 500) break;
  }
  if (chapters.length === 0 || totalCodePoints < 500) {
    throw new BookParseError(
      'import.unsupported_format',
      'EPUB 中没有可用的正文文本（章节为空或总字数不足）',
    );
  }

  // 9. 输出模型。
  const fileNameBase = input.fileName?.replace(/\.[^.]+$/, '');
  const title = opf.title !== undefined && opf.title.length > 0 ? opf.title : fileNameBase;
  const finalTitle = title !== undefined && title.length > 0 ? title : '未命名书籍';
  const author = opf.creators.length > 0 ? opf.creators[0] : undefined;

  return {
    title: finalTitle,
    ...(author !== undefined ? { author } : {}),
    sourceFormat: 'epub',
    chapters,
    stats: summarizeChapters(chapters, ticker.yieldCount),
  };
}

/** media-type 是否是 HTML 家族（xhtml/html）。 */
function isHtmlMediaType(mediaType: string): boolean {
  const lower = mediaType.toLowerCase();
  return lower.includes('xhtml') || lower.includes('html');
}
