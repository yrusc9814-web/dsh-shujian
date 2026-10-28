import type { PrismaClient } from '@prisma/client';
import { callAi, extractJson } from './ai-http-client.js';
import { verifyQuotes } from './evidence-verification.js';
import { LearningRequestError } from './errors.js';
import type { ResolvedAiConfig } from './schema.js';
import { z } from 'zod';

/**
 * TrainingUnit Schema (AI 输出)
 */
const trainingUnitOutputSchema = z.object({
  title: z.string().trim().min(3).max(120),
  principle: z.string().trim().min(10).max(500),
  trigger: z.string().trim().min(10).max(500),
  signals: z.array(z.string().trim().min(5).max(200)).min(1).max(8),
  wrongPatterns: z.array(z.string().trim().min(5).max(200)).min(1).max(8),
  recommendedAction: z.string().trim().min(10).max(500),
  reasoning: z.string().trim().min(10).max(800),
  boundaries: z.string().trim().min(10).max(500).optional(),
  difficulty: z.enum(['beginner', 'intermediate', 'advanced']),
  sourceChapterIds: z.array(z.string().uuid()).min(1).max(5),
  sourceChunkIds: z.array(z.string().uuid()).min(1).max(10),
  sourceQuotes: z.array(z.string().trim().min(8).max(600)).min(1).max(5),
});

type TrainingUnitOutput = z.infer<typeof trainingUnitOutputSchema>;

/**
 * 生成 TrainingUnit 的 Prompt
 */
function buildTrainingUnitPrompt(evidence: Array<{
  id: string;
  chapterId: string;
  content: string;
  chapter: { number: number; title: string };
}>): string {
  const evidenceText = evidence
    .map((e, idx) => {
      return `## Evidence ${idx + 1}
Chapter: ${e.chapter.number}. ${e.chapter.title}
Chunk ID: ${e.id}
Chapter ID: ${e.chapterId}

Content:
${e.content}
`;
    })
    .join('\n\n---\n\n');

  return `You are a training system designer. Your task is to extract **actionable training units** from book evidence.

# Core Principle

A TrainingUnit is NOT about:
- "What did chapter X say?"
- "What is the definition of Y?"
- "Who said Z?"

A TrainingUnit is about:
- "When you see THIS situation, you should think of THIS principle."
- "Here are the signals to recognize."
- "Here are common mistakes people make."
- "Here's what you should do instead."
- "Here's WHY."

Think like a driving test:
- NOT: "What does traffic law article 42 say?"
- YES: "When you see this road condition, what should you do?"

# Evidence

${evidenceText}

# Task

Extract 1-3 high-quality TrainingUnits from the evidence above.

Each TrainingUnit must:
1. Describe a **real-world situation** where a principle applies
2. Provide **recognition signals** (how to spot the situation)
3. List **common wrong patterns** (what people typically do wrong)
4. Give **recommended action** (what to do instead)
5. Explain **reasoning** (why this works)
6. Include **exact quotes** from the evidence as proof (verbatim, not paraphrased)

# Output Format

Return a JSON array:

\`\`\`json
[
  {
    "title": "Short training point name",
    "principle": "Core principle in one sentence",
    "trigger": "What situation should make you think of this principle",
    "signals": ["Signal 1", "Signal 2", "Signal 3"],
    "wrongPatterns": ["Common mistake 1", "Common mistake 2"],
    "recommendedAction": "What to do",
    "reasoning": "Why this works",
    "boundaries": "When NOT to apply this mechanically (optional)",
    "difficulty": "beginner" | "intermediate" | "advanced",
    "sourceChapterIds": ["chapter-uuid-1", "chapter-uuid-2"],
    "sourceChunkIds": ["chunk-uuid-1", "chunk-uuid-2"],
    "sourceQuotes": ["Exact quote 1 from evidence", "Exact quote 2"]
  }
]
\`\`\`

CRITICAL:
- sourceQuotes MUST be verbatim from the evidence content above
- Do NOT paraphrase, summarize, or "translate" quotes
- If you cannot find an exact quote, do NOT make one up
- Each TrainingUnit must have at least 1 verified quote

Return ONLY the JSON array, no explanation.`;
}

/**
 * 生成 TrainingUnit
 */
