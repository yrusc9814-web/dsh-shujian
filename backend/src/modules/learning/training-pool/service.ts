import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { LearningRequestError } from '../errors.js';
import { eligibleEvidence } from '../service.js';
import type { LearningAiClient } from '../ai-client.js';
import { enrichBookMetadata } from './book-metadata.js';
import { generatePoolBatch, poolReviewEvidenceIds, type PoolGeneratedQuestion } from './generator.js';

export type LearningAiClientFactory = () => Promise<LearningAiClient | null>;

/**
 * 训练池任务状态机（照抄 BookImport worker 模式）。
 *
 * status: queued → generating → ready / partial / failed
 * - claim（queued→generating + claimToken + heartbeat）
 * - 每批落库后更新 readyCount + heartbeat
 * - 崩溃恢复：recoverStalePools 把 heartbeat 过期的 generating 任务重置为 queued，从 readyCount 续跑
 * - regenerate：失败重试 / 续跑 / 池耗尽后重开
 *
 * 无 AI 配置时：任务立即转 failed，lastError 写明「尚未配置 AI」，可被 regenerate 重试。
 */

export const POOL_STATUS = {
  queued: 'queued',
  generating: 'generating',
  ready: 'ready',
  partial: 'partial',
  failed: 'failed',
} as const;

const ACTIVE_POOL_STATUSES = [POOL_STATUS.queued, POOL_STATUS.generating, POOL_STATUS.partial, POOL_STATUS.ready];

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'P2002');
}

export const POOL_CLAIM_TTL_MS = 120_000;
export const POOL_TARGET_COUNT = 30;
const RECOVERY_INTERVAL_MS = 30_000;
const RECOVERY_INTERVAL_MIN_MS = 5_000;

// 每个数据库连接只允许一个恢复循环；测试会反复注册路由，不能叠加定时器。
const periodicRecoveryClients = new WeakSet<object>();

export interface TrainingPoolServiceOptions {
  claimTtlMs?: number;
  /** 覆盖默认目标题数（测试用） */
  targetCount?: number;
}

export class TrainingPoolService {
  readonly workerId: string;
  private readonly targetCount: number;
  private readonly pendingPoolIds = new Set<string>();
  private draining = false;

  /**
   * The queue owns lifecycle only. Its composition boundary supplies a client
   * factory; this class never resolves URLs, keys, profiles, or credentials.
   */
  constructor(
    private readonly prisma: PrismaClient,
    private readonly clientFactory: LearningAiClientFactory,
    private readonly options: TrainingPoolServiceOptions = {},
  ) {
    this.workerId = randomUUID();
    this.targetCount = options.targetCount ?? POOL_TARGET_COUNT;
    if (typeof clientFactory !== 'function') throw new TypeError('TrainingPoolService requires an injected AI client factory.');
  }

  /**
   * 同一服务实例只有一个 drain：无论导入、恢复还是存量回填一次入队多少书，
   * processTask 都严格 await 前一任务结束后才会 claim 下一任务（concurrency=1）。
   */
  private scheduleProcess(poolId: string) {
    this.pendingPoolIds.add(poolId);
    if (this.draining) return;
    this.draining = true;
    void this.drainScheduledPools();
  }

  private async drainScheduledPools() {
    try {
      while (this.pendingPoolIds.size) {
        const poolId = this.pendingPoolIds.values().next().value as string;
        this.pendingPoolIds.delete(poolId);
        try {
          await this.processTask(poolId);
        } catch {
          // processTask 已将可预期失败写为池的友好 lastError；调度循环继续处理下一本书。
        }
      }
    } finally {
      this.draining = false;
      if (this.pendingPoolIds.size) this.scheduleProcess(this.pendingPoolIds.values().next().value as string);
    }
  }

  private claimTtlMs() {
    return this.options.claimTtlMs ?? POOL_CLAIM_TTL_MS;
  }

  /** 导入完成钩子：显式取得共享 client；简介失败不影响训练池入队。 */
  async enqueueFromImport(userId: string, book: { id: string; title: string; authors: string[] }) {
    const client = await this.clientFactory();
    if (client) {
      // 简介生成失败仅标记 metadata 未生成，绝不抛错
      await enrichBookMetadata(this.prisma, client, book).catch(() => undefined);
    }
    await this.enqueue(userId, book.id);
  }

