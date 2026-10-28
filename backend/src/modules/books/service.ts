import type { PrismaClient, Prisma } from '@prisma/client';
import { deleteStored, type ImportStorage } from '../book-import/storage.js';
import type { DiscoverInput, ProviderBook, ResolveInput, BuildEvidenceInput } from './schema.js';
import { evidenceHash, normalizeEvidenceText, planEvidenceChunks } from './evidence.js';
import { extendPracticeBooks } from '../learning/training-pool/books.js';
import { verifySource } from './verification.js';

const normalize = (value: string) => value.normalize('NFKC').trim().toLocaleLowerCase();
const json = (value: unknown) => JSON.stringify(value);
const reasonText = (reason: string | null, configured: boolean) => reason ?? (configured ? null : 'BOOK_PROVIDER_NOT_CONFIGURED');

function publicBook(book: any) {
  return {
    id: book.id,
    title: book.title,
    authors: JSON.parse(book.authors),
    language: book.language,
    externalProvider: book.externalProvider,
    externalWorkId: book.externalWorkId,
    externalVolumeId: book.externalVolumeId,
    editions: book.editions.map((edition: any) => ({
      id: edition.id,
      provider: edition.provider,
      providerEditionId: edition.providerEditionId,
      isbn: edition.isbn,
      language: edition.language,
      publisher: edition.publisher,
      publicationYear: edition.publicationYear,
      format: edition.format,
      sources: edition.sources.map((source: any) => ({
        id: source.id,
        type: source.type,
        url: source.url,
        provider: source.provider,
        grade: source.grade,
        checkedAt: source.checkedAt,
        cannotLearnReason: source.cannotLearnReason,
        retrievalStatus: source.retrievalStatus,
        fetchedAt: source.fetchedAt,
        contentHash: source.contentHash,
        chapters: edition.chapters.filter((chapter: any) => source.evidence.some((evidence: any) => evidence.chapterId === chapter.id)).map((chapter: any) => ({ id: chapter.id, number: chapter.number, title: chapter.title, locator: chapter.locator, availability: chapter.availability })),
        evidence: source.evidence.map((evidence: any) => ({ kind: evidence.kind, locator: evidence.locator, contentHash: evidence.contentHash, provenance: evidence.provenance, allowedForLearning: evidence.allowedForLearning })),
      })),
    })),
  };
}

