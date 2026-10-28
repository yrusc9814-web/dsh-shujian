import type { PrismaClient } from '@prisma/client';
import { LearningRequestError } from '../errors.js';
import { OBJECTIVE_RUBRIC, SUBJECTIVE_RUBRIC, localDateFor, nextReviewDate, openAiCompatibleGrader, reviewRequired, sourceCanSupportLearning, updateLearningDayTx, updateMasteryTx } from '../service.js';
import type { LearningAiGrader } from '../service.js';
import type { LearningAiClient } from '../ai-client.js';
import type { ReviewAnswerInput } from '../schema.js';

/**
 * 池题目评分与学习联动（镜像 learning/service.ts 中 LearningQuestion 的链路）。
 *
 * - 客观题：现有本地规则（choice === referenceAnswer）。
 * - 主观题：现有 AI grader（openAiCompatibleGrader）。
 * - 判分后落 PoolGradingRecord（userId+poolQuestionId 唯一），并联动：
 *   统一学习历史（PoolAnswerRecord）、错题入 ReviewItem（2-4-7-14）、KnowledgeMastery 更新。
 * - insufficient_evidence 不计分不入复习（保持现有语义），但仍写入判分/作答记录。
 * - 答题响应绝不返回 referenceAnswer / scoringRule 等答案字段（Phase D-2 红线）。
 */

/** 训练池复习题使用的哨兵 LearningSession（锚定 ReviewItem 的非空 session_id 外键，与每日会话永不冲突）。 */
export const POOL_REVIEW_SENTINEL_DATE = '2000-01-01';

const parseArray = (value: string | null | undefined): string[] => {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
};
const parseObject = (value: string | null | undefined): Record<string, string> => {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
  } catch {
    return {};
  }
};
const encodeNumberRecord = (value: Record<string, number>) => JSON.stringify(value);

function firstQuote(value: string | null | undefined): string | null {
  const quotes = parseArray(value);
  return quotes[0] ?? null;
}

export interface LoadedPoolQuestion {
  id: string;
  poolId: string;
  bookId: string;
  chapterId: string | null;
  evidenceId: string | null;
  evidenceHash: string | null;
  sourceGrade: string | null;
  knowledgePointId: string | null;
  isReview: boolean;
  sequence: number;
  type: string;
  category: string;
  scenario: string | null;
  prompt: string;
  options: string;
  optionExplanations: string;
  referenceAnswer: string;
  explanation: string;
  commonMistake: string | null;
  scoringRule: string;
  difficulty: string;
  sourceQuotes: string | null;
  chapter: { id: string; number: number; title: string } | null;
  evidence: { id: string; content: string | null; contentHash: string | null; isActive: boolean; allowedForLearning: boolean; source: { grade: string; type: string; edition: { bookId: string } }; chapter: { id: string; number: number; title: string } | null } | null;
}

export async function loadOwnedPoolQuestion(prisma: PrismaClient, id: string, userId: string): Promise<LoadedPoolQuestion | null> {
  return prisma.poolQuestion.findFirst({
    where: { id, pool: { userId } },
    include: {
      chapter: true,
      evidence: { include: { source: { include: { edition: true } }, chapter: true } },
    },
  }) as unknown as Promise<LoadedPoolQuestion | null>;
}

export function poolEvidenceForGrading(question: LoadedPoolQuestion) {
  const evidence = question.evidence;
  if (!evidence?.content || !evidence.contentHash || !evidence.chapter || !evidence.isActive || !evidence.allowedForLearning || !sourceCanSupportLearning(evidence.source) || evidence.source.edition.bookId !== question.bookId || evidence.id !== question.evidenceId || evidence.contentHash !== question.evidenceHash) return null;
  return { id: evidence.id, chapterId: evidence.chapter.id, content: evidence.content, contentHash: evidence.contentHash, sourceGrade: evidence.source.grade, chapter: { id: evidence.chapter.id, number: evidence.chapter.number, title: evidence.chapter.title } };
}

/** 答题响应：判分 + 解析 + 友好出题依据（绝不返回 referenceAnswer/scoringRule）。 */
export function poolGradingResponse(question: LoadedPoolQuestion, grade: { answer: string; score: number | null; isCorrect: boolean | null; status: string; rationale: string; gradedAt: Date | null }) {
  const evidence = question.evidence;
  return {
    poolQuestionId: question.id,
    sequence: question.sequence,
    answer: grade.answer,
    score: grade.score,
    isCorrect: grade.isCorrect,
    status: grade.status,
    rationale: grade.rationale,
    explanation: question.explanation,
    optionExplanations: parseObject(question.optionExplanations),
    evidence: evidence ? {
      id: question.evidenceId,
      sourceGrade: question.sourceGrade,
      chapter: evidence.chapter ? { id: evidence.chapter.id, number: evidence.chapter.number, title: evidence.chapter.title } : null,
      quote: firstQuote(question.sourceQuotes),
    } : null,
    gradedAt: grade.gradedAt,
  };
}

