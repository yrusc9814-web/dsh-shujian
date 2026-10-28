import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { upsertLearningConfig, getLearningConfig } from '../backend/src/modules/learning/service.js';
import { buildApp } from '../backend/src/app.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { BookImportService } from '../backend/src/modules/book-import/service.js';
import { createImportStorage } from '../backend/src/modules/book-import/storage.js';

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const migrationRoot = join(process.cwd(), 'prisma', 'migrations');

const deployMigrations = (schemaPath: string, url: string) => {
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy', '--schema', schemaPath], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
};
const roots: string[] = [];
const clients: PrismaClient[] = [];
const makeDatabase = () => {
  const root = join(tmpdir(), `sheep-workbench-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'workbench.sqlite');
  const url = `file:${database.replaceAll('\\', '/')}`;
  deployMigrations(join(process.cwd(), 'prisma', 'schema.prisma'), url);
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  return { root, database, client };
};

afterEach(async () => {
  // 先断开全部客户端再删目录：Windows 上仍持有句柄的 SQLite 文件会让 rmSync 抛 EPERM。
  for (const client of clients.splice(0)) await client.$disconnect().catch(() => undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('real SQLite database gate', () => {
  it('creates, reads, and updates a learning configuration', async () => {
    const db = makeDatabase();
    try {
      const created = await upsertLearningConfig(db.client, {
        userName: '本地用户',
        profile: { goals: ['阅读'], level: 'beginner', timezone: 'Asia/Shanghai', weeklyMinutes: 120 },
        preferences: { language: 'zh-CN', reminderEnabled: true, reminderTime: '20:00', contentTypes: ['books'] },
      });
      expect(created.profile.goals).toEqual(['阅读']);
      const read = await getLearningConfig(db.client, '本地用户');
      expect(read?.preferences.reminderTime).toBe('20:00');
      const updated = await upsertLearningConfig(db.client, {
        userName: '本地用户',
        profile: { goals: ['阅读', '复盘'], level: 'intermediate', timezone: 'Asia/Shanghai', weeklyMinutes: 240 },
        preferences: { language: 'zh-CN', reminderEnabled: false, reminderTime: null, contentTypes: ['daily_plans'] },
      });
      expect(updated.profile.weeklyMinutes).toBe(240);
      expect((await db.client.user.count())).toBe(1);
    } finally {
      await db.client.$disconnect();
    }
  });

  it('rolls back the whole transaction when a later write fails', async () => {
    const db = makeDatabase();
    try {
      await expect(db.client.$transaction(async (tx) => {
        const user = await tx.user.create({ data: { externalKey: 'rollback-user', displayName: '回滚用户' } });
        await tx.learningProfile.create({ data: { userId: user.id, goals: JSON.stringify(['x']) } });
        await tx.learningPreferences.create({ data: { userId: user.id, language: 'zh-CN', contentTypes: JSON.stringify([]) } });
        throw new Error('forced transaction failure');
      })).rejects.toThrow('forced transaction failure');
      expect(await db.client.user.count()).toBe(0);
      expect(await db.client.learningProfile.count()).toBe(0);
      expect(await db.client.learningPreferences.count()).toBe(0);
    } finally {
      await db.client.$disconnect();
    }
  });

  it('enforces daily practice foreign keys and same-day cache uniqueness', async () => {
    const db = makeDatabase();
    try {
      const user = await db.client.user.create({ data: { externalKey: 'daily-practice-user', displayName: '每日练习用户' } });
      const book = await db.client.book.create({ data: { title: '练习书', normalizedTitle: '练习书', authors: '[]' } });
      const edition = await db.client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN' } });
      const source = await db.client.bookSource.create({ data: { editionId: edition.id, type: 'full_text', url: 'https://fixture.test/practice', provider: 'fixture', licenseStatus: 'public_domain', accessStatus: 'available', grade: 'A' } });
      const chapter = await db.client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章' } });
      const evidence = await db.client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: '本地测试正文', contentHash: 'fixture-hash', provenance: 'fixture', allowedForLearning: true, characterCount: 6 } });
      const session = await db.client.learningSession.create({ data: { userId: user.id, bookId: book.id, localDate: '2026-07-30', timezone: 'Asia/Shanghai', topic: '第一章复习', questionCount: 10 } });
      const question = await db.client.learningQuestion.create({ data: { sessionId: session.id, bookId: book.id, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: evidence.contentHash!, sourceGrade: 'A', sequence: 1, type: 'multiple_choice', category: 'comprehension', prompt: '测试问题', referenceAnswer: 'A', explanation: '测试解释', scoringRule: 'exact_match', difficulty: 'easy' } });
      await expect(db.client.objectiveAnswerAttempt.create({ data: { userId: user.id, questionId: question.id, answer: 'B', isCorrect: false } })).resolves.toBeDefined();
      await expect(db.client.learningGradingRecord.create({ data: { userId: user.id, questionId: question.id, answer: 'B', score: 0, isCorrect: false, status: 'graded', rationale: '客观题答案不匹配。', referenceAnswerSnapshot: 'A', rubricSnapshot: '固定量表', evidenceIdSnapshot: evidence.id, evidenceHashSnapshot: evidence.contentHash!, promptVersion: 'objective-v1' } })).resolves.toBeDefined();
      await expect(db.client.learningGradingRecord.create({ data: { userId: user.id, questionId: question.id, answer: 'A', score: 10, isCorrect: true, status: 'graded', rationale: '重复记录', referenceAnswerSnapshot: 'A', rubricSnapshot: '固定量表', evidenceIdSnapshot: evidence.id, evidenceHashSnapshot: evidence.contentHash!, promptVersion: 'objective-v1' } })).rejects.toThrow();
      await expect(db.client.learningGradingRecord.create({ data: { userId: user.id, questionId: question.id, answer: 'A', score: 11, isCorrect: true, status: 'graded', rationale: '越界分数', referenceAnswerSnapshot: 'A', rubricSnapshot: '固定量表', evidenceIdSnapshot: evidence.id, evidenceHashSnapshot: evidence.contentHash!, promptVersion: 'objective-v1' } })).rejects.toThrow();
      await expect(db.client.learningSession.create({ data: { userId: user.id, bookId: book.id, localDate: '2026-07-30', timezone: 'Asia/Shanghai', topic: '重复', questionCount: 10 } })).rejects.toThrow();
      await expect(db.client.learningQuestion.create({ data: { sessionId: session.id, bookId: book.id, chapterId: chapter.id, evidenceId: randomUUID(), evidenceHash: 'missing', sourceGrade: 'A', sequence: 2, type: 'multiple_choice', category: 'comprehension', prompt: '无效问题', referenceAnswer: 'A', explanation: '无效解释', scoringRule: 'exact_match', difficulty: 'easy' } })).rejects.toThrow();
    } finally {
      await db.client.$disconnect();
    }
  });

  it('upgrades an old migration database without changing existing records', async () => {
    // 旧库锚点取「书见显示字段之前的最后一个迁移」：真实旧前缀，其后仍有显示字段与 AI 共享
    // profile 等迁移待部署。契约：停在旧迁移的真实库升级到全部迁移后，既有记录与关系必须
    // 原样保留，且后续迁移确实生效。历史迁移链的既有缺陷见 docs/van-62-b2-water.md。
    const anchorMigration = '20260824101000_align_training_active_unique_scope';
    const root = join(tmpdir(), `sheep-workbench-upgrade-${randomUUID()}`);
    const migrationCopy = join(root, 'migrations');
    const schemaCopy = join(root, 'schema.prisma');
    const database = join(root, 'upgrade.sqlite');
    const url = `file:${database.replaceAll('\\', '/')}`;
    mkdirSync(migrationCopy, { recursive: true });
    for (const entry of readdirSync(migrationRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name > anchorMigration) continue;
        cpSync(join(migrationRoot, entry.name), join(migrationCopy, entry.name), { recursive: true });
      } else {
        // migration_lock.toml 必须一并复制：Prisma 只认 <schema 目录>/migrations。
        cpSync(join(migrationRoot, entry.name), join(migrationCopy, entry.name));
      }
    }
    cpSync(join(process.cwd(), 'prisma', 'schema.prisma'), schemaCopy);
    roots.push(root);

    deployMigrations(schemaCopy, url);
    const before = new PrismaClient({ datasources: { db: { url } } });
    clients.push(before);

    // 旧库种子：锚点表结构可写的真实书见数据。
    const user = await before.user.create({ data: {
      externalKey: 'upgrade-user',
      displayName: '升级用户',
      learningProfile: { create: { goals: JSON.stringify(['旧数据']), timezone: 'Asia/Shanghai', weeklyMinutes: 120 } },
      learningPreferences: { create: { language: 'zh-CN', reminderEnabled: true, reminderTime: '20:00', contentTypes: JSON.stringify(['books']) } },
    } });
    // books 必须按旧表结构写入：当前 Prisma Client 会带出锚点之后才新增的
    // category_id / display_title 列。
    const bookId = randomUUID();
    await before.$executeRawUnsafe(
      'INSERT INTO books (id, user_id, title, normalized_title, authors, language, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      bookId, user.id, '升级书', '升级书', JSON.stringify(['旧作者']), 'zh-CN', JSON.stringify({ source: 'anchor', tags: ['旧标签'] }),
    );
    const edition = await before.bookEdition.create({ data: { bookId, language: 'zh-CN', publisher: '旧出版社', format: 'TXT' } });
    const source = await before.bookSource.create({ data: { editionId: edition.id, type: 'local', url: 'https://local.invalid/upgrade', provider: 'local', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified' } });
    const chapter = await before.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full', orderIndex: 0 } });
    const evidence = await before.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content: '升级前正文内容', contentHash: 'upgrade-hash', provenance: '本地导入', allowedForLearning: true, characterCount: 7 } });
    const knowledgePoint = await before.knowledgePoint.create({ data: { bookId, evidenceId: evidence.id, title: '升级前知识点', content: '升级前知识点内容' } });
    const session = await before.learningSession.create({ data: { userId: user.id, bookId, localDate: '2026-08-24', timezone: 'Asia/Shanghai', topic: '升级前记录', questionCount: 5 } });
    const question = await before.learningQuestion.create({ data: { sessionId: session.id, bookId, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'upgrade-hash', sourceGrade: 'C', sequence: 1, type: 'multiple_choice', category: 'comprehension', prompt: '升级前问题', referenceAnswer: 'A', explanation: '升级前解释', scoringRule: 'exact_match', difficulty: 'easy', knowledgePointId: knowledgePoint.id } });
    const attempt = await before.objectiveAnswerAttempt.create({ data: { userId: user.id, questionId: question.id, answer: 'B', isCorrect: false } });
    const grading = await before.learningGradingRecord.create({ data: { userId: user.id, questionId: question.id, answer: 'B', score: 0, isCorrect: false, status: 'graded', rationale: '客观题答案不匹配。', referenceAnswerSnapshot: 'A', rubricSnapshot: '固定量表', evidenceIdSnapshot: evidence.id, evidenceHashSnapshot: 'upgrade-hash', promptVersion: 'objective-v1' } });
    const answerRecord = await before.learningAnswerRecord.create({ data: { userId: user.id, questionId: question.id, sessionId: session.id, bookId, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'upgrade-hash', localDate: '2026-08-24', timezone: 'Asia/Shanghai', questionType: 'multiple_choice', source: 'practice', answer: 'B', score: 0, isCorrect: false, status: 'graded' } });
    const reviewItem = await before.reviewItem.create({ data: { userId: user.id, originalQuestionId: question.id, originalQuestionKey: 'upgrade-question-key', questionSnapshot: JSON.stringify({ prompt: '升级前问题' }), questionType: 'multiple_choice', referenceAnswer: 'A', sessionId: session.id, bookId, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'upgrade-hash', evidenceSnapshot: JSON.stringify({ content: '升级前正文内容' }), firstWrongAt: new Date('2026-08-24T01:00:00.000Z'), nextReviewDate: '2026-08-25' } });
    const mastery = await before.knowledgeMastery.create({ data: { userId: user.id, knowledgePointId: knowledgePoint.id, bookId, chapterId: chapter.id, evidenceId: evidence.id } });
    const learningDay = await before.learningDay.create({ data: { userId: user.id, localDate: '2026-08-24', timezone: 'Asia/Shanghai', practiceCount: 1, answerCount: 1 } });
    const learningPath = await before.learningPath.create({ data: { userId: user.id, bookId, chapterIds: JSON.stringify([chapter.id]), currentChapterId: chapter.id } });
    const pool = await before.bookTrainingPool.create({ data: { userId: user.id, bookId, status: 'ready', targetCount: 30, readyCount: 1 } });
    const poolQuestion = await before.poolQuestion.create({ data: { poolId: pool.id, bookId, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'upgrade-hash', sequence: 1, type: 'multiple_choice', category: 'comprehension', prompt: '升级前训练池问题', referenceAnswer: 'A', explanation: '升级前训练池解释', scoringRule: 'exact_match', difficulty: 'easy' } });
    const legacyBook = await before.legacyBook.create({ data: { userId: user.id, legacyId: 'legacy-upgrade-book', title: '升级前旧书架书', author: '旧作者', totalPages: 200, readPages: 50, status: 'reading' } });
    const legacyNote = await before.legacyReadingNote.create({ data: { userId: user.id, legacyId: 'legacy-upgrade-note', legacyBookId: legacyBook.id, title: '升级前笔记', chapter: '第一章', content: '升级前笔记内容', thought: '升级前想法', tags: JSON.stringify(['旧标签']) } });
    const legacyQuote = await before.legacyQuote.create({ data: { userId: user.id, legacyId: 'legacy-upgrade-quote', legacyBookId: legacyBook.id, text: '升级前摘录', chapter: '第一章', page: '12', feeling: '触动' } });
    const monthlyReport = await before.monthlyReport.create({ data: { userId: user.id, month: '2026-08', sourceSignature: 'upgrade-signature', analysisStatus: 'not_generated' } });
    const inspirationDay = await before.dailyInspirationDay.create({ data: { userId: user.id, localDate: '2026-08-24', timezone: 'Asia/Shanghai' } });
    const inspiration = await before.dailyInspiration.create({ data: { dayId: inspirationDay.id, revision: 1, userId: user.id, bookId, editionId: edition.id, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: 'upgrade-hash', sourceLanguage: 'zh-CN', originalText: '升级前原文', insight: '升级前洞察' } });
    const bookImport = await before.bookImport.create({ data: { userId: user.id, originalFileName: '升级前导入.txt', fileType: 'txt', fileSize: 128, fileHash: 'upgrade-file-hash', internalFilePath: 'upgrade.txt', status: 'completed', bookId, editionId: edition.id, sourceId: source.id } });

    // before 全列快照：SELECT * 逐表导出（ORDER BY 1 对无 id 列的 profile/preferences 同样有效）。
    const upgradeTables = ['users', 'learning_profiles', 'learning_preferences', 'books', 'book_editions', 'book_sources', 'book_chapters', 'book_evidence_chunks', 'knowledge_points', 'learning_sessions', 'learning_questions', 'objective_answer_attempts', 'learning_grading_records', 'learning_answer_records', 'review_items', 'knowledge_mastery', 'learning_days', 'learning_paths', 'book_training_pools', 'pool_questions', 'legacy_books', 'legacy_reading_notes', 'legacy_quotes', 'monthly_reports', 'daily_inspiration_days', 'daily_inspirations', 'book_imports'];
    const snapshot = async (client: PrismaClient) => {
      const rows: Record<string, Array<Record<string, unknown>>> = {};
      for (const table of upgradeTables) {
        rows[table] = await client.$queryRawUnsafe('SELECT * FROM "' + table + '" ORDER BY 1') as Array<Record<string, unknown>>;
        // 空表上的"保真"是假通过：每个受检表都必须真的有种子行。
        expect({ table, rows: rows[table].length }).toEqual({ table, rows: 1 });
      }
      // BigInt 统一成字符串，保证序列化后可比对。
      return JSON.parse(JSON.stringify(rows, (_key, value) => (typeof value === 'bigint' ? 'bigint:' + value.toString() : value))) as Record<string, Array<Record<string, unknown>>>;
    };
    const beforeRows = await snapshot(before);

    // 锚点状态：显示字段与 AI 共享 profile 表尚未存在，训练池表已存在。
    const booksColumnsBefore = (await before.$queryRawUnsafe('PRAGMA table_info("books")') as Array<{ name: string }>).map((column) => column.name);
    expect(booksColumnsBefore).toContain('metadata');
    expect(booksColumnsBefore).not.toContain('category_id');
    expect(booksColumnsBefore).not.toContain('display_title');
    const tablesBefore = await before.$queryRawUnsafe("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('book_training_pools', 'ai_provider_profiles', 'ai_provider_state') ORDER BY name") as Array<{ name: string }>;
    expect(tablesBefore.map((item) => item.name)).toEqual(['book_training_pools']);
    await before.$disconnect();

    // 应用全量现有迁移（含显示字段与 AI 共享 profile 迁移）。
    deployMigrations(join(process.cwd(), 'prisma', 'schema.prisma'), url);
    const after = new PrismaClient({ datasources: { db: { url } } });
    clients.push(after);

    // 既有记录逐表逐列保真：按 before 的列集合投影 after 行后必须完全相等
    // （不排除任何既有列，包括 books.metadata、knowledge_points.book_id 等历史敏感字段）。
    const afterRows = await snapshot(after);
    for (const table of upgradeTables) {
      const rows = afterRows[table];
      expect(rows.length).toBe(beforeRows[table].length);
      const projected = rows.map((row, index) => Object.fromEntries(Object.keys(beforeRows[table][index]).map((column) => [column, row[column]])));
      expect(projected).toEqual(beforeRows[table]);
    }

    // 后续迁移确实生效：显示字段以默认值补齐，AI 共享 profile 表建立且可用。
    const upgradedBook = await after.book.findUnique({ where: { id: bookId } });
    expect(upgradedBook?.metadata).toBe(JSON.stringify({ source: 'anchor', tags: ['旧标签'] }));
    expect(upgradedBook?.categoryId).toBe('other');
    expect(upgradedBook?.displayTitle).toBeNull();
    const tablesAfter = await after.$queryRawUnsafe("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ai_provider_profiles', 'ai_provider_models', 'ai_provider_state') ORDER BY name") as Array<{ name: string }>;
    expect(tablesAfter.map((item) => item.name)).toEqual(['ai_provider_models', 'ai_provider_profiles', 'ai_provider_state']);
    // 该迁移自带幂等 device 状态行（default_profile_id 初始为 null）：升级后应已就位，且可正常写入。
    expect((await after.aiProviderState.findUnique({ where: { id: 'device' } }))?.defaultProfileId).toBeNull();
    const profile = await after.aiProviderProfile.create({ data: { name: '升级后服务', normalizedName: '升级后服务', apiUrl: 'https://upgrade.test/v1', apiType: 'openai-compatible', credentialRef: 'p-upgrade' } });
    await after.aiProviderState.update({ where: { id: 'device' }, data: { defaultProfileId: profile.id } });
    expect((await after.aiProviderState.findUnique({ where: { id: 'device' } }))?.defaultProfileId).toBe(profile.id);

    // 关系未变：书见核心链路（书-版本-来源-章节-Evidence-知识点-问答-作答-复习-掌握-训练池-笔记）逐条复读。
    const sessionAfter = await after.learningSession.findUnique({ where: { id: session.id }, include: { book: true, questions: true } });
    expect(sessionAfter?.bookId).toBe(bookId);
    expect(sessionAfter?.book.title).toBe('升级书');
    expect(sessionAfter?.questions.map((item) => item.id)).toEqual([question.id]);
    expect((await after.knowledgePoint.findUnique({ where: { id: knowledgePoint.id } }))?.bookId).toBe(bookId);
    expect((await after.knowledgeMastery.findUnique({ where: { id: mastery.id } }))?.knowledgePointId).toBe(knowledgePoint.id);
    expect((await after.learningQuestion.findUnique({ where: { id: question.id } }))?.knowledgePointId).toBe(knowledgePoint.id);
    expect((await after.objectiveAnswerAttempt.findUnique({ where: { id: attempt.id } }))?.questionId).toBe(question.id);
    expect((await after.learningGradingRecord.findUnique({ where: { id: grading.id } }))?.questionId).toBe(question.id);
    expect((await after.learningAnswerRecord.findUnique({ where: { id: answerRecord.id } }))?.reviewItemId).toBeNull();
    expect((await after.reviewItem.findUnique({ where: { id: reviewItem.id } }))?.originalQuestionId).toBe(question.id);
    expect((await after.bookTrainingPool.findUnique({ where: { id: pool.id }, include: { questions: true } }))?.questions.map((item) => item.id)).toEqual([poolQuestion.id]);
    expect((await after.legacyReadingNote.findUnique({ where: { id: legacyNote.id } }))?.legacyBookId).toBe(legacyBook.id);
    expect((await after.legacyQuote.findUnique({ where: { id: legacyQuote.id } }))?.legacyBookId).toBe(legacyBook.id);
    expect((await after.dailyInspiration.findUnique({ where: { id: inspiration.id } }))?.evidenceId).toBe(evidence.id);
    expect((await after.learningDay.findUnique({ where: { id: learningDay.id } }))?.localDate).toBe('2026-08-24');
    expect((await after.learningPath.findUnique({ where: { id: learningPath.id } }))?.bookId).toBe(bookId);
    expect((await after.monthlyReport.findUnique({ where: { id: monthlyReport.id } }))?.sourceSignature).toBe('upgrade-signature');
    expect((await after.bookImport.findUnique({ where: { id: bookImport.id } }))?.bookId).toBe(bookId);
    expect((await after.book.findUnique({ where: { id: bookId }, include: { editions: { include: { sources: { include: { evidence: true } } } } } }))?.editions[0].sources[0].evidence[0].content).toBe('升级前正文内容');
    await after.$disconnect();
  });

  it('keeps the removed water API unreachable while booksee routes stay live', async () => {
    // water 运行时（routes/service/schema/schedule）已删除且 app.ts 不再注册：原 water 路由面
    // 全部 404，书见保留面（health / 身份探测 / 书籍 Evidence）仍可用。凭据与导入目录注入临时路径。
    const db = makeDatabase();
    // bookImportRoutes 会无条件调用 service.startPeriodicRecovery()（30s interval + 立即发起
    // fire-and-forget 的 DB 恢复查询），app.close() 并不停止它。本用例不测导入 worker，因此注入
    // 一个周期恢复不启动的实例，避免测试结束后仍有定时器/查询残留。
    const importService = new BookImportService(db.client, { storage: createImportStorage(join(db.root, 'imports')) });
    vi.spyOn(importService, 'startPeriodicRecovery').mockImplementation(() => undefined);
    const app = buildApp({
      prismaClient: db.client,
      credentialStore: new CredentialStore(join(db.root, 'ai-config.json')),
      importStorageDir: join(db.root, 'imports'),
      importService,
    });
    try {
      const removedWaterRoutes: Array<[string, string]> = [
        ['GET', '/water/settings?userName=注销验证'],
        ['PUT', '/water/settings'],
        ['GET', '/water/today?userName=注销验证'],
        ['POST', '/water/today/materialize'],
        ['POST', '/water/today/pause'],
        ['POST', '/water/today/resume'],
        ['POST', '/water/records'],
        ['PUT', '/water/records/00000000-0000-4000-8000-000000000000'],
        ['DELETE', '/water/records/00000000-0000-4000-8000-000000000000?userName=注销验证'],
        ['POST', '/water/reminders/00000000-0000-4000-8000-000000000000/complete'],
        ['POST', '/water/reminders/00000000-0000-4000-8000-000000000000/snooze'],
        ['POST', '/water/reminders/00000000-0000-4000-8000-000000000000/skip'],
        ['GET', '/water/day-overrides?userName=注销验证&from=2026-08-01&to=2026-08-31'],
        ['PUT', '/water/day-overrides/2026-08-24'],
        ['DELETE', '/water/day-overrides/2026-08-24?userName=注销验证'],
        ['GET', '/water/monthly-report?userName=注销验证&month=2026-08'],
      ];
      for (const [method, url] of removedWaterRoutes) {
        const response = method === 'GET' || method === 'DELETE'
          ? await app.inject({ method, url })
          : await app.inject({ method, url, payload: { userName: '注销验证' } });
        expect({ method, url, statusCode: response.statusCode }).toEqual({ method, url, statusCode: 404 });
      }

      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json().database.schema.status).toBe('ok');
      const identity = await app.inject({ method: 'GET', url: '/users/identity-probe' });
      expect(identity.statusCode).toBe(200);
      expect(Array.isArray(identity.json().localUsers)).toBe(true);
      const book = await db.client.book.create({ data: { title: '注销验证书', normalizedTitle: '注销验证书', authors: '[]', language: 'zh-CN' } });
      const evidence = await app.inject({ method: 'GET', url: '/books/' + book.id + '/evidence' });
      expect(evidence.statusCode).toBe(200);
      expect(evidence.json().items).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('restores a real SQLite file backup', async () => {
    const db = makeDatabase();
    const restored = join(db.root, 'restored.sqlite');
    try {
      await upsertLearningConfig(db.client, {
        userName: '备份用户',
        profile: { goals: ['备份'], level: 'advanced', timezone: 'Asia/Shanghai', weeklyMinutes: 60 },
        preferences: { language: 'zh-CN', reminderEnabled: false, reminderTime: null, contentTypes: [] },
      });
      await db.client.$disconnect();
      cpSync(db.database, restored);
      expect(existsSync(restored)).toBe(true);
      const restoredClient = new PrismaClient({ datasources: { db: { url: `file:${restored.replaceAll('\\', '/')}` } } });
      expect((await getLearningConfig(restoredClient, '备份用户'))?.profile.goals).toEqual(['备份']);
      await restoredClient.$disconnect();
    } catch (error) {
      await db.client.$disconnect();
      throw error;
    }
  });

});