export async function persistProviderBook(prisma: PrismaClient, providerBook: ProviderBook, userId?: string, configured = true) {
  const titleKey = normalize(providerBook.title);
  return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const external = providerBook.external;
    let book = external && (external.workId || external.volumeId)
      ? await tx.book.findFirst({ where: { userId: userId ?? null, externalProvider: external.provider, OR: [{ externalWorkId: external.workId ?? undefined }, { externalVolumeId: external.volumeId ?? undefined }] } })
      : null;
    if (!book) book = await tx.book.findFirst({ where: { userId: userId ?? null, normalizedTitle: titleKey } });
    if (book) {
      book = await tx.book.update({ where: { id: book.id }, data: { title: providerBook.title, authors: json(providerBook.authors), language: providerBook.language, externalProvider: providerBook.external?.provider ?? book.externalProvider, externalWorkId: providerBook.external?.workId ?? book.externalWorkId, externalVolumeId: providerBook.external?.volumeId ?? book.externalVolumeId } });
    } else {
      book = await tx.book.create({ data: { userId, title: providerBook.title, normalizedTitle: titleKey, authors: json(providerBook.authors), language: providerBook.language, externalProvider: providerBook.external?.provider, externalWorkId: providerBook.external?.workId, externalVolumeId: providerBook.external?.volumeId } });
    }
    for (const editionInput of providerBook.editions) {
      const editionMatch = await tx.bookEdition.findFirst({ where: { bookId: book.id, provider: editionInput.provider ?? undefined, providerEditionId: editionInput.providerEditionId ?? undefined } }) ?? await tx.bookEdition.findFirst({ where: { bookId: book.id, isbn: editionInput.isbn ?? undefined, language: editionInput.language, publisher: editionInput.publisher ?? undefined } });
      const edition = editionMatch
        ? await tx.bookEdition.update({ where: { id: editionMatch.id }, data: { provider: editionInput.provider, providerEditionId: editionInput.providerEditionId, publicationYear: editionInput.publicationYear, format: editionInput.format, metadata: json(editionInput.metadata) } })
        : await tx.bookEdition.create({ data: { bookId: book.id, provider: editionInput.provider, providerEditionId: editionInput.providerEditionId, isbn: editionInput.isbn, language: editionInput.language, publisher: editionInput.publisher, publicationYear: editionInput.publicationYear, format: editionInput.format, metadata: json(editionInput.metadata) } });
      for (const sourceInput of editionInput.sources) {
        const verification = verifySource(sourceInput);
        const source = await tx.bookSource.upsert({
          where: { editionId_url: { editionId: edition.id, url: sourceInput.url } },
          create: { editionId: edition.id, type: sourceInput.type, url: sourceInput.url, provider: sourceInput.provider, licenseStatus: sourceInput.licenseStatus, accessStatus: sourceInput.accessStatus, grade: verification.grade, checkedAt: new Date(), cannotLearnReason: reasonText(verification.reason, configured), retrievalStatus: sourceInput.actualContent === 'none' ? 'not_attempted' : 'verified', fetchedAt: sourceInput.actualContent === 'none' ? null : new Date(), contentHash: sourceInput.evidence[0]?.contentHash ?? null, metadata: json({ claimedCompleteness: sourceInput.claimedCompleteness, actualContent: sourceInput.actualContent, ...sourceInput.metadata }) },
          update: { type: sourceInput.type, provider: sourceInput.provider, licenseStatus: sourceInput.licenseStatus, accessStatus: sourceInput.accessStatus, grade: verification.grade, checkedAt: new Date(), cannotLearnReason: reasonText(verification.reason, configured), retrievalStatus: sourceInput.actualContent === 'none' ? 'not_attempted' : 'verified', fetchedAt: sourceInput.actualContent === 'none' ? null : new Date(), contentHash: sourceInput.evidence[0]?.contentHash ?? null, metadata: json({ claimedCompleteness: sourceInput.claimedCompleteness, actualContent: sourceInput.actualContent, ...sourceInput.metadata }) },
        });
        for (const chapterInput of sourceInput.chapters) {
          await tx.bookChapter.upsert({
            where: { editionId_number: { editionId: edition.id, number: chapterInput.number } },
            create: { editionId: edition.id, number: chapterInput.number, title: chapterInput.title, locator: chapterInput.locator, availability: chapterInput.availability },
            update: { title: chapterInput.title, locator: chapterInput.locator, availability: chapterInput.availability },
          });
        }
        await tx.bookEvidenceChunk.deleteMany({ where: { sourceId: source.id, content: null } });
        for (const evidenceInput of sourceInput.evidence) {
          const chapterId = evidenceInput.locator
            ? (await tx.bookChapter.findFirst({ where: { editionId: edition.id, locator: evidenceInput.locator } }))?.id ?? null
            : null;
          await tx.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId, kind: evidenceInput.kind, locator: evidenceInput.locator, contentHash: evidenceInput.contentHash, provenance: evidenceInput.provenance, allowedForLearning: verification.allowedForLearning } });
        }
      }
    }
    const result = await tx.book.findUnique({ where: { id: book.id }, include: { editions: { include: { sources: { include: { evidence: true } }, chapters: true } } } });
    return publicBook(result);
  });
}

export async function discoverBooks(prisma: PrismaClient, input: DiscoverInput, provider: { discover(input: DiscoverInput): Promise<ProviderBook[]> }, configured: boolean) {
  try {
    const books = await provider.discover(input);
    if (books.length === 0) return { status: 'unavailable', candidates: [], reason: 'BOOK_PROVIDER_UNAVAILABLE' };
    const result = [];
    for (const book of books.slice(0, input.limit)) result.push(await persistProviderBook(prisma, book, undefined, configured));
    return { status: 'ok', candidates: result };
  } catch (error) {
    const reason = error instanceof Error && error.message === 'BOOK_PROVIDER_NOT_CONFIGURED' ? 'BOOK_PROVIDER_NOT_CONFIGURED' : 'BOOK_PROVIDER_UNAVAILABLE';
    return { status: 'unavailable', candidates: [], reason };
  }
}

