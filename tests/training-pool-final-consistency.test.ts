import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { cleanupLearningFixtures, learningFixture } from './learning-test-fixture.js';
import { LearningRequestError, localDateFor, nextReviewDate, practiceUser } from '../backend/src/modules/learning/service.js';
import type { LearningAiGrader } from '../backend/src/modules/learning/service.js';
import type { ResolvedAiConfig } from '../backend/src/modules/learning/schema.js';
import { answerPoolReviewItem, gradePoolQuestion, loadOwnedPoolQuestion } from '../backend/src/modules/learning/training-pool/grading.js';

/**
 * 训练池终答一致性反例（正式测试补强，不改产品）。
 *
 * 全部断言经由产品写链（gradePoolQuestion / answerPoolReviewItem / loadOwnedPoolQuestion，
 * 真实临时 SQLite + learningFixture），绝不直接 seed 判分/作答/复习结果：
 * - 直接注入的只有基础 fixture：用户、书/版本/来源/章节/证据、知识点、池、池题目。
 *   题目与证据正文为测试自建 injected 内容（证据正文 >500 字符、64 位 contentHash、
 *   grade C + type local 满足 sourceCanSupportLearning）；所有 Grade / PoolAnswerRecord /
 *   ReviewItem / Mastery / LearningDay 状态均由产品评分链路产生。
 * - 时钟受控仅通过 profile.timezone 切换实现（UTC-11 → UTC+14 恒差 ≥25h，"次日"为构造性事实）。
 *
 * 覆盖（对应 grading.ts 本次改动：finalizedPoolGrade any-date 普通 / 当日显式 Review、
 * AI 前 final guard、tx fresh evidence、catch 并发终答回落现有 grade）：
 *  1. 同 KP 先 graded 再 insufficient_evidence：Mastery / LearningDay 完整不变（零写入）。
 *  2. 池普通题答错后同答/改答重放：Grade/PoolAnswerRecord/Review/Mastery 全部保持首答。
 *  3. 不同答案并发终答：两调用结果一致，终态只落一条记录。
 *  4. 主观题成功判分后重放：grader 会 throw 也绝不调用 AI（AI 前 final guard）。
 *  5. 主观题 grader 失败但并发另一终答已落地：catch 回落返回现有 grade，不落 grading_failed。
 *  6. 评分进行中证据失活/哈希变化：tx fresh evidence 降级 insufficient_evidence，不污染 Mastery。
 *  7. 同日终答后复习：证据有效时当日显式 Review 只返回既有 grade；证据失效则 paused+422。
 *  8. 次日显式 Review 正常推进 2-4-7-14；普通跨日重答不覆盖首答历史；同日二次 Review 不重复推进。
 *  9. 受控双主观并发（一个 success 一个 throw）：终态一致只一条 graded 记录，无 grading_failed 残留。
 */

const ai: ResolvedAiConfig = { url: 'https://unused.fixture.test/v1', model: 'fixture-grader', apiKey: 'fixture-key', protocol: 'chat-completions' };

const QUOTE = '当对方开始沉默或暴力应对时，你需要营造安全感';
const FILLER = '这是训练池终答一致性测试的本地填充正文，用于满足证据长度与引文命中要求。';
const CONTENT = `${QUOTE}，安全感的建立需要两个条件：共同目的和相互尊重。${FILLER.repeat(20)}`;
const REFERENCE = '暂停讨论，重建安全感';
const WRONG_A = '继续阐述方案证明自己正确';
const WRONG_B = '提高音量强调重点';

const sha256 = (seed: string) => createHash('sha256').update(seed).digest('hex');

const successGrader: LearningAiGrader = async ({ evidence }) => ({
  status: 'graded',
  score: 9,
  rationale: '作答覆盖了证据中的核心依据：先暂停并重建共同目的与相互尊重，表述准确完整。',
  evidenceId: evidence.id,
  dimensionScores: {},
});

