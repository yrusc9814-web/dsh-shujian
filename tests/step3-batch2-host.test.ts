import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createShujianHost } from '../plugin/src/host.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];

async function opened() {
  const root = join(tmpdir(), `shujian-batch2-${randomUUID()}`);
  const profile = join(root, 'data', 'shujian');
  mkdirSync(profile, { recursive: true });
  roots.push(root);
  const database = join(profile, 'shujian.sqlite');
  const url = `file:${database.replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  clients.push(prisma);
  const owner = await prisma.user.create({ data: { externalKey: 'dsh-profile:owner', displayName: '书见' } });
  const uiDir = join(root, 'ui');
  mkdirSync(uiDir, { recursive: true });
  writeFileSync(join(uiDir, 'index.html'), '<head><title>书见</title></head><body>书架</body>');
  return { root, profile, prisma, owner, uiDir };
}

function prose(label: string) {
  return Array.from({ length: 45 }, (_, index) => `${label} 第 ${index + 1} 段用于 Host 导入验证的正文内容，具有足够长度以建立本地学习证据。`).join('\n\n');
}

function uploadRequest(name: string, body: Buffer, signal?: AbortSignal) {
  const boundary = `----host-${randomUUID()}`;
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`),
    body,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return new Request('http://127.0.0.1/api/shujian/imports/upload', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: Readable.toWeb(Readable.from(payload)) as ReadableStream,
    signal,
    duplex: 'half',
  } as RequestInit);
}

async function call(host: ReturnType<typeof createShujianHost>, path: string, body?: unknown) {
  const route = host.routes.find((item) => item.path === path);
  if (!route) throw new Error(`missing route ${path}`);
  const response = await route.fetch(new Request(`http://127.0.0.1${path}`, body === undefined ? { method: 'GET' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return { status: response.status, json: await response.json().catch(() => null) };
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Step 3 batch 2 host', () => {
  it('imports TXT for the profile owner, serves evidence, and rejects another owner', async () => {
    const database = await opened();
    const other = await database.prisma.user.create({ data: { externalKey: 'local:user:other', displayName: '其他人' } });
    const host = createShujianHost({ prisma: database.prisma, paths: { root: database.profile }, owner: database.owner }, { uiDir: database.uiDir });
    const upload = host.routes.find((route) => route.path === '/api/shujian/imports/upload')!;
    const response = await upload.fetch(uploadRequest('主人的书.txt', Buffer.from(`书名：主人的书\n作者：主人\n\n${prose('主人')}`, 'utf8')));
    expect(response.status).toBe(202);
    const created = await response.json() as { items: Array<{ id: string; status: string }> };
    const settled = await waitImport(host, created.items[0].id);
    expect(settled.status).toBe('completed');

    const shelf = await call(host, '/api/shujian/books/list', {});
    expect(shelf.json.items.map((book: { title: string }) => book.title)).toEqual(['主人的书']);
    const evidence = await call(host, '/api/shujian/books/evidence', { bookId: settled.book.id });
    expect(evidence.status).toBe(200);
    expect(evidence.json.items.length).toBeGreaterThan(0);
    const text = await call(host, '/api/shujian/evidence/get', { id: evidence.json.items[0].id });
    expect(text.json.content).toContain('主人');

    await database.prisma.book.create({ data: { userId: other.id, title: '别人的书', normalizedTitle: '别人的书', authors: '[]', language: 'zh-CN' } });
    const foreignBooks = await database.prisma.book.findMany({ where: { userId: other.id }, select: { id: true } });
    const denied = await call(host, '/api/shujian/books/details', { bookId: foreignBooks[0].id, userId: database.owner.id, userName: '其他人' });
    expect(denied.status).toBe(404);

    const page = host.routes.find((route) => route.path === '/api/shujian/ui/index.html')!;
    const html = await (await page.fetch(new Request('http://127.0.0.1/api/shujian/ui/index.html'))).text();
    expect(html).toContain('__SHUJIAN_HOST__=true');
    expect(html).toContain(database.owner.id);
    await host.drain();
  });

  it('does not queue an aborted upload and drains before the database can close', async () => {
    const database = await opened();
    const host = createShujianHost({ prisma: database.prisma, paths: { root: database.profile }, owner: database.owner }, { uiDir: database.uiDir });
    const upload = host.routes.find((route) => route.path === '/api/shujian/imports/upload')!;
    const controller = new AbortController();
    const pending = upload.fetch(uploadRequest('中断.txt', Buffer.from('书名：中断\n作者：甲\n\n短文', 'utf8'), controller.signal));
    controller.abort();
    const response = await pending;
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await database.prisma.bookImport.count()).toBe(0);
    const drained = await host.drain();
    expect(drained.failed).toBe(0);
    await expect(upload.fetch(uploadRequest('再次.txt', Buffer.from('x', 'utf8')))).resolves.toMatchObject({ status: 409 });
    expect(readFileSync(join(database.uiDir, 'index.html'), 'utf8')).toContain('书架');
  });
});

async function waitImport(host: ReturnType<typeof createShujianHost>, id: string) {
  for (let index = 0; index < 100; index += 1) {
    const item = await call(host, '/api/shujian/imports/get', { id });
    if (['completed', 'duplicate', 'failed'].includes(item.json?.status)) return item.json;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('import did not settle');
}
