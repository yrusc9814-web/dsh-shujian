import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Prisma, PrismaClient } from '@prisma/client';
import { evidenceHash, normalizeEvidenceText, planEvidenceChunks } from '../books/evidence.js';
import { defaultImportLimits, type ImportLimits } from './options.js';
import { createImportStorage, deleteStored, promoteOriginal, restoreOriginal, storeCover, absolute, type ImportStorage } from './storage.js';
import { parseTxt, type ParsedBook } from './text.js';
import { parseEpub, type ParsedEpub } from './epub.js';
import { BookImportError, userMessage } from './errors.js';

export type UploadCandidate = { originalFileName: string; relativePath: string; fileHash: string; fileSize: number; fileType: 'txt' | 'epub' };
export type BookImportServiceOptions = {
  storage?: ImportStorage;
  limits?: ImportLimits;
  workerId?: string;
  /** When set, recovery and claim stay inside this owner. HTTP queries still pass the same userId. */
  ownerScope?: string;
  onImportCompleted?: (userId: string, book: { id: string; title: string; authors: string[] }) => void | Promise<void>;
};

const json = (value: unknown) => JSON.stringify(value);
const normalize = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase();
const normalizedAuthors = (authors: string[]) => [...new Set(authors.map(normalize).filter(Boolean))].sort();
const authorsMatch = (stored: string, incoming: string[]) => JSON.stringify(normalizedAuthors(JSON.parse(stored))) === JSON.stringify(normalizedAuthors(incoming));
const safeType = (name: string) => name.toLowerCase().endsWith('.txt') ? 'txt' : name.toLowerCase().endsWith('.epub') ? 'epub' : null;

// 每个数据库连接只允许一个恢复循环；测试会反复注册路由，不能叠加定时器。
const periodicRecoveryClients = new WeakSet<object>();
const RECOVERY_INTERVAL_MS = 30_000;
const RECOVERY_INTERVAL_MIN_MS = 5_000;

type TrackedTask = { promise: Promise<void>; running: boolean };

function publicImport(item: any) {
  return {
    id: item.id,
    originalFileName: item.originalFileName,
    fileType: item.fileType,
    fileSize: item.fileSize,
    status: item.status,
    progress: item.progress,
    attempt: item.attempt,
    detectedEncoding: item.detectedEncoding,
    chapterCount: item.chapterCount,
    evidenceCount: item.evidenceCount,
    characterCount: item.characterCount,
    warnings: JSON.parse(item.warningJson),
    failureCode: item.failureCode,
    failureMessage: item.failureMessage,
    book: item.book ? { id: item.book.id, title: item.book.title, authors: JSON.parse(item.book.authors) } : null,
    duplicateOfImportId: item.duplicateOfImportId,
    createdAt: item.createdAt,
    startedAt: item.startedAt,
    completedAt: item.completedAt,
  };
}

export class BookImportService {
  readonly storage: ImportStorage;
  readonly limits: ImportLimits;
  readonly workerId: string;
  readonly ownerScope: string | undefined;
  readonly onImportCompleted: ((userId: string, book: { id: string; title: string; authors: string[] }) => void | Promise<void>) | undefined;
  private accepting = true;
  private deletion: Promise<void> = Promise.resolve();
  private releaseDeletion: (() => void) | null = null;
  private recoveryTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryRound: Promise<void> | null = null;
  private readonly tasks = new Map<string, TrackedTask>();
  constructor(private readonly prisma: PrismaClient, options: BookImportServiceOptions = {}) {
    this.storage = options.storage ?? createImportStorage('data/imports');
    this.limits = options.limits ?? defaultImportLimits;
    this.workerId = options.workerId ?? randomUUID();
    this.ownerScope = options.ownerScope;
    this.onImportCompleted = options.onImportCompleted;
  }

  /** False after stop: new uploads, retries and claims are refused. */
  get isAccepting() {
    return this.accepting;
  }

  private launch(id: string) {
    const current = this.tasks.get(id);
    if (current?.running) return current.promise;
    const tracked: TrackedTask = { promise: Promise.resolve(), running: true };
    tracked.promise = this.processTask(id).catch(() => undefined).finally(() => { tracked.running = false; });
    this.tasks.set(id, tracked);
    return tracked.promise;
  }

