import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { copySchemaTemplateTo } from './schema-template.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];

const paragraph = (character: string, count: number) => `${character.repeat(count - 1)}。`;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function fixture() {
  const root = join(tmpdir(), `sheep-evidence-${randomUUID()}`);
  mkdirSync(root, { recursive: true }); roots.push(root);
  const database = join(root, 'evidence.sqlite');
  copySchemaTemplateTo(database);
  const url = `file:${database.replaceAll('\\', '/')}`;
  const client = new PrismaClient({ datasources: { db: { url } } }); clients.push(client);
  const book = await client.book.create({ data: { title: '测试正文书', normalizedTitle: '测试正文书', authors: '[]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'full_text', url: `https://fixture.test/${book.id}`, provider: 'fixture', licenseStatus: 'public_domain', accessStatus: 'available', grade: 'A', retrievalStatus: 'verified' } });
  const first = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  const second = await client.bookChapter.create({ data: { editionId: edition.id, number: 2, title: '第二章', availability: 'full' } });
  return { client, app: buildApp({ prismaClient: client }), book, edition, source, first, second };
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* SQLite release can lag on Windows. */ } }
});

describe('book evidence library', () => {
  it('builds, hashes, persists, deduplicates, and retrieves chapter evidence', async () => {
    const { client, app, book, edition, source, first, second } = await fixture();
    const body = {
      sourceId: source.id, fetchedAt: '2026-07-30T10:15:00.000Z', provenance: 'fixture-only acquired text',
      chapters: [
        { chapterId: first.id, paragraphs: [{ sequence: 1, locator: 'c1-p1', content: paragraph('甲', 550) }, { sequence: 2, locator: 'c1-p2', content: paragraph('乙', 550) }] },
        { chapterId: second.id, paragraphs: [{ sequence: 1, locator: 'c2-p1', content: paragraph('丙', 700) }] },
      ],
    };
    const firstBuild = await app.inject({ method: 'POST', url: `/books/${book.id}/build-evidence`, payload: body });
    expect(firstBuild.statusCode).toBe(200);
    const built = firstBuild.json();
    expect(built.chunkCount).toBe(2);
    expect(built.createdChunkCount).toBe(2);
    expect(built.evidence.every((item: any) => item.characterCount >= 500 && item.characterCount <= 1200)).toBe(true);
    expect(await client.bookEvidenceChunk.count({ where: { kind: 'text_chunk', isActive: true } })).toBe(2);
    const detail = await app.inject({ method: 'GET', url: `/evidence/${built.evidence[0].id}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().contentHash).toBe(sha256(detail.json().content));
    expect(detail.json().book.id).toBe(book.id);
    expect(detail.json().edition.id).toBe(edition.id);
    const reverse = await app.inject({ method: 'GET', url: `/books/${book.id}/evidence?chapterId=${first.id}` });
    expect(reverse.statusCode).toBe(200);
    expect(reverse.json().items).toHaveLength(1);
    const repeated = await app.inject({ method: 'POST', url: `/books/${book.id}/build-evidence`, payload: body });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().createdChunkCount).toBe(0);
    expect(repeated.json().reusedChunkCount).toBe(2);
    expect(await client.bookEvidenceChunk.count({ where: { kind: 'text_chunk' } })).toBe(2);
    await app.close();
  });

  it('reports short chapters and prevents orphan knowledge points', async () => {
    const { client, app, book, source, first, second } = await fixture();
    const body = { sourceId: source.id, fetchedAt: '2026-07-30T10:15:00.000Z', provenance: 'fixture-only acquired text', chapters: [
      { chapterId: first.id, paragraphs: [{ sequence: 1, content: paragraph('短', 200) }] },
      { chapterId: second.id, paragraphs: [{ sequence: 1, content: paragraph('长', 700) }] },
    ] };
    const response = await app.inject({ method: 'POST', url: `/books/${book.id}/build-evidence`, payload: body });
    expect(response.statusCode).toBe(200);
    expect(response.json().shortChapters).toEqual([{ id: first.id, title: '第一章' }]);
    const evidenceId = response.json().evidence[0].id;
    await expect(client.knowledgePoint.create({ data: { bookId: book.id, evidenceId, title: '绑定知识点', content: '仅作外键测试' } })).resolves.toBeDefined();
    await expect(client.knowledgePoint.create({ data: { bookId: book.id, evidenceId: randomUUID(), title: '孤儿知识点', content: '无证据' } })).rejects.toThrow();
    const onlyShort = await app.inject({ method: 'POST', url: `/books/${book.id}/build-evidence`, payload: { ...body, chapters: [body.chapters[0]] } });
    expect(onlyShort.statusCode).toBe(422);
    await app.close();
  });

  it('rejects cross-book sources and invalid paragraph sequences without writes', async () => {
    const { client, app, book, source, first } = await fixture();
    const other = await client.book.create({ data: { title: '另一册书', normalizedTitle: '另一册书', authors: '[]', language: 'zh-CN' } });
    const crossBook = await app.inject({ method: 'POST', url: `/books/${other.id}/build-evidence`, payload: { sourceId: source.id, fetchedAt: '2026-07-30T10:15:00.000Z', provenance: 'fixture', chapters: [{ chapterId: first.id, paragraphs: [{ sequence: 1, content: paragraph('甲', 600) }] }] } });
    expect(crossBook.statusCode).toBe(409);
    const invalid = await app.inject({ method: 'POST', url: `/books/${book.id}/build-evidence`, payload: { sourceId: source.id, fetchedAt: '2026-07-30T10:15:00.000Z', provenance: 'fixture', chapters: [{ chapterId: first.id, paragraphs: [{ sequence: 2, content: paragraph('甲', 600) }] }] } });
    expect(invalid.statusCode).toBe(400);
    expect(await client.bookEvidenceChunk.count({ where: { kind: 'text_chunk' } })).toBe(0);
    await app.close();
  });
});
