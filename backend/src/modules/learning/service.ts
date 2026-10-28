import type { PrismaClient, Prisma } from '@prisma/client';
import type { CredentialStore } from '../credentials/store.js';
import { z } from 'zod';
import { LearningRequestError } from './errors.js';
import type { LearningAiClient } from './ai-client.js';
import { trainingUnitPracticeGenerator } from './training-unit-practice-generator.js';
import { listShelfBooks } from '../books/service.js';
import type { AnswerQuestionInput, GenerateSessionInput, GradeSubjectiveInput, HistoryQuery, InspirationGenerateInput, InspirationPracticeQuestionInput, InspirationReplaceInput, InspirationTodayQuery, InspirationUpdateInput, LegacyImportInput, LegacyQuery, LearningConfigInput, MasteryQuery, MonthlyAnalysisInput, MonthlyPlanConfirmationInput, MonthlyReportQuery, PathQuery, ReviewAnswerInput, ReviewConfirmationInput, ReviewCreateInput, ReviewMistakesQuery, ReviewTodayQuery, SubmitAnswersInput, TodaySessionQuery } from './schema.js';

export { LearningRequestError } from './errors.js';

const externalKeyFor = (userName: string) => `local:user:${userName.normalize('NFKC').trim().toLocaleLowerCase()}`;
const encodeJson = (value: unknown) => JSON.stringify(value);
const decodeJson = (value: string): string[] => JSON.parse(value) as string[];
const decodeStringArray = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
    if (typeof parsed === 'string') return decodeStringArray(parsed);
    return [];
  } catch {
    return [];
  }
};
const decodeObject = (value: string): Record<string, string> => JSON.parse(value) as Record<string, string>;
export const localDateFor = (timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

const generatedQuestionSchema = z.object({
  evidenceId: z.string().uuid(),
  evidenceHash: z.string().length(64),
  chapterId: z.string().uuid(),
  type: z.enum(['multiple_choice', 'true_false', 'short_answer']),
  category: z.enum([
    'scenario_judgment',
    'best_action',
    'next_action',
    'error_identification',
    'dialogue_response',
    'principle_transfer',
    'boundary_judgment',
    'comprehension',
    'scenario',
    'application',
  ]),
  prompt: z.string().trim().min(8).max(1000),
  options: z.array(z.string().trim().min(1).max(300)).max(6).default([]),
  optionExplanations: z.record(z.string().min(1).max(300), z.string().trim().min(8).max(1500)).default({}),
  referenceAnswer: z.string().trim().min(1).max(500),
  explanation: z.string().trim().min(8).max(1500),
  evidenceQuote: z.string().trim().min(8).max(600),
  scoringRule: z.enum(['exact_match', 'true_false', 'manual_reference']),
  difficulty: z.enum(['easy', 'medium', 'hard']),
  isReview: z.boolean(),
  reviewItemId: z.string().uuid().nullable().optional(),
  knowledgePointId: z.string().uuid().nullable().optional(),
  // Phase B：实操情景与原文引文（可选，兼容旧注入测试）
  scenario: z.string().trim().max(2000).optional(),
  sourceQuotes: z.array(z.string().trim().min(1).max(600)).max(10).optional(),
});

const generatedPracticeSchema = z.object({
  topic: z.string().trim().min(2).max(120),
  questions: z.array(generatedQuestionSchema).min(5).max(15),
});

export type GeneratedPractice = z.infer<typeof generatedPracticeSchema>;
export type LearningAiGenerator = (request: { prisma: PrismaClient; bookId: string; client: LearningAiClient; questionCount: number; reviewEvidenceIds: string[]; evidence: EligibleEvidence[] }) => Promise<GeneratedPractice>;
type EligibleEvidence = {
  id: string;
  chapterId: string;
  content: string;
  contentHash: string;
  sourceGrade: string;
  chapter: { id: string; number: number; title: string };
};

type InspirationEvidence = EligibleEvidence & {
  bookId: string;
  editionId: string;
  sourceLanguage: string;
  book: { id: string; title: string };
  edition: { id: string; language: string; publisher: string | null };
};

const inspirationSchema = z.object({
  evidenceId: z.string().uuid(),
  evidenceHash: z.string().length(64),
  bookId: z.string().uuid(),
  editionId: z.string().uuid(),
  chapterId: z.string().uuid(),
  sourceLanguage: z.string().trim().min(2).max(32),
  originalText: z.string().trim().min(8).max(800),
  translation: z.string().trim().max(1200).nullable().default(null),
  plainExplanation: z.string().trim().min(8).max(2000),
  realWorldApplication: z.string().trim().min(8).max(2000),
  reflectionQuestion: z.string().trim().min(8).max(1000),
});

export type GeneratedInspiration = z.infer<typeof inspirationSchema>;
export type LearningAiInspirationGenerator = (request: { client: LearningAiClient; evidence: InspirationEvidence }) => Promise<GeneratedInspiration>;

const practiceQuestionSchema = z.object({
  prompt: z.string().trim().min(8).max(1000),
  type: z.enum(['multiple_choice', 'short_answer']),
  options: z.array(z.string().trim().min(1).max(300)).max(6).default([]),
  referenceAnswer: z.string().trim().min(1).max(500),
  evidenceQuote: z.string().trim().min(8).max(600),
});
export type GeneratedInspirationPracticeQuestion = z.infer<typeof practiceQuestionSchema>;
export type LearningAiInspirationPracticeGenerator = (request: { client: LearningAiClient; evidence: InspirationEvidence; inspiration: string }) => Promise<GeneratedInspirationPracticeQuestion>;

const monthlyAnalysisSchema = z.object({
  progress: z.string().trim().min(1).max(2000),
  stableAbility: z.string().trim().min(1).max(500),
  weakPoint: z.string().trim().min(1).max(500),
  errorPattern: z.string().trim().min(1).max(1000),
  nextMonthFocus: z.string().trim().min(1).max(1000),
  bookSuggestion: z.string().trim().min(1).max(1000),
  practiceSuggestion: z.string().trim().min(1).max(1000),
  plan: z.object({ focus: z.array(z.string().trim().min(1).max(200)).min(1).max(5), weeklyQuestionCount: z.number().int().min(1).max(200), difficulty: z.enum(['easy', 'medium', 'hard']) }),
});
export type GeneratedMonthlyAnalysis = z.infer<typeof monthlyAnalysisSchema>;
export type LearningAiMonthlyAnalyzer = (request: { client: LearningAiClient; report: Record<string, unknown> }) => Promise<GeneratedMonthlyAnalysis>;

export const openAiCompatibleMonthlyAnalyzer: LearningAiMonthlyAnalyzer = async ({ client, report }) => {
  const prompt = [
    '你是学习月度分析助手。只能依据下列数据库聚合事实，不得补充不存在的学习行为、书籍或能力判断。',
    '只返回 JSON：{"progress":"...","stableAbility":"...","weakPoint":"...","errorPattern":"...","nextMonthFocus":"...","bookSuggestion":"...","practiceSuggestion":"...","plan":{"focus":["..."],"weeklyQuestionCount":数字,"difficulty":"easy|medium|hard"}}。',
    `聚合事实：${JSON.stringify(report)}`,
  ].join('\n');
  try {
    return await client.generateStructured({
      prompt,
      systemPrompt: '仅返回 JSON，不要 Markdown。',
      temperature: 0.2,
      timeout: 45_000,
      kind: 'generation',
      schema: { parse: (data: unknown) => monthlyAnalysisSchema.parse(data) },
    });
  } catch (error) {
    if (error instanceof LearningRequestError) throw error;
    throw new LearningRequestError('AI 返回的月度分析结构无效', 422);
  }
};

const subjectiveGradeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('graded'), score: z.number().int().min(0).max(10), rationale: z.string().trim().min(8).max(1500), evidenceId: z.string().uuid(), dimensionScores: z.record(z.string(), z.number().min(0).max(10)).default({}) }),
  z.object({ status: z.literal('insufficient_evidence') }),
]);

export type LearningAiGrader = (request: {
  client: LearningAiClient;
  prompt: string;
  answer: string;
  referenceAnswer: string;
  rubric: string;
  evidence: EligibleEvidence;
}) => Promise<z.infer<typeof subjectiveGradeSchema>>;

export const openAiCompatibleGenerator: LearningAiGenerator = (request) => trainingUnitPracticeGenerator(request);

export const openAiCompatibleGrader: LearningAiGrader = async ({ client, prompt, answer, referenceAnswer, rubric, evidence }) => {
  const instructions = [
    '你是严格的书本证据主观题评分器。只能依据下方题干、学习者作答、参考作答、固定评分量表和书本证据评分；禁止使用模型记忆、其他书籍或外部知识。',
    '若书本证据不足以支持参考作答或评价学习者作答，不要猜测；仅返回 {"status":"insufficient_evidence"}。',
    '否则只返回 JSON：{"status":"graded","score":0-10 的整数,"rationale":"必须引用证据原文的评分理由","evidenceId":"给定证据 ID","dimensionScores":{"dimension":0-10}}。dimensionScores 可按固定评分维度返回，没有维度时返回 {}。',
    `题干：${prompt}`,
    `学习者作答：${answer}`,
    `参考作答：${referenceAnswer}`,
    `固定评分量表：${rubric}`,
    `书本证据：${JSON.stringify({ id: evidence.id, hash: evidence.contentHash, chapter: evidence.chapter, content: evidence.content })}`,
  ].join('\n');
  try {
    return await client.generateStructured({
      prompt: instructions,
      systemPrompt: '仅返回 JSON，不要 Markdown。',
      temperature: 0,
      timeout: 45_000,
      kind: 'objective',
      schema: { parse: (data: unknown) => subjectiveGradeSchema.parse(data) },
    });
  } catch (error) {
    if (error instanceof LearningRequestError || error instanceof z.ZodError) {
      if (error instanceof z.ZodError) throw new LearningRequestError('AI 返回的评分结构无效', 422);
      throw error;
    }
    if (error instanceof Error && error.name === 'AbortError') throw new LearningRequestError('AI 评分服务响应超时', 504);
    throw new LearningRequestError('AI 评分服务暂时不可用', 502);
  }
};

export const openAiCompatibleInspirationGenerator: LearningAiInspirationGenerator = async ({ client, evidence }) => {
  const prompt = [
    '你是严格的每日书本灵感生成器。只能使用下面这一条已入库的书本证据；禁止使用模型记忆、其他书籍、书源网站或任何外部知识。无法仅依据证据完成时必须返回空字符串字段，而不是猜测。',
    '只返回 JSON：{"evidenceId":"...","evidenceHash":"...","bookId":"...","editionId":"...","chapterId":"...","sourceLanguage":"...","originalText":"连续原文摘录","translation":"中文翻译或 null","plainExplanation":"通俗解释","realWorldApplication":"现实应用","reflectionQuestion":"思考问题"}。',
    'evidenceId/evidenceHash/bookId/editionId/chapterId/sourceLanguage 必须逐字复制。originalText 必须是证据正文连续摘录。若 sourceLanguage 不是 zh/zh-CN/zh-Hans，translation 必须是非空中文译文；否则 translation 必须为 null。',
    `证据：${JSON.stringify(evidence)}`,
  ].join('\n');
  try {
    return await client.generateStructured({
      prompt,
      systemPrompt: '仅返回 JSON，不要 Markdown。',
      temperature: 0.2,
      timeout: 45_000,
      kind: 'generation',
      schema: { parse: (data: unknown) => inspirationSchema.parse(data) },
    });
  } catch (error) {
    if (error instanceof LearningRequestError) throw error;
    throw new LearningRequestError('AI 灵感服务暂时不可用', 502);
  }
};

