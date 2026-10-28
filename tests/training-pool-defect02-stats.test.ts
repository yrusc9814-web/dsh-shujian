import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { cleanupLearningFixtures, learningFixture } from './learning-test-fixture.js';
import { extendPracticeBooks } from '../backend/src/modules/learning/training-pool/books.js';
import { practiceUser } from '../backend/src/modules/learning/service.js';
import { getTrainingRun, startTrainingRun, trainingRunSummary } from '../backend/src/modules/learning/training-pool/runs.js';

/**
 * DEFECT02 训练池统计口径反例（真实临时 SQLite + 注入 PrismaClient，零 fixture 伪造）。
 *
 * 冻结契约：
 * - 只有 status='graded' 且 score 非null 的评分才是真正有效评分，参与表现/成绩统计。
 * - insufficient_evidence（score=null）/ grading_failed 保留作答历史，不计入成绩、表现统计。
 * - 字段语义区分：
 *   · extendPracticeBooks.learnedCount（学习进度）= 表现统计口径 → 只计有效评分作答；
 *   · extendPracticeBooks.lastLearnedAt（最近学习时间）= 作答历史完成状态（“继续学习”定位）→ 保留全部已落库作答；
 *   · RunView.answered / run.answeredCount = 本次训练作答完成状态（与 startTrainingRun 防重选题一致）→ 保留全部终态；
 *   · trainingRunSummary.answeredCount / correctCount / accuracy / subjectiveAverageScore = 成绩口径 → 只计有效评分。
 * - 前端成长数据（今日完成 / 连续学习 / 学习趋势）只统计有效评分作答（v3ScoredHistoryItem）。
 */

afterEach(cleanupLearningFixtures);

async function seedBookScaffold(client: PrismaClient, title: string) {
  const book = await client.book.create({ data: { title, normalizedTitle: title, authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'local', url: `https://fixture.test/${encodeURIComponent(title)}`, provider: 'fixture', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified', metadata: '{}' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  const evidence = await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: '依据原文：暂停讨论，重建安全感。', contentHash: randomUUID(), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: 16 } });
  return { book, chapter, evidence };
}

async function seedPoolWithQuestions(client: PrismaClient, userId: string, scaffold: Awaited<ReturnType<typeof seedBookScaffold>>, count: number) {
  const pool = await client.bookTrainingPool.create({ data: { userId, bookId: scaffold.book.id, status: 'ready', targetCount: count, readyCount: count } });
  const questions = [];
  for (let index = 0; index < count; index += 1) {
    questions.push(await client.poolQuestion.create({ data: { poolId: pool.id, bookId: scaffold.book.id, chapterId: scaffold.chapter.id, evidenceId: scaffold.evidence.id, evidenceHash: scaffold.evidence.contentHash, sequence: index + 1, type: 'multiple_choice', category: 'best_action', prompt: `第 ${index + 1} 题`, referenceAnswer: '暂停讨论，重建安全感', explanation: '依据原文，应优先重建安全感。', scoringRule: 'exact_match', difficulty: 'easy' } }));
  }
  return { pool, questions };
}

describe('DEFECT02 extendPracticeBooks 书架统计口径', () => {
  it('learnedCount 只计有效评分作答（graded 且 score 非null，score=0 也算）；lastLearnedAt 保留全部作答历史', async () => {
    const { client } = await learningFixture();
    const user = await practiceUser(client, '进度统计用户');
    const scaffold = await seedBookScaffold(client, '进度书');
    const { pool, questions } = await seedPoolWithQuestions(client, user.id, scaffold, 3);
    await client.poolAnswerRecord.createMany({ data: [
      { userId: user.id, poolQuestionId: questions[0].id, poolId: pool.id, bookId: scaffold.book.id, chapterId: scaffold.chapter.id, localDate: '2026-10-01', timezone: 'Asia/Shanghai', questionType: 'multiple_choice', answer: '暂停', score: 10, isCorrect: true, status: 'graded', answeredAt: new Date('2026-10-01T10:00:00.000Z') },
      // score=0 的答错记录同样是有效评分，必须计入学习进度。
      { userId: user.id, poolQuestionId: questions[1].id, poolId: pool.id, bookId: scaffold.book.id, chapterId: scaffold.chapter.id, localDate: '2026-10-02', timezone: 'Asia/Shanghai', questionType: 'multiple_choice', answer: '继续说服', score: 0, isCorrect: false, status: 'graded', answeredAt: new Date('2026-10-02T10:00:00.000Z') },
      // insufficient_evidence（score=null）：保留作答历史（推进 lastLearnedAt），但不得计入 learnedCount。
      { userId: user.id, poolQuestionId: questions[2].id, poolId: pool.id, bookId: scaffold.book.id, chapterId: scaffold.chapter.id, localDate: '2026-10-03', timezone: 'Asia/Shanghai', questionType: 'multiple_choice', answer: '不确定', score: null, isCorrect: null, status: 'insufficient_evidence', answeredAt: new Date('2026-10-03T10:00:00.000Z') },
    ] });
    const [view] = await extendPracticeBooks(client, [{ id: scaffold.book.id }], user.id);
    expect(view.learnedCount).toBe(2);
    expect(view.lastLearnedAt).toBe(new Date('2026-10-03T10:00:00.000Z').toISOString());
  });

  it('没有作答的书与未登录调用保持默认值', async () => {
    const { client } = await learningFixture();
    const user = await practiceUser(client, '空统计用户');
    const scaffold = await seedBookScaffold(client, '空统计书');
    await seedPoolWithQuestions(client, user.id, scaffold, 1);
    const [view] = await extendPracticeBooks(client, [{ id: scaffold.book.id }], user.id);
    expect(view.learnedCount).toBe(0);
    expect(view.lastLearnedAt).toBeNull();
    // 未登录（无 userId）：不读取任何用户作答，用户字段为默认值。
    const [anonymous] = await extendPracticeBooks(client, [{ id: scaffold.book.id }]);
    expect(anonymous.learnedCount).toBe(0);
    expect(anonymous.lastLearnedAt).toBeNull();
  });
});

describe('DEFECT02 训练运行 成绩口径 vs 作答完成状态', () => {
  it('trainingRunSummary 只按 graded 且 score 非null 统计；RunView.answered/answeredCount 保留全部终态作答', async () => {
    const { client } = await learningFixture();
    const userName = '运行统计用户';
    const user = await practiceUser(client, userName);
    const scaffold = await seedBookScaffold(client, '运行书');
    const { questions } = await seedPoolWithQuestions(client, user.id, scaffold, 5);
    // 第 3 题改为主观题，覆盖 subjectiveAverageScore 口径。
    await client.poolQuestion.update({ where: { id: questions[2].id }, data: { scoringRule: 'manual_reference' } });
    const started = await startTrainingRun(client, { userName, bookId: scaffold.book.id, count: 5 });
    const runId = started.run.id;
    const outcomes = [
      { question: questions[0], status: 'graded', score: 10, isCorrect: true },
      { question: questions[1], status: 'graded', score: 0, isCorrect: false },
      { question: questions[2], status: 'graded', score: 8, isCorrect: true },
      { question: questions[3], status: 'insufficient_evidence', score: null, isCorrect: null },
      { question: questions[4], status: 'grading_failed', score: null, isCorrect: null },
    ];
    for (const outcome of outcomes) {
      await client.poolGradingRecord.create({ data: { userId: user.id, poolQuestionId: outcome.question.id, poolId: outcome.question.poolId, answer: '我的作答', score: outcome.score, isCorrect: outcome.isCorrect, status: outcome.status, rationale: outcome.status === 'graded' ? '有效评分' : '未完成有效评分', referenceAnswerSnapshot: outcome.question.referenceAnswer, rubricSnapshot: '', evidenceIdSnapshot: scaffold.evidence.id, evidenceHashSnapshot: scaffold.evidence.contentHash } });
    }
    // 成绩口径：insufficient_evidence 与 grading_failed 均不计入 answeredCount / correctCount / accuracy。
    const summary = await trainingRunSummary(client, runId, userName);
    expect(summary).toMatchObject({ total: 5, answeredCount: 3, skippedCount: 0, correctCount: 2, accuracy: 2 / 3, subjectiveAverageScore: 8 });
    // 作答完成状态：运行视图保留全部已落库作答（含 insufficient_evidence / grading_failed），
    // 与 startTrainingRun 防重选题一致；未评分条目仍出现在 answered 历史中。
    const view = await getTrainingRun(client, runId, userName);
    expect(view.run.answeredCount).toBe(5);
    expect(view.answered).toHaveLength(5);
    expect(view.answered.find((item) => item.poolQuestionId === questions[3].id)).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null });
    expect(view.answered.find((item) => item.poolQuestionId === questions[4].id)).toMatchObject({ status: 'grading_failed', score: null });
  });
});

/** 从 frontend/index.html 按花括号配对提取真实函数源码（被测的是线上文件本身，不是复制品）。 */
function extractFrontendFunction(source: string, name: string): string {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`frontend/index.html 缺少函数 ${name}`);
  let depth = 0;
  for (let index = source.indexOf('{', start); index >= 0 && index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`frontend/index.html 中 ${name} 花括号不配对`);
}

