import type { PrismaClient } from '@prisma/client';
import type { LearningAiClient } from './ai-client.js';
import { normalizeForComparison } from './evidence-verification.js';
import { isLowQualityQuestion } from './question-quality-filter.js';
import { z } from 'zod';

/**
 * 场景化问题生成器
 *
 * Phase B 核心：基于 TrainingUnit 生成现实场景问题
 * 不考"第几章说了什么"，而考"遇到这种情况应该怎么办"
 */

export interface ScenarioQuestionInput {
  client: LearningAiClient;
  knowledgePointId: string;
  bookId: string;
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
  count?: number;
  existingScenarios?: string[]; // 用于避免重复场景
}

export interface GeneratedQuestion {
  type: 'scenario_judgment' | 'best_action' | 'next_action' | 'error_identification' | 'dialogue_response' | 'principle_transfer' | 'boundary_judgment';
  scenario: string;
  question: string;
  options: string[];
  correctAnswerIndex: number;
  explanation: string;
  commonMistake: string;
  sourceQuotes: string[];
}

// Zod schema for AI response validation
const questionSchema = z.object({
  type: z.enum(['scenario_judgment', 'best_action', 'next_action', 'error_identification', 'dialogue_response', 'principle_transfer', 'boundary_judgment']),
  scenario: z.string(),
  question: z.string(),
  options: z.array(z.string()).min(3).max(4),
  correctAnswerIndex: z.number().int().min(0).max(3),
  explanation: z.string(),
  commonMistake: z.string(),
  sourceQuotes: z.array(z.string()),
});

const questionsResponseSchema = z.object({
  questions: z.array(questionSchema),
});

/**
 * 生成场景化问题
 */
export async function generateScenarioQuestions(
  input: ScenarioQuestionInput
): Promise<GeneratedQuestion[]> {
  const { client, knowledgePoint, count = 1, existingScenarios = [] } = input;

  // 构建提示
  const prompt = buildQuestionPrompt(knowledgePoint, count, existingScenarios);

  // 调用 AI
  const result = await client.generateStructured({
    prompt,
    schema: { parse: (data: unknown) => questionsResponseSchema.parse(data) },
    temperature: 0.7,
    timeout: 45_000,
    kind: 'objective',
  });

  if (!result.questions || !Array.isArray(result.questions)) {
    return [];
  }

  // 验证每个问题
  const validated: GeneratedQuestion[] = [];

  for (const q of result.questions) {
    // 质量检查
    const qualityCheck = isLowQualityQuestion({
      type: q.type,
      scenario: q.scenario,
      question: q.question,
      options: q.options,
      correctAnswerIndex: q.correctAnswerIndex,
      explanation: q.explanation,
    });

    if (qualityCheck.isLowQuality) {
      console.warn(JSON.stringify({ purpose: 'learning-generation-rejected', code: 'LOW_QUALITY_QUESTION' }));
      continue;
    }

    // 验证 sourceQuotes
    const verifiedQuotes = verifyQuotesAgainstKP(
      q.sourceQuotes,
      knowledgePoint.sourceQuotes
    );

    if (verifiedQuotes.length === 0) {
      console.warn(JSON.stringify({ purpose: 'learning-generation-rejected', code: 'EVIDENCE_UNVERIFIED' }));
      continue;
    }

    // 检查场景重复
    if (isDuplicateScenario(q.scenario, existingScenarios)) {
      console.warn(JSON.stringify({ purpose: 'learning-generation-rejected', code: 'DUPLICATE_SCENARIO' }));
      continue;
    }

    validated.push({
      ...q,
      sourceQuotes: verifiedQuotes
    });
  }

  return validated;
}

/**
 * 构建问题生成提示
 */