export const openAiCompatibleInspirationPracticeGenerator: LearningAiInspirationPracticeGenerator = async ({ client, evidence, inspiration }) => {
  const prompt = [
    '你是严格的书本证据练习题生成器。只能使用下方同一条书本证据；禁止使用模型记忆、其他书籍、书源网站或外部知识。',
    '只返回 JSON：{"prompt":"...","type":"multiple_choice 或 short_answer","options":["..."],"referenceAnswer":"...","evidenceQuote":"连续原文引文"}。multiple_choice 必须含 2 至 6 个选项且 referenceAnswer 是其中之一；short_answer 的 options 必须为空。',
    `灵感（仅作主题，不可引入新事实）：${inspiration}`,
    `证据：${JSON.stringify(evidence)}`,
  ].join('\n');
  try {
    return await client.generateStructured({
      prompt,
      systemPrompt: '仅返回 JSON，不要 Markdown。',
      temperature: 0.2,
      timeout: 45_000,
      kind: 'generation',
      schema: { parse: (data: unknown) => practiceQuestionSchema.parse(data) },
    });
  } catch (error) {
    if (error instanceof LearningRequestError) throw error;
    throw new LearningRequestError('AI 灵感练习题服务暂时不可用', 502);
  }
};

export async function upsertLearningConfig(prisma: PrismaClient, input: LearningConfigInput) {
  const externalKey = externalKeyFor(input.userName);
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const user = await tx.user.upsert({ where: { externalKey }, create: { externalKey, displayName: input.userName }, update: { displayName: input.userName } });
    const profile = await tx.learningProfile.upsert({ where: { userId: user.id }, create: { userId: user.id, ...input.profile, goals: encodeJson(input.profile.goals) }, update: { ...input.profile, goals: encodeJson(input.profile.goals) } });
    const preferences = await tx.learningPreferences.upsert({ where: { userId: user.id }, create: { userId: user.id, ...input.preferences, contentTypes: encodeJson(input.preferences.contentTypes) }, update: { ...input.preferences, contentTypes: encodeJson(input.preferences.contentTypes) } });
    return { user: { id: user.id, displayName: user.displayName }, profile: { ...profile, goals: decodeJson(profile.goals) }, preferences: { ...preferences, contentTypes: decodeJson(preferences.contentTypes) } };
  });
}

export async function getLearningConfig(prisma: PrismaClient, userName: string) {
  const user = await prisma.user.findUnique({ where: { externalKey: externalKeyFor(userName) }, include: { learningProfile: true, learningPreferences: true } });
  if (!user?.learningProfile || !user.learningPreferences) return null;
  return { user: { id: user.id, displayName: user.displayName }, profile: { ...user.learningProfile, goals: decodeJson(user.learningProfile.goals) }, preferences: { ...user.learningPreferences, contentTypes: decodeJson(user.learningPreferences.contentTypes) } };
}

export async function practiceUser(prisma: PrismaClient, userName: string) {
  const externalKey = externalKeyFor(userName);
  const user = await prisma.user.upsert({ where: { externalKey }, create: { externalKey, displayName: userName, learningProfile: { create: {} } }, update: { displayName: userName }, include: { learningProfile: true } });
  return { id: user.id, timezone: user.learningProfile?.timezone ?? 'Asia/Shanghai' };
}

export const activeEvidenceWhere = (bookId: string) => ({ kind: 'text_chunk', isActive: true, allowedForLearning: true, content: { not: null }, contentHash: { not: null }, chapterId: { not: null }, source: { edition: { bookId }, OR: [{ grade: { in: ['A', 'B'] } }, { type: 'local' }] } });

export const sourceCanSupportLearning = (source: { grade: string; type: string }) => ['A', 'B'].includes(source.grade) || source.type === 'local';

export async function eligibleEvidence(prisma: PrismaClient, bookId: string, userId?: string): Promise<EligibleEvidence[]> {
  const chunks = await prisma.bookEvidenceChunk.findMany({ where: { ...activeEvidenceWhere(bookId), source: { ...activeEvidenceWhere(bookId).source, edition: { bookId, book: userId ? { OR: [{ userId: null }, { userId }] } : undefined } } }, include: { source: true, chapter: true }, orderBy: [{ chapterId: 'asc' }, { sequence: 'asc' }, { id: 'asc' }] });
  return chunks.flatMap((chunk) => chunk.content && chunk.contentHash && chunk.chapter ? [{ id: chunk.id, chapterId: chunk.chapterId!, content: chunk.content, contentHash: chunk.contentHash, sourceGrade: chunk.source.grade, chapter: { id: chunk.chapter.id, number: chunk.chapter.number, title: chunk.chapter.title } }] : []);
}

