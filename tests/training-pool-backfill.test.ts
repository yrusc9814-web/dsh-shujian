import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import * as aiClient from '../backend/src/modules/learning/ai-http-client.js';
import { createStandaloneLearningAiClient } from '../backend/src/modules/learning/standalone-ai.js';
import { enrichBookMetadata } from '../backend/src/modules/learning/training-pool/book-metadata.js';
import { StandaloneTrainingPoolService as TrainingPoolService } from '../backend/src/modules/learning/standalone-training-pool.js';
import { practiceUser } from '../backend/src/modules/learning/service.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];
const ai = createStandaloneLearningAiClient({ url: 'https://fixture.test/v1/chat/completions', model: 'fixture', apiKey: 'fixture-key', protocol: 'chat-completions' });
const content = '这是一段符合训练池入会条件的本地正文证据。'.repeat(8);

async function fixture() {
  const root = join(tmpdir(), `training-pool-backfill-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'pool.sqlite');
  const url = 'file:' + database.replaceAll('\\', '/');
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const credentials = new CredentialStore(join(root, 'ai.json'));
  return { client, credentials };
}

async function addEligibleBook(client: PrismaClient, userId: string, title: string) {
  const book = await client.book.create({ data: { userId, title, normalizedTitle: `${title}-${randomUUID()}`, authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'local', url: `https://fixture.test/${book.id}`, provider: 'fixture', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  const evidence = await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content, contentHash: randomUUID().replaceAll('-', '').padEnd(64, 'a'), provenance: 'fixture', allowedForLearning: true, isActive: true } });
  return { book, chapter, evidence };
}

beforeEach(() => vi.restoreAllMocks());
afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Phase D3-A 训练池存量补全', () => {
  it('enrich 成功时同时写入 displayTitle/categoryId 与 Book.metadata', async () => {
    const { client } = await fixture();
    const user = await practiceUser(client, '元数据用户');
    const { book } = await addEligibleBook(client, user.id, '人性的弱点（全新修订版）');
    vi.spyOn(aiClient, 'callAi').mockResolvedValue({ content: JSON.stringify({ displayTitle: '人性的弱点', categoryId: 'communication', intro: '一部关于人际交往的经典读物。', tags: ['沟通'], audience: '希望改善人际关系的读者', coreSkills: ['共情沟通'] }), protocol: 'chat-completions' });

    expect(await enrichBookMetadata(client, ai, { id: book.id, title: book.title, authors: ['测试作者'] })).toBe(true);
    const saved = await client.book.findUniqueOrThrow({ where: { id: book.id } });
    expect(saved.displayTitle).toBe('人性的弱点');
    expect(saved.categoryId).toBe('communication');
    expect(JSON.parse(saved.metadata)).toMatchObject({ displayTitle: '人性的弱点', categoryId: 'communication', intro: '一部关于人际交往的经典读物。' });
  });

  it('enrich 失败不污染既有 metadata 或展示字段', async () => {
    const { client } = await fixture();
    const user = await practiceUser(client, '失败元数据用户');
    const { book } = await addEligibleBook(client, user.id, '已有导读');
    await client.book.update({ where: { id: book.id }, data: { displayTitle: '已有短书名', categoryId: 'thinking', metadata: JSON.stringify({ intro: '既有简介', tags: ['既有标签'] }) } });
    vi.spyOn(aiClient, 'callAi').mockRejectedValue(new Error('AI unavailable'));

    expect(await enrichBookMetadata(client, ai, { id: book.id, title: book.title, authors: ['测试作者'] })).toBe(false);
    const saved = await client.book.findUniqueOrThrow({ where: { id: book.id } });
    expect(saved.displayTitle).toBe('已有短书名');
    expect(saved.categoryId).toBe('thinking');
    expect(saved.metadata).toBe(JSON.stringify({ intro: '既有简介', tags: ['既有标签'] }));
  });

  it('存量扫描将多书入队但 worker 始终串行，且失败池不自动重入队', async () => {
    const { client, credentials } = await fixture();
    const user = await practiceUser(client, '回填用户');
    const first = await addEligibleBook(client, user.id, '存量书一');
    const second = await addEligibleBook(client, user.id, '存量书二');
    const failed = await addEligibleBook(client, user.id, '失败书');
    await client.bookTrainingPool.create({ data: { userId: user.id, bookId: failed.book.id, status: 'failed', targetCount: 30, lastError: '尚未配置 AI。请先在设置中配置模型并保存，再点击“重新生成”。' } });
    const service = new TrainingPoolService(client, credentials);
    let running = 0;
    let maximumRunning = 0;
    const calls: string[] = [];
    vi.spyOn(service, 'processTask').mockImplementation(async (poolId) => {
      calls.push(poolId);
      running += 1;
      maximumRunning = Math.max(maximumRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
    });

    await service.enqueueMissingPoolsForEligibleBooks();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const pools = await client.bookTrainingPool.findMany({ where: { userId: user.id }, orderBy: { bookId: 'asc' } });
    expect(pools.filter((pool) => pool.bookId === first.book.id || pool.bookId === second.book.id)).toHaveLength(2);
    expect(pools.filter((pool) => pool.bookId === failed.book.id)).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(maximumRunning).toBe(1);
  });

  it('GET /learning/pools/active 返回该用户 queued/generating/partial 书籍与进度', async () => {
    const { client, credentials } = await fixture();
    const user = await practiceUser(client, '进行中用户');
    const queued = await addEligibleBook(client, user.id, '排队书');
    const generating = await addEligibleBook(client, user.id, '生成书');
    const partial = await addEligibleBook(client, user.id, '部分书');
    const failed = await addEligibleBook(client, user.id, '失败书');
    await client.book.update({ where: { id: generating.book.id }, data: { displayTitle: '展示生成书' } });
    await client.bookTrainingPool.createMany({ data: [
      { userId: user.id, bookId: queued.book.id, status: 'queued', targetCount: 30, readyCount: 0 },
      { userId: user.id, bookId: generating.book.id, status: 'generating', targetCount: 30, readyCount: 18 },
      { userId: user.id, bookId: partial.book.id, status: 'partial', targetCount: 30, readyCount: 12 },
      { userId: user.id, bookId: failed.book.id, status: 'failed', targetCount: 30, readyCount: 0 },
    ] });
    const app = buildApp({ prismaClient: client, credentialStore: credentials });
    const response = await app.inject({ method: 'GET', url: '/learning/pools/active?userName=' + encodeURIComponent('进行中用户') });
    expect(response.statusCode).toBe(200);
    expect(response.json().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ bookId: queued.book.id, title: '排队书', status: 'queued', readyCount: 0, targetCount: 30 }),
      expect.objectContaining({ bookId: generating.book.id, title: '展示生成书', status: 'generating', readyCount: 18, targetCount: 30 }),
      expect.objectContaining({ bookId: partial.book.id, status: 'partial', readyCount: 12, targetCount: 30 }),
    ]));
    expect(response.json().items).toHaveLength(3);
    await app.close();
  });

  it('practice-books 在保留既有字段的同时新增四个书架字段', async () => {
    const { client, credentials } = await fixture();
    const user = await practiceUser(client, '书架统计用户');
    const { book, chapter, evidence } = await addEligibleBook(client, user.id, '书架书');
    const pool = await client.bookTrainingPool.create({ data: { userId: user.id, bookId: book.id, status: 'ready', targetCount: 30, readyCount: 30 } });
    const question = await client.poolQuestion.create({ data: { poolId: pool.id, bookId: book.id, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: evidence.contentHash, sequence: 1, type: 'multiple_choice', category: 'best_action', prompt: '遇到这种情况，应该采取什么行动？', referenceAnswer: '暂停', explanation: '根据本地证据暂停。', scoringRule: 'exact_match', difficulty: 'easy' } });
    const answeredAt = new Date('2026-08-24T10:00:00.000Z');
    await client.book.update({ where: { id: book.id }, data: { displayTitle: '书架短名', categoryId: 'work' } });
    await client.poolAnswerRecord.create({ data: { userId: user.id, poolQuestionId: question.id, poolId: pool.id, bookId: book.id, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: evidence.contentHash, localDate: '2026-08-24', timezone: 'Asia/Shanghai', questionType: 'multiple_choice', answer: '暂停', score: 10, isCorrect: true, status: 'graded', answeredAt } });
    const app = buildApp({ prismaClient: client, credentialStore: credentials });
    const response = await app.inject({ method: 'GET', url: '/learning/practice-books?userName=' + encodeURIComponent('书架统计用户') });
    expect(response.statusCode).toBe(200);
    const item = response.json().items.find((entry: any) => entry.id === book.id);
    expect(item).toMatchObject({ displayTitle: '书架短名', categoryId: 'work', lastLearnedAt: answeredAt.toISOString(), learnedCount: 1 });
    expect(item).toHaveProperty('title', '书架书');
    expect(item).toHaveProperty('eligibleChapterCount', 1);
    expect(item).toHaveProperty('sourceGrades');
    expect(item).toHaveProperty('metadata');
    expect(item).toHaveProperty('pool');
    await app.close();
  });
});
