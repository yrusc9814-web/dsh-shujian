import type { PrismaClient } from '@prisma/client';
import { LearningRequestError } from './errors.js';
import { extractTrainingUnits, saveTrainingUnit, type ExtractedTrainingUnit } from './training-unit-extractor.js';
import { generateScenarioQuestions, type GeneratedQuestion } from './scenario-question-generator.js';
import { normalizeForComparison } from './evidence-verification.js';
import type { LearningAiClient } from './ai-client.js';
import type { LearningAiGenerator } from './service.js';

/**
 * Phase B 默认练习生成器（TrainingUnit 链路）
 *
 * Book Evidence → extractTrainingUnits() → saveTrainingUnit()（KnowledgePoint）
 * → generateScenarioQuestions() → 映射进现有 GeneratedPractice / learning_questions 结构。
 *
 * 硬约束：
 * - 只出实操情景题（判断 / 最佳行动 / 错误识别 / 对话回应 / 顺序 / 边界），禁止章节回忆与定义背诵。
 * - Evidence 必须来自真实 Book→Chapter→Evidence Chunk，归一化后逐字命中，禁止语义相似替代。
 * - 引文无法在原文核验的题不入库。
 * - category 必须是真实教学类型，禁止再映射成 comprehension/scenario/application 分布桶。
 */

export const TEACHING_CATEGORIES = [
  'scenario_judgment',
  'best_action',
  'next_action',
  'error_identification',
  'dialogue_response',
  'principle_transfer',
  'boundary_judgment',
] as const;

export type TeachingCategory = typeof TEACHING_CATEGORIES[number];

function categoryForType(type: GeneratedQuestion['type'], questionText: string): TeachingCategory {
  if (TEACHING_CATEGORIES.includes(type as TeachingCategory)) return type as TeachingCategory;
  const text = questionText || '';
  if (/回应|下一句|怎么说/.test(text)) return 'dialogue_response';
  if (/最主要的错误|核心的错误|哪里错/.test(text)) return 'error_identification';
  if (/什么时候不|不适用|边界/.test(text)) return 'boundary_judgment';
  if (/下一步|首先做什么|接下来/.test(text)) return 'next_action';
  if (/哪个做法最好|最合适的做法|最佳/.test(text)) return 'best_action';
  if (/换到|迁移|应用到/.test(text)) return 'principle_transfer';
  return 'scenario_judgment';
}

function difficultyFor(kpDifficulty: number): 'easy' | 'medium' | 'hard' {
  if (kpDifficulty <= 2) return 'easy';
  if (kpDifficulty <= 4) return 'medium';
  return 'hard';
}

function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}

export interface BookEvidence {
  id: string;
  chapterId: string;
  content: string;
  contentHash: string;
  chapter?: { title?: string | null } | null;
}

export interface KpSummary {
  knowledgePointId: string;
  bookId: string;
  evidenceId: string;
  evidenceHash: string;
  chapterId: string;
  difficulty: number;
  knowledgePoint: {
    title: string;
    principle: string;
    trigger: string;
    signals: string[];
    wrongPatterns: string[];
    recommendedAction: string;
    reasoning: string;
    boundaries: string;
    sourceQuotes: string[];
  };
}

export interface MappedQuestion {
  evidenceId: string;
  evidenceHash: string;
  chapterId: string;
  type: 'multiple_choice' | 'true_false';
  category: TeachingCategory;
  prompt: string;
  options: string[];
  optionExplanations: Record<string, string>;
  referenceAnswer: string;
  explanation: string;
  evidenceQuote: string;
  scoringRule: 'exact_match' | 'true_false';
  difficulty: 'easy' | 'medium' | 'hard';
  isReview: boolean;
  knowledgePointId: string;
  scenario?: string;
  sourceQuotes?: string[];
}

function pushKp(map: Map<string, KpSummary[]>, evidenceId: string, kp: KpSummary) {
  const list = map.get(evidenceId) ?? [];
  list.push(kp);
  map.set(evidenceId, list);
}

/**
 * 把归一化匹配的引文映射回原文的真实 raw 片段（快速路径 + 有界回退）
 */