async function inspirationEvidence(prisma: PrismaClient, excludedEvidenceIds: string[] = [], userId?: string): Promise<InspirationEvidence[]> {
  const chunks = await prisma.bookEvidenceChunk.findMany({ where: { kind: 'text_chunk', isActive: true, allowedForLearning: true, content: { not: null }, contentHash: { not: null }, chapterId: { not: null }, id: { notIn: excludedEvidenceIds }, source: { OR: [{ grade: { in: ['A', 'B'] } }, { type: 'local' }], edition: { book: userId ? { OR: [{ userId: null }, { userId }] } : undefined } } }, include: { source: { include: { edition: { include: { book: true } } } }, chapter: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  return chunks.flatMap((chunk) => chunk.content && chunk.contentHash && chunk.chapter ? [{ id: chunk.id, chapterId: chunk.chapter.id, content: chunk.content, contentHash: chunk.contentHash, sourceGrade: chunk.source.grade, chapter: { id: chunk.chapter.id, number: chunk.chapter.number, title: chunk.chapter.title }, bookId: chunk.source.edition.bookId, editionId: chunk.source.edition.id, sourceLanguage: chunk.source.edition.language, book: { id: chunk.source.edition.book.id, title: chunk.source.edition.book.title }, edition: { id: chunk.source.edition.id, language: chunk.source.edition.language, publisher: chunk.source.edition.publisher } }] : []);
}

function publicInspiration(item: any) {
  return { id: item.id, revision: item.revision, localDate: item.day.localDate, timezone: item.day.timezone, book: { id: item.book.id, title: item.book.title, authors: decodeJson(item.book.authors) }, edition: { id: item.edition.id, language: item.edition.language, publisher: item.edition.publisher }, chapter: { id: item.chapter.id, number: item.chapter.number, title: item.chapter.title }, evidence: { id: item.evidenceId, hash: item.evidenceHash, sourceGrade: item.evidence.source.grade, locator: item.evidence.locator }, sourceLanguage: item.sourceLanguage, originalText: item.originalText, translation: item.translation, plainExplanation: item.plainExplanation || item.insight, realWorldApplication: item.realWorldApplication, reflectionQuestion: item.reflectionQuestion, favorite: item.favorite, reflection: item.reflection, createdAt: item.createdAt, updatedAt: item.updatedAt };
}

async function loadInspiration(prisma: PrismaClient, id: string, userId: string) {
  return prisma.dailyInspiration.findFirst({ where: { id, userId }, include: { day: true, book: true, edition: true, chapter: true, evidence: { include: { source: true } } } });
}

function validateGeneratedInspiration(generated: GeneratedInspiration, evidence: InspirationEvidence) {
  if (generated.evidenceId !== evidence.id || generated.evidenceHash !== evidence.contentHash || generated.bookId !== evidence.bookId || generated.editionId !== evidence.editionId || generated.chapterId !== evidence.chapterId || generated.sourceLanguage !== evidence.sourceLanguage) throw new LearningRequestError('AI 引用了无效或已变化的灵感证据', 422);
  if (!evidence.content.includes(generated.originalText)) throw new LearningRequestError('灵感原文无法在书本证据中核验', 422);
  const isChinese = /^(zh|中文)/i.test(evidence.sourceLanguage);
  if (isChinese && generated.translation) throw new LearningRequestError('中文证据不应生成额外译文', 422);
  if (!isChinese && !generated.translation) throw new LearningRequestError('外语证据必须提供 AI 翻译', 422);
}

async function currentInspirationEvidence(prisma: PrismaClient, item: any): Promise<InspirationEvidence | null> {
  const chunks = await inspirationEvidence(prisma, [], item.userId);
  const evidence = chunks.find((candidate) => candidate.id === item.evidenceId);
  if (!evidence || item.evidenceHash !== evidence.contentHash || item.bookId !== evidence.bookId || item.editionId !== evidence.editionId || item.chapterId !== evidence.chapterId) return null;
  return evidence;
}

function inspirationInclude() { return { day: true, book: true, edition: true, chapter: true, evidence: { include: { source: true } } } as const; }

export async function getTodayInspiration(prisma: PrismaClient, input: InspirationTodayQuery) {
  const user = await practiceUser(prisma, input.userName);
  const day = await prisma.dailyInspirationDay.findUnique({ where: { userId_localDate: { userId: user.id, localDate: localDateFor(user.timezone) } } });
  if (!day) return null;
  const item = await prisma.dailyInspiration.findUnique({ where: { dayId_revision: { dayId: day.id, revision: day.currentRevision } }, include: inspirationInclude() });
  return item ? publicInspiration(item) : null;
}

export async function generateDailyInspiration(prisma: PrismaClient, input: Pick<InspirationGenerateInput, 'userName'>, client: LearningAiClient, generator: LearningAiInspirationGenerator = openAiCompatibleInspirationGenerator) {
  const user = await practiceUser(prisma, input.userName);
  const localDate = localDateFor(user.timezone);
  const existingDay = await prisma.dailyInspirationDay.findUnique({ where: { userId_localDate: { userId: user.id, localDate } } });
  if (existingDay?.currentRevision) {
    const current = await prisma.dailyInspiration.findUnique({ where: { dayId_revision: { dayId: existingDay.id, revision: existingDay.currentRevision } }, include: inspirationInclude() });
    if (current) return { cached: true, inspiration: publicInspiration(current) };
  }
  const evidence = (await inspirationEvidence(prisma, [], user.id))[0];
  if (!evidence) throw new LearningRequestError('没有可用于生成每日灵感的有效正文证据', 422);
  const generated = inspirationSchema.parse(await generator({ client, evidence }));
  validateGeneratedInspiration(generated, evidence);
  const stored = await prisma.$transaction(async (tx) => {
    const currentEvidence = (await inspirationEvidence(tx as PrismaClient, [], user.id)).find((item) => item.id === evidence.id);
    if (!currentEvidence) throw new LearningRequestError('生成期间灵感证据已失效', 422);
    validateGeneratedInspiration(generated, currentEvidence);
    const day = await tx.dailyInspirationDay.upsert({ where: { userId_localDate: { userId: user.id, localDate } }, create: { userId: user.id, localDate, timezone: user.timezone, currentRevision: 0 }, update: {} });
    if (day.currentRevision) {
      const current = await tx.dailyInspiration.findUnique({ where: { dayId_revision: { dayId: day.id, revision: day.currentRevision } }, include: inspirationInclude() });
      if (current) return current;
    }
    return tx.dailyInspiration.create({ data: { dayId: day.id, revision: 1, userId: user.id, bookId: evidence.bookId, editionId: evidence.editionId, chapterId: evidence.chapterId, evidenceId: evidence.id, evidenceHash: evidence.contentHash, sourceLanguage: evidence.sourceLanguage, originalText: generated.originalText, translation: generated.translation, insight: generated.plainExplanation, plainExplanation: generated.plainExplanation, realWorldApplication: generated.realWorldApplication, reflectionQuestion: generated.reflectionQuestion, modelName: client.modelName ?? null }, include: inspirationInclude() }).then(async (item) => { await tx.dailyInspirationDay.update({ where: { id: day.id }, data: { currentRevision: 1 } }); return item; });
  });
  return { cached: stored.revision > 1 || Boolean(existingDay?.currentRevision), inspiration: publicInspiration(stored) };
}

export async function replaceDailyInspiration(prisma: PrismaClient, id: string, input: Pick<InspirationReplaceInput, 'userName'>, client: LearningAiClient, generator: LearningAiInspirationGenerator = openAiCompatibleInspirationGenerator) {
  const user = await practiceUser(prisma, input.userName);
  const current = await loadInspiration(prisma, id, user.id);
  if (!current) throw new LearningRequestError('每日灵感不存在', 404);
  const history = await prisma.dailyInspiration.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 14, select: { evidenceId: true } });
  const candidates = await inspirationEvidence(prisma, [...new Set(history.map((item) => item.evidenceId))], user.id);
  const evidence = candidates[0];
  if (!evidence) throw new LearningRequestError('没有可替换的近期未使用证据', 422);
  const generated = inspirationSchema.parse(await generator({ client, evidence }));
  validateGeneratedInspiration(generated, evidence);
  const stored = await prisma.$transaction(async (tx) => {
    const fresh = await loadInspiration(tx as PrismaClient, id, user.id);
    if (!fresh || fresh.day.currentRevision !== current.revision) throw new LearningRequestError('每日灵感已被更新，请刷新后重试', 409);
    const currentEvidence = (await inspirationEvidence(tx as PrismaClient, [], user.id)).find((item) => item.id === evidence.id);
    if (!currentEvidence) throw new LearningRequestError('替换期间灵感证据已失效', 422);
    validateGeneratedInspiration(generated, currentEvidence);
    const nextRevision = fresh.revision + 1;
    const item = await tx.dailyInspiration.create({ data: { dayId: fresh.dayId, revision: nextRevision, userId: user.id, bookId: evidence.bookId, editionId: evidence.editionId, chapterId: evidence.chapterId, evidenceId: evidence.id, evidenceHash: evidence.contentHash, sourceLanguage: evidence.sourceLanguage, originalText: generated.originalText, translation: generated.translation, insight: generated.plainExplanation, plainExplanation: generated.plainExplanation, realWorldApplication: generated.realWorldApplication, reflectionQuestion: generated.reflectionQuestion, modelName: client.modelName ?? null }, include: inspirationInclude() });
    await tx.dailyInspirationDay.update({ where: { id: fresh.dayId }, data: { currentRevision: nextRevision } });
    return item;
  });
  return { cached: false, inspiration: publicInspiration(stored) };
}

export async function updateDailyInspiration(prisma: PrismaClient, id: string, input: InspirationUpdateInput) {
  const user = await practiceUser(prisma, input.userName);
  const current = await loadInspiration(prisma, id, user.id);
  if (!current) throw new LearningRequestError('每日灵感不存在', 404);
  const item = await prisma.dailyInspiration.update({ where: { id }, data: { ...(input.favorite === undefined ? {} : { favorite: input.favorite }), ...(input.reflection === undefined ? {} : { reflection: input.reflection }) }, include: inspirationInclude() });
  return publicInspiration(item);
}

export async function getDailyInspirationEvidence(prisma: PrismaClient, id: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const item = await loadInspiration(prisma, id, user.id);
  if (!item) return null;
  const evidence = await currentInspirationEvidence(prisma, item);
  if (!evidence) throw new LearningRequestError('灵感证据已失效，无法展示', 422);
  return { id: evidence.id, content: evidence.content, contentHash: evidence.contentHash, locator: item.evidence.locator, book: evidence.book, edition: evidence.edition, chapter: evidence.chapter };
}

export async function generateInspirationPracticeQuestion(prisma: PrismaClient, id: string, input: Pick<InspirationPracticeQuestionInput, 'userName'>, client: LearningAiClient, generator: LearningAiInspirationPracticeGenerator = openAiCompatibleInspirationPracticeGenerator) {
  const user = await practiceUser(prisma, input.userName);
  const item = await loadInspiration(prisma, id, user.id);
  if (!item) throw new LearningRequestError('每日灵感不存在', 404);
  const evidence = await currentInspirationEvidence(prisma, item);
  if (!evidence) throw new LearningRequestError('灵感证据已失效，无法生成练习题', 422);
  const generated = practiceQuestionSchema.parse(await generator({ client, evidence, inspiration: item.insight }));
  if (!evidence.content.includes(generated.evidenceQuote)) throw new LearningRequestError('练习题引文无法在灵感证据中核验', 422);
  if (generated.type === 'multiple_choice' && (!generated.options.includes(generated.referenceAnswer) || generated.options.length < 2)) throw new LearningRequestError('练习题选项无效', 422);
  if (generated.type === 'short_answer' && generated.options.length) throw new LearningRequestError('主观练习题不得带选择项', 422);
  return { ...generated, evidence: { id: evidence.id, hash: evidence.contentHash, chapter: evidence.chapter } };
}function publicSession(session: any) {
  if (!session) return null;
  return {
    id: session.id, localDate: session.localDate, timezone: session.timezone, topic: session.topic, sourceGrades: decodeJson(session.sourceGrades), coveredChapterIds: decodeJson(session.coveredChapterIds), questionCount: session.questionCount, newQuestionCount: session.newQuestionCount, reviewQuestionCount: session.reviewQuestionCount, estimatedMinutes: session.estimatedMinutes, status: session.status,
    book: { id: session.book.id, title: session.book.title, authors: decodeJson(session.book.authors) },
    questions: session.questions.map((question: any) => {
      const grade = question.gradingRecords?.[0] ?? null;
      return { id: question.id, sequence: question.sequence, type: question.type, category: question.category, prompt: question.prompt, scenario: question.scenario ?? null, sourceQuotes: question.sourceQuotes ? decodeJson(question.sourceQuotes) : null, knowledgePointId: question.knowledgePointId ?? null, options: decodeJson(question.options), scoringRule: question.scoringRule, difficulty: question.difficulty, isReview: question.isReview, chapter: { id: question.chapter.id, number: question.chapter.number, title: question.chapter.title }, evidence: { id: question.evidenceId, hash: question.evidenceHash, sourceGrade: question.sourceGrade }, attempt: grade ? { answer: grade.answer, score: grade.score, isCorrect: grade.isCorrect, status: grade.status, rationale: grade.rationale, referenceAnswer: grade.referenceAnswerSnapshot, optionExplanations: decodeObject(question.optionExplanations), gradedAt: grade.gradedAt } : null };
    }),
  };
}
async function loadSession(prisma: PrismaClient, id: string, userId: string) {
  return prisma.learningSession.findFirst({ where: { id, userId }, include: { book: true, questions: { orderBy: { sequence: 'asc' }, include: { chapter: true, gradingRecords: { where: { userId }, take: 1 } } } } });
}

export async function listPracticeBooks(prisma: PrismaClient, userName?: string) {
  const user = userName ? await practiceUser(prisma, userName) : null;
  return listShelfBooks(prisma, { userId: user?.id });
}

async function reviewEvidenceIds(prisma: PrismaClient, userId: string, bookId: string) {
  const today = localDateFor((await prisma.learningProfile.findUnique({ where: { userId } }))?.timezone ?? 'Asia/Shanghai');
  const usedToday = await prisma.learningQuestion.findMany({ where: { session: { userId, localDate: today }, isReview: true }, select: { reviewItemId: true } });
  const excluded = new Set(usedToday.map((item) => item.reviewItemId).filter(Boolean));
  const items = await prisma.reviewItem.findMany({ where: { userId, bookId, status: 'active', nextReviewDate: { lte: today }, NOT: { id: { in: [...excluded] as string[] } } }, orderBy: [{ nextReviewDate: 'asc' }, { updatedAt: 'asc' }], take: 30, select: { id: true, evidenceId: true } });
  return items.map((item) => item.evidenceId);
}

function validateGeneratedPractice(generated: GeneratedPractice, count: number, evidence: EligibleEvidence[], reviewIds: string[]) {
  if (generated.questions.length !== count) throw new LearningRequestError('AI 返回的题量不匹配', 422);
  const evidenceById = new Map(evidence.map((item) => [item.id, item]));
  const reviewSet = new Set(reviewIds);
  const seen = new Set<string>();
  for (const question of generated.questions) {
    if (seen.has(question.evidenceId + question.prompt)) throw new LearningRequestError('AI 返回了重复题目', 422);
    seen.add(question.evidenceId + question.prompt);
    const source = evidenceById.get(question.evidenceId);
    if (!source || source.contentHash !== question.evidenceHash || source.chapterId !== question.chapterId) throw new LearningRequestError('AI 引用了无效或已变化的证据', 422);
    if (!source.content.includes(question.evidenceQuote)) throw new LearningRequestError('AI 提供的证据引文无法在正文中核验', 422);
    if (!question.explanation.includes(question.evidenceQuote)) throw new LearningRequestError('题目解释必须包含可核验的证据引文', 422);
    if (question.isReview && !reviewSet.has(question.evidenceId)) throw new LearningRequestError('AI 标记了不属于历史错题的复习题', 422);
    if (question.type === 'multiple_choice') {
      if (!question.options.includes(question.referenceAnswer) || question.scoringRule !== 'exact_match') throw new LearningRequestError('选择题答案或评分规则无效', 422);
      const wrongOptions = question.options.filter((option) => option !== question.referenceAnswer);
      if (Object.keys(question.optionExplanations).length !== wrongOptions.length || wrongOptions.some((option) => !question.optionExplanations[option]?.includes(question.evidenceQuote))) throw new LearningRequestError('选择题其他选项说明必须引用题目证据', 422);
    }
    if (question.type === 'true_false' && (!['正确', '错误'].includes(question.referenceAnswer) || question.scoringRule !== 'true_false')) throw new LearningRequestError('判断题答案或评分规则无效', 422);
    if (question.type === 'short_answer' && question.scoringRule !== 'manual_reference') throw new LearningRequestError('主观题不得自动评分', 422);
  }
}

function categoryDistribution(count: number) {
  return { newCount: count };
}

export async function generatePracticeSession(prisma: PrismaClient, input: Pick<GenerateSessionInput, 'userName' | 'bookId' | 'questionCount'>, client: LearningAiClient, generator: LearningAiGenerator = openAiCompatibleGenerator) {
  const user = await practiceUser(prisma, input.userName);
  const localDate = localDateFor(user.timezone);
  const cached = await prisma.learningSession.findUnique({ where: { userId_bookId_localDate_questionCount: { userId: user.id, bookId: input.bookId, localDate, questionCount: input.questionCount } } });
  if (cached) return { cached: true, session: publicSession(await loadSession(prisma, cached.id, user.id)) };
  const evidence = await eligibleEvidence(prisma, input.bookId, user.id);
  if (!evidence.length) throw new LearningRequestError('该书没有可用于练习的有效正文证据', 422);
  const reviewIds = (await reviewEvidenceIds(prisma, user.id, input.bookId)).filter((id) => evidence.some((item) => item.id === id));
  const generated = await generator({ prisma, bookId: input.bookId, client, questionCount: input.questionCount, reviewEvidenceIds: reviewIds, evidence });
  const parsed = generatedPracticeSchema.parse(generated);
  validateGeneratedPractice(parsed, input.questionCount, evidence, reviewIds);
  const stored = await prisma.$transaction(async (tx) => {
    const currentEvidence = await eligibleEvidence(tx as PrismaClient, input.bookId, user.id);
    validateGeneratedPractice(parsed, input.questionCount, currentEvidence, reviewIds);
    const existing = await tx.learningSession.findUnique({ where: { userId_bookId_localDate_questionCount: { userId: user.id, bookId: input.bookId, localDate, questionCount: input.questionCount } } });
    if (existing) return existing;
    const chapters = [...new Set(parsed.questions.map((question) => question.chapterId))];
    const grades = [...new Set(parsed.questions.map((question) => currentEvidence.find((item) => item.id === question.evidenceId)!.sourceGrade))].sort();
    const reviewItems = await tx.reviewItem.findMany({ where: { userId: user.id, bookId: input.bookId, status: 'active', evidenceId: { in: reviewIds } }, select: { id: true, evidenceId: true, knowledgePointId: true } });
    const reviewByEvidence = new Map(reviewItems.map((item: any) => [item.evidenceId, item]));
    const pathChapters = await tx.bookChapter.findMany({ where: { edition: { bookId: input.bookId } }, orderBy: [{ orderIndex: 'asc' }, { number: 'asc' }], select: { id: true } });
    const pathChapterIds = pathChapters.map((chapter: { id: string }) => chapter.id);
    const existingPath = await tx.learningPath.findUnique({ where: { userId_bookId: { userId: user.id, bookId: input.bookId } }, select: { currentChapterId: true, learnedChapterIds: true } });
    const learnedChapterIds = existingPath ? parseJsonArray(existingPath.learnedChapterIds) as string[] : [];
    const currentChapterId = existingPath?.currentChapterId && pathChapterIds.includes(existingPath.currentChapterId) ? existingPath.currentChapterId : pathChapterIds.find((id) => !learnedChapterIds.includes(id)) ?? pathChapterIds[0] ?? null;
    await tx.learningPath.upsert({
      where: { userId_bookId: { userId: user.id, bookId: input.bookId } },
      create: { userId: user.id, bookId: input.bookId, chapterIds: encodeJson(pathChapterIds), currentChapterId, learnedChapterIds: encodeJson(learnedChapterIds) },
      update: { chapterIds: encodeJson(pathChapterIds), currentChapterId },
    });
    const reviewCount = Math.round(input.questionCount * 0.2);
    const plannedReview = Math.min(reviewCount, reviewIds.length);
    const expectedNew = categoryDistribution(input.questionCount - plannedReview).newCount;
    const newQuestions = parsed.questions.filter((question) => !question.isReview);
    const actualReview = parsed.questions.filter((question) => question.isReview).length;
    if (newQuestions.length !== expectedNew || actualReview !== plannedReview) throw new LearningRequestError('AI 返回的题目类型分布不符合要求', 422);
    return tx.learningSession.create({ data: { userId: user.id, bookId: input.bookId, localDate, timezone: user.timezone, topic: parsed.topic, sourceGrades: encodeJson(grades), coveredChapterIds: encodeJson(chapters), questionCount: input.questionCount, newQuestionCount: parsed.questions.filter((question) => !question.isReview).length, reviewQuestionCount: parsed.questions.filter((question) => question.isReview).length, estimatedMinutes: Math.max(5, Math.ceil(input.questionCount * 1.5)), questions: { create: parsed.questions.map((question, index) => ({ bookId: input.bookId, chapterId: question.chapterId, evidenceId: question.evidenceId, evidenceHash: question.evidenceHash, sourceGrade: currentEvidence.find((item) => item.id === question.evidenceId)!.sourceGrade, sequence: index + 1, type: question.type, category: question.category, prompt: question.prompt, options: encodeJson(question.options), optionExplanations: encodeJson(question.optionExplanations), referenceAnswer: question.referenceAnswer, explanation: question.explanation, scoringRule: question.scoringRule, difficulty: question.difficulty, isReview: question.isReview, reviewItemId: question.isReview ? (question.reviewItemId ?? reviewByEvidence.get(question.evidenceId)?.id ?? null) : null, knowledgePointId: question.knowledgePointId ?? reviewByEvidence.get(question.evidenceId)?.knowledgePointId ?? null, scenario: question.scenario ?? null, sourceQuotes: question.sourceQuotes ? JSON.stringify(question.sourceQuotes) : null })) } } });
  });
  const session = await loadSession(prisma, stored.id, user.id);
  if (!session) throw new LearningRequestError('学习会话保存失败', 500);
  return { cached: false, session: publicSession(session) };
}

export async function getTodayPracticeSession(prisma: PrismaClient, input: TodaySessionQuery) {
  const user = await practiceUser(prisma, input.userName);
  const session = await prisma.learningSession.findUnique({ where: { userId_bookId_localDate_questionCount: { userId: user.id, bookId: input.bookId, localDate: localDateFor(user.timezone), questionCount: input.questionCount } } });
  if (!session) return null;
  const loaded = await loadSession(prisma, session.id, user.id);
  return loaded ? publicSession(loaded) : null;
}

export async function getPracticeSession(prisma: PrismaClient, id: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const session = await loadSession(prisma, id, user.id);
  return session ? publicSession(session) : null;
}

export const OBJECTIVE_RUBRIC = '客观题固定量表：与参考作答精确一致得 10 分，否则得 0 分。';
export const SUBJECTIVE_RUBRIC = '主观题固定量表：仅依据提供书本证据与参考作答评分；覆盖核心依据、表达准确和推理完整度各占相应比例，总分 0 至 10 分；证据不能支持时必须标记书本依据不足。';

export const addLocalDays = (localDate: string, days: number) => {
  const date = new Date(`${localDate}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

export const reviewIntervalForStage = (stage: number) => stage <= 0 ? 2 : stage === 1 ? 4 : stage === 2 ? 7 : 14;
export const nextReviewDate = (localDate: string, stage: number) => addLocalDays(localDate, reviewIntervalForStage(stage));

function parseJsonArray(value: string) { try { return JSON.parse(value) as unknown[]; } catch { return []; } }
function parseJsonRecord(value: string) { try { return JSON.parse(value) as Record<string, number>; } catch { return {}; } }
function encodeNumberRecord(value: Record<string, number>) { return JSON.stringify(value); }
function originalQuestionKey(questionId: string) { return `question:${questionId}`; }

export function reviewRequired(question: any, result: { score: number | null; isCorrect: boolean | null; status: string; dimensionScores: Record<string, number> }) {
  if (result.status !== 'graded') return false;
  if (question.scoringRule !== 'manual_reference') return result.isCorrect === false;
  if (result.score !== null && result.score < 7) return true;
  return Object.values(result.dimensionScores).some((score) => score < 6);
}

export async function updateLearningDayTx(tx: any, userId: string, localDate: string, timezone: string, source: string) {
  const day = await tx.learningDay.upsert({
    where: { userId_localDate: { userId, localDate } },
    create: { userId, localDate, timezone, answerCount: 1, newAnswerCount: source === 'new' ? 1 : 0, reviewAnswerCount: source === 'review' ? 1 : 0, streakDays: 1 },
    update: { answerCount: { increment: 1 }, newAnswerCount: source === 'new' ? { increment: 1 } : undefined, reviewAnswerCount: source === 'review' ? { increment: 1 } : undefined },
  });
  const days = await tx.learningDay.findMany({ where: { userId }, select: { localDate: true }, orderBy: { localDate: 'desc' } });
  let streak = 0;
  let cursor = localDate;
  for (const item of days) {
    if (item.localDate !== cursor) break;
    streak += 1;
    cursor = addLocalDays(cursor, -1);
  }
  return tx.learningDay.update({ where: { id: day.id }, data: { streakDays: streak } });
}

export async function updateMasteryTx(tx: any, question: any, userId: string, localDate: string, score: number | null, isCorrect: boolean | null, dimensionScores: Record<string, number>, reviewItem: any | null, wasReview: boolean) {
  if (!question.knowledgePointId || score === null) return null;
  const current = await tx.knowledgeMastery.findUnique({ where: { userId_knowledgePointId: { userId, knowledgePointId: question.knowledgePointId } } });
  const scores = current ? parseJsonArray(current.recentScores).slice(-2) : [];
  const results = current ? parseJsonArray(current.recentResults).slice(-2) : [];
  const correct = isCorrect === true || (score !== null && score >= 7);
  scores.push(score);
  results.push(correct);
  const appearanceCount = (current?.appearanceCount ?? 0) + 1;
  const correctCount = (current?.correctCount ?? 0) + (correct ? 1 : 0);
  const nextConsecutive = correct ? (current?.consecutiveCorrect ?? 0) + 1 : 0;
  const intervalReviewCount = (current?.intervalReviewCount ?? 0) + (wasReview ? 1 : 0);
  const currentDimensions = current ? parseJsonRecord(current.dimensionScores) : {};
  const dimensions = Object.keys(dimensionScores).length ? dimensionScores : currentDimensions;
  const dimensionValues = Object.values(dimensions);
  const dimensionWeak = dimensionValues.some((value) => value < 6);
  const dimensionMastered = dimensionValues.length === 0 || dimensionValues.every((value) => value >= 8);
  const recentWrong = results.filter((item) => item === false).length;
  const weak = recentWrong >= 2 || dimensionWeak || (current?.consecutiveCorrect === 0 && !correct && (current?.recentResults ? parseJsonArray(current.recentResults).slice(-2).filter((item) => item === false).length >= 1 : false));
  const overdue = Boolean(reviewItem && reviewItem.status === 'active' && reviewItem.nextReviewDate <= localDate);
  const mastered = appearanceCount >= 3 && (results.length >= 2 && results.slice(-2).every(Boolean) || (score !== null && score >= 8)) && intervalReviewCount >= 1 && dimensionMastered && !overdue;
  const status = mastered ? 'mastered' : weak ? 'weak' : overdue ? 'review_due' : 'learning';
  return tx.knowledgeMastery.upsert({
    where: { userId_knowledgePointId: { userId, knowledgePointId: question.knowledgePointId } },
    create: { userId, knowledgePointId: question.knowledgePointId, bookId: question.bookId, chapterId: question.chapterId, evidenceId: question.evidenceId, appearanceCount, correctCount, consecutiveCorrect: nextConsecutive, intervalReviewCount, recentScores: JSON.stringify(scores), recentResults: JSON.stringify(results), dimensionScores: encodeNumberRecord(dimensions), lastAnsweredDate: localDate, overdue, status },
    update: { appearanceCount, correctCount, consecutiveCorrect: nextConsecutive, intervalReviewCount, recentScores: JSON.stringify(scores), recentResults: JSON.stringify(results), dimensionScores: encodeNumberRecord(dimensions), lastAnsweredDate: localDate, overdue, status },
  });
}

async function ensureReviewItemTx(tx: any, userId: string, question: any, localDate: string, answer: string, rationale: string, force = false) {
  const key = originalQuestionKey(question.id);
  const existing = await tx.reviewItem.findUnique({ where: { userId_originalQuestionKey: { userId, originalQuestionKey: key } } });
  if (existing) return tx.reviewItem.update({ where: { id: existing.id }, data: { status: 'active', pauseReason: null, lastAnswer: answer, lastRationale: rationale, nextReviewDate: existing.nextReviewDate < localDate ? localDate : existing.nextReviewDate } });
  if (!force) return null;
  return tx.reviewItem.create({ data: { userId, originalQuestionId: question.id, originalQuestionKey: key, questionSnapshot: JSON.stringify({ id: question.id, prompt: question.prompt, type: question.type, category: question.category, options: decodeStringArray(question.options), referenceAnswer: question.referenceAnswer, explanation: question.explanation, scoringRule: question.scoringRule, difficulty: question.difficulty }), questionType: question.type, referenceAnswer: question.referenceAnswer, lastAnswer: answer, lastRationale: rationale, sessionId: question.sessionId, bookId: question.bookId, chapterId: question.chapterId, knowledgePointId: question.knowledgePointId, evidenceId: question.evidenceId, evidenceHash: question.evidenceHash, evidenceSnapshot: JSON.stringify({ id: question.evidenceId, hash: question.evidenceHash }), firstWrongAt: new Date(), nextReviewDate: nextReviewDate(localDate, 0), stage: 0, lastResult: 'wrong' } });
}

async function recordLearningOutcome(tx: any, userId: string, question: any, input: { answer: string; score: number | null; isCorrect: boolean | null; status: string; rationale: string; dimensionScores: Record<string, number> }, model: string | null) {
  const profile = await tx.learningProfile.findUnique({ where: { userId } });
  const timezone = profile?.timezone ?? 'Asia/Shanghai';
  const localDate = localDateFor(timezone);
  const existing = await tx.learningAnswerRecord.findUnique({ where: { userId_questionId_localDate: { userId, questionId: question.id, localDate } } });
  if (existing?.isFinal) return { record: existing, reviewItem: existing.reviewItemId ? await tx.reviewItem.findUnique({ where: { id: existing.reviewItemId } }) : null };
  let reviewItem = question.reviewItemId ? await tx.reviewItem.findFirst({ where: { id: question.reviewItemId, userId } }) : await tx.reviewItem.findUnique({ where: { userId_originalQuestionKey: { userId, originalQuestionKey: originalQuestionKey(question.id) } } });
  if (reviewItem && reviewItem.status === 'active' && reviewItem.evidenceHash !== question.evidenceHash) {
    reviewItem = await tx.reviewItem.update({ where: { id: reviewItem.id }, data: { status: 'paused', pauseReason: '原书依据已失效' } });
  }
  const forceReview = reviewRequired(question, input);
  if (forceReview && (!reviewItem || reviewItem.status !== 'active')) reviewItem = await ensureReviewItemTx(tx, userId, question, localDate, input.answer, input.rationale, true);
  const wasReview = Boolean(question.isReview && reviewItem);
  if (reviewItem && wasReview && input.status === 'graded') {
    const correct = input.isCorrect === true || (input.score !== null && input.score >= 7);
    const nextStage = correct ? reviewItem.stage + 1 : Math.max(0, reviewItem.stage - 1);
    reviewItem = await tx.reviewItem.update({ where: { id: reviewItem.id }, data: { lastAnswer: input.answer, lastRationale: input.rationale, lastResult: correct ? 'correct' : 'wrong', lastReviewedAt: new Date(), reviewCount: { increment: 1 }, consecutiveCorrect: correct ? reviewItem.consecutiveCorrect + 1 : 0, stage: nextStage, nextReviewDate: nextReviewDate(localDate, nextStage), status: 'active' } });
  }
  const recordData = { answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, isFinal: true, rationale: input.rationale, dimensionScores: encodeNumberRecord(input.dimensionScores) };
  const record = existing ? await tx.learningAnswerRecord.update({ where: { id: existing.id }, data: { ...recordData, reviewItemId: reviewItem?.id ?? null } }) : await tx.learningAnswerRecord.create({ data: { userId, questionId: question.id, sessionId: question.sessionId, reviewItemId: reviewItem?.id ?? null, bookId: question.bookId, chapterId: question.chapterId, evidenceId: question.evidenceId, evidenceHash: question.evidenceHash, localDate, timezone, questionType: question.type, source: question.isReview ? 'review' : 'new', ...recordData } });
  if (input.status === 'graded' && input.score !== null) {
    // 未评分终态保留历史，但不能改变学习表现。
    await updateLearningDayTx(tx, userId, localDate, timezone, question.isReview ? 'review' : 'new');
    await updateMasteryTx(tx, question, userId, localDate, input.score, input.isCorrect, input.dimensionScores, reviewItem, wasReview);
  }
  return { record, reviewItem };
}


async function ownedQuestion(prisma: PrismaClient, questionId: string, userId: string) {
  const question = await prisma.learningQuestion.findFirst({ where: { id: questionId, session: { userId } }, include: { evidence: { include: { source: { include: { edition: true } }, chapter: true } }, chapter: true } });
  if (!question) throw new LearningRequestError('题目不存在', 404);
  return question;
}

function evidenceForGrading(question: Awaited<ReturnType<typeof ownedQuestion>>): EligibleEvidence | null {
  const evidence = question.evidence;
  if (!evidence.content || !evidence.contentHash || !evidence.chapter || !evidence.isActive || !evidence.allowedForLearning || !sourceCanSupportLearning(evidence.source) || evidence.source.edition.bookId !== question.bookId || evidence.id !== question.evidenceId || evidence.contentHash !== question.evidenceHash) return null;
  return { id: evidence.id, chapterId: evidence.chapter.id, content: evidence.content, contentHash: evidence.contentHash, sourceGrade: evidence.source.grade, chapter: { id: evidence.chapter.id, number: evidence.chapter.number, title: evidence.chapter.title } };
}

function gradingResponse(question: Awaited<ReturnType<typeof ownedQuestion>>, grade: { answer: string; score: number | null; isCorrect: boolean | null; status: string; rationale: string; referenceAnswerSnapshot: string; gradedAt: Date | null }) {
  return { questionId: question.id, answer: grade.answer, score: grade.score, isCorrect: grade.isCorrect, status: grade.status, rationale: grade.rationale, referenceAnswer: grade.referenceAnswerSnapshot, optionExplanations: decodeObject(question.optionExplanations), evidence: { id: question.evidenceId, hash: question.evidenceHash, sourceGrade: question.sourceGrade, chapter: { id: question.chapter.id, number: question.chapter.number, title: question.chapter.title } }, gradedAt: grade.gradedAt };
}

async function finalizedGrade(prisma: PrismaClient, userId: string, questionId: string, isReview: boolean) {
  const profile = await prisma.learningProfile.findUnique({ where: { userId } });
  const record = await prisma.learningAnswerRecord.findFirst({ where: { userId, questionId, isFinal: true, ...(isReview ? { localDate: localDateFor(profile?.timezone ?? 'Asia/Shanghai') } : {}) } });
  return record ? prisma.learningGradingRecord.findUniqueOrThrow({ where: { userId_questionId: { userId, questionId } } }) : null;
}

async function saveGrade(prisma: PrismaClient, userId: string, question: Awaited<ReturnType<typeof ownedQuestion>>, input: { answer: string; score: number | null; isCorrect: boolean | null; status: string; rationale: string; rubric: string; promptVersion: string; modelName: string | null; dimensionScores?: Record<string, number> }, isReviewAttempt = false) {
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const final = await finalizedGrade(tx as PrismaClient, userId, question.id, isReviewAttempt);
    if (final) return final;
    const current = await ownedQuestion(tx as PrismaClient, question.id, userId);
    if (input.status === 'graded' && !evidenceForGrading(current)) {
      input = { ...input, status: 'insufficient_evidence', score: null, isCorrect: null, rationale: '书本依据不足', dimensionScores: {} };
    }
    const dimensionScores = input.dimensionScores ?? {};
    if (question.scoringRule !== 'manual_reference') {
      await tx.objectiveAnswerAttempt.upsert({ where: { userId_questionId: { userId, questionId: question.id } }, create: { userId, questionId: question.id, answer: input.answer, isCorrect: input.isCorrect === true }, update: { answer: input.answer, isCorrect: input.isCorrect === true, answeredAt: now } });
    }
    const grade = await tx.learningGradingRecord.upsert({ where: { userId_questionId: { userId, questionId: question.id } }, create: { userId, questionId: question.id, answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, rationale: input.rationale, dimensionScores: encodeNumberRecord(dimensionScores), referenceAnswerSnapshot: question.referenceAnswer, rubricSnapshot: input.rubric, evidenceIdSnapshot: question.evidenceId, evidenceHashSnapshot: question.evidenceHash, promptVersion: input.promptVersion, modelName: input.modelName, gradedAt: input.status === 'grading_failed' ? null : now }, update: { answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, rationale: input.rationale, dimensionScores: encodeNumberRecord(dimensionScores), referenceAnswerSnapshot: question.referenceAnswer, rubricSnapshot: input.rubric, evidenceIdSnapshot: question.evidenceId, evidenceHashSnapshot: question.evidenceHash, promptVersion: input.promptVersion, modelName: input.modelName, gradedAt: input.status === 'grading_failed' ? null : now } });
    if (input.status !== 'grading_failed') {
      await recordLearningOutcome(tx, userId, question, { answer: input.answer, score: input.score, isCorrect: input.isCorrect, status: input.status, rationale: input.rationale, dimensionScores }, input.modelName);
    }
    return grade;
  });
}

export async function submitObjectiveAnswer(prisma: PrismaClient, questionId: string, input: AnswerQuestionInput, reviewContext?: { reviewItemId: string }) {
  const user = await practiceUser(prisma, input.userName);
  const owned = await ownedQuestion(prisma, questionId, user.id);
  const question = reviewContext ? { ...owned, isReview: true, reviewItemId: reviewContext.reviewItemId } : owned;
  if (question.scoringRule === 'manual_reference') throw new LearningRequestError('请使用主观题评分接口', 422);
  const evidence = evidenceForGrading(question);
  const insufficient = !evidence;
  const isCorrect = insufficient ? null : input.answer === question.referenceAnswer;
  const grade = await saveGrade(prisma, user.id, question, { answer: input.answer, score: insufficient ? null : (isCorrect ? 10 : 0), isCorrect, status: insufficient ? 'insufficient_evidence' : 'graded', rationale: insufficient ? '书本依据不足' : question.explanation, rubric: OBJECTIVE_RUBRIC, promptVersion: 'objective-v1', modelName: null }, Boolean(reviewContext));
  return gradingResponse(question, grade);
}

export async function submitAnswers(prisma: PrismaClient, input: SubmitAnswersInput) {
  const results = [];
  for (const answer of input.answers) results.push(await submitObjectiveAnswer(prisma, answer.questionId, { userName: input.userName, answer: answer.answer }));
  return { results };
}

export async function getFinalSubjectiveGrade(prisma: PrismaClient, input: GradeSubjectiveInput) {
  const user = await practiceUser(prisma, input.userName);
  const question = await ownedQuestion(prisma, input.questionId, user.id);
  if (question.scoringRule !== 'manual_reference') throw new LearningRequestError('该题应按客观题评分', 422);
  const final = await finalizedGrade(prisma, user.id, question.id, false);
  return final ? gradingResponse(question, final) : null;
}

export async function gradeSubjectiveAnswer(prisma: PrismaClient, input: Pick<GradeSubjectiveInput, 'userName' | 'questionId' | 'answer'>, client: LearningAiClient, grader: LearningAiGrader = openAiCompatibleGrader, reviewContext?: { reviewItemId: string }) {
  const user = await practiceUser(prisma, input.userName);
  const owned = await ownedQuestion(prisma, input.questionId, user.id);
  const question = reviewContext ? { ...owned, isReview: true, reviewItemId: reviewContext.reviewItemId } : owned;
  if (question.scoringRule !== 'manual_reference') throw new LearningRequestError('该题应按客观题评分', 422);
  const final = await finalizedGrade(prisma, user.id, question.id, Boolean(reviewContext));
  if (final) return gradingResponse(question, final);
  const evidence = evidenceForGrading(question);
  if (!evidence) {
    const grade = await saveGrade(prisma, user.id, question, { answer: input.answer, score: null, isCorrect: null, status: 'insufficient_evidence', rationale: '书本依据不足', rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, Boolean(reviewContext));
    return gradingResponse(question, grade);
  }
  try {
    const verdict = await grader({ client, prompt: question.prompt, answer: input.answer, referenceAnswer: question.referenceAnswer, rubric: SUBJECTIVE_RUBRIC, evidence });
    if (verdict.status === 'insufficient_evidence') {
      const grade = await saveGrade(prisma, user.id, question, { answer: input.answer, score: null, isCorrect: null, status: 'insufficient_evidence', rationale: '书本依据不足', rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, Boolean(reviewContext));
      return gradingResponse(question, grade);
    }
    if (verdict.evidenceId !== evidence.id) throw new LearningRequestError('AI 评分引用了无效证据', 422);
    const grade = await saveGrade(prisma, user.id, question, { answer: input.answer, score: verdict.score, isCorrect: verdict.score >= 6, status: 'graded', rationale: verdict.rationale, dimensionScores: verdict.dimensionScores, rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, Boolean(reviewContext));
    return gradingResponse(question, grade);
  } catch (error) {
    const saved = await saveGrade(prisma, user.id, question, { answer: input.answer, score: null, isCorrect: null, status: 'grading_failed', rationale: '评分暂时失败，可重试。', rubric: SUBJECTIVE_RUBRIC, promptVersion: 'subjective-v1', modelName: client.modelName ?? null }, Boolean(reviewContext));
    if (saved.status !== 'grading_failed') return gradingResponse(question, saved);
    throw error;
  }
}

function parseSnapshot(value: string) { try { return JSON.parse(value) as Record<string, any>; } catch { return {}; } }

function publicReviewItem(item: any) {
  const snapshot = parseSnapshot(item.questionSnapshot);
  return {
    id: item.id,
    status: item.status,
    pauseReason: item.pauseReason,
    question: { ...snapshot, id: item.originalQuestionId ?? snapshot.id, options: decodeStringArray(snapshot.options) },
    originalQuestionId: item.originalQuestionId,
    questionType: item.questionType,
    referenceAnswer: item.referenceAnswer,
    lastAnswer: item.lastAnswer,
    lastRationale: item.lastRationale,
    book: item.book ? { id: item.book.id, title: item.book.title, authors: decodeJson(item.book.authors) } : { id: item.bookId },
    chapter: item.chapter ? { id: item.chapter.id, number: item.chapter.number, title: item.chapter.title } : { id: item.chapterId },
    evidence: { id: item.evidenceId, hash: item.evidenceHash, sourceGrade: item.evidence?.source?.grade ?? null, content: item.evidence?.content ?? item.evidenceSnapshot },
    knowledgePointId: item.knowledgePointId,
    firstWrongAt: item.firstWrongAt,
    nextReviewDate: item.nextReviewDate,
    stage: item.stage,
    consecutiveCorrect: item.consecutiveCorrect,
    reviewCount: item.reviewCount,
    lastResult: item.lastResult,
    lastReviewedAt: item.lastReviewedAt,
    masteryConfirmation: item.masteryConfirmation,
  };
}

async function reviewItemForUser(prisma: PrismaClient, id: string, userId: string) {
  const item = await prisma.reviewItem.findFirst({ where: { id, userId }, include: { book: true, chapter: true, evidence: { include: { source: { select: { grade: true } } } } } });
  if (!item) throw new LearningRequestError('复习项不存在', 404);
  return item;
}

async function validateReviewEvidence(prisma: PrismaClient, item: any, userId: string) {
  if (!item.originalQuestionId) throw new LearningRequestError('原题已删除，原书依据已失效', 422);
  const question = await ownedQuestion(prisma, item.originalQuestionId, userId);
  const evidence = evidenceForGrading(question);
  if (!evidence || evidence.id !== item.evidenceId || evidence.contentHash !== item.evidenceHash) {
    await prisma.reviewItem.update({ where: { id: item.id }, data: { status: 'paused', pauseReason: '原书依据已失效' } });
    throw new LearningRequestError('原书依据已失效', 422);
  }
  return question;
}

export async function getTodayReviews(prisma: PrismaClient, input: ReviewTodayQuery) {
  const user = await practiceUser(prisma, input.userName);
  const localDate = localDateFor(user.timezone);
  const items = await prisma.reviewItem.findMany({ where: { userId: user.id, status: 'active', ...(input.bookId ? { bookId: input.bookId } : {}), nextReviewDate: { lte: localDate } }, orderBy: [{ nextReviewDate: 'asc' }, { updatedAt: 'asc' }], include: { book: true, chapter: true, evidence: { include: { source: { select: { grade: true } } } } } });
  return { localDate, dueCount: items.filter((item) => item.nextReviewDate === localDate).length, overdueCount: items.filter((item) => item.nextReviewDate < localDate).length, estimatedMinutes: Math.max(0, Math.ceil(items.length * 1.5)), items: items.map(publicReviewItem) };
}

export async function listReviewMistakes(prisma: PrismaClient, input: ReviewMistakesQuery) {
  const user = await practiceUser(prisma, input.userName);
  const items = await prisma.reviewItem.findMany({ where: { userId: user.id, ...(input.bookId ? { bookId: input.bookId } : {}), ...(input.chapterId ? { chapterId: input.chapterId } : {}), ...(input.status ? { status: input.status } : {}) }, orderBy: [{ status: 'asc' }, { nextReviewDate: 'asc' }, { updatedAt: 'desc' }], include: { book: true, chapter: true, evidence: { include: { source: { select: { grade: true } } } } } });
  return { items: items.map(publicReviewItem) };
}

export async function getFinalReviewGrade(prisma: PrismaClient, id: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const item = await reviewItemForUser(prisma, id, user.id);
  if (item.status !== 'active') throw new LearningRequestError(item.pauseReason ?? '复习项当前不可用', 422);
  if (item.poolQuestionId) {
    const { finalizedPoolGrade, loadOwnedPoolQuestion, poolEvidenceForGrading, poolGradingResponse } = await import('./training-pool/grading.js');
    const question = await loadOwnedPoolQuestion(prisma, item.poolQuestionId, user.id);
    if (!question) throw new LearningRequestError('原题已删除，原书依据已失效', 422);
    if (!poolEvidenceForGrading(question) || (item.evidenceHash && question.evidenceHash !== item.evidenceHash)) {
      await prisma.reviewItem.update({ where: { id: item.id }, data: { status: 'paused', pauseReason: '原书依据已失效' } });
      throw new LearningRequestError('原书依据已失效', 422);
    }
    const grade = await finalizedPoolGrade(prisma, user.id, question, { reviewItemId: item.id });
    return grade ? poolGradingResponse(question, grade) : null;
  }
  if (!item.originalQuestionId) throw new LearningRequestError('原题已删除，原书依据已失效', 422);
  const question = await validateReviewEvidence(prisma, item, user.id);
  const grade = await finalizedGrade(prisma, user.id, question.id, true);
  return grade ? gradingResponse(question, grade) : null;
}

export async function answerReview(prisma: PrismaClient, id: string, input: Pick<ReviewAnswerInput, 'userName' | 'answer'>, client: LearningAiClient | null, grader: LearningAiGrader = openAiCompatibleGrader) {
  const user = await practiceUser(prisma, input.userName);
  const item = await reviewItemForUser(prisma, id, user.id);
  if (item.status !== 'active') throw new LearningRequestError(item.pauseReason ?? '复习项当前不可用', 422);
  if (!item.originalQuestionId) {
    // 训练池复习题：原题来自 PoolQuestion（动态导入避免与 training-pool 模块循环依赖）
    const { answerPoolReviewItem } = await import('./training-pool/grading.js');
    return answerPoolReviewItem(prisma, user, item, input, client, grader);
  }
  const question = await validateReviewEvidence(prisma, item, user.id);
  if (question.scoringRule === 'manual_reference') {
    if (!client) throw new LearningRequestError('主观复习题需要 AI 配置', 422);
    return gradeSubjectiveAnswer(prisma, { userName: input.userName, questionId: question.id, answer: input.answer }, client, grader, { reviewItemId: item.id });
  }
  return submitObjectiveAnswer(prisma, question.id, { userName: input.userName, answer: input.answer }, { reviewItemId: item.id });
}

export async function pauseReview(prisma: PrismaClient, id: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const item = await reviewItemForUser(prisma, id, user.id);
  const updated = await prisma.reviewItem.update({ where: { id: item.id }, data: { status: 'paused', pauseReason: '用户暂停复习' }, include: { book: true, chapter: true, evidence: { include: { source: { select: { grade: true } } } } } });
  return publicReviewItem(updated);
}

export async function resumeReview(prisma: PrismaClient, id: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const item = await reviewItemForUser(prisma, id, user.id);
  if (item.poolQuestionId) {
    // 池复习题没有 originalQuestionId；其内容和证据由 PoolQuestion 提供，恢复时走池分支。
    const { loadOwnedPoolQuestion, poolEvidenceForGrading } = await import('./training-pool/grading.js');
    const question = await loadOwnedPoolQuestion(prisma, item.poolQuestionId, user.id);
    if (!question || !poolEvidenceForGrading(question) || (item.evidenceHash && question.evidenceHash !== item.evidenceHash)) {
      await prisma.reviewItem.update({ where: { id: item.id }, data: { status: 'paused', pauseReason: '原书依据已失效' } });
      throw new LearningRequestError('原书依据已失效', 422);
    }
  } else {
    if (!item.originalQuestionId) throw new LearningRequestError('原题已删除，原书依据已失效', 422);
    await validateReviewEvidence(prisma, item, user.id);
  }
  const updated = await prisma.reviewItem.update({ where: { id: item.id }, data: { status: 'active', pauseReason: null }, include: { book: true, chapter: true, evidence: { include: { source: { select: { grade: true } } } } } });
  return publicReviewItem(updated);
}

export async function createReview(prisma: PrismaClient, input: ReviewCreateInput) {
  const user = await practiceUser(prisma, input.userName);
  const question = await ownedQuestion(prisma, input.questionId, user.id);
  const evidence = evidenceForGrading(question);
  if (!evidence) throw new LearningRequestError('原书依据已失效，无法加入复习', 422);
  const item = await prisma.$transaction(async (tx) => ensureReviewItemTx(tx, user.id, question, localDateFor(user.timezone), '', '用户手动加入复习', true));
  const loaded = await reviewItemForUser(prisma, item!.id, user.id);
  return publicReviewItem(loaded);
}

export async function confirmReviewMastery(prisma: PrismaClient, id: string, input: ReviewConfirmationInput) {
  const user = await practiceUser(prisma, input.userName);
  const item = await reviewItemForUser(prisma, id, user.id);
  const updated = await prisma.reviewItem.update({ where: { id: item.id }, data: { masteryConfirmation: input.confirmed }, include: { book: true, chapter: true, evidence: { include: { source: { select: { grade: true } } } } } });
  return publicReviewItem(updated);
}

export async function listKnowledgeMastery(prisma: PrismaClient, input: MasteryQuery) {
  const user = await practiceUser(prisma, input.userName);
  const records = await prisma.knowledgeMastery.findMany({ where: { userId: user.id, ...(input.status ? { status: input.status } : {}), ...(input.bookId ? { bookId: input.bookId } : {}) }, orderBy: [{ status: 'asc' }, { overdue: 'desc' }, { updatedAt: 'desc' }], include: { knowledgePoint: true, evidence: { include: { chapter: true, source: { select: { grade: true, edition: { select: { book: true } } } } } } } });
  return { items: records.map((record: any) => ({ id: record.id, knowledgePointId: record.knowledgePointId, title: record.knowledgePoint.title, content: record.knowledgePoint.content, bookId: record.bookId, chapterId: record.chapterId, status: record.status, appearanceCount: record.appearanceCount, correctCount: record.correctCount, consecutiveCorrect: record.consecutiveCorrect, intervalReviewCount: record.intervalReviewCount, recentScores: parseJsonArray(record.recentScores), recentResults: parseJsonArray(record.recentResults), dimensionScores: parseJsonRecord(record.dimensionScores), lastAnsweredDate: record.lastAnsweredDate, overdue: record.overdue, updatedAt: record.updatedAt })) };
}

export async function listLearningHistory(prisma: PrismaClient, input: HistoryQuery) {
  const user = await practiceUser(prisma, input.userName);
  const where: any = { userId: user.id, ...(input.from || input.to ? { localDate: { ...(input.from ? { gte: input.from } : {}), ...(input.to ? { lte: input.to } : {}) } } : {}), ...(input.bookId ? { bookId: input.bookId } : {}), ...(input.chapterId ? { chapterId: input.chapterId } : {}), ...(input.type ? { questionType: input.type } : {}), ...(input.source ? { source: input.source } : {}) };
  if (input.result) where.isCorrect = input.result === 'correct';
  // 池作答（Phase D-2）统一学习历史：未指定 source 筛选时合并 PoolAnswerRecord
  const includePool = input.source === undefined;
  const poolWhere: any = { userId: user.id, ...(input.from || input.to ? { localDate: { ...(input.from ? { gte: input.from } : {}), ...(input.to ? { lte: input.to } : {}) } } : {}), ...(input.bookId ? { bookId: input.bookId } : {}), ...(input.chapterId ? { chapterId: input.chapterId } : {}), ...(input.type ? { questionType: input.type } : {}) };
  if (input.result) poolWhere.isCorrect = input.result === 'correct';
  if (input.gradedOnly === 'true') {
    Object.assign(where, { status: 'graded', score: { not: null } });
    Object.assign(poolWhere, { status: 'graded', score: { not: null } });
  }
  const [total, records, poolRecords] = await Promise.all([
    prisma.learningAnswerRecord.count({ where }),
    prisma.learningAnswerRecord.findMany({ where, orderBy: [{ localDate: 'desc' }, { answeredAt: 'desc' }], skip: (input.page - 1) * input.pageSize, take: input.pageSize }),
    includePool ? prisma.poolAnswerRecord.findMany({ where: poolWhere, orderBy: [{ localDate: 'desc' }, { answeredAt: 'desc' }] }) : Promise.resolve([]),
  ]);
  const combined = [...poolRecords.map((record: any) => ({ ...record, questionId: null, sessionId: null })), ...records]
    .sort((a, b) => (b.localDate as string).localeCompare(a.localDate as string) || (b.answeredAt as Date).getTime() - (a.answeredAt as Date).getTime());
  const pageItems = combined.slice((input.page - 1) * input.pageSize, (input.page - 1) * input.pageSize + input.pageSize);
  return { page: input.page, pageSize: input.pageSize, total: total + poolRecords.length, items: pageItems.map((record: any) => ({ ...record, dimensionScores: parseJsonRecord(record.dimensionScores) })) };
}

export async function getLearningPath(prisma: PrismaClient, input: PathQuery) {
  const user = await practiceUser(prisma, input.userName);
  const paths = await prisma.learningPath.findMany({ where: { userId: user.id, ...(input.bookId ? { bookId: input.bookId } : {}) }, include: { book: true } });
  const chapterIds = [...new Set(paths.flatMap((path) => [...parseJsonArray(path.chapterIds), path.currentChapterId, ...parseJsonArray(path.learnedChapterIds)].filter((id): id is string => typeof id === 'string')))];
  const chapters = chapterIds.length ? await prisma.bookChapter.findMany({ where: { id: { in: chapterIds } }, select: { id: true, number: true, title: true } }) : [];
  const chaptersById = new Map(chapters.map((chapter) => [chapter.id, chapter]));
  const publicChapter = (id: string) => chaptersById.get(id) ?? { id, number: null, title: '章节信息不可用' };
  return {
    items: paths.map((path) => {
      const orderedChapterIds = parseJsonArray(path.chapterIds).filter((id): id is string => typeof id === 'string');
      const learnedChapterIds = parseJsonArray(path.learnedChapterIds).filter((id): id is string => typeof id === 'string');
      return {
        id: path.id,
        book: { id: path.book.id, title: path.book.title, authors: decodeJson(path.book.authors) },
        chapterIds: orderedChapterIds,
        chapters: orderedChapterIds.map(publicChapter),
        currentChapterId: path.currentChapterId,
        currentChapter: path.currentChapterId ? publicChapter(path.currentChapterId) : null,
        learnedChapterIds,
        createdAt: path.createdAt,
        updatedAt: path.updatedAt,
      };
    }),
  };
}

export async function getPracticeResult(prisma: PrismaClient, sessionId: string, userName: string) {
  const user = await practiceUser(prisma, userName);
  const session = await prisma.learningSession.findFirst({ where: { id: sessionId, userId: user.id }, include: { book: true, questions: { orderBy: { sequence: 'asc' }, include: { chapter: true, gradingRecords: { where: { userId: user.id }, take: 1 } } } } });
  if (!session) return null;
  const questions = session.questions;
  const grades = questions.map((question) => ({ question, grade: question.gradingRecords[0] ?? null }));
  const scored = grades.filter(({ grade }) => grade?.status === 'graded' && grade.score !== null);
  const objective = scored.filter(({ question }) => question.scoringRule !== 'manual_reference');
  const subjective = scored.filter(({ question }) => question.scoringRule === 'manual_reference');
  const dimensionKeys = [...new Set(['review', ...scored.map(({ question }) => question.isReview ? 'review' : question.category)])];
  const dimensions = Object.fromEntries(dimensionKeys.map((key) => {
    const entries = scored.filter(({ question }) => key === 'review' ? question.isReview : !question.isReview && question.category === key);
    const total = entries.reduce((sum, { grade }) => sum + (grade!.score ?? 0), 0);
    const correct = entries.filter(({ grade }) => grade!.isCorrect === true).length;
    return [key, { answered: entries.length, score: total, averageScore: entries.length ? total / entries.length : null, correct, accuracy: entries.length ? correct / entries.length : null }];
  }));
  const totalScore = scored.reduce((sum, { grade }) => sum + (grade!.score ?? 0), 0);
  const insufficientEvidenceCount = grades.filter(({ grade }) => grade?.status === 'insufficient_evidence').length;
  const ungradedCount = questions.length - scored.length - insufficientEvidenceCount;
  const weakest = Object.entries(dimensions).filter(([, value]: any) => value.answered).sort((a: any, b: any) => a[1].averageScore - b[1].averageScore)[0];
  const strongest = Object.entries(dimensions).filter(([, value]: any) => value.answered).sort((a: any, b: any) => b[1].averageScore - a[1].averageScore)[0];
  const isTemporary = ungradedCount > 0 || insufficientEvidenceCount > 0;
  return { sessionId: session.id, book: { id: session.book.id, title: session.book.title }, coveredChapterIds: decodeJson(session.coveredChapterIds), totalQuestions: questions.length, scoredCount: scored.length, completion: questions.length ? scored.length / questions.length : 0, objectiveAccuracy: objective.length ? objective.filter(({ grade }) => grade!.isCorrect === true).length / objective.length : null, subjectiveAverageScore: subjective.length ? subjective.reduce((sum, { grade }) => sum + (grade!.score ?? 0), 0) / subjective.length : null, totalScore, totalPossibleScore: scored.length * 10, insufficientEvidenceCount, ungradedCount, isTemporary, notice: isTemporary ? '临时成绩，仍有题目未完成或未评分。' : null, dimensions, strengths: strongest ? [`${strongest[0]} 表现较好`] : [], improvements: weakest ? [`建议加强 ${weakest[0]}`] : [], questions: grades.map(({ question, grade }) => ({ id: question.id, sequence: question.sequence, category: question.category, isReview: question.isReview, chapter: { id: question.chapter.id, title: question.chapter.title }, status: grade?.status ?? 'ungraded', score: grade?.score ?? null })) };
}

export async function monthlyReport(prisma: PrismaClient, input: MonthlyReportQuery) {
  const user = await practiceUser(prisma, input.userName);
  const month = input.month ?? localDateFor(user.timezone).slice(0, 7);
  const from = `${month}-01`;
  const until = addLocalDays(`${month}-01`, 32).slice(0, 7) + '-01';
  const records = await prisma.learningAnswerRecord.findMany({
    where: { userId: user.id, localDate: { gte: from, lt: until }, isFinal: true, status: 'graded', score: { not: null } },
    include: { question: { include: { evidence: { include: { source: true } } } }, book: true, chapter: true },
    orderBy: [{ localDate: 'asc' }, { answeredAt: 'asc' }],
  });
  const learningDays = [...new Set(records.map((item) => item.localDate))].sort();
  const completedSessionIds = new Set(records.map((item) => item.sessionId));
  const scored = records.filter((item) => item.status === 'graded' && item.score !== null && item.question.evidence.isActive && item.question.evidence.allowedForLearning && item.question.evidence.contentHash === item.evidenceHash && sourceCanSupportLearning(item.question.evidence.source));
  const totalScore = scored.reduce((sum, item) => sum + (item.score ?? 0), 0);
  const review = scored.filter((item) => item.source === 'review');
  const sessions = await prisma.learningSession.findMany({ where: { userId: user.id, localDate: { gte: from, lt: until } }, select: { id: true, localDate: true } });
  const mastery = await prisma.knowledgeMastery.findMany({ where: { userId: user.id }, include: { knowledgePoint: true }, orderBy: { updatedAt: 'desc' } });
  const inspirationDays = await prisma.dailyInspirationDay.count({ where: { userId: user.id, localDate: { gte: from, lt: until }, currentRevision: { gt: 0 } } });
  const dayMap = new Map<string, { answered: number; score: number; possible: number; reviews: number; correctReviews: number; sessions: number }>();
  for (const day of learningDays) dayMap.set(day, { answered: 0, score: 0, possible: 0, reviews: 0, correctReviews: 0, sessions: 0 });
  for (const item of records) {
    const day = dayMap.get(item.localDate) ?? { answered: 0, score: 0, possible: 0, reviews: 0, correctReviews: 0, sessions: 0 };
    day.answered += 1;
    if (scored.includes(item)) { day.score += item.score ?? 0; day.possible += 10; if (item.source === 'review') { day.reviews += 1; if (item.isCorrect) day.correctReviews += 1; } }
    dayMap.set(item.localDate, day);
  }
  for (const session of sessions) { const day = dayMap.get(session.localDate) ?? { answered: 0, score: 0, possible: 0, reviews: 0, correctReviews: 0, sessions: 0 }; day.sessions += 1; dayMap.set(session.localDate, day); }
  const dimensionKeys = [...new Set(['review', ...scored.map((item) => item.source === 'review' ? 'review' : item.question.category)])];
  const dimensions = Object.fromEntries(dimensionKeys.map((key) => {
    const items = scored.filter((item) => key === 'review' ? item.source === 'review' : item.source !== 'review' && item.question.category === key);
    const score = items.reduce((sum, item) => sum + (item.score ?? 0), 0);
    return [key, { answered: items.length, averageScore: items.length ? score / (items.length * 10) : null, accuracy: items.length ? items.filter((item) => item.isCorrect).length / items.length : null }];
  }));
  const books = new Map<string, { id: string; title: string; answered: number; formal: number; validEvidence: number; score: number; possible: number }>();
  for (const item of records) {
    const current = books.get(item.bookId) ?? { id: item.bookId, title: item.book.title, answered: 0, formal: 0, validEvidence: 0, score: 0, possible: 0 };
    current.answered += 1;
    if (!item.question.isReview) { current.formal += 1; if (item.question.evidence.isActive && item.question.evidence.allowedForLearning && item.question.evidence.contentHash === item.evidenceHash && sourceCanSupportLearning(item.question.evidence.source)) current.validEvidence += 1; }
    if (scored.includes(item)) { current.score += item.score ?? 0; current.possible += 10; }
    books.set(item.bookId, current);
  }
  const reportBooks = [...books.values()].map((item) => ({ ...item, averageScore: item.possible ? item.score / item.possible : null, evidenceQuestionRate: item.formal ? item.validEvidence / item.formal : null, evidenceTargetMet: item.formal > 0 && item.validEvidence === item.formal }));
  const weekly = new Map<string, { week: string; score: number; possible: number }>();
  for (const item of scored) { const week = addLocalDays(item.localDate, -(new Date(`${item.localDate}T12:00:00Z`).getUTCDay() || 7) + 1); const current = weekly.get(week) ?? { week, score: 0, possible: 0 }; current.score += item.score ?? 0; current.possible += 10; weekly.set(week, current); }
  const payload = {
    month,
    metrics: { learningDays: learningDays.length, completedPracticeCount: sessions.filter((session) => completedSessionIds.has(session.id)).length, answerCount: records.length, averageScore: scored.length ? totalScore / (scored.length * 10) : null, reviewAccuracy: review.length ? review.filter((item) => item.isCorrect).length / review.length : null, masteredKnowledgePointCount: mastery.filter((item) => item.status === 'mastered').length },
    calendar: [...dayMap.entries()].map(([date, value]) => ({ date, ...value, averageScore: value.possible ? value.score / value.possible : null })),
    weeklyTrend: [...weekly.values()].sort((a, b) => a.week.localeCompare(b.week)).map((item) => ({ week: item.week, averageScore: item.possible ? item.score / item.possible : null })),
    dimensions,
    learningDirections: Object.entries(dimensions).map(([key, value]) => ({ key, ...value })),
    books: reportBooks,
    masteredKnowledgePoints: mastery.filter((item) => item.status === 'mastered').slice(0, 20).map((item) => ({ id: item.knowledgePointId, title: item.knowledgePoint.title, lastAnsweredDate: item.lastAnsweredDate })),
    weakKnowledgePoints: mastery.filter((item) => item.status === 'weak' || item.status === 'review_due').slice(0, 20).map((item) => ({ id: item.knowledgePointId, title: item.knowledgePoint.title, status: item.status, lastAnsweredDate: item.lastAnsweredDate })),
    inspirations: { generatedDays: inspirationDays },
  };
  const sourceSignature = JSON.stringify({ records: records.map((item) => [item.id, item.answeredAt.toISOString(), item.score, item.status]), sessions: sessions.map((item) => [item.id, item.localDate]), mastery: mastery.map((item) => [item.id, item.updatedAt.toISOString(), item.status]), inspirations: inspirationDays });
  const saved = await prisma.monthlyReport.findUnique({ where: { userId_month: { userId: user.id, month } } });
  const stale = Boolean(saved?.analysis && saved.sourceSignature !== sourceSignature);
  return { ...payload, sourceSignature, analysis: saved?.analysis ? JSON.parse(saved.analysis) : null, analysisStatus: stale ? 'pending_update' : (saved?.analysisStatus ?? 'not_generated'), analysisGeneratedAt: saved?.generatedAt ?? null, nextMonthPlan: saved?.planDraft ? { ...JSON.parse(saved.planDraft), confirmedAt: saved.planConfirmedAt } : null };
}

export async function generateMonthlyAnalysis(prisma: PrismaClient, input: Pick<MonthlyAnalysisInput, 'userName' | 'month'>, client: LearningAiClient, analyzer: LearningAiMonthlyAnalyzer = openAiCompatibleMonthlyAnalyzer) {
  const report = await monthlyReport(prisma, input);
  const user = await practiceUser(prisma, input.userName);
  const generated = monthlyAnalysisSchema.parse(await analyzer({ client, report: { month: report.month, metrics: report.metrics, dimensions: report.dimensions, books: report.books, masteredKnowledgePoints: report.masteredKnowledgePoints, weakKnowledgePoints: report.weakKnowledgePoints, inspirations: report.inspirations } }));
  const sourceSignature = report.sourceSignature;
  await prisma.monthlyReport.upsert({ where: { userId_month: { userId: user.id, month: input.month } }, create: { userId: user.id, month: input.month, sourceSignature, analysisStatus: 'current', analysis: JSON.stringify(generated), generatedAt: new Date(), planDraft: JSON.stringify(generated.plan) }, update: { sourceSignature, analysisStatus: 'current', analysis: JSON.stringify(generated), generatedAt: new Date(), planDraft: JSON.stringify(generated.plan), planConfirmedAt: null } });
  return monthlyReport(prisma, { userName: input.userName, month: input.month });
}

export async function confirmMonthlyPlan(prisma: PrismaClient, input: MonthlyPlanConfirmationInput) {
  const user = await practiceUser(prisma, input.userName);
  const report = await prisma.monthlyReport.findUnique({ where: { userId_month: { userId: user.id, month: input.month } } });
  if (!report?.planDraft) throw new LearningRequestError('请先生成月度分析和下月计划草案', 422);
  await prisma.monthlyReport.update({ where: { id: report.id }, data: { planConfirmedAt: input.confirmed ? new Date() : null } });
  return monthlyReport(prisma, { userName: input.userName, month: input.month });
}

export async function importLegacyReadingData(prisma: PrismaClient, input: LegacyImportInput) {
  const user = await practiceUser(prisma, input.userName);
  await prisma.$transaction(async (tx) => {
    const bookIds = new Map<string, string>();
    for (const book of input.books) {
      const stored = await tx.legacyBook.upsert({ where: { userId_legacyId: { userId: user.id, legacyId: book.id } }, create: { userId: user.id, legacyId: book.id, title: book.title, author: book.author, totalPages: book.totalPages, readPages: Math.min(book.readPages, book.totalPages || book.readPages), status: book.status, startDate: book.startDate ?? null, planEnd: book.planEnd ?? null, rating: book.rating }, update: { title: book.title, author: book.author, totalPages: book.totalPages, readPages: Math.min(book.readPages, book.totalPages || book.readPages), status: book.status, startDate: book.startDate ?? null, planEnd: book.planEnd ?? null, rating: book.rating } });
      bookIds.set(book.id, stored.id);
    }
    for (const note of input.notes) await tx.legacyReadingNote.upsert({ where: { userId_legacyId: { userId: user.id, legacyId: note.id } }, create: { userId: user.id, legacyId: note.id, legacyBookId: note.bookId ? bookIds.get(note.bookId) ?? null : null, title: note.title, chapter: note.chapter, content: note.content, thought: note.thought, tags: JSON.stringify(note.tags) }, update: { legacyBookId: note.bookId ? bookIds.get(note.bookId) ?? null : null, title: note.title, chapter: note.chapter, content: note.content, thought: note.thought, tags: JSON.stringify(note.tags) } });
    for (const quote of input.quotes) await tx.legacyQuote.upsert({ where: { userId_legacyId: { userId: user.id, legacyId: quote.id } }, create: { userId: user.id, legacyId: quote.id, legacyBookId: quote.bookId ? bookIds.get(quote.bookId) ?? null : null, text: quote.text, chapter: quote.chapter, page: quote.page, feeling: quote.feeling }, update: { legacyBookId: quote.bookId ? bookIds.get(quote.bookId) ?? null : null, text: quote.text, chapter: quote.chapter, page: quote.page, feeling: quote.feeling } });
  });
  return listLegacyReadingData(prisma, { userName: input.userName });
}

export async function listLegacyReadingData(prisma: PrismaClient, input: LegacyQuery) {
  const user = await practiceUser(prisma, input.userName);
  const [books, notes, quotes] = await Promise.all([
    prisma.legacyBook.findMany({ where: { userId: user.id }, orderBy: { updatedAt: 'desc' } }),
    prisma.legacyReadingNote.findMany({ where: { userId: user.id }, include: { book: true }, orderBy: { updatedAt: 'desc' } }),
    prisma.legacyQuote.findMany({ where: { userId: user.id }, include: { book: true }, orderBy: { updatedAt: 'desc' } }),
  ]);
  return { books, notes: notes.map((item) => ({ ...item, tags: decodeJson(item.tags), bookTitle: item.book?.title ?? null })), quotes: quotes.map((item) => ({ ...item, bookTitle: item.book?.title ?? null })) };
}
