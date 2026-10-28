/**
 * 书见核心链路补充回归（真实 SQLite + 注入 AI fixture）。
 *
 * 隔离：临时 SQLite / 临时凭据文件（fake protector）/ 临时导入目录；AI 显式注入生成器与评分器。
 * 顺序约束（硬）：模块顶层只做 env 赋值与纯 node 依赖，**没有任何 backend 静态 import**；
 * 所有 backend 模块（config.ts 及其 dotenv、db/prisma 单例、book-import service/storage）
 * 一律在 env 就位后的 beforeAll 内动态 import。beforeAll 含隔离门禁断言（config 各项必须
 * 指向 envRoot、globalPrisma 必须实际打开 envRoot 库），失败即 fail-fast，绝不静默跑在正式路径。
 * afterAll 恢复 env 原值、断开 globalPrisma、清理 envRoot。
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import yazl from 'yazl';
import { copySchemaTemplateTo } from './schema-template.js';

// 必须在任何 backend 模块被加载之前钉住环境变量（backend/src/config.ts 的 dotenv 不覆盖已存在的
// process.env）；原值在 afterAll 恢复。任何 backend 静态 import 都会提前冻结 config，禁止。
const previousEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  CREDENTIAL_FILE_PATH: process.env.CREDENTIAL_FILE_PATH,
  IMPORT_STORAGE_DIR: process.env.IMPORT_STORAGE_DIR,
  CORS_ORIGIN: process.env.CORS_ORIGIN,
  LOG_LEVEL: process.env.LOG_LEVEL,
};
const envRoot = join(tmpdir(), `shujian-core-env-${randomUUID()}`);
mkdirSync(envRoot, { recursive: true });
const envDatabase = join(envRoot, 'env.sqlite');
process.env.DATABASE_URL = `file:${envDatabase.replaceAll('\\', '/')}`;
process.env.CREDENTIAL_FILE_PATH = join(envRoot, 'ai-config.json');
process.env.IMPORT_STORAGE_DIR = join(envRoot, 'imports');
process.env.CORS_ORIGIN = 'http://127.0.0.1:4274';
process.env.LOG_LEVEL = 'warn';

type Backend = {
  buildApp: typeof import('../backend/src/app.js').buildApp;
  store: typeof import('../backend/src/modules/credentials/store.js');
  service: typeof import('../backend/src/modules/learning/service.js');
};
let backend: Backend;
/** 真实 BookImportService（真实 storage/createTask/processTask），仅停用周期恢复定时器。 */
let makeImportService: (prisma: PrismaClient, root: string) => unknown;
/** 本文件导入 app.js 时按 envRoot 创建的全局 prisma 单例，必须在清理前断开。 */
let globalPrisma: PrismaClient | null = null;

/** 与 CredentialProtector 结构一致（不引任何 backend 模块，避免提前触发 config 求值）。 */
class TestProtector {
  protect(plaintext: string) { return Buffer.from(plaintext, 'utf8').toString('base64url'); }
  unprotect(ciphertext: string) { return Buffer.from(ciphertext, 'base64url').toString('utf8'); }
}

const ai = { url: 'https://unused.fixture.test/v1/chat/completions', model: 'fixture' };
const roots: string[] = [];
const clients: PrismaClient[] = [];
const apps: Array<{ close: () => Promise<void> }> = [];

beforeAll(async () => {
  // env 就位后才加载 backend：config.ts 在此刻首次求值，随后被本文件全部 backend 模块共享。
  const [appModule, storeModule, serviceModule, configModule, prismaModule, importServiceModule, storageModule, readinessModule, databaseUrlModule] = await Promise.all([
    import('../backend/src/app.js'),
    import('../backend/src/modules/credentials/store.js'),
    import('../backend/src/modules/learning/service.js'),
    import('../backend/src/config.js'),
    import('../backend/src/db/prisma.js'),
    import('../backend/src/modules/book-import/service.js'),
    import('../backend/src/modules/book-import/storage.js'),
    import('../backend/src/db/schema-readiness.js'),
    import('../backend/src/db/database-url.js'),
  ]);
  backend = { buildApp: appModule.buildApp, store: storeModule, service: serviceModule };

  // bookImportRoutes 注册时会 startPeriodicRecovery()（interval + 立即 recover，且不随 app.close 停止），
  // 测试用子类把它变成 noop；导入链仍由真实 createTask → processTask 驱动。
  const { BookImportService } = importServiceModule;
  const { createImportStorage } = storageModule;
  class NoPeriodicRecoveryImportService extends BookImportService {
    override startPeriodicRecovery(): void { /* no timer in tests */ }
  }
  makeImportService = (prisma, root) => new NoPeriodicRecoveryImportService(prisma, { storage: createImportStorage(join(root, 'imports')), workerId: 'core-regression-worker' });

  // 隔离门禁（fail-fast）：config 在 env 覆盖之后求值，且逐项落在 envRoot。
  expect(configModule.config.databaseUrl).toBe(`file:${envDatabase.replaceAll('\\', '/')}`);
  expect(configModule.config.credentialFilePath).toBe(resolve(join(envRoot, 'ai-config.json')));
  expect(configModule.config.importStorageDir).toBe(resolve(join(envRoot, 'imports')));
  expect(configModule.config.logLevel).toBe('warn');

  // globalPrisma 必须按 envRoot 建库：先放一份已迁移副本，再用 PRAGMA database_list 验证实际打开文件。
  copySchemaTemplateTo(envDatabase);
  globalPrisma = prismaModule.prisma;
  const actualFile = await readinessModule.getDatabaseFilePath(globalPrisma);
  expect(actualFile).not.toBeNull();
  expect(databaseUrlModule.sqlitePathsEqual(actualFile ?? '', envDatabase)).toBe(true);
}, 120_000);

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

