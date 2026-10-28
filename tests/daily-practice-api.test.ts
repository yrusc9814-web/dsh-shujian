import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import type { LearningAiGenerator, LearningAiGrader } from '../backend/src/modules/learning/service.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { copySchemaTemplateTo } from './schema-template.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];

const paragraph = (character: string, count: number) => `${character.repeat(count - 1)}。`;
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

async function fixture(generator: LearningAiGenerator, grader?: LearningAiGrader) {
  const root = join(tmpdir(), `sheep-daily-practice-${randomUUID()}`);
  mkdirSync(root, { recursive: true }); roots.push(root);
  const database = join(root, 'practice.sqlite');
  copySchemaTemplateTo(database);
  const url = `file:${database.replaceAll('\\', '/')}`;
  const client = new PrismaClient({ datasources: { db: { url } } }); clients.push(client);
  const credentials = new CredentialStore(join(root, 'ai-config.json'));
  await credentials.save({ enabled: true, apiUrl: ai.url, model: ai.model, apiKey: 'fixture-key' });
  const book = await client.book.create({ data: { title: '本地练习书', normalizedTitle: '本地练习书', authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'full_text', url: 'https://fixture.test/practice', provider: 'fixture', licenseStatus: 'public_domain', accessStatus: 'available', grade: 'A', retrievalStatus: 'verified' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  const evidence = await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: paragraph('证', 600), contentHash: 'f'.repeat(64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: 600 } });
  return { client, app: buildApp({ prismaClient: client, credentialStore: credentials, learningAiGenerator: generator, learningAiGrader: grader }), book, chapter, evidence };
}

const ai = { url: 'https://unused.fixture.test/v1/chat/completions', model: 'fixture', apiKey: 'not-stored' };
const standardGenerator: LearningAiGenerator = async ({ questionCount, evidence }) => ({
  topic: '第一章证据复习',
  questions: Array.from({ length: questionCount }, (_, index) => objectiveQuestion(index, evidence[0])),
});

async function generate(app: ReturnType<typeof buildApp>, bookId: string, userName = '练习用户') {
  const response = await app.inject({ method: 'POST', url: '/learning/generate-session', payload: { userName, bookId, questionCount: 5, ai } });
  expect(response.statusCode).toBe(200);
  return response.json().session;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* SQLite release can lag on Windows. */ } }
});

