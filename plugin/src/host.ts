/**
 * Shujian business host for one DSH profile.
 *
 * Composes the existing book and import services with the profile Prisma,
 * owner and storage root. AI is supplied by the host; this module does not load
 * the standalone app, dotenv, default Prisma client, or credentials.
 */
import { DshAi, type AiNoticeStore } from './dsh-ai.js'
import { LearningAiError } from '../../backend/src/modules/learning/ai-client.js'
export { DshAi } from './dsh-ai.js'
import { createReadStream, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { Busboy } from '@fastify/busboy'
import { listShelfBooks, getBookEvidence, getBookSources, getEvidence, removeOwnedLocalBook, BookRemovalError } from '../../backend/src/modules/books/service.js'
import { BookImportError } from '../../backend/src/modules/book-import/errors.js'
import { defaultImportLimits } from '../../backend/src/modules/book-import/options.js'
import { BookImportService, fileTypeForName, type UploadCandidate } from '../../backend/src/modules/book-import/service.js'
import { createImportStorage, deleteStored, stageUpload, type ImportStorage } from '../../backend/src/modules/book-import/storage.js'
import { bookRoutes } from '../../backend/src/modules/books/routes.js'
import { learningRoutes } from '../../backend/src/modules/learning/routes.js'
import { practiceUser } from '../../backend/src/modules/learning/service.js'
import { TrainingPoolService } from '../../backend/src/modules/learning/training-pool/service.js'
import { userRoutes } from '../../backend/src/modules/users/routes.js'
import { createFastifyShim, dispatcherRoute } from './fastify-shim.js'

type Owner = { id: string; displayName: string; externalKey: string }
type OpenedDatabase = {
  prisma: any
  paths: { root: string }
  owner: Owner
}

export type HostRoute = {
  path: string
  methods: readonly ('GET' | 'HEAD' | 'POST')[]
  requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response>
}

export type ShujianHost = {
  routes: HostRoute[]
  owner: Owner
  ai: DshAi
  stop: () => void
  drain: () => Promise<{ waited: number; failed: number }>
}

const API = '/api/shujian'
const UI_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

function failure(error: unknown) {
  if (error instanceof LearningAiError) return json({ error: { code: error.code, message: error.message, state: error.state } }, error.statusCode)
  if (error instanceof BookImportError) {
    const status = error.code === 'IMPORT_NOT_FOUND' ? 404 : error.code === 'IMPORT_IN_PROGRESS' ? 409 : 400
    return json({ error: { code: error.code, message: error.message } }, status)
  }
  const message = error instanceof Error ? error.message : '请求失败'
  return json({ error: { code: 'REQUEST_FAILED', message } }, 500)
}

async function readJson(request: Request) {
  const body = await request.json().catch(() => null)
  return body && typeof body === 'object' ? body as Record<string, unknown> : {}
}

function textId(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** Browser identity fields are ignored. Every call uses the profile owner. */
function requireOwner(owner: Owner) {
  if (!owner?.id) throw new BookImportError('IMPORT_NOT_FOUND')
  return owner.id
}

export async function createShujianHost(opened: OpenedDatabase, options: { uiDir: string; signal?: AbortSignal; ai?: DshAi; notice?: AiNoticeStore } ): Promise<ShujianHost> {
  const profile = opened.owner
  const ai = options.ai ?? new DshAi(options.notice ?? { version: () => 0, writable: () => false, acknowledge: async () => { throw new LearningAiError('AI_NOTICE_UNAVAILABLE') } })
  const storage = createImportStorage(opened.paths.root)

  // Books and learning records must resolve to the SAME user row: the generator
  // filters eligible evidence by `book.userId`, so an owner-only id would leave
  // every generation with no text at all. The page identifies itself with the
  // owner's displayName (`local:user:<name>`), so that is the data identity here.
  const practice = await practiceUser(opened.prisma, profile.displayName)
  const owner: Owner = { ...profile, id: practice.id }

  const trainingPool = new TrainingPoolService(opened.prisma, async () => ai.client, {})

  const imports = new BookImportService(opened.prisma, {
    storage,
    limits: defaultImportLimits,
    ownerScope: owner.id,
    onImportCompleted: (userId, book) => trainingPool.enqueueFromImport(userId, book),
  })
  imports.startPeriodicRecovery()
  const uploads = new Set<AbortController>()
  const stopped = { value: false }

  const stop = () => {
    if (stopped.value) return
    stopped.value = true
    imports.stop()
    ai.stop()
    for (const controller of uploads) controller.abort()
  }
  options.signal?.addEventListener('abort', stop, { once: true })

  // The shared business modules register themselves on this Fastify-shaped
  // collector, unchanged. One POST endpoint then serves all of them by original
  // path, because the fetch registry matches exact paths only.
  const shim = createFastifyShim()
  const businessApp = shim.app as unknown as Parameters<typeof learningRoutes>[0]
  await learningRoutes(
    businessApp,
    opened.prisma,
    { rememberLearningAi: async () => undefined } as unknown as Parameters<typeof learningRoutes>[2],
    undefined, undefined, undefined, undefined, undefined,
    trainingPool,
    { resolveTemporary: async () => ai.client, resolveRuntime: async () => ai.client },
  )
  bookRoutes(businessApp, opened.prisma)
  await userRoutes(businessApp, opened.prisma)

  const routes: HostRoute[] = [
    post('/ai/status', async () => json(ai.status())),
    post('/ai/acknowledge', async (request) => {
      const body = await readJson(request)
      if (body.confirmed !== true || body.version !== 1) return json({ error: { code: 'AI_NOTICE_REQUIRED', message: '请阅读并明确确认当前版本的 AI 数据外发告知。' } }, 400)
      return json(await ai.acknowledge(body.version))
    }),
    post('/books/list', async () => json({ items: await listShelfBooks(opened.prisma, { userId: requireOwner(owner), ownerOnly: true }) })),
    post('/books/details', async (request) => {
      const body = await readJson(request)
      const book = await ownedBook(opened.prisma, owner.id, textId(body.bookId))
      if (!book) return missing('书籍不存在')
      const details = await imports.getBookDetails(owner.id, book.id)
      if (!details) return missing('书籍不存在')
      const { coverImportId, ...rest } = details
      return json({ ...rest, coverUrl: coverImportId ? `${API}/imports/cover?id=${encodeURIComponent(coverImportId)}` : null })
    }),
    post('/books/remove', async (request) => {
      const bookId = textId((await readJson(request)).bookId)
      try {
        return json(await removeOwnedLocalBook(opened.prisma, storage, requireOwner(owner), bookId, {
          begin: () => imports.beginDeletion(),
          end: () => imports.endDeletion(),
        }))
      } catch (error) {
        if (error instanceof BookRemovalError) return json({ error: { code: error.code, message: error.message } }, error.statusCode)
        throw error
      }
    }),
    post('/books/sources', async (request) => {
      const bookId = textId((await readJson(request)).bookId)
      if (!await ownedBook(opened.prisma, owner.id, bookId)) return missing('书籍不存在')
      return json(await getBookSources(opened.prisma, bookId))
    }),
    post('/books/evidence', async (request) => {
      const body = await readJson(request)
      const bookId = textId(body.bookId)
      if (!await ownedBook(opened.prisma, owner.id, bookId)) return missing('书籍不存在')
      const filters = await evidenceFilters(opened.prisma, bookId, body)
      if (!filters) return missing('章节或来源不属于这本书')
      return json(await getBookEvidence(opened.prisma, bookId, filters))
    }),
    post('/evidence/get', async (request) => {
      const evidence = await getEvidence(opened.prisma, textId((await readJson(request)).id))
      if (!evidence || !await ownedBook(opened.prisma, owner.id, evidence.book.id)) return missing('正文不存在')
      return json(evidence)
    }),
    post('/imports/list', async () => json({ items: await imports.list(requireOwner(owner)) })),
    post('/imports/get', async (request) => {
      const item = await imports.get(requireOwner(owner), textId((await readJson(request)).id))
      return item ? json(item) : missing('导入任务不存在')
    }),
    post('/imports/retry', async (request) => json(await imports.retry(requireOwner(owner), textId((await readJson(request)).id)))),
    {
      path: `${API}/imports/upload`,
      methods: ['POST'],
      requestBody: 'streaming',
      fetch: (request) => receiveUpload(request, imports, storage, owner.id, uploads, stopped),
    },
    {
      path: `${API}/imports/cover`,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const id = new URL(request.url).searchParams.get('id') ?? ''
        const cover = await imports.getCover(requireOwner(owner), id).catch((error) => {
          if (error instanceof BookImportError) return null
          throw error
        })
        if (!cover) return missing('封面不存在')
        if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-type': cover.mime, 'cache-control': 'private, max-age=3600' } })
        return new Response(cover.bytes, { headers: { 'content-type': cover.mime, 'cache-control': 'private, max-age=3600' } })
      },
    },
    dispatcherRoute(shim.routes),
    ...uiRoutes(options.uiDir, owner),
  ]

  return {
    routes,
    owner,
    ai,
    stop,
    drain: async () => {
      stop()
      for (const controller of uploads) controller.abort()
      const [importResult, aiResult] = await Promise.all([imports.drain(), ai.drain()])
      return { ...importResult, aiWaited: aiResult.waited, aiActive: aiResult.active }
    },
  }
}

function post(path: string, fetch: (request: Request) => Promise<Response>): HostRoute {
  return {
    path: `${API}${path}`,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try { return await fetch(request) } catch (error) { return failure(error) }
    },
  }
}