  private scopedUserId(userId: string) {
    if (this.ownerScope && userId !== this.ownerScope) throw new BookImportError('IMPORT_NOT_FOUND');
    return userId;
  }

  async createTask(userId: string, candidate: UploadCandidate) {
    if (!this.accepting) throw new BookImportError('IMPORT_IN_PROGRESS', '导入服务正在停止，不能接收新文件');
    const ownerId = this.scopedUserId(userId);
    const task = await this.prisma.bookImport.create({ data: { userId: ownerId, originalFileName: candidate.originalFileName, fileType: candidate.fileType, fileSize: candidate.fileSize, fileHash: candidate.fileHash, internalFilePath: candidate.relativePath } });
    if (this.accepting) this.launch(task.id);
    return publicImport(task);
  }

  async list(userId: string) {
    const ownerId = this.scopedUserId(userId);
    const items = await this.prisma.bookImport.findMany({ where: { userId: ownerId }, include: { book: true }, orderBy: { createdAt: 'desc' }, take: 100 });
    return items.map(publicImport);
  }

  async get(userId: string, id: string) {
    const ownerId = this.scopedUserId(userId);
    const item = await this.prisma.bookImport.findFirst({ where: { id, userId: ownerId }, include: { book: true } });
    return item ? publicImport(item) : null;
  }

  async getBookDetails(userId: string, bookId: string) {
    const ownerId = this.scopedUserId(userId);
    const book = await this.prisma.book.findFirst({
      where: { id: bookId, userId: ownerId },
      include: { editions: { include: { chapters: { orderBy: [{ orderIndex: 'asc' }, { number: 'asc' }] }, sources: { include: { evidence: { where: { kind: 'text_chunk', isActive: true }, select: { id: true } } } } } } },
    });
    if (!book) return null;
    const latestImport = await this.prisma.bookImport.findFirst({ where: { bookId, userId: ownerId, status: 'completed' }, orderBy: { completedAt: 'desc' } });
    return {
      id: book.id,
      title: book.title,
      authors: JSON.parse(book.authors),
      language: book.language,
      coverImportId: latestImport?.coverPath ? latestImport.id : null,
      chapters: book.editions.flatMap((edition) => edition.chapters.map((chapter) => ({ id: chapter.id, editionId: edition.id, number: chapter.number, title: chapter.title }))),
      evidenceCount: book.editions.flatMap((edition) => edition.sources).reduce((count, source) => count + source.evidence.length, 0),
      allowedForLearning: book.editions.some((edition) => edition.sources.some((source) => source.type === 'local' && source.evidence.length > 0)),
      warnings: latestImport ? JSON.parse(latestImport.warningJson) : [],
    };
  }

  async getCover(userId: string, id: string) {
    const ownerId = this.scopedUserId(userId);
    const item = await this.prisma.bookImport.findFirst({ where: { id, userId: ownerId, status: 'completed' }, select: { coverPath: true, coverMime: true } });
    if (!item?.coverPath || !item.coverMime) return null;
    return { bytes: await readFile(absolute(this.storage, item.coverPath)), mime: item.coverMime };
  }
  async retry(userId: string, id: string) {
    if (!this.accepting) throw new BookImportError('IMPORT_IN_PROGRESS', '导入服务正在停止，不能重试');
    const ownerId = this.scopedUserId(userId);
    const item = await this.prisma.bookImport.findFirst({ where: { id, userId: ownerId } });
    if (!item) throw new BookImportError('IMPORT_NOT_FOUND');
    if (item.status !== 'failed') throw new BookImportError('IMPORT_IN_PROGRESS');
    await this.prisma.bookImport.update({ where: { id }, data: { status: 'queued', progress: 0, failureCode: null, failureMessage: null, claimToken: null, claimedAt: null, heartbeatAt: null } });
    if (this.accepting) this.launch(id);
    return this.get(ownerId, id);
  }


