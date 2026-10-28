import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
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
 * Phase D-2 V3 读书会重构 —— 产品验收测试（子代理 D）。
 *
 * 本文件只补 training-pool-api.test.ts 未覆盖的验收缺口，不重复已有断言：
 *  1) 场景1/2 导入链路：导入接口不阻塞（响应时池未 ready）、简介四要素
 *     （intro/tags/audience/coreSkills）完整落库、池自动入队（首态 queued/generating）、
 *     生成中 GET /learning/home 与 /learning/practice-books 的 pool 字段反映进度、
 *     readyCount 随批次递增直至 ready(30)。
 *  2) 场景3 答题链路：POST start 与 GET 恢复都只返回单个 currentQuestion（非数组）；
 *     中途 skip 后刷新恢复——cursor/answered/skipped 集合完整还原，被跳过题目不重现，
 *     currentQuestion 指向正确题目；完成 summary 数字正确；currentQuestion/answer 无答案泄漏。
 *
 * 说明：崩溃恢复（claim 过期续跑）已由 training-pool-api.test.ts 覆盖，此处不重复。
 */

const roots: string[] = [];
const clients: PrismaClient[] = [];

const ai = { url: 'https://unused.fixture.test/v1/chat/completions', model: 'fixture', apiKey: 'not-stored' };
const quote = '当对方开始沉默或暴力应对时，你需要营造安全感';
const filler = '这是用于验证出题引文是否命中原文证据的本地填充文本。';

const content = quote + '，安全感的建立需要两个条件：共同目的和相互尊重。' + filler.repeat(12);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * mock AI：按 prompt 分发 简介 / 训练单元 / 情景题 / 主观题 响应。
 * scenarioDelayMs 给情景题生成注入延迟，使「导入响应返回时池尚未 ready」与
 * 「readyCount 随批次递增」的观察是确定性的（后台生成明显晚于导入响应）。
 * gateMetadata：确定性闸门，阻塞钩子链的第一个 AI 调用（书籍简介生成）。导入完成钩子
 * （fire-and-forget：enrichBookMetadata → enqueue → bookTrainingPool.create）被闸门挡住后，
 * 「202 响应 / 导入完成时池尚未创建」成为构造性事实而非时序观察——池的唯一创建路径在
 * 闸门释放前不可达，count 断言绝不再依赖调度快慢（修复：count===0 与钩子后台写入的竞态）。
 */