export async function generateTrainingUnits(
  prisma: PrismaClient,
  config: ResolvedAiConfig,
  bookId: string,
  chapterIds: string[],
  signal?: AbortSignal
): Promise<void> {
  // 1. 获取 Evidence
  const evidence = await prisma.bookEvidenceChunk.findMany({
    where: {
      chapterId: { in: chapterIds },
      allowedForLearning: true,
      isActive: true,
      content: { not: null },
    },
    select: {
      id: true,
      chapterId: true,
      content: true,
      chapter: {
        select: {
          number: true,
          title: true,
        },
      },
    },
    orderBy: [
      { chapterId: 'asc' },
      { sequence: 'asc' },
    ],
  });

  if (evidence.length === 0) {
    throw new LearningRequestError('没有可用的 Evidence Chunk', 400);
  }

  const validEvidence = evidence.filter(e => e.content !== null) as Array<{
    id: string;
    chapterId: string;
    content: string;
    chapter: { number: number; title: string };
  }>;

  if (validEvidence.length === 0) {
    throw new LearningRequestError('Evidence Chunk 内容为空', 400);
  }

  // 2. 调用 AI 生成 TrainingUnits
  const prompt = buildTrainingUnitPrompt(validEvidence);

  const aiResponse = await callAi({
    config,
    prompt,
    systemPrompt: 'You are a training system designer. Output valid JSON only.',
    temperature: 0.3,
    timeout: 60_000,
  });

  // 3. 解析响应
  let parsedUnits: unknown[];
  try {
    const extracted = extractJson(aiResponse.content);
    if (!Array.isArray(extracted)) {
      throw new LearningRequestError('AI 未返回数组', 502);
    }
    parsedUnits = extracted;
  } catch (error) {
    throw new LearningRequestError(
      `AI 返回无效 JSON: ${error instanceof Error ? error.message : String(error)}`,
      502
    );
  }

  // 4. 验证 Schema
  const validatedUnits: TrainingUnitOutput[] = [];
  const errors: string[] = [];

  for (let i = 0; i < parsedUnits.length; i++) {
    const result = trainingUnitOutputSchema.safeParse(parsedUnits[i]);
    if (!result.success) {
      errors.push(`Unit ${i + 1}: ${result.error.message}`);
      continue;
    }
    validatedUnits.push(result.data);
  }

  if (validatedUnits.length === 0) {
    throw new LearningRequestError(
      `所有 TrainingUnit 验证失败: ${errors.join('; ')}`,
      502
    );
  }

  // 5. Evidence Verification
  const sourceTexts = validEvidence.map(e => e.content);
  const verifiedUnits: TrainingUnitOutput[] = [];

  for (const unit of validatedUnits) {
    const quoteResults = verifyQuotes(unit.sourceQuotes, sourceTexts);
    const allVerified = quoteResults.every(r => r.verified);

    if (!allVerified) {
      const failedQuotes = quoteResults
        .filter(r => !r.verified)
        .map(r => r.quote.substring(0, 50));
      console.warn(
        `TrainingUnit "${unit.title}" 引文验证失败:`,
        failedQuotes
      );
      continue;
    }

    verifiedUnits.push(unit);
  }

  if (verifiedUnits.length === 0) {
    throw new LearningRequestError('所有 TrainingUnit 引文验证失败', 502);
  }

  // 6. 去重检查
  const existingUnits = await prisma.knowledgePoint.findMany({
    where: { bookId },
    select: {
      id: true,
      title: true,
      principle: true,
    },
  });

  const deduplicatedUnits = verifiedUnits.filter(unit => {
    // 简单去重：标题和原则都不同
    return !existingUnits.some(
      existing =>
        existing.title.toLowerCase() === unit.title.toLowerCase() ||
        (existing.principle && existing.principle.toLowerCase() === unit.principle.toLowerCase())
    );
  });

  if (deduplicatedUnits.length === 0) {
    console.warn('所有 TrainingUnit 已存在，跳过');
    return;
  }

  // 7. 写入数据库
  for (const unit of deduplicatedUnits) {
    // 使用第一个 source chunk 作为主 evidence
    const primaryEvidenceId = unit.sourceChunkIds[0];

    // 将 difficulty 映射到数字
    const difficultyMap: Record<string, number> = {
      beginner: 1,
      intermediate: 2,
      advanced: 3,
    };

    await prisma.knowledgePoint.create({
      data: {
        bookId,
        evidenceId: primaryEvidenceId,
        title: unit.title,
        content: unit.principle, // 使用 principle 作为 content
        principle: unit.principle,
        trigger: unit.trigger,
        signals: JSON.stringify(unit.signals),
        wrongPatterns: JSON.stringify(unit.wrongPatterns),
        recommendedAction: unit.recommendedAction,
        reasoning: unit.reasoning,
        boundaries: unit.boundaries ?? null,
        difficulty: difficultyMap[unit.difficulty] || 1,
        sourceChapterIds: JSON.stringify(unit.sourceChapterIds),
        sourceChunkIds: JSON.stringify(unit.sourceChunkIds),
        sourceQuotes: JSON.stringify(unit.sourceQuotes),
      },
    });
  }

  console.log(
    `成功生成 ${deduplicatedUnits.length} 个 TrainingUnit (验证: ${verifiedUnits.length}, 原始: ${parsedUnits.length})`
  );
}