export async function resolveBooks(prisma: PrismaClient, input: ResolveInput, provider: { resolve(input: ResolveInput): Promise<ProviderBook[]> }, configured: boolean) {
  try {
    const books = await provider.resolve(input);
    if (books.length === 0) return { status: 'unavailable', candidates: [], reason: 'BOOK_PROVIDER_UNAVAILABLE' };
    const result = [];
    for (const book of books) result.push(await persistProviderBook(prisma, book, undefined, configured));
    return { status: 'ok', candidates: result };
  } catch (error) {
    const reason = error instanceof Error && error.message === 'BOOK_PROVIDER_NOT_CONFIGURED' ? 'BOOK_PROVIDER_NOT_CONFIGURED' : 'BOOK_PROVIDER_UNAVAILABLE';
    return { status: 'unavailable', candidates: [], reason };
  }
}

export async function getBookSources(prisma: PrismaClient, id: string) {
  const book = await prisma.book.findUnique({ where: { id }, include: { editions: { include: { sources: { include: { evidence: true } }, chapters: true } } } });
  return book ? publicBook(book) : null;
}

class EvidenceRequestError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

export async function buildBookEvidence(prisma: PrismaClient, bookId: string, input: BuildEvidenceInput) {
  return prisma.$transaction(async (tx) => {
    const source = await tx.bookSource.findUnique({ where: { id: input.sourceId }, include: { edition: { include: { book: true, chapters: true } } } });
    if (!source) throw new EvidenceRequestError('来源不存在', 404);
    if (source.edition.bookId !== bookId) throw new EvidenceRequestError('SOURCE_NOT_IN_BOOK', 409);
    const chaptersById = new Map(source.edition.chapters.map((chapter) => [chapter.id, chapter]));
    for (const chapterInput of input.chapters) if (!chaptersById.has(chapterInput.chapterId)) throw new EvidenceRequestError('CHAPTER_NOT_IN_SOURCE_EDITION', 409);

    const allowedForLearning = source.grade === 'A' || source.grade === 'B';
    const desiredByChapter = new Map<string, ReturnType<typeof planEvidenceChunks>>();
    for (const chapterInput of input.chapters) {
      const paragraphs = chapterInput.paragraphs.map((paragraph) => ({ ...paragraph, content: normalizeEvidenceText(paragraph.content) }));
      if (paragraphs.some((paragraph) => !paragraph.content)) throw new EvidenceRequestError('段落内容不能为空', 400);
      desiredByChapter.set(chapterInput.chapterId, planEvidenceChunks(paragraphs));
    }
    const chunkCount = [...desiredByChapter.values()].reduce((count, chunks) => count + chunks.length, 0);
    if (!chunkCount) throw new EvidenceRequestError('EVIDENCE_TEXT_TOO_SHORT', 422);

    let createdChunkCount = 0; let reusedChunkCount = 0; let retiredChunkCount = 0;
    const evidence: Array<{ id: string; chapterId: string; sequence: number; locator: string | null; contentHash: string; characterCount: number; allowedForLearning: boolean; fetchedAt: Date }> = [];
    for (const [chapterId, chunks] of desiredByChapter) {
      const desiredHashes = new Set(chunks.map((chunk) => chunk.contentHash));
      const existing = await tx.bookEvidenceChunk.findMany({ where: { sourceId: source.id, chapterId, kind: 'text_chunk', isActive: true } });
      for (const stale of existing.filter((chunk) => !chunk.contentHash || !desiredHashes.has(chunk.contentHash))) {
        await tx.bookEvidenceChunk.update({ where: { id: stale.id }, data: { isActive: false, retiredAt: input.fetchedAt } });
        retiredChunkCount += 1;
      }
      for (const chunk of chunks) {
        const locator = chunk.locator ? `${chunk.locator}:p${chunk.paragraphStart}-p${chunk.paragraphEnd}` : `chapter:${chaptersById.get(chapterId)!.number}:p${chunk.paragraphStart}-p${chunk.paragraphEnd}`;
        const prior = await tx.bookEvidenceChunk.findFirst({ where: { sourceId: source.id, chapterId, kind: 'text_chunk', contentHash: chunk.contentHash } });
        const data = { kind: 'text_chunk', locator, content: chunk.content, contentHash: chunk.contentHash, paragraphStart: chunk.paragraphStart, paragraphEnd: chunk.paragraphEnd, sequence: chunk.sequence, characterCount: chunk.characterCount, provenance: input.provenance, allowedForLearning, fetchedAt: input.fetchedAt, isActive: true, retiredAt: null };
        const stored = prior
          ? await tx.bookEvidenceChunk.update({ where: { id: prior.id }, data })
          : await tx.bookEvidenceChunk.create({ data: { sourceId: source.id, chapterId, ...data } });
        if (prior) reusedChunkCount += 1; else createdChunkCount += 1;
        evidence.push({ id: stored.id, chapterId, sequence: chunk.sequence, locator, contentHash: chunk.contentHash, characterCount: chunk.characterCount, allowedForLearning, fetchedAt: input.fetchedAt });
      }
    }
    const sourceBody = input.chapters.flatMap((chapter) => chapter.paragraphs).map((paragraph) => normalizeEvidenceText(paragraph.content)).join('\n');
    return { bookId, editionId: source.editionId, sourceId: source.id, sourceBodyHash: evidenceHash(sourceBody), fetchedAt: input.fetchedAt, chunkCount, createdChunkCount, reusedChunkCount, retiredChunkCount, shortChapters: input.chapters.filter((chapter) => (desiredByChapter.get(chapter.chapterId)?.length ?? 0) === 0).map((chapter) => ({ id: chapter.chapterId, title: chaptersById.get(chapter.chapterId)!.title })), evidence };
  });
}

