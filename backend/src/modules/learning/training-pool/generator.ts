import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import { ensureKnowledgePoints, mapScenarioQuestion, type BookEvidence, type KpSummary } from '../training-unit-practice-generator.js';
import { generateScenarioQuestions } from '../scenario-question-generator.js';
import type { LearningAiClient } from '../ai-client.js';
import { normalizeForComparison } from '../evidence-verification.js';
import { LearningRequestError } from '../errors.js';

/**
 * 池题目分批生成器。
 *
 * 复用现有能力（Phase B 红线不可绕过）：
 * - ensureKnowledgePoints：TrainingUnit（KnowledgePoint）落地，幂等（已有标题不重复造）。
 * - generateScenarioQuestions：每个 AI 调用按 count（≤2）生成实操情景题。
 * - mapScenarioQuestion / resolveQuestionEvidence：evidence-verification 归一化逐字引文校验，
 *   引文必须命中证据，不合规题目在映射时被丢弃。
 * - 主观题（short_answer）走现有结构化生成 + 归一化引文校验，scoringRule=manual_reference。
 *
 * 每次调用返回最多 `needed` 道已通过证据校验的题目；现有场景（existingScenarios）跨批次共享去重。
 */

export interface PoolGeneratedQuestion {
  evidenceId: string;
  evidenceHash: string;
  chapterId: string;
  type: 'multiple_choice' | 'true_false' | 'short_answer';
  category: string;
  prompt: string;
  options: string[];
  optionExplanations: Record<string, string>;
  referenceAnswer: string;
  explanation: string;
  scoringRule: 'exact_match' | 'true_false' | 'manual_reference';
  difficulty: 'easy' | 'medium' | 'hard';
  isReview: boolean;
  knowledgePointId: string;
  scenario?: string;
  sourceQuotes?: string[];
}

export interface GeneratePoolBatchOptions {
  needed: number;
  /** 本批希望包含的主观题数量（0 或 1） */
  subjectiveNeeded?: number;
  reviewEvidenceIds?: string[];
  forceReview?: boolean;
  existingScenarios: string[];
}

const subjectiveQuestionSchema = z.object({
  prompt: z.string().trim().min(8).max(1000),
  referenceAnswer: z.string().trim().min(1).max(500),
  explanation: z.string().trim().min(8).max(1500),
  evidenceQuote: z.string().trim().min(8).max(600),
});

async function generateSubjectiveQuestion(client: LearningAiClient, bookId: string, kp: KpSummary, evidence: BookEvidence[]): Promise<PoolGeneratedQuestion | null> {
  const prompt = [
    '你是严格的书本证据实操主观题出题器。基于下方训练单元生成 1 道开放式情景主观题。',
    '只返回 JSON：{"prompt":"现实场景 + 开放式问题（至少 50 字）","referenceAnswer":"参考作答要点","explanation":"解析，必须引用原文依据","evidenceQuote":"连续原文引文"}。',
    '禁止章节回忆与定义背诵；evidenceQuote 必须逐字来自下方证据原文。',
    `训练单元：${JSON.stringify({ title: kp.knowledgePoint.title, principle: kp.knowledgePoint.principle, trigger: kp.knowledgePoint.trigger, signals: kp.knowledgePoint.signals, recommendedAction: kp.knowledgePoint.recommendedAction, boundaries: kp.knowledgePoint.boundaries, sourceQuotes: kp.knowledgePoint.sourceQuotes })}`,
    `证据原文：${JSON.stringify(evidence.map((ev) => ({ id: ev.id, content: ev.content })))}`,
  ].join('\n');
  let raw: z.infer<typeof subjectiveQuestionSchema>;
  try {
    raw = await client.generateStructured({
      prompt,
      systemPrompt: '仅返回 JSON，不要 Markdown。',
      temperature: 0.6,
      timeout: 45_000,
      kind: 'objective',
      schema: { parse: (data: unknown) => subjectiveQuestionSchema.parse(data) },
    });
  } catch {
    return null;
  }
  // 归一化逐字引文校验：引文必须命中某个证据，否则丢弃（Phase B 红线）
  const nq = normalizeForComparison(raw.evidenceQuote);
  if (!nq) return null;
  const matched = evidence.find((ev) => normalizeForComparison(ev.content).includes(nq));
  if (!matched) return null;
  return {
    evidenceId: matched.id,
    evidenceHash: matched.contentHash,
    chapterId: matched.chapterId,
    type: 'short_answer',
    category: 'scenario_judgment',
    prompt: raw.prompt,
    options: [],
    optionExplanations: {},
    referenceAnswer: raw.referenceAnswer,
    explanation: `${raw.explanation}\n\n依据原文“${raw.evidenceQuote}”。`,
    scoringRule: 'manual_reference',
    difficulty: kp.difficulty <= 2 ? 'easy' : kp.difficulty <= 4 ? 'medium' : 'hard',
    isReview: false,
    knowledgePointId: kp.knowledgePointId,
    scenario: raw.prompt,
    sourceQuotes: [raw.evidenceQuote],
  };
}