  async delete(userId: string, id: string) {
    const ownerId = this.scopedUserId(userId);
    const item = await this.prisma.bookImport.findFirst({ where: { id, userId: ownerId } });
    if (!item) throw new BookImportError('IMPORT_NOT_FOUND');
    if (item.bookId || ['completed', 'duplicate'].includes(item.status)) throw new BookImportError('IMPORT_IN_PROGRESS', '已完成的导入记录不能删除');
    await this.prisma.bookImport.delete({ where: { id } });
    await deleteStored(this.storage, item.internalFilePath);
  }

  async recoverStaleTasks() {
    const threshold = new Date(Date.now() - this.limits.claimTtlMs);
    const owner = this.ownerScope ? { userId: this.ownerScope } : {};
    await this.prisma.bookImport.updateMany({ where: { ...owner, status: { in: ['parsing', 'importing', 'building_evidence'] }, heartbeatAt: { lt: threshold } }, data: { status: 'queued', claimToken: null, claimedAt: null, heartbeatAt: null } });
    const queued = await this.prisma.bookImport.findMany({ where: { ...owner, status: 'queued' }, select: { id: true }, take: this.limits.maxFiles });
    for (const item of queued) {
      if (!this.accepting) return;
      if (this.tasks.get(item.id)?.running) continue;
      this.launch(item.id);
    }
  }

  startPeriodicRecovery(intervalMs: number = RECOVERY_INTERVAL_MS) {
    if (!this.accepting || periodicRecoveryClients.has(this.prisma) || this.recoveryTimer) return;
    periodicRecoveryClients.add(this.prisma);
    const run = () => {
      if (!this.accepting) return;
      const round = this.recoverStaleTasks().catch(() => undefined);
      this.recoveryRound = round;
      void round.finally(() => { if (this.recoveryRound === round) this.recoveryRound = null; });
    };
    this.recoveryTimer = setInterval(run, Math.max(RECOVERY_INTERVAL_MIN_MS, intervalMs));
    this.recoveryTimer.unref?.();
    run();
  }

  /** Block new uploads, retries and claims while one owner deletes a book. */
  async beginDeletion() {
    if (!this.accepting || this.releaseDeletion) return false
    this.accepting = false
    this.deletion = new Promise((resolve) => { this.releaseDeletion = resolve })
    return true
  }

  /** Reopen reception after a deletion attempt. Already-started tasks are untouched. */
  endDeletion() {
    this.accepting = true
    this.releaseDeletion?.()
    this.releaseDeletion = null
  }

  /** Stop accepting work and clear the timer. Idempotent; does not wait. */
  stop() {
    this.accepting = false;
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (periodicRecoveryClients.has(this.prisma)) periodicRecoveryClients.delete(this.prisma);
  }

  /** Wait for the current recovery round and tasks already started by this instance. */
  async drain() {
    this.stop();
    const pending = [this.recoveryRound, ...[...this.tasks.values()].filter((task) => task.running).map((task) => task.promise)].filter((item): item is Promise<void> => item !== null);
    const settled = await Promise.allSettled(pending);
    const failed = settled.filter((item) => item.status === 'rejected').length;
    return { waited: pending.length, failed };
  }

  /** 导入完成后台钩子：仅在状态确实落 completed 时触发，任何失败都不影响导入。 */
  private async fireImportCompletedHook(id: string, token: string) {
    if (!this.onImportCompleted) return;
    const settled = await this.prisma.bookImport.findFirst({ where: { id }, select: { status: true, userId: true, bookId: true } });
    if (settled?.status !== 'completed' || !settled.bookId) return;
    const book = await this.prisma.book.findUnique({ where: { id: settled.bookId }, select: { id: true, title: true, authors: true } });
    if (!book) return;
    await this.onImportCompleted(settled.userId, { id: book.id, title: book.title, authors: JSON.parse(book.authors) });
  }

  private async claim(id: string) {
    if (!this.accepting) return null;
    const token = `${this.workerId}:${randomUUID()}`;
    const now = new Date();
    const result = await this.prisma.bookImport.updateMany({ where: { id, status: 'queued' }, data: { status: 'parsing', claimToken: token, claimedAt: now, heartbeatAt: now, startedAt: now, attempt: { increment: 1 }, progress: 5 } });
    return result.count ? token : null;
  }

