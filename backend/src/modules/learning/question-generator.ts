// @ts-nocheck
// TODO: This file is incomplete and not currently used in production
// It needs to be properly integrated with the scenario-question-generator
import type { PrismaClient } from '@prisma/client';
import { callAi, extractJson } from './ai-http-client.js';
import { verifyQuotes } from './evidence-verification.js';
import { LearningRequestError } from './errors.js';
import type { ResolvedAiConfig } from './schema.js';
import { z } from 'zod';

/**
 * Question 题型
 */
const ALLOWED_QUESTION_TYPES = [
  'situation_judgment',     // 情景判断
  'best_action',           // 最佳行动
  'mistake_identification', // 错误识别
  'dialogue_response',     // 对话回应
  'sequence_judgment',     // 顺序判断
  'principle_transfer',    // 原则迁移
  'boundary_case',         // 边界题
] as const;

type QuestionType = typeof ALLOWED_QUESTION_TYPES[number];

/**
 * Question Schema (AI 输出)
 */
const questionOutputSchema = z.object({
  type: z.enum(ALLOWED_QUESTION_TYPES),
  scenario: z.string().trim().min(20).max(800),
  question: z.string().trim().min(10).max(400),
  options: z.array(z.string().trim().min(5).max(300)).min(2).max(6),
  correctAnswerIndex: z.number().int().min(0).max(5),
  explanation: z.string().trim().min(20).max(1000),
  commonMistake: z.string().trim().min(10).max(500),
  sourceQuote: z.string().trim().min(8).max(600),
});

type QuestionOutput = z.infer<typeof questionOutputSchema>;

/**
 * 低质量题过滤器
 */
function isLowQualityQuestion(question: QuestionOutput): { isLowQuality: boolean; reason?: string } {
  const { scenario, question: questionText, options, correctAnswerIndex } = question;

  // 1. 检查是否是章节回忆题
  if (
    /第[0-9一二三四五六七八九十]+章/.test(questionText) ||
    /根据第[0-9一二三四五六七八九十]+章/.test(questionText) ||
    /章节|原文|书中/.test(questionText)
  ) {
    return { isLowQuality: true, reason: '章节回忆题' };
  }

  // 2. 检查是否是定义背诵题
  if (
    /定义是|什么是.*的定义|下列.*定义/.test(questionText) ||
    /概念是|什么是.*的概念/.test(questionText)
  ) {
    // 除非是专业术语
    if (!/关键对话|安全感|对话氛围/.test(questionText)) {
      return { isLowQuality: true, reason: '定义背诵题' };
    }
  }

  // 3. 检查是否缺少现实场景
  if (scenario.length < 30) {
    return { isLowQuality: true, reason: '场景描述太短' };
  }

  // 4. 检查是否没有行动/判断
  if (
    !/(应该|最好|建议|首先|接下来|如何|怎么|处理|做法|回应|判断)/.test(questionText)
  ) {
    return { isLowQuality: true, reason: '缺少行动或判断' };
  }

  // 5. 检查答案是否可从题干直接抄
  const correctAnswer = options[correctAnswerIndex];
  if (scenario.includes(correctAnswer) || questionText.includes(correctAnswer)) {
    return { isLowQuality: true, reason: '答案可从题干直接抄' };
  }

  // 6. 检查选项是否过于相似
  const uniqueOptions = new Set(options.map(o => o.toLowerCase().trim()));
  if (uniqueOptions.size < options.length) {
    return { isLowQuality: true, reason: '选项重复' };
  }

  return { isLowQuality: false };
}

/**
 * 生成 Question 的 Prompt
 */
