import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import yauzl from 'yauzl';
import { Parser } from 'htmlparser2';
import { BookImportError } from './errors.js';
import { codePointLength, normalizeEvidenceText } from '../books/evidence.js';
import type { ImportStorage } from './storage.js';
import { absolute } from './storage.js';
import { defaultImportLimits, type ImportLimits } from './options.js';

type ZipEntry = { fileName: string; compressedSize: number; uncompressedSize: number; encrypted: boolean; bytes: Buffer };
type EpubMeta = { title: string | null; authors: string[]; language: string; publisher: string | null; isbn: string | null; description: string | null; coverId: string | null; manifest: Map<string, { href: string; mediaType: string; properties: string }>; spine: string[]; navId: string | null; ncxId: string | null };
export type ParsedEpubChapter = { title: string; locator: string; paragraphs: string[] };
export type ParsedEpub = { title: string; authors: string[]; language: string; publisher: string | null; isbn: string | null; description: string | null; chapters: ParsedEpubChapter[]; normalizedContent: string; characterCount: number; warnings: string[]; excludedCount: number; cover?: { bytes: Buffer; mime: string } };

function validateEntryName(fileName: string) {
  if (!fileName || fileName.startsWith('/') || /^[A-Za-z]:/.test(fileName) || fileName.includes('\0')) throw new BookImportError('EPUB_INVALID');
  const normalized = posix.normalize(fileName.replaceAll('\\', '/'));
  if (normalized === '.' || normalized.startsWith('../') || normalized.includes('/../') || normalized !== fileName.replaceAll('\\', '/')) throw new BookImportError('EPUB_INVALID');
}

function openEntries(path: string, limits: ImportLimits): Promise<Map<string, ZipEntry>> {
  return new Promise((resolve, reject) => {
    yauzl.open(path, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (error, zip) => {
      if (error || !zip) return reject(new BookImportError('EPUB_INVALID'));
      const entries = new Map<string, ZipEntry>();
      let totalSize = 0;
      let count = 0;
      let settled = false;
      const fail = (reason: unknown) => { if (!settled) { settled = true; zip.close(); reject(reason); } };
      zip.readEntry();
      zip.on('entry', (entry) => {
        try {
          validateEntryName(entry.fileName);
          count += 1;
          if (count > limits.maxEpubEntries || entry.uncompressedSize > limits.maxEpubEntryBytes) throw new BookImportError('FILE_TOO_LARGE');
          if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > limits.maxEpubCompressionRatio) throw new BookImportError('FILE_TOO_LARGE');
          totalSize += entry.uncompressedSize;
          if (totalSize > limits.maxEpubUncompressedBytes) throw new BookImportError('FILE_TOO_LARGE');
          if ((entry.generalPurposeBitFlag & 1) !== 0) throw new BookImportError('EPUB_PROTECTED');
          if (entries.has(entry.fileName)) throw new BookImportError('EPUB_INVALID');
          zip.openReadStream(entry, (streamError, stream) => {
            if (streamError || !stream) return fail(new BookImportError('EPUB_INVALID'));
            const chunks: Buffer[] = [];
            stream.on('data', (chunk: Buffer) => chunks.push(chunk));
            stream.on('error', () => fail(new BookImportError('EPUB_INVALID')));
            stream.on('end', () => {
              entries.set(entry.fileName, { fileName: entry.fileName, compressedSize: entry.compressedSize, uncompressedSize: entry.uncompressedSize, encrypted: false, bytes: Buffer.concat(chunks) });
              zip.readEntry();
            });
          });
        } catch (entryError) { fail(entryError); }
      });
      zip.on('end', () => { if (!settled) { settled = true; resolve(entries); } });
      zip.on('error', () => fail(new BookImportError('EPUB_INVALID')));
    });
  });
}

function xmlTagValues(xml: string, tagName: string) {
  const values: string[] = [];
  const pattern = new RegExp(`<[^>]*${tagName}[^>]*>([\\s\\S]*?)<\\/[^>]*${tagName}\\s*>`, 'gi');
  for (const match of xml.matchAll(pattern)) values.push(match[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim());
  return values;
}

function attr(tag: string, name: string) {
  return new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag)?.[1] ?? null;
}

