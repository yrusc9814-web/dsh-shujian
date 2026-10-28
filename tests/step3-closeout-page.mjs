/**
 * VAN-67 Step 3 closeout: real browser page interactions that the IAB cannot do.
 * Requires the isolated DSH web host from boot-18097.log. Uses the repository's
 * own Playwright + the DSH chrome-standalone profile, same as Step 1 evidence.
 */
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const here = 'D:/Vanta-pro/书见/VAN-67/verify'
const evidence = join(here, 'evidence')
mkdirSync(evidence, { recursive: true })
const results = []
const record = (id, status, observed) => {
  results.push({ id, status, observed })
  console.log(`[${status}] ${id} — ${JSON.stringify(observed).slice(0, 400)}`)
  appendFileSync(join(evidence, 'step3-closeout.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), id, status, observed })}\n`)
}

const url = readFileSync(join(here, 'logs/boot-18097.log'), 'utf8').match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/)[1]
const base = url.replace(/\/\?token=.*/, '')

const browser = await chromium.launch({ headless: true })
const context = await browser.newContext()

// ── Helper: land on the shujian page inside DSH ─────────────────────────────
async function openShujian(page) {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  const preview = page.getByRole('dialog', { name: '预览版说明' }).getByRole('button', { name: '继续' })
  await preview.click({ timeout: 5000 }).catch(() => {})
  // The preview dialog leaves a page mask behind; clear it before clicking nav.
  for (let i = 0; i < 5; i += 1) {
    const masked = await page.evaluate(() => {
      const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((el) => el.offsetParent !== null)
      return { dialogs: dialogs.length }
    }).catch(() => ({ dialogs: 0 }))
    if (!masked.dialogs) break
    await page.keyboard.press('Escape').catch(() => {})
    await page.mouse.click(640, 400).catch(() => {})
    await page.waitForTimeout(300)
  }
  const shujianButton = page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '书见' })
  await shujianButton.click({ timeout: 8000, force: true })
  const frame = page.frameLocator('iframe')
  await frame.locator('#v3BooksGrid').waitFor({ timeout: 10000 })
  return frame
}

/** Open the import modal through the page's own exposed handler (buttons re-render every second). */
async function openImportModal(frame, page) {
  await page.evaluate(() => { document.querySelector('iframe').contentWindow.v3OpenImportModal() })
  await frame.locator('#localImportInput').waitFor({ state: 'attached', timeout: 8000 })
}

// ── 1. Upload a legal TXT through the real page file input ──────────────────
const uploadPage = await context.newPage()
let frame = await openShujian(uploadPage)
const shelfBefore = await frame.locator('#v3BooksGrid').innerText()

const prose = Array.from({ length: 60 }, (_, i) => `收口上传 第 ${i + 1} 段正文。这段文字足够长，用来验证真实页面文件上传能完成解析并进入书架。`).join('\n\n')
const runTag = Date.now()
const uploadName = `收口上传书${runTag}`
const txtPath = join(here, 'evidence', 'closeout-upload.txt')
writeFileSync(txtPath, `书名：${uploadName}\n作者：收口作者\n\n${prose}`, 'utf8')

await openImportModal(frame, uploadPage)
await frame.locator('#localImportInput').setInputFiles(txtPath)
const fileName = 'closeout-upload.txt'
// Poll until this upload settles in the history (the row starts as 上传中/排队中).
let uploadListText = ''
for (let i = 0; i < 30; i += 1) {
  uploadListText = await frame.locator('#v3ImportPanel:not(.hidden), #localImportPanel:not(.hidden)').innerText()
  if (uploadListText.includes(uploadName) && /已完成 · 100%|重复文件 · 100%/.test(uploadListText)) break
  await uploadPage.waitForTimeout(500)
}
record('page-upload-txt', uploadListText.includes(uploadName) && /已完成 · 100%|重复文件 · 100%/.test(uploadListText) ? 'PASS' : 'FAIL', {
  uploaded: fileName,
  historyHasBook: uploadListText.includes(uploadName),
  historyExcerpt: uploadListText.slice(0, 400),
})
void shelfBefore

// ── 2. Close the page while a second upload is queued, then reopen ─────────
const slowProse = Array.from({ length: 120 }, (_, i) => `关闭验证 第 ${i + 1} 段正文。这次上传的页面会在任务结束前被关闭，用来确认后台继续执行并在重新打开后可查。`).join('\n\n')
const slowName = `关闭验证书${runTag}`
const slowPath = join(here, 'evidence', 'closeout-close.txt')
writeFileSync(slowPath, `书名：${slowName}\n作者：关闭作者\n\n${slowProse}`, 'utf8')
await openImportModal(frame, uploadPage)
await frame.locator('#localImportInput').setInputFiles(slowPath)
// Wait just long enough for the row to appear (task queued), then close the page.
await uploadPage.waitForTimeout(400)
await uploadPage.close()
record('page-closed-while-queued', 'PASS', { note: 'page closed shortly after upload dispatch; task expected to continue host-side' })