function missing(message: string) {
  return json({ error: { code: 'NOT_FOUND', message } }, 404)
}

async function ownedBook(prisma: any, ownerId: string, bookId: string) {
  if (!bookId) return null
  return prisma.book.findFirst({ where: { id: bookId, userId: ownerId }, select: { id: true } })
}

async function evidenceFilters(prisma: any, bookId: string, body: Record<string, unknown>) {
  const editionId = textId(body.editionId) || undefined
  const sourceId = textId(body.sourceId) || undefined
  const chapterId = textId(body.chapterId) || undefined
  if (editionId) {
    const edition = await prisma.bookEdition.findFirst({ where: { id: editionId, bookId }, select: { id: true } })
    if (!edition) return null
  }
  if (sourceId) {
    const source = await prisma.bookSource.findFirst({ where: { id: sourceId, edition: { bookId, ...(editionId ? { id: editionId } : {}) } }, select: { id: true } })
    if (!source) return null
  }
  if (chapterId) {
    const chapter = await prisma.bookChapter.findFirst({ where: { id: chapterId, edition: { bookId, ...(editionId ? { id: editionId } : {}) } }, select: { id: true } })
    if (!chapter) return null
  }
  const limit = Number(body.limit)
  return { editionId, sourceId, chapterId, includeRetired: body.includeRetired === true, limit: Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50 }
}

