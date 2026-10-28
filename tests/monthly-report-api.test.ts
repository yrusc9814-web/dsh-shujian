import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { localDateFor, type LearningAiGenerator, type LearningAiMonthlyAnalyzer } from '../backend/src/modules/learning/service.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { copySchemaTemplateTo } from './schema-template.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];
const ai = { url: 'https://unused.fixture.test/v1/chat/completions', model: 'fixture', apiKey: 'not-stored' };
const quote = '证证证证证证证证';

function objectiveQuestion(index: number, evidence: { id: string; contentHash: string; chapterId: string }) {
  return {
    evidenceId: evidence.id,
    evidenceHash: evidence.contentHash,
    chapterId: evidence.chapterId,
    type: 'multiple_choice' as const,
    category: (['scenario_judgment', 'best_action', 'next_action', 'error_identification', 'dialogue_response'] as const)[index % 5],
    prompt: `第 ${index + 1} 题：正文中的主要字符是什么？`,
    options: ['证', '误'],
    optionExplanations: { 误: `“误”不符合原文引文“${quote}”。` },
    referenceAnswer: '证',
    explanation: `依据原文引文“${quote}”。`,
    evidenceQuote: quote,
    scoringRule: 'exact_match' as const,
    difficulty: 'easy' as const,
    isReview: false,
  };
}