async function seedScaffold(client: PrismaClient, userName: string) {
  const user = await practiceUser(client, userName);
  const book = await client.book.create({ data: { userId: user.id, title: '终答一致性书', normalizedTitle: `终答一致性书-${randomUUID()}`, authors: '["测试作者"]', language: 'zh-CN' } });
  const edition = await client.bookEdition.create({ data: { bookId: book.id, language: 'zh-CN', format: 'text' } });
  const source = await client.bookSource.create({ data: { editionId: edition.id, type: 'local', url: `https://fixture.test/${book.id}`, provider: 'fixture', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', retrievalStatus: 'verified', metadata: '{}' } });
  const chapter = await client.bookChapter.create({ data: { editionId: edition.id, number: 1, title: '第一章', availability: 'full' } });
  return { user, book, source, chapter };
}

async function seedEvidence(client: PrismaClient, sourceId: string, chapterId: string, seed: string) {
  return client.bookEvidenceChunk.create({ data: { sourceId, chapterId, kind: 'text_chunk', content: CONTENT, contentHash: sha256(seed), provenance: 'fixture-only acquired text (injected)', allowedForLearning: true, isActive: true, characterCount: Array.from(CONTENT).length } });
}

async function seedKnowledgePoint(client: PrismaClient, bookId: string, evidenceId: string, title: string) {
  return client.knowledgePoint.create({ data: { bookId, evidenceId, title, content: `${title}：在对话陷入僵局时优先营造安全感（测试注入知识点）。`, principle: '优先营造安全感', trigger: '对方沉默、暴力应对或进入防御状态', recommendedAction: REFERENCE, difficulty: 2, sourceQuotes: JSON.stringify([QUOTE]) } });
}

async function seedPool(client: PrismaClient, userId: string, bookId: string) {
  return client.bookTrainingPool.create({ data: { userId, bookId, status: 'ready', targetCount: 8, readyCount: 8 } });
}

async function seedObjectiveQuestion(client: PrismaClient, pool: { id: string }, scaffold: { book: { id: string }; chapter: { id: string } }, knowledgePointId: string | null, evidence: { id: string; contentHash: string }, sequence: number, prompt: string) {
  return client.poolQuestion.create({ data: { poolId: pool.id, bookId: scaffold.book.id, chapterId: scaffold.chapter.id, evidenceId: evidence.id, evidenceHash: evidence.contentHash, sourceGrade: 'C', knowledgePointId, isReview: false, sequence, type: 'multiple_choice', category: 'best_action', prompt, options: JSON.stringify([WRONG_A, REFERENCE, WRONG_B, '指出对方的防御姿态']), optionExplanations: '{}', referenceAnswer: REFERENCE, explanation: `对方已进入防御状态，应优先重建安全感。依据原文“${QUOTE}”。`, commonMistake: '继续说服只会加剧对方防御。', scoringRule: 'exact_match', difficulty: 'easy', sourceQuotes: JSON.stringify([QUOTE]) } });
}

async function seedSubjectiveQuestion(client: PrismaClient, pool: { id: string }, scaffold: { book: { id: string }; chapter: { id: string } }, knowledgePointId: string | null, evidence: { id: string; contentHash: string }, sequence: number, prompt: string) {
  return client.poolQuestion.create({ data: { poolId: pool.id, bookId: scaffold.book.id, chapterId: scaffold.chapter.id, evidenceId: evidence.id, evidenceHash: evidence.contentHash, sourceGrade: 'C', knowledgePointId, isReview: false, sequence, type: 'short_answer', category: 'scenario', prompt, options: '[]', optionExplanations: '{}', referenceAnswer: REFERENCE, explanation: `识别信号并营造安全感。依据原文“${QUOTE}”。`, scoringRule: 'manual_reference', difficulty: 'medium', sourceQuotes: JSON.stringify([QUOTE]) } });
}

async function loadQuestion(client: PrismaClient, id: string, userId: string) {
  const question = await loadOwnedPoolQuestion(client, id, userId);
  if (!question) throw new Error(`pool question ${id} not found for user (fixture broken)`);
  return question;
}

const masteryOf = (client: PrismaClient, userId: string, knowledgePointId: string) => client.knowledgeMastery.findUnique({ where: { userId_knowledgePointId: { userId, knowledgePointId } } });
const learningDayOf = (client: PrismaClient, userId: string, localDate: string) => client.learningDay.findUnique({ where: { userId_localDate: { userId, localDate } } });
const gradeOf = (client: PrismaClient, userId: string, poolQuestionId: string) => client.poolGradingRecord.findUnique({ where: { userId_poolQuestionId: { userId, poolQuestionId } } });
const recordsOf = (client: PrismaClient, userId: string, poolQuestionId: string) => client.poolAnswerRecord.findMany({ where: { userId, poolQuestionId }, orderBy: { localDate: 'asc' } });
const reviewOf = (client: PrismaClient, userId: string, poolQuestionId: string) => client.reviewItem.findFirst({ where: { userId, poolQuestionId } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(cleanupLearningFixtures);

describe('训练池终答一致性（产品写链反例）', () => {
  it('1) 同 KP 先 graded 再 insufficient_evidence：Mastery/LearningDay 完整不变（零写入），insufficient 仍留判分/作答记录', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答KP用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-kp-insuff');
    expect(CONTENT.length).toBeGreaterThan(500); // injected 证据满足 500+ 字符约定
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, '营造安全感');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q1 = await seedObjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, '情景1：对方沉默抱臂，你应该首先做什么？');
    const q2 = await seedObjectiveQuestion(client, pool, scaffold, kp.id, evidence, 2, '情景2：会议陷入僵局，你应该首先做什么？');
    const userId = scaffold.user.id;

    // 第一答（graded 正确）→ 产品链写入 Mastery / LearningDay
    const first = await gradePoolQuestion(client, userId, await loadQuestion(client, q1.id, userId), { answer: REFERENCE });
    expect(first).toMatchObject({ status: 'graded', score: 10, isCorrect: true });
    const masteryBefore = await masteryOf(client, userId, kp.id);
    expect(masteryBefore).toMatchObject({ appearanceCount: 1, correctCount: 1, consecutiveCorrect: 1, intervalReviewCount: 0 });
    const day = localDateFor('Asia/Shanghai');
    const dayBefore = await learningDayOf(client, userId, day);
    expect(dayBefore).toMatchObject({ answerCount: 1 });

    // 证据失活后同 KP 另一题作答 → insufficient_evidence（不计分）
    await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: { isActive: false } });
    const second = await gradePoolQuestion(client, userId, await loadQuestion(client, q2.id, userId), { answer: REFERENCE });
    expect(second).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null });
    // insufficient 保持现有语义：仍写判分/作答记录，但 score 为空
    expect(await gradeOf(client, userId, q2.id)).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null });
    const insuffRecord = (await recordsOf(client, userId, q2.id))[0];
    expect(insuffRecord).toMatchObject({ status: 'insufficient_evidence', score: null, isFinal: true });

    // 同 KP 的 Mastery / LearningDay 完整不变（updatedAt 相等证明零写入）
    expect(await masteryOf(client, userId, kp.id)).toEqual(masteryBefore);
    expect(await learningDayOf(client, userId, day)).toEqual(dayBefore);
    expect(await client.learningDay.count({ where: { userId } })).toBe(1);
  });

  it('2) 池普通题答错后同答/改答重放：Grade/PoolAnswerRecord/Review/Mastery 全部保持首答', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答重放用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-replay');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, '重放知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q = await seedObjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, '重放题：对方沉默时应该首先做什么？');
    const userId = scaffold.user.id;
    const question = await loadQuestion(client, q.id, userId);

    const first = await gradePoolQuestion(client, userId, question, { answer: WRONG_A });
    expect(first).toMatchObject({ answer: WRONG_A, score: 0, isCorrect: false, status: 'graded' });
    const gradeBefore = await gradeOf(client, userId, q.id);
    const recordBefore = (await recordsOf(client, userId, q.id))[0];
    const reviewBefore = await reviewOf(client, userId, q.id);
    const masteryBefore = await masteryOf(client, userId, kp.id);
    const dayBefore = await learningDayOf(client, userId, localDateFor('Asia/Shanghai'));
    expect(recordBefore).toMatchObject({ answer: WRONG_A, isFinal: true, reviewItemId: reviewBefore?.id ?? null });
    expect(reviewBefore).toMatchObject({ status: 'active', stage: 0, reviewCount: 0, lastAnswer: WRONG_A, lastResult: 'wrong' });
    expect(masteryBefore).toMatchObject({ appearanceCount: 1, correctCount: 0, consecutiveCorrect: 0 });
    expect(await client.poolAnswerRecord.count({ where: { userId } })).toBe(1);

    // 同答重放 → 返回首答
    const same = await gradePoolQuestion(client, userId, question, { answer: WRONG_A });
    expect(same).toEqual(first);
    // 改答重放 → 仍返回首答，绝不覆盖
    const changed = await gradePoolQuestion(client, userId, question, { answer: WRONG_B });
    expect(changed).toEqual(first);
    expect(changed.answer).toBe(WRONG_A);

    // 全部终态保持首答
    expect(await gradeOf(client, userId, q.id)).toEqual(gradeBefore);
    expect((await recordsOf(client, userId, q.id))[0]).toEqual(recordBefore);
    expect(await reviewOf(client, userId, q.id)).toEqual(reviewBefore);
    expect(await masteryOf(client, userId, kp.id)).toEqual(masteryBefore);
    expect(await learningDayOf(client, userId, localDateFor('Asia/Shanghai'))).toEqual(dayBefore);
    expect(await client.poolAnswerRecord.count({ where: { userId } })).toBe(1);
  });

  it('3) 不同答案并发终答：两调用结果一致，终态只落一条记录', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答并发用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-concurrent');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, '并发知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q = await seedObjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, '并发题：对方沉默时应该首先做什么？');
    const userId = scaffold.user.id;
    const question = await loadQuestion(client, q.id, userId);

    const settled = await Promise.allSettled([
      gradePoolQuestion(client, userId, question, { answer: WRONG_A }),
      gradePoolQuestion(client, userId, question, { answer: WRONG_B }),
    ]);
    const values = settled.map((result) => {
      expect(result.status).toBe('fulfilled');
      return (result as PromiseFulfilledResult<{ answer: string; score: number | null; status: string }>).value;
    });
    // 两调用一致：都返回获胜终答（同一答案、同一记录）
    expect(values[0].answer).toBe(values[1].answer);
    expect(values[0]).toEqual(values[1]);

    // 终态只落一条：PoolGradingRecord 唯一、PoolAnswerRecord 唯一（final）
    expect(await gradeOf(client, userId, q.id)).toMatchObject({ answer: values[0].answer, status: 'graded' });
    const records = await recordsOf(client, userId, q.id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ answer: values[0].answer, isFinal: true, status: 'graded' });
    // 错答入复习恰好一次，且 lastAnswer 为获胜答案
    expect(await reviewOf(client, userId, q.id)).toMatchObject({ stage: 0, reviewCount: 0, lastAnswer: values[0].answer });
    expect(await masteryOf(client, userId, kp.id)).toMatchObject({ appearanceCount: 1, correctCount: 0 });
    expect(await client.learningDay.count({ where: { userId } })).toBe(1);
  });

  it('4) 主观题成功判分后重放：grader 会 throw 也绝不调用 AI（AI 前 final guard）', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答主观重放用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-subjective-replay');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, '主观重放知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q = await seedSubjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, '主观重放题：请说明如何重建安全感。');
    const userId = scaffold.user.id;
    const question = await loadQuestion(client, q.id, userId);

    const first = await gradePoolQuestion(client, userId, question, { answer: '先暂停对话，重建共同目的与相互尊重。' }, successGrader, ai);
    expect(first).toMatchObject({ status: 'graded', score: 9, isCorrect: true });

    let graderCalls = 0;
    const explodingGrader: LearningAiGrader = async () => {
      graderCalls += 1;
      throw new Error('重放 grader 不应被调用');
    };
    const replay = await gradePoolQuestion(client, userId, question, { answer: '换一个完全不同的答案也不该触发 AI。' }, explodingGrader, ai);
    expect(graderCalls).toBe(0);
    expect(replay).toEqual(first);
    expect(await client.poolAnswerRecord.count({ where: { userId, poolQuestionId: q.id } })).toBe(1);
    expect(await client.poolGradingRecord.count({ where: { userId, poolQuestionId: q.id } })).toBe(1);
  });

  it('5) 主观题 grader 失败但并发另一终答已落地：catch 回落返回现有 grade，不落 grading_failed', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答catch用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-catch-fallback');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, 'catch知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q = await seedSubjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, 'catch题：请说明如何重建安全感。');
    const userId = scaffold.user.id;
    const question = await loadQuestion(client, q.id, userId);
    const CONCURRENT_ANSWER = '并发终答B：先暂停并重建安全感。';

    const outerGrader: LearningAiGrader = async () => {
      // grader 窗口内让另一终答经产品链先落地（不同答案），随后本 AI 调用失败
      const concurrent = await gradePoolQuestion(client, userId, question, { answer: CONCURRENT_ANSWER }, successGrader, ai);
      expect(concurrent.status).toBe('graded');
      throw new Error('AI 评分服务暂时不可用');
    };
    const response = await gradePoolQuestion(client, userId, question, { answer: '原始作答A：随便写的内容。' }, outerGrader, ai);
    // catch 分支发现终答已存在 → 返回现有 grade 而不是抛错
    expect(response).toMatchObject({ status: 'graded', answer: CONCURRENT_ANSWER, score: 9 });
    // grading_failed 未落库：唯一记录就是并发落地的终答
    expect(await gradeOf(client, userId, q.id)).toMatchObject({ status: 'graded', answer: CONCURRENT_ANSWER });
    expect(await client.poolGradingRecord.count({ where: { userId, poolQuestionId: q.id } })).toBe(1);
    const records = await recordsOf(client, userId, q.id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ answer: CONCURRENT_ANSWER, isFinal: true });
    expect(await masteryOf(client, userId, kp.id)).toMatchObject({ appearanceCount: 1, correctCount: 1 });
    // score 9 ≥ 7：不入复习
    expect(await client.reviewItem.count({ where: { userId } })).toBe(0);
  });

  it('6) 评分进行中证据失活/哈希变化：tx fresh evidence 降级 insufficient_evidence，不污染 Mastery/LearningDay/Review', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答inflight用户');
    const e1 = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-inflight-deactivate');
    const e2 = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-inflight-hash');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, e1.id, 'inflight知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q1 = await seedSubjectiveQuestion(client, pool, scaffold, kp.id, e1, 1, 'inflight失活题：请说明如何重建安全感。');
    const q2 = await seedSubjectiveQuestion(client, pool, scaffold, kp.id, e2, 2, 'inflight改哈希题：请说明如何重建安全感。');
    const userId = scaffold.user.id;

    // grader 返回成功前使证据失效（失活 / 哈希漂移）——模拟评分进行中证据被停用
    const inflightGrader: LearningAiGrader = async ({ prompt, evidence }) => {
      if (prompt.includes('失活')) await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: { isActive: false } });
      if (prompt.includes('改哈希')) await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: { contentHash: sha256('evidence-inflight-hash-rotated') } });
      return { status: 'graded', score: 9, rationale: '作答覆盖了证据中的核心依据，表述准确完整。', evidenceId: evidence.id, dimensionScores: {} };
    };
    for (const q of [q1, q2]) {
      const response = await gradePoolQuestion(client, userId, await loadQuestion(client, q.id, userId), { answer: '先暂停对话，重建共同目的与相互尊重。' }, inflightGrader, ai);
      expect(response).toMatchObject({ status: 'insufficient_evidence', score: null, isCorrect: null });
    }

    // 不污染：Mastery 从未创建、LearningDay 为零、无复习入队
    expect(await client.knowledgeMastery.count({ where: { userId, knowledgePointId: kp.id } })).toBe(0);
    expect(await client.learningDay.count({ where: { userId } })).toBe(0);
    expect(await client.reviewItem.count({ where: { userId } })).toBe(0);
    // 现有语义：insufficient 仍写判分/作答记录（isFinal、score 空）
    const records = [...(await recordsOf(client, userId, q1.id)), ...(await recordsOf(client, userId, q2.id))];
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.status === 'insufficient_evidence' && record.score === null && record.isFinal)).toBe(true);
  });

  it('7) 同日终答后复习：证据有效时当日显式 Review 只返回既有 grade；证据失效则 paused+422 且一切保持首答', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答同日复习用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-sameday-review');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, '同日复习知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q = await seedObjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, '同日复习题：对方沉默时应该首先做什么？');
    const userId = scaffold.user.id;
    const question = await loadQuestion(client, q.id, userId);

    const first = await gradePoolQuestion(client, userId, question, { answer: WRONG_A });
    expect(first).toMatchObject({ status: 'graded', isCorrect: false });
    const item = await reviewOf(client, userId, q.id);
    expect(item).toMatchObject({ status: 'active', stage: 0, reviewCount: 0 });
    const gradeBefore = await gradeOf(client, userId, q.id);
    const recordBefore = (await recordsOf(client, userId, q.id))[0];
    const masteryBefore = await masteryOf(client, userId, kp.id);
    const dayBefore = await learningDayOf(client, userId, localDateFor('Asia/Shanghai'));

    // 当日显式 Review（证据仍有效）：当日守卫 → 返回既有 grade，不推进复习
    const sameDayReview = await answerPoolReviewItem(client, scaffold.user, item!, { answer: REFERENCE });
    expect(sameDayReview).toEqual(first);
    expect(await reviewOf(client, userId, q.id)).toMatchObject({ stage: 0, reviewCount: 0 });
    expect(await client.poolAnswerRecord.count({ where: { userId, poolQuestionId: q.id } })).toBe(1);

    // 证据失效 → 复习作答 paused + 422
    await client.bookEvidenceChunk.update({ where: { id: evidence.id }, data: { isActive: false } });
    const failure = await answerPoolReviewItem(client, scaffold.user, item!, { answer: REFERENCE }).catch((error) => error);
    expect(failure).toBeInstanceOf(LearningRequestError);
    expect(failure.statusCode).toBe(422);
    expect(failure.message).toBe('原书依据已失效');
    const paused = await reviewOf(client, userId, q.id);
    expect(paused).toMatchObject({ status: 'paused', pauseReason: '原书依据已失效', stage: 0, reviewCount: 0, lastAnswer: WRONG_A });
    // 首答终态完全未被覆盖
    expect(await gradeOf(client, userId, q.id)).toEqual(gradeBefore);
    expect((await recordsOf(client, userId, q.id))[0]).toEqual(recordBefore);
    expect(await masteryOf(client, userId, kp.id)).toEqual(masteryBefore);
    expect(await learningDayOf(client, userId, localDateFor('Asia/Shanghai'))).toEqual(dayBefore);
  });

  it('8) 次日显式 Review 正常推进 2-4-7-14；普通跨日重答不覆盖首答历史；同日二次 Review 不重复推进', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答次日复习用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-nextday-review');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, '次日复习知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q = await seedObjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, '次日复习题：对方沉默时应该首先做什么？');
    const userId = scaffold.user.id;

    // 受控时钟1（injected）：UTC-11 落首答
    await client.learningProfile.update({ where: { userId }, data: { timezone: 'Pacific/Midway' } });
    const day1 = localDateFor('Pacific/Midway');
    const question = await loadQuestion(client, q.id, userId);
    const first = await gradePoolQuestion(client, userId, question, { answer: WRONG_A });
    expect(first).toMatchObject({ status: 'graded', isCorrect: false });
    const day1Record = (await recordsOf(client, userId, q.id))[0];
    expect(day1Record.localDate).toBe(day1);
    const item = await reviewOf(client, userId, q.id);
    expect(item).toMatchObject({ stage: 0, nextReviewDate: nextReviewDate(day1, 0) });

    // 受控时钟2（injected）：UTC+14 恒比 UTC-11 晚至少一天 → 次日显式 Review 正常推进
    await client.learningProfile.update({ where: { userId }, data: { timezone: 'Pacific/Kiritimati' } });
    const day2 = localDateFor('Pacific/Kiritimati');
    expect(day2 > day1).toBe(true);
    const review = await answerPoolReviewItem(client, scaffold.user, item!, { answer: REFERENCE });
    expect(review).toMatchObject({ status: 'graded', score: 10, isCorrect: true, answer: REFERENCE });
    const itemAfter = await reviewOf(client, userId, q.id);
    expect(itemAfter).toMatchObject({ stage: 1, reviewCount: 1, consecutiveCorrect: 1, lastResult: 'correct', lastAnswer: REFERENCE, nextReviewDate: nextReviewDate(day2, 1), status: 'active' });
    const records = await recordsOf(client, userId, q.id);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ localDate: day1, answer: WRONG_A, score: 0 }); // 首答历史不被覆盖
    expect(records[1]).toMatchObject({ localDate: day2, answer: REFERENCE, score: 10, isFinal: true, reviewItemId: item?.id });
    expect(await masteryOf(client, userId, kp.id)).toMatchObject({ appearanceCount: 2, correctCount: 1, intervalReviewCount: 1, consecutiveCorrect: 1, lastAnsweredDate: day2 });
    expect(await client.learningDay.count({ where: { userId } })).toBe(2);

    // 普通跨日重答（非复习）：any-date 守卫 → 不覆盖、不新增、不推进
    const gradeAfterReview = await gradeOf(client, userId, q.id);
    const crossDay = await gradePoolQuestion(client, userId, question, { answer: '改答试图覆盖首答历史。' });
    expect(crossDay.answer).toBe(REFERENCE); // 返回库内既有终答，而非本次输入
    expect(crossDay.score).toBe(10);
    expect(await client.poolAnswerRecord.count({ where: { userId, poolQuestionId: q.id } })).toBe(2);
    expect(await gradeOf(client, userId, q.id)).toEqual(gradeAfterReview);
    expect(await reviewOf(client, userId, q.id)).toEqual(itemAfter);

    // 次日当日再次显式 Review：当日守卫生效 → 返回既有 grade，不重复推进
    const replay = await answerPoolReviewItem(client, scaffold.user, itemAfter!, { answer: REFERENCE });
    expect(replay).toEqual(review);
    expect(await reviewOf(client, userId, q.id)).toEqual(itemAfter);
    expect(await client.poolAnswerRecord.count({ where: { userId, poolQuestionId: q.id } })).toBe(2);
  });

  it('9) 受控双主观并发（一个 success 一个 throw）：终态一致只一条 graded 记录，grading_failed 不留残留', async () => {
    const { client } = await learningFixture();
    const scaffold = await seedScaffold(client, '池终答双并发用户');
    const evidence = await seedEvidence(client, scaffold.source.id, scaffold.chapter.id, 'evidence-dual-concurrent');
    const kp = await seedKnowledgePoint(client, scaffold.book.id, evidence.id, '双并发知识点');
    const pool = await seedPool(client, scaffold.user.id, scaffold.book.id);
    const q = await seedSubjectiveQuestion(client, pool, scaffold, kp.id, evidence, 1, '双并发题：请说明如何重建安全感。');
    const userId = scaffold.user.id;
    const question = await loadQuestion(client, q.id, userId);
    const SUCCESS_ANSWER = '成功作答：先暂停并重建安全感。';

    let releaseSuccess!: () => void;
    const successGate = new Promise<void>((resolve) => { releaseSuccess = resolve; });
    const gatedSuccessGrader: LearningAiGrader = async (request) => {
      await successGate;
      return successGrader(request);
    };
    const failingGrader: LearningAiGrader = async () => {
      throw new Error('主观评分暂时失败');
    };

    const successAttempt = gradePoolQuestion(client, userId, question, { answer: SUCCESS_ANSWER }, gatedSuccessGrader, ai);
    const failedAttempt = gradePoolQuestion(client, userId, question, { answer: '失败作答：随便写的内容。' }, failingGrader, ai);
    // 立即挂接 settle 处理器（失败路径会在放行前先 reject，延迟挂接会产生 unhandled rejection）
    const settledBoth = Promise.allSettled([successAttempt, failedAttempt]);

    // 确定性顺序：等失败路径的 grading_failed 经产品链落库后，再放行成功路径
    let failedRow: { status: string } | null = null;
    for (let index = 0; index < 500 && !failedRow; index += 1) {
      const row = await gradeOf(client, userId, q.id);
      if (row?.status === 'grading_failed') failedRow = row;
      else await sleep(10);
    }
    expect(failedRow).toMatchObject({ status: 'grading_failed' }); // catch 中间态确实落过库
    releaseSuccess();

    const [successResult, failedResult] = await settledBoth;
    expect(successResult.status).toBe('fulfilled');
    expect((successResult as PromiseFulfilledResult<{ answer: string; status: string; score: number | null }>).value).toMatchObject({ status: 'graded', answer: SUCCESS_ANSWER, score: 9 });
    expect(failedResult.status).toBe('rejected');
    expect((failedResult as PromiseRejectedResult).reason).toMatchObject({ message: '主观评分暂时失败' });

    // 终态一致：成功路径覆盖 grading_failed，唯一 graded 记录 + 唯一终答
    expect(await gradeOf(client, userId, q.id)).toMatchObject({ status: 'graded', answer: SUCCESS_ANSWER });
    expect(await client.poolGradingRecord.count({ where: { userId, poolQuestionId: q.id } })).toBe(1);
    const records = await recordsOf(client, userId, q.id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ answer: SUCCESS_ANSWER, score: 9, isFinal: true });
    expect(await masteryOf(client, userId, kp.id)).toMatchObject({ appearanceCount: 1, correctCount: 1 });
    expect(await client.reviewItem.count({ where: { userId } })).toBe(0);
  });
});
