import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { PrismaClient } from '@prisma/client'
import { BookImportService } from '../backend/src/modules/book-import/service.js'
import { createImportStorage, stageUpload, fileExists } from '../backend/src/modules/book-import/storage.js'
import { removeOwnedLocalBook, BookRemovalError } from '../backend/src/modules/books/service.js'

const roots: string[] = []
const clients: PrismaClient[] = []

async function database() {
  const root = join(tmpdir(), `shujian-remove-${randomUUID()}`)
  mkdirSync(root, { recursive: true })
  roots.push(root)
  const file = join(root, 'remove.sqlite')
  const url = `file:${file.replaceAll('\\', '/')}`
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' })
  const client = new PrismaClient({ datasources: { db: { url } } })
  clients.push(client)
  return { root, client }
}

const prose = (label: string) => Array.from({ length: 45 }, (_, index) => `${label} 第 ${index + 1} 段用于删除验证的正文内容，具有足够长度以建立本地学习证据。`).join('\n\n')

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('Step 3 local book removal', () => {
  it('deletes an unreferenced local book and keeps a file still referenced by another import', async () => {
    const { root, client } = await database()
    const owner = await client.user.create({ data: { externalKey: 'dsh-profile:owner', displayName: '书见' } })
    const storage = createImportStorage(join(root, 'data', 'shujian'))
    const service = new BookImportService(client, { storage, ownerScope: owner.id, workerId: 'remove-worker' })
    const first = await stageUpload(storage, Readable.from(Buffer.from(`书名：可删除书\n作者：甲\n\n${prose('可删除')}`, 'utf8')), '可删除书.txt', 1024 * 1024)
    const created = await service.createTask(owner.id, { originalFileName: '可删除书.txt', fileType: 'txt', ...first })
    const settled = await waitFor(service, owner.id, created.id)
    expect(settled.status).toBe('completed')
    const shared = await client.bookImport.findUniqueOrThrow({ where: { id: created.id } })
    await client.bookImport.create({ data: { userId: owner.id, originalFileName: '共享引用.txt', fileType: 'txt', fileSize: 1, fileHash: 'abc', internalFilePath: shared.internalFilePath, status: 'failed' } })
    const result = await removeOwnedLocalBook(client, storage, owner.id, settled.book.id, { begin: () => service.beginDeletion(), end: () => service.endDeletion() })
    expect(result).toMatchObject({ deleted: true, fileCleanup: 'complete', retainedSharedFiles: 1 })
    expect(await client.book.count({ where: { id: settled.book.id } })).toBe(0)
    expect(await fileExists(storage, shared.internalFilePath)).toBe(true)
    expect(service.isAccepting).toBe(true)
  })

  it('refuses a book with a learning session and reports partial cleanup', async () => {
    const { root, client } = await database()
    const owner = await client.user.create({ data: { externalKey: 'dsh-profile:owner', displayName: '书见' } })
    const storage = createImportStorage(join(root, 'data', 'shujian'))
    const service = new BookImportService(client, { storage, ownerScope: owner.id, workerId: 'protect-worker' })
    const staged = await stageUpload(storage, Readable.from(Buffer.from(`书名：有学习记录\n作者：乙\n\n${prose('学习')}`, 'utf8')), '有学习记录.txt', 1024 * 1024)
    const created = await service.createTask(owner.id, { originalFileName: '有学习记录.txt', fileType: 'txt', ...staged })
    const settled = await waitFor(service, owner.id, created.id)
    await client.learningSession.create({ data: { userId: owner.id, bookId: settled.book.id, localDate: '2026-10-14', timezone: 'Asia/Shanghai', topic: '保护', sourceGrades: '[]', coveredChapterIds: '[]', questionCount: 1 } })
    await expect(removeOwnedLocalBook(client, storage, owner.id, settled.book.id)).rejects.toMatchObject({ statusCode: 409, code: 'BOOK_HAS_LEARNING' })
    expect(await client.book.count({ where: { id: settled.book.id } })).toBe(1)

    const removable = await stageUpload(storage, Readable.from(Buffer.from(`书名：清理失败书\n作者：丙\n\n${prose('清理')}`, 'utf8')), '清理失败书.txt', 1024 * 1024)
    const second = await service.createTask(owner.id, { originalFileName: '清理失败书.txt', fileType: 'txt', ...removable })
    const done = await waitFor(service, owner.id, second.id)
    const partial = await removeOwnedLocalBook(client, storage, owner.id, done.book.id, undefined, async () => { throw new Error('FILE_CLEANUP_FAILED') })
    expect(partial).toMatchObject({ deleted: true, fileCleanup: 'partial' })
    expect(partial.failedFiles).toBeGreaterThan(0)
    expect(await client.book.count({ where: { id: done.book.id } })).toBe(0)
  })
})

async function waitFor(service: BookImportService, userId: string, id: string) {
  for (let index = 0; index < 100; index += 1) {
    const item = await service.get(userId, id)
    if (item && ['completed', 'duplicate', 'failed'].includes(item.status)) return item
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('import did not settle')
}

void BookRemovalError