  private async heartbeat(id: string, token: string, status: string, progress: number) {
    const result = await this.prisma.bookImport.updateMany({ where: { id, status, claimToken: token }, data: { heartbeatAt: new Date(), progress } });
    if (!result.count) throw new BookImportError('IMPORT_IN_PROGRESS');
  }

  private async processTask(id: string) {
    const token = await this.claim(id);
    if (!token) return;
    let promoted: { relativePath: string; absolutePath: string } | null = null;
    let coverPath: string | null = null;
    let stagedRelativePath: string | null = null;
    try {
      const task = await this.prisma.bookImport.findUnique({ where: { id } });
      if (!task) return;
      stagedRelativePath = task.internalFilePath;
      const identical = await this.prisma.bookImport.findFirst({ where: { userId: task.userId, fileHash: task.fileHash, status: { in: ['completed', 'duplicate'] }, id: { not: task.id }, bookId: { not: null } }, orderBy: { createdAt: 'asc' } });
      if (identical?.bookId && identical.editionId && identical.sourceId) {
        await deleteStored(this.storage, task.internalFilePath);
        await this.prisma.bookImport.updateMany({ where: { id, claimToken: token }, data: { status: 'duplicate', progress: 100, bookId: identical.bookId, editionId: identical.editionId, sourceId: identical.sourceId, evidenceCount: identical.evidenceCount, duplicateOfImportId: identical.id, completedAt: new Date(), heartbeatAt: null, claimToken: null } });
        return;
      }
      const bytes = await readFile(absolute(this.storage, stagedRelativePath));
      const parsed = task.fileType === 'txt' ? parseTxt(bytes, task.originalFileName) : await parseEpub(this.storage, stagedRelativePath, task.originalFileName, this.limits);
      await this.heartbeat(id, token, 'parsing', 35);
      await this.prisma.bookImport.updateMany({ where: { id, claimToken: token }, data: { status: 'importing', normalizedContentHash: evidenceHash(parsed.normalizedContent), detectedEncoding: task.fileType === 'txt' ? (parsed as ParsedBook).detectedEncoding : null, characterCount: parsed.characterCount, chapterCount: parsed.chapters.length, warningJson: json(parsed.warnings), progress: 50 } });
      promoted = await promoteOriginal(this.storage, stagedRelativePath, task.fileHash, task.fileType);
      const cover = 'cover' in parsed ? parsed.cover : undefined;
      if (cover) coverPath = (await storeCover(this.storage, cover.bytes, cover.mime)).relativePath;
      await this.heartbeat(id, token, 'importing', 75);
      await this.prisma.bookImport.updateMany({ where: { id, claimToken: token }, data: { status: 'building_evidence', progress: 80 } });
      await this.persist({ ...task, internalFilePath: promoted.relativePath }, parsed, promoted.relativePath, coverPath, token);
      promoted = null;
      // 导入完成钩子（fire-and-forget）：书籍简介 + 训练池入队。绝不影响导入状态与现有测试。
      if (this.onImportCompleted) {
        void this.fireImportCompletedHook(id, token).catch(() => undefined);
      }
    } catch (error) {
      if (coverPath) await deleteStored(this.storage, coverPath);
      if (promoted && stagedRelativePath) {
        try { await restoreOriginal(this.storage, promoted.relativePath, stagedRelativePath); } catch { await deleteStored(this.storage, promoted.relativePath); }
      }
      const code = error instanceof BookImportError ? error.code : 'EPUB_INVALID';
      await this.prisma.bookImport.updateMany({ where: { id, claimToken: token }, data: { status: 'failed', failureCode: code, failureMessage: userMessage(error), completedAt: new Date(), heartbeatAt: null, claimToken: null } });
    }
  }

