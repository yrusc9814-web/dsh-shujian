import { createServer, type Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { HttpBookProvider } from '../backend/src/modules/books/provider.js';

const roots: string[] = [];
const servers: Server[] = [];
const clients: PrismaClient[] = [];

async function fixture() {
  const root = join(tmpdir(), `sheep-books-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'books.sqlite');
  const url = `file:${database.replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body || '{}');
      const source = payload.mode === 'blocked' ? {
        type: 'retail_description', url: 'https://provider.test/blocked', provider: 'fake', licenseStatus: 'licensed', accessStatus: 'available', claimedCompleteness: 'full', chapters: [], evidence: [{ kind: 'description', locator: 'summary', contentHash: null, provenance: 'retail page' }],
      } : {
        type: 'legal_preview', url: 'https://provider.test/preview', provider: 'fake', licenseStatus: 'official', accessStatus: 'available', claimedCompleteness: 'partial', chapters: [{ number: 1, title: '第一章', locator: 'chapter-1', availability: 'partial' }], evidence: [{ kind: 'preview_text', locator: 'chapter-1', contentHash: 'hash-1', provenance: 'official preview' }],
      };
      const result = [{ title: '测试来源书', authors: ['测试作者'], language: 'zh-CN', editions: [{ isbn: '9780000000000', language: 'zh-CN', publisher: '测试出版社', publicationYear: 2026, format: 'ebook', sources: [source] }] }];
      response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ books: result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake server failed');
  const provider = new HttpBookProvider(`http://127.0.0.1:${address.port}`, 'test-secret');
  return { client, provider };
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may release SQLite locks shortly after disconnect. */ }
  }
});

describe('books discovery and source verification', () => {
  it('discovers through real HTTP, persists idempotently, and grades legal preview B', async () => {
    const { client, provider } = await fixture();
    const app = buildApp({ prismaClient: client, bookProvider: provider });
    const first = await app.inject({ method: 'POST', url: '/books/discover', payload: { direction: '沟通技巧' } });
    expect(first.statusCode).toBe(200);
    expect(first.json().candidates[0].editions[0].sources[0].grade).toBe('B');
    const second = await app.inject({ method: 'POST', url: '/books/discover', payload: { direction: '沟通技巧' } });
    expect(second.statusCode).toBe(200);
    expect(await client.book.count()).toBe(1);
    expect(await client.bookSource.count()).toBe(1);
    expect(second.body).not.toContain('test-secret');
    await app.close(); await client.$disconnect();
  });

  it('downgrades blocked source types to C and exposes unknown id as 404', async () => {
    const { client, provider } = await fixture();
    const blockedProvider = { discover: async () => [{ title: '被阻止来源书', authors: ['测试作者'], language: 'zh-CN', editions: [{ isbn: '9780000000001', language: 'zh-CN', publisher: '测试出版社', publicationYear: 2026, format: 'ebook', sources: [{ type: 'retail_description', url: 'https://provider.test/blocked', provider: 'fake', licenseStatus: 'licensed', accessStatus: 'available', claimedCompleteness: 'full', chapters: [], evidence: [{ kind: 'description', locator: 'summary', contentHash: null, provenance: 'retail page' }] }] }] }], resolve: async () => [] };
    const app = buildApp({ prismaClient: client, bookProvider: blockedProvider as any });
    const response = await app.inject({ method: 'POST', url: '/books/discover', payload: { direction: '沟通技巧' } });
    expect(response.json().candidates[0].editions[0].sources[0].grade).toBe('C');
    expect(response.json().candidates[0].editions[0].sources[0].evidence[0].allowedForLearning).toBe(false);
    const missing = await app.inject({ method: 'GET', url: `/books/${randomUUID()}/sources` });
    expect(missing.statusCode).toBe(404);
    await app.close(); await client.$disconnect();
  });

  it('resolves an ISBN through the provider and persists it idempotently', async () => {
    const { client } = await fixture();
    const calls: string[] = [];
    const resolvedProvider = {
      discover: async () => [],
      resolve: async (input: { isbn?: string }) => {
        calls.push(input.isbn ?? '');
        return [{ title: '指定解析书', authors: ['解析作者'], language: 'zh-CN', editions: [{ isbn: input.isbn ?? null, language: 'zh-CN', publisher: '解析出版社', publicationYear: 2025, format: 'paperback', sources: [{ type: 'excerpt', url: 'https://provider.test/excerpt', provider: 'fake', licenseStatus: 'authorized', accessStatus: 'available', claimedCompleteness: 'partial', chapters: [{ number: 1, title: '第一章', locator: 'chapter-1', availability: 'partial' }], evidence: [{ kind: 'excerpt_text', locator: 'chapter-1', contentHash: 'hash-resolve', provenance: 'authorized excerpt' }] }] }] }];
      },
    };
    const app = buildApp({ prismaClient: client, bookProvider: resolvedProvider });
    const first = await app.inject({ method: 'POST', url: '/books/resolve', payload: { title: '指定解析书', isbn: '9780000000002' } });
    expect(first.statusCode).toBe(200);
    expect(first.json().candidates[0].editions[0].isbn).toBe('9780000000002');
    expect(first.json().candidates[0].editions[0].sources[0].grade).toBe('B');
    const second = await app.inject({ method: 'POST', url: '/books/resolve', payload: { title: '指定解析书', isbn: '9780000000002' } });
    expect(second.statusCode).toBe(200);
    expect(calls).toEqual(['9780000000002', '9780000000002']);
    expect(await client.book.count()).toBe(1);
    expect(await client.bookEdition.count()).toBe(1);
    expect(await client.bookSource.count()).toBe(1);
    await app.close(); await client.$disconnect();
  });
});
