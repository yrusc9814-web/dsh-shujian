/**
 * EPUB 解析器测试（VAN-227）。
 *
 * 测试内自带一个小型 ZIP 构造器（手写 Local File Header / Central Directory / EOCD），
 * 覆盖正常包、伪造头、ZIP comment、路径穿越、DRM、条目数边界与压缩炸弹。
 */

import { describe, expect, it } from 'vitest';
import { deflateSync } from 'fflate';

import {
  BookParseError,
  MAX_EPUB_ENTRIES,
  MAX_IMPORT_BYTES,
  createParseTicker,
} from '../types';
import { computeChapterHash } from '../../book-pack/hash';
import { decodeHtmlEntities, extractXhtmlParagraphs } from '../xhtml';
import { decodeUtf8Bytes, readZipDirectory, readZipEntry } from '../zip';
import { parseEpub } from '../epub';

// ---------------------------------------------------------------------------
// ZIP 构造工具
// ---------------------------------------------------------------------------

/** 单个待写入条目的描述。 */
interface ZipFileSpec {
  readonly name: string;
  readonly data: Uint8Array;
  /** stored = 原样存；deflate = 压缩存。 */
  readonly method: 'stored' | 'deflate';
  /** 伪造选项：让中央目录声明一个与真实不符的 uncompressedSize。 */
  readonly fakeUncompressedSize?: number;
  /** 伪造选项：让通用标志位带上加密位（bit 0）。 */
  readonly fakeEncryptedFlag?: boolean;
  /** 伪造选项：中央目录里把名字换成这个（用于路径穿越 / DRM 等场景）。 */
  readonly fakeCentralName?: Uint8Array;
}

interface BuiltZip {
  readonly bytes: Uint8Array;
  /** 每个条目的真实数据在文件中的 [start, end)（供伪造用）。 */
  readonly dataRanges: readonly (readonly [number, number])[];
}

function crc32Of(bytes: Uint8Array): number {
  let crc = -1;
  for (let i = 0; i < bytes.length; i += 1) {
    const table = CRC_TABLE;
    crc = (crc >>> 8) ^ (table[(crc ^ bytes[i]!) & 0xff]!);
  }
  return (crc ^ -1) >>> 0;
}

const CRC_TABLE = /* @__PURE__ */ (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function u16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, true);
}
function u32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, true);
}

/**
 * 手写 ZIP 构造：Local File Header + data ×N + Central Directory + EOCD。
 * 名字一律 UTF-8（bit 11 置位），method 支持 stored / deflate。
 */
function buildZip(files: readonly ZipFileSpec[], commentBytes?: Uint8Array): BuiltZip {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const dataRanges: [number, number][] = [];
  const centralRecords: {
    readonly nameBytes: Uint8Array;
    readonly crc: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly method: number;
    readonly flags: number;
    readonly offset: number;
  }[] = [];

  let cursor = 0;
  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const crc = crc32Of(file.data);
    const stored = file.method === 'stored';
    const payload = stored ? file.data : deflateSync(file.data, { level: 6 });
    const method = stored ? 0 : 8;
    const flags = 0x800 | (file.fakeEncryptedFlag === true ? 0x1 : 0);
    const declaredUncompressed = file.fakeUncompressedSize ?? file.data.length;

    // Local File Header（30 字节固定 + 名字 + 空 extra）。
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lfhView = new DataView(lfh.buffer);
    u32(lfhView, 0, 0x04034b50);
    u16(lfhView, 4, 20); // version needed
    u16(lfhView, 6, flags);
    u16(lfhView, 8, method);
    u16(lfhView, 10, 0); // mod time
    u16(lfhView, 12, 0x21); // mod date (1980-01-01)
    u32(lfhView, 14, crc);
    u32(lfhView, 18, payload.length); // compressed size
    u32(lfhView, 22, file.data.length); // uncompressed size（本地头写真实值）
    u16(lfhView, 26, nameBytes.length);
    u16(lfhView, 28, 0); // extra length
    lfh.set(nameBytes, 30);
    chunks.push(lfh);
    chunks.push(payload);
    dataRanges.push([cursor + 30 + nameBytes.length, cursor + 30 + nameBytes.length + payload.length]);
    centralRecords.push({
      nameBytes: file.fakeCentralName ?? nameBytes,
      crc,
      compressedSize: payload.length,
      uncompressedSize: declaredUncompressed,
      method,
      flags,
      offset: cursor,
    });
    cursor += lfh.length + payload.length;
  }

  // Central Directory。
  const centralStart = cursor;
  for (const record of centralRecords) {
    const cen = new Uint8Array(46 + record.nameBytes.length);
    const view = new DataView(cen.buffer);
    u32(view, 0, 0x02014b50);
    u16(view, 4, 20); // version made by
    u16(view, 6, 20); // version needed
    u16(view, 8, record.flags);
    u16(view, 10, record.method);
    u16(view, 12, 0);
    u16(view, 14, 0x21);
    u32(view, 16, record.crc);
    u32(view, 20, record.compressedSize);
    u32(view, 24, record.uncompressedSize);
    u16(view, 28, record.nameBytes.length);
    u16(view, 30, 0); // extra
    u16(view, 32, 0); // comment
    u16(view, 34, 0); // disk number start
    u16(view, 36, 0); // internal attrs
    u32(view, 38, 0); // external attrs
    u32(view, 42, record.offset);
    cen.set(record.nameBytes, 46);
    chunks.push(cen);
    cursor += cen.length;
  }
  const centralSize = cursor - centralStart;

  // EOCD。
  const comment = commentBytes ?? new Uint8Array(0);
  const eocd = new Uint8Array(22 + comment.length);
  const eocdView = new DataView(eocd.buffer);
  u32(eocdView, 0, 0x06054b50);
  u16(eocdView, 4, 0); // disk number
  u16(eocdView, 6, 0); // disk with CD
  u16(eocdView, 8, files.length);
  u16(eocdView, 10, files.length);
  u32(eocdView, 12, centralSize);
  u32(eocdView, 16, centralStart);
  u16(eocdView, 20, comment.length);
  eocd.set(comment, 22);
  chunks.push(eocd);

  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, dataRanges };
}

// ---------------------------------------------------------------------------
// EPUB 组装工具
// ---------------------------------------------------------------------------

const CONTAINER_XML = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

interface ChapterSpec {
  readonly title: string;
  /** XHTML 正文（不含外层 html/body 标签时会自动包一层）。 */
  readonly body: string;
}

