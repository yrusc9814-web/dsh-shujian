import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';

// 保真契约：fresh 全量真实 migration deploy 后表集合恰为 33 保留白名单（与 DMMF 双向一致，12 表缺席、FK 为空）；
// 升级必须 apply 仓库真实 20261009000000（前 28 建旧库）：33 表逐列保真、12 表真实 DROP。全程临时 SQLite。

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const migrationRoot = join(process.cwd(), 'prisma', 'migrations');
const schemaFile = join(process.cwd(), 'prisma', 'schema.prisma');
const CLEANUP_MIGRATION = '20261009000000_isolate_shujian';

// 保留面：33 表（hardcode 事实源；与 Prisma DMMF 的双向比对在用例内完成）。
const PRESERVED_TABLES_33 = [
  'ai_provider_models',
  'ai_provider_profiles',
  'ai_provider_state',
  'book_chapters',
  'book_editions',
  'book_evidence_chunks',
  'book_imports',
  'book_sources',
  'book_training_pools',
  'books',
  'daily_inspiration_days',
  'daily_inspirations',
  'knowledge_mastery',
  'knowledge_points',
  'learning_answer_records',
  'learning_days',
  'learning_grading_records',
  'learning_paths',
  'learning_preferences',
  'learning_profiles',
  'learning_questions',
  'learning_sessions',
  'legacy_books',
  'legacy_quotes',
  'legacy_reading_notes',
  'monthly_reports',
  'objective_answer_attempts',
  'pool_answer_records',
  'pool_grading_records',
  'pool_questions',
  'review_items',
  'training_runs',
  'users',
] as const;

// 删除面：12 表（喝水 4 / 任务与复盘 3 / Assistant 聊天 5）。
const REMOVED_TABLES_12 = [
  'ai_conversations',
  'ai_message_attachments',
  'ai_messages',
  'ai_projects',
  'ai_souls',
  'daily_reviews',
  'tasks',
  'water_day_overrides',
  'water_records',
  'water_reminders',
  'water_settings',
  'week_reviews',
] as const;

const MINIMAL_SCHEMA = `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}
`;

const roots: string[] = [];
const clients: PrismaClient[] = [];

const makeRoot = (label: string) => {
  const root = join(tmpdir(), `sheep-b6-cleanup-${label}-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
};

const toFileUrl = (database: string) => `file:${database.replaceAll('\\', '/')}`;

const deployMigrations = (schemaPath: string, url: string) => {
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy', '--schema', schemaPath], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
};

const makeClient = (url: string) => {
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  return client;
};

const migrationDirectories = () =>
  readdirSync(migrationRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

const appliedMigrations = async (client: PrismaClient) =>
  (
    (await client.$queryRawUnsafe(
      'SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name',
    )) as Array<{ migration_name: string }>
  ).map((row) => row.migration_name);

const tableNames = async (client: PrismaClient) =>
  (
    (await client.$queryRawUnsafe(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '_prisma_migrations' ORDER BY name",
    )) as Array<{ name: string }>
  ).map((row) => row.name);

const foreignKeyViolations = async (client: PrismaClient) =>
  (await client.$queryRawUnsafe('PRAGMA foreign_key_check')) as Array<Record<string, unknown>>;

const existingTables = async (client: PrismaClient, names: readonly string[]) => {
  const placeholders = names.map(() => '?').join(', ');
  return (
    (await client.$queryRawUnsafe(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders}) ORDER BY name`,
      ...names,
    )) as Array<{ name: string }>
  ).map((row) => row.name);
};

const snapshotPreserved = async (client: PrismaClient) => {
  const rows: Record<string, Array<Record<string, unknown>>> = {};
  for (const table of PRESERVED_TABLES_33) {
    rows[table] = (await client.$queryRawUnsafe('SELECT * FROM "' + table + '" ORDER BY 1')) as Array<
      Record<string, unknown>
    >;
    // 空表上的"保真"是假通过：每张保留表都必须真的有种子行。
    expect({ table, rows: rows[table].length }).toEqual({ table, rows: 1 });
  }
  // Date 走 JSON 默认 ISO 序列化；BigInt 显式转字符串，保证 before/after 可逐值比对。
  return JSON.parse(
    JSON.stringify(rows, (_key, value) => (typeof value === 'bigint' ? 'bigint:' + value.toString() : value)),
  ) as Record<string, Array<Record<string, unknown>>>;
};