  async enqueue(userId: string, bookId: string) {
    const existing = await this.prisma.bookTrainingPool.findFirst({ where: { userId, bookId, status: { in: ACTIVE_POOL_STATUSES } }, orderBy: { createdAt: 'desc' } });
    // 每书至多一个 active 池（queued/generating/partial/ready 复用；failed 允许重建重试）。
    if (existing) return existing;
    try {
      const pool = await this.prisma.bookTrainingPool.create({ data: { userId, bookId, status: POOL_STATUS.queued, targetCount: this.targetCount } });
      this.scheduleProcess(pool.id);
      return pool;
    } catch (error) {
      // 部分唯一索引是并发闸门；另一请求已创建 active 池时复读并保持幂等。
      if (!isUniqueConstraintError(error)) throw error;
      const concurrent = await this.prisma.bookTrainingPool.findFirst({ where: { userId, bookId, status: { in: ACTIVE_POOL_STATUSES } }, orderBy: { createdAt: 'desc' } });
      if (!concurrent) throw error;
      return concurrent;
    }
  }

  /** 失败重试 / 续跑 / 池耗尽后重开。返回 202 + poolId。 */
  async regenerate(userId: string, bookId: string) {
    const existing = await this.prisma.bookTrainingPool.findFirst({ where: { userId, bookId }, orderBy: { createdAt: 'desc' } });
    const continuable = new Set<string>([POOL_STATUS.queued, POOL_STATUS.generating, POOL_STATUS.partial, POOL_STATUS.failed]);
    if (existing && continuable.has(existing.status)) {
      // 续跑/重试：重置为 queued，保留 readyCount（processTask 以实际题目数自愈）
      const updated = await this.prisma.bookTrainingPool.update({ where: { id: existing.id }, data: { status: POOL_STATUS.queued, claimToken: null, claimedAt: null, heartbeatAt: null, lastError: null } });
      this.scheduleProcess(existing.id);
      return { id: updated.id };
    }
    // 池耗尽（ready）或不存在：保留重开语义，但先释放旧 ready 池的 active 槽位。
    if (existing?.status === POOL_STATUS.ready) {
      await this.prisma.bookTrainingPool.updateMany({ where: { id: existing.id, status: POOL_STATUS.ready }, data: { status: POOL_STATUS.failed, lastError: null } });
    }
    // 部分唯一索引防止并发 regenerate 重复建池。
    try {
      const pool = await this.prisma.bookTrainingPool.create({ data: { userId, bookId, status: POOL_STATUS.queued, targetCount: this.targetCount } });
      this.scheduleProcess(pool.id);
      return { id: pool.id };
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const concurrent = await this.prisma.bookTrainingPool.findFirst({ where: { userId, bookId, status: { in: ACTIVE_POOL_STATUSES } }, orderBy: { createdAt: 'desc' } });
      if (!concurrent) throw error;
      this.scheduleProcess(concurrent.id);
      return { id: concurrent.id };
    }
  }

  async getStatus(userId: string, bookId: string) {
    return this.prisma.bookTrainingPool.findFirst({ where: { userId, bookId }, orderBy: { createdAt: 'desc' } });
  }

  async recoverStalePools() {
    const threshold = new Date(Date.now() - this.claimTtlMs());
    await this.prisma.bookTrainingPool.updateMany({ where: { status: POOL_STATUS.generating, heartbeatAt: { lt: threshold } }, data: { status: POOL_STATUS.queued, claimToken: null, claimedAt: null, heartbeatAt: null } });
    await this.enqueueMissingPoolsForEligibleBooks();
    const queued = await this.prisma.bookTrainingPool.findMany({ where: { status: POOL_STATUS.queued }, orderBy: { createdAt: 'asc' }, select: { id: true } });
    for (const item of queued) this.scheduleProcess(item.id);
  }