function parseContainer(xml: string) {
  if (/<\!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) throw new BookImportError('EPUB_INVALID');
  const match = /<rootfile\b[^>]*full-path=["']([^"']+)["'][^>]*\/?\s*>/i.exec(xml);
  if (!match) throw new BookImportError('EPUB_INVALID');
  return posix.normalize(match[1]);
}

function parseOpf(xml: string, opfPath: string): EpubMeta {
  if (/<\!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) throw new BookImportError('EPUB_INVALID');
  const metadataXml = /<metadata\b[^>]*>([\s\S]*?)<\/metadata>/i.exec(xml)?.[1] ?? '';
  const title = xmlTagValues(metadataXml, 'dc:title')[0] ?? xmlTagValues(metadataXml, 'title')[0] ?? null;
  const authors = [...new Set([...xmlTagValues(metadataXml, 'dc:creator'), ...xmlTagValues(metadataXml, 'creator')].filter(Boolean))];
  const language = xmlTagValues(metadataXml, 'dc:language')[0] ?? xmlTagValues(metadataXml, 'language')[0] ?? 'zh-CN';
  const publisher = xmlTagValues(metadataXml, 'dc:publisher')[0] ?? xmlTagValues(metadataXml, 'publisher')[0] ?? null;
  const description = xmlTagValues(metadataXml, 'dc:description')[0] ?? xmlTagValues(metadataXml, 'description')[0] ?? null;
  const identifiers = [...xmlTagValues(metadataXml, 'dc:identifier'), ...xmlTagValues(metadataXml, 'identifier')];
  const isbn = identifiers.find((value) => /isbn/i.test(value) || /^(97[89])?\d{9}[\dX]$/i.test(value.replace(/[- ]/g, ''))) ?? null;
  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  for (const match of xml.matchAll(/<item\b[^>]*>/gi)) {
    const id = attr(match[0], 'id');
    const href = attr(match[0], 'href');
    if (id && href) manifest.set(id, { href: posix.normalize(posix.join(posix.dirname(opfPath), decodeURIComponent(href))), mediaType: attr(match[0], 'media-type') ?? '', properties: attr(match[0], 'properties') ?? '' });
  }
  const spine = [...xml.matchAll(/<itemref\b[^>]*idref=["']([^"']+)["'][^>]*>/gi)].map((match) => match[1]);
  const coverId = [...xml.matchAll(/<meta\b[^>]*name=["']cover["'][^>]*content=["']([^"']+)["'][^>]*>/gi)][0]?.[1] ?? null;
  const spineTag = /<spine\b[^>]*>/i.exec(xml)?.[0] ?? '';
  return { title, authors, language, publisher, isbn, description, coverId, manifest, spine, navId: [...manifest.entries()].find(([, item]) => item.properties.split(/\s+/).includes('nav'))?.[0] ?? null, ncxId: attr(spineTag, 'toc') };
}

function decodeXml(value: string) { return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"); }

function htmlText(html: string) {
  const chunks: string[] = [];
  let ignoredDepth = 0;
  const parser = new Parser({
    ontext(text) { if (!ignoredDepth && text.trim()) chunks.push(text.replace(/\s+/g, ' ')); },
    onopentag(name) {
      if (/^(script|style|iframe|form|object|embed|svg|noscript)$/i.test(name)) ignoredDepth += 1;
      if (!ignoredDepth && /^(p|div|br|li|blockquote|h[1-6])$/i.test(name)) chunks.push('\n');
    },
    onclosetag(name) { if (/^(script|style|iframe|form|object|embed|svg|noscript)$/i.test(name) && ignoredDepth) ignoredDepth -= 1; },
  }, { decodeEntities: true, lowerCaseTags: true });
  parser.write(html);
  parser.end();
  return normalizeEvidenceText(chunks.join(''));
}

function navTitles(html: string) {
  return [...html.matchAll(/<(?:a|span)\b[^>]*>([\s\S]*?)<\/(?:a|span)>/gi)].map((match) => normalizeEvidenceText(match[1].replace(/<[^>]+>/g, ''))).filter((value) => value.length > 0 && value.length < 120);
}

function entryFor(meta: EpubMeta, id: string | null) { return id ? meta.manifest.get(id) : undefined; }

function validCover(bytes: Buffer, mime: string) {
  if (/^image\/png$/i.test(mime)) return bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (/^image\/jpe?g$/i.test(mime)) return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (/^image\/gif$/i.test(mime)) return bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a';
  if (/^image\/webp$/i.test(mime)) return bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  return false;
}

export async function parseEpub(storage: ImportStorage, relativePath: string, fileName: string, limits: ImportLimits = defaultImportLimits): Promise<ParsedEpub> {
  const path = absolute(storage, relativePath);
  const bytes = await readFile(path);
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new BookImportError('EPUB_INVALID');
  const entries = await openEntries(path, limits);
  const warnings: string[] = [];
  const mimetype = entries.get('mimetype');
  if (!mimetype || mimetype.bytes.toString('utf8') !== 'application/epub+zip') warnings.push('EPUB mimetype 打包不规范，但正文结构完整，已继续导入');
  if (entries.has('META-INF/encryption.xml')) throw new BookImportError('EPUB_PROTECTED');
  const container = entries.get('META-INF/container.xml');
  if (!container) throw new BookImportError('EPUB_INVALID');
  const opfPath = parseContainer(container.bytes.toString('utf8'));
  const opf = entries.get(opfPath);
  if (!opf) throw new BookImportError('EPUB_INVALID');
  const meta = parseOpf(opf.bytes.toString('utf8'), opfPath);
  if (!meta.spine.length) throw new BookImportError('EPUB_NO_USABLE_TEXT');
  const nav = entryFor(meta, meta.navId);
  const navTitlesList = nav ? navTitles((entries.get(nav.href)?.bytes ?? Buffer.alloc(0)).toString('utf8')) : [];
  const chapters: ParsedEpubChapter[] = [];
  const seenHashes = new Set<string>();
  let excludedCount = 0;
  for (let index = 0; index < meta.spine.length; index += 1) {
    const item = meta.manifest.get(meta.spine[index]);
    if (!item || !/xhtml|html/i.test(item.mediaType)) continue;
    const entry = entries.get(item.href);
    if (!entry) continue;
    const text = htmlText(entry.bytes.toString('utf8'));
    if (!text || codePointLength(text) < 80 || /^(?:目录|contents|版权|copyright|广告|advertisement|download)/i.test(text)) { excludedCount += 1; continue; }
    const hash = text.slice(0, 2000);
    if (seenHashes.has(hash)) { excludedCount += 1; continue; }
    seenHashes.add(hash);
    const paragraphs = text.split(/\n+/).map((line) => normalizeEvidenceText(line)).filter((line) => codePointLength(line) > 0);
    const title = navTitlesList[index] ?? `第${chapters.length + 1}章`;
    chapters.push({ title, locator: `epub:spine:${index + 1}:${item.href}`, paragraphs });
  }
  const normalizedContent = normalizeEvidenceText(chapters.map((chapter) => chapter.paragraphs.join('\n')).join('\n'));
  if (codePointLength(normalizedContent) < 500) throw new BookImportError('EPUB_NO_USABLE_TEXT');
  let cover: ParsedEpub['cover'];
  const coverItem = entryFor(meta, meta.coverId) ?? [...meta.manifest.values()].find((item) => item.properties.includes('cover-image'));
  if (coverItem) {
    const coverEntry = entries.get(coverItem.href);
    if (coverEntry && coverEntry.uncompressedSize <= limits.maxCoverBytes) {
      const coverBytes = coverEntry.bytes;
      const mime = coverItem.mediaType;
      if (validCover(coverBytes, mime)) cover = { bytes: coverBytes, mime };
    }
  }
  return { title: meta.title?.trim() || fileName.replace(/\.epub$/i, '') || '未命名书籍', authors: meta.authors.length ? meta.authors : ['未知作者'], language: meta.language, publisher: meta.publisher, isbn: meta.isbn, description: meta.description, chapters, normalizedContent, characterCount: codePointLength(normalizedContent), warnings, excludedCount, cover };
}