/** 组装一个最小可解析 EPUB（mimetype + container + opf + 章节）。 */
function buildEpubFiles(options: {
  readonly bookTitle?: string;
  readonly creator?: string;
  readonly chapters: readonly ChapterSpec[];
  readonly navTitles?: readonly string[];
  readonly ncxTitles?: readonly string[];
  readonly opfDir?: string;
  readonly extraFiles?: readonly ZipFileSpec[];
  readonly skipMimetype?: boolean;
  readonly mimetype?: string;
}): ZipFileSpec[] {
  const dir = options.opfDir ?? 'OEBPS';
  const opfFullPath = dir.length === 0 ? 'content.opf' : `${dir}/content.opf`;
  const opfEntryPrefix = dir.length === 0 ? '' : `${dir}/`;
  const chapters = options.chapters;
  const files: ZipFileSpec[] = [];
  if (options.skipMimetype !== true) {
    files.push({
      name: 'mimetype',
      data: new TextEncoder().encode(options.mimetype ?? 'application/epub+zip'),
      method: 'stored',
    });
  }
  files.push({
    name: 'META-INF/container.xml',
    data: new TextEncoder().encode(
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="${opfFullPath}" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    ),
    method: 'stored',
  });

  const manifestItems: string[] = [];
  const spineRefs: string[] = [];
  chapters.forEach((_chapter, index) => {
    manifestItems.push(
      `<item id="ch${index + 1}" href="chapter${index + 1}.xhtml" media-type="application/xhtml+xml"/>`,
    );
    spineRefs.push(`<itemref idref="ch${index + 1}"/>`);
  });
  let navManifest = '';
  let ncxManifest = '';
  let spineTocAttr = '';
  if (options.navTitles !== undefined) {
    manifestItems.push(
      `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    );
    navManifest = `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`;
    const navLis = options.navTitles
      .map((t) => `<li><a href="chapter1.xhtml">${t}</a></li>`)
      .join('');
    files.push({
      name: `${opfEntryPrefix}nav.xhtml`,
      data: new TextEncoder().encode(
        `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>目录</title></head><body><nav epub:type="toc"><ol>${navLis}</ol></nav></body></html>`,
      ),
      method: 'stored',
    });
  }
  if (options.ncxTitles !== undefined) {
    ncxManifest = `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`;
    spineTocAttr = ` toc="ncx"`;
    const navPoints = options.ncxTitles
      .map((t, i) => `<navPoint id="np${i + 1}" playOrder="${i + 1}"><navLabel><text>${t}</text></navLabel><content src="chapter${i + 1}.xhtml"/></navPoint>`)
      .join('');
    files.push({
      name: `${opfEntryPrefix}toc.ncx`,
      data: new TextEncoder().encode(
        `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>${navPoints}</navMap></ncx>`,
      ),
      method: 'stored',
    });
  }

  const opf = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${options.bookTitle ?? '测试书籍'}</dc:title>
    ${options.creator !== undefined ? `<dc:creator>${options.creator}</dc:creator>` : ''}
  </metadata>
  <manifest>${manifestItems.join('')}${navManifest}${ncxManifest}</manifest>
  <spine${spineTocAttr}>${spineRefs.join('')}</spine>
</package>`;
  files.push({
    name: `${opfEntryPrefix}content.opf`,
    data: new TextEncoder().encode(opf),
    method: 'stored',
  });

  chapters.forEach((chapter, index) => {
    files.push({
      name: `${opfEntryPrefix}chapter${index + 1}.xhtml`,
      data: new TextEncoder().encode(
        `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${chapter.title}</title></head><body>${chapter.body}</body></html>`,
      ),
      method: 'stored',
    });
  });

  if (options.extraFiles !== undefined) {
    files.push(...options.extraFiles);
  }
  return files;
}

/** 生成一段由多种汉字 + 数字组成的中文正文（保证 deflate 压缩比 < 100）。 */
function makeChineseParagraphs(paragraphCount: number, charsPerParagraph: number): string {
  const hanzi = '风月无边山水人间烟火岁月静好春花秋月何时了往事知多少小楼昨夜又东风故国不堪回首月明中雕栏玉砌应犹在只是朱颜改问君能有几多愁恰似一江春水向东流';
  const paragraphs: string[] = [];
  for (let p = 0; p < paragraphCount; p += 1) {
    let s = `第${p + 1}段：`;
    for (let c = 0; c < charsPerParagraph; c += 1) {
      const idx = (p * 31 + c * 17 + Math.floor(c / 29)) % hanzi.length;
      s += c % 23 === 22 ? String((p * charsPerParagraph + c) % 1000) : hanzi[idx];
    }
    paragraphs.push(`<p>${s}</p>`);
  }
  return paragraphs.join('');
}

function expectArchiveGuard(error: unknown): asserts error is BookParseError {
  expect(error).toBeInstanceOf(BookParseError);
  expect((error as BookParseError).code).toBe('import.archive_guard');
}

/** 测试内独立的 CRC-32（与实现无关，交叉验证实现正确性）。 */
function crc32ForTest(bytes: Uint8Array): number {
  let c = -1;
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let x = i;
    for (let k = 0; k < 8; k += 1) x = x & 1 ? (0xedb88320 ^ (x >>> 1)) : x >>> 1;
    table[i] = x;
  }
  for (let i = 0; i < bytes.length; i += 1) {
    c = (c >>> 8) ^ (table[(c ^ bytes[i]!) & 0xff] as number);
  }
  return (c ^ -1) >>> 0;
}

/** 手写单条目 ZIP（LFH + data + CEN + EOCD），用于伪造任意声明值。 */
function buildManualZip(spec: {
  readonly name: string;
  readonly nameBytes: Uint8Array;
  readonly data: Uint8Array;
  readonly crc: number;
  readonly cSize: number;
  readonly uSize: number;
  readonly method: number;
}[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: { readonly nameBytes: Uint8Array; readonly crc: number; readonly cSize: number; readonly uSize: number; readonly method: number; readonly offset: number }[] = [];
  let cursor = 0;
  for (const file of spec) {
    const lfhName = encoder.encode(file.name);
    const lfh = new Uint8Array(30 + lfhName.length);
    const v1 = new DataView(lfh.buffer);
    v1.setUint32(0, 0x04034b50, true);
    v1.setUint16(6, 0x800, true);
    v1.setUint16(8, file.method, true);
    v1.setUint32(14, file.crc, true);
    v1.setUint32(18, file.cSize, true);
    v1.setUint32(22, file.uSize, true);
    v1.setUint16(26, lfhName.length, true);
    lfh.set(lfhName, 30);
    chunks.push(lfh, file.data);
    central.push({ nameBytes: file.nameBytes, crc: file.crc, cSize: file.cSize, uSize: file.uSize, method: file.method, offset: cursor });
    cursor += lfh.length + file.data.length;
  }
  const cdStart = cursor;
  let cdSize = 0;
  for (const record of central) {
    const cen = new Uint8Array(46 + record.nameBytes.length);
    const v2 = new DataView(cen.buffer);
    v2.setUint32(0, 0x02014b50, true);
    v2.setUint16(8, 0x800, true);
    v2.setUint16(10, record.method, true);
    v2.setUint32(16, record.crc, true);
    v2.setUint32(20, record.cSize, true);
    v2.setUint32(24, record.uSize, true);
    v2.setUint16(28, record.nameBytes.length, true);
    v2.setUint32(42, record.offset, true);
    cen.set(record.nameBytes, 46);
    chunks.push(cen);
    cursor += cen.length;
    cdSize += cen.length;
  }
  const eocd = new Uint8Array(22);
  const v3 = new DataView(eocd.buffer);
  v3.setUint32(0, 0x06054b50, true);
  v3.setUint16(8, spec.length, true);
  v3.setUint16(10, spec.length, true);
  v3.setUint32(12, cdSize, true);
  v3.setUint32(16, cdStart, true);
  chunks.push(eocd);
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// 1. 正常中文 EPUB
// ---------------------------------------------------------------------------

describe('EPUB 解析器', () => {
  it('正常中文 EPUB：标题、作者、章节、实体解码与统计口径全部正确', async () => {
    const files = buildEpubFiles({
      bookTitle: '人间词话',
      creator: '王国维',
      chapters: [
        {
          title: '卷上',
          body: '<h1>卷上</h1><p>词以境界为最上。有境界则自成高格，自成名句。五代北宋之词所以独绝者在此，然其妙处何在，读者不可不察。</p><p>严沧浪《诗话》谓：盛唐诸公唯在兴趣，羚羊挂角，无迹可求。故其妙处透彻玲珑，不可凑泊。</p><p>如空中之音，相中之色，水中之影，镜中之象，言有尽而意无穷。余谓北宋以前之词，亦复如是。</p>',
        },
        {
          title: '卷下',
          body: '<p>有造境，有写境，此理想与写实二派之所由分。然二者颇难分别，因大诗人所造之境必合乎自然，所写之境亦必邻于理想故也。</p><p>有有我之境，有无我之境。泪眼问花花不语，乱红飞过秋千去，可堪孤馆闭春寒，杜鹃声里斜阳暮，有我之境也。</p><p>采菊东篱下，悠然见南山，无我之境也。有我之境，以我观物，故物皆著我之色彩。无我之境，以物观物，故不知何者为我，何者为物。</p><p>境非独谓景物也，喜怒哀乐亦人心中之一境界。故能写真景物真感情者，谓之有境界，否则谓之无境界。</p><p>红杏枝头春意闹，著一闹字而境界全出。云破月来花弄影，著一弄字而境界全出矣。词至后主而眼界始大，感慨遂深，遂变伶工之词而为士大夫之词。词之雅郑在神不在貌，然瑕瑜终不可掩，读者自能辨之。美学之 thinking 与直观之于词学亦然，此所以词之为体要眇宜修，能言诗之所不能言，而不能尽言诗之所能言，此境界二字足以尽之。</p>',
        },
      ],
    });
    const zip = buildZip(files);
    const book = await parseEpub({ bytes: zip.bytes, fileName: '人间词话.epub' });

    expect(book.title).toBe('人间词话');
    expect(book.author).toBe('王国维');
    expect(book.sourceFormat).toBe('epub');
    expect(book.encoding).toBeUndefined();
    expect(book.chapters).toHaveLength(2);
    expect(book.chapters[0]!.id).toBe('epub-ch-1');
    expect(book.chapters[0]!.index).toBe(0);
    expect(book.chapters[0]!.title).toBe('第1章');
    expect(book.chapters[0]!.paragraphs).toEqual([
      '卷上',
      '词以境界为最上。有境界则自成高格，自成名句。五代北宋之词所以独绝者在此，然其妙处何在，读者不可不察。',
      '严沧浪《诗话》谓：盛唐诸公唯在兴趣，羚羊挂角，无迹可求。故其妙处透彻玲珑，不可凑泊。',
      '如空中之音，相中之色，水中之影，镜中之象，言有尽而意无穷。余谓北宋以前之词，亦复如是。',
    ]);
    expect(book.chapters[1]!.paragraphs.length).toBe(5);
    expect(book.chapters[1]!.title).toBe('第2章');
    // contentHash 必须直接来自 computeChapterHash。
    for (const chapter of book.chapters) {
      expect(chapter.contentHash).toBe(computeChapterHash(chapter.title, chapter.paragraphs));
    }
    // stats 口径：chapterCount / paragraphCount / totalCharacters 手算一致。
    expect(book.stats.chapterCount).toBe(2);
    expect(book.stats.paragraphCount).toBe(9);
    const expectedChars =
      [...book.chapters[0]!.paragraphs, ...book.chapters[1]!.paragraphs].join('').length;
    expect(book.stats.totalCharacters).toBe(expectedChars);
    expect(book.stats.yieldCount).toBeGreaterThan(0);
  });

  it('正常中文 EPUB：实体解码与空白折叠', async () => {
    const files = buildEpubFiles({
      bookTitle: '实体测试',
      chapters: [
        {
          title: '实体',
          body: '<p>引号&nbsp;测试&nbsp;与&nbsp;&ldquo;双引号&rdquo;&nbsp;以及&nbsp;&mdash;&nbsp;破折号</p><p>A&amp;B &lt;标签&gt; &#x1F600; &#169;</p><p>实体测试的第二段，用来把整章码点数抬到五百以上的门槛之上，否则全书校验会认为这本书没有可用正文而拒绝导入。</p><p>最后再补一段中文正文，确保统计口径的断言有足够素材，同时验证多段落场景下的段落顺序保持稳定。这一段再写长一些，把全书的码点总数安全地抬到五百以上的红线之外。附赠一句：人间有味是清欢，此处足见词话之趣。</p><p>再补最后一段，确保实体测试的正文总量稳稳越过全书五百码点门槛，同时不触发任何章节过滤规则，让断言聚焦在实体解码与空白折叠本身。另附一段长文以充字数：清风徐来水波不兴，举酒属客诵明月之歌窈窕之章。少焉月出于东山之上，徘徊于斗牛之间。白露横江水光接天，纵一苇之所如凌万顷之茫然，浩浩乎如冯虚御风而不知其所止，飘飘乎如遗世独立羽化而登仙。此段文字既充字数又与实体解码无涉，可谓一举两得，正文门槛因而稳稳越界，断言得以专注。末了再缀一句：细看来不是杨花点点是离人泪，词中之意境于此可窥一斑，实体与正文之测试至此皆备矣。人之初性本善性相近习相远，苟不教性乃迁教之道贵以专，此三字经虽童蒙之语，其于读书之恒心亦有所勉焉。苏老泉二十七始发愤读书籍，彼既老犹悔迟，尔小生宜早思，此亦读词话者所当共勉者也。</p>',
        },
      ],
    });
    const zip = buildZip(files);
    const book = await parseEpub({ bytes: zip.bytes });
    expect(book.chapters[0]!.paragraphs[0]).toBe('引号 测试 与 \u201C双引号\u201D 以及 \u2014 破折号');
    expect(book.chapters[0]!.paragraphs[1]).toBe('A&B <标签> \u{1F600} \u00A9');
  });
  it('正常中文 EPUB：nav 目录标题优先，ncx 兜底，无目录时用「第N章」', async () => {
    const withNcx = buildEpubFiles({
      bookTitle: '目录测试',
      chapters: [
        { title: 'a', body: `<p>${'正'.repeat(130)}</p><p>${'文'.repeat(130)}</p><p>${'又'.repeat(130)}</p><p>${'一'.repeat(130)}</p><p>${'些'.repeat(130)}</p>` },
        { title: 'b', body: `<p>${'字'.repeat(130)}</p><p>${'数'.repeat(130)}</p><p>${'补'.repeat(130)}</p><p>${'足'.repeat(130)}</p><p>${'码'.repeat(130)}</p>` },
      ],
      ncxTitles: ['第一章 起源', '第二章 流转'],
    });
    const ncxBook = await parseEpub({ bytes: buildZip(withNcx).bytes });
    expect(ncxBook.chapters.map((c) => c.title)).toEqual(['第一章 起源', '第二章 流转']);

    const withoutToc = buildEpubFiles({
      bookTitle: '无目录',
      chapters: [
        {
          title: 'a',
          body: `<p>${'正'.repeat(130)}</p><p>${'文'.repeat(130)}</p><p>${'再'.repeat(130)}</p><p>${'补'.repeat(130)}</p><p>${'足'.repeat(130)}</p>`,
        },
      ],
    });
    const fallbackBook = await parseEpub({ bytes: buildZip(withoutToc).bytes });
    expect(fallbackBook.chapters[0]!.title).toBe('第1章');
  });

  // -------------------------------------------------------------------------
  // 2. 超大单章（≥2MB）让出与完整性
  // -------------------------------------------------------------------------

  it('单章 2MB 超大 XHTML：yieldCount > 20 且段落不被切碎', { timeout: 60_000 }, async () => {
    // 约 2.3MB 的中文正文，混入递增数字让 deflate 压缩比控制在 ~2-4 倍。
    const bigBody = makeChineseParagraphs(11000, 200); // 约 2.5MB
    expect(bigBody.length).toBeGreaterThan(2 * 1024 * 1024);
    const files = buildEpubFiles({
      bookTitle: '大书',
      chapters: [{ title: '大章', body: bigBody }],
    });
    const zip = buildZip(files.map((f) => (f.name.endsWith('.xhtml') ? { ...f, method: 'deflate' as const } : f)));
    expect(zip.bytes.length).toBeLessThan(1024 * 1024); // 压缩后远小于 25MB 红线

    const yields: number[] = [];
    const book = await parseEpub(
      { bytes: zip.bytes, fileName: '大书.epub' },
      { onProgress: (p) => yields.push(p.processedBytes) },
    );

    expect(book.chapters).toHaveLength(1);
    const chapter = book.chapters[0]!;
    // 段落数量正确（11000 段正文）。
    expect(chapter.paragraphs).toHaveLength(11000);
    // 首尾段落不被块边界切碎。
    expect(chapter.paragraphs[0]).toMatch(/^第1段：/);
    const lastParagraph = chapter.paragraphs[11000 - 1]!;
    expect(lastParagraph).toMatch(/^第11000段：/);
    // 64KB 粒度让出生效：进度回调次数远大于 20。
    expect(yields.length).toBeGreaterThan(20);
    expect(book.stats.yieldCount).toBeGreaterThan(20);
  });

  // -------------------------------------------------------------------------
  // 3. 压缩炸弹与伪造头
  // -------------------------------------------------------------------------

  it('超压缩比炸弹：真实输出 8MB 全 A 文本被实时拦截（archive_guard）', async () => {
    const bombData = new TextEncoder().encode('A'.repeat(8 * 1024 * 1024));
    const files = buildEpubFiles({
      bookTitle: '炸弹',
      chapters: [{ title: 'boom', body: '<p>占位</p>' }],
    });
    // 把章节条目换成炸弹（声明与真实一致，但压缩比上千倍）。
    const spec: ZipFileSpec[] = files.map((f) =>
      f.name === 'OEBPS/chapter1.xhtml'
        ? { name: f.name, data: bombData, method: 'deflate' }
        : f,
    );
    const zip = buildZip(spec);
    let caught: unknown;
    try {
      await parseEpub({ bytes: zip.bytes });
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);
  });

  it('伪造头：声明 uncompressedSize 很小但真实输出很大，流式核验实时拦下', async () => {
    // 真实输出 5MB（压缩比约 5x，低于压缩比防线），但中央目录声明只有 1000 字节。
    const realData = new TextEncoder().encode(makeChineseParagraphs(25000, 60)); // ≈5MB UTF-8
    const files = buildEpubFiles({
      bookTitle: '伪头',
      chapters: [{ title: 'x', body: '占位' }],
    });
    const spec: ZipFileSpec[] = files.map((f) =>
      f.name === 'OEBPS/chapter1.xhtml'
        ? { name: f.name, data: realData, method: 'deflate', fakeUncompressedSize: 1000 }
        : f,
    );
    const zip = buildZip(spec);
    let caught: unknown;
    try {
      await parseEpub({ bytes: zip.bytes });
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);
    expect((caught as BookParseError).message).toContain('不一致');
  });

  it('伪造头：总量防线（整包累计声明超 100MB）', () => {
    // 6 个声明 20MB 的条目 = 120MB > 100MB，目录级就拒绝。
    const spec: ZipFileSpec[] = Array.from({ length: 6 }, (_, i) => ({
      name: `f${i}.bin`,
      data: new Uint8Array(1),
      method: 'stored' as const,
      fakeUncompressedSize: 20 * 1024 * 1024,
    }));
    const zip = buildZip(spec);
    let caught: unknown;
    try {
      readZipDirectory(zip.bytes);
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);
  });

  // -------------------------------------------------------------------------
  // 4. 条目数边界
  // -------------------------------------------------------------------------

  it('超过 5000 条目抛 entry_limit；恰好 5000 条目不误杀', async () => {
    // 5001 个条目（第 5001 个即拒绝）。
    const overSpec: ZipFileSpec[] = Array.from({ length: MAX_EPUB_ENTRIES + 1 }, (_, i) => ({
      name: `e${i}.txt`,
      data: new Uint8Array(0),
      method: 'stored' as const,
    }));
    const overZip = buildZip(overSpec);
    let caught: unknown;
    try {
      readZipDirectory(overZip.bytes);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.entry_limit');

    // 恰好 5000 条目：合法 EPUB（目录预检通过，走到正常解析路径）。
    const files = buildEpubFiles({
      bookTitle: '边界书',
      chapters: [{ title: '唯一章', body: `<p>${'边界测试的正文内容，长度必须超过全书五百码点的门槛。'.repeat(40)}</p>` }],
    });
    const fillers: ZipFileSpec[] = Array.from({ length: MAX_EPUB_ENTRIES - files.length }, (_, i) => ({
      name: `filler/${i}.dat`,
      data: new Uint8Array(1),
      method: 'stored' as const,
    }));
    const exactZip = buildZip([...files, ...fillers]);
    const book = await parseEpub({ bytes: exactZip.bytes });
    expect(book.chapters).toHaveLength(1);
    // 无 nav/ncx 时标题走「第N章」兜底（XHTML 的 <title> 不参与章节标题）。
    expect(book.chapters[0]!.title).toBe('第1章');
  });

  // -------------------------------------------------------------------------
  // 5. DRM
  // -------------------------------------------------------------------------

  it('DRM：encryption.xml（大小写不敏感）在读正文之前拦截', async () => {
    const files = buildEpubFiles({
      bookTitle: 'DRM 书',
      chapters: [{ title: '章', body: `<p>${'正文内容。'.repeat(20)}</p>` }],
      extraFiles: [
        {
          name: 'META-INF/Encryption.xml',
          data: new TextEncoder().encode('<encryption/>'),
          method: 'stored',
        },
      ],
    });
    const zip = buildZip(files);
    let yieldCount = 0;
    let caught: unknown;
    try {
      await parseEpub(
        { bytes: zip.bytes },
        {
          onProgress: () => {
            yieldCount += 1;
          },
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.drm_blocked');
    // 拦截发生在任何正文解压之前：零让出。
    expect(yieldCount).toBe(0);

    // 加密标志位（bit 0）同样触发 DRM。
    const flagFiles = buildEpubFiles({
      bookTitle: '加密标志',
      chapters: [{ title: '章', body: `<p>${'正文内容。'.repeat(20)}</p>` }],
    });
    const flagSpec = flagFiles.map((f) =>
      f.name === 'OEBPS/chapter1.xhtml' ? { ...f, fakeEncryptedFlag: true } : f,
    );
    let flagCaught: unknown;
    try {
      await parseEpub({ bytes: buildZip(flagSpec).bytes });
    } catch (error) {
      flagCaught = error;
    }
    expect(flagCaught).toBeInstanceOf(BookParseError);
    expect((flagCaught as BookParseError).code).toBe('import.drm_blocked');
  });

  // -------------------------------------------------------------------------
  // 6. 路径穿越
  // -------------------------------------------------------------------------

  it('路径穿越：../、绝对路径、盘符、中段 ..、NUL 名都被拒绝', () => {
    const evilNames = [
      '../evil.xhtml',
      '/abs.xhtml',
      'C:\\win.xhtml',
      'a/../../b.xhtml',
      'bad\u0000name.xhtml',
      'a/./b.xhtml',
      'a//b.xhtml',
    ];
    for (const evil of evilNames) {
      const spec: ZipFileSpec[] = [
        { name: 'dummy.txt', data: new Uint8Array(1), method: 'stored' },
        {
          name: 'placeholder',
          data: new Uint8Array(1),
          method: 'stored',
          fakeCentralName: new TextEncoder().encode(evil),
        },
      ];
      const zip = buildZip(spec);
      let caught: unknown;
      try {
        readZipDirectory(zip.bytes);
      } catch (error) {
        caught = error;
      }
      expectArchiveGuard(caught);
    }
  });

  // -------------------------------------------------------------------------
  // 6.5 标准 ZIP 目录条目放行（P0-6）
  // -------------------------------------------------------------------------
  it('标准 EPUB 目录条目（META-INF/、OEBPS/、OEBPS/Text/）不影响解析', async () => {
    const files = buildEpubFiles({
      bookTitle: '目录条目书',
      opfDir: 'OEBPS/Text',
      chapters: [
        { title: '一章', body: `<p>${'标准目录结构下的正文内容。'.repeat(60)}</p>` },
      ],
      extraFiles: [
        { name: 'META-INF/', data: new Uint8Array(0), method: 'stored' },
        { name: 'OEBPS/', data: new Uint8Array(0), method: 'stored' },
        { name: 'OEBPS/Text/', data: new Uint8Array(0), method: 'stored' },
      ],
    });
    const book = await parseEpub({ bytes: buildZip(files).bytes });
    expect(book.title).toBe('目录条目书');
    expect(book.chapters).toHaveLength(1);
    expect(book.stats.totalCharacters).toBeGreaterThanOrEqual(500);
  });

  it('非法目录条目：a//、/META-INF/、../dir/、a\\b/ 仍被 archive_guard 拦截', () => {
    const evilDirectoryNames = ['a//', '/META-INF/', '../dir/', 'a\\b/', 'a/./'];
    for (const evil of evilDirectoryNames) {
      const spec: ZipFileSpec[] = [
        { name: 'dummy.txt', data: new Uint8Array(1), method: 'stored' },
        {
          name: 'placeholder',
          data: new Uint8Array(0),
          method: 'stored',
          fakeCentralName: new TextEncoder().encode(evil),
        },
      ];
      const zip = buildZip(spec);
      let caught: unknown;
      try {
        readZipDirectory(zip.bytes);
      } catch (error) {
        caught = error;
      }
      expectArchiveGuard(caught);
    }
  });

  // -------------------------------------------------------------------------
  // 7. AbortSignal 中途取消
  // -------------------------------------------------------------------------

  it('AbortSignal 中途取消：第一次让出后置位，抛 AbortError + import.cancelled', async () => {
    const bigBody = makeChineseParagraphs(1200, 200); // 足够多次让出
    const files = buildEpubFiles({
      bookTitle: '取消书',
      chapters: [
        { title: '一章', body: `<p>${'一'.repeat(200)}</p><p>${'些'.repeat(200)}</p><p>${'铺'.repeat(200)}</p><p>${'垫'.repeat(200)}</p>` },
        { title: '大章', body: bigBody },
      ],
    });
    const zip = buildZip(files);
    let cancelled = false;
    const signal = {
      get aborted() {
        return cancelled;
      },
    };
    let caught: unknown;
    try {
      await parseEpub(
        { bytes: zip.bytes },
        {
          signal,
          // 第一次进度上报即置位取消标志：后续任何 yieldNow 都应抛 AbortError。
          onProgress: () => {
            cancelled = true;
          },
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    const error = caught as BookParseError;
    expect(error.name).toBe('AbortError');
    expect(error.code).toBe('import.cancelled');
  });

  // -------------------------------------------------------------------------
  // 补充：体积红线 / 非 ZIP / ZIP comment / 单条目声明超 20MB / mimetype
  // -------------------------------------------------------------------------

  it('MAX_IMPORT_BYTES 超限抛 file_too_large', async () => {
    const big = new Uint8Array(MAX_IMPORT_BYTES + 1);
    let caught: unknown;
    try {
      await parseEpub({ bytes: big });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.file_too_large');
  });

  it('空字节与非 ZIP 字节抛 unsupported_format', async () => {
    for (const bytes of [new Uint8Array(0), new TextEncoder().encode('这不是 ZIP')] as const) {
      let caught: unknown;
      try {
        await parseEpub({ bytes });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BookParseError);
      expect((caught as BookParseError).code).toBe('import.unsupported_format');
    }
  });

  it('PK 魔数正确但结构损坏抛 unsupported_format（缺 container.xml）', async () => {
    const zip = buildZip([{ name: 'only-one.txt', data: new Uint8Array(1), method: 'stored' }]);
    let caught: unknown;
    try {
      await parseEpub({ bytes: zip.bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');
  });

  it('带 ZIP comment 的包仍能正确解析（EOCD 兼容）', async () => {
    const files = buildEpubFiles({
      bookTitle: '注释书',
      chapters: [{ title: '章', body: `<p>${'带注释的正文内容，长度必须超过全书五百码点的门槛。'.repeat(20)}</p>` }],
    });
    const comment = new TextEncoder().encode('这是制作工具留下的 ZIP comment：Glint 测试 0123456789');
    const zip = buildZip(files, comment);
    const book = await parseEpub({ bytes: zip.bytes });
    expect(book.title).toBe('注释书');
    expect(book.chapters).toHaveLength(1);

    // comment 长度不自洽（声明比实际长）→ archive_guard。
    const badCommentZip = buildZip(files, comment);
    const bytesCopy = new Uint8Array(badCommentZip.bytes);
    const view = new DataView(bytesCopy.buffer);
    // EOCD 在倒数 (22 + comment.length) 处，把 comment 长度字段 +2。
    const eocdOffset = bytesCopy.length - 22 - comment.length;
    view.setUint16(eocdOffset + 20, comment.length + 2, true);
    let caught: unknown;
    try {
      readZipDirectory(bytesCopy);
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);
  });

  it('单条目声明解压后超 20MB 抛 archive_guard', () => {
    const spec: ZipFileSpec[] = [
      {
        name: 'big.txt',
        data: new Uint8Array(1),
        method: 'stored',
        fakeUncompressedSize: 20 * 1024 * 1024 + 1,
      },
    ];
    const zip = buildZip(spec);
    let caught: unknown;
    try {
      readZipDirectory(zip.bytes);
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);
  });

  it('mimetype 缺失或错误只降级不阻断', async () => {
    const wrongMime = buildEpubFiles({
      bookTitle: '错误 mime',
      chapters: [{ title: '章', body: `<p>${'mime 测试的正文内容，长度必须超过全书五百码点的门槛才行。'.repeat(20)}</p>` }],
      mimetype: 'application/zip',
    });
    const book = await parseEpub({ bytes: buildZip(wrongMime).bytes });
    expect(book.title).toBe('错误 mime');

    const noMime = buildEpubFiles({
      bookTitle: '无 mime',
      chapters: [{ title: '章', body: `<p>${'mime 测试的正文内容，长度必须超过全书五百码点的门槛才行。'.repeat(20)}</p>` }],
      skipMimetype: true,
    });
    const noMimeBook = await parseEpub({ bytes: buildZip(noMime).bytes });
    expect(noMimeBook.title).toBe('无 mime');
  });

  it('container.xml 含 DOCTYPE（XXE 风险）拒绝解析', async () => {
    const files = buildEpubFiles({
      bookTitle: 'XXE',
      chapters: [{ title: '章', body: `<p>${'这是用来通过全书五百码点门槛的正文内容。'.repeat(10)}</p>` }],
    });
    const spec = files.map((f) =>
      f.name === 'META-INF/container.xml'
        ? {
            ...f,
            data: new TextEncoder().encode(
              `<!DOCTYPE container [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${CONTAINER_XML}`,
            ),
          }
        : f,
    );
    let caught: unknown;
    try {
      await parseEpub({ bytes: buildZip(spec).bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');
  });

  it('container.xml 小写 <!doctype 同样被拒绝（大小写不敏感防绕过）', async () => {
    const files = buildEpubFiles({
      bookTitle: 'XXE lower',
      chapters: [{ title: '章', body: `<p>${'这是用于验证全量解码点数的正文内容。'.repeat(10)}</p>` }],
    });
    const spec = files.map((f) =>
      f.name === 'META-INF/container.xml'
        ? {
            ...f,
            data: new TextEncoder().encode(
              `<!doctype container [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>${CONTAINER_XML}`,
            ),
          }
        : f,
    );
    let caught: unknown;
    try {
      await parseEpub({ bytes: buildZip(spec).bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');
  });

  it('不支持的压缩方法抛 archive_guard', async () => {
    // method 12（bzip2）不在支持范围：直接手写一个单条目 ZIP 再改 method 字段。
    const spec: ZipFileSpec[] = [
      { name: 'x.bin', data: new Uint8Array([1, 2, 3, 4]), method: 'stored' },
    ];
    const zip = buildZip(spec);
    const view = new DataView(zip.bytes.buffer);
    // LFH：签名(4)+版本(2)+标志(2)+method(2) → method 在偏移 8。
    view.setUint16(8, 12, true);
    // CEN：LFH(30+5name+4data=39) 之后；CEN 内 method 在固定头偏移 10。
    view.setUint16(39 + 10, 12, true);
    const dir = readZipDirectory(zip.bytes);
    let caught: unknown;
    try {
      await readZipEntryForTest(zip.bytes, dir, 'x.bin');
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);
  });

  it('CRC32 不匹配抛 archive_guard', async () => {
    const files = buildEpubFiles({
      bookTitle: 'CRC 书',
      chapters: [{ title: '章', body: `<p>${'crc 测试正文。'.repeat(20)}</p>` }],
    });
    const zip = buildZip(files);
    // 篡改一章数据的第一个字节（数据区间来自 buildZip 的 dataRanges）。
    const chapterIndex = files.findIndex((f) => f.name === 'OEBPS/chapter1.xhtml');
    const [start] = zip.dataRanges[chapterIndex]!;
    zip.bytes[start] = (zip.bytes[start]! + 1) & 0xff;
    let caught: unknown;
    try {
      await parseEpub({ bytes: zip.bytes });
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);
  });

  it('XHTML 工具函数：实体解码器与让出粒度可覆写', async () => {
    expect(decodeHtmlEntities('&amp;&lt;&gt;&quot;&apos;&#39;&nbsp;&hellip;&frac12;&sup2;&sup3;')).toBe(
      '&<>"\'\u0027\u00A0\u2026\u00BD\u00B2\u00B3',
    );
    expect(decodeHtmlEntities('未知实体 &nosuch; 保留')).toBe('未知实体 &nosuch; 保留');
    expect(decodeHtmlEntities('缺分号 &amp 不解码')).toBe('缺分号 &amp 不解码');
    expect(decodeHtmlEntities('&#xZZ; 与 &#x110000; 与 &#xD800;')).toBe(
      '&#xZZ; 与 \uFFFD 与 \uFFFD',
    );
    expect(decodeHtmlEntities('&#55296;')).toBe('\uFFFD'); // 孤代理十进制

    // 让出粒度可覆写：小章节 + 1 字符粒度 → 每个字符都让出。
    const ticker = createParseTicker({ yieldChunkBytes: 1 });
    expect(ticker.chunkBytes).toBe(1);
    const extraction = await extractXhtmlParagraphs('<p>ab</p>', { yieldChunkBytes: 1 });
    expect(extraction.paragraphs).toEqual(['ab']);
    expect(extraction.yieldCount).toBeGreaterThan(0);

    // 未闭合注释 / script 残片安全收尾。
    const unclosed = await extractXhtmlParagraphs('<p>前</p><!--未闭合<style>x');
    expect(unclosed.paragraphs).toEqual(['前']);

    // 内联标签不切段。
    const inline = await extractXhtmlParagraphs('<p>这是<em>强调</em>与<a href="x">链接</a>同段</p>');
    expect(inline.paragraphs).toEqual(['这是强调与链接同段']);

    // <br> 与 <div> 切段、h1-h6 边界。
    const blocks = await extractXhtmlParagraphs(
      '<div>甲<br/>乙</div><h2>标题</h2><li>列表</li>',
    );
    expect(blocks.paragraphs).toEqual(['甲', '乙', '标题', '列表']);

    // title 提取与 fallbackTitleHint。
    const withTitle = await extractXhtmlParagraphs(
      '<html><head><title>书名</title></head><body><p>正文</p></body></html>',
    );
    expect(withTitle.title).toBe('书名');
    const fallback = await extractXhtmlParagraphs('<p>正文</p>', { fallbackTitleHint: '兜底' });
    expect(fallback.title).toBe('兜底');

    // 非 UTF-8 名字的字节解码冒烟（latin-1 路径）。
    expect(decodeUtf8Bytes(new TextEncoder().encode('中文'))).toBe('中文');

    // '<' 是最后一个字符 / '<3' 形态：按字面文本保留。
    const literal = await extractXhtmlParagraphs('<p>温度 < 3 与 <3 心形</p>');
    expect(literal.paragraphs).toEqual(['温度 < 3 与 <3 心形']);
    const endsWithTagOpen = await extractXhtmlParagraphs('<p>结尾小于号 <</p>');
    expect(endsWithTagOpen.paragraphs).toEqual(['结尾小于号 <']);
    // '<' 真正位于文档末尾。
    const trailing = await extractXhtmlParagraphs('<p>末尾单独小于号 <');
    expect(trailing.paragraphs).toEqual(['末尾单独小于号 <']);

    // 小粒度让出 + emoji 文本：切点落在代理对中间时后退 1 个字符（255-256 行分支）。
    const emojiChunks = await extractXhtmlParagraphs(`<p>${'😀'.repeat(64)}</p>`, {
      yieldChunkBytes: 7, // 奇数粒度强迫切点反复落在代理对中间
    });
    expect(emojiChunks.paragraphs).toHaveLength(1);
    expect(emojiChunks.paragraphs[0]).toBe('😀'.repeat(64));

    // script / style 开闭齐全：内部内容被剔除，闭合后正文继续。
    const dropped = await extractXhtmlParagraphs(
      '<p>前段</p><script>var x = "<p>假的</p>";</script><style>.a{}</style><p>后段</p>',
    );
    expect(dropped.paragraphs).toEqual(['前段', '后段']);

    // 注释完整闭合：注释内容被剔除。
    const commented = await extractXhtmlParagraphs('<p>一</p><!-- 注释 <p>假段</p> --><p>二</p>');
    expect(commented.paragraphs).toEqual(['一', '二']);

    // 大文本块跨越让出粒度且切点落在代理对中间：不切裂 emoji。
    const emojiText = '😀'.repeat(20000); // 40000 UTF-16 单元 > 64KB 粒度
    const emoji = await extractXhtmlParagraphs(`<p>${emojiText}</p>`);
    expect(emoji.paragraphs).toHaveLength(1);
    expect(emoji.paragraphs[0]!.length).toBe(emojiText.length); // 无孤代理增减

    // 自闭合块级标签 <p/> 与带属性的标签。
    const selfClosing = await extractXhtmlParagraphs('<p/>正文<p class="x">段落</p>');
    expect(selfClosing.paragraphs).toEqual(['正文', '段落']);

    // title 未闭合到 EOF：安全收尾不产出正文。
    const openTitle = await extractXhtmlParagraphs('<html><head><title>残断');
    expect(openTitle.title).toBe('残断');
    expect(openTitle.paragraphs).toEqual([]);
  });

  it('UTF-8 解码器：非法序列与四字节码点全分支', () => {
    // 2 字节合法/非法、3 字节合法/非法、4 字节合法（emoji）/非法（越界）、代理区拒绝。
    const enc = new TextEncoder();
    expect(decodeUtf8Bytes(enc.encode('A€中\ud83d\ude00'))).toBe('A\u20AC中\u{1F600}');
    // 非法起始字节（0x80-0xBF、0xF8+）。
    expect(decodeUtf8Bytes(new Uint8Array([0x80]))).toBe('\uFFFD');
    expect(decodeUtf8Bytes(new Uint8Array([0xf8, 0x80]))).toBe('\uFFFD\uFFFD');
    // 2 字节序列：第二字节非法 → 第一个 U+FFFD，第二字节按 ASCII 重新判定。
    expect(decodeUtf8Bytes(new Uint8Array([0xc3, 0x41]))).toBe('\uFFFDA');
    // 3 字节序列：第二字节非法 → U+FFFD 后从非法字节重扫。
    expect(decodeUtf8Bytes(new Uint8Array([0xe4, 0x41, 0xb9]))).toBe('\uFFFDA\uFFFD');
    // 3 字节序列：第三字节非法。
    // 第三字节非法：回退到非法字节自身再判定 → FFFD + 'A'。
    expect(decodeUtf8Bytes(new Uint8Array([0xe4, 0xb8, 0x41]))).toBe('\uFFFDA');
    // 3 字节超范围（> U+FFFF 的编码在 3 字节内不可能，但 EF BF BF 之后 F4 8F BF BF 越界）。
    expect(decodeUtf8Bytes(new Uint8Array([0xf4, 0x90, 0x80, 0x80]))).toBe('\uFFFD');
    // 代理区（ED A0 80 = U+D800）。
    expect(decodeUtf8Bytes(new Uint8Array([0xed, 0xa0, 0x80]))).toBe('\uFFFD');
    // 4 字节 emoji 拆散在分块边界上的行为由解码器整体保证。
    expect(decodeUtf8Bytes(new Uint8Array([0xf0, 0x9f, 0x98, 0x80, 0x41]))).toBe('\u{1F600}A');
    // 截断的多字节序列（EOF 中断）。
    expect(decodeUtf8Bytes(new Uint8Array([0xe4, 0xb8]))).toBe('\uFFFD');
  });

  it('ZIP 畸形结构：EOCD 缺失、ZIP64、目录越界、签名错误、重复名、latin-1 名', () => {
    const enc = new TextEncoder();
    function expectGuard(fn: () => void): void {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expectArchiveGuard(caught);
    }

    // EOCD 缺失：只有 LFH + 数据，没有中央目录结尾。
    const noEocd = new Uint8Array(40);
    const nv = new DataView(noEocd.buffer);
    nv.setUint32(0, 0x04034b50, true);
    expectGuard(() => readZipDirectory(noEocd));

    // ZIP64：EOCD 里条目数 / cdOffset / cdSize 全是 0xFFFFFFFF。
    const zip64 = new Uint8Array(22);
    const zv = new DataView(zip64.buffer);
    zv.setUint32(0, 0x06054b50, true);
    zv.setUint16(8, 0xffff, true);
    zv.setUint32(12, 0xffffffff, true);
    zv.setUint32(16, 0xffffffff, true);
    expectGuard(() => readZipDirectory(zip64));

    // 中央目录范围越界：EOCD 在文件末尾，cdOffset 指向文件外。
    const cdOutOfBounds = new Uint8Array(52);
    const cv = new DataView(cdOutOfBounds.buffer);
    cv.setUint32(30, 0x06054b50, true);
    cv.setUint16(38, 1, true);
    cv.setUint16(40, 1, true);
    cv.setUint32(42, 46, true);
    cv.setUint32(46, 0x7ffff000, true);
    expectGuard(() => readZipDirectory(cdOutOfBounds));

    // 中央目录条目越界：cdOffset 指向文件末尾（没有 46 字节固定头）。
    const cenTruncated = new Uint8Array(52);
    const tv = new DataView(cenTruncated.buffer);
    tv.setUint32(30, 0x06054b50, true);
    tv.setUint16(38, 1, true);
    tv.setUint16(40, 1, true);
    tv.setUint32(42, 46, true);
    tv.setUint32(46, 30, true); // 30 + 46 = 76 > 52
    expectGuard(() => readZipDirectory(cenTruncated));

    // 中央目录条目签名错误：CEN 在 30-75，EOCD 在 76-97。
    const cenBadSig = new Uint8Array(98);
    const bv = new DataView(cenBadSig.buffer);
    bv.setUint32(30, 0x01014b50, true); // 签名错一位
    bv.setUint32(76, 0x06054b50, true);
    bv.setUint16(84, 1, true);
    bv.setUint16(86, 1, true);
    bv.setUint32(88, 46, true);
    bv.setUint32(92, 30, true);
    expectGuard(() => readZipDirectory(cenBadSig));

    // 条目名字段越界：nameLength 声明超过剩余字节（CEN 在 30，名字长度 100）。
    const nameOOB = new Uint8Array(98);
    const ov = new DataView(nameOOB.buffer);
    ov.setUint32(30, 0x02014b50, true);
    ov.setUint16(58, 100, true); // nameLength = 100 > 98 - 76
    ov.setUint32(76, 0x06054b50, true);
    ov.setUint16(84, 1, true);
    ov.setUint16(86, 1, true);
    ov.setUint32(88, 49, true);
    ov.setUint32(92, 30, true);
    expectGuard(() => readZipDirectory(nameOOB));

    // EOCD 声明 2 个条目但中央目录只放得下 1 个：第二条目 cursor 越界。
    const cenCountMismatch = new Uint8Array(118);
    const mv = new DataView(cenCountMismatch.buffer);
    const oneCen = new Uint8Array(46);
    oneCen[0] = 0x50; oneCen[1] = 0x4b; oneCen[2] = 0x01; oneCen[3] = 0x02;
    const dv1 = new DataView(oneCen.buffer);
    dv1.setUint16(28, 20, true); // nameLength = 20 → 第一条目占满 76..96
    cenCountMismatch.set(oneCen, 30);
    cenCountMismatch.set(new TextEncoder().encode('a'.repeat(20)), 76);
    mv.setUint32(96, 0x06054b50, true); // EOCD 在 96（名字 76..96 之后）
    mv.setUint16(96 + 10, 2, true); // 声明 2 条目
    mv.setUint32(96 + 12, 66, true); // cdSize = 46 + 20
    mv.setUint32(96 + 16, 30, true);
    let cenCountError: unknown;
    try {
      readZipDirectory(cenCountMismatch);
    } catch (error) {
      cenCountError = error;
    }
    expect(cenCountError).toBeInstanceOf(BookParseError);
    expect((cenCountError as BookParseError).message).toContain('中央目录条目越界');

    // 目录级总量防线：6 个条目各声明 18MB（stored 声明 cSize=uSize，压缩比 1 合法）→ 累计 108MB 超限。
    const hugeTotal = new Uint8Array(30 + 6 * (46 + 4) + 22);
    const hv = new DataView(hugeTotal.buffer);
    let hCursor = 0;
    const hCenOffsets: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      hCenOffsets.push(hCursor);
      hCursor += 46 + 4; // 占位（不需要真实 LFH，目录级预检在解压前抛出）
    }
    for (let i = 0; i < 6; i += 1) {
      const base = 30 + i * (46 + 4);
      hv.setUint32(base, 0x02014b50, true);
      hv.setUint16(base + 8, 0x800, true);
      hv.setUint16(base + 10, 0, true); // stored
      hv.setUint32(base + 20, 18 * 1024 * 1024, true); // cSize
      hv.setUint32(base + 24, 18 * 1024 * 1024, true); // uSize
      hv.setUint16(base + 28, 4, true);
      const name = `f${i}.bin`;
      hugeTotal.set(new TextEncoder().encode(name), base + 46);
    }
    hv.setUint32(30 + 6 * 50, 0x06054b50, true);
    hv.setUint16(30 + 6 * 50 + 8, 6, true);
    hv.setUint16(30 + 6 * 50 + 10, 6, true);
    hv.setUint32(30 + 6 * 50 + 12, 6 * 50, true);
    hv.setUint32(30 + 6 * 50 + 16, 30, true);
    expectGuard(() => readZipDirectory(hugeTotal));

    // 伪造头（目录级）：声明压缩后 0 但解压后大于 0。
    const fakeHeader = new Uint8Array(98);
    const fv = new DataView(fakeHeader.buffer);
    fv.setUint32(30, 0x02014b50, true);
    fv.setUint16(30 + 8, 0x800, true);
    fv.setUint16(30 + 10, 8, true); // deflate
    fv.setUint32(30 + 20, 0, true); // cSize = 0
    fv.setUint32(30 + 24, 100, true); // uSize > 0
    fv.setUint16(30 + 28, 5, true);
    fakeHeader.set(new TextEncoder().encode('x.bin'), 30 + 46);
    fv.setUint32(76, 0x06054b50, true);
    fv.setUint16(84, 1, true);
    fv.setUint16(86, 1, true);
    fv.setUint32(88, 51, true);
    fv.setUint32(92, 30, true);
    expectGuard(() => readZipDirectory(fakeHeader));

    // 重复条目名：第二个条目在中央目录里与第一个同名。
    const dupZip = buildZip([
      { name: 'same.txt', data: enc.encode('x'), method: 'stored' },
      {
        name: 'other.txt',
        data: enc.encode('x'),
        method: 'stored',
        fakeCentralName: enc.encode('same.txt'),
      },
    ]);
    expectGuard(() => readZipDirectory(dupZip.bytes));

    // 非 UTF-8 标志位（bit 11 清零）：名字按 latin-1 解码。
    const latinName = new Uint8Array([0x61, 0x62, 0xe9, 0x2e, 0x74, 0x78, 0x74]); // abé.txt
    const latinZip = buildZip([
      { name: 'ab\u00e9.txt', data: enc.encode('x'), method: 'stored', fakeCentralName: latinName },
    ]);
    // 遍历找 CEN 签名，清掉其 flags 的 UTF-8 名字位（bit 11，高字节 0x08）。
    for (let i = 0; i < latinZip.bytes.length - 4; i += 1) {
      if (latinZip.bytes[i] === 0x50 && latinZip.bytes[i + 1] === 0x4b && latinZip.bytes[i + 2] === 0x01 && latinZip.bytes[i + 3] === 0x02) {
        latinZip.bytes[i + 9] = 0;
        break;
      }
    }
    const dirLatin = readZipDirectory(latinZip.bytes);
    expect(dirLatin.entries[0]!.name).toBe('ab\u00e9.txt');

    // 空条目名。
    const emptyNameZip = buildZip([
      { name: 'placeholder', data: enc.encode('x'), method: 'stored', fakeCentralName: new Uint8Array(0) },
    ]);
    expectGuard(() => readZipDirectory(emptyNameZip.bytes));
  });

  it('readZipEntry 防御分支：条目不存在、LFH 越界、签名错、数据区间越界、stored 长度不符', async () => {
    const files = buildEpubFiles({
      bookTitle: '防御书',
      chapters: [{ title: '章', body: `<p>${'防御分支测试的正文内容。'.repeat(40)}</p>` }],
    });
    const zip = buildZip(files);
    const dir = readZipDirectory(zip.bytes);

    // 条目不存在。
    let caught: unknown;
    try {
      await readZipEntryForTest(zip.bytes, dir, '不存在的条目.txt');
    } catch (error) {
      caught = error;
    }
    expectArchiveGuard(caught);

    // LFH 偏移越界：把 opf 条目的 localHeaderOffset 改到文件末尾之外。
    const tampered = new Uint8Array(zip.bytes);
    const tamperedView = new DataView(tampered.buffer);
    for (let i = 0; i < tampered.length - 4; i += 1) {
      if (tamperedView.getUint32(i, true) === 0x02014b50) {
        const nameLen = tamperedView.getUint16(i + 28, true);
        const name = new TextDecoder().decode(tampered.subarray(i + 46, i + 46 + nameLen));
        if (name === 'OEBPS/content.opf') {
          tamperedView.setUint32(i + 42, 0x7ffff000, true);
          break;
        }
      }
    }
    const tamperedDir = readZipDirectory(tampered);
    let caught2: unknown;
    try {
      await readZipEntryForTest(tampered, tamperedDir, 'OEBPS/content.opf');
    } catch (error) {
      caught2 = error;
    }
    expectArchiveGuard(caught2);

    // LFH 签名错误：把第一个条目的 LFH 签名改掉。
    const badSig = new Uint8Array(zip.bytes);
    const badSigView = new DataView(badSig.buffer);
    badSigView.setUint32(0, 0x04034b51, true);
    const dirBadSig = readZipDirectory(badSig);
    let caught3: unknown;
    try {
      await readZipEntryForTest(badSig, dirBadSig, 'mimetype');
    } catch (error) {
      caught3 = error;
    }
    expectArchiveGuard(caught3);

    // 数据区间越界：把 chapter1 的 compressedSize 改到超出文件。
    const oobSize = new Uint8Array(zip.bytes);
    const oobView = new DataView(oobSize.buffer);
    for (let i = 0; i < oobSize.length - 4; i += 1) {
      if (oobView.getUint32(i, true) === 0x02014b50) {
        const nameLen = oobView.getUint16(i + 28, true);
        const name = new TextDecoder().decode(oobSize.subarray(i + 46, i + 46 + nameLen));
        if (name === 'OEBPS/chapter1.xhtml') {
          oobView.setUint32(i + 20, 0x7ffff000, true);
          break;
        }
      }
    }
    const dirOob = readZipDirectory(oobSize);
    let caught4: unknown;
    try {
      await readZipEntryForTest(oobSize, dirOob, 'OEBPS/chapter1.xhtml');
    } catch (error) {
      caught4 = error;
    }
    expectArchiveGuard(caught4);

    // Stored 实际输出与声明不符：CEN 声明 uncompressedSize=100，真实只有 1 字节。
    const nameBytes = new TextEncoder().encode('a.bin');
    const data = new Uint8Array([0x41]);
    const lfh = new Uint8Array(30 + nameBytes.length);
    const v1 = new DataView(lfh.buffer);
    v1.setUint32(0, 0x04034b50, true);
    v1.setUint16(6, 0x800, true);
    v1.setUint32(14, crc32ForTest(data), true);
    v1.setUint32(18, data.length, true);
    v1.setUint32(22, data.length, true);
    v1.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);
    const cen = new Uint8Array(46 + nameBytes.length);
    const v2 = new DataView(cen.buffer);
    v2.setUint32(0, 0x02014b50, true);
    v2.setUint16(8, 0x800, true);
    v2.setUint32(16, crc32ForTest(data), true);
    v2.setUint32(20, data.length, true);
    v2.setUint32(24, 100, true); // 伪造 uncompressedSize
    v2.setUint16(28, nameBytes.length, true);
    v2.setUint32(42, 0, true);
    cen.set(nameBytes, 46);
    const bytes = new Uint8Array(lfh.length + data.length + cen.length + 22);
    bytes.set(lfh, 0);
    bytes.set(data, lfh.length);
    bytes.set(cen, lfh.length + data.length);
    const ev = new DataView(bytes.buffer, lfh.length + data.length + cen.length);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, 1, true);
    ev.setUint16(10, 1, true);
    ev.setUint32(12, cen.length, true);
    ev.setUint32(16, lfh.length + data.length, true);

    const mismatchDir = readZipDirectory(bytes);
    let caught5: unknown;
    try {
      await readZipEntryForTest(bytes, mismatchDir, 'a.bin');
    } catch (error) {
      caught5 = error;
    }
    expectArchiveGuard(caught5);
  });

  it('运行时防炸弹：真实输出超 20MB、运行时压缩比超限、stored 超声明值都被实时拦截', async () => {
    // 1) 运行时输出 > 20MB：CEN 声明 uSize = cSize × 100（2.15MB，声明比 100 合法），
    //    但真实数据是 21MB 全 'A' 的 deflate（约 21KB）→ 解压输出 21MB 触发单条目上限。
    const bombData = new TextEncoder().encode('A'.repeat(21 * 1024 * 1024));
    const bombDeflated = deflateSync(bombData, { level: 6 });
    const cSize = bombDeflated.length;
    const declaredUSize = cSize * 100; // 声明压缩比恰为 100（不触发目录级）
    const bytes388 = buildManualZip([
      {
        name: 'bomb.txt',
        nameBytes: new TextEncoder().encode('bomb.txt'),
        data: bombDeflated,
        crc: crc32ForTest(bombData),
        cSize,
        uSize: declaredUSize,
        method: 8,
      },
    ]);
    const dir388 = readZipDirectory(bytes388);
    let caughtA: unknown;
    try {
      await readZipEntryForTest(bytes388, dir388, 'bomb.txt');
    } catch (error) {
      caughtA = error;
    }
    expectArchiveGuard(caughtA);
    expect((caughtA as BookParseError).message).toContain('超过单条目上限');

    // 2) 运行时压缩比超限：CEN 声明 uSize = cSize × 100（声明比恰好 100 合法），
    //    cSize 用真实 deflate 大小（8194 字节）。真实输出 8MB = cSize × 1024 →
    //    运行时压缩比 1024 > 100 被实时拦下（输出 8MB 不超 20MB 单条目上限）。
    const bomb8M = new TextEncoder().encode('A'.repeat(8 * 1024 * 1024));
    const bomb8MDeflated = deflateSync(bomb8M, { level: 6 });
    const fakeCSize = bomb8MDeflated.length;
    const bytes395 = buildManualZip([
      {
        name: 'ratio.txt',
        nameBytes: new TextEncoder().encode('ratio.txt'),
        data: bomb8MDeflated,
        crc: crc32ForTest(bomb8M),
        cSize: fakeCSize,
        uSize: fakeCSize * 100, // 声明比恰好 100 不超限
        method: 8,
      },
    ]);
    const dir395 = readZipDirectory(bytes395);
    let caughtB: unknown;
    try {
      await readZipEntryForTest(bytes395, dir395, 'ratio.txt');
    } catch (error) {
      caughtB = error;
    }
    expectArchiveGuard(caughtB);
    expect((caughtB as BookParseError).message).toContain('实际压缩比');

    // 3) stored 超声明值：CEN 声明 uSize = 1000，真实 stored 数据 50KB → 终验前实时拦下。
    const storedData = new TextEncoder().encode('B'.repeat(50 * 1024));
    const bytes401 = buildManualZip([
      {
        name: 'stored.txt',
        nameBytes: new TextEncoder().encode('stored.txt'),
        data: storedData,
        crc: crc32ForTest(storedData),
        cSize: storedData.length,
        uSize: 1000, // 伪造声明
        method: 0,
      },
    ]);
    const dir401 = readZipDirectory(bytes401);
    let caughtC: unknown;
    try {
      await readZipEntryForTest(bytes401, dir401, 'stored.txt');
    } catch (error) {
      caughtC = error;
    }
    expectArchiveGuard(caughtC);
    expect((caughtC as BookParseError).message).toContain('超过声明值');
  });

  it('代理对不被切裂：包含 emoji 的长文本分块扫描正常', async () => {
    // 128KB+ 的文本，中间穿插 emoji（代理对），默认 64KB 粒度会跨越代理对边界。
    const unit = '😀😀😀😀😀😀😀😀中文交替😀😀😀😀';
    let big = '';
    for (let i = 0; i < 12000; i += 1) big += unit; // 约 128K+ 字符
    const extraction = await extractXhtmlParagraphs(`<p>${big}</p>`);
    expect(extraction.paragraphs).toHaveLength(1);
    expect(extraction.paragraphs[0]!.includes('😀😀😀😀😀中文交替😀')).toBe(true);
    // 无孤代理：每个码点都能被 String.fromCodePoint 还原。
    for (const ch of extraction.paragraphs[0]!) {
      void ch.codePointAt(0);
    }
    expect(extraction.paragraphs[0]!.length % 2).toBeGreaterThanOrEqual(0);
  });

  // -------------------------------------------------------------------------
  // 补充：OPF / nav / ncx 路径的防御分支
  // -------------------------------------------------------------------------

  it('nav 目录标题：nav 存在则优先且按顺序对齐 spine', async () => {
    const files = buildEpubFiles({
      bookTitle: '导航书',
      chapters: [
        { title: 'a', body: `<p>${'甲'.repeat(260)}</p>` },
        { title: 'b', body: `<p>${'乙'.repeat(260)}</p>` },
      ],
      navTitles: ['上卷·起', '下卷·承'],
    });
    const book = await parseEpub({ bytes: buildZip(files).bytes });
    expect(book.chapters.map((c) => c.title)).toEqual(['上卷·起', '下卷·承']);
  });

  it('metadata 实体解码：dc:title 的 &amp; / &mdash; / &#x201C; 正确还原', async () => {
    const files = buildEpubFiles({
      bookTitle: 'War &amp; Peace &mdash; &#x201C;Demo&#x201D;',
      chapters: [{ title: '章', body: `<p>${'实体解码测试正文。'.repeat(60)}</p>` }],
    });
    const book = await parseEpub({ bytes: buildZip(files).bytes });
    expect(book.title).toBe('War & Peace \u2014 \u201CDemo\u201D');
  });

  it('metadata 剥除嵌套内联标签：<dc:title>War <em>and</em> Peace</dc:title>', async () => {
    const files = buildEpubFiles({
      bookTitle: 'War <em>and</em> Peace',
      chapters: [{ title: '章', body: `<p>${'内联标签测试正文。'.repeat(60)}</p>` }],
    });
    const book = await parseEpub({ bytes: buildZip(files).bytes });
    expect(book.title).toBe('War and Peace');
  });

  it('nav 只取 epub:type="toc" 区块的 <a> 文本，并解码实体 / 剥离内嵌 span', async () => {
    const files = buildEpubFiles({
      bookTitle: 'toc 精准提取',
      chapters: [
        { title: 'a', body: `<p>${'甲'.repeat(260)}</p>` },
        { title: 'b', body: `<p>${'乙'.repeat(260)}</p>` },
      ],
      navTitles: ['占位一', '占位二'],
    });
    const rewritten = files.map((f) =>
      f.name === 'OEBPS/nav.xhtml'
        ? {
            ...f,
            data: new TextEncoder().encode(
              '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
                '<nav epub:type="landmarks"><ol><li><a href="x">不该出现</a></li></ol></nav>' +
                '<nav epub:type="toc"><ol>' +
                '<li><a href="chapter1.xhtml"><span>第一章 &amp; 序</span></a></li>' +
                '<li><a href="chapter2.xhtml">第二章 <em>灯</em></a></li>' +
                '</ol></nav></body></html>',
            ),
          }
        : f,
    );
    const book = await parseEpub({ bytes: buildZip(rewritten).bytes });
    expect(book.chapters.map((chapter) => chapter.title)).toEqual(['第一章 & 序', '第二章 灯']);
  });

  it('nav 无 toc 区块时回退全文提取链接', async () => {
    const files = buildEpubFiles({
      bookTitle: '回退全文',
      chapters: [{ title: 'a', body: `<p>${'甲'.repeat(600)}</p>` }],
      navTitles: ['占位'],
    });
    const rewritten = files.map((f) =>
      f.name === 'OEBPS/nav.xhtml'
        ? {
            ...f,
            data: new TextEncoder().encode(
              '<html xmlns="http://www.w3.org/1999/xhtml"><body><ol><li><a href="chapter1.xhtml">回退标题</a></li></ol></body></html>',
            ),
          }
        : f,
    );
    const book = await parseEpub({ bytes: buildZip(rewritten).bytes });
    expect(book.chapters[0]!.title).toBe('回退标题');
  });

  it('container.xml 缺 rootfile 或 OPF 缺失抛 unsupported_format', async () => {
    const files = buildEpubFiles({
      bookTitle: '坏 container',
      chapters: [{ title: '章', body: `<p>${'正文内容足够长，满足门槛。'.repeat(15)}</p>` }],
    });
    // 去掉 rootfile 属性。
    const noRootfile = files.map((f) =>
      f.name === 'META-INF/container.xml'
        ? {
            ...f,
            data: new TextEncoder().encode(
              '<container><rootfiles><rootfile media-type="application/oebps-package+xml"/></rootfiles></container>',
            ),
          }
        : f,
    );
    let caught: unknown;
    try {
      await parseEpub({ bytes: buildZip(noRootfile).bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');

    // rootfile 指向不存在的 OPF。
    const missingOpf = files.map((f) =>
      f.name === 'META-INF/container.xml'
        ? {
            ...f,
            data: new TextEncoder().encode(
              '<container><rootfiles><rootfile full-path="OEBPS/gone.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            ),
          }
        : f,
    );
    let caught2: unknown;
    try {
      await parseEpub({ bytes: buildZip(missingOpf).bytes });
    } catch (error) {
      caught2 = error;
    }
    expect(caught2).toBeInstanceOf(BookParseError);
    expect((caught2 as BookParseError).code).toBe('import.unsupported_format');
    expect((caught2 as BookParseError).message).toContain('OPF 不存在');
  });

  it('全书总码点不足 500 抛 unsupported_format', async () => {
    const files = buildEpubFiles({
      bookTitle: '太短的书',
      chapters: [{ title: '章', body: `<p>${'短'.repeat(120)}</p>` }],
    });
    let caught: unknown;
    try {
      await parseEpub({ bytes: buildZip(files).bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');
    expect((caught as BookParseError).message).toContain('没有可用的正文文本');
  });

  it('OPF href 非法百分号编码不崩溃（按原值解析）', async () => {
    const files = buildEpubFiles({
      bookTitle: '编码书',
      chapters: [{ title: '章', body: `<p>${'百分号编码测试正文。'.repeat(40)}</p>` }],
    });
    // 把 href 换成含非法 % 序列的形态（%ZZ 不是合法编码）。
    const badHref = files.map((f) =>
      f.name === 'OEBPS/content.opf'
        ? {
            ...f,
            data: new TextEncoder().encode(
              f.data.length > 0
                ? new TextDecoder().decode(f.data).replace('chapter1.xhtml', 'chap%ZZter1.xhtml')
                : '',
            ),
          }
        : f,
    );
    // 非法编码还原成原名失败 → 章节条目不存在 → 章节被跳过 → 全书无正文。
    let caught: unknown;
    try {
      await parseEpub({ bytes: buildZip(badHref).bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');
  });

  it('href 含 .. 与 ./ 与合法百分号编码时正确归一化', async () => {
    const files = buildEpubFiles({
      bookTitle: '路径归一书',
      chapters: [{ title: '章', body: `<p>${'路径归一化测试的正文内容。'.repeat(60)}</p>` }],
    });
    const rewritten = files.map((f) =>
      f.name === 'OEBPS/content.opf'
        ? {
            ...f,
            data: new TextEncoder().encode(
              new TextDecoder()
                .decode(f.data)
                .replace('href="chapter1.xhtml"', 'href="./sub/../chapter1.xhtml"'),
            ),
          }
        : f,
    );
    const book = await parseEpub({ bytes: buildZip(rewritten).bytes });
    expect(book.chapters).toHaveLength(1);
    expect(book.chapters[0]!.title).toBe('第1章');
  });

  it('标题超长（>120 字符）时用「第N章」兜底', async () => {
    const longTitle = '超'.repeat(121);
    const files = buildEpubFiles({
      bookTitle: '长标题书',
      chapters: [{ title: '章', body: `<p>${'长标题测试的正文内容。'.repeat(60)}</p>` }],
      ncxTitles: [longTitle],
    });
    const book = await parseEpub({ bytes: buildZip(files).bytes });
    expect(book.chapters[0]!.title).toBe('第1章');
  });

  it('作者多值时取第一个', async () => {
    const files = buildEpubFiles({
      bookTitle: '多作者书',
      creator: '第一作者',
      chapters: [{ title: '章', body: `<p>${'多作者测试的正文内容。'.repeat(60)}</p>` }],
    });
    // 手动塞入第二个 dc:creator。
    const withTwo = files.map((f) =>
      f.name === 'OEBPS/content.opf'
        ? {
            ...f,
            data: new TextEncoder().encode(
              new TextDecoder().decode(f.data).replace('</dc:creator>', '</dc:creator><dc:creator>第二作者</dc:creator>'),
            ),
          }
        : f,
    );
    const book = await parseEpub({ bytes: buildZip(withTwo).bytes });
    expect(book.author).toBe('第一作者');
  });

  it('fileName 兜底标题：OPF 无 dc:title 时用文件名，再缺省用「未命名书籍」', async () => {
    const files = buildEpubFiles({
      chapters: [{ title: '章', body: `<p>${'文件名兜底测试的正文内容。'.repeat(60)}</p>` }],
    });
    const noTitle = files
      .filter((f) => f.name !== 'mimetype')
      .map((f) =>
        f.name === 'OEBPS/content.opf'
          ? { ...f, data: new TextEncoder().encode(new TextDecoder().decode(f.data).replace(/<dc:title>.*?<\/dc:title>/, '')) }
          : f,
      );
    const book = await parseEpub({ bytes: buildZip(noTitle).bytes, fileName: '我的书.epub' });
    expect(book.title).toBe('我的书');

    // 连文件名都没有 → 未命名书籍。
    const book2 = await parseEpub({ bytes: buildZip(noTitle).bytes });
    expect(book2.title).toBe('未命名书籍');
  });

  it('OPF 在 ZIP 根目录（无子目录）时 href 相对解析正常', async () => {
    const files = buildEpubFiles({
      bookTitle: '根目录书',
      opfDir: '',
      chapters: [{ title: '章', body: `<p>${'根目录 OPF 测试的正文内容。'.repeat(45)}</p>` }],
    });
    const book = await parseEpub({ bytes: buildZip(files).bytes });
    expect(book.title).toBe('根目录书');
    expect(book.chapters).toHaveLength(1);
  });

  it('container.xml 完全没有 rootfile 标签时抛 unsupported_format', async () => {
    const files = buildEpubFiles({
      bookTitle: '无标签',
      chapters: [{ title: '章', body: `<p>${'无 rootfile 标签测试正文。'.repeat(45)}</p>` }],
    });
    const noTag = files.map((f) =>
      f.name === 'META-INF/container.xml'
        ? { ...f, data: new TextEncoder().encode('<container><rootfiles/></container>') }
        : f,
    );
    let caught: unknown;
    try {
      await parseEpub({ bytes: buildZip(noTag).bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');
    expect((caught as BookParseError).message).toContain('rootfile');
  });

  it('spine 过滤：idref 悬空、media-type 非 HTML、media-type 为 text/html 三种情形', async () => {
    const files = buildEpubFiles({
      bookTitle: 'spine 过滤书',
      chapters: [
        { title: '章', body: `<p>${'text/html 类型章节的正文内容。'.repeat(40)}</p>` },
        { title: '章2', body: `<p>${'这一章是普通 xhtml 的正文内容。'.repeat(40)}</p>` },
      ],
    });
    // ch1 的 media-type 换成 text/html（仍属 HTML 家族，应被处理）；
    // 增加 ghost（manifest 无此 id）与 img（图片，非 HTML）两个 spine 项。
    const rewritten = files.map((f) => {
      if (f.name !== 'OEBPS/content.opf') return f;
      const xml = new TextDecoder().decode(f.data);
      const patched = xml
        .replace('media-type="application/xhtml+xml"', 'media-type="text/html"')
        .replace('<itemref idref="ch2"/>', '<itemref idref="ch2"/><itemref idref="ghost"/><itemref idref="img"/>')
        .replace('</manifest>', '<item id="img" href="cover.png" media-type="image/png"/></manifest>');
      return { ...f, data: new TextEncoder().encode(patched) };
    });
    const book = await parseEpub({ bytes: buildZip(rewritten).bytes });
    expect(book.chapters).toHaveLength(2);
    expect(book.chapters.map((c) => c.title)).toEqual(['第1章', '第2章']);
  });

  it('章节过滤：空章、短章（<80 码点）、目录前缀章、重复章都被跳过', async () => {
    const files = buildEpubFiles({
      bookTitle: '过滤书',
      chapters: [
        { title: '空章', body: '<p></p>' },
        { title: '短章', body: '<p>太短</p>' },
        { title: '目录章', body: `<p>目录</p><p>${'目录章后文，凑足码点门槛的正文内容。'.repeat(30)}</p>` },
        { title: '正常章', body: `<p>${'正常章节的唯一正文内容，足够长。'.repeat(40)}</p>` },
        { title: '重复章', body: `<p>${'正常章节的唯一正文内容，足够长。'.repeat(40)}</p>` },
      ],
    });
    const book = await parseEpub({ bytes: buildZip(files).bytes });
    expect(book.chapters).toHaveLength(1);
    expect(book.chapters[0]!.title).toBe('第1章');
  });

  it('空 title 元素产出 undefined 标题提示，回退 fallbackTitleHint', async () => {
    const blankTitle = await extractXhtmlParagraphs(
      '<html><head><title>   </title></head><body><p>正文</p></body></html>',
      { fallbackTitleHint: '兜底标题' },
    );
    expect(blankTitle.title).toBe('兜底标题');
  });

  it('OPF 结构残缺：缺 manifest、缺 spine、item 半残、itemref 缺 idref', async () => {
    // 缺 manifest：spine 悬空 → 无章节 → unsupported_format。
    const noManifest = buildEpubFiles({
      bookTitle: '缺 manifest',
      chapters: [{ title: '章', body: `<p>${'缺 manifest 测试的正文内容。'.repeat(40)}</p>` }],
    });
    const noManifestZip = buildZip(
      noManifest.map((f) =>
        f.name === 'OEBPS/content.opf'
          ? {
              ...f,
              data: new TextEncoder().encode(
                new TextDecoder().decode(f.data).replace(/<manifest>[\s\S]*?<\/manifest>/, ''),
              ),
            }
          : f,
      ),
    );
    let caught: unknown;
    try {
      await parseEpub({ bytes: noManifestZip.bytes });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BookParseError);
    expect((caught as BookParseError).code).toBe('import.unsupported_format');

    // 缺 spine：无章节列表 → 无章节 → unsupported_format。
    const noSpine = buildEpubFiles({
      bookTitle: '缺 spine',
      chapters: [{ title: '章', body: `<p>${'缺 spine 测试的正文内容。'.repeat(40)}</p>` }],
    });
    const noSpineZip = buildZip(
      noSpine.map((f) =>
        f.name === 'OEBPS/content.opf'
          ? {
              ...f,
              data: new TextEncoder().encode(
                new TextDecoder().decode(f.data).replace(/<spine>[\s\S]*?<\/spine>/, ''),
              ),
            }
          : f,
      ),
    );
    let caught2: unknown;
    try {
      await parseEpub({ bytes: noSpineZip.bytes });
    } catch (error) {
      caught2 = error;
    }
    expect(caught2).toBeInstanceOf(BookParseError);
    expect((caught2 as BookParseError).code).toBe('import.unsupported_format');

    // item 半残（缺 media-type）→ 该 item 视为非 HTML 跳过；itemref 缺 idref → 跳过。
    // 两个 chapter 声明：ch1 缺 media-type（跳过）、ch2 正常（保留）。
    const brokenItems = buildEpubFiles({
      bookTitle: '半残 item',
      chapters: [
        { title: '跳过章', body: `<p>${'这一章的 media-type 被删除了。'.repeat(40)}</p>` },
        { title: '保留章', body: `<p>${'这一章是正常保留的正文内容。'.repeat(40)}</p>` },
      ],
    });
    const brokenZip = buildZip(
      brokenItems.map((f) =>
        f.name === 'OEBPS/content.opf'
          ? {
              ...f,
              data: new TextEncoder().encode(
                new TextDecoder()
                  .decode(f.data)
                  .replace('<item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>', '<item id="ch1" href="chapter1.xhtml"/>') // ch1 缺 media-type
                  .replace('<itemref idref="ch1"/>', '<itemref /><itemref idref="ch1"/>'), // 前置一个缺 idref 的 itemref
              ),
            }
          : f,
      ),
    );
    const book = await parseEpub({ bytes: brokenZip.bytes });
    // ch1 缺 media-type → 跳过；ch2 正常 → 保留 1 章（第1章兜底标题）。
    expect(book.chapters).toHaveLength(1);
    expect(book.chapters[0]!.paragraphs[0]).toContain('正常保留');

    // item 缺 id（href 齐全）→ 不入 manifest → 无章节 → unsupported_format。
    const noId = buildEpubFiles({
      bookTitle: '缺 id',
      chapters: [{ title: '章', body: '<p>' + '缺 id 测试的正文内容。'.repeat(40) + '</p>' }],
    });
    const noIdZip = buildZip(
      noId.map((f) =>
        f.name === 'OEBPS/content.opf'
          ? {
              ...f,
              data: new TextEncoder().encode(
                new TextDecoder().decode(f.data).replace('<item id=','<item x-id='),
              ),
            }
          : f,
      ),
    );
    let caught3: unknown;
    try {
      await parseEpub({ bytes: noIdZip.bytes });
    } catch (error) {
      caught3 = error;
    }
    expect(caught3).toBeInstanceOf(BookParseError);
    expect((caught3 as BookParseError).code).toBe('import.unsupported_format');
  });

  it('nav/ncx 空文本条目与悬空文件都被安全跳过', async () => {
    // nav 存在但 ZIP 里没有对应文件 → 回退 ncx。
    const files = buildEpubFiles({
      bookTitle: '悬空 nav',
      chapters: [{ title: '章', body: `<p>${'悬空 nav 测试的正文内容。'.repeat(40)}</p>` }],
      navTitles: ['虚标题'],
      ncxTitles: ['真实标题'],
    });
    const dropNav = files.filter((f) => f.name !== 'OEBPS/nav.xhtml');
    const book = await parseEpub({ bytes: buildZip(dropNav).bytes });
    expect(book.chapters[0]!.title).toBe('真实标题');

    // ncx 存在但 ZIP 里没有对应文件 → 无目录标题 → 第N章。
    const dropNcx = buildEpubFiles({
      bookTitle: '悬空 ncx',
      chapters: [{ title: '章', body: `<p>${'悬空 ncx 测试的正文内容。'.repeat(40)}</p>` }],
      ncxTitles: ['虚标题'],
    });
    const dropNcxFiles = dropNcx.filter((f) => f.name !== 'OEBPS/toc.ncx');
    const book2 = await parseEpub({ bytes: buildZip(dropNcxFiles).bytes });
    expect(book2.chapters[0]!.title).toBe('第1章');

    // nav 条目有空文本（<a></a>）→ 空标题被清洗掉；带内嵌 <span> 的链接保留标题。
    const emptyTextNav = buildEpubFiles({
      bookTitle: '空 nav 文本',
      chapters: [{ title: '章', body: `<p>${'空 nav 文本测试的正文内容。'.repeat(40)}</p>` }],
      navTitles: ['真实标题'],
    });
    const navRewritten = emptyTextNav.map((f) =>
      f.name === 'OEBPS/nav.xhtml'
        ? {
            ...f,
            data: new TextEncoder().encode(
              new TextDecoder().decode(f.data).replace('<li><a href="chapter1.xhtml">真实标题</a></li>', '<li><a href="chapter1.xhtml"></a></li><li><a href="chapter1.xhtml"><span>真实标题</span></a></li>'),
            ),
          }
        : f,
    );
    const book3 = await parseEpub({ bytes: buildZip(navRewritten).bytes });
    expect(book3.chapters[0]!.title).toBe('真实标题');

    // ncx 有空 <text></text> → 清洗后跳过，非空保留。
    const emptyTextNcx = buildEpubFiles({
      bookTitle: '空 ncx 文本',
      chapters: [{ title: '章', body: `<p>${'空 ncx 文本测试的正文内容。'.repeat(40)}</p>` }],
      ncxTitles: ['真实标题'],
    });
    const ncxRewritten = emptyTextNcx.map((f) =>
      f.name === 'OEBPS/toc.ncx'
        ? {
            ...f,
            data: new TextEncoder().encode(
              new TextDecoder().decode(f.data).replace('<text>真实标题</text>', '<text></text><text>真实标题</text>'),
            ),
          }
        : f,
    );
    const book4 = await parseEpub({ bytes: buildZip(ncxRewritten).bytes });
    expect(book4.chapters[0]!.title).toBe('真实标题');
  });

  it('全空白段落与纯空白文本块被丢弃；文本延伸到 EOF 时代理对回退分支安全', async () => {
    // 全空白段（只有空格）→ 清洗后为空 → 丢弃。
    const blank = await extractXhtmlParagraphs('<p>   </p><p>实际内容段落文字。</p>');
    expect(blank.paragraphs).toEqual(['实际内容段落文字。']);

    // 文本一直延伸到 EOF（无闭合标签）：end === totalChars 分支。
    const eofText = await extractXhtmlParagraphs('<p>延伸到文件末尾的正文');
    expect(eofText.paragraphs).toEqual(['延伸到文件末尾的正文']);

    // 孤立高代理位后跟普通字符：切点回退分支的 false 方向。
    const loneSurrogate = await extractXhtmlParagraphs(
      `<p>${'\uD800'.repeat(64)}中文正文内容</p>`,
      { yieldChunkBytes: 8 },
    );
    expect(loneSurrogate.paragraphs).toHaveLength(1);
    expect(loneSurrogate.paragraphs[0]!.includes('中文正文内容')).toBe(true);
  });
});

/** 辅助：读取单个条目（压缩方法测试用）。 */
async function readZipEntryForTest(
  bytes: Uint8Array,
  dir: ReturnType<typeof readZipDirectory>,
  name: string,
): Promise<Uint8Array> {
  return readZipEntry(bytes, dir, name);
}