// 12 张待删表的 raw 假数据：列名严格对齐历史 migration 的真实 DDL，seed 先 parent 再 child
// （water_reminders -> water_records；ai_projects -> ai_conversations -> ai_messages -> ai_message_attachments）。
const seedDoomedRows = async (client: PrismaClient, userId: string) => {
  const now = '2026-10-01 08:00:00.000';
  const reminderId = randomUUID();
  const projectId = randomUUID();
  const conversationId = randomUUID();
  const messageId = randomUUID();
  await client.$executeRawUnsafe(
    'INSERT INTO "water_settings" ("id","user_id","enabled","daily_goal_ml","created_at","updated_at") VALUES (?,?,?,?,?,?)',
    randomUUID(), userId, 1, 1500, now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "water_day_overrides" ("id","user_id","local_date","type","note","created_at","updated_at") VALUES (?,?,?,?,?,?,?)',
    randomUUID(), userId, '2026-10-01', 'leave', '待删调休', now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "water_reminders" ("id","user_id","local_date","slot_key","original_scheduled_at","current_scheduled_at","status","snooze_count","created_at","updated_at") VALUES (?,?,?,?,?,?,?,?,?,?)',
    reminderId, userId, '2026-10-01', 'slot-1', now, now, 'snoozed', 2, now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "water_records" ("id","user_id","local_date","amount_ml","recorded_at","source","reminder_id","note","created_at","updated_at") VALUES (?,?,?,?,?,?,?,?,?,?)',
    randomUUID(), userId, '2026-10-01', 250, now, 'reminder', reminderId, '待删记录', now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "tasks" ("id","user_id","legacy_id","title","description","priority","category","local_date","start_time","end_time","remind","done","created_at","updated_at") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    randomUUID(), userId, 'b6-task', '待删任务', '收口验证', 'high', '工作', '2026-10-01', '09:00', '10:00', '09:00', 0, now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "daily_reviews" ("id","user_id","legacy_id","local_date","how","result","tomorrow","created_at","updated_at") VALUES (?,?,?,?,?,?,?,?,?)',
    randomUUID(), userId, 'b6-daily', '2026-10-01', '收口怎么', '收口结果', '收口明天', now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "week_reviews" ("id","user_id","legacy_id","week_start","a1","a2","a3","a4","b1","b2","b3","b4","ai_summary","created_at","updated_at") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    randomUUID(), userId, 'b6-week', '2026-09-28', 'a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'b4', '待删摘要', now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "ai_projects" ("id","user_id","name","created_at","updated_at") VALUES (?,?,?,?,?)',
    projectId, userId, '待删项目', now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "ai_conversations" ("id","user_id","project_id","title","archived","last_message_at","created_at","updated_at") VALUES (?,?,?,?,?,?,?,?)',
    conversationId, userId, projectId, '待删会话', 0, now, now, now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "ai_messages" ("id","conversation_id","role","content","status","created_at") VALUES (?,?,?,?,?,?)',
    messageId, conversationId, 'user', '待删消息', 'complete', now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "ai_souls" ("id","user_id","content","updated_at") VALUES (?,?,?,?)',
    randomUUID(), userId, '待删灵魂', now,
  );
  await client.$executeRawUnsafe(
    'INSERT INTO "ai_message_attachments" ("id","message_id","conversation_id","user_id","file_name","mime_type","size","relative_path","text_truncated","created_at") VALUES (?,?,?,?,?,?,?,?,?,?)',
    randomUUID(), messageId, conversationId, userId, 'b6.txt', 'text/plain', 12, 'attachments/b6.txt', 0, now,
  );
};

const doomedRowCounts = async (client: PrismaClient) => {
  const counts: Record<string, number> = {};
  for (const table of REMOVED_TABLES_12) {
    const rows = (await client.$queryRawUnsafe('SELECT COUNT(*) AS count FROM "' + table + '"')) as Array<{
      count: number | bigint;
    }>;
    counts[table] = Number(rows[0]?.count ?? 0);
  }
  return counts;
};