describe('DEFECT02 前端成长统计口径（提取真实 index.html 函数）', () => {
  it('v3ScoredHistoryItem 只认 graded 且 score 非null；今日完成/连续学习不得计入未评分作答', () => {
    const html = readFileSync(join(process.cwd(), 'frontend', 'index.html'), 'utf8');
    const context: Record<string, unknown> = { todayStr: () => '2026-10-10' };
    vm.createContext(context);
    vm.runInContext(`${extractFrontendFunction(html, 'v3ScoredHistoryItem')}\n${extractFrontendFunction(html, 'v3HistoryStreak')}`, context);
    const isScored = context.v3ScoredHistoryItem as (item: unknown) => boolean;
    const streak = context.v3HistoryStreak as (items: unknown[]) => number;
    // 谓词口径：score=0 是有效评分；insufficient_evidence / grading_failed / score=null / 缺失记录一律无效。
    expect(isScored({ status: 'graded', score: 10 })).toBe(true);
    expect(isScored({ status: 'graded', score: 0 })).toBe(true);
    expect(isScored({ status: 'graded', score: null })).toBe(false);
    expect(isScored({ status: 'insufficient_evidence', score: null })).toBe(false);
    expect(isScored({ status: 'grading_failed', score: null })).toBe(false);
    expect(isScored({ localDate: '2026-10-10' })).toBe(false);
    expect(isScored(null)).toBe(false);
    // 反例：今天只有未评分作答、昨天有有效评分 → 今日完成 1、连续学习 0（未评分不得充当学习日）。
    const raw = [
      { localDate: '2026-10-10', status: 'insufficient_evidence', score: null },
      { localDate: '2026-10-09', status: 'graded', score: 8 },
      { localDate: '2026-10-08', status: 'graded', score: 0 },
    ];
    const scored = raw.filter(isScored);
    expect(scored).toHaveLength(2);
    expect(streak(scored)).toBe(0);
    // 正例：连续三天有效评分（含 score=0）→ 连续学习 3 天。
    expect(streak([{ localDate: '2026-10-10', status: 'graded', score: 5 }, ...scored])).toBe(3);
  });
});