async function fixture(analyzer?: LearningAiMonthlyAnalyzer) {
  const root = join(tmpdir(), `sheep-monthly-report-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'monthly.sqlite');
  copySchemaTemplateTo(database);
  const url = `file:${database.replaceAll('\\', '/')}`;
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const credentials = new CredentialStore(join(root, 'ai-config.json'));
  await credentials.save({ enabled: true, apiUrl: ai.url, model: ai.model, apiKey: 'fixture-key' });
  const book = await client.book.create({ data: { title: '月报测试书', normalizedTitle: '月报测试书', authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'full_text', url: 'https://fixture.test/monthly', provider: 'fixture', licenseStatus: 'public_domain', accessStatus: 'available', grade: 'A', retrievalStatus: 'verified' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, orderIndex: 0, title: '第一章', availability: 'full' } });
  const evidence = await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: '证'.repeat(599) + '。', contentHash: 'f'.repeat(64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: 600 } });
  const generator: LearningAiGenerator = async ({ questionCount, evidence: eligible }) => ({ topic: '月报测试主题', questions: Array.from({ length: questionCount }, (_, index) => objectiveQuestion(index, eligible[0])) });
  const app = buildApp({ prismaClient: client, credentialStore: credentials, learningAiGenerator: generator, learningAiMonthlyAnalyzer: analyzer });
  return { client, app, book, chapter, evidence };
}

async function generate(app: ReturnType<typeof buildApp>, bookId: string, userName: string) {
  const response = await app.inject({ method: 'POST', url: '/learning/generate-session', payload: { userName, bookId, questionCount: 5, ai } });
  expect(response.statusCode).toBe(200);
  return response.json().session;
}

async function answer(app: ReturnType<typeof buildApp>, questionId: string, userName: string, value: string) {
  const response = await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName, answer: value } });
  expect(response.statusCode).toBe(200);
  return response.json();
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* SQLite release can lag on Windows. */ }
  }
});

describe('monthly report and legacy compatibility APIs', () => {
  it('calculates score denominator, review accuracy, evidence rate, and calendar from formal records', async () => {
    const { client, app, book } = await fixture();
    const userName = '月报用户';
    const session = await generate(app, book.id, userName);
    await answer(app, session.questions[0].id, userName, '证');
    await answer(app, session.questions[1].id, userName, '误');
    const user = await client.user.findUniqueOrThrow({ where: { externalKey: 'local:user:月报用户' } });
    await client.learningAnswerRecord.update({ where: { userId_questionId_localDate: { userId: user.id, questionId: session.questions[1].id, localDate: localDateFor('Asia/Shanghai') } }, data: { source: 'review' } });

    const month = localDateFor('Asia/Shanghai').slice(0, 7);
    const response = await app.inject({ method: 'GET', url: `/learning/monthly-report?userName=${encodeURIComponent(userName)}&month=${month}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      month,
      metrics: { learningDays: 1, completedPracticeCount: 1, answerCount: 2, averageScore: 0.5, reviewAccuracy: 0 },
      books: [expect.objectContaining({ formal: 2, validEvidence: 2, evidenceQuestionRate: 1, evidenceTargetMet: true })],
    });
    expect(response.json().calendar).toEqual([expect.objectContaining({ date: localDateFor('Asia/Shanghai'), answered: 2, sessions: 1 })]);
    await app.close();
  });

  it('marks cached analysis stale after source facts change and confirms plan explicitly', async () => {
    let calls = 0;
    const analyzer: LearningAiMonthlyAnalyzer = async ({ report }) => {
      calls += 1;
      expect(report).not.toHaveProperty('apiKey');
      return { progress: '完成一次正式练习', stableAbility: '核心理解', weakPoint: '情景判断', errorPattern: '暂无', nextMonthFocus: '继续练习', bookSuggestion: '继续当前书籍', practiceSuggestion: '每周练习一次', plan: { focus: ['核心理解'], weeklyQuestionCount: 10, difficulty: 'easy' } };
    };
    const { app, book } = await fixture(analyzer);
    const userName = '分析用户';
    const session = await generate(app, book.id, userName);
    await answer(app, session.questions[0].id, userName, '证');
    const month = localDateFor('Asia/Shanghai').slice(0, 7);

    const generated = await app.inject({ method: 'POST', url: '/learning/monthly-report/analysis', payload: { userName, month, ai } });
    expect(generated.statusCode).toBe(200);
    expect(calls).toBe(1);
    const direct = await app.inject({ method: 'GET', url: `/learning/monthly-report?userName=${encodeURIComponent(userName)}&month=${month}` });
    expect(direct.json()).toMatchObject({ analysisStatus: 'current', analysis: { progress: '完成一次正式练习' }, nextMonthPlan: { confirmedAt: null } });

    const confirmed = await app.inject({ method: 'POST', url: '/learning/monthly-report/plan-confirmation', payload: { userName, month, confirmed: true } });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().nextMonthPlan.confirmedAt).toBeTruthy();

    await answer(app, session.questions[1].id, userName, '误');
    const stale = await app.inject({ method: 'GET', url: `/learning/monthly-report?userName=${encodeURIComponent(userName)}&month=${month}` });
    expect(stale.json()).toMatchObject({ analysisStatus: 'pending_update', analysis: { progress: '完成一次正式练习' } });
    expect(stale.json().nextMonthPlan.confirmedAt).toBeTruthy();
    await app.close();
  });

  it('imports legacy books, notes, and quotes idempotently without touching formal records', async () => {
    const { client, app } = await fixture();
    const payload = {
      userName: '旧数据用户',
      books: [{ id: 'old-book-1', title: '旧书', author: '旧作者', totalPages: 100, readPages: 40, status: 'reading', startDate: '2025-01-01', planEnd: '2025-02-01', rating: 4 }],
      notes: [{ id: 'old-note-1', bookId: 'old-book-1', title: '旧笔记', chapter: '第一章', content: '旧笔记内容', thought: '旧想法', tags: ['长期主义'] }],
      quotes: [{ id: 'old-quote-1', bookId: 'old-book-1', text: '旧金句', chapter: '第一章', page: '12', feeling: '很受启发' }],
    };
    const first = await app.inject({ method: 'POST', url: '/learning/legacy-reading/import', payload });
    expect(first.statusCode).toBe(200);
    expect(first.json().books).toHaveLength(1);
    const second = await app.inject({ method: 'POST', url: '/learning/legacy-reading/import', payload });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ books: [expect.objectContaining({ legacyId: 'old-book-1', readPages: 40 })], notes: [expect.objectContaining({ legacyId: 'old-note-1', tags: ['长期主义'], bookTitle: '旧书' })], quotes: [expect.objectContaining({ legacyId: 'old-quote-1', bookTitle: '旧书' })] });
    expect(await client.legacyBook.count()).toBe(1);
    expect(await client.legacyReadingNote.count()).toBe(1);
    expect(await client.legacyQuote.count()).toBe(1);
    await app.close();
  });
});