export async function getBookEvidence(prisma: PrismaClient, bookId: string, filters: { editionId?: string; sourceId?: string; chapterId?: string; includeRetired: boolean; limit: number }) {
  const book = await prisma.book.findUnique({ where: { id: bookId }, select: { id: true, title: true } });
  if (!book) return null;
  const where = { kind: 'text_chunk', source: { edition: { bookId, ...(filters.editionId ? { id: filters.editionId } : {}) } }, ...(filters.sourceId ? { sourceId: filters.sourceId } : {}), ...(filters.chapterId ? { chapterId: filters.chapterId } : {}), ...(filters.includeRetired ? {} : { isActive: true }) };
  const chunks = await prisma.bookEvidenceChunk.findMany({ where, take: filters.limit, orderBy: [{ source: { editionId: 'asc' } }, { chapterId: 'asc' }, { sequence: 'asc' }, { id: 'asc' }], include: { source: { include: { edition: true } }, chapter: true } });
  return { book, items: chunks.map((chunk) => ({ id: chunk.id, edition: { id: chunk.source.edition.id, isbn: chunk.source.edition.isbn }, source: { id: chunk.source.id, provider: chunk.source.provider, url: chunk.source.url, fetchedAt: chunk.source.fetchedAt }, chapter: chunk.chapter ? { id: chunk.chapter.id, number: chunk.chapter.number, title: chunk.chapter.title } : null, sequence: chunk.sequence, kind: chunk.kind, locator: chunk.locator, contentHash: chunk.contentHash, characterCount: chunk.characterCount, allowedForLearning: chunk.allowedForLearning, isActive: chunk.isActive, fetchedAt: chunk.fetchedAt })) };
}

const decodeJson = (value: string) => {
  try { return JSON.parse(value); } catch { return []; }
};

/**
 * Shelf rows that already have usable text. `ownerOnly` is the plugin scope;
 * the standalone shelf keeps shared books (`userId = null`) visible as well.
 */