// 33 张保留表的真实种子：覆盖 Book/Edition/Source/Chapter/Evidence/KP/Practice/Question/Answer/
// Grading/Review/Mastery/Day/Path/Inspiration/Report/Legacy(Notes|Quotes)/Import/Pool/Run/Grading/
// AnswerRecord，以及 AI provider profile/models 与 device default pointer。
const seedPreservedData = async (client: PrismaClient) => {
  const user = await client.user.create({
    data: {
      externalKey: 'b6-cleanup-user',
      displayName: 'B6 收口用户',
      learningProfile: { create: { goals: JSON.stringify(['收口']), level: 'beginner', timezone: 'Asia/Shanghai', weeklyMinutes: 120 } },
      learningPreferences: { create: { language: 'zh-CN', reminderEnabled: true, reminderTime: '20:00', contentTypes: JSON.stringify(['books']) } },
    },
  });
  const book = await client.book.create({
    data: {
      userId: user.id,
      title: '收口验证书',
      displayTitle: '收口验证书（显示）',
      normalizedTitle: '收口验证书',
      categoryId: 'other',
      authors: JSON.stringify(['收口作者']),
      language: 'zh-CN',
      externalProvider: 'fixture',
      externalWorkId: 'b6-work',
      externalVolumeId: 'b6-volume',
      metadata: JSON.stringify({ source: 'b6', tags: ['收口'] }),
    },
  });
  const edition = await client.bookEdition.create({
    data: { bookId: book.id, language: 'zh-CN', publisher: '收口出版社', isbn: '978-7-0000-0000-0', format: 'TXT', publicationYear: 2026 },
  });
  const source = await client.bookSource.create({
    data: { editionId: edition.id, type: 'local', url: 'https://local.invalid/b6', provider: 'local', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'A', retrievalStatus: 'verified', contentHash: 'b6-source-hash' },
  });
  const chapter = await client.bookChapter.create({
    data: { editionId: edition.id, number: 1, orderIndex: 0, title: '第一章', locator: 'ch1', availability: 'full' },
  });
  const evidence = await client.bookEvidenceChunk.create({
    data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: '收口验证正文', contentHash: 'b6-evidence-hash', paragraphStart: 0, paragraphEnd: 1, sequence: 1, characterCount: 6, provenance: '本地导入', allowedForLearning: true },
  });
  const knowledgePoint = await client.knowledgePoint.create({
    data: {
      bookId: book.id, evidenceId: evidence.id, title: '收口知识点', content: '收口知识点内容', principle: '收口原则',
      trigger: '收口触发', signals: JSON.stringify(['信号']), wrongPatterns: JSON.stringify(['错误模式']),
      recommendedAction: '收口行动', reasoning: '收口理由', boundaries: '收口边界', difficulty: 2,
      sourceChapterIds: JSON.stringify([chapter.id]), sourceChunkIds: JSON.stringify([evidence.id]),
      sourceQuotes: JSON.stringify(['收口原文']),
    },
  });
  const session = await client.learningSession.create({
    data: { userId: user.id, bookId: book.id, localDate: '2026-10-01', timezone: 'Asia/Shanghai', topic: '收口练习', sourceGrades: JSON.stringify(['A']), coveredChapterIds: JSON.stringify([chapter.id]), questionCount: 5, newQuestionCount: 1, reviewQuestionCount: 0, estimatedMinutes: 10, status: 'ready' },
  });
  const question = await client.learningQuestion.create({
    data: {
      sessionId: session.id, bookId: book.id, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'b6-evidence-hash',
      sourceGrade: 'A', sequence: 1, type: 'multiple_choice', category: 'comprehension', scenario: '收口场景',
      prompt: '收口问题', options: JSON.stringify(['A', 'B']), optionExplanations: JSON.stringify({ A: '解析' }),
      referenceAnswer: 'A', explanation: '收口解释', commonMistake: '常见错误', scoringRule: 'exact_match', difficulty: 'easy',
      knowledgePointId: knowledgePoint.id, sourceChunkIds: JSON.stringify([evidence.id]), sourceQuotes: JSON.stringify(['收口原文']),
    },
  });
  const attempt = await client.objectiveAnswerAttempt.create({
    data: { userId: user.id, questionId: question.id, answer: 'B', isCorrect: false },
  });
  const grading = await client.learningGradingRecord.create({
    data: { userId: user.id, questionId: question.id, answer: 'B', score: 0, isCorrect: false, status: 'graded', rationale: '客观题答案不匹配。', dimensionScores: JSON.stringify({}), referenceAnswerSnapshot: 'A', rubricSnapshot: '固定量表', evidenceIdSnapshot: evidence.id, evidenceHashSnapshot: 'b6-evidence-hash', promptVersion: 'objective-v1', modelName: 'fixture', gradedAt: new Date('2026-10-01T08:30:00.000Z') },
  });
  const pool = await client.bookTrainingPool.create({
    data: { userId: user.id, bookId: book.id, status: 'ready', targetCount: 30, readyCount: 1, attempt: 1 },
  });
  const poolQuestion = await client.poolQuestion.create({
    data: {
      poolId: pool.id, bookId: book.id, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'b6-evidence-hash',
      sourceGrade: 'A', knowledgePointId: knowledgePoint.id, isReview: false, sequence: 1, type: 'multiple_choice',
      category: 'comprehension', scenario: '池场景', prompt: '池问题', options: JSON.stringify(['A', 'B']),
      optionExplanations: JSON.stringify({ A: '解析' }), referenceAnswer: 'A', explanation: '池解释', commonMistake: '池常见错误',
      scoringRule: 'exact_match', difficulty: 'easy', sourceChunkIds: JSON.stringify([evidence.id]), sourceQuotes: JSON.stringify(['收口原文']),
    },
  });
  const reviewItem = await client.reviewItem.create({
    data: {
      userId: user.id, originalQuestionId: question.id, originalQuestionKey: 'b6-question-key',
      questionSnapshot: JSON.stringify({ prompt: '收口问题' }), questionType: 'multiple_choice', referenceAnswer: 'A',
      lastAnswer: 'B', lastRationale: '收口评分', sessionId: session.id, bookId: book.id, chapterId: chapter.id,
      evidenceId: evidence.id, knowledgePointId: knowledgePoint.id, evidenceHash: 'b6-evidence-hash',
      evidenceSnapshot: JSON.stringify({ content: '收口验证正文' }), firstWrongAt: new Date('2026-10-01T08:30:00.000Z'),
      nextReviewDate: '2026-10-02', stage: 1, consecutiveCorrect: 1, reviewCount: 1, lastResult: 'wrong',
      lastReviewedAt: new Date('2026-10-01T08:35:00.000Z'), masteryConfirmation: false, status: 'active',
      poolQuestionId: poolQuestion.id, poolId: pool.id,
    },
  });
  const answerRecord = await client.learningAnswerRecord.create({
    data: {
      userId: user.id, questionId: question.id, sessionId: session.id, reviewItemId: reviewItem.id, bookId: book.id,
      chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'b6-evidence-hash', localDate: '2026-10-01',
      timezone: 'Asia/Shanghai', questionType: 'multiple_choice', source: 'practice', answer: 'B', score: 0,
      isCorrect: false, status: 'graded', isFinal: true, rationale: '收口作答', dimensionScores: JSON.stringify({}),
      answeredAt: new Date('2026-10-01T08:30:00.000Z'),
    },
  });
  const mastery = await client.knowledgeMastery.create({
    data: {
      userId: user.id, knowledgePointId: knowledgePoint.id, bookId: book.id, chapterId: chapter.id, evidenceId: evidence.id,
      status: 'learning', appearanceCount: 1, correctCount: 0, consecutiveCorrect: 0, intervalReviewCount: 1,
      masteryScore: 40, recentScores: JSON.stringify([0]), recentResults: JSON.stringify(['wrong']),
      dimensionScores: JSON.stringify({}), lastAnsweredDate: '2026-10-01', lastPracticedAt: new Date('2026-10-01T08:30:00.000Z'),
      nextReviewAt: new Date('2026-10-02T00:00:00.000Z'), overdue: false,
    },
  });
  const learningDay = await client.learningDay.create({
    data: { userId: user.id, localDate: '2026-10-01', timezone: 'Asia/Shanghai', practiceCount: 1, answerCount: 1, newAnswerCount: 1, reviewAnswerCount: 0, inspirationCount: 1, streakDays: 1 },
  });
  const learningPath = await client.learningPath.create({
    data: { userId: user.id, bookId: book.id, chapterIds: JSON.stringify([chapter.id]), currentChapterId: chapter.id, learnedChapterIds: JSON.stringify([chapter.id]) },
  });
  const inspirationDay = await client.dailyInspirationDay.create({
    data: { userId: user.id, localDate: '2026-10-01', timezone: 'Asia/Shanghai', currentRevision: 1 },
  });
  const inspiration = await client.dailyInspiration.create({
    data: {
      dayId: inspirationDay.id, revision: 1, userId: user.id, bookId: book.id, editionId: edition.id, chapterId: chapter.id,
      evidenceId: evidence.id, evidenceHash: 'b6-evidence-hash', sourceLanguage: 'zh-CN', originalText: '收口原文',
      translation: '收口译文', insight: '收口洞察', plainExplanation: '平实解释', realWorldApplication: '应用',
      reflectionQuestion: '反思问题', modelName: 'fixture', favorite: true, reflection: '我的反思',
    },
  });
  const monthlyReport = await client.monthlyReport.create({
    data: { userId: user.id, month: '2026-10', sourceSignature: 'b6-signature', analysisStatus: 'not_generated' },
  });
  const legacyBook = await client.legacyBook.create({
    data: { userId: user.id, legacyId: 'b6-legacy-book', title: '收口旧书', author: '收口旧作者', totalPages: 200, readPages: 50, status: 'reading', startDate: '2026-09-01', planEnd: '2026-10-31', rating: 4 },
  });
  const legacyNote = await client.legacyReadingNote.create({
    data: { userId: user.id, legacyId: 'b6-legacy-note', legacyBookId: legacyBook.id, title: '收口笔记', chapter: '第一章', content: '收口笔记内容', thought: '收口想法', tags: JSON.stringify(['收口']) },
  });
  const legacyQuote = await client.legacyQuote.create({
    data: { userId: user.id, legacyId: 'b6-legacy-quote', legacyBookId: legacyBook.id, text: '收口摘录', chapter: '第一章', page: '12', feeling: '触动' },
  });
  const bookImport = await client.bookImport.create({
    data: {
      userId: user.id, originalFileName: '收口导入.txt', fileType: 'txt', fileSize: 128, fileHash: 'b6-file-hash',
      normalizedContentHash: 'b6-normalized-hash', detectedEncoding: 'utf-8', internalFilePath: 'originals/b6.txt',
      status: 'completed', progress: 100, chapterCount: 1, evidenceCount: 1, characterCount: 6,
      bookId: book.id, editionId: edition.id, sourceId: source.id,
      startedAt: new Date('2026-10-01T07:00:00.000Z'), completedAt: new Date('2026-10-01T07:05:00.000Z'),
    },
  });
  const trainingRun = await client.trainingRun.create({
    data: { userId: user.id, poolId: pool.id, bookId: book.id, status: 'active', cursor: 1, questionIdsJson: JSON.stringify([poolQuestion.id]), skippedQuestionIdsJson: JSON.stringify([]), startedAt: new Date('2026-10-01T09:00:00.000Z') },
  });
  const poolGrading = await client.poolGradingRecord.create({
    data: { userId: user.id, poolQuestionId: poolQuestion.id, poolId: pool.id, answer: 'B', score: 0, isCorrect: false, status: 'graded', rationale: '池客观题答案不匹配。', dimensionScores: JSON.stringify({}), referenceAnswerSnapshot: 'A', rubricSnapshot: '固定量表', evidenceIdSnapshot: evidence.id, evidenceHashSnapshot: 'b6-evidence-hash', promptVersion: 'objective-v1', modelName: 'fixture', gradedAt: new Date('2026-10-01T09:10:00.000Z') },
  });
  const poolAnswer = await client.poolAnswerRecord.create({
    data: {
      userId: user.id, poolQuestionId: poolQuestion.id, poolId: pool.id, reviewItemId: reviewItem.id, bookId: book.id,
      chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'b6-evidence-hash', knowledgePointId: knowledgePoint.id,
      localDate: '2026-10-01', timezone: 'Asia/Shanghai', questionType: 'multiple_choice', source: 'pool',
      answer: 'B', score: 0, isCorrect: false, status: 'graded', isFinal: true, rationale: '池作答',
      dimensionScores: JSON.stringify({}), answeredAt: new Date('2026-10-01T09:10:00.000Z'),
    },
  });
  const profile = await client.aiProviderProfile.create({
    data: { name: '收口服务', normalizedName: 'b6-profile', apiUrl: 'https://b6.invalid/v1', apiType: 'openai-compatible', credentialRef: 'vault://b6-profile', defaultModel: 'b6-model', enabled: true, catalogFetchedAt: new Date('2026-10-01T06:00:00.000Z'), catalogStale: false },
  });
  const providerModel = await client.aiProviderModel.create({
    data: { profileId: profile.id, modelId: 'b6-model', position: 0, available: true, supportsImageInput: true, reasoningEfforts: JSON.stringify(['low', 'high']), supportsReasoning: true, maxInputTokens: 128000, firstSeenAt: new Date('2026-10-01T06:00:00.000Z'), lastSeenAt: new Date('2026-10-01T06:30:00.000Z') },
  });
  await client.aiProviderState.update({ where: { id: 'device' }, data: { defaultProfileId: profile.id } });
  return {
    user, book, edition, source, chapter, evidence, knowledgePoint, session, question, attempt, grading, pool,
    poolQuestion, reviewItem, answerRecord, mastery, learningDay, learningPath, inspirationDay, inspiration,
    monthlyReport, legacyBook, legacyNote, legacyQuote, bookImport, trainingRun, poolGrading, poolAnswer,
    profile, providerModel,
  };
};