function buildQuestionPrompt(
  kp: {
    title: string;
    principle: string;
    trigger: string;
    signals: string[];
    wrongPatterns: string[];
    recommendedAction: string;
    reasoning: string;
    boundaries: string;
    sourceQuotes: string[];
  },
  count: number,
  existingScenarios: string[]
): string {
  const existingList = existingScenarios.length > 0
    ? `\n已有场景（不要重复）：\n${existingScenarios.map(s => `- ${s.substring(0, 100)}...`).join('\n')}`
    : '';

  return `# 任务：生成场景化训练问题

基于以下训练单元，生成 ${count} 道现实场景问题。

## 训练单元

**标题**: ${kp.title}
**核心原则**: ${kp.principle}
**触发条件**: ${kp.trigger}

**识别信号**:
${kp.signals.map(s => `- ${s}`).join('\n')}

**常见错误**:
${kp.wrongPatterns.map(w => `- ${w}`).join('\n')}

**推荐行动**: ${kp.recommendedAction}
**原因**: ${kp.reasoning}
**边界**: ${kp.boundaries}

**原文依据**:
${kp.sourceQuotes.map(q => `> ${q}`).join('\n')}

${existingList}

## 重要原则

### 禁止的题型
- ❌ "第几章写了什么"
- ❌ "作者列出了几个..."
- ❌ "书中提到..."
- ❌ "定义是什么"
- ❌ "某个案例叫什么"

### 必须的题型
- ✅ scenario_judgment：给定现实场景，判断当前状态/行为/局面
- ✅ best_action：多个可选行为中选择最佳方案
- ✅ next_action：判断此刻下一步具体应该做什么
- ✅ error_identification：找出行为、判断或沟通过程中的核心错误
- ✅ dialogue_response：从具体对话中选择最合适的回应
- ✅ principle_transfer：把书中原则迁移到不同现实领域或新情境
- ✅ boundary_judgment：判断原则何时适用、何时不适用

### 场景要求
1. **必须是现实场景**，不能是书中案例复述
2. **必须包含足够细节**，让用户能够判断
3. **必须有明确的行动/判断需求**
4. **不同场景**：工作、情侣、家庭、朋友、客户等
5. **场景长度**：至少50字，描述清晰的情境

### 选项要求
1. **正确答案**必须符合训练单元的原则
2. **错误选项**必须来自常见错误行为
3. **不能有两个都对的选项**
4. **不能答案显而易见**（如：A.打人 B.冷静沟通）

### 解释要求
1. **为什么这个答案正确**
2. **错误选项为什么错**
3. **引用原文依据**

### 常见错误要求
1. 用户为什么容易选错
2. 这个错误在现实中的表现

## 题型分布

如果生成多题，优先覆盖不同训练类型，并且改变场景、错误诱因和判断点，禁止只换地点的换皮重复：
- scenario_judgment
- best_action
- next_action
- error_identification
- dialogue_response
- principle_transfer
- boundary_judgment
type 必须等于真实训练目的，禁止再用 comprehension/scenario/application。

## 输出格式

返回 JSON：

\`\`\`json
{
  "questions": [
    {
      "type": "next_action",
      "scenario": "你在团队会议上提出一个新方案，你的同事小李立刻打断你说：'这个想法根本不可行，你考虑过成本吗？'语气有些激动。其他同事开始低头看手机，气氛变得紧张。你注意到小李的脸有点红，双手交叉抱在胸前。",
      "question": "这时你应该首先做什么？",
      "options": [
        "立即解释方案的成本效益，证明自己是对的",
        "暂停讨论，先确认小李的具体担忧是什么",
        "请求会议主持人控制会议秩序",
        "忽略小李的反对，继续讲完方案"
      ],
      "correctAnswerIndex": 1,
      "explanation": "这是一个关键对话的典型场景：高风险（新方案）、不同观点（小李反对）、激烈情绪（语气激动、脸红）。此时最重要的是先处理安全感，确认对方的真实担忧，而不是急于证明自己。如果直接辩解，会让对话进一步失控。",
      "commonMistake": "很多人在被质疑时的第一反应是自我辩护，急于证明自己是对的。但在关键对话中，情绪和安全感比内容更重要。如果对方感到不安全，再好的解释也无法被听进去。",
      "sourceQuotes": [
        "关键对话有三个特征：高风险、不同观点、激烈情绪",
        "当对话从问题讨论变成人身攻击时，你就知道对话已经不再安全"
      ]
    }
  ]
}
\`\`\`

开始生成。`;
}

/**
 * 验证引用是否来自知识点的原文
 */
function verifyQuotesAgainstKP(
  quotes: string[],
  kpQuotes: string[]
): string[] {
  const verified: string[] = [];

  for (const quote of quotes) {
    const normalized = normalizeForComparison(quote);

    const found = kpQuotes.some(kpQuote => {
      const kpNormalized = normalizeForComparison(kpQuote);
      return kpNormalized.includes(normalized) || normalized.includes(kpNormalized);
    });

    if (found) {
      verified.push(quote);
    } else {
      console.warn(JSON.stringify({ purpose: 'learning-generation-rejected', code: 'QUOTE_NOT_FROM_KP' }));
    }
  }

  return verified;
}

/**
 * 检查场景是否重复
 */
function isDuplicateScenario(scenario: string, existing: string[]): boolean {
  const normalized = normalizeForComparison(scenario);

  return existing.some(ex => {
    const exNormalized = normalizeForComparison(ex);
    // 如果有超过 70% 的重叠，认为是重复
    const overlap = calculateOverlap(normalized, exNormalized);
    return overlap > 0.7;
  });
}

/**
 * 计算两个字符串的重叠度
 */
function calculateOverlap(a: string, b: string): number {
  const wordsA = new Set(a.split(/\s+/));
  const wordsB = new Set(b.split(/\s+/));

  const intersection = new Set([...wordsA].filter(w => wordsB.has(w)));
  const union = new Set([...wordsA, ...wordsB]);

  return intersection.size / union.size;
}

/**
 * 保存问题到数据库
 */
export async function saveScenarioQuestion(
  prisma: PrismaClient,
  sessionId: string,
  bookId: string,
  chapterId: string,
  evidenceId: string,
  knowledgePointId: string,
  sequence: number,
  question: GeneratedQuestion
): Promise<string> {
  const q = await prisma.learningQuestion.create({
    data: {
      sessionId,
      bookId,
      chapterId,
      evidenceId,
      knowledgePointId,
      sequence,
      type: question.type === 'scenario_judgment' || question.type === 'boundary_judgment' ? 'true_false' : 'multiple_choice',
      category: question.type,
      scenario: question.scenario,
      prompt: question.question,
      options: JSON.stringify(question.options),
      referenceAnswer: question.options[question.correctAnswerIndex],
      explanation: question.explanation,
      commonMistake: question.commonMistake,
      sourceChunkIds: '[]', // 从 knowledgePoint 获取
      sourceQuotes: JSON.stringify(question.sourceQuotes),
      evidenceHash: '',
      sourceGrade: 'A',
      scoringRule: 'binary',
      difficulty: 'medium',
      isReview: false,
    }
  });

  return q.id;
}
