import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { addLocalDays, localDateFor, nextReviewDate, reviewIntervalForStage, type LearningAiGenerator, type LearningAiGrader } from '../backend/src/modules/learning/service.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { copySchemaTemplateTo } from './schema-template.js';

const roots: string[] = [];
const clients: PrismaClient[] = [];
const ai = { url: 'https://unused.fixture.test/v1/chat/completions', model: 'fixture', apiKey: 'not-stored' };
const quote = '证证证证证证证证';

function objectiveQuestion(index: number, evidence: { id: string; contentHash: string; chapterId: string }, overrides: Record<string, unknown> = {}) {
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
    ...overrides,
  };
}

async function fixture(generator: LearningAiGenerator, grader?: LearningAiGrader) {
  const root = join(tmpdir(), `sheep-review-learning-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'review.sqlite');
  copySchemaTemplateTo(database);
  const url = `file:${database.replaceAll('\\', '/')}`;
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const credentials = new CredentialStore(join(root, 'ai-config.json'));
  await credentials.save({ enabled: true, apiUrl: ai.url, model: ai.model, apiKey: 'fixture-key' });
  const book = await client.book.create({ data: { title: '复习测试书', normalizedTitle: '复习测试书', authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'full_text', url: `https://fixture.test/review/${book.id}`, provider: 'fixture', licenseStatus: 'public_domain', accessStatus: 'available', grade: 'A', retrievalStatus: 'verified' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, orderIndex: 0, title: '第一章', availability: 'full' } });
  const evidence = await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: '证'.repeat(599) + '。', contentHash: 'f'.repeat(64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: 600 } });
  return { client, credentials, app: buildApp({ prismaClient: client, credentialStore: credentials, learningAiGenerator: generator, learningAiGrader: grader }), book, chapter, evidence };
}

const standardGenerator: LearningAiGenerator = async ({ questionCount, evidence, reviewEvidenceIds }) => ({
  topic: '第一章复习',
  questions: Array.from({ length: questionCount }, (_, index) => objectiveQuestion(index, evidence[0], index < Math.min(Math.round(questionCount * 0.2), reviewEvidenceIds.length) ? { isReview: true } : {})),
});

async function generate(app: ReturnType<typeof buildApp>, bookId: string, userName = '复习用户', questionCount = 5) {
  const response = await app.inject({ method: 'POST', url: '/learning/generate-session', payload: { userName, bookId, questionCount, ai } });
  expect(response.statusCode).toBe(200);
  return response.json().session;
}

async function createSubjectiveGenerator(index: number): Promise<LearningAiGenerator> {
  return async ({ questionCount, evidence }) => ({
    topic: '主观题复习',
    questions: Array.from({ length: questionCount }, (_, item) => item === index ? {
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
    } : objectiveQuestion(item, evidence[0])
    ),
  });
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* SQLite release can lag on Windows. */ }
  }
});