afterEach(async () => {
  // 先断开全部客户端再删目录：Windows 上仍持有句柄的 SQLite 文件会让 rmSync 抛 EPERM。
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('Prisma 最终收口（fresh 全量 deploy）', () => {
  it('全量真实迁移 deploy：表集合恰为 33 保留白名单（hardcode + DMMF 双向），12 张已剥离表缺席，外键检查为空', async () => {
    const root = makeRoot('fresh');
    const url = toFileUrl(join(root, 'workbench.sqlite'));
    deployMigrations(schemaFile, url);
    const client = makeClient(url);

    expect(PRESERVED_TABLES_33).toHaveLength(33);
    expect(REMOVED_TABLES_12).toHaveLength(12);

    // hardcode 白名单 == 库内实际表（排除 sqlite 内部表与 _prisma_migrations）。
    const actual = await tableNames(client);
    expect(actual).toEqual([...PRESERVED_TABLES_33].sort());

    // DMMF 双向：每个 model 都有表，且每个表都有 model（多一个/少一个都失败）。
    const dmmfTables = Prisma.dmmf.datamodel.models.map((model) => model.dbName ?? model.name).sort();
    expect(dmmfTables).toEqual(actual);

    // 12 张已剥离表必须不存在。
    expect(await existingTables(client, REMOVED_TABLES_12)).toEqual([]);
    // 外键完整性问题必须为零。
    expect(await foreignKeyViolations(client)).toEqual([]);

    // 全量 deploy 的迁移记录 == 迁移目录（dynamic，不硬编码数量）。
    const applied = await appliedMigrations(client);
    expect(applied.length).toBeGreaterThan(1);
    expect(applied).toEqual(migrationDirectories());
    expect(applied.at(-1)).toBe(CLEANUP_MIGRATION);
  }, 120_000);

  it('重复 deploy 幂等：_prisma_migrations 无重复行且计数 = 迁移目录数（dynamic）', async () => {
    const root = makeRoot('idempotent');
    const url = toFileUrl(join(root, 'workbench.sqlite'));
    deployMigrations(schemaFile, url);
    const client = makeClient(url);

    const expected = migrationDirectories();
    const first = await appliedMigrations(client);
    expect(first).toEqual(expected);

    // 第二次 deploy 到同一库：不得新增行、不得出现重复 migration_name。
    deployMigrations(schemaFile, url);
    const second = await appliedMigrations(client);
    expect(second).toEqual(first);
    expect(new Set(second).size).toBe(second.length);
    expect(second.length).toBe(expected.length);
  }, 120_000);
});

describe('Prisma 最终收口（前 28 migration 旧库 → 真实第 29 migration 升级）', () => {
  it('33 表逐列保真、12 表真实 DROP、外键为空、AI profile/models/device pointer 与 credentialRef 不变', async () => {
    // 旧库 = 真实前 28 个 migration（排除 20261009000000）的临时目录副本。
    const root = makeRoot('upgrade');
    const stageMigrations = join(root, 'migrations');
    const stageSchema = join(root, 'schema.prisma');
    const database = join(root, 'workbench.sqlite');
    const url = toFileUrl(database);
    mkdirSync(stageMigrations, { recursive: true });
    // migration_lock.toml 必须一并落位：Prisma 只认 <schema 目录>/migrations。
    writeFileSync(join(stageMigrations, 'migration_lock.toml'), 'provider = "sqlite"\n');
    for (const entry of readdirSync(migrationRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name >= CLEANUP_MIGRATION) continue;
      cpSync(join(migrationRoot, entry.name), join(stageMigrations, entry.name), { recursive: true });
    }
    writeFileSync(stageSchema, MINIMAL_SCHEMA);
    deployMigrations(stageSchema, url);

    const before = makeClient(url);
    // 前置事实：旧库仍带 12 张待删表；两域数据都是真实行。
    expect(await existingTables(before, REMOVED_TABLES_12)).toEqual([...REMOVED_TABLES_12].sort());
    const seeds = await seedPreservedData(before);
    await seedDoomedRows(before, seeds.user.id);
    const doomedCounts = await doomedRowCounts(before);
    for (const table of REMOVED_TABLES_12) {
      expect({ table, seeded: doomedCounts[table] > 0 }).toEqual({ table, seeded: true });
    }
    const beforeRows = await snapshotPreserved(before);
    await before.$disconnect();

    // 真实第 29 migration：复制仓库目录后重新 deploy（不以临时 DDL 模拟等价）。
    cpSync(join(migrationRoot, CLEANUP_MIGRATION), join(stageMigrations, CLEANUP_MIGRATION), { recursive: true });
    deployMigrations(stageSchema, url);

    const after = makeClient(url);
    // 真实第 29 migration 已应用且为链尾。
    const applied = await appliedMigrations(after);
    expect(applied).toEqual(migrationDirectories());
    expect(applied.at(-1)).toBe(CLEANUP_MIGRATION);

    // 33 表逐列保真：按 before 的列集合投影 after 行后必须完全相等；列集合本身也不得变化。
    const afterRows = await snapshotPreserved(after);
    for (const table of PRESERVED_TABLES_33) {
      const rows = afterRows[table];
      expect(rows.length).toBe(beforeRows[table].length);
      expect(Object.keys(rows[0] ?? {}).sort()).toEqual(Object.keys(beforeRows[table][0] ?? {}).sort());
      const projected = rows.map((row, index) =>
        Object.fromEntries(Object.keys(beforeRows[table][index]).map((column) => [column, row[column]])),
      );
      expect(projected).toEqual(beforeRows[table]);
    }

    // 12 表必须真实 DROP，且外键检查为空。
    expect(await existingTables(after, REMOVED_TABLES_12)).toEqual([]);
    expect(await foreignKeyViolations(after)).toEqual([]);

    // AI 共享面：33 白名单内表不受清理影响，device pointer 与 credentialRef 原样保留。
    const state = await after.aiProviderState.findUnique({ where: { id: 'device' } });
    expect(state?.defaultProfileId).toBe(seeds.profile.id);
    expect(state?.legacyCredentialsProfileId).toBeNull();
    const profile = await after.aiProviderProfile.findUnique({ where: { id: seeds.profile.id }, include: { models: true } });
    expect(profile?.credentialRef).toBe('vault://b6-profile');
    expect(profile?.normalizedName).toBe('b6-profile');
    expect(profile?.defaultModel).toBe('b6-model');
    expect(profile?.models.map((model) => model.modelId)).toEqual(['b6-model']);

    // 书见核心关系逐条复读：书-版本-来源-章节-Evidence-知识点-问答-作答-复习-掌握-训练池-导入-笔记。
    const book = await after.book.findUnique({
      where: { id: seeds.book.id },
      include: { editions: { include: { sources: { include: { evidence: true } } } } },
    });
    expect(book?.metadata).toBe(JSON.stringify({ source: 'b6', tags: ['收口'] }));
    expect(book?.categoryId).toBe('other');
    expect(book?.displayTitle).toBe('收口验证书（显示）');
    expect(book?.editions[0].sources[0].evidence[0].content).toBe('收口验证正文');
    expect((await after.knowledgePoint.findUnique({ where: { id: seeds.knowledgePoint.id } }))?.bookId).toBe(seeds.book.id);
    const session = await after.learningSession.findUnique({ where: { id: seeds.session.id }, include: { book: true, questions: true } });
    expect(session?.bookId).toBe(seeds.book.id);
    expect(session?.book.title).toBe('收口验证书');
    expect(session?.questions.map((item) => item.id)).toEqual([seeds.question.id]);
    expect((await after.objectiveAnswerAttempt.findUnique({ where: { id: seeds.attempt.id } }))?.questionId).toBe(seeds.question.id);
    expect((await after.learningGradingRecord.findUnique({ where: { id: seeds.grading.id } }))?.questionId).toBe(seeds.question.id);
    const reviewItem = await after.reviewItem.findUnique({ where: { id: seeds.reviewItem.id } });
    expect(reviewItem?.originalQuestionId).toBe(seeds.question.id);
    expect(reviewItem?.poolQuestionId).toBe(seeds.poolQuestion.id);
    expect(reviewItem?.poolId).toBe(seeds.pool.id);
    expect((await after.learningAnswerRecord.findUnique({ where: { id: seeds.answerRecord.id } }))?.reviewItemId).toBe(seeds.reviewItem.id);
    expect((await after.knowledgeMastery.findUnique({ where: { id: seeds.mastery.id } }))?.knowledgePointId).toBe(seeds.knowledgePoint.id);
    expect((await after.learningDay.findUnique({ where: { id: seeds.learningDay.id } }))?.localDate).toBe('2026-10-01');
    expect((await after.learningPath.findUnique({ where: { id: seeds.learningPath.id } }))?.bookId).toBe(seeds.book.id);
    expect((await after.dailyInspiration.findUnique({ where: { id: seeds.inspiration.id } }))?.evidenceId).toBe(seeds.evidence.id);
    expect((await after.monthlyReport.findUnique({ where: { id: seeds.monthlyReport.id } }))?.sourceSignature).toBe('b6-signature');
    expect((await after.legacyReadingNote.findUnique({ where: { id: seeds.legacyNote.id } }))?.legacyBookId).toBe(seeds.legacyBook.id);
    expect((await after.legacyQuote.findUnique({ where: { id: seeds.legacyQuote.id } }))?.legacyBookId).toBe(seeds.legacyBook.id);
    expect((await after.bookTrainingPool.findUnique({ where: { id: seeds.pool.id }, include: { questions: true } }))?.questions.map((item) => item.id)).toEqual([seeds.poolQuestion.id]);
    expect((await after.trainingRun.findUnique({ where: { id: seeds.trainingRun.id } }))?.questionIdsJson).toBe(JSON.stringify([seeds.poolQuestion.id]));
    expect((await after.poolGradingRecord.findUnique({ where: { id: seeds.poolGrading.id } }))?.poolQuestionId).toBe(seeds.poolQuestion.id);
    expect((await after.poolAnswerRecord.findUnique({ where: { id: seeds.poolAnswer.id } }))?.reviewItemId).toBe(seeds.reviewItem.id);
    expect((await after.bookImport.findUnique({ where: { id: seeds.bookImport.id } }))?.bookId).toBe(seeds.book.id);
    expect(await after.user.count()).toBe(1);
  }, 180_000);
});