export async function generatePoolBatch(
  prisma: PrismaClient,
  client: LearningAiClient,
  bookId: string,
  evidence: BookEvidence[],
  options: GeneratePoolBatchOptions
): Promise<PoolGeneratedQuestion[]> {
  const { needed, subjectiveNeeded = 0, reviewEvidenceIds = [], forceReview = false, existingScenarios } = options;
  const evidenceById = new Map(evidence.map((ev) => [ev.id, ev]));
  const kpsByEvidence = await ensureKnowledgePoints(prisma, client, bookId, evidence, Math.max(1, Math.ceil(needed / 2)));

  let candidates: KpSummary[] = [...kpsByEvidence.values()].flat();
  if (forceReview && reviewEvidenceIds.length) {
    const reviewSet = new Set(reviewEvidenceIds);
    const reviewCandidates = candidates.filter((kp) => reviewSet.has(kp.evidenceId));
    if (reviewCandidates.length) candidates = reviewCandidates;
  }
  if (!candidates.length) throw new LearningRequestError('无法从书本证据提取训练单元', 502);

  const mapped: PoolGeneratedQuestion[] = [];
  const seen = new Set<string>();
  const maxAttempts = Math.max(candidates.length * 2, needed * 3, 4);
  let attempt = 0;

  // 1) 主观题（每题一次 AI 调用）
  if (subjectiveNeeded > 0) {
    let subjectiveAttempts = 0;
    while (mapped.length < needed && subjectiveAttempts < 3) {
      const kp = candidates[subjectiveAttempts % candidates.length];
      subjectiveAttempts += 1;
      const question = await generateSubjectiveQuestion(client, bookId, kp, evidence);
      if (!question) continue;
      const fingerprint = questionFingerprintFor(question);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      mapped.push(question);
      break;
    }
  }

  // 2) 客观情景题
  let attemptStart = 0;
  while (mapped.length < needed && attemptStart < maxAttempts) {
    const kp = candidates[attempt % candidates.length];
    attempt += 1;
    attemptStart += 1;
    let questions;
    try {
      questions = await generateScenarioQuestions({
        client,
        knowledgePointId: kp.knowledgePointId,
        bookId,
        knowledgePoint: kp.knowledgePoint,
        count: Math.max(1, Math.min(2, needed - mapped.length)),
        existingScenarios,
      });
    } catch (error) {
      // 超时/上游不可用/AI 返回无效结构：单批失败可重试，跳过本轮
      if (error instanceof LearningRequestError && [504, 502, 422].includes(error.statusCode)) continue;
      throw error;
    }
    for (const q of questions) {
      existingScenarios.push(q.scenario);
      let mappedQuestion: PoolGeneratedQuestion;
      try {
        mappedQuestion = mapScenarioQuestion(q, kp, evidenceById, forceReview);
      } catch {
        continue; // 引文无法在证据中核验的题丢弃
      }
      const fingerprint = questionFingerprintFor(mappedQuestion);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      mapped.push(mappedQuestion);
      if (mapped.length >= needed) break;
    }
  }
  return mapped;
}

function questionFingerprintFor(q: PoolGeneratedQuestion): string {
  return `${q.knowledgePointId}|${q.category}|${normalizeForComparison(q.prompt).slice(0, 40)}`;
}

/** 该书当前可掺入复习题的证据 id（历史错题证据，沿用 generatePracticeSession 的复习配比思路）。 */
export async function poolReviewEvidenceIds(prisma: PrismaClient, userId: string, bookId: string, timezone: string, limit = 10): Promise<string[]> {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const items = await prisma.reviewItem.findMany({
    where: { userId, bookId, status: 'active', nextReviewDate: { lte: today } },
    orderBy: [{ nextReviewDate: 'asc' }, { updatedAt: 'asc' }],
    take: limit,
    select: { evidenceId: true },
  });
  return [...new Set(items.map((item) => item.evidenceId))];
}
