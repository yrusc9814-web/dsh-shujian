/**
 * VAN-67 Step 3 final closeout checks:
 *  1. Book details → chapter "查看原文" shows Evidence content, locator and paragraph range.
 *  2. A genuinely broken EPUB yields a failed import with a page retry button;
 *     clicking retry re-runs the task (attempt increments, still failed as expected).
 */
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const here = 'D:/Vanta-pro/书见/VAN-67/verify'
const evidence = join(here, 'evidence')
const record = (id, status, observed) => {
  console.log(`[${status}] ${id} — ${JSON.stringify(observed).slice(0, 420)}`)
  appendFileSync(join(evidence, 'step3-closeout.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), id, status, observed })}\n`)
}
const url = readFileSync(join(here, 'logs/boot-18098.log'), 'utf8').match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/)[1]

const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()
await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.getByRole('dialog', { name: '预览版说明' }).getByRole('button', { name: '继续' }).click({ timeout: 5000 }).catch(() => {})
for (let i = 0; i < 5; i += 1) {
  const dialogs = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].filter((el) => el.offsetParent !== null).length).catch(() => 0)
  if (!dialogs) break
  await page.keyboard.press('Escape').catch(() => {})
  await page.waitForTimeout(300)
}
await page.getByRole('navigation', { name: '全局面板' }).getByRole('button', { name: '书见' }).click({ timeout: 8000, force: true })
await page.waitForTimeout(1500)
const shujian = page.frames().find((f) => f.url().includes('/api/shujian/ui/'))
if (!shujian) throw new Error('shujian iframe frame not found')

// ── 1. Details → chapter evidence view ─────────────────────────────────────
await page.evaluate(() => { document.querySelector('iframe').contentWindow.v3OpenImportModal() })
await shujian.locator('#localImportInput').waitFor({ state: 'attached', timeout: 8000 })
let historyText = ''
for (let i = 0; i < 20; i += 1) {
  historyText = await shujian.locator('#v3ImportPanel:not(.hidden), #localImportPanel:not(.hidden)').innerText().catch(() => '')
  if (historyText.includes('受保护书')) break
  await page.waitForTimeout(500)
}
await shujian.evaluate(() => {
  const buttons = [...document.querySelectorAll('[data-import-action="details"]')]
  buttons.find((b) => b.closest('.local-import-item')?.textContent.includes('受保护书'))?.click()
})
// Wait until the modal body IS the book details (the import modal reuses #mBody).
let detailText = ''
for (let i = 0; i < 20; i += 1) {
  detailText = await shujian.locator('#mBody').innerText().catch(() => '')
  if (detailText.includes('章节目录') && detailText.includes('受保护书')) break
  await page.waitForTimeout(400)
}
const hasViewButton = await shujian.locator('#mBody [data-import-action="chapter-evidence"]').count()
record('details-evidence-entry', detailText.includes('查看原文') && hasViewButton > 0 ? 'PASS' : 'FAIL', { buttons: hasViewButton, detailExcerpt: detailText.slice(0, 240) })

// Click the first chapter-evidence button inside the details modal.
await shujian.evaluate(() => { document.querySelector('#mBody [data-import-action="chapter-evidence"]')?.click() })
let evidenceText = ''
for (let i = 0; i < 10; i += 1) {
  evidenceText = await shujian.locator('#mTitle').innerText().catch(() => '')
  if (evidenceText.includes('章节原文')) break
  await page.waitForTimeout(500)
}
evidenceText += '\n' + await shujian.locator('#mBody').innerText().catch(() => '')
const hasContent = evidenceText.length > 120
const hasLocator = /定位符/.test(evidenceText)
const hasRange = /段落\s*\d+/.test(evidenceText)
record('evidence-original-text', evidenceText.includes('章节原文') && hasContent && hasLocator && hasRange ? 'PASS' : 'FAIL', { hasContent, hasLocator, hasRange, excerpt: evidenceText.slice(0, 320) })
await shujian.locator('#mClose').click().catch(() => { })
await page.evaluate(() => { document.querySelector('iframe').contentWindow.closeModal() }).catch(() => {})
await page.waitForTimeout(500)

// ── 2. Failed import → page retry ──────────────────────────────────────────
// A genuinely broken EPUB: not a zip at all. The task settles failed with
// EPUB_INVALID — a legal, retryable page state (retry re-runs, still fails).
const brokenPath = join(evidence, 'closeout-broken.epub')
writeFileSync(brokenPath, 'this is not a zip archive at all', 'utf8')
await page.evaluate(() => { document.querySelector('iframe').contentWindow.v3OpenImportModal() })
await shujian.locator('#localImportInput').waitFor({ state: 'attached', timeout: 8000 })
await shujian.locator('#localImportInput').setInputFiles(brokenPath)
let failedText = ''
for (let i = 0; i < 30; i += 1) {
  failedText = await shujian.locator('#v3ImportPanel:not(.hidden), #localImportPanel:not(.hidden)').innerText().catch(() => '')
  if (failedText.includes('导入失败')) break
  await page.waitForTimeout(500)
}
record('failed-retry-button-shown', failedText.includes('导入失败') && failedText.includes('重试') ? 'PASS' : 'FAIL', { excerpt: failedText.slice(0, 300) })

// Click retry through the page and verify via the Host that some broken-task
// attempt actually grew (the history now holds several same-name records).
const before = await shujian.evaluate(async () => {
  const response = await fetch('/api/shujian/imports/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  const body = await response.json()
  return (body.items || []).filter((e) => e.originalFileName === 'closeout-broken.epub' && e.status === 'failed').map((e) => ({ id: e.id, attempt: e.attempt }))
})
const beforeMax = Math.max(...before.map((e) => e.attempt))
await shujian.evaluate(() => {
  const buttons = [...document.querySelectorAll('[data-import-action="retry"]')]
  buttons.find((b) => b.closest('.local-import-item')?.textContent.includes('closeout-broken.epub'))?.click()
})
let after = []
let attemptAfter = beforeMax
for (let i = 0; i < 30; i += 1) {
  after = await shujian.evaluate(async () => {
    const response = await fetch('/api/shujian/imports/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    const body = await response.json()
    return (body.items || []).filter((e) => e.originalFileName === 'closeout-broken.epub' && e.status === 'failed').map((e) => ({ id: e.id, attempt: e.attempt }))
  })
  const grown = after.some((e) => e.attempt > beforeMax)
  if (grown) { attemptAfter = Math.max(...after.map((e) => e.attempt)); break }
  await page.waitForTimeout(500)
}
const retriedText = await shujian.locator('#v3ImportPanel:not(.hidden), #localImportPanel:not(.hidden)').innerText().catch(() => '')
record('page-retry-reruns-task', attemptAfter > beforeMax && retriedText.includes('导入失败') ? 'PASS' : 'FAIL', { attemptBefore: beforeMax, attemptAfter, stillFailedAsExpected: retriedText.includes('导入失败'), excerpt: retriedText.slice(0, 260) })

await browser.close()