export interface PoolGradeInput {
  answer: string;
  score: number | null;
  isCorrect: boolean | null;
  status: string;
  rationale: string;
  rubric: string;
  promptVersion: string;
  modelName: string | null;
  dimensionScores?: Record<string, number>;
}

async function ensurePoolReviewSessionTx(tx: any, userId: string, bookId: string, poolId: string, targetCount: number) {
  const key = { userId, bookId, localDate: POOL_REVIEW_SENTINEL_DATE, questionCount: targetCount };
  return tx.learningSession.upsert({
    where: { userId_bookId_localDate_questionCount: key },
    create: { ...key, timezone: 'Asia/Shanghai', topic: '训练池复习', status: 'ready' },
    update: {},
  });
}

const poolReviewKey = (poolQuestionId: string) => `pool:${poolQuestionId}`;

async function ensurePoolReviewItemTx(tx: any, userId: string, question: LoadedPoolQuestion, localDate: string, answer: string, rationale: string) {
  if (!question.chapterId || !question.evidenceId) return null;
  const key = poolReviewKey(question.id);
  const existing = await tx.reviewItem.findUnique({ where: { userId_originalQuestionKey: { userId, originalQuestionKey: key } } });
  if (existing) {
    return tx.reviewItem.update({ where: { id: existing.id }, data: { status: 'active', pauseReason: null, lastAnswer: answer, lastRationale: rationale, nextReviewDate: existing.nextReviewDate < localDate ? localDate : existing.nextReviewDate } });
  }
  const session = await ensurePoolReviewSessionTx(tx, userId, question.bookId, question.poolId, 0);
  return tx.reviewItem.create({
    data: {
      userId,
      poolQuestionId: question.id,
      poolId: question.poolId,
      originalQuestionId: null,
      originalQuestionKey: key,
      questionSnapshot: JSON.stringify({ id: question.id, prompt: question.prompt, type: question.type, category: question.category, options: parseArray(question.options), referenceAnswer: question.referenceAnswer, explanation: question.explanation, scoringRule: question.scoringRule, difficulty: question.difficulty }),
      questionType: question.type,
      referenceAnswer: question.referenceAnswer,
      lastAnswer: answer,
      lastRationale: rationale,
      sessionId: session.id,
      bookId: question.bookId,
      chapterId: question.chapterId,
      knowledgePointId: question.knowledgePointId ?? null,
      evidenceId: question.evidenceId,
      evidenceHash: question.evidenceHash ?? '',
      evidenceSnapshot: JSON.stringify({ id: question.evidenceId, hash: question.evidenceHash }),
      firstWrongAt: new Date(),
      nextReviewDate: nextReviewDate(localDate, 0),
      stage: 0,
      lastResult: 'wrong',
    },
  });
}

/**
 * 池作答联动（镜像 recordLearningOutcome）：
 * 统一历史（PoolAnswerRecord）→ 错题 ReviewItem → LearningDay → KnowledgeMastery。
 * reviewContext 提供时视为复习作答（reviewItemId 直接指定），保持 2-4-7-14 阶段推进。
 */
