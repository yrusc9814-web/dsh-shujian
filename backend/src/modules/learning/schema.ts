import { z } from 'zod';

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const uuid = z.string().uuid();

export const learningConfigSchema = z.object({
  userName: z.string().trim().min(1).max(80),
  profile: z.object({
    goals: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
    level: z.enum(['beginner', 'intermediate', 'advanced']).nullable().default(null),
    timezone: z.string().trim().min(1).max(64).default('Asia/Shanghai'),
    weeklyMinutes: z.number().int().min(0).max(10080).default(0),
  }).default({ goals: [], level: null, timezone: 'Asia/Shanghai', weeklyMinutes: 0 }),
  preferences: z.object({
    language: z.string().trim().min(2).max(16).default('zh-CN'),
    reminderEnabled: z.boolean().default(false),
    reminderTime: time.nullable().default(null),
    contentTypes: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  }).default({ language: 'zh-CN', reminderEnabled: false, reminderTime: null, contentTypes: [] }),
});

const practiceCount = z.coerce.number().pipe(z.union([z.literal(5), z.literal(10), z.literal(15)]));
const userName = z.string().trim().min(1).max(80);

export const temporaryAiConfigSchema = z.object({
  url: z.string().url().max(500),
  model: z.string().trim().min(1).max(160),
  protocol: z.enum(['responses', 'chat-completions']).optional(),
});

export const generateSessionSchema = z.object({
  userName,
  bookId: uuid,
  questionCount: practiceCount.default(10),
  ai: temporaryAiConfigSchema,
});

export const todaySessionQuerySchema = z.object({
  userName,
  bookId: uuid,
  questionCount: practiceCount.default(10),
});

export const sessionParamsSchema = z.object({ id: uuid });
export const sessionQuerySchema = z.object({ userName });

export const answerQuestionSchema = z.object({
  userName,
  answer: z.string().trim().min(1).max(4000),
});

export const submitAnswersSchema = z.object({
  userName,
  answers: z.array(z.object({ questionId: uuid, answer: z.string().trim().min(1).max(4000) })).min(1).max(15),
});

export const gradeSubjectiveSchema = z.object({
  userName,
  questionId: uuid,
  answer: z.string().trim().min(1).max(4000),
  ai: temporaryAiConfigSchema,
});

export const answerQuestionParamsSchema = z.object({ id: uuid });

export const inspirationIdParamsSchema = z.object({ id: uuid });
export const inspirationTodayQuerySchema = z.object({ userName });
export const inspirationGenerateSchema = z.object({ userName, ai: temporaryAiConfigSchema });
export const inspirationReplaceSchema = z.object({ userName, ai: temporaryAiConfigSchema });
export const inspirationUpdateSchema = z.object({
  userName,
  favorite: z.boolean().optional(),
  reflection: z.string().trim().max(4000).optional(),
}).refine((input) => input.favorite !== undefined || input.reflection !== undefined, { message: '至少提供一个更新字段' });
export const inspirationEvidenceQuerySchema = z.object({ userName });
export const inspirationPracticeQuestionSchema = z.object({ userName, ai: temporaryAiConfigSchema });

export const reviewIdParamsSchema = z.object({ id: uuid });
export const reviewTodayQuerySchema = z.object({ userName, bookId: uuid.optional() });
export const reviewMistakesQuerySchema = z.object({ userName, bookId: uuid.optional(), chapterId: uuid.optional(), status: z.enum(['active', 'paused', 'mastered']).optional() });
export const reviewAnswerSchema = z.object({ userName, answer: z.string().trim().min(1).max(4000), ai: temporaryAiConfigSchema.optional() });
export const reviewCreateSchema = z.object({ userName, questionId: uuid });
export const reviewConfirmationSchema = z.object({ userName, confirmed: z.boolean().default(true) });
export const masteryQuerySchema = z.object({ userName, status: z.enum(['unseen', 'learning', 'review_due', 'weak', 'mastered']).optional(), bookId: uuid.optional() });
export const historyQuerySchema = z.object({ userName, from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), bookId: uuid.optional(), chapterId: uuid.optional(), type: z.enum(['multiple_choice', 'true_false', 'short_answer']).optional(), result: z.enum(['correct', 'incorrect']).optional(), source: z.enum(['new', 'review']).optional(), gradedOnly: z.enum(['true']).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50) });
export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
export const monthlyReportQuerySchema = z.object({ userName, month: monthSchema.optional() });
export const monthlyAnalysisSchema = z.object({ userName, month: monthSchema, ai: temporaryAiConfigSchema });
export const monthlyPlanConfirmationSchema = z.object({ userName, month: monthSchema, confirmed: z.boolean().default(true) });
const legacyBookSchema = z.object({ id: z.string().trim().min(1).max(160), title: z.string().trim().min(1).max(300), author: z.string().trim().max(300).default(''), totalPages: z.coerce.number().int().min(0).max(100000).default(0), readPages: z.coerce.number().int().min(0).max(100000).default(0), status: z.string().trim().min(1).max(40).default('unknown'), startDate: z.string().trim().max(20).nullable().optional(), planEnd: z.string().trim().max(20).nullable().optional(), rating: z.coerce.number().int().min(0).max(5).default(0) });
const legacyNoteSchema = z.object({ id: z.string().trim().min(1).max(160), bookId: z.string().trim().min(1).max(160).nullable().optional(), title: z.string().trim().min(1).max(300), chapter: z.string().trim().max(300).default(''), content: z.string().trim().min(1).max(20000), thought: z.string().trim().max(20000).default(''), tags: z.array(z.string().trim().min(1).max(80)).max(100).default([]) });
const legacyQuoteSchema = z.object({ id: z.string().trim().min(1).max(160), bookId: z.string().trim().min(1).max(160).nullable().optional(), text: z.string().trim().min(1).max(20000), chapter: z.string().trim().max(300).default(''), page: z.union([z.string(), z.number()]).transform(String).default(''), feeling: z.string().trim().max(20000).default('') });
export const legacyImportSchema = z.object({ userName, books: z.array(legacyBookSchema).max(1000).default([]), notes: z.array(legacyNoteSchema).max(5000).default([]), quotes: z.array(legacyQuoteSchema).max(5000).default([]) });
export const legacyQuerySchema = z.object({ userName });
export const pathQuerySchema = z.object({ userName, bookId: uuid.optional() });

