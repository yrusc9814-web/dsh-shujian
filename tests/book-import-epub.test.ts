import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yazl from 'yazl';
import { createImportStorage, ensureImportStorage } from '../backend/src/modules/book-import/storage.js';
import { parseEpub } from '../backend/src/modules/book-import/epub.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function fixture(files: Record<string, string | Buffer>) {
  const root = await mkdtemp(join(tmpdir(), 'book-import-epub-'));
  directories.push(root);
  const storage = createImportStorage(root);
  await ensureImportStorage(storage);
  const target = join(storage.originalsDir, 'fixture.epub');
  const zip = new yazl.ZipFile();
  for (const [path, value] of Object.entries(files)) zip.addBuffer(Buffer.isBuffer(value) ? value : Buffer.from(value), path);
  zip.end();
  const output = (await import('node:fs')).createWriteStream(target);
  await new Promise<void>((resolve, reject) => { zip.outputStream.pipe(output).on('close', resolve).on('error', reject); });
  return { storage, path: 'originals/fixture.epub' };
}

const prose = Array.from({ length: 30 }, (_, index) => `<p>这是 EPUB 第 ${index + 1} 段完整正文，用于验证本地安全解析、章节顺序与证据构建过程。</p>`).join('');
const validFiles = {
  mimetype: 'application/epub+zip',
  'META-INF/container.xml': '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
  'OPS/book.opf': '<?xml version="1.0"?><package><metadata><dc:title>本地 EPUB</dc:title><dc:creator>测试作者</dc:creator><dc:language>zh-CN</dc:language></metadata><manifest><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="two"/><itemref idref="one"/></spine></package>',
  'OPS/one.xhtml': `<html><body><h1>第一章</h1>${prose}</body></html>`,
  'OPS/two.xhtml': `<html><body><script>throw new Error()</script><h1>第二章</h1>${prose}</body></html>`,
};

describe('本地 EPUB 解析', () => {
  it('严格按 OPF spine 解析正文而不执行脚本', async () => {
    const item = await fixture(validFiles);
    const parsed = await parseEpub(item.storage, item.path, '本地 EPUB.epub');
    expect(parsed.title).toBe('本地 EPUB');
    expect(parsed.authors).toEqual(['测试作者']);
    expect(parsed.chapters).toHaveLength(2);
    expect(parsed.chapters[0].locator).toContain('two.xhtml');
    expect(parsed.normalizedContent).not.toContain('throw new Error');
    expect(parsed.characterCount).toBeGreaterThan(500);
  });

  it('拒绝 ZIP 文件损坏', async () => {
    const root = await mkdtemp(join(tmpdir(), 'book-import-epub-'));
    directories.push(root);
    const storage = createImportStorage(root);
    await ensureImportStorage(storage);
    await writeFile(join(storage.originalsDir, 'broken.epub'), Buffer.from('not a zip'));
    await expect(parseEpub(storage, 'originals/broken.epub', '危险.epub')).rejects.toThrow('EPUB 文件结构损坏');
  });

  it('检测 encryption.xml 并返回受保护错误', async () => {
    const item = await fixture({ ...validFiles, 'META-INF/encryption.xml': '<encryption/>' });
    await expect(parseEpub(item.storage, item.path, '受保护.epub')).rejects.toThrow('此 EPUB 受到保护');
  });
});
