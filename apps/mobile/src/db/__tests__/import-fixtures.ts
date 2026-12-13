/**
 * VAN-240 集成测试夹具：真实 ZIP / EPUB 字节流与 GBK 字节流构造器。
 *
 * 只被 `__tests__` 引用；业务代码与 Metro 打包绝不包含本文件。
 * ZIP 一律用 stored（压缩比恒为 1），不引入任何额外依赖。
 */

/** ZIP 条目规格。 */
export interface ZipFileSpec {
  readonly name: string;
  readonly data: Uint8Array;
}

/** 测试内独立的 CRC-32（与实现无关，交叉验证）。 */
function crc32(bytes: Uint8Array): number {
  let c = -1;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i] as number;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
    }
  }
  return (c ^ -1) >>> 0;
}

/** 手写 ZIP：Local File Header + data ×N + Central Directory + EOCD（stored）。 */
export function buildZip(files: readonly ZipFileSpec[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: {
    readonly nameBytes: Uint8Array;
    readonly crc: number;
    readonly size: number;
    readonly offset: number;
  }[] = [];
  let cursor = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const sum = crc32(file.data);
    const lfh = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(lfh.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x800, true);
    view.setUint16(8, 0, true); // stored
    view.setUint16(10, 0, true);
    view.setUint16(12, 0x21, true);
    view.setUint32(14, sum, true);
    view.setUint32(18, file.data.length, true);
    view.setUint32(22, file.data.length, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);
    chunks.push(lfh, file.data);
    central.push({ nameBytes, crc: sum, size: file.data.length, offset: cursor });
    cursor += lfh.length + file.data.length;
  }

  const centralStart = cursor;
  let centralSize = 0;
  for (const record of central) {
    const cen = new Uint8Array(46 + record.nameBytes.length);
    const view = new DataView(cen.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, 0x800, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, 0, true);
    view.setUint16(14, 0x21, true);
    view.setUint32(16, record.crc, true);
    view.setUint32(20, record.size, true);
    view.setUint32(24, record.size, true);
    view.setUint16(28, record.nameBytes.length, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, 0, true);
    view.setUint32(42, record.offset, true);
    cen.set(record.nameBytes, 46);
    chunks.push(cen);
    cursor += cen.length;
    centralSize += cen.length;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, files.length, true);
  eocdView.setUint16(10, files.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, centralStart, true);
  chunks.push(eocd);

  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** EPUB 章节规格：标题 + 正文段落（纯文本，自动包 `<p>`）。 */
export interface EpubChapterSpec {
  readonly title: string;
  readonly paragraphs: readonly string[];
}

/** 组装最小可解析中文 EPUB（mimetype + container + OPF + nav + 章节）。 */
export function buildEpubBytes(options: {
  readonly bookTitle: string;
  readonly creator?: string;
  readonly chapters: readonly EpubChapterSpec[];
}): Uint8Array {
  const encoder = new TextEncoder();
  const files: ZipFileSpec[] = [];
  files.push({
    name: 'mimetype',
    data: encoder.encode('application/epub+zip'),
  });
  files.push({
    name: 'META-INF/container.xml',
    data: encoder.encode(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
  });
  const manifestItems = options.chapters.map(
    (_chapter, index) =>
      `<item id="ch${index + 1}" href="chapter${index + 1}.xhtml" media-type="application/xhtml+xml"/>`,
  );
  const spineRefs = options.chapters.map(
    (_chapter, index) => `<itemref idref="ch${index + 1}"/>`,
  );
  manifestItems.push(
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
  );
  const navLis = options.chapters
    .map((chapter, index) => `<li><a href="chapter${index + 1}.xhtml">${chapter.title}</a></li>`)
    .join('');
  files.push({
    name: 'OEBPS/nav.xhtml',
    data: encoder.encode(
      `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>目录</title></head><body><nav epub:type="toc"><ol>${navLis}</ol></nav></body></html>`,
    ),
  });
  files.push({
    name: 'OEBPS/content.opf',
    data: encoder.encode(
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${options.bookTitle}</dc:title>${options.creator === undefined ? '' : `<dc:creator>${options.creator}</dc:creator>`}</metadata><manifest>${manifestItems.join('')}</manifest><spine>${spineRefs.join('')}</spine></package>`,
    ),
  });
  options.chapters.forEach((chapter, index) => {
    const body = chapter.paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join('');
    files.push({
      name: `OEBPS/chapter${index + 1}.xhtml`,
      data: encoder.encode(
        `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${chapter.title}</title></head><body>${body}</body></html>`,
      ),
    });
  });
  return buildZip(files);
}

/* ------------------------------------------------------------------ */
/* GBK 字节样本                                                        */
/* ------------------------------------------------------------------ */

/** GBK 常用字样本（全部落在 GBK 空间，与 `@glint/core` 解析测试同源）。 */
const GBK_SENTENCE_HEX =
  'd6,d0,ce,c4,b2,e2,ca,d4,a3,ac,b5,da,d2,bb,d5,c2,a3,ba,b7,e7,d1,a9,d6,ae,d2,b9,a3,ac,' +
  'c1,d6,b3,e5,cc,a4,d1,a9,b6,f8,d0,d0,a1,a3,c9,bd,c9,f1,c3,ed,c7,b0,a3,ac,c0,cf,bb,b1,' +
  'ca,f7,cf,c2,a3,ac,b7,e7,d1,a9,c3,d6,c2,fe,a3,ac,cc,ec,b5,d8,b2,d4,c3,a3,a1,a3';

/** 「第一章」「第二章」的 GBK 字节。 */
const CHAPTER_ONE_HEX = 'b5,da,d2,bb,d5,c2';
const CHAPTER_TWO_HEX = 'b5,da,b6,fe,d5,c2';

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.split(','), (value) => Number.parseInt(value, 16));
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return merged;
}

/**
 * 构造两章 GBK 编码中文 TXT（含标题行元数据），总正文远大于 500 码点。
 *
 * 每行前加 ASCII 序号前缀，避免「重复行」清洗规则把同一句误判成页眉页脚；
 * 行间用空行分隔，保证切章后每段都是独立段落。两章合计约 1400 码点。
 */
export function buildGbkTxtBytes(): Uint8Array {
  const sentence = fromHex(GBK_SENTENCE_HEX);
  const newline = Uint8Array.from([0x0a]);
  const blockParts: Uint8Array[] = [];
  for (let i = 0; i < 14; i += 1) {
    const prefix = new TextEncoder().encode(`段落${i + 1} `);
    blockParts.push(concatBytes([prefix, sentence, newline, newline]));
  }
  const block = concatBytes(blockParts);

  const metaTitle = concatBytes([
    // 「书名：风雪行」
    fromHex('ca,e9,c3,fb,a3,ba'),
    fromHex('b7,e7,d1,a9,d0,d0'),
    newline,
  ]);
  const metaAuthor = concatBytes([
    // 「作者：古道客」
    fromHex('d7,f7,d5,df,a3,ba'),
    fromHex('b9,c5,b5,c0,bf,cd'),
    newline,
  ]);

  return concatBytes([
    metaTitle,
    metaAuthor,
    fromHex(CHAPTER_ONE_HEX),
    newline,
    block,
    fromHex(CHAPTER_TWO_HEX),
    newline,
    block,
  ]);
}
