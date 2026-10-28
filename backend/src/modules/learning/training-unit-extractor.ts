import type { PrismaClient } from '@prisma/client';
import type { LearningAiClient } from './ai-client.js';
import { normalizeForComparison } from './evidence-verification.js';
import { z } from 'zod';

/**
 * TrainingUnit 提取器
 *
 * Phase B 核心：从书籍章节中提取可训练的知识点
 * 不是"书中说了什么"，而是"用户应该学会在什么情况下如何判断和行动"
 */

export interface TrainingUnitInput {
  client: LearningAiClient;
  bookId: string;
  chapterId: string;
  evidenceChunks: Array<{
    id: string;
    content: string;
    locator?: string;
  }>;
  existingTitles?: string[]; // 用于去重
}

export interface ExtractedTrainingUnit {
  title: string;
  principle: string;
  trigger: string;
  signals: string[];
  wrongPatterns: string[];
  recommendedAction: string;
  reasoning: string;
  boundaries: string;
  difficulty: number;
  sourceChunkIds: string[];
  sourceQuotes: string[];
}

// Zod schema for AI response validation
const trainingUnitSchema = z.object({
  title: z.string(),
  principle: z.string(),
  trigger: z.string(),
  signals: z.array(z.string()),
  wrongPatterns: z.array(z.string()),
  recommendedAction: z.string(),
  reasoning: z.string(),
  boundaries: z.string(),
  difficulty: z.number().int().min(1).max(5),
  sourceQuotes: z.array(z.string()),
});

const unitsResponseSchema = z.object({
  units: z.array(trainingUnitSchema),
});

/**
 * 从 Evidence Chunks 提取训练单元
 */
export async function extractTrainingUnits(
  input: TrainingUnitInput
): Promise<ExtractedTrainingUnit[]> {
  const { client, evidenceChunks, existingTitles = [] } = input;

  if (evidenceChunks.length === 0) {
    return [];
  }

  // 构建提示
  const prompt = buildExtractionPrompt(evidenceChunks, existingTitles);

  // 调用 AI
  const result = await client.generateStructured({
    prompt,
    schema: { parse: (data: unknown) => unitsResponseSchema.parse(data) },
    temperature: 0.3,
    timeout: 90_000,
    kind: 'knowledge',
  });

  if (!result.units || !Array.isArray(result.units)) {
    return [];
  }

  // 将 AI 返回的 units 映射为 ExtractedTrainingUnit
  const extracted: ExtractedTrainingUnit[] = [];

  for (const unit of result.units) {
    // 验证 Evidence
    const verifiedQuotes = verifyQuotes(unit.sourceQuotes, evidenceChunks);

    if (verifiedQuotes.length === 0) {
      console.warn(JSON.stringify({ purpose: 'learning-generation-rejected', code: 'EVIDENCE_UNVERIFIED', quoteCount: unit.sourceQuotes.length }));
      continue;
    }

    // 检查重复
    if (isDuplicate(unit.title, existingTitles)) {
      console.warn(JSON.stringify({ purpose: 'learning-generation-rejected', code: 'DUPLICATE_TITLE' }));
      continue;
    }

    extracted.push({
      ...unit,
      sourceQuotes: verifiedQuotes,
      sourceChunkIds: evidenceChunks.map(c => c.id)
    });
  }

  return extracted;
}

/**
 * 构建提取提示词
 */