function extractRawQuote(source: string, quote: string): string | null {
  const nq = normalizeForComparison(quote);
  if (!nq) return null;
  const ns = normalizeForComparison(source);
  const idx = ns.indexOf(nq);
  if (idx < 0) return null;
  const rawStartGuess = Math.max(0, Math.floor((idx / Math.max(1, ns.length)) * source.length) - nq.length);
  const maxWin = Math.min(source.length, nq.length * 3 + 120);
  const scanLimit = Math.min(source.length, 4000);
  const matchAt = (start: number): string | null => {
    for (let j = start + 1; j <= Math.min(source.length, start + maxWin); j++) {
      const win = source.slice(start, j);
      const nw = normalizeForComparison(win);
      if (nw.includes(nq)) return win;
      if (nw.length > nq.length * 2 + 80) break;
    }
    return null;
  };
  // 从比例猜测位置向后找
  for (let i = rawStartGuess; i < rawStartGuess + scanLimit && i < source.length; i++) {
    const hit = matchAt(i);
    if (hit) return hit;
  }
  // 向前回退找
  for (let i = rawStartGuess - 1; i >= Math.max(0, rawStartGuess - scanLimit); i--) {
    const hit = matchAt(i);
    if (hit) return hit;
  }
  return null;
}

function resolveQuestionEvidence(
  q: GeneratedQuestion,
  evidenceById: Map<string, BookEvidence>,
  kp: KpSummary
): { evidenceId: string; evidenceHash: string; chapterId: string; evidenceQuote: string } {
  // 1) 逐字命中优先
  for (const quote of q.sourceQuotes) {
    if (!quote) continue;
    for (const ev of evidenceById.values()) {
      if (ev.content.includes(quote)) {
        return { evidenceId: ev.id, evidenceHash: ev.contentHash, chapterId: ev.chapterId, evidenceQuote: quote };
      }
    }
    const kpEv = evidenceById.get(kp.evidenceId);
    if (kpEv && kpEv.content.includes(quote)) {
      return { evidenceId: kpEv.id, evidenceHash: kpEv.contentHash, chapterId: kpEv.chapterId, evidenceQuote: quote };
    }
  }
  // 2) 归一化后逐字命中，重建 raw 片段（禁止语义相似替代）
  for (const quote of q.sourceQuotes) {
    if (!quote) continue;
    for (const ev of evidenceById.values()) {
      const raw = extractRawQuote(ev.content, quote);
      if (raw) return { evidenceId: ev.id, evidenceHash: ev.contentHash, chapterId: ev.chapterId, evidenceQuote: raw };
    }
  }
  throw new LearningRequestError('AI 生成的题目引文无法在书本证据中核验', 422);
}

export function mapScenarioQuestion(q: GeneratedQuestion, kp: KpSummary, evidenceById: Map<string, BookEvidence>, isReview = false): MappedQuestion {
  const resolved = resolveQuestionEvidence(q, evidenceById, kp);
  const correct = q.options[q.correctAnswerIndex];
  const wrongOptions = q.options.filter((_, i) => i !== q.correctAnswerIndex);
  const optionExplanations: Record<string, string> = {};
  for (const wrong of wrongOptions) {
    const reason = q.commonMistake ? `常见错误：${q.commonMistake}` : '其它选项不是本情景下的最佳做法。';
    optionExplanations[wrong] = `“${wrong}”不符合原文依据“${resolved.evidenceQuote}”。${reason}`;
  }
  return {
    evidenceId: resolved.evidenceId,
    evidenceHash: resolved.evidenceHash,
    chapterId: resolved.chapterId,
    type: 'multiple_choice',
    category: categoryForType(q.type, q.question),
    prompt: q.question,
    options: q.options,
    optionExplanations,
    referenceAnswer: correct,
    explanation: `${q.explanation}\n\n依据原文“${resolved.evidenceQuote}”。`,
    evidenceQuote: resolved.evidenceQuote,
    scoringRule: 'exact_match',
    difficulty: difficultyFor(kp.difficulty),
    isReview,
    knowledgePointId: kp.knowledgePointId,
    scenario: q.scenario,
    sourceQuotes: q.sourceQuotes,
  };
}

function unitToSummary(kpId: string, bookId: string, ev: BookEvidence, unit: ExtractedTrainingUnit): KpSummary {
  return {
    knowledgePointId: kpId,
    bookId,
    evidenceId: ev.id,
    evidenceHash: ev.contentHash,
    chapterId: ev.chapterId,
    difficulty: unit.difficulty,
    knowledgePoint: {
      title: unit.title,
      principle: unit.principle,
      trigger: unit.trigger,
      signals: unit.signals,
      wrongPatterns: unit.wrongPatterns,
      recommendedAction: unit.recommendedAction,
      reasoning: unit.reasoning,
      boundaries: unit.boundaries,
      sourceQuotes: unit.sourceQuotes,
    },
  };
}

interface DbKnowledgePoint {
  id: string;
  title: string;
  evidenceId: string;
  principle: string | null;
  trigger: string | null;
  signals: string | null;
  wrongPatterns: string | null;
  recommendedAction: string | null;
  reasoning: string | null;
  boundaries: string | null;
  difficulty: number;
  sourceQuotes: string | null;
}

