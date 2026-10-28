import { readFileSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { PrismaClient } from '@prisma/client'

const verify = 'D:/Vanta-pro/书见/VAN-67/verify'
const url = readFileSync(join(verify, 'logs/boot-18095.log'), 'utf8').match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/)[1]
const base = url.replace(/\/\?token=.*/, '')
const cookie = ((await fetch(url, { redirect: 'manual' })).headers.get('set-cookie') ?? '').split(';')[0]
const evidence = join(verify, 'evidence/step3-batch3.jsonl')
const record = (id, status, observed) => {
  console.log(`[${status}] ${id} — ${JSON.stringify(observed).slice(0, 500)}`)
  appendFileSync(evidence, `${JSON.stringify({ at: new Date().toISOString(), id, status, observed })}\n`)
}
async function post(path, body, headers = { 'content-type': 'application/json' }) {
  const response = await fetch(base + path, { method: 'POST', headers: { cookie, ...headers }, body })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-json */ }
  return { status: response.status, json }
}
async function upload(name, text) {
  const boundary = `----rm-${randomUUID()}`
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n`),
    Buffer.from(text),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const created = await post('/api/shujian/imports/upload', payload, { 'content-type': `multipart/form-data; boundary=${boundary}` })
  const id = created.json?.items?.[0]?.id
  for (let index = 0; index < 40; index += 1) {
    const current = await post('/api/shujian/imports/get', JSON.stringify({ id }))
    if (['completed', 'failed', 'duplicate'].includes(current.json?.status)) return current.json
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return null
}
const prose = (label) => Array.from({ length: 45 }, (_, index) => `${label} 第 ${index + 1} 段用于真实删除验证的正文内容，具有足够长度以建立本地学习证据。`).join('\n\n')
const removable = await upload('可删除书.txt', `书名：可删除书\n作者：甲\n\n${prose('可删除')}`)
const removed = await post('/api/shujian/books/remove', JSON.stringify({ bookId: removable.book.id }))
const shelf = await post('/api/shujian/books/list', '{}')
record('remove-clean', removed.status === 200 && removed.json?.deleted === true && removed.json?.fileCleanup === 'complete' && !shelf.json?.items?.some((book) => book.id === removable.book.id) ? 'PASS' : 'FAIL', { status: removed.status, body: removed.json, shelf: shelf.json?.items?.map((book) => book.title) })

const protectedBook = await upload('受保护书.txt', `书名：受保护书\n作者：乙\n\n${prose('保护')}`)
const state = await (await fetch(`${base}/api/shujian/state`, { headers: { cookie } })).json()
const prisma = new PrismaClient({ datasources: { db: { url: `file:${state.database.paths.databaseFile.replaceAll('\\', '/')}` } } })
await prisma.learningSession.create({ data: { userId: state.database.owner.id, bookId: protectedBook.book.id, localDate: '2026-10-14', timezone: 'Asia/Shanghai', topic: '保护', sourceGrades: '[]', coveredChapterIds: '[]', questionCount: 1 } })
await prisma.$disconnect()
const denied = await post('/api/shujian/books/remove', JSON.stringify({ bookId: protectedBook.book.id }))
const stillThere = await post('/api/shujian/books/list', '{}')
record('remove-protected', denied.status === 409 && denied.json?.error?.code === 'BOOK_HAS_LEARNING' && stillThere.json?.items?.some((book) => book.id === protectedBook.book.id) ? 'PASS' : 'FAIL', { status: denied.status, body: denied.json, present: stillThere.json?.items?.some((book) => book.id === protectedBook.book.id) })
const page = await (await fetch(`${base}/api/shujian/ui/index.html`, { headers: { cookie } })).text()
record('remove-page-copy', page.includes('书籍已删除，部分文件未清理') && page.includes('删除书籍') ? 'PASS' : 'FAIL', { partial: page.includes('书籍已删除，部分文件未清理'), button: page.includes('删除书籍') })