// ============ Phase D-2：训练池 / 训练运行 ============
export const poolRegenerateParamsSchema = z.object({ bookId: uuid });
export const poolRegenerateBodySchema = z.object({ userName });
export const trainingRunCreateSchema = z.object({ userName, bookId: uuid, count: z.coerce.number().int().min(1).max(30).default(10) });
export const trainingRunParamsSchema = z.object({ id: uuid });
export const trainingRunAnswerSchema = z.object({
  userName,
  poolQuestionId: uuid,
  choice: z.string().trim().min(1).max(4000).optional(),
  text: z.string().trim().min(1).max(4000).optional(),
  ai: temporaryAiConfigSchema.optional(),
}).refine((input) => (input.choice !== undefined) !== (input.text !== undefined), { message: '必须且只能提供 choice 或 text 之一' });
export const homeQuerySchema = z.object({ userName });

export type LearningConfigInput = z.infer<typeof learningConfigSchema>;
export type ReviewTodayQuery = z.infer<typeof reviewTodayQuerySchema>;
export type ReviewMistakesQuery = z.infer<typeof reviewMistakesQuerySchema>;
export type ReviewAnswerInput = z.infer<typeof reviewAnswerSchema>;
export type ReviewCreateInput = z.infer<typeof reviewCreateSchema>;
export type ReviewConfirmationInput = z.infer<typeof reviewConfirmationSchema>;
export type MasteryQuery = z.infer<typeof masteryQuerySchema>;
export type HistoryQuery = z.infer<typeof historyQuerySchema>;
export type MonthlyReportQuery = z.infer<typeof monthlyReportQuerySchema>;
export type MonthlyAnalysisInput = z.infer<typeof monthlyAnalysisSchema>;
export type MonthlyPlanConfirmationInput = z.infer<typeof monthlyPlanConfirmationSchema>;
export type LegacyImportInput = z.infer<typeof legacyImportSchema>;
export type LegacyQuery = z.infer<typeof legacyQuerySchema>;
export type PathQuery = z.infer<typeof pathQuerySchema>;
export type GenerateSessionInput = z.infer<typeof generateSessionSchema>;
export type TodaySessionQuery = z.infer<typeof todaySessionQuerySchema>;
export type TemporaryAiConfig = z.infer<typeof temporaryAiConfigSchema>;
export type ResolvedAiConfig = TemporaryAiConfig & { apiKey: string };
export type AnswerQuestionInput = z.infer<typeof answerQuestionSchema>;
export type SubmitAnswersInput = z.infer<typeof submitAnswersSchema>;
export type GradeSubjectiveInput = z.infer<typeof gradeSubjectiveSchema>;
export type InspirationTodayQuery = z.infer<typeof inspirationTodayQuerySchema>;
export type InspirationGenerateInput = z.infer<typeof inspirationGenerateSchema>;
export type InspirationReplaceInput = z.infer<typeof inspirationReplaceSchema>;
export type InspirationUpdateInput = z.infer<typeof inspirationUpdateSchema>;
export type InspirationPracticeQuestionInput = z.infer<typeof inspirationPracticeQuestionSchema>;
export type PoolRegenerateParams = z.infer<typeof poolRegenerateParamsSchema>;
export type PoolRegenerateBody = z.infer<typeof poolRegenerateBodySchema>;
export type TrainingRunCreateInput = z.infer<typeof trainingRunCreateSchema>;
export type TrainingRunParams = z.infer<typeof trainingRunParamsSchema>;
export type TrainingRunAnswerInput = z.infer<typeof trainingRunAnswerSchema>;
export type HomeQuery = z.infer<typeof homeQuerySchema>;