export async function listShelfBooks(prisma: PrismaClient, scope: { userId?: string; ownerOnly?: boolean } = {}) {
  const userId = scope.userId;
  const bookWhere = scope.ownerOnly
    ? (userId ? { userId } : { id: { in: [] as string[] } })
    : (userId ? { OR: [{ userId: null }, { userId }] } : { userId: null });
  const chunks = await prisma.bookEvidenceChunk.findMany({
    where: {
      kind: 'text_chunk',
      isActive: true,
      allowedForLearning: true,
      content: { not: null },
      contentHash: { not: null },
      chapterId: { not: null },
      source: { OR: [{ grade: { in: ['A', 'B'] } }, { type: 'local' }], edition: { book: bookWhere } },
    },
    select: { chapterId: true, source: { select: { grade: true, edition: { select: { book: { select: { id: true, title: true, authors: true } } } } } } },
  });
  const books = new Map<string, { id: string; title: string; authors: string[]; chapterIds: Set<string>; grades: Set<string> }>();
  for (const chunk of chunks) {
    const book = chunk.source.edition.book;
    const item = books.get(book.id) ?? { id: book.id, title: book.title, authors: decodeJson(book.authors), chapterIds: new Set<string>(), grades: new Set<string>() };
    if (chunk.chapterId) item.chapterIds.add(chunk.chapterId);
    item.grades.add(chunk.source.grade);
    books.set(book.id, item);
  }
  const base = [...books.values()].map((book) => ({ id: book.id, title: book.title, authors: book.authors, eligibleChapterCount: book.chapterIds.size, sourceGrades: [...book.grades].sort() })).sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  return extendPracticeBooks(prisma, base, userId);
}

export class BookRemovalError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message)
  }
}

export type BookRemovalResult = {
  deleted: true
  fileCleanup: 'complete' | 'partial'
  retainedSharedFiles: number
  failedFiles: number
}

const ACTIVE_IMPORT = ['queued', 'parsing', 'importing', 'building_evidence', 'uploading']

/**
 * Delete one local book owned by `ownerId`.
 * Learning history, another owner's graph, and files still referenced elsewhere stop the deletion.
 * A committed book with a failed file cleanup returns partial rather than pretending the book remains.
 */