  /**
   * 启动恢复时为存量书补池。候选书必须拥有和 practice-books 相同的可学习证据，
   * 且该用户从未有过任何池（包括 failed）；因此失败池不会在后续启动时自动重试。
   */
  async enqueueMissingPoolsForEligibleBooks() {
    const candidates = await this.prisma.bookEvidenceChunk.findMany({
      where: {
        kind: 'text_chunk',
        isActive: true,
        allowedForLearning: true,
        content: { not: null },
        contentHash: { not: null },
        chapterId: { not: null },
        source: { OR: [{ grade: { in: ['A', 'B'] } }, { type: 'local' }] },
      },
      select: {
        source: {
          select: {
            edition: {
              select: {
                book: { select: { id: true, userId: true } },
              },
            },
          },
        },
      },
    });
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const book = candidate.source.edition.book;
      if (!book.userId || seen.has(book.id)) continue;
      seen.add(book.id);
      const hasAnyPool = await this.prisma.bookTrainingPool.findFirst({ where: { userId: book.userId, bookId: book.id }, select: { id: true } });
      if (!hasAnyPool) await this.enqueue(book.userId, book.id);
    }
  }

  startPeriodicRecovery(intervalMs: number = RECOVERY_INTERVAL_MS) {
    if (periodicRecoveryClients.has(this.prisma)) return;
    periodicRecoveryClients.add(this.prisma);
    const timer = setInterval(() => { void this.recoverStalePools().catch(() => undefined); }, Math.max(RECOVERY_INTERVAL_MIN_MS, intervalMs));
    timer.unref?.();
    void this.recoverStalePools().catch(() => undefined);
  }

  private async claim(id: string) {
    const token = `${this.workerId}:${randomUUID()}`;
    const now = new Date();
    const result = await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.queued }, data: { status: POOL_STATUS.generating, claimToken: token, claimedAt: now, heartbeatAt: now, startedAt: now, attempt: { increment: 1 } } });
    return result.count ? token : null;
  }

  private async heartbeat(id: string, token: string) {
    const result = await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.generating, claimToken: token }, data: { heartbeatAt: new Date() } });
    return result.count > 0;
  }

  async processTask(id: string) {
    const token = await this.claim(id);
    if (!token) return;
    const fail = async (lastError: string) => {
      await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.generating, claimToken: token }, data: { status: POOL_STATUS.failed, lastError, completedAt: new Date(), heartbeatAt: null, claimToken: null } });
    };
    /* MINOR-3：claim 之后的全部工作（含 Runtime / Vault 配置读取与前置读库）都必须在同一个
       错误处理范围内。此前配置读取在核心 try 之外抛错（凭据文件损坏、Vault 解密失败、默认
       Profile 读库异常等），drain 把异常吞掉 → 任务停在 generating 且没有 lastError →
       stale recovery 重置为 queued → 无限静默重试。现在任何此类失败都进入明确 failed，
       并把原始失败原因写进可诊断的 lastError；正常 stale recovery 行为不变。 */
    let setupPhase = true;
    try {
      // 任务开始时冻结一次显式 client（无可用 client → 池任务 failed）。
      const client = await this.clientFactory();
      if (!client) {
        await fail('尚未配置 AI。请先在设置中配置模型并保存，再点击“重新生成”。');
        return;
      }
      const pool = await this.prisma.bookTrainingPool.findUnique({ where: { id } });
      if (!pool) return;
      // 自愈：以实际题目数为准（崩溃后重启续跑）
      const readyCount = await this.prisma.poolQuestion.count({ where: { poolId: id } });
      if (readyCount !== pool.readyCount) {
        const repaired = await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.generating, claimToken: token }, data: { readyCount } });
        if (!repaired.count) return;
      }
      const target = pool.targetCount;
      if (readyCount >= target) {
        await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.generating, claimToken: token }, data: { status: POOL_STATUS.ready, readyCount, completedAt: new Date(), heartbeatAt: null, claimToken: null } });
        return;
      }
      const evidence = await eligibleEvidence(this.prisma, pool.bookId, pool.userId);
      if (!evidence.length) {
        await fail('该书没有可用于出题的有效正文证据。');
        return;
      }
      const profile = await this.prisma.learningProfile.findUnique({ where: { userId: pool.userId } });
      const timezone = profile?.timezone ?? 'Asia/Shanghai';
      const reviewEvidenceIds = await poolReviewEvidenceIds(this.prisma, pool.userId, pool.bookId, timezone);
      const reviewTarget = Math.min(Math.round(target * 0.2), reviewEvidenceIds.length);
      const subjectiveTarget = Math.max(1, Math.round(target * 0.2));
      const subjectiveReady = await this.prisma.poolQuestion.count({ where: { poolId: id, scoringRule: 'manual_reference' } });
      const sourceGrades = new Map(evidence.map((item) => [item.id, item.sourceGrade]));
      const usedScenarios: string[] = [];

      let ready = readyCount;
      let subjectiveRemaining = Math.max(0, subjectiveTarget - subjectiveReady);
      let phase: 'review' | 'new' = reviewTarget > 0 ? 'review' : 'new';
      const maxAttempts = Math.max(Math.ceil((target - ready) / 2) * 4, 12);
      let attempts = 0;
      setupPhase = false;
      while (ready < target && attempts < maxAttempts) {
        attempts += 1;
        const batch = await generatePoolBatch(this.prisma, client, pool.bookId, evidence, {
          needed: Math.min(2, target - ready),
          subjectiveNeeded: subjectiveRemaining > 0 ? 1 : 0,
          reviewEvidenceIds,
          forceReview: phase === 'review',
          existingScenarios: usedScenarios,
        });
        if (batch.length) {
          ready += await this.persistBatch(pool, batch, ready, sourceGrades, token);
          const subjectiveCount = batch.filter((question) => question.scoringRule === 'manual_reference').length;
          subjectiveRemaining = Math.max(0, subjectiveRemaining - subjectiveCount);
        } else if (phase === 'review') {
          phase = 'new'; // 复习题素材不足，切回新题，不再要求复习配比
        }
        if (phase === 'review' && ready >= reviewTarget) phase = 'new';
        if (!(await this.heartbeat(id, token))) throw new LearningRequestError('池任务已被回收', 409);
      }
      if (ready >= target) {
        await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.generating, claimToken: token }, data: { status: POOL_STATUS.ready, readyCount: ready, completedAt: new Date(), heartbeatAt: null, claimToken: null } });
      } else if (ready > 0) {
        await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.generating, claimToken: token }, data: { status: POOL_STATUS.partial, readyCount: ready, lastError: '题目生成未达目标数量，可点击“重新生成”继续。', heartbeatAt: null, claimToken: null } });
      } else {
        await fail('AI 生成题目失败，可点击“重新生成”重试。');
      }
    } catch (error) {
      const recovered = error instanceof LearningRequestError && error.statusCode === 409;
      if (!recovered) {
        const readyNow = await this.prisma.poolQuestion.count({ where: { poolId: id } });
        const code = error instanceof LearningRequestError ? `LEARNING_${error.statusCode}` : 'AI_SERVICE_FAILED';
        const rawMessage = error instanceof Error ? error.message : String(error);
        const lastError = setupPhase ? `AI 配置读取失败：${rawMessage}` : 'AI 生成失败，请稍后重试。';
        if (setupPhase) {
          console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'training-pool-setup-failed', code, poolId: id, workerId: this.workerId, status: readyNow > 0 ? POOL_STATUS.partial : POOL_STATUS.failed }));
        }
        await this.prisma.bookTrainingPool.updateMany({ where: { id, status: POOL_STATUS.generating, claimToken: token }, data: { status: readyNow > 0 ? POOL_STATUS.partial : POOL_STATUS.failed, readyCount: readyNow, lastError, ...(readyNow === 0 ? { completedAt: new Date() } : {}), heartbeatAt: null, claimToken: null } });
      }
    }
  }

  private async persistBatch(pool: any, batch: PoolGeneratedQuestion[], ready: number, sourceGrades: Map<string, string>, token: string) {
    return this.prisma.$transaction(async (tx) => {
      // Fencing 校验与题目写入、readyCount 推进必须属于同一事务。失去 claim 的 worker
      // 直接放弃整批，避免恢复后的新 worker 与 stale worker 交叉写题或推进计数。
      const owned = await tx.bookTrainingPool.findFirst({ where: { id: pool.id, status: POOL_STATUS.generating, claimToken: token }, select: { id: true } });
      if (!owned) return 0;
      let created = 0;
      for (let index = 0; index < batch.length; index += 1) {
        const question = batch[index];
        await tx.poolQuestion.create({
          data: {
            poolId: pool.id,
            bookId: pool.bookId,
            chapterId: question.chapterId,
            evidenceId: question.evidenceId,
            evidenceHash: question.evidenceHash,
            sourceGrade: sourceGrades.get(question.evidenceId) ?? null,
            knowledgePointId: question.knowledgePointId,
            isReview: question.isReview,
            sequence: ready + index + 1,
            type: question.type,
            category: question.category,
            scenario: question.scenario ?? null,
            prompt: question.prompt,
            options: JSON.stringify(question.options),
            optionExplanations: JSON.stringify(question.optionExplanations),
            referenceAnswer: question.referenceAnswer,
            explanation: question.explanation,
            commonMistake: null,
            scoringRule: question.scoringRule,
            difficulty: question.difficulty,
            sourceChunkIds: null,
            sourceQuotes: question.sourceQuotes ? JSON.stringify(question.sourceQuotes) : null,
          },
        });
        created += 1;
      }
      if (created) {
        const progressed = await tx.bookTrainingPool.updateMany({ where: { id: pool.id, status: POOL_STATUS.generating, claimToken: token }, data: { readyCount: ready + created } });
        if (!progressed.count) throw new LearningRequestError('池任务已被回收', 409);
      }
      return created;
    });
  }
}
