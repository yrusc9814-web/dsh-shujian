import type { FastifyInstance } from 'fastify';
import type { CredentialStore } from '../credentials/store.js';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { generateDailyInspiration, generateInspirationPracticeQuestion, getDailyInspirationEvidence, getTodayInspiration, replaceDailyInspiration, updateDailyInspiration, getLearningConfig, getPracticeResult, getPracticeSession, getTodayPracticeSession, getFinalSubjectiveGrade, getFinalReviewGrade, gradeSubjectiveAnswer, generatePracticeSession, listPracticeBooks, openAiCompatibleGenerator, openAiCompatibleGrader, openAiCompatibleInspirationGenerator, openAiCompatibleInspirationPracticeGenerator, openAiCompatibleMonthlyAnalyzer, practiceUser, submitAnswers, submitObjectiveAnswer, upsertLearningConfig, getTodayReviews, answerReview, pauseReview, resumeReview, listReviewMistakes, createReview, confirmReviewMastery, listKnowledgeMastery, listLearningHistory, getLearningPath, monthlyReport, generateMonthlyAnalysis, confirmMonthlyPlan, importLegacyReadingData, listLegacyReadingData, type LearningAiGenerator, type LearningAiGrader, type LearningAiInspirationGenerator, type LearningAiInspirationPracticeGenerator, type LearningAiMonthlyAnalyzer } from './service.js';
import { answerQuestionParamsSchema, answerQuestionSchema, generateSessionSchema, gradeSubjectiveSchema, historyQuerySchema, inspirationEvidenceQuerySchema, inspirationGenerateSchema, inspirationIdParamsSchema, inspirationPracticeQuestionSchema, inspirationReplaceSchema, inspirationTodayQuerySchema, inspirationUpdateSchema, legacyImportSchema, legacyQuerySchema, learningConfigSchema, masteryQuerySchema, monthlyAnalysisSchema, monthlyPlanConfirmationSchema, monthlyReportQuerySchema, pathQuerySchema, reviewAnswerSchema, reviewConfirmationSchema, reviewCreateSchema, reviewIdParamsSchema, reviewMistakesQuerySchema, reviewTodayQuerySchema, sessionParamsSchema, sessionQuerySchema, submitAnswersSchema, todaySessionQuerySchema, poolRegenerateParamsSchema, poolRegenerateBodySchema, trainingRunCreateSchema, trainingRunParamsSchema, trainingRunAnswerSchema, homeQuerySchema } from './schema.js';
import type { TrainingPoolService } from './training-pool/service.js';
import { answerTrainingRunQuestion, getTrainingRun, learningHome, nextTrainingRunQuestion, skipTrainingRunQuestion, startTrainingRun, trainingRunSummary } from './training-pool/runs.js';
import { createLegacyLearningRuntimeResolver, resolveLearningAiConfig } from './training-pool/ai-config.js';
import { createStandaloneLearningAiClient } from './standalone-ai.js';
import { listActivePools } from './training-pool/active.js';
import { LearningRequestError } from './errors.js';
import type { TemporaryAiConfig } from './schema.js';
import type { ProfileRuntimeResolver } from '../ai-assistant/pi-adapter/types.js';

/**
 * Learning 路由的 runtime AI 配置解析（Phase B-1 Wave 2）。
 *
 * - 唯一来源：`runtimeResolver`（生产 = AiProviderProfileService，即 AiProviderState(device).defaultProfileId
 *   的 runtime 快照）。绝不读 legacyCredentialsProfileId，也不把旧 CredentialStore 当第二事实源。
 * - 未注入时走显式 legacy 兼容桥（仅既有注入式测试 fixture / 迁移期，会打印结构化告警）。
 * - 既有临时 ai:{url,model,protocol} 语义谨慎兼容：url/model 仍以请求体为准，apiKey 一律来自
 *   快照（Profile/Vault），protocol = 请求体显式值 ?? 快照 apiType；临时参数不写 Profile/Vault/catalog/pointer。
 */