async function recordPoolLearningOutcome(tx: any, userId: string, question: LoadedPoolQuestion, input: { answer: string; score: number | null; isCorrect: boolean | null; status: string; rationale: string; dimensionScores: Record<string, number> }, model: string | null, reviewContext?: { reviewItemId: string }) {
  const profile = await tx.learningProfile.findUnique({ where: { userId } });
  const timezone = profile?.timezone ?? 'Asia/Shanghai';
  const localDate = localDateFor(timezone);
  const existing = await tx.poolAnswerRecord.findUnique({ where: { userId_poolQuestionId_localDate: { userId, poolQuestionId: question.id, localDate } } });
  if (existing?.isFinal) return { record: existing, reviewItem: existing.reviewItemId ? await tx.reviewItem.findUnique({ where: { id: existing.reviewItemId } }) : null };
  let reviewItem = reviewContext?.reviewItemId ? await tx.reviewItem.findFirst({ where: { id: reviewContext.reviewItemId, userId } }) : await tx.reviewItem.findFirst({ where: { userId, poolQuestionId: question.id } });
  if (reviewItem && reviewItem.status === 'active' && reviewItem.evidenceHash !== question.evidenceHash) {
    reviewItem = await tx.reviewItem.update({ where: { id: reviewItem.id }, data: { status: 'paused', pauseReason: '原书依据已失效' } });
  }
  const forceReview = reviewRequired(question, input);
  if (forceReview && (!reviewItem || reviewItem.status !== 'active')) {
    reviewItem = await ensurePoolReviewItemTx(tx, userId, question, localDate, input.answer, input.rationale);
  }
  const wasReview = Boolean(reviewContext || (question.isReview && reviewItem));
  if (reviewItem && wasReview && input.status === 'graded') {
    const correct = input.isCorrect === true || (input.score !== null && input.score >= 7);
    const nextStage = correct ? reviewItem.stage + 1 : Math.max(0, reviewItem.stage - 1);
    reviewItem = await tx.reviewItem.update({ where: { id: reviewItem.id }, data: { lastAnswer: input.answer, lastRationale: input.rationale, lastResult: correct ? 'correct' : 'wrong', lastReviewedAt: new Date(), reviewCount: { increment: 1 }, consecutiveCorrect: correct ? reviewItem.consecutiveCorrect + 1 : 0, stage: nextStage, nextReviewDate: nextReviewDate(localDate, nextStage), status: 'active' } });
  }
  const recordData = { answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, isFinal: true, rationale: input.rationale, dimensionScores: encodeNumberRecord(input.dimensionScores) };
  const record = existing
    ? await tx.poolAnswerRecord.update({ where: { id: existing.id }, data: { ...recordData, reviewItemId: reviewItem?.id ?? null } })
    : await tx.poolAnswerRecord.create({ data: { userId, poolQuestionId: question.id, poolId: question.poolId, reviewItemId: reviewItem?.id ?? null, bookId: question.bookId, chapterId: question.chapterId, evidenceId: question.evidenceId, evidenceHash: question.evidenceHash, knowledgePointId: question.knowledgePointId, localDate, timezone, questionType: question.type, source: 'pool', ...recordData } });
  if (input.status === 'graded' && input.score !== null) {
    // 未评分终态保留历史，但不能改变学习表现。
    await updateLearningDayTx(tx, userId, localDate, timezone, 'pool');
    await updateMasteryTx(tx, question, userId, localDate, input.score, input.isCorrect, input.dimensionScores, reviewItem, wasReview);
  }
  return { record, reviewItem };
}

export async function finalizedPoolGrade(prisma: PrismaClient, userId: string, question: LoadedPoolQuestion, reviewContext?: { reviewItemId: string }) {
  const profile = await prisma.learningProfile.findUnique({ where: { userId } });
  const record = await prisma.poolAnswerRecord.findFirst({ where: { userId, poolQuestionId: question.id, isFinal: true, ...(reviewContext ? { localDate: localDateFor(profile?.timezone ?? 'Asia/Shanghai') } : {}) } });
  return record ? prisma.poolGradingRecord.findUniqueOrThrow({ where: { userId_poolQuestionId: { userId, poolQuestionId: question.id } } }) : null;
}

async function savePoolGrade(prisma: PrismaClient, userId: string, question: LoadedPoolQuestion, input: PoolGradeInput, reviewContext?: { reviewItemId: string }) {
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const final = await finalizedPoolGrade(tx as PrismaClient, userId, question, reviewContext);
    if (final) return final;
    const current = await loadOwnedPoolQuestion(tx as PrismaClient, question.id, userId);
    if (input.status === 'graded' && (!current || !poolEvidenceForGrading(current))) {
      input = { ...input, status: 'insufficient_evidence', score: null, isCorrect: null, rationale: '书本依据不足', dimensionScores: {} };
    }
    const dimensionScores = input.dimensionScores ?? {};
    const grade = await tx.poolGradingRecord.upsert({
      where: { userId_poolQuestionId: { userId, poolQuestionId: question.id } },
      create: { userId, poolQuestionId: question.id, poolId: question.poolId, answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, rationale: input.rationale, dimensionScores: encodeNumberRecord(dimensionScores), referenceAnswerSnapshot: question.referenceAnswer, rubricSnapshot: input.rubric, evidenceIdSnapshot: question.evidenceId ?? '', evidenceHashSnapshot: question.evidenceHash ?? '', promptVersion: input.promptVersion, modelName: input.modelName, gradedAt: input.status === 'grading_failed' ? null : now },
      update: { answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, rationale: input.rationale, dimensionScores: encodeNumberRecord(dimensionScores), referenceAnswerSnapshot: question.referenceAnswer, rubricSnapshot: input.rubric, evidenceIdSnapshot: question.evidenceId ?? '', evidenceHashSnapshot: question.evidenceHash ?? '', promptVersion: input.promptVersion, modelName: input.modelName, gradedAt: input.status === 'grading_failed' ? null : now },
    });
    if (input.status !== 'grading_failed') {
      await recordPoolLearningOutcome(tx, userId, question, { answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, rationale: input.rationale, dimensionScores }, input.modelName, reviewContext);
    }
    return grade;
  });
}