function buildQuestionPrompt(
  trainingUnit: {
    id: string;
    title: string;
    principle: string;
    trigger: string;
    signals: string; // JSON array
    wrongPatterns: string; // JSON array
    recommendedAction: string;
    reasoning: string;
    sourceQuotes: string; // JSON array
  },
  evidenceContent: string[],
  count: number
): string {
  const signals = JSON.parse(trainingUnit.signals) as string[];
  const wrongPatterns = JSON.parse(trainingUnit.wrongPatterns) as string[];
  const sourceQuotes = JSON.parse(trainingUnit.sourceQuotes) as string[];

  return `You are a training question designer. Your task is to create **scenario-based questions** that train real-world judgment and action.

# TrainingUnit

**Title**: ${trainingUnit.title}

**Principle**: ${trainingUnit.principle}

**Trigger**: ${trainingUnit.trigger}

**Recognition Signals**:
${signals.map((s, i) => `${i + 1}. ${s}`).join('\n')}

**Common Mistakes**:
${wrongPatterns.map((w, i) => `${i + 1}. ${w}`).join('\n')}

**Recommended Action**: ${trainingUnit.recommendedAction}

**Reasoning**: ${trainingUnit.reasoning}

**Source Quotes**:
${sourceQuotes.map((q, i) => `${i + 1}. "${q}"`).join('\n')}

# Task

Generate ${count} high-quality scenario-based questions that train this principle.

Each question must:
1. Present a **realistic situation** (work, relationships, family, etc.)
2. Ask for **judgment or action** (not recall or definition)
3. Have **4 options** with one clearly best answer
4. Explain **why** the correct answer works
5. Explain **common mistake** people make
6. Include **exact quote** from source as evidence

# Question Types

Use these types (vary them):
- **situation_judgment**: "In this situation, what should you recognize?"
- **best_action**: "What's the best next step?"
- **mistake_identification**: "What's wrong with this person's approach?"
- **dialogue_response**: "How should you respond?"
- **sequence_judgment**: "What should you do first?"
- **principle_transfer**: Apply the same principle to a different context (work/family/friends)
- **boundary_case**: "When should you NOT apply this principle?"

# PROHIBITED Question Patterns

DO NOT generate:
- "What did chapter X say?"
- "What is the definition of Y?"
- "According to the book..."
- "The author listed how many..."
- "Which case in the book..."
- Pure recall or memorization questions

# Output Format

Return a JSON array:

\`\`\`json
[
  {
    "type": "situation_judgment" | "best_action" | "mistake_identification" | "dialogue_response" | "sequence_judgment" | "principle_transfer" | "boundary_case",
    "scenario": "Realistic situation description (50-200 chars)",
    "question": "What should [person] do/recognize/respond?",
    "options": [
      "Option A",
      "Option B",
      "Option C",
      "Option D"
    ],
    "correctAnswerIndex": 0,
    "explanation": "Why this is the best choice and how it applies the principle",
    "commonMistake": "Why people often choose the wrong option",
    "sourceQuote": "Exact quote from the TrainingUnit's source quotes above"
  }
]
\`\`\`

CRITICAL:
- sourceQuote MUST be one of the quotes from the TrainingUnit above (verbatim)
- Do NOT make up new quotes
- Each question MUST have a realistic scenario
- Focus on judgment and action, NOT recall

Return ONLY the JSON array, no explanation.`;
}

/**
 * 生成 Questions
 */