function buildExtractionPrompt(
  chunks: Array<{ content: string; locator?: string }>,
  existingTitles: string[]
): string {
  const evidenceText = chunks
    .map((c, i) => `[Evidence ${i + 1}${c.locator ? ` - ${c.locator}` : ''}]\n${c.content}`)
    .join('\n\n---\n\n');

  const existingList = existingTitles.length > 0
    ? `\n已有知识点（不要重复）：\n${existingTitles.map(t => `- ${t}`).join('\n')}`
    : '';

  return `# 任务：提取可训练的知识点

你是一个学习系统设计师。你的任务是从书籍章节中提取"训练单元"（Training Units）。

## 重要原则

这不是传统的"知识点提取"。我们不要：
- "作者说了什么"
- "书中提到了哪三个概念"
- "定义是什么"

我们要提取的是：
- **用户应该学会在什么情况下识别问题**
- **用户应该学会如何判断**
- **用户应该学会采取什么行动**
- **用户容易犯什么错误**

参考：驾考宝典
驾考不是考"交通法规第几条是什么"，而是考"出现这种路况应该怎么处理"。

## 输出要求

每个训练单元必须包含：

1. **title**: 简短训练点名称（20字以内）
2. **principle**: 核心原则（一句话）
3. **trigger**: 什么情况下应该想到这个原则
4. **signals**: 现实中的识别信号（3-5个具体信号）
5. **wrongPatterns**: 常见错误行为（3-5个具体错误）
6. **recommendedAction**: 推荐的具体行动
7. **reasoning**: 为什么应该这样做
8. **boundaries**: 什么情况下不适用这个原则
9. **difficulty**: 难度（1-5）
10. **sourceQuotes**: 原文引用（必须逐字来自下面的 Evidence）

## Evidence

${evidenceText}${existingList}

## 输出格式

返回 JSON，格式如下：

\`\`\`json
{
  "units": [
    {
      "title": "识别关键对话",
      "principle": "当对话同时具备高风险、不同观点、激烈情绪时，就是关键对话",
      "trigger": "当你感觉到对话气氛紧张，或者发现对方开始防御、攻击时",
      "signals": [
        "双方声音变大或变得冷淡",
        "对方开始频繁打断",
        "你感到心跳加速或肌肉紧张",
        "对话从问题讨论变成人身攻击",
        "有人开始沉默或准备离开"
      ],
      "wrongPatterns": [
        "误以为只是普通争论，继续强推自己观点",
        "忽视情绪信号，只关注事实",
        "等到完全失控才意识到问题",
        "认为对方就是故意找茬"
      ],
      "recommendedAction": "暂停对话，先处理情绪和安全感，再回到内容",
      "reasoning": "关键对话中，情绪和安全感比内容更重要。如果对方感到不安全，再好的观点也无法被接受",
      "boundaries": "如果对方明确表示需要冷静，不要强行继续对话",
      "difficulty": 2,
      "sourceQuotes": [
        "关键对话有三个特征：高风险、不同观点、激烈情绪",
        "当对话从问题讨论变成人身攻击时，你就知道对话已经不再安全"
      ]
    }
  ]
}
\`\`\`

开始提取。`;
}

/**
 * 验证引用
 */
function verifyQuotes(
  quotes: string[],
  chunks: Array<{ content: string }>
): string[] {
  const verified: string[] = [];

  for (const quote of quotes) {
    const normalized = normalizeForComparison(quote);

    const found = chunks.some(chunk => {
      const chunkNormalized = normalizeForComparison(chunk.content);
      return chunkNormalized.includes(normalized);
    });

    if (found) {
      verified.push(quote);
    } else {
      console.warn(JSON.stringify({ purpose: 'learning-generation-rejected', code: 'QUOTE_NOT_FOUND' }));
    }
  }

  return verified;
}

/**
 * 检查是否重复
 */
function isDuplicate(title: string, existingTitles: string[]): boolean {
  const normalized = title.toLowerCase().trim();
  return existingTitles.some(
    existing => existing.toLowerCase().trim() === normalized
  );
}

/**
 * 保存训练单元到数据库
 */
export async function saveTrainingUnit(
  prisma: PrismaClient,
  bookId: string,
  evidenceId: string,
  unit: ExtractedTrainingUnit
): Promise<string> {
  const kp = await prisma.knowledgePoint.create({
    data: {
      bookId,
      evidenceId,
      title: unit.title,
      content: unit.principle, // 简短描述复用 content 字段
      principle: unit.principle,
      trigger: unit.trigger,
      signals: JSON.stringify(unit.signals),
      wrongPatterns: JSON.stringify(unit.wrongPatterns),
      recommendedAction: unit.recommendedAction,
      reasoning: unit.reasoning,
      boundaries: unit.boundaries,
      difficulty: unit.difficulty,
      sourceChunkIds: JSON.stringify(unit.sourceChunkIds),
      sourceQuotes: JSON.stringify(unit.sourceQuotes),
    }
  });

  return kp.id;
}