  private async persist(task: any, parsed: ParsedBook | ParsedEpub, promotedPath: string, coverPath: string | null, token: string) {
    return this.prisma.$transaction(async (tx) => {
      const normalizedContentHash = evidenceHash(parsed.normalizedContent);
      const prior = await tx.bookImport.findFirst({ where: { userId: task.userId, normalizedContentHash, status: { in: ['completed', 'duplicate'] }, bookId: { not: null } }, orderBy: { createdAt: 'asc' } });
      if (prior?.bookId && prior.editionId && prior.sourceId) {
        await tx.bookImport.updateMany({ where: { id: task.id, claimToken: token }, data: { status: 'duplicate', progress: 100, internalFilePath: promotedPath, normalizedContentHash, bookId: prior.bookId, editionId: prior.editionId, sourceId: prior.sourceId, evidenceCount: prior.evidenceCount, coverPath, coverMime: 'cover' in parsed ? parsed.cover?.mime ?? null : null, duplicateOfImportId: prior.id, completedAt: new Date(), heartbeatAt: null, claimToken: null } });
        return;
      }
      const titleKey = normalize(parsed.title);
      const sameTitle = await tx.book.findMany({ where: { userId: task.userId, OR: [{ normalizedTitle: titleKey }, { normalizedTitle: { startsWith: `${titleKey}:` } }] } });
      let book = sameTitle.find((candidate) => authorsMatch(candidate.authors, parsed.authors));
      if (!book) {
        const authorKey = evidenceHash(json(normalizedAuthors(parsed.authors))).slice(0, 16);
        book = await tx.book.create({ data: { userId: task.userId, title: parsed.title, normalizedTitle: `${titleKey}:${authorKey}`, authors: json(parsed.authors), language: parsed.language } });
      }
      const edition = await tx.bookEdition.create({ data: { bookId: book.id, provider: 'local', providerEditionId: task.fileHash, isbn: parsed.isbn, language: parsed.language, publisher: parsed.publisher, format: task.fileType.toUpperCase(), metadata: json({ description: parsed.description, sourceType: 'user_provided', originalFileName: task.originalFileName, fileHash: task.fileHash }) } });
      const source = await tx.bookSource.create({ data: { editionId: edition.id, type: 'local', url: `https://local.invalid/import/${task.fileHash}`, provider: 'local', licenseStatus: 'user_provided', accessStatus: 'available', grade: 'C', cannotLearnReason: null, retrievalStatus: 'verified', fetchedAt: new Date(), contentHash: normalizedContentHash, metadata: json({ sourceType: 'user_provided', sourceLabel: task.fileType === 'txt' ? 'TXT本地导入' : 'EPUB本地导入', originalFileName: task.originalFileName, fileHash: task.fileHash, allowedForLearning: true }) } });
      let evidenceCount = 0;
      for (let chapterIndex = 0; chapterIndex < parsed.chapters.length; chapterIndex += 1) {
        const input = parsed.chapters[chapterIndex];
        const chapter = await tx.bookChapter.create({ data: { editionId: edition.id, number: chapterIndex + 1, orderIndex: chapterIndex + 1, title: input.title || `第${chapterIndex + 1}章`, locator: input.locator, availability: 'full' } });
        const chunks = planEvidenceChunks(input.paragraphs.map((content, index) => ({ sequence: index + 1, locator: input.locator, content })));
        for (const chunk of chunks) {
          await tx.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId: chapter.id, kind: 'text_chunk', locator: chunk.locator, content: chunk.content, contentHash: chunk.contentHash, paragraphStart: chunk.paragraphStart, paragraphEnd: chunk.paragraphEnd, sequence: chunk.sequence, characterCount: chunk.characterCount, provenance: 'local:user_provided', allowedForLearning: true, fetchedAt: new Date(), isActive: true } });
          evidenceCount += 1;
        }
      }
      if (!evidenceCount) throw new BookImportError('IMPORT_TEXT_TOO_SHORT');
      const committed = await tx.bookImport.updateMany({ where: { id: task.id, claimToken: token }, data: { status: 'completed', progress: 100, internalFilePath: promotedPath, normalizedContentHash, bookId: book.id, editionId: edition.id, sourceId: source.id, evidenceCount, coverPath, coverMime: 'cover' in parsed ? parsed.cover?.mime ?? null : null, completedAt: new Date(), heartbeatAt: null, claimToken: null } });
      if (!committed.count) throw new BookImportError('IMPORT_IN_PROGRESS');
    });
  }
}

export function fileTypeForName(fileName: string) {
  return safeType(fileName);
}
