import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../backend/src/app.js';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { StandaloneTrainingPoolService as TrainingPoolService } from '../backend/src/modules/learning/standalone-training-pool.js';
import * as aiClient from '../backend/src/modules/learning/ai-http-client.js';
import type { LearningAiGrader } from '../backend/src/modules/learning/service.js';

/**
 * Phase D-2 训练池 / 训练运行 API 测试。
 *
 * 覆盖：
 * 1) 导入完成 → 自动入队池任务 + 自动生成书籍简介（mock AI）；无 AI 配置 → 池 failed 但导入 completed；
 * 2) 池生成 → readyCount 递增 → ready；崩溃恢复（claim 过期续跑）；
 * 3) 训练运行全生命周期：start → answer（客观+主观）→ next → skip → GET 恢复 → summary；
 *    答错 → ReviewItem 入队；mastery 更新；/learning/history 含池作答；
 * 4) answer / currentQuestion 响应不泄漏 referenceAnswer；regenerate 幂等。
 */

const roots: string[] = [];
const clients: PrismaClient[] = [];

const ai = { url: 'https://unused.fixture.test/v1/chat/completions', model: 'fixture', apiKey: 'not-stored' };
const quote = '当对方开始沉默或暴力应对时，你需要营造安全感';
const filler = '这是用于验证出题引文是否命中原文证据的本地填充文本。';

const content = quote + '，安全感的建立需要两个条件：共同目的和相互尊重。' + filler.repeat(12);

/** mock AI：按 prompt 内容分发 简介 / 训练单元 / 情景题 / 主观题 / 评分 响应 */
function installAiMock() {
  let scenarioIndex = 0;
  const dispatcher = async (prompt: string) => {
    if (prompt.includes('书籍导读助手')) {
      return { displayTitle: '关键对话', categoryId: 'communication', intro: '这是一本关于关键对话与沟通的实用书籍，教你识别并处理高风险对话。', tags: ['沟通', '对话', '关键对话'], audience: '希望提升沟通能力的职场人士与管理者', coreSkills: ['营造安全感', '陈述事实', '共同目的'] };
    }
    if (prompt.includes('提取可训练的知识点')) {
      return { units: [{ title: '营造安全感', principle: '在对话陷入僵局时，优先营造安全感', trigger: '对方开始沉默、暴力应对或进入防御状态', signals: ['对方不说话', '对方语气激烈', '对方回避眼神接触'], wrongPatterns: ['继续说服', '提高音量', '指责对方'], recommendedAction: '暂停对话，重建共同目的和相互尊重', reasoning: '只有在安全的环境下，人们才愿意开放交流', boundaries: '如果对方有人身安全风险，应优先保护自己', difficulty: 2, sourceQuotes: [quote] }] };
    }
    if (prompt.includes('生成场景化训练问题')) {
      const questions = [];
      for (let index = 0; index < 2; index += 1) {
        scenarioIndex += 1;
        questions.push({
          type: 'best_action',
          scenario: `场景 ${scenarioIndex}：你正在与同事讨论一个项目方案，对方突然沉默并双臂交叉抱在胸前，语气开始变得冷淡，会议室气氛紧张。`,
          question: `情景 ${scenarioIndex}：这时你应该首先做什么？`,
          options: ['继续阐述你的方案，证明自己是对的', '暂停讨论，重建安全感', '提高音量强调你的重点', '指出对方的防御姿态'],
          correctAnswerIndex: 1,
          explanation: `对方已进入防御状态，应优先重建安全感。依据原文“${quote}”。`,
          commonMistake: '很多人会继续说服，但这会让对方更加防御。',
          sourceQuotes: [quote],
        });
      }
      return { questions };
    }
    if (prompt.includes('书本证据实操主观题出题器')) {
      return { prompt: '请结合一次你亲身经历的高风险对话，说明如何识别安全感缺失，并写出你的具体处理步骤。', referenceAnswer: '识别对方沉默或防御等信号后，暂停对话，先重建共同目的与相互尊重。', explanation: `识别信号并营造安全感是关键。依据原文“${quote}”。`, evidenceQuote: quote };
    }
    throw new Error('unexpected AI prompt: ' + prompt.slice(0, 80));
  };
  const spy = vi.spyOn(aiClient, 'callAi');
  spy.mockImplementation(async (request: any) => {
    const result = await dispatcher(String(request.prompt));
    return { content: '```json\n' + JSON.stringify(result) + '\n```', protocol: 'chat-completions' };
  });
  return spy;
}

