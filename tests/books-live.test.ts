import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';

const live = process.env.LIVE_BOOK_PROVIDER_TESTS === '1';
const suite = live ? describe : describe.skip;
const root = join(tmpdir(), `sheep-books-live-${randomUUID()}`);
const database = join(root, 'books.sqlite');
let client: PrismaClient;
let app: ReturnType<typeof buildApp>;

suite('real public book providers', () => {
  beforeAll(async () => {
    mkdirSync(root, { recursive: true });
    execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: `file:${database.replaceAll('\\', '/')}` }, stdio: 'pipe' });
    client = new PrismaClient({ datasources: { db: { url: `file:${database.replaceAll('\\', '/')}` } } });
    process.env.ENABLE_PROJECT_GUTENBERG = 'true';
    delete process.env.BOOK_PROVIDER_URL;
    delete process.env.BOOK_PROVIDER_API_KEY;
    app = buildApp({ prismaClient: client });
  }, 120000);

  afterAll(async () => {
    await app?.close();
    await client?.$disconnect();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('discovers real candidates for communication skills and stays idempotent', async () => {
    const first = await app.inject({ method: 'POST', url: '/books/discover', payload: { direction: '沟通技巧', language: 'en', limit: 3 } });
    expect(first.statusCode).toBe(200);
    const body = first.json();
    expect(body.status).toBe('ok');
    expect(body.candidates.length).toBeGreaterThan(0);
    const candidate = body.candidates[0];
    expect(candidate.title).toBeTruthy();
    expect(candidate.editions[0].sources[0].url).toMatch(/^https:\/\/(?!localhost|127\.0\.0\.1|provider\.test)/);
    const second = await app.inject({ method: 'POST', url: '/books/discover', payload: { direction: '沟通技巧', language: 'en', limit: 3 } });
    expect(second.statusCode).toBe(200);
    expect(await client.book.count()).toBeGreaterThan(0);
    expect(await client.bookEdition.count()).toBeGreaterThan(0);
    expect(await client.bookSource.count()).toBeGreaterThan(0);
    expect(await client.book.count()).toBe((await client.book.findMany()).length);
    expect(second.body).not.toMatch(/api[_-]?key|bearer/i);
  }, 180000);

  it('resolves a real title and ISBN through Open Library', async () => {
    const title = await app.inject({ method: 'POST', url: '/books/resolve', payload: { title: 'The Great Gatsby' } });
    expect(title.statusCode).toBe(200);
    const titleBody = title.json();
    expect(titleBody.candidates.length).toBeGreaterThan(0);
    expect(titleBody.candidates[0].title).toMatch(/great gatsby/i);
    expect(titleBody.candidates[0].authors.length).toBeGreaterThan(0);
    expect(titleBody.candidates[0].editions[0].language).toBeTruthy();
    const isbn = titleBody.candidates[0].editions[0].isbn;
    expect(isbn).toBeTruthy();
    const resolved = await app.inject({ method: 'POST', url: '/books/resolve', payload: { title: 'The Great Gatsby', isbn } });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json().candidates.length).toBeGreaterThan(0);
  }, 180000);

  it('reads a public-domain Gutenberg text and verifies source metadata', async () => {
    const response = await app.inject({ method: 'POST', url: '/books/resolve', payload: { title: 'Pride and Prejudice' } });
    expect(response.statusCode).toBe(200);
    const candidate = response.json().candidates.find((book: any) => book.editions.some((edition: any) => edition.sources.some((source: any) => source.provider === 'gutenberg')));
    expect(candidate).toBeTruthy();
    const source = candidate.editions.flatMap((edition: any) => edition.sources).find((item: any) => item.provider === 'gutenberg');
    expect(source.url).toMatch(/^https:\/\//);
    expect(source.grade).toBe('A');
    expect(source.evidence[0].allowedForLearning).toBe(true);
    expect(source.chapters.length).toBeGreaterThan(0);
    expect(source.chapters.every((chapter: any) => /^Chapter\s/i.test(chapter.title) && /#offset=\d+$/.test(chapter.locator))).toBe(true);
    const stored = await client.bookSource.findFirst({ where: { provider: 'gutenberg' } });
    expect(stored?.retrievalStatus).toBe('verified');
    expect(stored?.contentHash).toMatch(/^[a-f0-9]{64}$/);
  }, 240000);
});
