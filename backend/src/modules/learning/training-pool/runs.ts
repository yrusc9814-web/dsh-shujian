import type { PrismaClient } from '@prisma/client';
import { LearningRequestError } from '../errors.js';
import { practiceUser } from '../service.js';
import type { LearningAiGrader } from '../service.js';
import type { LearningAiClient } from '../ai-client.js';
import { gradePoolQuestion, loadOwnedPoolQuestion, poolGradingResponse, type LoadedPoolQuestion } from './grading.js';

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'P2002');
}
import { parseBookMetadata } from './books.js';

/**
 * 训练运行（TrainingRun）生命周期：
 * 开始训练 / 恢复 / 答题 / 下一题 / 跳过 / 统计 / 首页聚合。
 *
 * 红线：
 * - 题目响应（currentQuestion）绝不返回 referenceAnswer / scoringRule / explanation / optionExplanations。
 * - 答题响应（answer）绝不返回 referenceAnswer / scoringRule。
 */

const parseArray = (value: string | null | undefined): string[] => {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
};

function firstQuote(value: string | null | undefined): string | null {
  const quotes = parseArray(value);
  return quotes[0] ?? null;
}

/** 公开题目形状：无答案字段。 */
export function publicPoolQuestion(q: LoadedPoolQuestion) {
  return {
    id: q.id,
    sequence: q.sequence,
    type: q.type,
    category: q.category,
    prompt: q.prompt,
    scenario: q.scenario ?? null,
    options: parseArray(q.options),
    difficulty: q.difficulty,
    isReview: q.isReview,
    knowledgePointId: q.knowledgePointId ?? null,
    chapter: q.chapter ? { id: q.chapter.id, number: q.chapter.number, title: q.chapter.title } : null,
    evidence: q.evidence ? { id: q.evidenceId, sourceGrade: q.sourceGrade } : null,
    sourceQuote: firstQuote(q.sourceQuotes),
  };
}

export interface RunView {
  run: {
    id: string;
    poolId: string;
    bookId: string;
    status: string;
    cursor: number;
    total: number;
    answeredCount: number;
    skippedCount: number;
    startedAt: Date;
    completedAt: Date | null;
  };
  currentQuestion: ReturnType<typeof publicPoolQuestion> | null;
  answered: Array<ReturnType<typeof poolGradingResponse>>;
}