const mockGrader: LearningAiGrader = async ({ answer, evidence }) => ({
  status: 'graded',
  score: String(answer).includes('错误') ? 3 : 8,
  rationale: '作答内容已结合原文依据，但需要更完整地体现共同目的与相互尊重。',
  evidenceId: evidence.id,
  dimensionScores: {},
});

async function fixture(options: { targetCount?: number; withAi?: boolean; grader?: LearningAiGrader } = {}) {
  const root = join(tmpdir(), `sheep-training-pool-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'pool.sqlite');
  const url = 'file:' + database.replaceAll('\\', '/');
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const credentials = new CredentialStore(join(root, 'ai-config.json'));
  if (options.withAi !== false) {
    await credentials.save({ enabled: true, apiUrl: ai.url, model: ai.model, apiKey: 'fixture-key' });
    await credentials.rememberLearningAi(ai.url, ai.model);
  }
  const trainingPool = new TrainingPoolService(client, credentials, { targetCount: options.targetCount ?? 4 });
  const app = buildApp({ prismaClient: client, credentialStore: credentials, trainingPoolService: trainingPool, learningAiGrader: options.grader ?? mockGrader });
  const book = await client.book.create({ data: { title: '训练池测试书', normalizedTitle: '训练池测试书', authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'local', url: 'https://fixture.test/pool', provider: 'fixture', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified', metadata: '{}' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  const evidence = await client.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', content, contentHash: 'f'.repeat(64), provenance: 'fixture-only acquired text', allowedForLearning: true, isActive: true, characterCount: Array.from(content).length } });
  return { app, client, book, chapter, evidence, credentials, trainingPool };
}

async function waitForPool(client: PrismaClient, poolId: string, statuses: string[]) {
  for (let index = 0; index < 250; index += 1) {
    const pool = await client.bookTrainingPool.findUnique({ where: { id: poolId } });
    if (pool && statuses.includes(pool.status)) return pool;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const pool = await client.bookTrainingPool.findUnique({ where: { id: poolId } });
  throw new Error(`pool ${poolId} did not settle: ${pool?.status ?? 'missing'} / lastError=${pool?.lastError ?? 'none'}`);
}

function multipart(name: string, body: Buffer) {
  const boundary = `----training-pool-${randomUUID()}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`), body, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function waitForImport(app: any, id: string, userName = '导入测试用户') {
  for (let index = 0; index < 150; index += 1) {
    const response = await app.inject({ method: 'GET', url: `/books/imports/${id}?userName=${encodeURIComponent(userName)}` });
    const item = response.json();
    if (['completed', 'duplicate', 'failed'].includes(item.status)) return item;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('import did not settle');
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* SQLite release can lag on Windows. */ } }
});

describe('训练池 API', () => {
  it('导入完成 → 自动入队池任务并生成书籍简介（mock AI）；无 AI 配置 → 池 failed 但导入 completed', async () => {
    installAiMock();
    const { app, client } = await fixture();
    const prose = Array.from({ length: 45 }, (_, index) => `这是第 ${index + 1} 段用于本地导入验证的正文内容，具有足够长度以建立安全学习证据并验证训练池自动入队。`).join('\n\n');
    const body = Buffer.from(`书名：简介书\n作者：测试作者\n\n第一章\n\n${quote}，安全感的建立需要两个条件：共同目的和相互尊重。${filler.repeat(30)}\n\n${prose}`, 'utf8');
    const created = await app.inject({ method: 'POST', url: '/books/import?userName=导入测试用户', ...multipart('简介书.txt', body) });
    expect(created.statusCode).toBe(202);
    const item = await waitForImport(app, created.json().items[0].id);
    expect(item.status).toBe('completed');
    // 池任务自动入队（后台钩子异步执行，轮询等待）
    let pool = null;
    for (let index = 0; index < 150; index += 1) {
      pool = await client.bookTrainingPool.findFirst({ where: { bookId: item.book.id } });
      if (pool) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(pool).toBeTruthy();
    // 书籍简介自动生成
    let book = await client.book.findUniqueOrThrow({ where: { id: item.book.id } });
    for (let index = 0; index < 100; index += 1) {
      book = await client.book.findUniqueOrThrow({ where: { id: item.book.id } });
      const metadata = JSON.parse(book.metadata ?? '{}');
      if (metadata.intro) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const metadata = JSON.parse(book.metadata ?? '{}');
    expect(metadata.intro).toContain('关键对话');
    expect(Array.isArray(metadata.tags)).toBe(true);
    // 池最终 ready（target 4）
    pool = await waitForPool(client, pool!.id, ['ready', 'failed', 'partial']);
    expect(pool.status).toBe('ready');
    expect(pool.readyCount).toBe(4);
    expect(await client.poolQuestion.count({ where: { poolId: pool.id } })).toBe(4);
    await app.close();
  }, 30_000);

  it('无 AI 配置时：导入 completed、简介跳过、池任务 failed（lastError=尚未配置 AI）', async () => {
    const { app, client } = await fixture({ withAi: false });
    const prose = Array.from({ length: 45 }, (_, index) => `这是第 ${index + 1} 段用于无 AI 配置导入验证的正文内容，具有足够长度以建立安全学习证据。`).join('\n\n');
    const created = await app.inject({ method: 'POST', url: '/books/import?userName=无AI用户', ...multipart('无AI书.txt', Buffer.from(`书名：无AI书\n\n第一章\n\n${prose}`, 'utf8')) });
    expect(created.statusCode).toBe(202);
    const item = await waitForImport(app, created.json().items[0].id, '无AI用户');
    expect(item.status).toBe('completed');
    let pool = null;
    for (let index = 0; index < 150; index += 1) {
      pool = await client.bookTrainingPool.findFirst({ where: { bookId: item.book.id } });
      if (pool) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(pool).toBeTruthy();
    const settled = await waitForPool(client, pool!.id, ['failed', 'ready']);
    expect(settled.status).toBe('failed');
    expect(settled.lastError).toContain('尚未配置 AI');
    const book = await client.book.findUniqueOrThrow({ where: { id: item.book.id } });
    expect(book.metadata).toBe('{}');
    await app.close();
  }, 30_000);

  it('池生成：readyCount 递增 → ready；崩溃恢复（claim 过期续跑）', async () => {
    installAiMock();
    const { app, client, book, chapter, evidence, trainingPool } = await fixture();
    const user = await client.user.upsert({ where: { externalKey: 'local:user:生成用户' }, create: { externalKey: 'local:user:生成用户', displayName: '生成用户' }, update: {} });
    // 模拟崩溃现场：generating + 过期 heartbeat + 已落 2 题（崩溃前已通过证据校验的题目）
    const pool = await client.bookTrainingPool.create({ data: { userId: user.id, bookId: book.id, status: 'generating', targetCount: 4, readyCount: 2, claimToken: 'stale-claim', claimedAt: new Date(Date.now() - 600_000), heartbeatAt: new Date(Date.now() - 600_000) } });
    for (let index = 0; index < 2; index += 1) {
      await client.poolQuestion.create({ data: { poolId: pool.id, bookId: book.id, chapterId: chapter.id, evidenceId: evidence.id, evidenceHash: evidence.contentHash, sourceGrade: 'C', knowledgePointId: null, isReview: false, sequence: index + 1, type: 'multiple_choice', category: 'scenario_judgment', prompt: `崩溃前已生成的题 ${index + 1}`, options: '["A","B"]', referenceAnswer: 'A', explanation: 'x', scoringRule: 'exact_match', difficulty: 'easy' } });
    }
    // 恢复：过期 generating → queued → 重新生成，从 readyCount 续跑
    await trainingPool.recoverStalePools();
    const settled = await waitForPool(client, pool.id, ['ready', 'failed', 'partial']);
    expect(settled.status).toBe('ready');
    expect(settled.readyCount).toBe(4);
    expect(await client.poolQuestion.count({ where: { poolId: pool.id } })).toBe(4);
    // 全部题目引文都通过证据校验（evidenceId 均来自真实证据）
    const questions = await client.poolQuestion.findMany({ where: { poolId: pool.id }, orderBy: { sequence: 'asc' } });
    for (const question of questions) {
      expect(question.evidenceId).toBe(evidence.id);
      expect(question.evidenceHash).toBe('f'.repeat(64));
    }
    // API 层再次验证 regenerate 对 generating 池幂等
    await client.bookTrainingPool.update({ where: { id: pool.id }, data: { status: 'generating', claimToken: 'again', claimedAt: new Date(), heartbeatAt: new Date(), readyCount: 4 } });
    const regenerated = await app.inject({ method: 'POST', url: `/learning/pools/${book.id}/regenerate`, payload: { userName: '生成用户' } });
    expect(regenerated.statusCode).toBe(202);
    expect(regenerated.json().id).toBe(pool.id);
    expect(await client.bookTrainingPool.count({ where: { bookId: book.id } })).toBe(1);
    await app.close();
  }, 30_000);

  it('训练运行全生命周期：start → answer(客观+主观) → next → skip → GET 恢复 → summary；错题入 ReviewItem；mastery 更新；history 含池作答', async () => {
    installAiMock();
    const { app, client, book } = await fixture();
    const regenerate = await app.inject({ method: 'POST', url: `/learning/pools/${book.id}/regenerate`, payload: { userName: '训练用户' } });
    expect(regenerate.statusCode).toBe(202);
    const poolId = regenerate.json().id;
    await waitForPool(client, poolId, ['ready']);
    const user = await client.user.findUniqueOrThrow({ where: { externalKey: 'local:user:训练用户' } });

    // 首页聚合：当前书 + 池 ready + 无 activeRun
    const homeBefore = await app.inject({ method: 'GET', url: '/learning/home?userName=' + encodeURIComponent('训练用户') });
    expect(homeBefore.json().book.title).toBe('训练池测试书');
    expect(homeBefore.json().pool).toMatchObject({ status: 'ready', readyCount: 4, targetCount: 4 });

    // start
    const started = await app.inject({ method: 'POST', url: '/learning/training-runs', payload: { userName: '训练用户', bookId: book.id, count: 4 } });
    expect(started.statusCode).toBe(200);
    expect(started.json().run).toMatchObject({ status: 'active', cursor: 0, total: 4, answeredCount: 0, skippedCount: 0 });
    const q1 = started.json().currentQuestion;
    expect(q1).toBeTruthy();
    expect(q1).not.toHaveProperty('referenceAnswer');
    expect(q1).not.toHaveProperty('scoringRule');
    expect(q1).not.toHaveProperty('explanation');
    expect(q1).not.toHaveProperty('optionExplanations');
    const runId = started.json().run.id;

    // 幂等：再次 start 返回同一个 active run
    const restarted = await app.inject({ method: 'POST', url: '/learning/training-runs', payload: { userName: '训练用户', bookId: book.id, count: 4 } });
    expect(restarted.json().run.id).toBe(runId);

    // 首页聚合：activeRun 进行中
    const homeDuring = await app.inject({ method: 'GET', url: '/learning/home?userName=' + encodeURIComponent('训练用户') });
    expect(homeDuring.json().activeRun).toMatchObject({ status: 'active', progress: { answered: 0, skipped: 0, total: 4 }, cursor: 0 });

    // 答主观题（错）→ ReviewItem + mastery
    expect(q1.type).toBe('short_answer');
    const subjectiveAnswer = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/answer`, payload: { userName: '训练用户', poolQuestionId: q1.id, text: '错误答案：坚持讲完我的方案。', ai } });
    expect(subjectiveAnswer.statusCode).toBe(200);
    expect(subjectiveAnswer.json()).toMatchObject({ status: 'graded', isCorrect: false, score: 3 });
    expect(subjectiveAnswer.json()).not.toHaveProperty('referenceAnswer');
    expect(subjectiveAnswer.json()).not.toHaveProperty('scoringRule');
    expect(subjectiveAnswer.json().evidence).toBeTruthy();
    let reviewItem = await client.reviewItem.findFirst({ where: { userId: user.id, poolQuestionId: q1.id } });
    expect(reviewItem).toBeTruthy();
    expect(reviewItem!.status).toBe('active');

    // next → 第 2 题（客观）
    const next1 = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/next`, payload: { userName: '训练用户' } });
    expect(next1.json().run.cursor).toBe(1);
    expect(next1.json().currentQuestion.type).toBe('multiple_choice');
    const q2 = next1.json().currentQuestion;
    expect(q2).not.toHaveProperty('referenceAnswer');

    // 模拟刷新：GET 恢复应能重放已答反馈
    const resumed = await app.inject({ method: 'GET', url: `/learning/training-runs/${runId}?userName=${encodeURIComponent('训练用户')}` });
    expect(resumed.json().run.cursor).toBe(1);
    expect(resumed.json().currentQuestion.id).toBe(q2.id);
    expect(resumed.json().answered).toHaveLength(1);
    expect(resumed.json().answered[0]).toMatchObject({ poolQuestionId: q1.id, score: 3, isCorrect: false });
    expect(resumed.json().answered[0]).not.toHaveProperty('referenceAnswer');

    // 答客观题（错）→ 第二个 ReviewItem + mastery 更新
    const objectiveAnswer = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/answer`, payload: { userName: '训练用户', poolQuestionId: q2.id, choice: q2.options[0] } });
    expect(objectiveAnswer.statusCode).toBe(200);
    expect(objectiveAnswer.json()).toMatchObject({ isCorrect: false, score: 0 });
    reviewItem = await client.reviewItem.findFirst({ where: { userId: user.id, poolQuestionId: q2.id } });
    expect(reviewItem).toBeTruthy();
    const mastery = await client.knowledgeMastery.findFirst({ where: { userId: user.id } });
    expect(mastery).toBeTruthy();
    expect(mastery!.appearanceCount).toBe(2);
    expect(mastery!.correctCount).toBe(0);

    // next → 第 3 题（客观，答对）
    const next2 = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/next`, payload: { userName: '训练用户' } });
    const q3 = next2.json().currentQuestion;
    const correctAnswer = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/answer`, payload: { userName: '训练用户', poolQuestionId: q3.id, choice: q3.options[1] } });
    expect(correctAnswer.json()).toMatchObject({ isCorrect: true, score: 10 });

    // next → 第 4 题，skip
    await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/next`, payload: { userName: '训练用户' } });
    const skipped = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/skip`, payload: { userName: '训练用户' } });
    expect(skipped.json().run).toMatchObject({ status: 'completed', cursor: 4, answeredCount: 3, skippedCount: 1 });
    expect(skipped.json().currentQuestion).toBeNull();

    // 首页聚合：训练完成后无 activeRun
    const homeAfter = await app.inject({ method: 'GET', url: '/learning/home?userName=' + encodeURIComponent('训练用户') });
    expect(homeAfter.json().book.title).toBe('训练池测试书');
    expect(homeAfter.json().pool).toMatchObject({ status: 'ready', readyCount: 4, targetCount: 4 });
    expect(homeAfter.json().activeRun).toBeNull();

    // summary
    const summary = await app.inject({ method: 'GET', url: `/learning/training-runs/${runId}/summary?userName=${encodeURIComponent('训练用户')}` });
    expect(summary.json()).toMatchObject({ total: 4, answeredCount: 3, skippedCount: 1, correctCount: 1, accuracy: 1 / 3, subjectiveAverageScore: 3 });

    // /learning/history 含池作答
    const history = await app.inject({ method: 'GET', url: '/learning/history?userName=' + encodeURIComponent('训练用户') });
    expect(history.statusCode).toBe(200);
    expect(history.json().total).toBe(3);
    expect(history.json().items.every((item: any) => item.source === 'pool')).toBe(true);
    expect(history.json().items[0]).toHaveProperty('poolQuestionId');
    await app.close();
  }, 30_000);

  it('regenerate：failed 池重试返回同池（幂等）；ready 池重开返回新池；answer 响应不泄漏答案字段', async () => {
    installAiMock();
    const { app, client, book } = await fixture();
    const user = await client.user.upsert({ where: { externalKey: 'local:user:重开用户' }, create: { externalKey: 'local:user:重开用户', displayName: '重开用户' }, update: {} });
    // failed 池 → regenerate 重置同池
    const failedPool = await client.bookTrainingPool.create({ data: { userId: user.id, bookId: book.id, status: 'failed', targetCount: 4, readyCount: 0, lastError: '尚未配置 AI。' } });
    const retried = await app.inject({ method: 'POST', url: `/learning/pools/${book.id}/regenerate`, payload: { userName: '重开用户' } });
    expect(retried.statusCode).toBe(202);
    expect(retried.json().id).toBe(failedPool.id);
    await waitForPool(client, failedPool.id, ['ready', 'failed']);
    expect(await client.bookTrainingPool.count({ where: { bookId: book.id } })).toBe(1);
    // ready 池 → regenerate 重开新池
    const reopened = await app.inject({ method: 'POST', url: `/learning/pools/${book.id}/regenerate`, payload: { userName: '重开用户' } });
    expect(reopened.statusCode).toBe(202);
    expect(reopened.json().id).not.toBe(failedPool.id);
    const newPool = await waitForPool(client, reopened.json().id, ['ready', 'failed']);
    expect(newPool.status).toBe('ready');
    // 用新池跑一题：currentQuestion 与 answer 响应都不泄漏答案字段
    const run = await app.inject({ method: 'POST', url: '/learning/training-runs', payload: { userName: '重开用户', bookId: book.id, count: 1 } });
    const question = run.json().currentQuestion;
    expect(question).not.toHaveProperty('referenceAnswer');
    expect(question).not.toHaveProperty('scoringRule');
    expect(question).not.toHaveProperty('explanation');
    const payload = question.type === 'short_answer' ? { text: '合理作答：先暂停并重建安全感。', ai } : { choice: question.options[0] };
    const answer = await app.inject({ method: 'POST', url: `/learning/training-runs/${run.json().run.id}/answer`, payload: { userName: '重开用户', poolQuestionId: question.id, ...payload } });
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).not.toHaveProperty('referenceAnswer');
    expect(answer.json()).not.toHaveProperty('scoringRule');
    expect(await client.poolGradingRecord.count({ where: { poolQuestionId: question.id } })).toBe(1);
    await app.close();
  }, 30_000);

  it('主观题 6 分统一按未掌握处理，池 ReviewItem 可暂停后恢复', async () => {
    installAiMock();
    const scoreSixGrader: LearningAiGrader = async ({ evidence }) => ({
      status: 'graded',
      score: 6,
      rationale: '边界分数',
      evidenceId: evidence.id,
      dimensionScores: {},
    });
    const { app, client, book } = await fixture({ grader: scoreSixGrader, targetCount: 2 });
    const regenerate = await app.inject({ method: 'POST', url: `/learning/pools/${book.id}/regenerate`, payload: { userName: '六分用户' } });
    await waitForPool(client, regenerate.json().id, ['ready']);
    const started = await app.inject({ method: 'POST', url: '/learning/training-runs', payload: { userName: '六分用户', bookId: book.id, count: 1 } });
    const question = started.json().currentQuestion;
    expect(question.type).toBe('short_answer');
    const answer = await app.inject({ method: 'POST', url: `/learning/training-runs/${started.json().run.id}/answer`, payload: { userName: '六分用户', poolQuestionId: question.id, text: '边界答案', ai } });
    expect(answer.json()).toMatchObject({ score: 6, isCorrect: false });
    expect(await client.knowledgeMastery.count({ where: { userId: (await client.user.findUniqueOrThrow({ where: { externalKey: 'local:user:六分用户' } })).id, correctCount: { gt: 0 } } })).toBe(0);
    const item = await client.reviewItem.findFirstOrThrow({ where: { poolQuestionId: question.id } });
    await app.inject({ method: 'POST', url: `/reviews/${item.id}/pause`, payload: { userName: '六分用户' } });
    const resumed = await app.inject({ method: 'POST', url: `/reviews/${item.id}/resume`, payload: { userName: '六分用户' } });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ id: item.id, status: 'active' });
    await app.close();
  }, 30_000);

  it('并发 start 与 enqueue 对同一用户书籍保持单个 active run 和训练池', async () => {
    installAiMock();
    const { app, client, book, trainingPool } = await fixture({ targetCount: 2 });
    const user = await client.user.upsert({ where: { externalKey: 'local:user:并发用户' }, create: { externalKey: 'local:user:并发用户', displayName: '并发用户' }, update: {} });
    const first = await trainingPool.enqueue(user.id, book.id);
    const pools = await Promise.all(Array.from({ length: 4 }, () => trainingPool.enqueue(user.id, book.id)));
    expect(new Set([first.id, ...pools.map((pool) => pool.id)])).toHaveLength(1);
    await waitForPool(client, first.id, ['ready']);
    const starts = await Promise.all(Array.from({ length: 4 }, () => app.inject({ method: 'POST', url: '/learning/training-runs', payload: { userName: '并发用户', bookId: book.id, count: 1 } })));
    expect(starts.every((response) => response.statusCode === 200)).toBe(true);
    expect(new Set(starts.map((response) => response.json().run.id))).toHaveLength(1);
    expect(await client.trainingRun.count({ where: { userId: user.id, bookId: book.id, status: 'active' } })).toBe(1);
    await app.close();
  }, 30_000);

  it('practice-books 每本书增量附加 metadata 与池摘要，且保留既有字段', async () => {
    installAiMock();
    const { app, client, book } = await fixture();
    await client.book.update({ where: { id: book.id }, data: { metadata: JSON.stringify({ intro: '一本关于关键对话的实用书籍。', tags: ['沟通', '对话'], audience: '职场人士', coreSkills: ['营造安全感'], enrichedAt: '2026-08-23T00:00:00.000Z' }) } });
    const regenerate = await app.inject({ method: 'POST', url: `/learning/pools/${book.id}/regenerate`, payload: { userName: '列表用户' } });
    expect(regenerate.statusCode).toBe(202);
    await waitForPool(client, regenerate.json().id, ['ready']);
    const response = await app.inject({ method: 'GET', url: '/learning/practice-books?userName=' + encodeURIComponent('列表用户') });
    expect(response.statusCode).toBe(200);
    const item = response.json().items.find((entry: any) => entry.id === book.id);
    expect(item).toBeTruthy();
    expect(item).toMatchObject({
      metadata: { intro: '一本关于关键对话的实用书籍。', tags: ['沟通', '对话'], audience: '职场人士', coreSkills: ['营造安全感'], enrichedAt: '2026-08-23T00:00:00.000Z' },
      pool: { status: 'ready', readyCount: 4, targetCount: 4 },
    });
    // 既有字段不被破坏
    expect(item).toHaveProperty('title', '训练池测试书');
    expect(item).toHaveProperty('eligibleChapterCount', 1);
    expect(Array.isArray(item.sourceGrades)).toBe(true);
    await app.close();
  }, 30_000);
});