afterAll(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  if (globalPrisma) await globalPrisma.$disconnect().catch(() => undefined);
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(envRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

type FixtureOptions = {
  generator?: unknown;
  grader?: unknown;
  inspirationGenerator?: unknown;
  inspirationPracticeGenerator?: unknown;
};

async function makeFixture(options: FixtureOptions = {}) {
  const root = join(tmpdir(), `shujian-core-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'core.sqlite');
  copySchemaTemplateTo(database);
  const url = `file:${database.replaceAll('\\', '/')}`;
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const credentials = new backend.store.CredentialStore(join(root, 'ai-config.json'), new TestProtector() as never);
  await credentials.save({ enabled: true, apiUrl: ai.url, model: ai.model, apiKey: 'fixture-key' });
  // 真实 storage + 真实导入服务（仅停用周期恢复定时器）：TXT/EPUB 导入链完全走真实实现。
  const app = backend.buildApp({
    prismaClient: client,
    credentialStore: credentials,
    importService: makeImportService(client, root) as never,
    learningAiGenerator: options.generator as never,
    learningAiGrader: options.grader as never,
    learningAiInspirationGenerator: options.inspirationGenerator as never,
    learningAiInspirationPracticeGenerator: options.inspirationPracticeGenerator as never,
  });
  apps.push(app);
  return { root, client, credentials, app };
}

/** 真实书籍图：1 书 + 1 edition + 2 章 + 每章 1 条可用证据（本地 C 级来源，可学习）。 */
async function seedBook(client: PrismaClient, title = '核心回归书') {
  const book = await client.book.create({ data: { title, normalizedTitle: title, authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'local', url: `https://local.invalid/core/${book.id}`, provider: 'local', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified' } });
  const chapters = [] as Array<{ id: string }>;
  const chunks = [] as Array<{ id: string }>;
  for (let index = 0; index < 2; index += 1) {
    const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: index + 1, orderIndex: index, title: `第${index + 1}章`, availability: 'full' } });
    chapters.push(chapter);
    const chunk = await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: '证'.repeat(599) + '。', contentHash: (index === 0 ? 'f' : 'e').repeat(64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: 600, sequence: 1 } });
    chunks.push(chunk);
  }
  return { book, edition, source, chapters, chunks };
}

const quoteOf = (content: string) => content.slice(0, 10);

/** 注入生成器：题量严格等于 questionCount（对齐 validateGeneratedPractice 的分布要求）。 */
function makeGenerator() {
  return async ({ questionCount, evidence }: { questionCount: number; evidence: Array<{ id: string; contentHash: string; chapterId: string; content: string }> }) => ({
    topic: '核心回归主题',
    questions: Array.from({ length: questionCount }, (_, index) => {
      const source = evidence[index % evidence.length];
      const quote = quoteOf(source.content);
      return {
        evidenceId: source.id,
        evidenceHash: source.contentHash,
        chapterId: source.chapterId,
        type: 'multiple_choice' as const,
        category: 'scenario_judgment' as const,
        prompt: `第 ${index + 1} 题：依据原文引文，下列哪种做法符合文意？`,
        options: ['证', '误'],
        optionExplanations: { 误: `“误”不符合原文引文“${quote}”。` },
        referenceAnswer: '证',
        explanation: `依据原文引文“${quote}”。`,
        evidenceQuote: quote,
        scoringRule: 'exact_match' as const,
        difficulty: 'easy' as const,
        isReview: false,
      };
    }),
  });
}

/** 注入生成器：第 0 题为主观题（manual_reference），其余客观题。 */
function makeSubjectiveGenerator() {
  return async ({ questionCount, evidence }: { questionCount: number; evidence: Array<{ id: string; contentHash: string; chapterId: string; content: string }> }) => {
    const base = await makeGenerator()({ questionCount, evidence });
    const source = evidence[0];
    const quote = quoteOf(source.content);
    base.questions[0] = {
      evidenceId: source.id,
      evidenceHash: source.contentHash,
      chapterId: source.chapterId,
      type: 'short_answer' as const,
      category: 'scenario_judgment' as const,
      prompt: '请根据正文证据概括主要字符。',
      options: [],
      optionExplanations: {},
      referenceAnswer: '正文主要字符是证。',
      explanation: `依据原文引文“${quote}”。`,
      evidenceQuote: quote,
      scoringRule: 'manual_reference' as const,
      difficulty: 'easy' as const,
      isReview: false,
    } as never;
    return base;
  };
}

async function generateSession(app: { inject: (options: never) => Promise<{ statusCode: number; json: () => never }> }, bookId: string, questionCount: number, userName: string) {
  const response = await app.inject({ method: 'POST', url: '/learning/generate-session', payload: { userName, bookId, questionCount, ai } } as never);
  expect(response.statusCode).toBe(200);
  return response.json() as never as { cached: boolean; session: { id: string; questionCount: number; questions: Array<{ id: string; type: string; referenceAnswer?: string }> } };
}