export async function learningRoutes(app: FastifyInstance, prisma: PrismaClient, credentials: CredentialStore, generator: LearningAiGenerator = openAiCompatibleGenerator, grader: LearningAiGrader = openAiCompatibleGrader, inspirationGenerator: LearningAiInspirationGenerator = openAiCompatibleInspirationGenerator, inspirationPracticeGenerator: LearningAiInspirationPracticeGenerator = openAiCompatibleInspirationPracticeGenerator, monthlyAnalyzer: LearningAiMonthlyAnalyzer = openAiCompatibleMonthlyAnalyzer, trainingPool?: TrainingPoolService, runtimeResolver?: ProfileRuntimeResolver) {
  trainingPool?.startPeriodicRecovery();
  const profileRuntime = runtimeResolver ?? createLegacyLearningRuntimeResolver(credentials);
  const resolveTemporaryClient = async (temporary: TemporaryAiConfig) => {
    const snapshot = await profileRuntime.resolveRuntimeSnapshot();
    if (!snapshot) throw new LearningRequestError('尚未配置 AI：请在设置中指定默认 Provider Profile、模型与 API Key 后重试。', 502);
    return createStandaloneLearningAiClient({ url: temporary.url, model: temporary.model, apiKey: snapshot.apiKey, protocol: temporary.protocol ?? snapshot.apiType });
  };
  const resolveRuntimeClient = async () => {
    const config = await resolveLearningAiConfig(profileRuntime);
    return config ? createStandaloneLearningAiClient(config) : null;
  };
  app.post('/v1/learning-config', async (request, reply) => {
    const input = learningConfigSchema.parse(request.body);
    const result = await upsertLearningConfig(prisma, input);
    return reply.status(201).send(result);
  });

  app.get('/v1/learning-config', async (request, reply) => {
    const query = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.query);
    const result = await getLearningConfig(prisma, query.userName);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '学习配置不存在', requestId: request.id } });
    return result;
  });

  app.get('/learning/practice-books', async (request) => {
    const query = z.object({ userName: z.string().trim().min(1).max(80).optional() }).parse(request.query);
    return { items: await listPracticeBooks(prisma, query.userName) };
  });

  app.get('/learning/pools/active', async (request) => {
    const query = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.query);
    return listActivePools(prisma, query.userName);
  });

  app.post('/learning/generate-session', async (request) => {
    const input = generateSessionSchema.parse(request.body);
    // legacy-only 元数据记忆（v1 凭据文件的 learning last-known-good，仅旧 /v1/credentials 响应投影用）：
    // Wave 2 起 runtime（含后台训练池）已不再读取它，唯一 runtime 来源是 default Profile 快照。
    void credentials.rememberLearningAi(input.ai.url, input.ai.model).catch(() => undefined);
    return generatePracticeSession(prisma, input, await resolveTemporaryClient(input.ai), generator);
  });

  app.get('/learning/sessions/today', async (request, reply) => {
    const input = todaySessionQuerySchema.parse(request.query);
    const session = await getTodayPracticeSession(prisma, input);
    if (!session) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '今日练习尚未生成', requestId: request.id } });
    return session;
  });

  app.get('/learning/sessions/:id', async (request, reply) => {
    const { id } = sessionParamsSchema.parse(request.params);
    const { userName } = sessionQuerySchema.parse(request.query);
    const session = await getPracticeSession(prisma, id, userName);
    if (!session) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '学习会话不存在', requestId: request.id } });
    return session;
  });

  app.get('/learning/sessions/:id/result', async (request, reply) => {
    const { id } = sessionParamsSchema.parse(request.params);
    const { userName } = sessionQuerySchema.parse(request.query);
    const result = await getPracticeResult(prisma, id, userName);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '学习会话不存在', requestId: request.id } });
    return result;
  });

  app.post('/learning/answers', async (request) => submitAnswers(prisma, submitAnswersSchema.parse(request.body)));

  app.post('/learning/grade-subjective', async (request) => {
    const input = gradeSubjectiveSchema.parse(request.body);
    const final = await getFinalSubjectiveGrade(prisma, input);
    if (final) return final;
    return gradeSubjectiveAnswer(prisma, input, await resolveTemporaryClient(input.ai), grader);
  });

  app.post('/learning/questions/:id/answer', async (request) => {
    const { id } = answerQuestionParamsSchema.parse(request.params);
    const input = answerQuestionSchema.parse(request.body);
    return submitObjectiveAnswer(prisma, id, input);
  });

  app.get('/reviews/today', async (request) => getTodayReviews(prisma, reviewTodayQuerySchema.parse(request.query)));
  app.post('/reviews/:id/answer', async (request) => {
    const { id } = reviewIdParamsSchema.parse(request.params);
    const input = reviewAnswerSchema.parse(request.body);
    const final = await getFinalReviewGrade(prisma, id, input.userName);
    if (final) return final;
    return answerReview(prisma, id, input, input.ai ? await resolveTemporaryClient(input.ai) : await resolveRuntimeClient(), grader);
  });
  app.post('/reviews/:id/pause', async (request) => {
    const { id } = reviewIdParamsSchema.parse(request.params);
    const body = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.body);
    return pauseReview(prisma, id, body.userName);
  });
  app.post('/reviews/:id/resume', async (request) => {
    const { id } = reviewIdParamsSchema.parse(request.params);
    const body = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.body);
    return resumeReview(prisma, id, body.userName);
  });
  app.get('/reviews/mistakes', async (request) => listReviewMistakes(prisma, reviewMistakesQuerySchema.parse(request.query)));
  app.post('/reviews', async (request) => createReview(prisma, reviewCreateSchema.parse(request.body)));
  app.post('/reviews/:id/mastery-confirmation', async (request) => {
    const { id } = reviewIdParamsSchema.parse(request.params);
    return confirmReviewMastery(prisma, id, reviewConfirmationSchema.parse(request.body));
  });
  app.get('/knowledge/mastery', async (request) => listKnowledgeMastery(prisma, masteryQuerySchema.parse(request.query)));
  app.get('/learning/history', async (request) => listLearningHistory(prisma, historyQuerySchema.parse(request.query)));
  app.get('/learning/path', async (request) => getLearningPath(prisma, pathQuerySchema.parse(request.query)));
  app.get('/learning/monthly-report', async (request) => monthlyReport(prisma, monthlyReportQuerySchema.parse(request.query)));
  app.post('/learning/monthly-report/analysis', async (request) => { const input = monthlyAnalysisSchema.parse(request.body); return generateMonthlyAnalysis(prisma, input, await resolveTemporaryClient(input.ai), monthlyAnalyzer); });
  app.post('/learning/monthly-report/plan-confirmation', async (request) => confirmMonthlyPlan(prisma, monthlyPlanConfirmationSchema.parse(request.body)));
  app.get('/learning/legacy-reading', async (request) => listLegacyReadingData(prisma, legacyQuerySchema.parse(request.query)));
  app.post('/learning/legacy-reading/import', async (request) => importLegacyReadingData(prisma, legacyImportSchema.parse(request.body)));

  app.get('/inspirations/today', async (request, reply) => {
    const input = inspirationTodayQuerySchema.parse(request.query);
    const result = await getTodayInspiration(prisma, input);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '今日灵感尚未生成', requestId: request.id } });
    return result;
  });

  app.post('/inspirations/generate', async (request) => { const input = inspirationGenerateSchema.parse(request.body); return generateDailyInspiration(prisma, input, await resolveTemporaryClient(input.ai), inspirationGenerator); });

  app.post('/inspirations/:id/favorite', async (request) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const body = z.object({ userName: z.string().trim().min(1).max(80), favorite: z.boolean() }).parse(request.body);
    return updateDailyInspiration(prisma, id, { ...body });
  });

  app.post('/inspirations/:id/reflection', async (request) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const body = z.object({ userName: z.string().trim().min(1).max(80), reflection: z.string().trim().max(4000) }).parse(request.body);
    return updateDailyInspiration(prisma, id, { ...body });
  });

  app.post('/inspirations/:id/replace', async (request) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const input = inspirationReplaceSchema.parse(request.body);
    return replaceDailyInspiration(prisma, id, input, await resolveTemporaryClient(input.ai), inspirationGenerator);
  });

  app.get('/inspirations/:id/evidence', async (request, reply) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const { userName } = inspirationEvidenceQuerySchema.parse(request.query);
    const result = await getDailyInspirationEvidence(prisma, id, userName);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '每日灵感不存在', requestId: request.id } });
    return result;
  });

  app.post('/inspirations/:id/practice-question', async (request) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const input = inspirationPracticeQuestionSchema.parse(request.body);
    return generateInspirationPracticeQuestion(prisma, id, input, await resolveTemporaryClient(input.ai), inspirationPracticeGenerator);
  });

  app.post('/learning/inspirations/generate', async (request) => { const input = inspirationGenerateSchema.parse(request.body); return generateDailyInspiration(prisma, input, await resolveTemporaryClient(input.ai), inspirationGenerator); });

  app.post('/learning/inspirations/:id/replace', async (request) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const input = inspirationReplaceSchema.parse(request.body);
    return replaceDailyInspiration(prisma, id, input, await resolveTemporaryClient(input.ai), inspirationGenerator);
  });

  app.patch('/learning/inspirations/:id', async (request) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    return updateDailyInspiration(prisma, id, inspirationUpdateSchema.parse(request.body));
  });

  app.get('/learning/inspirations/:id/evidence', async (request, reply) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const { userName } = inspirationEvidenceQuerySchema.parse(request.query);
    const result = await getDailyInspirationEvidence(prisma, id, userName);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '每日灵感不存在', requestId: request.id } });
    return result;
  });

  app.post('/learning/inspirations/:id/practice-question', async (request) => {
    const { id } = inspirationIdParamsSchema.parse(request.params);
    const input = inspirationPracticeQuestionSchema.parse(request.body);
    return generateInspirationPracticeQuestion(prisma, id, input, await resolveTemporaryClient(input.ai), inspirationPracticeGenerator);
  });

  // ============ Phase D-2：训练池 / 训练运行（全部增量，不动现有路由） ============
  // 当前系统没有统一的请求认证上下文；与经典练习端点一致，V3 沿用 userName -> practiceUser
  // 的 identity-pin 语义。这里不擅自增加服务端身份校验，避免破坏现有架构；部署侧必须把前端 identity pin
  // 作为当前身份边界，直到统一认证机制接入。

  // 首页聚合：当前书（含 metadata）+ 池状态 + activeRun 进度
  app.get('/learning/home', async (request) => {
    const query = homeQuerySchema.parse(request.query);
    return learningHome(prisma, query.userName);
  });

  // 池重试 / 续跑 / 池耗尽后重开（202 + poolId）
  app.post('/learning/pools/:bookId/regenerate', async (request, reply) => {
    const { bookId } = poolRegenerateParamsSchema.parse(request.params);
    const { userName } = poolRegenerateBodySchema.parse(request.body);
    if (!trainingPool) throw new Error('训练池服务不可用');
    const user = await practiceUser(prisma, userName);
    const result = await trainingPool.regenerate(user.id, bookId);
    return reply.status(202).send(result);
  });

  // 开始训练：从池中未作答未跳过的题按 sequence 取 count 题；该书已有 active run 则直接返回（幂等）
  app.post('/learning/training-runs', async (request) => {
    const input = trainingRunCreateSchema.parse(request.body);
    return startTrainingRun(prisma, input);
  });

  // 恢复：run 进度 + 当前题（无答案字段）+ 该 run 内已答题的作答/反馈
  app.get('/learning/training-runs/:id', async (request) => {
    const { id } = trainingRunParamsSchema.parse(request.params);
    const query = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.query);
    return getTrainingRun(prisma, id, query.userName);
  });

  // 答题：客观题本地规则评分 / 主观题 AI grader；判分 + 解析 + 友好出题依据（绝不返回 referenceAnswer）
  app.post('/learning/training-runs/:id/answer', async (request) => {
    const { id } = trainingRunParamsSchema.parse(request.params);
    const input = trainingRunAnswerSchema.parse(request.body);
    const answer = (input.choice ?? input.text)!;
    let ai;
    if (input.ai) {
      ai = await resolveTemporaryClient(input.ai);
    } else {
      // 无临时参数：整份配置来自 runtime 快照（default Profile）；无可用配置 → null
      ai = await resolveRuntimeClient();
    }
    return answerTrainingRunQuestion(prisma, id, input.userName, input.poolQuestionId, { answer }, grader, ai);
  });

  // 跳过：当前题记入 skippedQuestionIds 并推进 cursor，返回下一题或完成标志
  app.post('/learning/training-runs/:id/skip', async (request) => {
    const { id } = trainingRunParamsSchema.parse(request.params);
    const body = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.body);
    return skipTrainingRunQuestion(prisma, id, body.userName);
  });

  // 下一题：答完反馈后推进 cursor，返回下一题或完成标志
  app.post('/learning/training-runs/:id/next', async (request) => {
    const { id } = trainingRunParamsSchema.parse(request.params);
    const body = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.body);
    return nextTrainingRunQuestion(prisma, id, body.userName);
  });

  // 完成统计：总数/已答/跳过/正确数/正确率/主观均分
  app.get('/learning/training-runs/:id/summary', async (request) => {
    const { id } = trainingRunParamsSchema.parse(request.params);
    const query = z.object({ userName: z.string().trim().min(1).max(80) }).parse(request.query);
    return trainingRunSummary(prisma, id, query.userName);
  });
}
