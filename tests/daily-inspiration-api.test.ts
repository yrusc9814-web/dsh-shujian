import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import type { LearningAiInspirationGenerator } from '../backend/src/modules/learning/service.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { copySchemaTemplateTo } from './schema-template.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];
const ai = { url: 'https://unused.fixture.test/v1/chat/completions', model: 'fixture', apiKey: 'not-stored' };

async function fixture(generator: LearningAiInspirationGenerator) {
  const root = join(tmpdir(), `sheep-inspiration-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'inspiration.sqlite');
  copySchemaTemplateTo(database);
  const url = `file:${database.replaceAll('\\', '/')}`;
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const credentials = new CredentialStore(join(root, 'ai-config.json'));
  await credentials.save({ enabled: true, apiUrl: ai.url, model: ai.model, apiKey: 'fixture-key' });
  const book = await client.book.create({ data: { title: '本地灵感书', normalizedTitle: '本地灵感书', authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'full_text', url: 'https://fixture.test/inspiration', provider: 'fixture', licenseStatus: 'public_domain', accessStatus: 'available', grade: 'A', retrievalStatus: 'verified' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  const makeEvidence = (text: string) => client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: text, contentHash: 'f'.repeat(64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: text.length } });
  const first = await makeEvidence('第一条本地证据，说明持续行动会让复杂任务逐步变得清晰。');
  const second = await makeEvidence('第二条本地证据，说明复盘可以帮助我们发现下一步最小行动。');
  return { client, app: buildApp({ prismaClient: client, credentialStore: credentials, learningAiInspirationGenerator: generator }), book, edition, chapter, first, second };
}

function generated(evidence: { id: string; contentHash: string; chapterId: string }, text: string, language = 'zh-CN') {
  return { evidenceId: evidence.id, evidenceHash: evidence.contentHash, bookId: '', editionId: '', chapterId: evidence.chapterId, sourceLanguage: language, originalText: text, translation: null, plainExplanation: '把书中的意思换成更容易理解的说法。', realWorldApplication: '在今天的工作中选择一个小行动并实际完成。', reflectionQuestion: '我今天可以从哪里开始这个行动？' };
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('daily inspiration APIs', () => {
  it('generates an evidence-bound item, caches it, and saves favorite/reflection', async () => {
    let calls = 0;
    const generator: LearningAiInspirationGenerator = async ({ evidence }) => {
      calls += 1;
      return { ...generated(evidence, evidence.content.slice(0, 18)), bookId: evidence.bookId, editionId: evidence.editionId };
    };
    const { app, first, book, edition, chapter } = await fixture(generator);
    const payload = { userName: '灵感用户', ai };
    const created = await app.inject({ method: 'POST', url: '/inspirations/generate', payload });
    expect(created.statusCode).toBe(200);
    expect(created.json().inspiration).toMatchObject({ book: { id: book.id }, edition: { id: edition.id }, chapter: { id: chapter.id }, evidence: { id: first.id, hash: first.contentHash }, plainExplanation: expect.any(String), realWorldApplication: expect.any(String), reflectionQuestion: expect.any(String) });
    expect(calls).toBe(1);
    const repeated = await app.inject({ method: 'POST', url: '/inspirations/generate', payload });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().cached).toBe(true);
    expect(calls).toBe(1);
    const id = created.json().inspiration.id;
    const favorite = await app.inject({ method: 'POST', url: `/inspirations/${id}/favorite`, payload: { userName: '灵感用户', favorite: true } });
    expect(favorite.json().favorite).toBe(true);
    const reflection = await app.inject({ method: 'POST', url: `/inspirations/${id}/reflection`, payload: { userName: '灵感用户', reflection: '我准备今天完成一个小行动。' } });
    expect(reflection.json().reflection).toBe('我准备今天完成一个小行动。');
    const today = await app.inject({ method: 'GET', url: '/inspirations/today?userName=%E7%81%B5%E6%84%9F%E7%94%A8%E6%88%B7' });
    expect(today.json().inspiration).toBeUndefined();
    expect(today.json().id).toBe(id);
    await app.close();
  });

  it('replaces with a recent-unseen evidence item and preserves history', async () => {
    const generator: LearningAiInspirationGenerator = async ({ evidence }) => ({ ...generated(evidence, evidence.content.slice(0, 18)), bookId: evidence.bookId, editionId: evidence.editionId });
    const { client, app, first, second } = await fixture(generator);
    const payload = { userName: '替换用户', ai };
    const initial = await app.inject({ method: 'POST', url: '/inspirations/generate', payload });
    const id = initial.json().inspiration.id;
    const replaced = await app.inject({ method: 'POST', url: `/inspirations/${id}/replace`, payload });
    expect(replaced.statusCode).toBe(200);
    expect(replaced.json().inspiration.evidence.id).toBe(second.id);
    expect(replaced.json().inspiration.evidence.id).not.toBe(first.id);
    expect(await client.dailyInspiration.count({ where: { userId: (await client.user.findUniqueOrThrow({ where: { externalKey: 'local:user:替换用户' } })).id } })).toBe(2);
    const noThird = await app.inject({ method: 'POST', url: `/inspirations/${replaced.json().inspiration.id}/replace`, payload });
    expect(noThird.statusCode).toBe(422);
    await app.close();
  });

  it('rejects generation when the only evidence is inactive and requires AI translation for foreign evidence', async () => {
    const generator: LearningAiInspirationGenerator = async ({ evidence }) => ({ ...generated(evidence, evidence.content.slice(0, 18), evidence.sourceLanguage), bookId: evidence.bookId, editionId: evidence.editionId, translation: evidence.sourceLanguage === 'en' ? 'AI翻译：这是中文译文。' : null });
    const { client, app, edition, first } = await fixture(generator);
    await client.bookEdition.update({ where: { id: edition.id }, data: { language: 'en' } });
    const foreign = await app.inject({ method: 'POST', url: '/inspirations/generate', payload: { userName: '外文用户', ai } });
    expect(foreign.statusCode).toBe(200);
    expect(foreign.json().inspiration.translation).toContain('AI翻译');
    await client.bookEvidenceChunk.updateMany({ data: { isActive: false }, where: { id: first.id } });
    await client.bookEvidenceChunk.updateMany({ data: { isActive: false }, where: { id: { not: first.id } } });
    const rejected = await app.inject({ method: 'POST', url: '/inspirations/generate', payload: { userName: '无证据用户', ai } });
    expect(rejected.statusCode).toBe(422);
    await app.close();
  });
});
