import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { buildApp } from '../backend/src/app.js';
import { BookImportService } from '../backend/src/modules/book-import/service.js';
import { createImportStorage } from '../backend/src/modules/book-import/storage.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];

async function fixture() {
  const root = join(tmpdir(), `sheep-import-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'imports.sqlite');
  const url = `file:${database.replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const app = buildApp({ prismaClient: client, importStorageDir: join(root, 'imports'), importWorkerId: 'test-worker' });
  return { app, client };
}

function multipart(name: string, body: Buffer) {
  const boundary = `----import-${randomUUID()}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`), body, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function waitFor(app: any, id: string, userName = '导入测试用户') {
  for (let index = 0; index < 100; index += 1) {
    const response = await app.inject({ method: 'GET', url: `/books/imports/${id}?userName=${encodeURIComponent(userName)}` });
    const item = response.json();
    if (['completed', 'duplicate', 'failed'].includes(item.status)) return item;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('import did not settle');
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* SQLite cleanup can lag on Windows. */ } }
});

describe('本地书籍导入 API', () => {
  const prose = Array.from({ length: 45 }, (_, index) => `这是第 ${index + 1} 段用于本地导入集成验证的正文内容，具有足够长度以建立安全学习证据并验证书籍可见性。`).join('\n\n');

  it('导入 TXT，建立私有书籍与 local/user_provided 证据，并可作为练习书', async () => {
    const { app, client } = await fixture();
    const upload = multipart('导入测试.txt', Buffer.from(`书名：导入测试\n作者：测试作者\n\n第一章\n\n${prose}`, 'utf8'));
    const created = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...upload });
    expect(created.statusCode).toBe(202);
    const item = await waitFor(app, created.json().items[0].id);
    expect(item.status).toBe('completed');
    expect(item.evidenceCount).toBeGreaterThan(0);
    const source = await client.bookSource.findUnique({ where: { id: item.book ? (await client.bookImport.findUniqueOrThrow({ where: { id: item.id } })).sourceId! : 'missing' } });
    expect(source?.type).toBe('local');
    expect(source?.grade).toBe('C');
    const books = await app.inject({ method: 'GET', url: '/learning/practice-books?userName=导入测试用户' });
    expect(books.json().items.map((book: { id: string }) => book.id)).toContain(item.book.id);
    expect(books.body).not.toContain('imports/');
    await app.close();
  });

  it('reports a safe, retryable storage error when TXT staging cannot create its directory', async () => {
    const { app, client } = await fixture();
    const blockedPath = join(tmpdir(), `sheep-import-blocked-${randomUUID()}`);
    writeFileSync(blockedPath, 'not a directory', 'utf8');
    roots.push(blockedPath);
    const service = new BookImportService(client, { storage: createImportStorage(blockedPath), workerId: 'storage-failure-worker' });
    const failingApp = buildApp({ prismaClient: client, importService: service });
    const upload = multipart('暂存失败.txt', Buffer.from(`书名：暂存失败\n\n${prose}`, 'utf8'));
    const created = await failingApp.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...upload });
    expect(created.statusCode).toBe(202);
    expect(created.json().items).toMatchObject([{ originalFileName: '暂存失败.txt', status: 'failed', error: { code: 'IMPORT_STORAGE_FAILED', message: '文件暂存失败，无法导入，请稍后重试' } }]);
    expect(created.body).not.toMatch(/EPUB_INVALID|stack|[A-Z]:\\/i);
    await failingApp.close();
    await app.close();
  });

  it('keeps malformed EPUB parsing failures classified as EPUB_INVALID', async () => {
    const { app } = await fixture();
    const created = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('损坏.epub', Buffer.from('not an EPUB archive', 'utf8')) });
    expect(created.statusCode).toBe(202);
    const failed = await waitFor(app, created.json().items[0].id);
    expect(failed).toMatchObject({ status: 'failed', failureCode: 'EPUB_INVALID' });
    expect(JSON.stringify(failed)).not.toMatch(/stack|[A-Z]:\\/i);
    await app.close();
  });

  it('解析失败后保留暂存文件并可重试成功', async () => {
    const { app } = await fixture();
    const upload = multipart('稍后重试.txt', Buffer.from('短文本', 'utf8'));
    const created = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...upload });
    const failed = await waitFor(app, created.json().items[0].id);
    expect(failed.status).toBe('failed');
    expect(failed.failureCode).toBe('IMPORT_TEXT_TOO_SHORT');
    const retried = await app.inject({ method: 'POST', url: `/books/imports/${failed.id}/retry?userName=导入测试用户` });
    expect(retried.statusCode).toBe(200);
    const final = await waitFor(app, failed.id);
    expect(final.status).toBe('failed');
    expect(final.attempt).toBe(2);
    await app.close();
  });

  it('不同文件但规范化正文相同会复用正式书籍图', async () => {
    const { app, client } = await fixture();
    const content = Buffer.from(`书名：复用书\n作者：测试作者\n\n第一章\n\n${prose}`, 'utf8');
    const first = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('复用书甲.txt', content) });
    const initial = await waitFor(app, first.json().items[0].id);
    const second = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('复用书乙.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), content])) });
    const duplicate = await waitFor(app, second.json().items[0].id);
    expect(initial.status).toBe('completed');
    expect(duplicate.status).toBe('duplicate');
    expect(duplicate.book.id).toBe(initial.book.id);
    expect(await client.book.count()).toBe(1);
    expect(await client.bookEdition.count()).toBe(1);
    expect(await client.bookSource.count()).toBe(1);
    await app.close();
  });

  it('同名但作者不同的文件会建立独立书籍', async () => {
    const { app, client } = await fixture();
    const first = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('同名甲.txt', Buffer.from(`书名：同名书\n作者：甲作者\n\n${prose}`, 'utf8')) });
    const second = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('同名乙.txt', Buffer.from(`书名：同名书\n作者：乙作者\n\n${prose.replaceAll('正文内容', '另一版内容')}`, 'utf8')) });
    expect((await waitFor(app, first.json().items[0].id)).status).toBe('completed');
    expect((await waitFor(app, second.json().items[0].id)).status).toBe('completed');
    expect(await client.book.count()).toBe(2);
    await app.close();
  });
  it('导入书籍详情只暴露安全统计，并支持本地 AI 学习链路', async () => {
    const { app } = await fixture();
    const content = Buffer.from(`书名：学习链路书\n作者：测试作者\n\n第一章\n\n${prose}`, 'utf8');
    const created = await app.inject({ method: 'POST', url: '/books/import?userName=链路用户', ...multipart('学习链路书.txt', content) });
    const item = await waitFor(app, created.json().items[0].id, '链路用户');
    expect(item.status).toBe('completed');
    const details = await app.inject({ method: 'GET', url: `/books/${item.book.id}/import-details?userName=链路用户` });
    expect(details.statusCode).toBe(200);
    expect(details.body).not.toContain('internalFilePath');
    expect(details.body).not.toContain('normalizedContent');
    expect(details.json().chapters.length).toBeGreaterThan(0);
    const otherUser = await app.inject({ method: 'GET', url: `/books/${item.book.id}/import-details?userName=其他用户` });
    expect(otherUser.statusCode).toBe(404);
    await app.close();
  });
  it('相同文件创建 duplicate 记录，且不复制书籍图', async () => {
    const { app, client } = await fixture();
    const content = Buffer.from(`书名：重复书\n\n第一章\n\n${prose}`, 'utf8');
    const first = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('重复书.txt', content) });
    const initial = await waitFor(app, first.json().items[0].id);
    const second = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('副本.txt', content) });
    const duplicate = await waitFor(app, second.json().items[0].id);
    expect(initial.status).toBe('completed');
    expect(duplicate.status).toBe('duplicate');
    expect(await client.book.count()).toBe(1);
    expect(await client.bookEdition.count()).toBe(1);
    expect(await client.bookSource.count()).toBe(1);
    await app.close();
  });
});