describe('daily practice APIs', () => {
  it('lists eligible books, persists evidence-bound questions, and reuses daily cache', async () => {
    let calls = 0;
    const generator: LearningAiGenerator = async (input) => { calls += 1; return standardGenerator(input); };
    const { client, app, book, chapter, evidence } = await fixture(generator);
    const books = await app.inject({ method: 'GET', url: '/learning/practice-books' });
    expect(books.statusCode).toBe(200);
    expect(books.json().items).toEqual([expect.objectContaining({ id: book.id, eligibleChapterCount: 1, sourceGrades: ['A'] })]);
    const payload = { userName: '练习用户', bookId: book.id, questionCount: 5, ai };
    const generated = await app.inject({ method: 'POST', url: '/learning/generate-session', payload });
    expect(generated.statusCode).toBe(200);
    expect(generated.json().cached).toBe(false);
    expect(generated.json().session.questions).toHaveLength(5);
    expect(generated.json().session.questions[0]).not.toHaveProperty('referenceAnswer');
    expect(generated.json().session.questions[0]).toMatchObject({ chapter: { id: chapter.id }, evidence: { id: evidence.id, hash: evidence.contentHash } });
    expect(await client.learningQuestion.count()).toBe(5);
    const repeated = await app.inject({ method: 'POST', url: '/learning/generate-session', payload });
    expect(repeated.statusCode).toBe(200);
    expect(repeated.json().cached).toBe(true);
    expect(calls).toBe(1);
    const today = await app.inject({ method: 'GET', url: `/learning/sessions/today?userName=${encodeURIComponent(payload.userName)}&bookId=${book.id}&questionCount=5` });
    expect(today.statusCode).toBe(200);
    await app.close();
  });

  it('rejects invalid AI evidence without writing a session', async () => {
    const invalidGenerator: LearningAiGenerator = async ({ evidence }) => ({
      topic: '无效证据',
      questions: Array.from({ length: 5 }, (_, index) => ({ ...objectiveQuestion(index, evidence[0]), evidenceQuote: '不存在的引文内容' })),
    });
    const { client, app, book } = await fixture(invalidGenerator);
    const invalid = await app.inject({ method: 'POST', url: '/learning/generate-session', payload: { userName: '验证用户', bookId: book.id, questionCount: 5, ai } });
    expect(invalid.statusCode).toBe(422);
    expect(await client.learningSession.count()).toBe(0);
    await app.close();
  });

  it('records an objective answer and exposes the saved explanation only after submission', async () => {
    const { app, book } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '答题用户');
    const answer = await app.inject({ method: 'POST', url: `/learning/questions/${session.questions[0].id}/answer`, payload: { userName: '答题用户', answer: '误' } });
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({ isCorrect: false, score: 0, referenceAnswer: '证', optionExplanations: { 误: expect.stringContaining(quote) } });
    expect(answer.json().rationale).toContain(quote);
    const reloaded = await app.inject({ method: 'GET', url: `/learning/sessions/${session.id}?userName=${encodeURIComponent('答题用户')}` });
    expect(reloaded.json().questions[0].attempt).toMatchObject({ answer: '误', score: 0, referenceAnswer: '证' });
    await app.close();
  });

  it('uses one grading record for repeated and concurrent objective submissions', async () => {
    const { client, app, book } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '幂等用户');
    const questionId = session.questions[0].id;
    const responses = await Promise.all(Array.from({ length: 4 }, () => app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName: '幂等用户', answer: '证' } })));
    expect(responses.every((response) => response.statusCode === 200)).toBe(true);
    expect(await client.learningGradingRecord.count({ where: { questionId } })).toBe(1);
    expect(await client.objectiveAnswerAttempt.count({ where: { questionId } })).toBe(1);
    const result = await app.inject({ method: 'GET', url: `/learning/sessions/${session.id}/result?userName=${encodeURIComponent('幂等用户')}` });
    expect(result.json()).toMatchObject({ totalScore: 10, totalPossibleScore: 10, scoredCount: 1, ungradedCount: 4, notice: '临时成绩，仍有题目未完成或未评分。' });
    await app.close();
  });

  it('excludes insufficient evidence from every score statistic', async () => {
    const { client, app, book, evidence } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '证据用户');
    await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: { isActive: false } });
    const answer = await app.inject({ method: 'POST', url: `/learning/questions/${session.questions[0].id}/answer`, payload: { userName: '证据用户', answer: '证' } });
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null, rationale: '书本依据不足' });
    const result = await app.inject({ method: 'GET', url: `/learning/sessions/${session.id}/result?userName=${encodeURIComponent('证据用户')}` });
    expect(result.json()).toMatchObject({ scoredCount: 0, totalScore: 0, totalPossibleScore: 0, insufficientEvidenceCount: 1, ungradedCount: 4, objectiveAccuracy: null });
    await app.close();
  });

  it('records a subjective grading failure and allows a later retry to replace it', async () => {
    let calls = 0;
    const subjectiveGenerator: LearningAiGenerator = async ({ questionCount, evidence }) => ({
      topic: '主观题测试',
      questions: Array.from({ length: questionCount }, (_, index) => index === 0 ? {
        evidenceId: evidence[0].id,
        evidenceHash: evidence[0].contentHash,
        chapterId: evidence[0].chapterId,
        type: 'short_answer' as const,
        category: 'scenario_judgment' as const,
        prompt: '请根据正文概括主要字符。',
        options: [],
        optionExplanations: {},
        referenceAnswer: '正文主要字符是证。',
        explanation: `依据原文引文“${quote}”。`,
        evidenceQuote: quote,
        scoringRule: 'manual_reference' as const,
        difficulty: 'easy' as const,
        isReview: false,
      } : objectiveQuestion(index, evidence[0])),
    });
    const grader: LearningAiGrader = async ({ evidence }) => {
      calls += 1;
      if (calls === 1) throw new Error('temporary grader failure');
      return { status: 'graded', score: 8, rationale: '作答正确概括了证据中的核心内容。', evidenceId: evidence.id };
    };
    const { client, app, book } = await fixture(subjectiveGenerator, grader);
    const session = await generate(app, book.id, '主观用户');
    const first = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName: '主观用户', questionId: session.questions[0].id, answer: '主要字符是证。', ai } });
    expect(first.statusCode).toBe(500);
    expect(await client.learningGradingRecord.findFirst({ where: { questionId: session.questions[0].id } })).toMatchObject({ status: 'grading_failed', score: null });
    const retry = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName: '主观用户', questionId: session.questions[0].id, answer: '主要字符是证。', ai } });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ status: 'graded', score: 8, isCorrect: true });
    expect(await client.learningGradingRecord.count({ where: { questionId: session.questions[0].id } })).toBe(1);
    const result = await app.inject({ method: 'GET', url: `/learning/sessions/${session.id}/result?userName=${encodeURIComponent('主观用户')}` });
    expect(result.json()).toMatchObject({ subjectiveAverageScore: 8, totalScore: 8, scoredCount: 1, ungradedCount: 4 });
    await app.close();
  });
});