function installAiMock(options: { scenarioDelayMs?: number; gateMetadata?: Promise<void> } = {}) {
  let scenarioIndex = 0;
  const spy = vi.spyOn(aiClient, 'callAi');
  spy.mockImplementation(async (request: any) => {
    const prompt = String(request.prompt);
    const respond = async (result: unknown) => ({ content: '```json\n' + JSON.stringify(result) + '\n```', protocol: 'chat-completions' });
    if (prompt.includes('书籍导读助手')) {
      if (options.gateMetadata) await options.gateMetadata;
      return respond({ displayTitle: '关键对话', categoryId: 'communication', intro: '这是一本关于关键对话与沟通的实用书籍，教你识别并处理高风险对话。', tags: ['沟通', '对话', '关键对话'], audience: '希望提升沟通能力的职场人士与管理者', coreSkills: ['营造安全感', '陈述事实', '共同目的'] });
    }
    if (prompt.includes('提取可训练的知识点')) {
      return respond({ units: [{ title: '营造安全感', principle: '在对话陷入僵局时，优先营造安全感', trigger: '对方开始沉默、暴力应对或进入防御状态', signals: ['对方不说话', '对方语气激烈', '对方回避眼神接触'], wrongPatterns: ['继续说服', '提高音量', '指责对方'], recommendedAction: '暂停对话，重建共同目的和相互尊重', reasoning: '只有在安全的环境下，人们才愿意开放交流', boundaries: '如果对方有人身安全风险，应优先保护自己', difficulty: 2, sourceQuotes: [quote] }] });
    }
    if (prompt.includes('生成场景化训练问题')) {
      if (options.scenarioDelayMs) await sleep(options.scenarioDelayMs);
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
      return respond({ questions });
    }
    if (prompt.includes('书本证据实操主观题出题器')) {
      return respond({ prompt: '请结合一次你亲身经历的高风险对话，说明如何识别安全感缺失，并写出你的具体处理步骤。', referenceAnswer: '识别对方沉默或防御等信号后，暂停对话，先重建共同目的与相互尊重。', explanation: `识别信号并营造安全感是关键。依据原文“${quote}”。`, evidenceQuote: quote });
    }
    throw new Error('unexpected AI prompt: ' + prompt.slice(0, 80));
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

async function fixture(options: { targetCount?: number } = {}) {
  const root = join(tmpdir(), `sheep-training-pool-accept-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const database = join(root, 'pool.sqlite');
  const url = 'file:' + database.replaceAll('\\', '/');
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  const credentials = new CredentialStore(join(root, 'ai-config.json'));
  await credentials.save({ enabled: true, apiUrl: ai.url, model: ai.model, apiKey: 'fixture-key' });
  await credentials.rememberLearningAi(ai.url, ai.model);
  const trainingPool = new TrainingPoolService(client, credentials, { targetCount: options.targetCount ?? 4 });
  const app = buildApp({ prismaClient: client, credentialStore: credentials, trainingPoolService: trainingPool, learningAiGrader: mockGrader });
  const book = await client.book.create({ data: { title: '验收池测试书', normalizedTitle: '验收池测试书', authors: '["测试作者"]', language: 'zh-CN' } });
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
    await sleep(20);
  }
  const pool = await client.bookTrainingPool.findUnique({ where: { id: poolId } });
  throw new Error(`pool ${poolId} did not settle: ${pool?.status ?? 'missing'} / lastError=${pool?.lastError ?? 'none'}`);
}

function multipart(name: string, body: Buffer) {
  const boundary = `----training-pool-accept-${randomUUID()}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`), body, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function waitForImport(app: any, id: string, userName = '验收导入用户') {
  for (let index = 0; index < 150; index += 1) {
    const response = await app.inject({ method: 'GET', url: `/books/imports/${id}?userName=${encodeURIComponent(userName)}` });
    const item = response.json();
    if (['completed', 'duplicate', 'failed'].includes(item.status)) return item;
    await sleep(20);
  }
  throw new Error('import did not settle');
}

/** 公开题目形状：必须是非数组对象，且不含任何答案字段。 */
function assertPublicQuestion(question: any) {
  expect(question).toBeTruthy();
  expect(Array.isArray(question)).toBe(false);
  expect(question).not.toHaveProperty('referenceAnswer');
  expect(question).not.toHaveProperty('scoringRule');
  expect(question).not.toHaveProperty('explanation');
  expect(question).not.toHaveProperty('optionExplanations');
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) { try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* SQLite release can lag on Windows. */ } }
});

describe('训练池产品验收', () => {
  it('导入新书：接口 202 不阻塞（响应时池未 ready）→ 简介四要素完整落库 → 池自动入队(queued/generating) → 生成中 home/practice-books 反映进度 → readyCount 随批次递增至 ready(30)', async () => {
    // 确定性闸门：阻塞导入完成钩子的第一个 AI 调用（简介生成）。钩子链
    // （enrichBookMetadata → enqueue → 建池）被闸门挡住后，「导入完成时池尚未创建」
    // 是构造性事实——count===0 不再与 fire-and-forget 钩子的后台写入竞态
    // （根因修复：此前 202 后立即 count 观察到的是未同步的后台写入，负载下钩子先到即 flaky）。
    let releaseMetadata!: () => void;
    const metadataGate = new Promise<void>((resolve) => { releaseMetadata = resolve; });
    installAiMock({ scenarioDelayMs: 60, gateMetadata: metadataGate });
    const { app, client } = await fixture({ targetCount: 30 });
    const prose = Array.from({ length: 45 }, (_, index) => `这是第 ${index + 1} 段用于本地导入验证的正文内容，具有足够长度以建立安全学习证据并验证训练池自动入队。`).join('\n\n');
    const body = Buffer.from(`书名：验收简介书\n作者：测试作者\n\n第一章\n\n${quote}，安全感的建立需要两个条件：共同目的和相互尊重。${filler.repeat(30)}\n\n${prose}`, 'utf8');

    // 场景1+2：导入接口不阻塞——POST 立即返回 202（响应不含池生成等待）
    const created = await app.inject({ method: 'POST', url: '/books/import?userName=验收导入用户', ...multipart('验收简介书.txt', body) });
    expect(created.statusCode).toBe(202);

    // 导入独立完成（completed），不等待池（导入链路不调 AI，闸门不影响导入本身）
    const item = await waitForImport(app, created.json().items[0].id, '验收导入用户');
    expect(item.status).toBe('completed');

    // 闸门未释放：池的唯一创建路径（钩子 → 简介生成 → enqueue）被阻塞 → count===0 确定性成立。
    // 定时回填（enqueueMissingPoolsForEligibleBooks）同样不可能在窗口内写入：初始恢复在
    // buildApp 时对空库执行（book 尚不存在），下一次间隔 30s，而本断言被 waitForImport
    // 的 3s 轮询上限约束在窗口之内；fixture 直建的书无 userId，本来就不是回填候选。
    expect(await client.bookTrainingPool.count({})).toBe(0);

    // 释放简介生成 → 钩子继续 enqueue → 池异步出现（与真实时序行为一致）
    releaseMetadata();

    // 场景1：池自动创建，首次观察应为 queued/generating（后台生成尚在进行）
    let pool = null;
    for (let index = 0; index < 150; index += 1) {
      pool = await client.bookTrainingPool.findFirst({ where: { bookId: item.book.id } });
      if (pool) break;
      await sleep(20);
    }
    expect(pool).toBeTruthy();
    expect(['queued', 'generating']).toContain(pool!.status);

    // 场景2：生成中 GET /learning/home 的 pool 字段反映进度，且简介已可读
    const home = await app.inject({ method: 'GET', url: '/learning/home?userName=' + encodeURIComponent('验收导入用户') });
    expect(home.json().book.title).toBe('验收简介书');
    expect(home.json().book.metadata.intro).toBeTruthy();
    expect(['queued', 'generating']).toContain(home.json().pool.status);
    expect(home.json().pool.readyCount).toBeLessThan(30);

    // 场景2：生成中 GET /learning/practice-books 的 pool 字段同样反映进度
    const practiceBooks = await app.inject({ method: 'GET', url: '/learning/practice-books?userName=' + encodeURIComponent('验收导入用户') });
    const entry = practiceBooks.json().items.find((entry: any) => entry.id === pool!.bookId);
    expect(entry).toBeTruthy();
    expect(['queued', 'generating']).toContain(entry.pool.status);
    expect(entry.pool.readyCount).toBeLessThan(30);

    // 场景2：readyCount 随批次递增（观察中间进度），最终 ready(30)
    const observed = new Set<number>();
    let settled = null;
    for (let index = 0; index < 300; index += 1) {
      settled = await client.bookTrainingPool.findUniqueOrThrow({ where: { id: pool!.id } });
      observed.add(settled.readyCount);
      if (settled.status === 'ready') break;
      if (['failed', 'partial'].includes(settled.status)) throw new Error(`pool ${settled.status}: ${settled.lastError ?? 'no error'}`);
      await sleep(20);
    }
    expect(settled!.status).toBe('ready');
    expect(settled!.readyCount).toBe(30);
    expect([...observed].some((value) => value > 0 && value < 30)).toBe(true);
    expect(observed.size).toBeGreaterThan(2);
    expect(await client.poolQuestion.count({ where: { poolId: pool!.id } })).toBe(30);

    // 场景1：简介/分类/适合人群/核心能力全部写入 Book.metadata
    const book = await client.book.findUniqueOrThrow({ where: { id: item.book.id } });
    const metadata = JSON.parse(book.metadata ?? '{}');
    expect(metadata.intro).toContain('关键对话');
    expect(Array.isArray(metadata.tags)).toBe(true);
    expect(metadata.tags.length).toBeGreaterThan(0);
    expect(typeof metadata.audience).toBe('string');
    expect(metadata.audience.length).toBeGreaterThan(0);
    expect(Array.isArray(metadata.coreSkills)).toBe(true);
    expect(metadata.coreSkills.length).toBeGreaterThan(0);
    expect(metadata.enrichedAt).toBeTruthy();
    await app.close();
  }, 60_000);

  it('答题单题流：start/GET 只返回单个 currentQuestion；answer→next 推进；skip 计入并跳过；刷新恢复跳过集合完整还原；summary 数字正确；无答案泄漏', async () => {
    installAiMock();
    const { app, client, book } = await fixture({ targetCount: 4 });
    const regenerate = await app.inject({ method: 'POST', url: `/learning/pools/${book.id}/regenerate`, payload: { userName: '验收训练用户' } });
    expect(regenerate.statusCode).toBe(202);
    await waitForPool(client, regenerate.json().id, ['ready']);

    // 场景3：POST start 只返回单个 currentQuestion（对象，不是数组）
    const started = await app.inject({ method: 'POST', url: '/learning/training-runs', payload: { userName: '验收训练用户', bookId: book.id, count: 4 } });
    expect(started.statusCode).toBe(200);
    expect(started.json()).toHaveProperty('currentQuestion');
    expect(started.json().currentQuestion).not.toBeInstanceOf(Array);
    expect(started.json().run).toMatchObject({ status: 'active', cursor: 0, total: 4, answeredCount: 0, skippedCount: 0 });
    const q1 = started.json().currentQuestion;
    assertPublicQuestion(q1);
    const runId = started.json().run.id;

    // 答主观题（错）→ isCorrect false，无答案泄漏
    expect(q1.type).toBe('short_answer');
    const answer1 = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/answer`, payload: { userName: '验收训练用户', poolQuestionId: q1.id, text: '错误答案：坚持讲完我的方案。', ai } });
    expect(answer1.statusCode).toBe(200);
    expect(answer1.json()).toMatchObject({ status: 'graded', isCorrect: false, score: 3 });
    expect(answer1.json()).not.toHaveProperty('referenceAnswer');

    // 场景3：answer → next 推进 cursor
    const next1 = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/next`, payload: { userName: '验收训练用户' } });
    expect(next1.json().run.cursor).toBe(1);
    const q2 = next1.json().currentQuestion;
    expect(q2).not.toBeInstanceOf(Array);
    assertPublicQuestion(q2);
    expect(q2.type).toBe('multiple_choice');

    // 答客观题（错）
    const answer2 = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/answer`, payload: { userName: '验收训练用户', poolQuestionId: q2.id, choice: q2.options[0] } });
    expect(answer2.json()).toMatchObject({ isCorrect: false, score: 0 });

    // 场景3：skip 推进且计入 skipped，跳到下一题（第 3 题被跳过，第 4 题为当前题）
    const next2 = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/next`, payload: { userName: '验收训练用户' } });
    expect(next2.json().run.cursor).toBe(2);
    const q3 = next2.json().currentQuestion;
    assertPublicQuestion(q3);
    const skipped = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/skip`, payload: { userName: '验收训练用户' } });
    expect(skipped.json().run).toMatchObject({ status: 'active', cursor: 3, answeredCount: 2, skippedCount: 1 });
    const q4 = skipped.json().currentQuestion;
    assertPublicQuestion(q4);
    expect(q4.id).not.toBe(q3.id);

    // 场景3：刷新恢复正常——重新 GET 后 cursor/answered/skipped 完整还原，
    // 被跳过题目不重现，currentQuestion 指向正确题目（第 4 题）
    const resumed = await app.inject({ method: 'GET', url: `/learning/training-runs/${runId}?userName=${encodeURIComponent('验收训练用户')}` });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toHaveProperty('currentQuestion');
    expect(resumed.json().currentQuestion).not.toBeInstanceOf(Array);
    expect(resumed.json().run).toMatchObject({ status: 'active', cursor: 3, total: 4, answeredCount: 2, skippedCount: 1 });
    expect(resumed.json().currentQuestion.id).toBe(q4.id);
    const answeredIds = resumed.json().answered.map((item: any) => item.poolQuestionId);
    expect(answeredIds).toEqual([q1.id, q2.id]);
    expect(resumed.json().answered[0]).toMatchObject({ poolQuestionId: q1.id, score: 3, isCorrect: false });
    expect(resumed.json().answered[0]).toHaveProperty('explanation');
    expect(resumed.json().answered[0]).not.toHaveProperty('referenceAnswer');
    assertPublicQuestion(resumed.json().currentQuestion);

    // 答完最后一题 → completed → summary 数字正确
    const answer4 = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/answer`, payload: { userName: '验收训练用户', poolQuestionId: q4.id, choice: q4.options[1] } });
    expect(answer4.json()).toMatchObject({ isCorrect: true, score: 10 });
    const finish = await app.inject({ method: 'POST', url: `/learning/training-runs/${runId}/next`, payload: { userName: '验收训练用户' } });
    expect(finish.json().run).toMatchObject({ status: 'completed', cursor: 4, answeredCount: 3, skippedCount: 1 });
    expect(finish.json().currentQuestion).toBeNull();

    const summary = await app.inject({ method: 'GET', url: `/learning/training-runs/${runId}/summary?userName=${encodeURIComponent('验收训练用户')}` });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({ total: 4, answeredCount: 3, skippedCount: 1, correctCount: 1, accuracy: 1 / 3, subjectiveAverageScore: 3 });
    await app.close();
  }, 30_000);
});