export async function removeOwnedLocalBook(prisma: PrismaClient, storage: ImportStorage, ownerId: string, bookId: string, gate?: { begin(): Promise<boolean> | boolean; end(): void }, removeFile: (storage: ImportStorage, path: string) => Promise<void> = deleteStored): Promise<BookRemovalResult> {
  const acquired = gate ? await gate.begin() : true
  if (!acquired) throw new BookRemovalError(409, 'IMPORT_IN_PROGRESS', '已有删除正在进行')
  try {
    const active = await prisma.bookImport.count({ where: { userId: ownerId, OR: [{ status: { in: ACTIVE_IMPORT } }, { status: 'uploading' }] } })
    if (active) throw new BookRemovalError(409, 'IMPORT_IN_PROGRESS', '有导入任务尚未结束，暂时不能删除书籍')
    const plan = await prisma.$transaction(async (tx) => {
      const book = await tx.book.findFirst({ where: { id: bookId, userId: ownerId }, include: { editions: { include: { sources: true, chapters: true } }, imports: true } })
      if (!book) throw new BookRemovalError(404, 'NOT_FOUND', '书籍不存在')
      const editionIds = book.editions.map((edition) => edition.id)
      const sourceIds = book.editions.flatMap((edition) => edition.sources.map((source) => source.id))
      const chapterIds = book.editions.flatMap((edition) => edition.chapters.map((chapter) => chapter.id))
      const evidence = await tx.bookEvidenceChunk.findMany({ where: { OR: [{ sourceId: { in: sourceIds } }, { chapterId: { in: chapterIds } }] }, select: { id: true } })
      const evidenceIds = evidence.map((item) => item.id)
      const mixed = book.editions.some((edition) => edition.provider && edition.provider !== 'local') || book.editions.some((edition) => edition.sources.some((source) => source.type !== 'local' || source.provider !== 'local' || source.licenseStatus !== 'user_provided'))
      if (mixed) throw new BookRemovalError(409, 'BOOK_NOT_LOCAL', '这本书包含外部来源，不能按本地导入书删除')
      const imports = await tx.bookImport.findMany({ where: { OR: [{ bookId }, { editionId: { in: editionIds } }, { sourceId: { in: sourceIds } }, { id: { in: book.imports.map((item) => item.id) } }] } })
      if (imports.some((item) => item.userId !== ownerId)) throw new BookRemovalError(409, 'BOOK_SHARED', '这本书还有其他用户的导入记录')
      const outsideDuplicate = await tx.bookImport.count({ where: { duplicateOfImportId: { in: imports.map((item) => item.id) }, id: { notIn: imports.map((item) => item.id) } } })
      if (outsideDuplicate) throw new BookRemovalError(409, 'BOOK_SHARED', '还有删除范围外的重复导入引用这本书')
      const protectedCounts = await Promise.all([
        tx.knowledgePoint.count({ where: { OR: [{ bookId }, { evidenceId: { in: evidenceIds } }] } }),
        tx.learningSession.count({ where: { bookId } }),
        tx.learningQuestion.count({ where: { OR: [{ bookId }, { chapterId: { in: chapterIds } }, { evidenceId: { in: evidenceIds } }] } }),
        tx.reviewItem.count({ where: { OR: [{ bookId }, { chapterId: { in: chapterIds } }, { evidenceId: { in: evidenceIds } }] } }),
        tx.learningAnswerRecord.count({ where: { OR: [{ bookId }, { chapterId: { in: chapterIds } }, { evidenceId: { in: evidenceIds } }] } }),
        tx.knowledgeMastery.count({ where: { evidenceId: { in: evidenceIds } } }),
        tx.learningPath.count({ where: { bookId } }),
        tx.dailyInspiration.count({ where: { OR: [{ bookId }, { editionId: { in: editionIds } }, { chapterId: { in: chapterIds } }, { evidenceId: { in: evidenceIds } }] } }),
        tx.bookTrainingPool.count({ where: { bookId } }),
        tx.poolQuestion.count({ where: { OR: [{ bookId }, { chapterId: { in: chapterIds } }, { evidenceId: { in: evidenceIds } }] } }),
        tx.trainingRun.count({ where: { bookId } }),
        tx.poolAnswerRecord.count({ where: { OR: [{ bookId }, { chapterId: { in: chapterIds } }, { evidenceId: { in: evidenceIds } }] } }),
      ])
      if (protectedCounts.some((count) => count > 0)) throw new BookRemovalError(409, 'BOOK_HAS_LEARNING', '这本书已有学习记录，不能删除')
      const paths = [...new Set(imports.flatMap((item) => [item.internalFilePath, item.coverPath]).filter((item): item is string => Boolean(item)))]
      if (imports.length) await tx.bookImport.deleteMany({ where: { id: { in: imports.map((item) => item.id) } } })
      await tx.book.delete({ where: { id: book.id } })
      return paths
    })
    const remaining = new Set((await prisma.bookImport.findMany({ select: { internalFilePath: true, coverPath: true } })).flatMap((item) => [item.internalFilePath, item.coverPath]).filter((item): item is string => Boolean(item)))
    let retainedSharedFiles = 0
    let failedFiles = 0
    for (const path of plan) {
      if (remaining.has(path)) { retainedSharedFiles += 1; continue }
      try { await removeFile(storage, path) } catch { failedFiles += 1 }
    }
    return { deleted: true, fileCleanup: failedFiles ? 'partial' : 'complete', retainedSharedFiles, failedFiles }
  } finally {
    gate?.end()
  }
}

export async function getEvidence(prisma: PrismaClient, id: string) {
  const chunk = await prisma.bookEvidenceChunk.findUnique({ where: { id }, include: { source: { include: { edition: { include: { book: true } } } }, chapter: true } });
  if (!chunk || chunk.kind !== 'text_chunk') return null;
  return { id: chunk.id, kind: chunk.kind, content: chunk.content, contentHash: chunk.contentHash, characterCount: chunk.characterCount, locator: chunk.locator, paragraphStart: chunk.paragraphStart, paragraphEnd: chunk.paragraphEnd, provenance: chunk.provenance, allowedForLearning: chunk.allowedForLearning, isActive: chunk.isActive, fetchedAt: chunk.fetchedAt, book: { id: chunk.source.edition.book.id, title: chunk.source.edition.book.title }, edition: { id: chunk.source.edition.id, isbn: chunk.source.edition.isbn }, source: { id: chunk.source.id, provider: chunk.source.provider, url: chunk.source.url }, chapter: chunk.chapter ? { id: chunk.chapter.id, number: chunk.chapter.number, title: chunk.chapter.title } : null };
}