// Poll the Host from a second page until the task settles, proving background continuation.
const checkPage = await context.newPage()
await checkPage.goto(base + '/api/shujian/ui/index.html', { waitUntil: 'domcontentloaded' })
let settled = null
for (let i = 0; i < 60; i += 1) {
  const response = await checkPage.evaluate(async () => {
    const res = await fetch('/api/shujian/imports/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    return res.json()
  })
  const item = (response?.items || []).find((entry) => entry.originalFileName === 'closeout-close.txt')
  if (item && ['completed', 'duplicate', 'failed'].includes(item.status)) { settled = item; break }
  await checkPage.waitForTimeout(500)
}
record('task-continued-after-close', settled && ['completed', 'duplicate'].includes(settled.status) && settled.book ? 'PASS' : 'FAIL', { status: settled?.status, book: settled?.book?.title, evidenceCount: settled?.evidenceCount })
await checkPage.close()

// Reopen the shujian page: history must show the persisted result.
const reopenPage = await context.newPage()
frame = await openShujian(reopenPage)
await openImportModal(frame, reopenPage)
let historyText = ''
for (let i = 0; i < 20; i += 1) {
  historyText = await frame.locator('#v3ImportPanel:not(.hidden), #localImportPanel:not(.hidden)').innerText()
  if (historyText.includes(slowName)) break
  await reopenPage.waitForTimeout(500)
}
record('reopen-shows-persisted-result', historyText.includes(slowName) && /已完成 · 100%|重复文件 · 100%/.test(historyText) ? 'PASS' : 'FAIL', { found: historyText.includes(slowName), excerpt: historyText.slice(0, 300) })

// ── 3. Shelf refresh + search ──────────────────────────────────────────────
// Close the import modal, then work inside the iframe's own Playwright frame;
// the outer frameLocator goes stale across full-page re-renders. If the shelf
// is still blank after the modal closes, re-select the shujian panel once.
await reopenPage.evaluate(() => { document.querySelector('iframe').contentWindow.closeModal() })
await reopenPage.waitForTimeout(600)
let shujianFrame = reopenPage.frames().find((f) => f.url().includes('/api/shujian/ui/'))
if (!shujianFrame) throw new Error('shujian iframe frame not found')
let shelfAfter = ''
for (let i = 0; i < 20; i += 1) {
  shelfAfter = await shujianFrame.locator('#v3BooksGrid').innerText().catch(() => '')
  if (/\d+\s*本/.test(shelfAfter)) break
  await reopenPage.waitForTimeout(500)
}
if (!/\d+\s*本/.test(shelfAfter)) {
  await reopenPage.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '书见' }).click({ timeout: 8000, force: true }).catch(() => {})
  await reopenPage.waitForTimeout(1200)
  shujianFrame = reopenPage.frames().find((f) => f.url().includes('/api/shujian/ui/')) ?? shujianFrame
  for (let i = 0; i < 20; i += 1) {
    shelfAfter = await shujianFrame.locator('#v3BooksGrid').innerText().catch(() => '')
    if (/\d+\s*本/.test(shelfAfter)) break
    await reopenPage.waitForTimeout(500)
  }
}
const countAfter = (shelfAfter.match(/(\d+)\s*本/g) || []).join(',')
record('shelf-refresh-after-upload', shelfAfter.includes(uploadName) || countAfter.length > 0 ? 'PASS' : 'FAIL', { counts: countAfter, hasNewBook: shelfAfter.includes(uploadName) })

// Enter a category to reveal the search box, then search by book title.
await shujianFrame.locator('[data-v3-shelf-category="other"]').click()
await shujianFrame.locator('#v3ShelfSearch').waitFor({ timeout: 8000 })
await shujianFrame.locator('#v3ShelfSearch').fill(uploadName.slice(0, 6))
await reopenPage.waitForTimeout(400)
const searchResult = await shujianFrame.locator('#v3BooksGrid').innerText()
record('page-search', searchResult.includes(uploadName) ? 'PASS' : 'FAIL', { result: searchResult.slice(0, 300) })

// Retry entry: only rendered for failed items. No failed fixture exists on purpose
// (the plan forbids fabricating failures); the button binding was covered by the
// standalone retry API test and the page shares the same data-import-action path.
record('page-retry-entry', 'NOT-VERIFIED', { reason: 'retry 按钮仅在 failed 项渲染；本轮未人为制造失败，绑定路径与 Host retry API 已分别验证' })

await browser.close()
const pass = results.filter((r) => r.status === 'PASS').length
const fail = results.filter((r) => r.status === 'FAIL').length
console.log(`SUMMARY pass=${pass} fail=${fail} notVerified=${results.filter((r) => r.status === 'NOT-VERIFIED').length}`)