function multipart(name: string, body: Buffer) {
  const boundary = `----core-${randomUUID()}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), body, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function waitForImport(app: { inject: (options: never) => Promise<{ json: () => never }> }, id: string, userName: string) {
  for (let index = 0; index < 200; index += 1) {
    const item = (await app.inject({ method: 'GET', url: `/books/imports/${id}?userName=${encodeURIComponent(userName)}` } as never)).json() as never as { status: string; failureCode?: string; book?: { id: string }; evidenceCount?: number; chapterCount?: number };
    if (['completed', 'duplicate', 'failed'].includes(item.status)) return item;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('import did not settle');
}

const txtFixture = () => {
  const paragraphs = Array.from({ length: 40 }, (_, index) => `这是第 ${index + 1} 段用于核心回归验证的中文正文内容，长度足够建立安全学习证据并验证章节切分。`).join('\n\n');
  return Buffer.from(`书名：核心回归样书\n作者：测试作者\n\n第一章\n\n${paragraphs}\n\n第二章\n\n${paragraphs.replaceAll('核心回归', '第二章核心回归')}`, 'utf8');
};

async function epubFixture(): Promise<Buffer> {
  const paragraphs = Array.from({ length: 30 }, (_, index) => `<p>这是 EPUB 第 ${index + 1} 段用于核心回归验证的完整正文，确保章节顺序、证据构建与封面链路均可验证。</p>`).join('');
  const files: Array<[string, Buffer]> = [
    ['mimetype', Buffer.from('application/epub+zip')],
    ['META-INF/container.xml', Buffer.from('<?xml version="1.0"?><container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>')],
    ['OPS/book.opf', Buffer.from('<?xml version="1.0"?><package><metadata><dc:title>核心回归 EPUB</dc:title><dc:creator>测试作者</dc:creator><dc:language>zh-CN</dc:language><meta name="cover" content="cover-img"/></metadata><manifest><item id="cover-img" href="cover.png" media-type="image/png" properties="cover-image"/><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>')],
    ['OPS/one.xhtml', Buffer.from(`<html><body><h1>第一章</h1>${paragraphs}</body></html>`)],
    ['OPS/two.xhtml', Buffer.from(`<html><body><h1>第二章</h1>${paragraphs}</body></html>`)],
    ['OPS/cover.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)])],
  ];
  const zip = new yazl.ZipFile();
  for (const [path, value] of files) zip.addBuffer(value, path);
  zip.end();
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve());
    zip.outputStream.on('error', reject);
  });
  return Buffer.concat(chunks);
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('书见核心链路补充回归（真实 SQLite + 注入 AI fixture）', () => {
  it('TXT 真实导入：multipart 202 → completed，章节/证据落库，书架可见且详情不泄漏内部字段', async () => {
    const { client, app } = await makeFixture();
    const userName = '核心导入用户';
    const created = await app.inject({ method: 'POST', url: `/books/import?userName=${encodeURIComponent(userName)}`, ...multipart('核心回归样书.txt', txtFixture()) } as never);
    expect(created.statusCode).toBe(202);
    const item = await waitForImport(app, created.json().items[0].id, userName);
    expect(item.status).toBe('completed');
    expect(item.chapterCount).toBeGreaterThanOrEqual(2);
    expect(item.evidenceCount).toBeGreaterThan(0);
    expect(await client.bookEvidenceChunk.count({ where: { source: { type: 'local' }, isActive: true } })).toBe(item.evidenceCount);

    const shelf = await app.inject({ method: 'GET', url: `/learning/practice-books?userName=${encodeURIComponent(userName)}` } as never);
    expect(shelf.json().items.map((book: { id: string }) => book.id)).toContain(item.book!.id);
    expect(shelf.body).not.toContain('imports/');

    const details = await app.inject({ method: 'GET', url: `/books/${item.book!.id}/import-details?userName=${encodeURIComponent(userName)}` } as never);
    expect(details.statusCode).toBe(200);
    expect(details.body).not.toContain('internalFilePath');
    expect(details.body).not.toContain('normalizedContent');
    expect(details.json().allowedForLearning).toBe(true);
    expect(details.json().chapters.length).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it('EPUB 真实导入：spine 章节解析、封面落库并通过 /books/imports/:id/cover 返回二进制', async () => {
    const { client, app } = await makeFixture();
    const userName = '核心EPUB用户';
    const created = await app.inject({ method: 'POST', url: `/books/import?userName=${encodeURIComponent(userName)}`, ...multipart('核心回归.epub', await epubFixture()) } as never);
    expect(created.statusCode).toBe(202);
    const item = await waitForImport(app, created.json().items[0].id, userName);
    expect(item.status).toBe('completed');
    expect(item.chapterCount).toBe(2);
    expect(item.evidenceCount).toBeGreaterThan(0);

    const cover = await app.inject({ method: 'GET', url: `/books/imports/${created.json().items[0].id}/cover?userName=${encodeURIComponent(userName)}` } as never);
    expect(cover.statusCode).toBe(200);
    expect(cover.headers['content-type']).toContain('image/png');
    expect(Buffer.from(cover.rawPayload).subarray(0, 8).equals(PNG_MAGIC)).toBe(true);

    const details = await app.inject({ method: 'GET', url: `/books/${item.book!.id}/import-details?userName=${encodeURIComponent(userName)}` } as never);
    expect(details.json().coverUrl).toContain(`/books/imports/${created.json().items[0].id}/cover`);
    expect(await client.bookImport.count({ where: { status: 'completed' } })).toBe(1);
  }, 120_000);

  it('Practice questionCount 5/10/15：三档真实会话、题量与今日缓存键相互独立', async () => {
    const { client, app } = await makeFixture({ generator: makeGenerator() });
    const { book } = await seedBook(client);
    const userName = '核心题量用户';
    for (const count of [5, 10, 15]) {
      const generated = await generateSession(app, book.id, count, userName);
      expect(generated.cached).toBe(false);
      expect(generated.session.questionCount).toBe(count);
      expect(generated.session.questions).toHaveLength(count);
      const cached = await generateSession(app, book.id, count, userName);
      expect(cached.cached).toBe(true);
      const today = await app.inject({ method: 'GET', url: `/learning/sessions/today?userName=${encodeURIComponent(userName)}&bookId=${book.id}&questionCount=${count}` } as never);
      expect(today.statusCode).toBe(200);
      expect(today.json().questionCount).toBe(count);
    }
    expect(await client.learningSession.count()).toBe(3);
  }, 120_000);

  it('POST /learning/answers 批量提交：逐题评分、错题入复习、结果统计正确', async () => {
    const { client, app } = await makeFixture({ generator: makeGenerator() });
    const { book } = await seedBook(client);
    const userName = '核心批量用户';
    const session = (await generateSession(app, book.id, 5, userName)).session;
    const answers = session.questions.map((question, index) => ({ questionId: question.id, answer: index < 4 ? '证' : '误' }));
    const batch = await app.inject({ method: 'POST', url: '/learning/answers', payload: { userName, answers } } as never);
    expect(batch.statusCode).toBe(200);
    expect(batch.json().results).toHaveLength(5);
    expect(batch.json().results.filter((item: { status: string }) => item.status === 'graded')).toHaveLength(5);
    expect(batch.json().results[4]).toMatchObject({ answer: '误', score: 0, isCorrect: false });
    const user = await client.user.findFirstOrThrow({ where: { externalKey: 'local:user:核心批量用户' } });
    expect(await client.reviewItem.count({ where: { userId: user.id } })).toBe(1);
    expect(await client.learningGradingRecord.count({ where: { userId: user.id } })).toBe(5);
    const result = await app.inject({ method: 'GET', url: `/learning/sessions/${session.id}/result?userName=${encodeURIComponent(userName)}` } as never);
    expect(result.json()).toMatchObject({ totalQuestions: 5, scoredCount: 5, totalScore: 40, objectiveAccuracy: 0.8 });
  }, 120_000);

  it('insufficient_evidence：证据失效后客观题不计分、不进复习、结果页单独计数', async () => {
    const { client, app } = await makeFixture({ generator: makeGenerator() });
    const { book } = await seedBook(client);
    const userName = '核心证据用户';
    const session = (await generateSession(app, book.id, 5, userName)).session;
    // 精确停用该题绑定的证据（证据排序按 chapterId，不能假设与 seed 顺序一致）。
    const bound = await client.learningQuestion.findUniqueOrThrow({ where: { id: session.questions[0].id }, select: { evidenceId: true } });
    await client.bookEvidenceChunk.update({ where: { id: bound.evidenceId! }, data: { isActive: false } });
    const answer = await app.inject({ method: 'POST', url: `/learning/questions/${session.questions[0].id}/answer`, payload: { userName, answer: '证' } } as never);
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null, rationale: '书本依据不足' });
    const user = await client.user.findFirstOrThrow({ where: { externalKey: 'local:user:核心证据用户' } });
    expect(await client.reviewItem.count({ where: { userId: user.id } })).toBe(0);
    const result = await app.inject({ method: 'GET', url: `/learning/sessions/${session.id}/result?userName=${encodeURIComponent(userName)}` } as never);
    expect(result.json()).toMatchObject({ scoredCount: 0, insufficientEvidenceCount: 1, ungradedCount: 4, objectiveAccuracy: null });
  }, 120_000);

  it('Review 链路：错题入队 → /reviews/:id/answer 重答推进 stage → mistakes 列表 → mastery-confirmation', async () => {
    const { client, app } = await makeFixture({ generator: makeGenerator() });
    const { book } = await seedBook(client);
    const userName = '核心复习用户';
    const session = (await generateSession(app, book.id, 5, userName)).session;
    const questionId = session.questions[0].id;
    await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName, answer: '误' } } as never);
    const user = await client.user.findFirstOrThrow({ where: { externalKey: 'local:user:核心复习用户' } });
    const item = await client.reviewItem.findFirstOrThrow({ where: { userId: user.id } });
    expect(item.status).toBe('active');
    expect(item.stage).toBe(0);

    // 同一天已完成作答的记录会被 isFinal 守卫跳过 → 把既有作答记录挪到昨天，验证「次日重答」推进契约。
    const today = backend.service.localDateFor('Asia/Shanghai');
    await client.learningAnswerRecord.updateMany({ where: { userId: user.id, questionId }, data: { localDate: backend.service.addLocalDays(today, -1) } });
    const reanswer = await app.inject({ method: 'POST', url: `/reviews/${item.id}/answer`, payload: { userName, answer: '证' } } as never);
    expect(reanswer.statusCode).toBe(200);
    expect(reanswer.json()).toMatchObject({ status: 'graded', score: 10, isCorrect: true });
    const advanced = await client.reviewItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(advanced).toMatchObject({ stage: 1, reviewCount: 1, consecutiveCorrect: 1, lastResult: 'correct', status: 'active' });
    expect(advanced.nextReviewDate).toBe(backend.service.nextReviewDate(today, 1));

    const mistakes = await app.inject({ method: 'GET', url: `/reviews/mistakes?userName=${encodeURIComponent(userName)}&status=active` } as never);
    expect(mistakes.statusCode).toBe(200);
    expect(mistakes.json().items).toEqual([expect.objectContaining({ id: item.id, stage: 1, lastResult: 'correct' })]);

    const confirmed = await app.inject({ method: 'POST', url: `/reviews/${item.id}/mastery-confirmation`, payload: { userName, confirmed: true } } as never);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().masteryConfirmation).toBe(true);
    expect((await client.reviewItem.findUniqueOrThrow({ where: { id: item.id } })).masteryConfirmation).toBe(true);
  }, 120_000);

  it('主观题评分两态：注入 grader 返回 graded 与 insufficient_evidence（不触真实 AI）', async () => {
    let verdict: 'graded' | 'insufficient' = 'graded';
    const grader = async ({ evidence }: { evidence: { id: string; content: string } }) => verdict === 'graded'
      ? { status: 'graded' as const, score: 8, rationale: `评分依据“${quoteOf(evidence.content)}”。`, evidenceId: evidence.id, dimensionScores: { comprehension: 8 } }
      : { status: 'insufficient_evidence' as const };
    const { client, app } = await makeFixture({ generator: makeSubjectiveGenerator(), grader });
    const { book } = await seedBook(client);
    const userName = '核心主观用户';
    const first = (await generateSession(app, book.id, 5, userName)).session;
    expect(first.questions[0].type).toBe('short_answer');
    const graded = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName, questionId: first.questions[0].id, answer: '主要字符是证。', ai } } as never);
    expect(graded.statusCode).toBe(200);
    expect(graded.json()).toMatchObject({ status: 'graded', score: 8, isCorrect: true });

    verdict = 'insufficient';
    const second = (await generateSession(app, book.id, 10, userName)).session;
    const insufficient = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName, questionId: second.questions[0].id, answer: '主要字符是证。', ai } } as never);
    expect(insufficient.statusCode).toBe(200);
    expect(insufficient.json()).toMatchObject({ status: 'insufficient_evidence', score: null, rationale: '书本依据不足' });
    const user = await client.user.findFirstOrThrow({ where: { externalKey: 'local:user:核心主观用户' } });
    expect(await client.learningGradingRecord.count({ where: { userId: user.id, status: 'insufficient_evidence' } })).toBe(1);
  }, 120_000);

  it('Inspiration：generate → favorite → reflection → practice-question → replace(swap) 与历史保留', async () => {
    const inspirationGenerator = async ({ evidence }: { evidence: { id: string; contentHash: string; bookId: string; editionId: string; chapterId: string; sourceLanguage: string; content: string } }) => ({
      evidenceId: evidence.id,
      evidenceHash: evidence.contentHash,
      bookId: evidence.bookId,
      editionId: evidence.editionId,
      chapterId: evidence.chapterId,
      sourceLanguage: evidence.sourceLanguage,
      originalText: evidence.content.slice(0, 20),
      translation: null,
      plainExplanation: '把书中的意思换成更容易理解的说法。',
      realWorldApplication: '在今天的工作中选择一个小行动并实际完成。',
      reflectionQuestion: '我今天可以从哪里开始这个行动？',
    });
    const inspirationPracticeGenerator = async ({ evidence }: { evidence: { id: string; contentHash: string; content: string } }) => ({
      prompt: '依据这条灵感证据，下一步最合适的行动是什么？',
      type: 'multiple_choice' as const,
      options: ['先完成最小行动', '等待更好时机'],
      referenceAnswer: '先完成最小行动',
      evidenceQuote: quoteOf(evidence.content),
    });
    const { client, app } = await makeFixture({ inspirationGenerator, inspirationPracticeGenerator });
    const { book, chunks } = await seedBook(client);
    const userName = '核心灵感用户';
    const generated = await app.inject({ method: 'POST', url: '/inspirations/generate', payload: { userName, ai } } as never);
    expect(generated.statusCode).toBe(200);
    const inspiration = generated.json().inspiration;
    expect(inspiration.book.id).toBe(book.id);
    expect(chunks.map((chunk) => chunk.id)).toContain(inspiration.evidence.id);

    const favorite = await app.inject({ method: 'POST', url: `/inspirations/${inspiration.id}/favorite`, payload: { userName, favorite: true } } as never);
    expect(favorite.json().favorite).toBe(true);
    const reflection = await app.inject({ method: 'POST', url: `/inspirations/${inspiration.id}/reflection`, payload: { userName, reflection: '我准备今天完成一个小行动。' } } as never);
    expect(reflection.json().reflection).toBe('我准备今天完成一个小行动。');

    const practice = await app.inject({ method: 'POST', url: `/inspirations/${inspiration.id}/practice-question`, payload: { userName, ai } } as never);
    expect(practice.statusCode).toBe(200);
    expect(practice.json()).toMatchObject({ referenceAnswer: '先完成最小行动' });
    // 合同（service.ts:379-385 currentInspirationEvidence）：练习题必须绑定「本灵感自身的证据」，
    // 不做二次选取 —— id 与 hash 都必须与本灵感 evidence 完全一致。
    expect(practice.json().evidence.id).toBe(inspiration.evidence.id);
    expect(practice.json().evidence.hash).toBe(inspiration.evidence.hash);

    const replaced = await app.inject({ method: 'POST', url: `/inspirations/${inspiration.id}/replace`, payload: { userName, ai } } as never);
    expect(replaced.statusCode).toBe(200);
    expect(chunks.map((chunk) => chunk.id)).toContain(replaced.json().inspiration.evidence.id);
    expect(replaced.json().inspiration.evidence.id).not.toBe(inspiration.evidence.id);
    expect(replaced.json().inspiration.revision).toBe(2);
    expect(await client.dailyInspiration.count({ where: { user: { externalKey: 'local:user:核心灵感用户' } } })).toBe(2);
    const noCandidate = await app.inject({ method: 'POST', url: `/inspirations/${replaced.json().inspiration.id}/replace`, payload: { userName, ai } } as never);
    expect(noCandidate.statusCode).toBe(422);
    const today = await app.inject({ method: 'GET', url: `/inspirations/today?userName=${encodeURIComponent(userName)}` } as never);
    expect(today.json().id).toBe(replaced.json().inspiration.id);
  }, 120_000);

  it('History / Path / MonthlyReport：真实作答后的聚合与筛选', async () => {
    const { client, app } = await makeFixture({ generator: makeGenerator() });
    const { book, chapters } = await seedBook(client);
    const userName = '核心聚合用户';
    const session = (await generateSession(app, book.id, 5, userName)).session;
    await app.inject({ method: 'POST', url: '/learning/answers', payload: { userName, answers: session.questions.map((question, index) => ({ questionId: question.id, answer: index < 3 ? '证' : '误' })) } } as never);

    const history = await app.inject({ method: 'GET', url: `/learning/history?userName=${encodeURIComponent(userName)}&bookId=${book.id}&source=new&result=correct` } as never);
    expect(history.statusCode).toBe(200);
    expect(history.json().total).toBe(3);
    expect(history.json().items.every((item: { isCorrect: boolean; source: string }) => item.isCorrect === true && item.source === 'new')).toBe(true);

    const path = await app.inject({ method: 'GET', url: `/learning/path?userName=${encodeURIComponent(userName)}&bookId=${book.id}` } as never);
    expect(path.statusCode).toBe(200);
    expect(path.json().items).toHaveLength(1);
    expect(path.json().items[0].chapterIds.sort()).toEqual(chapters.map((chapter) => chapter.id).sort());
    expect(path.json().items[0].currentChapter.id).toBeTruthy();

    const month = backend.service.localDateFor('Asia/Shanghai').slice(0, 7);
    const report = await app.inject({ method: 'GET', url: `/learning/monthly-report?userName=${encodeURIComponent(userName)}&month=${month}` } as never);
    expect(report.statusCode).toBe(200);
    expect(report.json().metrics).toMatchObject({ learningDays: 1, answerCount: 5 });
    expect(report.json().metrics.averageScore).toBeCloseTo(0.6, 5);
    expect(report.json().calendar[0].averageScore).toBeCloseTo(0.6, 5);
    expect(report.json().books[0]).toMatchObject({ id: book.id, answered: 5, averageScore: 0.6 });
  }, 120_000);

  it('Notes / Quotes：legacy-reading 导入后通过 GET /learning/legacy-reading 读取（含 tags 与 bookTitle）', async () => {
    const { client, app } = await makeFixture();
    const userName = '核心笔记用户';
    const payload = {
      userName,
      books: [{ id: 'old-book-1', title: '旧书', author: '旧作者', totalPages: 100, readPages: 40, status: 'reading', startDate: '2025-01-01', planEnd: '2025-02-01', rating: 4 }],
      notes: [{ id: 'old-note-1', bookId: 'old-book-1', title: '旧笔记', chapter: '第一章', content: '旧笔记内容', thought: '旧想法', tags: ['长期主义'] }],
      quotes: [{ id: 'old-quote-1', bookId: 'old-book-1', text: '旧金句', chapter: '第一章', page: '12', feeling: '很受启发' }],
    };
    const imported = await app.inject({ method: 'POST', url: '/learning/legacy-reading/import', payload } as never);
    expect(imported.statusCode).toBe(200);
    const listed = await app.inject({ method: 'GET', url: `/learning/legacy-reading?userName=${encodeURIComponent(userName)}` } as never);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().books).toHaveLength(1);
    // 主体全文必须原样回读（objectContaining 只做子集匹配，这里显式钉住 content/text 全文）。
    expect(listed.json().notes).toEqual([expect.objectContaining({ legacyId: 'old-note-1', content: '旧笔记内容', tags: ['长期主义'], bookTitle: '旧书' })]);
    expect(listed.json().quotes).toEqual([expect.objectContaining({ legacyId: 'old-quote-1', text: '旧金句', bookTitle: '旧书', page: '12' })]);
    expect(await client.legacyBook.count()).toBe(1);
    expect(await client.legacyReadingNote.count()).toBe(1);
    expect(await client.legacyQuote.count()).toBe(1);
  }, 120_000);

  it('DEFECT-01 反例：长章节（>max 且尾块<min 且不可合并）尾段必须完整进入 Evidence，locator/段落范围正确', async () => {
    const { client, app } = await makeFixture();
    const userName = '尾段用户';
    // 10 段 × 123 字 ≈ 1230 字：总长 > max(1200)，尾块 < min(500) 且与前块合并 > max —— 修复前尾段被静默丢弃。
    const template = '第1章第X段：夜色像一张温柔的网，笼罩着整个山谷。少年守着灯，翻看着祖父留下的笔记，一页一页，字迹沉稳有力。风从窗缝钻进来，吹动灯焰，也吹动他心里的疑问：山的那一边究竟有什么，值得祖父用一生去守望。每一段路都有它的意义，每一次等待都有它的回响。';
    const paragraphs = Array.from({ length: 10 }, (_, index) => template.replace('第X段', `第${index + 1}段`));
    const tailMarker = '【尾段标记：这一段必须出现在学习投影中】';
    const finalParagraphs = [...paragraphs.slice(0, 9), paragraphs[9] + tailMarker];
    const body = `书名：尾段完整书\n作者：测试作者\n\n第一章\n\n${finalParagraphs.join('\n\n')}`;
    const created = await app.inject({ method: 'POST', url: `/books/import?userName=${encodeURIComponent(userName)}`, ...multipart('尾段完整.txt', Buffer.from(body, 'utf8')) } as never);
    expect(created.statusCode).toBe(202);
    const item = await waitForImport(app, created.json().items[0].id, userName);
    expect(item.status).toBe('completed');
    expect(item.evidenceCount).toBeGreaterThanOrEqual(2);
    const chunks = await client.bookEvidenceChunk.findMany({ where: { source: { type: 'local' }, isActive: true }, orderBy: { sequence: 'asc' } });
    expect(chunks.length).toBe(item.evidenceCount);
    expect(chunks.every((chunk) => chunk.characterCount !== null && chunk.characterCount >= 500 && chunk.characterCount <= 1200)).toBe(true);
    // 内容覆盖完整：每一段（含尾段标记）都必须出现在 Evidence 合并内容中。
    // 比对前用产品同款 normalizeEvidenceText（NFKC + 标点/空白归一）对齐投影文本。
    const { normalizeEvidenceText } = await import('../backend/src/modules/books/evidence.js');
    const joined = normalizeEvidenceText(chunks.map((chunk) => chunk.content).join('\n'));
    for (const paragraph of finalParagraphs) {
      expect(joined).toContain(normalizeEvidenceText(paragraph));
    }
    expect(joined).toContain(normalizeEvidenceText(tailMarker));
    // 投影总字数 ≥ 输入正文（不因分块丢字）。
    const inputChars = finalParagraphs.reduce((sum, value) => sum + Array.from(value).length, 0);
    const projectedChars = chunks.reduce((sum, chunk) => sum + (chunk.characterCount ?? Array.from(chunk.content ?? '').length), 0);
    expect(projectedChars).toBeGreaterThanOrEqual(inputChars);
    // 来源定位：尾段块属于第一章，locator 非空且段落范围覆盖第 10 段。
    const chapter = await client.bookChapter.findFirstOrThrow({ where: { edition: { book: { title: '尾段完整书' } } } });
    const tailChunk = chunks.find((chunk) => normalizeEvidenceText(chunk.content ?? '').includes(normalizeEvidenceText(tailMarker)));
    expect(tailChunk).toBeTruthy();
    expect(tailChunk!.chapterId).toBe(chapter.id);
    expect(tailChunk!.locator).toBeTruthy();
    expect(tailChunk!.paragraphEnd).toBe(10);
  }, 120_000);

  it('DEFECT-02 反例：同一知识点在 insufficient_evidence 前后 Mastery 状态不得变化；正常 graded 仍更新；学习日不计未评分', async () => {
    let knowledgePointId = '';
    const generator = async ({ questionCount, evidence }: { questionCount: number; evidence: Array<{ id: string; contentHash: string; chapterId: string; content: string }> }) => ({
      topic: '核心回归主题',
      questions: Array.from({ length: questionCount }, (_, index) => {
        const source = evidence[index % evidence.length];
        const quote = quoteOf(source.content);
        return { evidenceId: source.id, evidenceHash: source.contentHash, chapterId: source.chapterId, type: 'multiple_choice' as const, category: 'scenario_judgment' as const, prompt: `第 ${index + 1} 题：依据原文引文，下列哪种做法符合文意？`, options: ['证', '误'], optionExplanations: { 误: `“误”不符合原文引文“${quote}”。` }, referenceAnswer: '证', explanation: `依据原文引文“${quote}”。`, evidenceQuote: quote, scoringRule: 'exact_match' as const, difficulty: 'easy' as const, isReview: false, knowledgePointId: knowledgePointId || null };
      }),
    });
    const { client, app } = await makeFixture({ generator });
    const { book, chunks } = await seedBook(client);
    const knowledgePoint = await client.knowledgePoint.create({ data: { bookId: book.id, evidenceId: chunks[0].id, title: '证据核验', content: '依据书本证据核验作答。' } });
    knowledgePointId = knowledgePoint.id;
    const userName = '掌握度用户';
    const session = (await generateSession(app, book.id, 5, userName)).session;

    // 第一题正常答对 → mastery 建立基线。
    const first = await app.inject({ method: 'POST', url: `/learning/questions/${session.questions[0].id}/answer`, payload: { userName, answer: '证' } } as never);
    expect(first.json()).toMatchObject({ status: 'graded', score: 10, isCorrect: true });
    const user = await client.user.findFirstOrThrow({ where: { externalKey: `local:user:${userName}` } });
    const baseline = await client.knowledgeMastery.findUniqueOrThrow({ where: { userId_knowledgePointId: { userId: user.id, knowledgePointId: knowledgePoint.id } } });
    expect(baseline.appearanceCount).toBe(1);

    // 第二题证据失活 → insufficient_evidence，mastery 必须保持基线不变。
    const secondEvidence = await client.learningQuestion.findUniqueOrThrow({ where: { id: session.questions[1].id }, select: { evidenceId: true } });
    await client.bookEvidenceChunk.update({ where: { id: secondEvidence.evidenceId! }, data: { isActive: false } });
    const insufficient = await app.inject({ method: 'POST', url: `/learning/questions/${session.questions[1].id}/answer`, payload: { userName, answer: '误' } } as never);
    expect(insufficient.json()).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null });
    const after = await client.knowledgeMastery.findUniqueOrThrow({ where: { userId_knowledgePointId: { userId: user.id, knowledgePointId: knowledgePoint.id } } });
    expect(after.appearanceCount).toBe(baseline.appearanceCount);
    expect(after.correctCount).toBe(baseline.correctCount);
    expect(after.consecutiveCorrect).toBe(baseline.consecutiveCorrect);
    expect(after.recentScores).toBe(baseline.recentScores);
    expect(after.recentResults).toBe(baseline.recentResults);
    expect(after.status).toBe(baseline.status);
    // 学习日统计同样不被未评分作答计入（只含第一题的正常作答）。
    const days = await client.learningDay.findMany({ where: { userId: user.id } });
    expect(days.reduce((sum, day) => sum + day.answerCount, 0)).toBe(1);

    // 正常 graded 答案仍能正确更新 mastery（独立用户验证创建路径）。
    const followUpName = '掌握度后续用户';
    const followUp = (await generateSession(app, book.id, 5, followUpName)).session;
    const graded = await app.inject({ method: 'POST', url: `/learning/questions/${followUp.questions[0].id}/answer`, payload: { userName: followUpName, answer: '证' } } as never);
    expect(graded.json()).toMatchObject({ status: 'graded', score: 10, isCorrect: true });
    const followUpUser = await client.user.findFirstOrThrow({ where: { externalKey: `local:user:${followUpName}` } });
    const mastery = await client.knowledgeMastery.findUniqueOrThrow({ where: { userId_knowledgePointId: { userId: followUpUser.id, knowledgePointId: knowledgePoint.id } } });
    expect(mastery).toMatchObject({ appearanceCount: 1, correctCount: 1, consecutiveCorrect: 1 });
    expect(JSON.parse(mastery.recentScores)).toEqual([10]);
    expect(JSON.parse(mastery.recentResults)).toEqual([true]);
  }, 120_000);

  it('DEFECT-03 反例：首次提交评分后改答，Answer/Grade/History/Review/Mastery 保持同一首答事实；重放幂等', async () => {
    let knowledgePointId = '';
    const generator = async ({ questionCount, evidence }: { questionCount: number; evidence: Array<{ id: string; contentHash: string; chapterId: string; content: string }> }) => ({
      topic: '核心回归主题',
      questions: Array.from({ length: questionCount }, (_, index) => {
        const source = evidence[index % evidence.length];
        const quote = quoteOf(source.content);
        return { evidenceId: source.id, evidenceHash: source.contentHash, chapterId: source.chapterId, type: 'multiple_choice' as const, category: 'scenario_judgment' as const, prompt: `第 ${index + 1} 题：依据原文引文，下列哪种做法符合文意？`, options: ['证', '误'], optionExplanations: { 误: `“误”不符合原文引文“${quote}”。` }, referenceAnswer: '证', explanation: `依据原文引文“${quote}”。`, evidenceQuote: quote, scoringRule: 'exact_match' as const, difficulty: 'easy' as const, isReview: false, knowledgePointId: knowledgePointId || null };
      }),
    });
    const { client, app } = await makeFixture({ generator });
    const { book, chunks } = await seedBook(client);
    const knowledgePoint = await client.knowledgePoint.create({ data: { bookId: book.id, evidenceId: chunks[0].id, title: '一致性', content: '答题链路事实一致。' } });
    knowledgePointId = knowledgePoint.id;
    const userName = '一致性用户';
    const session = (await generateSession(app, book.id, 5, userName)).session;
    const questionId = session.questions[0].id;
    const user = await client.user.findFirstOrThrow({ where: { externalKey: `local:user:${userName}` } });
    expect(await client.knowledgeMastery.findFirst({ where: { userId: user.id, knowledgePointId: knowledgePoint.id } })).toBeNull();

    // 首次提交：答错 → grade/answer/history/review/mastery 落首答事实。
    const first = await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName, answer: '误' } } as never);
    expect(first.json()).toMatchObject({ status: 'graded', score: 0, isCorrect: false });
    const firstMastery = await client.knowledgeMastery.findUniqueOrThrow({ where: { userId_knowledgePointId: { userId: user.id, knowledgePointId: knowledgePoint.id } } });
    const firstReview = await client.reviewItem.findFirstOrThrow({ where: { userId: user.id } });
    expect(firstReview).toMatchObject({ lastResult: 'wrong', stage: 0 });

    // 同答案重放：幂等，无重复记录。
    const replay = await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName, answer: '误' } } as never);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ status: 'graded', score: 0, isCorrect: false, answer: '误' });
    expect(await client.reviewItem.count({ where: { userId: user.id } })).toBe(1);
    expect(await client.learningAnswerRecord.count({ where: { userId: user.id, questionId } })).toBe(1);

    // 改答（正确答案）：首答即终答契约 → 五个读取点保持首答事实，不得分叉。
    const changed = await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName, answer: '证' } } as never);
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ status: 'graded', score: 0, isCorrect: false, answer: '误' });
    const grade = await client.learningGradingRecord.findUniqueOrThrow({ where: { userId_questionId: { userId: user.id, questionId } } });
    expect(grade).toMatchObject({ answer: '误', score: 0, isCorrect: false });
    const answerRecord = await client.learningAnswerRecord.findUniqueOrThrow({ where: { userId_questionId_localDate: { userId: user.id, questionId, localDate: backend.service.localDateFor('Asia/Shanghai') } } });
    expect(answerRecord).toMatchObject({ answer: '误', score: 0, isCorrect: false, isFinal: true });
    const history = await app.inject({ method: 'GET', url: `/learning/history?userName=${encodeURIComponent(userName)}` } as never);
    expect(history.json().items[0]).toMatchObject({ answer: '误', score: 0, isCorrect: false });
    const result = await app.inject({ method: 'GET', url: `/learning/sessions/${session.id}/result?userName=${encodeURIComponent(userName)}` } as never);
    expect(result.json().questions[0]).toMatchObject({ status: 'graded', score: 0 });
    const attempt = await client.objectiveAnswerAttempt.findUniqueOrThrow({ where: { userId_questionId: { userId: user.id, questionId } } });
    expect(attempt).toMatchObject({ answer: '误', isCorrect: false });
    const review = await client.reviewItem.findUniqueOrThrow({ where: { id: firstReview.id } });
    expect(review).toMatchObject({ lastResult: 'wrong', stage: 0 });
    const masteryAfter = await client.knowledgeMastery.findUniqueOrThrow({ where: { userId_knowledgePointId: { userId: user.id, knowledgePointId: knowledgePoint.id } } });
    expect(masteryAfter.appearanceCount).toBe(firstMastery.appearanceCount);
    expect(masteryAfter.recentScores).toBe(firstMastery.recentScores);
    expect(masteryAfter.recentResults).toBe(firstMastery.recentResults);
    expect(masteryAfter.consecutiveCorrect).toBe(firstMastery.consecutiveCorrect);
  }, 120_000);
});