async function receiveUpload(request: Request, imports: BookImportService, storage: ImportStorage, ownerId: string, uploads: Set<AbortController>, stopped: { value: boolean }) {
  if (stopped.value || !imports.isAccepting) return failure(new BookImportError('IMPORT_IN_PROGRESS', '导入服务正在停止，不能接收新文件'))
  if (!request.body) return failure(new BookImportError('UNSUPPORTED_FILE_TYPE', '未收到可导入的文件'))
  const controller = new AbortController()
  uploads.add(controller)
  const onAbort = () => controller.abort()
  request.signal.addEventListener('abort', onAbort, { once: true })
  const created: unknown[] = []
  let fileCount = 0
  try {
    const contentType = request.headers.get('content-type') ?? ''
    const busboy = Busboy({ headers: { 'content-type': contentType }, limits: { files: imports.limits.maxFiles + 1 } })
    const body = Readable.fromWeb(request.body as import('node:stream/web').ReadableStream)
    const pending: Promise<unknown>[] = []
    const done = new Promise<void>((resolve, reject) => {
      busboy.on('file', (_name: string, stream: Readable, filename: string) => {
        fileCount += 1
        const safeName = typeof filename === 'string' && filename ? filename : '未命名文件'
        pending.push(acceptFile(stream, safeName, fileCount, imports, storage, ownerId, controller.signal, stopped).then((item) => { created.push(item); return item }).catch((error) => {
          stream.resume()
          const failed = { originalFileName: safeName, status: 'failed', error: { code: 'IMPORT_STORAGE_FAILED', message: error instanceof Error ? error.message : '文件暂存失败，无法导入，请稍后重试' } }
          created.push(failed)
          return failed
        }))
      })
      busboy.on('error', reject)
      busboy.on('finish', () => { void Promise.all(pending).then(() => resolve(), reject) })
      body.on('error', reject)
    })
    body.pipe(busboy)
    await done
    if (controller.signal.aborted) return failure(new BookImportError('IMPORT_STORAGE_FAILED', '上传已取消，未完整接收的文件没有入队'))
    if (!fileCount) return failure(new BookImportError('UNSUPPORTED_FILE_TYPE', '未收到可导入的文件'))
    return json({ items: created }, 202)
  } catch (error) {
    return failure(error)
  } finally {
    request.signal.removeEventListener('abort', onAbort)
    uploads.delete(controller)
  }
}