export async function generateQuestions(
  prisma: PrismaClient,
  config: ResolvedAiConfig,
  bookId: string,
  trainingUnitIds: string[],
  questionsPerUnit: number,
  signal?: AbortSignal
): Promise<number> {
  let totalGenerated = 0;

  for (const unitId of trainingUnitIds) {
    // 1. 获取 TrainingUnit
    const unit = await prisma.knowledgePoint.findUnique({
      where: { id: unitId },
      select: {
        id: true,
        bookId: true,
        title: true,
        principle: true,
        trigger: true,
        signals: true,
        wrongPatterns: true,
        recommendedAction: true,
        reasoning: true,
        sourceChunkIds: true,
        sourceQuotes: true,
      },
    });

    if (!unit || unit.bookId !== bookId) {
      console.warn(`TrainingUnit ${unitId} not found or bookId mismatch`);
      continue;
    }

    // 2. 获取 Evidence 内容（用于验证）
    const sourceChunkIds = JSON.parse(unit.sourceChunkIds) as string[];
    const evidenceChunks = await prisma.bookEvidenceChunk.findMany({
      where: { id: { in: sourceChunkIds } },
      select: { content: true },
    });

    const evidenceContent = evidenceChunks
      .map(e => e.content)
      .filter((c): c is string => c !== null);

    if (evidenceContent.length === 0) {
      console.warn(`TrainingUnit ${unitId} 无有效 Evidence`);
      continue;
    }

    // 3. 调用 AI 生成 Questions
    const prompt = buildQuestionPrompt(unit, evidenceContent, questionsPerUnit);

    const aiResponse = await callAi({
      config,
      prompt,
      systemPrompt: 'You are a training question designer. Output valid JSON only.',
      temperature: 0.4,
      timeout: 60_000,
    });

    // 4. 解析响应
    let parsedQuestions: unknown[];
    try {
      const extracted = extractJson(aiResponse.content);
      if (!Array.isArray(extracted)) {
        console.warn(`TrainingUnit ${unitId}: AI 未返回数组`);
        continue;
      }
      parsedQuestions = extracted;
    } catch (error) {
      console.warn(
        `TrainingUnit ${unitId}: AI 返回无效 JSON`,
        error instanceof Error ? error.message : String(error)
      );
      continue;
    }

    // 5. 验证 Schema
    const validatedQuestions: QuestionOutput[] = [];

    for (let i = 0; i < parsedQuestions.length; i++) {
      const result = questionOutputSchema.safeParse(parsedQuestions[i]);
      if (!result.success) {
        console.warn(`TrainingUnit ${unitId} Question ${i + 1}: Schema 验证失败`, result.error.message);
        continue;
      }
      validatedQuestions.push(result.data);
    }

    // 6. 低质量过滤
    const filteredQuestions = validatedQuestions.filter(q => {
      const check = isLowQualityQuestion(q);
      if (check.isLowQuality) {
        console.warn(`TrainingUnit ${unitId}: 低质量题被拒绝 - ${check.reason}`);
        return false;
      }
      return true;
    });

    // 7. Evidence Verification
    const sourceQuotes = JSON.parse(unit.sourceQuotes) as string[];
    const verifiedQuestions = filteredQuestions.filter(q => {
      // sourceQuote 必须是 TrainingUnit 的某个 sourceQuote
      const isValidQuote = sourceQuotes.some(sq => {
        return sq.trim().toLowerCase() === q.sourceQuote.trim().toLowerCase();
      });

      if (!isValidQuote) {
        console.warn(`TrainingUnit ${unitId}: Question 引文不在 TrainingUnit sourceQuotes 中`);
        return false;
      }

      return true;
    });

    if (verifiedQuestions.length === 0) {
      console.warn(`TrainingUnit ${unitId}: 无合格 Question`);
      continue;
    }

    // 8. 写入数据库
    for (const q of verifiedQuestions) {
      await prisma.learningQuestion.create({
        data: {
          bookId,
          knowledgePointId: unitId,
          type: 'multiple_choice',
          category: q.type as any, // 使用 category 字段存储题型
          prompt: `${q.scenario}\n\n${q.question}`,
          options: JSON.stringify(q.options),
          optionExplanations: JSON.stringify({}),
          referenceAnswer: q.options[q.correctAnswerIndex],
          explanation: `${q.explanation}\n\n**常见错误**: ${q.commonMistake}`,
          sourceQuotes: JSON.stringify([q.sourceQuote]),
          scoringRule: 'exact_match',
          difficulty: 'medium',
          isReview: false,
        },
      });
      totalGenerated++;
    }

    console.log(
      `TrainingUnit "${unit.title}": 生成 ${verifiedQuestions.length} 题 (验证: ${filteredQuestions.length}, 原始: ${parsedQuestions.length})`
    );
  }

  return totalGenerated;
}