async function loadRunQuestions(prisma: PrismaClient, questionIds: string[]): Promise<LoadedPoolQuestion[]> {
  if (!questionIds.length) return [];
  const rows = await prisma.poolQuestion.findMany({
    where: { id: { in: questionIds } },
    include: {
      chapter: true,
      evidence: { include: { source: { include: { edition: true } }, chapter: true } },
    },
  }) as unknown as LoadedPoolQuestion[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return questionIds.map((id) => byId.get(id)).filter((item): item is LoadedPoolQuestion => Boolean(item));
}

async function buildRunView(prisma: PrismaClient, run: any, userId: string): Promise<RunView> {
  const questionIds = parseArray(run.questionIdsJson);
  const skippedIds = parseArray(run.skippedQuestionIdsJson);
  const questions = await loadRunQuestions(prisma, questionIds);
  // 语义区分（DEFECT02）：run.answered / answeredCount 是本次训练的作答完成状态（与
  // startTrainingRun 防重选题一致：已落库作答不重复出题），保留全部终态，不作表现统计；
  // 成绩口径（答对率 / 均分）由 trainingRunSummary 按 status='graded' 且 score 非null 过滤。
  const graded = await prisma.poolGradingRecord.findMany({ where: { userId, poolQuestionId: { in: questionIds } } });
  const gradedByQuestion = new Map(graded.map((record) => [record.poolQuestionId, record]));
  const answered = questions.flatMap((question) => {
    const record = gradedByQuestion.get(question.id);
    return record ? [poolGradingResponse(question, record)] : [];
  });
  const currentQuestion = run.cursor < questionIds.length ? questions.find((question) => question.id === questionIds[run.cursor]) ?? null : null;
  return {
    run: {
      id: run.id,
      poolId: run.poolId,
      bookId: run.bookId,
      status: run.status,
      cursor: run.cursor,
      total: questionIds.length,
      answeredCount: graded.length,
      skippedCount: skippedIds.length,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
    },
    currentQuestion: currentQuestion ? publicPoolQuestion(currentQuestion) : null,
    answered,
  };
}

async function ownedRun(prisma: PrismaClient, runId: string, userId: string) {
  const run = await prisma.trainingRun.findFirst({ where: { id: runId, userId } });
  if (!run) throw new LearningRequestError('训练运行不存在', 404);
  return run;
}

export async function startTrainingRun(prisma: PrismaClient, input: { userName: string; bookId: string; count: number }) {
  const user = await practiceUser(prisma, input.userName);
  const active = await prisma.trainingRun.findFirst({ where: { userId: user.id, bookId: input.bookId, status: 'active' }, orderBy: { createdAt: 'desc' } });
  if (active) return buildRunView(prisma, active, user.id);
  const pool = await prisma.bookTrainingPool.findFirst({ where: { userId: user.id, bookId: input.bookId }, orderBy: { createdAt: 'desc' } });
  if (!pool) throw new LearningRequestError('该书尚未准备训练题目', 409);
  if (pool.status === 'failed') throw new LearningRequestError('训练题目生成失败，请重新生成', 409);
  if (pool.status === 'queued' || pool.status === 'generating') throw new LearningRequestError('训练题目仍在准备中，请稍后再试', 409);
  if (pool.readyCount <= 0) throw new LearningRequestError('训练题目生成失败，请重新生成', 409);
  const answered = await prisma.poolGradingRecord.findMany({ where: { userId: user.id, poolId: pool.id }, select: { poolQuestionId: true } });
  const answeredSet = new Set(answered.map((record) => record.poolQuestionId));
  const candidates = await prisma.poolQuestion.findMany({ where: { poolId: pool.id }, orderBy: { sequence: 'asc' } });
  const selected = candidates.filter((question) => !answeredSet.has(question.id)).slice(0, input.count).map((question) => question.id);
  if (!selected.length) throw new LearningRequestError('池中暂无未作答的题目', 409);
  let run;
  try {
    run = await prisma.trainingRun.create({ data: { userId: user.id, poolId: pool.id, bookId: input.bookId, status: 'active', cursor: 0, questionIdsJson: JSON.stringify(selected), skippedQuestionIdsJson: '[]' } });
  } catch (error) {
    // SQLite 部分唯一索引是并发闸门；并发 start 复读已存在的 active run，保持幂等。
    if (!isUniqueConstraintError(error)) throw error;
    const concurrent = await prisma.trainingRun.findFirst({ where: { userId: user.id, bookId: input.bookId, status: 'active' }, orderBy: { createdAt: 'desc' } });
    if (!concurrent) throw error;
    run = concurrent;
  }
  return buildRunView(prisma, run, user.id);
}

export async function getTrainingRun(prisma: PrismaClient, runId: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const run = await ownedRun(prisma, runId, user.id);
  return buildRunView(prisma, run, user.id);
}

export async function answerTrainingRunQuestion(prisma: PrismaClient, runId: string, userName: string, poolQuestionId: string, input: { answer: string }, grader: LearningAiGrader, client: LearningAiClient | null) {
  const user = await practiceUser(prisma, userName);
  const run = await ownedRun(prisma, runId, user.id);
  if (run.status !== 'active') throw new LearningRequestError('训练已结束', 422);
  if (!parseArray(run.questionIdsJson).includes(poolQuestionId)) throw new LearningRequestError('该题不属于本次训练', 422);
  const question = await loadOwnedPoolQuestion(prisma, poolQuestionId, user.id);
  if (!question) throw new LearningRequestError('题目不存在', 404);
  const existing = await prisma.poolGradingRecord.findUnique({ where: { userId_poolQuestionId: { userId: user.id, poolQuestionId } } });
  if (existing && existing.status !== 'grading_failed') {
    return poolGradingResponse(question, existing);
  }
  if (question.scoringRule === 'manual_reference' && !client) throw new LearningRequestError('主观题评分需要 AI 配置', 422);
  return gradePoolQuestion(prisma, user.id, question, input, client, grader);
}

export async function nextTrainingRunQuestion(prisma: PrismaClient, runId: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const run = await ownedRun(prisma, runId, user.id);
  if (run.status !== 'active') throw new LearningRequestError('训练已结束', 422);
  const questionIds = parseArray(run.questionIdsJson);
  const nextCursor = run.cursor + 1;
  const completed = nextCursor >= questionIds.length;
  const updated = await prisma.trainingRun.update({ where: { id: run.id }, data: { cursor: nextCursor, status: completed ? 'completed' : 'active', completedAt: completed ? new Date() : null } });
  return buildRunView(prisma, updated, user.id);
}

export async function skipTrainingRunQuestion(prisma: PrismaClient, runId: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const run = await ownedRun(prisma, runId, user.id);
  if (run.status !== 'active') throw new LearningRequestError('训练已结束', 422);
  const questionIds = parseArray(run.questionIdsJson);
  if (run.cursor < questionIds.length) {
    const skipped = parseArray(run.skippedQuestionIdsJson);
    const currentId = questionIds[run.cursor];
    if (!skipped.includes(currentId)) skipped.push(currentId);
    const nextCursor = run.cursor + 1;
    const completed = nextCursor >= questionIds.length;
    const updated = await prisma.trainingRun.update({ where: { id: run.id }, data: { cursor: nextCursor, skippedQuestionIdsJson: JSON.stringify(skipped), status: completed ? 'completed' : 'active', completedAt: completed ? new Date() : null } });
    return buildRunView(prisma, updated, user.id);
  }
  const updated = await prisma.trainingRun.update({ where: { id: run.id }, data: { status: 'completed', completedAt: new Date() } });
  return buildRunView(prisma, updated, user.id);
}

export async function trainingRunSummary(prisma: PrismaClient, runId: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const run = await ownedRun(prisma, runId, user.id);
  const questionIds = parseArray(run.questionIdsJson);
  const skippedIds = parseArray(run.skippedQuestionIdsJson);
  const questions = questionIds.length ? await prisma.poolQuestion.findMany({ where: { id: { in: questionIds } }, select: { id: true, scoringRule: true } }) : [];
  const graded = await prisma.poolGradingRecord.findMany({ where: { userId: user.id, poolQuestionId: { in: questionIds } } });
  // DEFECT02：只有 status='graded' 且 score 非null 才是真正有效评分，参与表现统计；
  // insufficient_evidence（score=null）保留在作答历史中，不计入成绩。
  const scored = graded.filter((record) => record.status === 'graded' && record.score !== null);
  const correctCount = scored.filter((record) => record.isCorrect === true).length;
  const subjective = scored.filter((record) => questions.find((question) => question.id === record.poolQuestionId)?.scoringRule === 'manual_reference');
  return {
    runId: run.id,
    status: run.status,
    total: questionIds.length,
    answeredCount: scored.length,
    skippedCount: skippedIds.length,
    correctCount,
    accuracy: scored.length ? correctCount / scored.length : null,
    subjectiveAverageScore: subjective.length ? subjective.reduce((sum, record) => sum + (record.score ?? 0), 0) / subjective.length : null,
  };
}

export async function learningHome(prisma: PrismaClient, userName: string) {
  const user = await practiceUser(prisma, userName);
  const activeRun = await prisma.trainingRun.findFirst({ where: { userId: user.id, status: 'active' }, include: { book: true }, orderBy: { createdAt: 'desc' } });
  let bookId = activeRun?.bookId ?? null;
  if (!bookId) {
    const latestImport = await prisma.bookImport.findFirst({ where: { userId: user.id, status: 'completed' }, orderBy: { completedAt: 'desc' }, select: { bookId: true } });
    if (latestImport?.bookId) bookId = latestImport.bookId;
  }
  if (!bookId) {
    const latestBook = await prisma.book.findFirst({ where: { OR: [{ userId: user.id }, { userId: null }] }, orderBy: { createdAt: 'desc' }, select: { id: true } });
    bookId = latestBook?.id ?? null;
  }
  if (!bookId) return { book: null, pool: null, activeRun: null };
  const book = await prisma.book.findUnique({ where: { id: bookId }, select: { id: true, title: true, authors: true, metadata: true } });
  if (!book) return { book: null, pool: null, activeRun: null };
  const pool = await prisma.bookTrainingPool.findFirst({ where: { userId: user.id, bookId }, orderBy: { createdAt: 'desc' } });
  const runForBook = activeRun?.bookId === bookId ? activeRun : await prisma.trainingRun.findFirst({ where: { userId: user.id, bookId, status: 'active' }, orderBy: { createdAt: 'desc' } });
  const activeRunView = runForBook ? await buildRunView(prisma, runForBook, user.id) : null;
  return {
    book: {
      id: book.id,
      title: book.title,
      authors: safeParseAuthors(book.authors),
      metadata: parseBookMetadata(book.metadata),
    },
    pool: pool ? { id: pool.id, status: pool.status, targetCount: pool.targetCount, readyCount: pool.readyCount, lastError: pool.lastError, updatedAt: pool.updatedAt } : null,
    activeRun: activeRunView ? { id: activeRunView.run.id, status: activeRunView.run.status, progress: { answered: activeRunView.run.answeredCount, skipped: activeRunView.run.skippedCount, total: activeRunView.run.total }, cursor: activeRunView.run.cursor } : null,
  };
}

function safeParseAuthors(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}