async function acceptFile(stream: Readable, filename: string, fileCount: number, imports: BookImportService, storage: ImportStorage, ownerId: string, signal: AbortSignal, stopped: { value: boolean }) {
  const fileType = fileTypeForName(filename)
  if (!fileType) {
    stream.resume()
    return { originalFileName: filename, status: 'failed', error: { code: 'UNSUPPORTED_FILE_TYPE', message: '文件格式暂不支持，仅支持 TXT 和 EPUB 文件' } }
  }
  if (fileCount > imports.limits.maxFiles || stopped.value || signal.aborted) {
    stream.resume()
    return { originalFileName: filename, status: 'failed', error: { code: fileCount > imports.limits.maxFiles ? 'FILE_TOO_LARGE' : 'IMPORT_STORAGE_FAILED', message: fileCount > imports.limits.maxFiles ? '单次导入文件数量超过限制' : '上传已取消，文件没有入队' } }
  }
  let stored: Awaited<ReturnType<typeof stageUpload>> | null = null
  try {
    const aborting = new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(new Error('ABORTED'))
      else signal.addEventListener('abort', () => reject(new Error('ABORTED')), { once: true })
    })
    stored = await Promise.race([
      stageUpload(storage, stream, filename, fileType === 'txt' ? imports.limits.maxTxtBytes : imports.limits.maxEpubBytes),
      aborting,
    ])
    if (stopped.value || signal.aborted || !imports.isAccepting) throw new Error('ABORTED')
    const candidate: UploadCandidate = { originalFileName: filename, fileType, relativePath: stored.relativePath, fileHash: stored.fileHash, fileSize: stored.fileSize }
    stored = null
    return await imports.createTask(ownerId, candidate)
  } catch (error) {
    stream.resume()
    if (stored) await deleteStored(storage, stored.relativePath).catch(() => undefined)
    const tooLarge = error instanceof Error && error.message === 'FILE_TOO_LARGE'
    const aborted = error instanceof Error && error.message === 'ABORTED'
    return { originalFileName: filename, status: 'failed', error: { code: tooLarge ? 'FILE_TOO_LARGE' : aborted ? 'IMPORT_STORAGE_FAILED' : 'IMPORT_STORAGE_FAILED', message: tooLarge ? '文件过大，无法导入' : aborted ? '上传已取消，未完整文件已清理' : '文件暂存失败，无法导入，请稍后重试' } }
  }
}

/**
 * Every file under `dist/ui`, not just index.html. The page references
 * `assets/images/*.webp` and `assets/*.svg`, and the route registry keys on the
 * exact path, so an unregistered asset answers 404 inside the iframe.
 */
function listUiFiles(root: string): string[] {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath ?? root, entry.name)).split(sep).join('/'))
  return files.sort((a, b) => (a === 'index.html' ? -1 : b === 'index.html' ? 1 : a.localeCompare(b)))
}

function uiRoutes(uiDir: string, owner: Owner): HostRoute[] {
  const root = resolve(uiDir)
  return listUiFiles(root).map((name) => ({
    path: `${API}/ui/${name}`,
    methods: ['GET', 'HEAD'] as const,
    requestBody: 'buffered' as const,
    fetch: async (request: Request) => serveUi(root, name, request.method, owner),
  }))
}

async function serveUi(root: string, name: string, method: string, owner: Owner) {
  const file = resolve(root, name)
  if (!file.startsWith(root + sep)) return new Response('not found', { status: 404 })
  try {
    const raw = await readFile(file)
    const body = name === 'index.html' ? injectHostMarker(raw.toString('utf8'), owner) : raw
    const headers = { 'content-type': UI_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' }
    if (method === 'HEAD') return new Response(null, { status: 200, headers })
    return new Response(body, { headers })
  } catch {
    return new Response('not found', { status: 404 })
  }
}

function injectHostMarker(html: string, owner: Owner) {
  const marker = `<script>window.__SHUJIAN_HOST__=true;window.__SHUJIAN_OWNER__=${JSON.stringify({ id: owner.id, displayName: owner.displayName })};</script>`
  return html.includes('<head>') ? html.replace('<head>', `<head>${marker}`) : marker + html
}

export const hostAssetRoot = (pluginDir: string) => join(pluginDir, 'dist', 'ui')
void createReadStream