function dbKpToSummary(kp: DbKnowledgePoint, bookId: string, ev: BookEvidence): KpSummary {
  return {
    knowledgePointId: kp.id,
    bookId,
    evidenceId: ev.id,
    evidenceHash: ev.contentHash,
    chapterId: ev.chapterId,
    difficulty: kp.difficulty,
    knowledgePoint: {
      title: kp.title,
      principle: kp.principle ?? '',
      trigger: kp.trigger ?? '',
      signals: parseJsonArray(kp.signals),
      wrongPatterns: parseJsonArray(kp.wrongPatterns),
      recommendedAction: kp.recommendedAction ?? '',
      reasoning: kp.reasoning ?? '',
      boundaries: kp.boundaries ?? '',
      sourceQuotes: parseJsonArray(kp.sourceQuotes),
    },
  };
}

/**
 * 确保书中已有足够 TrainingUnit（KnowledgePoint），返回按 evidenceId 索引的摘要表。
 * 已有 KP（evidenceId 仍在当前证据集中）复用；其余按章节分批 extractTrainingUnits + saveTrainingUnit。
 * 幂等：已有 title 的 unit 不会被重复写入（extractTrainingUnits 的 existingTitles 去重 + 复用已存在 KP）。
 */
export async function ensureKnowledgePoints(
  prisma: PrismaClient,
  client: LearningAiClient,
  bookId: string,
  evidence: BookEvidence[],
  neededKpCount: number
): Promise<Map<string, KpSummary[]>> {
  const evidenceById = new Map(evidence.map((ev) => [ev.id, ev]));
  const result = new Map<string, KpSummary[]>();

  const existing = await prisma.knowledgePoint.findMany({
    where: { bookId },
    select: {
      id: true, title: true, evidenceId: true, principle: true, trigger: true,
      signals: true, wrongPatterns: true, recommendedAction: true, reasoning: true,
      boundaries: true, difficulty: true, sourceQuotes: true,
    },
  });
  const existingTitles = new Set(existing.map((kp) => kp.title));
  for (const kp of existing) {
    const ev = evidenceById.get(kp.evidenceId);
    if (!ev) continue;
    pushKp(result, ev.id, dbKpToSummary(kp as DbKnowledgePoint, bookId, ev));
  }

  const kpCount = () => [...result.values()].flat().length;
  if (kpCount() >= neededKpCount) return result;

  // 尚未覆盖的 evidence 按章节分组
  const byChapter = new Map<string, Array<{ id: string; content: string; locator?: string }>>();
  for (const ev of evidence) {
    if (result.has(ev.id)) continue;
    const list = byChapter.get(ev.chapterId) ?? [];
    list.push({ id: ev.id, content: ev.content, locator: ev.chapter?.title ?? undefined });
    byChapter.set(ev.chapterId, list);
  }

  let extractedChapters = 0;
  for (const [chapterId, chunks] of byChapter) {
    if (kpCount() >= neededKpCount || extractedChapters >= 2) break;
    try {
      const units = await extractTrainingUnits({
        client,
        bookId,
        chapterId,
        evidenceChunks: chunks.slice(0, 3),
        existingTitles: [...existingTitles],
      });
      extractedChapters += 1;
      if (!units.length) continue;
      const primary = evidenceById.get(chunks[0].id);
      if (!primary) continue;
      for (const unit of units) {
        existingTitles.add(unit.title);
        const duplicate = existing.find((kp) => kp.title === unit.title);
        const kpId = duplicate ? duplicate.id : await saveTrainingUnit(prisma, bookId, primary.id, unit);
        pushKp(result, primary.id, unitToSummary(kpId, bookId, primary, unit));
      }
    } catch (error) {
      if (error instanceof LearningRequestError && error.statusCode === 504) continue;
      throw error;
    }
  }

  return result;
}

/**
 * 复习题证据：确保每个 review evidenceId 都有 KP 可出题。
 */
async function ensureReviewKnowledgePoints(
  prisma: PrismaClient,
  client: LearningAiClient,
  bookId: string,
  reviewEvidenceIds: string[],
  evidence: BookEvidence[],
  kpsByEvidence: Map<string, KpSummary[]>
): Promise<void> {
  for (const evidenceId of reviewEvidenceIds) {
    if (kpsByEvidence.has(evidenceId)) continue;
    const ev = evidence.find((item) => item.id === evidenceId);
    if (!ev || !ev.content) continue;
    const units = await extractTrainingUnits({
      client,
      bookId,
      chapterId: ev.chapterId,
      evidenceChunks: [{ id: ev.id, content: ev.content, locator: ev.chapter?.title ?? undefined }],
      existingTitles: [],
    });
    for (const unit of units) {
      const kpId = await saveTrainingUnit(prisma, bookId, ev.id, unit);
      pushKp(kpsByEvidence, ev.id, unitToSummary(kpId, bookId, ev, unit));
    }
  }
}