export interface PoolAnswerSubmit {
  answer: string;
}

/**
 * 池题目评分入口（客观本地规则 / 主观 AI grader），评分后落 PoolGradingRecord 并联动。
 * reviewContext 可选：复习作答时传入以推进 ReviewItem 阶段。
 */
export async function gradePoolQuestion(
  prisma: PrismaClient,
  userId: string,
  question: LoadedPoolQuestion,
  input: PoolAnswerSubmit,
  client: LearningAiClient | null,
  grader: LearningAiGrader = openAiCompatibleGrader,
  reviewContext?: { reviewItemId: string }
) {
  const final = await finalizedPoolGrade(prisma, userId, question, reviewContext);
  if (final) return poolGradingResponse(question, final);
  if (question.scoringRule === 'manual_reference') {
    if (!client) throw new LearningRequestError('主观题评分需要 AI 配置', 422);
    const evidence = poolEvidenceForGrading(question);
    if (!evidence) {
      const grade = await savePoolGrade(prisma, userId, question, { answer: input.answer, score: null, isCorrect: null, status: 'insufficient_evidence', rationale: '书本依据不足', rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, reviewContext);
      return poolGradingResponse(question, grade);
    }
    try {
      const verdict = await grader({ client, prompt: question.prompt, answer: input.answer, referenceAnswer: question.referenceAnswer, rubric: SUBJECTIVE_RUBRIC, evidence });
      if (verdict.status === 'insufficient_evidence') {
        const grade = await savePoolGrade(prisma, userId, question, { answer: input.answer, score: null, isCorrect: null, status: 'insufficient_evidence', rationale: '书本依据不足', rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, reviewContext);
        return poolGradingResponse(question, grade);
      }
      if (verdict.evidenceId !== evidence.id) throw new LearningRequestError('AI 评分引用了无效证据', 422);
      const grade = await savePoolGrade(prisma, userId, question, { answer: input.answer, score: verdict.score, isCorrect: verdict.score >= 7, status: 'graded', rationale: verdict.rationale, dimensionScores: verdict.dimensionScores, rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, reviewContext);
      return poolGradingResponse(question, grade);
    } catch (error) {
      const saved = await savePoolGrade(prisma, userId, question, { answer: input.answer, score: null, isCorrect: null, status: 'grading_failed', rationale: '评分暂时失败，可重试。', rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, reviewContext);
      if (saved.status !== 'grading_failed') return poolGradingResponse(question, saved);
      throw error;
    }
  }
  const evidence = poolEvidenceForGrading(question);
  const insufficient = !evidence;
  const isCorrect = insufficient ? null : input.answer === question.referenceAnswer;
  const grade = await savePoolGrade(prisma, userId, question, { answer: input.answer, score: insufficient ? null : (isCorrect ? 10 : 0), isCorrect, status: insufficient ? 'insufficient_evidence' : 'graded', rationale: insufficient ? '书本依据不足' : question.explanation, rubric: OBJECTIVE_RUBRIC, promptVersion: 'objective-v1', modelName: null }, reviewContext);
  return poolGradingResponse(question, grade);
}

/**
 * 训练池 ReviewItem 作答（/reviews/:id/answer 增量分支）。
 * 池错题进入 /reviews/today 后，在此按池题目评分并推进 2-4-7-14 阶段。
 */
export async function answerPoolReviewItem(prisma: PrismaClient, user: { id: string; timezone: string }, item: any, input: ReviewAnswerInput, client: LearningAiClient | null, grader: LearningAiGrader = openAiCompatibleGrader) {
  if (!item.poolQuestionId) throw new LearningRequestError('原题已删除，原书依据已失效', 422);
  const question = await loadOwnedPoolQuestion(prisma, item.poolQuestionId, user.id);
  if (!question) throw new LearningRequestError('原题已删除，原书依据已失效', 422);
  if (item.status === 'active' && item.evidenceHash && question.evidenceHash && item.evidenceHash !== question.evidenceHash) {
    await prisma.reviewItem.update({ where: { id: item.id }, data: { status: 'paused', pauseReason: '原书依据已失效' } });
    throw new LearningRequestError('原书依据已失效', 422);
  }
  if (!poolEvidenceForGrading(question)) {
    await prisma.reviewItem.update({ where: { id: item.id }, data: { status: 'paused', pauseReason: '原书依据已失效' } });
    throw new LearningRequestError('原书依据已失效', 422);
  }
  return gradePoolQuestion(prisma, user.id, question, { answer: input.answer }, client, grader, { reviewItemId: item.id });
}
