/**
 * VAN-67 Step 3 closeout (part 2): shelf refresh + category search, run on a
 * fresh page so the long upload flow cannot leave stale frame handles behind.
 */
import { readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'

const here = 'D:/Vanta-pro/书见/VAN-67/verify'
const evidence = join(here, 'evidence')
const record = (id, status, observed) => {
  console.log(`[${status}] ${id} — ${JSON.stringify(observed).slice(0, 400)}`)
  appendFileSync(join(evidence, 'step3-closeout.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), id, status, observed })}\n`)
}
const url = readFileSync(join(here, 'logs/boot-18097.log'), 'utf8').match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)/)[1]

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

let shelfText = ''
for (let i = 0; i < 20; i += 1) {
  shelfText = await shujian.locator('#v3BooksGrid').innerText().catch(() => '')
  if (/\d+\s*本/.test(shelfText)) break
  await page.waitForTimeout(500)
}
const counts = (shelfText.match(/(\d+)\s*本/g) || []).join(',')
record('shelf-refresh-after-upload', /\d+\s*本/.test(shelfText) ? 'PASS' : 'FAIL', { counts, hasLatestUpload: shelfText.includes('收口上传书') || shelfText.includes('关闭验证书'), excerpt: shelfText.slice(0, 200) })

// The category strip is re-rendered by the page's own polling loop; a native
// DOM click bypasses Playwright's stability wait instead of chasing detachments.
await shujian.locator('[data-v3-shelf-category="other"]').first().evaluate((el) => el.click())
await shujian.locator('#v3ShelfSearch').waitFor({ timeout: 8000 })
// The search input is also re-created on each render; fill through the DOM.
await shujian.evaluate(() => {
  const input = document.getElementById('v3ShelfSearch')
  if (!input) throw new Error('search box missing')
  input.value = '关闭验证'
  input.dispatchEvent(new Event('input', { bubbles: true }))
})
await page.waitForTimeout(600)
const searchResult = await shujian.locator('#v3BooksGrid').innerText()
record('page-search', searchResult.includes('关闭验证书') ? 'PASS' : 'FAIL', { result: searchResult.slice(0, 300) })

await browser.close()