export function questionFingerprint(q: MappedQuestion): string {
  return `${q.knowledgePointId}|${q.category}|${normalizeForComparison(q.prompt).slice(0, 40)}`;
}

/**
 * 默认练习生成器：TrainingUnit 链路入口。
 */
export const trainingUnitPracticeGenerator: LearningAiGenerator = async (request) => {
  const { prisma, bookId, client, questionCount, reviewEvidenceIds, evidence } = request;

  const reviewTarget = Math.min(Math.round(questionCount * 0.2), reviewEvidenceIds.length);
  const newTarget = questionCount - reviewTarget;

  const evidenceById = new Map(evidence.map((ev) => [ev.id, ev]));

  // 1) TrainingUnit（KnowledgePoint）落地
  const neededKpCount = Math.max(1, Math.ceil(newTarget / 2));
  const kpsByEvidence = await ensureKnowledgePoints(prisma, client, bookId, evidence, neededKpCount);
  await ensureReviewKnowledgePoints(prisma, client, bookId, reviewEvidenceIds, evidence, kpsByEvidence);

  const allKps = [...kpsByEvidence.values()].flat();
  if (allKps.length === 0) {
    throw new LearningRequestError('无法从书本证据提取训练单元', 502);
  }

  // 2) 生成新情景题。category 保持真实教学类型，禁止为凑分布改标。
  const usedScenarios: string[] = [];
  const newQuestions: MappedQuestion[] = [];
  const seen = new Set<string>();
  const perKpCount = 2;
  const maxAttempts = Math.min(allKps.length * 2, Math.max(newTarget * 2, 6));
  let attempt = 0;

  while (newQuestions.length < newTarget && attempt < maxAttempts) {
    const kp = allKps[attempt % allKps.length];
    attempt += 1;
    let questions: GeneratedQuestion[] = [];
    try {
      questions = await generateScenarioQuestions({
      client,
      knowledgePointId: kp.knowledgePointId,
      bookId,
      knowledgePoint: kp.knowledgePoint,
      count: perKpCount,
      existingScenarios: usedScenarios,
    });
    } catch (error) {
      if (error instanceof LearningRequestError && (error.statusCode === 504 || error.statusCode === 502 || error.statusCode === 422)) continue;
      throw error;
    }
    for (const q of questions) {
      usedScenarios.push(q.scenario);
      let mapped: MappedQuestion;
      try {
        mapped = mapScenarioQuestion(q, kp, evidenceById);
      } catch {
        continue;
      }
      const fingerprint = questionFingerprint(mapped);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      newQuestions.push(mapped);
      if (newQuestions.length >= newTarget) break;
    }
  }

  if (newQuestions.length < newTarget) {
    throw new LearningRequestError(`AI 生成的实操情景题数量不足（需要 ${newTarget}，实际 ${newQuestions.length}）`, 502);
  }
  newQuestions.splice(newTarget);

  // 3) 复习情景题
  const reviewQuestions: MappedQuestion[] = [];
  for (const evidenceId of reviewEvidenceIds.slice(0, reviewTarget)) {
    const kp = kpsByEvidence.get(evidenceId)?.[0];
    if (!kp) continue;
    let questions: GeneratedQuestion[] = [];
    try {
      questions = await generateScenarioQuestions({
        client,
        knowledgePointId: kp.knowledgePointId,
        bookId,
        knowledgePoint: kp.knowledgePoint,
        count: 1,
        existingScenarios: usedScenarios,
      });
    } catch {
      continue;
    }
    if (!questions.length) continue;
    const q = questions[0];
    usedScenarios.push(q.scenario);
    try {
      reviewQuestions.push(mapScenarioQuestion(q, kp, evidenceById, true));
    } catch {
      continue;
    }
  }
  if (reviewQuestions.length < reviewTarget) {
    throw new LearningRequestError(`AI 生成的复习情景题数量不足（需要 ${reviewTarget}，实际 ${reviewQuestions.length}）`, 502);
  }

  const questions = [...newQuestions, ...reviewQuestions];
  if (questions.length !== questionCount) {
    throw new LearningRequestError(`AI 生成题量与要求不符（要求 ${questionCount}，实际 ${questions.length}）`, 422);
  }

  const book = await prisma.book.findUnique({ where: { id: bookId }, select: { title: true } });
  const topic = `${book?.title ?? '每日练习'} · 实操情景训练`;
  return { topic, questions };
};