describe('review and learning history APIs', () => {
  it('creates one review item for an objective mistake and keeps knowledge-point-null questions out of mastery', async () => {
    const { client, app, book } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '错题用户');
    const questionId = session.questions[0].id;
    const response = await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName: '错题用户', answer: '误' } });
    expect(response.statusCode).toBe(200);
    expect(await client.reviewItem.count({ where: { user: { externalKey: 'local:user:错题用户' } } })).toBe(1);
    expect(await client.learningAnswerRecord.count({ where: { questionId } })).toBe(1);
    expect(await client.knowledgeMastery.count({ where: { user: { externalKey: 'local:user:错题用户' } } })).toBe(0);
    await app.close();
  });

  it('does not enqueue insufficient evidence and allows a failed subjective grade to retry', async () => {
    let calls = 0;
    const grader: LearningAiGrader = async ({ evidence }) => {
      calls += 1;
      if (calls === 1) throw new Error('temporary failure');
      return { status: 'graded', score: 5, rationale: `评分依据“${quote}”。`, evidenceId: evidence.id, dimensionScores: { comprehension: 5, reasoning: 8 } };
    };
    const { client, app, book, evidence } = await fixture(await createSubjectiveGenerator(0), grader);
    const session = await generate(app, book.id, '主观用户');
    const questionId = session.questions[0].id;
    const first = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName: '主观用户', questionId, answer: '主要字符是证。', ai } });
    expect(first.statusCode).toBe(500);
    expect(await client.learningAnswerRecord.count({ where: { questionId } })).toBe(0);
    const retry = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName: '主观用户', questionId, answer: '主要字符是证。', ai } });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ status: 'graded', score: 5 });
    expect(await client.reviewItem.count({ where: { user: { externalKey: 'local:user:主观用户' } } })).toBe(1);
    const objectiveSession = await generate(app, book.id, '证据用户');
    await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: { isActive: false } });
    const insufficient = await app.inject({ method: 'POST', url: `/learning/questions/${objectiveSession.questions[1].id}/answer`, payload: { userName: '证据用户', answer: '误' } });
    expect(insufficient.statusCode).toBe(200);
    expect(insufficient.json()).toMatchObject({ status: 'insufficient_evidence', score: null });
    expect(await client.reviewItem.count({ where: { user: { externalKey: 'local:user:证据用户' } } })).toBe(0);
    await app.close();
  });

  it('is idempotent for repeated and concurrent objective submissions', async () => {
    const { client, app, book } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '并发用户');
    const questionId = session.questions[0].id;
    const responses = await Promise.all(Array.from({ length: 5 }, () => app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName: '并发用户', answer: '误' } })));
    expect(responses.every((item) => item.statusCode === 200)).toBe(true);
    expect(await client.reviewItem.count({ where: { user: { externalKey: 'local:user:并发用户' } } })).toBe(1);
    expect(await client.learningAnswerRecord.count({ where: { questionId } })).toBe(1);
    expect((await client.reviewItem.findFirstOrThrow({ where: { user: { externalKey: 'local:user:并发用户' } } })).reviewCount).toBe(0);
    await app.close();
  });

  it('keeps different concurrent answers and later-day ordinary replays on one final fact', async () => {
    const { client, app, book, evidence } = await fixture(standardGenerator);
    const point = await client.knowledgePoint.create({ data: { bookId: book.id, evidenceId: evidence.id, title: '并发一致性', content: '并发结果只记录一次' } });
    const session = await generate(app, book.id, '并发终答');
    const questionId = session.questions[0].id;
    await client.learningQuestion.update({ where: { id: questionId }, data: { knowledgePointId: point.id } });
    const responses = await Promise.all(['误', '证', '误', '证'].map((answer) => app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName: '并发终答', answer } })));
    expect(responses.every((response) => response.statusCode === 200)).toBe(true);
    const grade = await client.learningGradingRecord.findFirstOrThrow({ where: { questionId } });
    expect(responses.map((response) => response.json())).toEqual(responses.map(() => expect.objectContaining({ answer: grade.answer, score: grade.score, isCorrect: grade.isCorrect })));
    expect(await client.learningAnswerRecord.count({ where: { questionId } })).toBe(1);
    expect(await client.knowledgeMastery.findFirstOrThrow({ where: { knowledgePointId: point.id } })).toMatchObject({ appearanceCount: 1 });
    const original = await client.learningAnswerRecord.findFirstOrThrow({ where: { questionId } });
    await client.learningAnswerRecord.update({ where: { id: original.id }, data: { localDate: addLocalDays(localDateFor('Asia/Shanghai'), -1) } });
    const changed = await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName: '并发终答', answer: grade.answer === '误' ? '证' : '误' } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ answer: grade.answer, score: grade.score, isCorrect: grade.isCorrect });
    expect(await client.learningGradingRecord.findFirstOrThrow({ where: { questionId } })).toEqual(grade);
    expect(await client.objectiveAnswerAttempt.findFirstOrThrow({ where: { questionId } })).toMatchObject({ answer: grade.answer, isCorrect: grade.isCorrect });
    expect(await client.learningAnswerRecord.count({ where: { questionId } })).toBe(1);
    const history = await app.inject({ method: 'GET', url: '/learning/history?userName=' + encodeURIComponent('并发终答') });
    expect(history.json().items[0]).toMatchObject({ answer: grade.answer, score: grade.score, isCorrect: grade.isCorrect });
    expect(await client.reviewItem.count({ where: { originalQuestionId: questionId } })).toBe(grade.isCorrect ? 0 : 1);
    await app.close();
  });

  it('does not call the subjective grader again for a final answer', async () => {
    let calls = 0;
    const grader: LearningAiGrader = async ({ evidence }) => {
      calls += 1;
      if (calls > 1) throw new Error('replay must not invoke AI');
      return { status: 'graded', score: 8, rationale: `评分依据“${quote}”。`, evidenceId: evidence.id, dimensionScores: {} };
    };
    const { app, book, credentials } = await fixture(await createSubjectiveGenerator(0), grader);
    const session = await generate(app, book.id, '主观终答');
    const questionId = session.questions[0].id;
    const first = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName: '主观终答', questionId, answer: '证', ai } });
    expect(first.statusCode).toBe(200);
    await credentials.save({ enabled: false, apiUrl: ai.url, model: ai.model, apiKey: '' });
    const replay = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName: '主观终答', questionId, answer: '改答', ai } });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(calls).toBe(1);
    await app.close();
  });

  it.each(['inactive', 'hash'] as const)('rejects in-flight subjective evidence %s without mastery or performance changes', async (change) => {
    let client: PrismaClient;
    const grader: LearningAiGrader = async ({ evidence }) => {
      await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: change === 'inactive' ? { isActive: false } : { contentHash: 'e'.repeat(64) } });
      return { status: 'graded', score: 9, rationale: `评分依据“${quote}”。`, evidenceId: evidence.id, dimensionScores: {} };
    };
    const fixtureResult = await fixture(await createSubjectiveGenerator(0), grader);
    client = fixtureResult.client;
    const { app, book, evidence } = fixtureResult;
    const point = await client.knowledgePoint.create({ data: { bookId: book.id, evidenceId: evidence.id, title: '未评分知识点', content: '证据失效不计表现' } });
    const session = await generate(app, book.id, '在途证据');
    const questionId = session.questions[0].id;
    await client.learningQuestion.update({ where: { id: questionId }, data: { knowledgePointId: point.id } });
    const response = await app.inject({ method: 'POST', url: '/learning/grade-subjective', payload: { userName: '在途证据', questionId, answer: '证', ai } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null });
    const user = await client.user.findFirstOrThrow({ where: { externalKey: 'local:user:在途证据' } });
    expect(await client.knowledgeMastery.count({ where: { userId: user.id } })).toBe(0);
    expect(await client.reviewItem.count({ where: { userId: user.id } })).toBe(0);
    expect(await client.learningDay.count({ where: { userId: user.id } })).toBe(0);
    const monthly = await app.inject({ method: 'GET', url: '/learning/monthly-report?userName=' + encodeURIComponent('在途证据') });
    expect(monthly.json().metrics).toMatchObject({ learningDays: 0, completedPracticeCount: 0, answerCount: 0, averageScore: null });
    expect(monthly.json().books).toEqual([]);
    expect(await client.learningAnswerRecord.findFirstOrThrow({ where: { questionId } })).toMatchObject({ status: 'insufficient_evidence', score: null });
    const allHistory = await app.inject({ method: 'GET', url: '/learning/history?userName=' + encodeURIComponent('在途证据') });
    const scoredHistory = await app.inject({ method: 'GET', url: '/learning/history?userName=' + encodeURIComponent('在途证据') + '&gradedOnly=true' });
    expect(allHistory.json().total).toBe(1);
    expect(scoredHistory.json()).toMatchObject({ total: 0, items: [] });
    await app.close();
  });

  it.each(['inactive', 'hash'] as const)('preserves review invalid-evidence rejection after a same-day final %s', async (change) => {
    const { client, app, book, evidence } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '复习证据终答');
    const questionId = session.questions[0].id;
    await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName: '复习证据终答', answer: '误' } });
    const review = await client.reviewItem.findFirstOrThrow({ where: { originalQuestionId: questionId } });
    await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: change === 'inactive' ? { isActive: false } : { contentHash: 'e'.repeat(64) } });
    const response = await app.inject({ method: 'POST', url: `/reviews/${review.id}/answer`, payload: { userName: '复习证据终答', answer: '证' } });
    expect(response.statusCode).toBe(422);
    expect(await client.reviewItem.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ status: 'paused', pauseReason: '原书依据已失效', stage: 0 });
    expect(await client.learningGradingRecord.findFirstOrThrow({ where: { questionId } })).toMatchObject({ answer: '误', score: 0 });
    await app.close();
  });

  it('implements 2/4/7/14 day intervals and stage rollback', () => {
    expect(reviewIntervalForStage(0)).toBe(2);
    expect(reviewIntervalForStage(1)).toBe(4);
    expect(reviewIntervalForStage(2)).toBe(7);
    expect(reviewIntervalForStage(3)).toBe(14);
    expect(nextReviewDate('2026-07-30', 0)).toBe('2026-08-01');
    expect(nextReviewDate('2026-07-30', 1)).toBe('2026-08-03');
    expect(nextReviewDate('2026-07-30', 2)).toBe('2026-08-06');
    expect(nextReviewDate('2026-07-30', 3)).toBe('2026-08-13');
    expect(addLocalDays('2026-08-01', -2)).toBe('2026-07-30');
  });

  it('isolates review items and history by user, supports pause/resume, and reports invalid evidence', async () => {
    const { client, app, book, evidence } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '用户甲');
    const questionId = session.questions[0].id;
    await app.inject({ method: 'POST', url: `/learning/questions/${questionId}/answer`, payload: { userName: '用户甲', answer: '误' } });
    const item = await client.reviewItem.findFirstOrThrow({ where: { user: { externalKey: 'local:user:用户甲' } } });
    const hidden = await app.inject({ method: 'POST', url: `/reviews/${item.id}/pause`, payload: { userName: '用户乙' } });
    expect(hidden.statusCode).toBe(404);
    const paused = await app.inject({ method: 'POST', url: `/reviews/${item.id}/pause`, payload: { userName: '用户甲' } });
    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toMatchObject({ status: 'paused', pauseReason: '用户暂停复习' });
    await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: { contentHash: 'e'.repeat(64) } });
    const resumed = await app.inject({ method: 'POST', url: `/reviews/${item.id}/resume`, payload: { userName: '用户甲' } });
    expect(resumed.statusCode).toBe(422);
    expect((await client.reviewItem.findUniqueOrThrow({ where: { id: item.id } })).status).toBe('paused');
    const history = await app.inject({ method: 'GET', url: `/learning/history?userName=${encodeURIComponent('用户甲')}&source=new&result=incorrect` });
    expect(history.statusCode).toBe(200);
    expect(history.json()).toMatchObject({ total: 1, items: [expect.objectContaining({ source: 'new', isCorrect: false })] });
    const otherHistory = await app.inject({ method: 'GET', url: `/learning/history?userName=${encodeURIComponent('用户乙')}` });
    expect(otherHistory.statusCode).toBe(200);
    expect(otherHistory.json().total).toBe(0);
    await app.close();
  });

  it('lists due reviews before overdue reviews and persists learning days', async () => {
    const { client, app, book } = await fixture(standardGenerator);
    const session = await generate(app, book.id, '调度用户');
    const first = session.questions[0].id;
    await app.inject({ method: 'POST', url: `/learning/questions/${first}/answer`, payload: { userName: '调度用户', answer: '误' } });
    const item = await client.reviewItem.findFirstOrThrow({ where: { user: { externalKey: 'local:user:调度用户' } } });
    await client.reviewItem.update({ where: { id: item.id }, data: { nextReviewDate: '2026-07-29' } });
    const today = await app.inject({ method: 'GET', url: `/reviews/today?userName=${encodeURIComponent('调度用户')}` });
    expect(today.statusCode).toBe(200);
    expect(today.json()).toMatchObject({ overdueCount: 1, dueCount: 0, items: [expect.objectContaining({ id: item.id })] });
    const day = await client.learningDay.findFirstOrThrow({ where: { user: { externalKey: 'local:user:调度用户' } } });
    expect(day.answerCount).toBe(1);
    expect(day.newAnswerCount).toBe(1);
    await app.close();
  });

  it('returns mastery and path data without fabricating an empty knowledge point', async () => {
    const { client, app, book, chapter } = await fixture(standardGenerator);
    const point = await client.knowledgePoint.create({ data: { bookId: book.id, evidenceId: (await client.bookEvidenceChunk.findFirstOrThrow()).id, title: '核心知识点', content: '核心内容' } });
    const session = await generate(app, book.id, '掌握用户');
    await client.learningQuestion.update({ where: { id: session.questions[0].id }, data: { knowledgePointId: point.id } });
    await app.inject({ method: 'POST', url: `/learning/questions/${session.questions[0].id}/answer`, payload: { userName: '掌握用户', answer: '证' } });
    const mastery = await app.inject({ method: 'GET', url: `/knowledge/mastery?userName=${encodeURIComponent('掌握用户')}` });
    expect(mastery.statusCode).toBe(200);
    expect(mastery.json().items).toEqual([expect.objectContaining({ knowledgePointId: point.id, status: 'learning' })]);
    const path = await app.inject({ method: 'GET', url: `/learning/path?userName=${encodeURIComponent('掌握用户')}&bookId=${book.id}` });
    expect(path.statusCode).toBe(200);
    expect(path.json().items).toEqual([expect.objectContaining({
      book: expect.objectContaining({ id: book.id }),
      chapterIds: [chapter.id],
      currentChapterId: chapter.id,
      chapters: [expect.objectContaining({ id: chapter.id, number: 1, title: '第一章' })],
      currentChapter: expect.objectContaining({ id: chapter.id, number: 1, title: '第一章' }),
    })]);
    await client.learningPath.update({ where: { userId_bookId: { userId: (await client.user.findFirstOrThrow({ where: { externalKey: 'local:user:掌握用户' } })).id, bookId: book.id } }, data: { chapterIds: JSON.stringify([chapter.id, 'missing-chapter-id']), currentChapterId: 'missing-chapter-id' } });
    const missingChapter = await app.inject({ method: 'GET', url: `/learning/path?userName=${encodeURIComponent('掌握用户')}&bookId=${book.id}` });
    expect(missingChapter.statusCode).toBe(200);
    expect(missingChapter.json().items[0]).toMatchObject({ currentChapter: { id: 'missing-chapter-id', number: null, title: '章节信息不可用' }, chapters: [expect.objectContaining({ id: chapter.id, title: '第一章' }), { id: 'missing-chapter-id', number: null, title: '章节信息不可用' }] });
    await app.close();
  });
});
