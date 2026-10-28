/**
 * tests/ui-regression.mjs — 书见 UI 回归（VAN-62 重写：原七栏目工作台回归已随产品边界收口移除）。
 *
 * 覆盖（真实浏览器 + 真实 frontend/index.html + 假后端，零联网）：
 *   1. 书见单一导航与默认入口（书见），页面三区（今日训练 / 我的书架 / 成长数据）渲染；
 *   2. 书架有书态（/learning/practice-books fixture）；
 *   3. 导入书籍弹层可打开、文件输入可用并触发上传（TXT/EPUB 导入入口）；
 *   4. 设置弹层：仅「昵称 / AI 服务」两个分类；AI 服务列表按 Runtime SoT 渲染；
 *   5. 已移除的工作台入口（每日计划/待办/周总结/技巧库/时事热点/喝水提醒、天气、助手）不可达；
 *   6. 多尺寸响应式：无横向溢出、三区仍在；
 *   7. 持久化：浏览器数据写入 localStorage、恶意 HTML 转义、异步令牌最新者胜、去抖保存；
 *   8. 截图输出到 tests/screenshots/<尺寸>/01-books.png 与 02-console.png。
 *
 * 运行：node tests/ui-regression.mjs
 */
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const root = process.cwd();
const port = 4175;
const sizes = [[1440, 900, '1440x900'], [1280, 800, '1280x800'], [1024, 768, '1024x768'], [900, 700, '900x700'], [860, 700, '860x700'], [768, 1024, '768x1024'], [430, 932, '430x932'], [390, 844, '390x844'], [375, 812, '375x812'], [360, 800, '360x800'], [320, 800, '320x800']];
const screenshotRoot = join(root, 'tests', 'screenshots');
sizes.forEach(([, , dir]) => mkdirSync(join(screenshotRoot, dir), { recursive: true }));
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml' };

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  const relative = decodeURIComponent(url.pathname.replace(/^\/+/, '')) || 'frontend/index.html';
  const file = normalize(join(root, relative));
  if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); res.end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

const failures = [];
let browser;
let importUploadReceived = false;
let importPollCount = 0;
let importHistoryRequests = 0;
const bookFixture = [{
  id: '11111111-1111-4111-8111-111111111111',
  title: '受控练习书', displayTitle: '受控练习书', categoryId: 'communication', authors: ['测试作者'],
  eligibleChapterCount: 2, sourceGrades: ['A'], learnedCount: 3, lastLearnedAt: '2026-10-01T00:00:00.000Z',
  metadata: { intro: '用于验证读书会首页与训练池状态。', tags: ['沟通', '练习'] },
  pool: { id: '19191919-1919-4919-8919-191919191919', status: 'ready', targetCount: 30, readyCount: 30, lastError: null },
}];
const importFixtureItem = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', originalFileName: '书见回归样本.txt', fileType: 'txt', fileSize: 4096,
  status: 'completed', progress: 100, attempt: 1, detectedEncoding: 'utf-8', chapterCount: 2, evidenceCount: 4, characterCount: 4200,
  warnings: [], failureCode: null, failureMessage: null,
  book: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: '书见回归样本', authors: ['测试作者'] },
  duplicateOfImportId: null, createdAt: '2026-10-01T00:00:00.000Z', startedAt: '2026-10-01T00:00:01.000Z', completedAt: '2026-10-01T00:00:03.000Z',
};

async function main() {
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem('sheep_wb_welcomed', '1');
    localStorage.setItem('sheep_workbench_identity_v1', JSON.stringify({ version: 1, identity: 'ui-regression', createdAt: '2026-10-01T00:00:00.000Z' }));
    localStorage.setItem('sheep_workbench_data', JSON.stringify({
      version: '1.0.0',
      settings: { userName: 'UI 回归', avatar: '', activePage: 'books', bookTab: 'practice', theme: 'light', lastSavedAt: '', aiUrl: '', aiModel: '', aiKeyConfigured: false },
      dailyPlans: [], weeklySummaries: [], aiTips: [], books: [], readingNotes: [], quotes: [], newsItems: [], aiReads: [], backups: [],
    }));
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('requestfailed', (r) => requestFailures.push(`${r.method()} ${r.url()} ${r.failure()?.errorText || ''}`));

  // 前端 API base 指向本地假后端（同源 /api 前缀，由路由拦截）
  await context.addInitScript(`window.PRACTICE_API_BASE = 'http://127.0.0.1:${port}/api';`);
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const path = url.pathname.replace(/^\/api/, '');
    const respond = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/users/identity-probe') return respond({ localUsers: [], split: false });
    if (path === '/v1/credentials') return respond({ enabled: false, hasKey: false, apiUrl: '', model: '', apiType: 'chat-completions', keyTail: '' });
    if (path === '/v1/ai/provider-profiles') return respond({ profiles: [{ id: 'svc-ui-1', name: 'UI 回归服务', apiUrl: 'https://fixture.test/v1', apiType: 'chat-completions', defaultModel: 'fixture-model', enabled: true, hasKey: true, keyTail: 'test', catalogFetchedAt: '2026-10-01T00:00:00.000Z', catalogStale: false, catalogState: 'fresh', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' }] });
    if (path === '/v1/ai/provider-default') return respond({ profileId: 'svc-ui-1' });
    if (path === '/learning/practice-books') return respond({ items: bookFixture });
    if (path === '/learning/home') return respond({ book: bookFixture[0], pool: bookFixture[0].pool, activeRun: null, streak: 0, stats: null });
    if (path === '/learning/pools/active') return respond({ items: [] });
    if (path === '/learning/history') return respond({ items: [], page: 1, pageSize: 100, total: 0 });
    if (path === '/knowledge/mastery') return respond({ items: [] });
    if (path === '/reviews/today') return respond({ items: [], due: 0 });
    if (path === '/books/imports') { importHistoryRequests += 1; return respond({ items: importHistoryRequests > 1 ? [importFixtureItem] : [] }); }
    if (path === '/books/import' && method === 'POST') { importUploadReceived = true; return respond({ items: [{ ...importFixtureItem, status: 'queued', progress: 0, completedAt: null }] }, 202); }
    if (path === `/books/imports/${importFixtureItem.id}`) { importPollCount += 1; return respond(importPollCount > 1 ? importFixtureItem : { ...importFixtureItem, status: 'parsing', progress: 40, completedAt: null }); }
    if (path === '/books/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/import-details') return respond({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: '书见回归样本', authors: ['测试作者'], language: 'zh-CN', coverUrl: null, chapters: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', editionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', number: 1, title: '第一章' }], evidenceCount: 4, allowedForLearning: true, warnings: [] });
    if (path === '/v1/ai/provider-profiles/legacy-migration' && method === 'POST') return respond({ status: 'skipped', profileId: null, reason: 'no-legacy-key' });
    if (path === '/ai/soul') return respond({ content: '' });
    if (path.startsWith('/learning/legacy-reading')) return respond({ books: [], notes: [], quotes: [] });
    if (path === '/v1/weather/status') return respond({ host: '', hasKey: false, keyTail: '', city: '', locationId: '', updatedAt: '', last: null });
    return respond({ ok: true, items: [], profileId: null, profiles: [] });
  });

  const url = `http://127.0.0.1:${port}/frontend/index.html`;
  const shot = async (dir, name) => page.screenshot({ path: join(screenshotRoot, dir, name) });

  /* ===== A. 书见导航与三区（默认入口） ===== */
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('#v3TodayZone') !== null, undefined, { timeout: 8000 });
  const nav = await page.$$eval('.nav-item', (els) => els.map((e) => ({ page: e.dataset.page, text: e.textContent.trim() })));
  if (nav.length !== 1 || nav[0].page !== 'books' || !nav[0].text.includes('书见')) throw new Error(`书见导航异常: ${JSON.stringify(nav)}`);
  const zones = await page.evaluate(() => ({
    today: !!document.querySelector('#v3TodayZone'),
    books: !!document.querySelector('#v3BooksZone'),
    growth: !!document.querySelector('#v3GrowthZone'),
    title: document.querySelector('.p-title')?.textContent?.trim() || '',
    active: document.querySelector('.nav-item.active')?.dataset.page || '',
  }));
  if (!zones.today || !zones.books || !zones.growth) throw new Error(`书见三区缺失: ${JSON.stringify(zones)}`);
  if (zones.title !== '书见' || zones.active !== 'books') throw new Error(`默认入口异常: ${JSON.stringify(zones)}`);

  /* ===== B. 书架有书态 ===== */
  await page.waitForFunction(() => (document.querySelector('#v3BooksGrid')?.textContent || '').includes('受控练习书'), undefined, { timeout: 8000 });
  const shelfReady = await page.evaluate(() => (document.querySelector('#v3BooksGrid')?.textContent || '').includes('1 本'));
  if (!shelfReady) throw new Error('书架未显示 fixture 书籍数量');

  /* ===== C. 导入弹层与导入链路 ===== */
  await page.evaluate(() => document.querySelector('#v3BooksImportEntry')?.click());
  await page.waitForFunction(() => !document.querySelector('#mask')?.classList.contains('hidden'), undefined, { timeout: 5000 });
  const importModal = await page.evaluate(() => ({ file: !!document.querySelector('#localImportInput'), title: document.querySelector('#mTitle')?.textContent?.trim() || '' }));
  if (!importModal.file) throw new Error(`导入弹层缺少文件输入: ${JSON.stringify(importModal)}`);
  await page.setInputFiles('#localImportInput', { name: '书见回归样本.txt', mimeType: 'text/plain', buffer: Buffer.from('书名：书见回归样本\n作者：测试作者\n\n第一章\n\n用于 UI 回归的正文内容。', 'utf8') });
  await page.waitForFunction(() => (document.querySelector('#localImportPanel')?.textContent || '').includes('书见回归样本'), undefined, { timeout: 10000 }).catch(() => {});
  if (!importUploadReceived) throw new Error('未收到导入上传请求');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);

  /* ===== D. 设置：仅昵称与 AI 服务 ===== */
  await page.evaluate(() => document.querySelector('#setBtn').click());
  await page.waitForFunction(() => document.querySelector('#setPanel')?.classList.contains('open'), undefined, { timeout: 5000 });
  const tabs = await page.$$eval('#setPanel .set-nav-item', (els) => els.map((e) => e.getAttribute('data-set-tab')));
  if (JSON.stringify(tabs) !== JSON.stringify(['nickname', 'ai'])) throw new Error(`设置分类异常: ${JSON.stringify(tabs)}`);
  await page.evaluate(() => document.querySelector('#setPanel .set-nav-item[data-set-tab="ai"]').click());
  await page.waitForFunction(() => (document.querySelector('#aiSvcList')?.textContent || '').includes('UI 回归服务'), undefined, { timeout: 8000 });
  const aiSvc = await page.evaluate(() => ({ add: !!document.querySelector('#aiSvcAddBtn'), list: document.querySelector('#aiSvcList')?.textContent?.slice(0, 80) || '' }));
  if (!aiSvc.add) throw new Error('AI 服务页缺少添加按钮');
  await page.evaluate(() => document.querySelector('#setClose')?.click());
  await page.waitForTimeout(400);

  /* ===== E. 已移除的工作台入口不可达 ===== */
  const removed = await page.evaluate(() => ({
    daily: !!document.querySelector('[data-page="daily"]'),
    todo: !!document.querySelector('[data-page="todo"]'),
    weekly: !!document.querySelector('[data-page="weekly"]'),
    tips: !!document.querySelector('[data-page="tips"]'),
    news: !!document.querySelector('[data-page="news"]'),
    water: !!document.querySelector('[data-page="water"]'),
    weather: !!document.querySelector('#weatherPill'),
    robot: !!document.querySelector('#robot'),
    aiFull: !!document.querySelector('#aiFull'),
    weatherTab: !!document.querySelector('#setPanel [data-set-tab="weather"]'),
    soulTab: !!document.querySelector('#setPanel [data-set-tab="soul"]'),
    archiveTab: !!document.querySelector('#setPanel [data-set-tab="archive"]'),
    restoreTab: !!document.querySelector('#setPanel [data-set-tab="restore"]'),
  }));
  if (Object.values(removed).some(Boolean)) throw new Error(`工作台入口仍可达: ${JSON.stringify(removed)}`);

  /* ===== F. 持久化 / 转义 / 异步令牌 / 去抖保存 ===== */
  const persistenceResult = await page.evaluate(async () => {
    DB.settings.userName = '持久化验证';
    saveData();
    const stored = JSON.parse(localStorage.getItem('sheep_workbench_data'));
    return { saved: stored.settings?.userName === '持久化验证' };
  });
  if (!persistenceResult.saved) throw new Error('浏览器数据未持久化');
  const lifecycleResult = await page.evaluate(async () => {
    const malicious = `< > & " ' \` \${}\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>`;
    openMenu([{ label: malicious }], document.body);
    const menuButton = document.querySelector('.ctx-menu .ctx-it');
    const menuText = menuButton?.textContent || '';
    const escapedMarkup = menuButton?.innerHTML || '';
    closeMenu();
    const first = beginAsyncLoad('ui-lifecycle');
    const second = beginAsyncLoad('ui-lifecycle');
    const latestTokenWins = !isCurrentAsyncLoad('ui-lifecycle', first) && isCurrentAsyncLoad('ui-lifecycle', second);
    DB.settings.userName = '最新保存';
    saveSoon();
    DB.settings.userName = '最终状态';
    saveSoon();
    await new Promise((resolve) => setTimeout(resolve, 380));
    const stored = JSON.parse(localStorage.getItem('sheep_workbench_data'));
    return { maliciousTextPreserved: menuText === malicious, markupEscaped: !escapedMarkup.includes('<script>') && !escapedMarkup.includes('<img'), latestTokenWins, latestSaveWins: stored.settings?.userName === '最终状态' };
  });
  if (!lifecycleResult.maliciousTextPreserved || !lifecycleResult.markupEscaped || !lifecycleResult.latestTokenWins || !lifecycleResult.latestSaveWins) throw new Error(`异步/转义/保存契约失败: ${JSON.stringify(lifecycleResult)}`);
  await shot('1440x900', '01-books.png');

  /* ===== G. 多尺寸响应式：无横向溢出、三区仍在 ===== */
  const responsive = [];
  for (const [width, height, dir] of sizes) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(180);
    const state = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth > innerWidth, zone: !!document.querySelector('#v3BooksZone') }));
    responsive.push({ dir, ...state });
    await shot(dir, '01-books.png');
  }
  const overflowing = responsive.filter((r) => r.overflow || !r.zone);
  if (overflowing.length) throw new Error(`响应式溢出或三区缺失: ${JSON.stringify(overflowing)}`);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
  await shot('1440x900', '02-console.png');

  const ignorable = /favicon/;
  const realRequestFailures = requestFailures.filter((f) => !ignorable.test(f));
  const result = {
    nav, zones, shelfReady, importModal, importUploadReceived, importHistoryRequests,
    settingsTabs: tabs, aiSvcList: aiSvc.list, removed, persistenceResult, lifecycleResult,
    responsive: responsive.map((r) => r.dir),
    consoleErrors, pageErrors, requestFailures: realRequestFailures,
    screenshots: sizes.flatMap(([, , dir]) => ['01-books.png'].map((n) => { const p = join(screenshotRoot, dir, n); return { path: p, bytes: statSync(p).size }; })).concat([{ path: join(screenshotRoot, '1440x900', '02-console.png'), bytes: statSync(join(screenshotRoot, '1440x900', '02-console.png')).size }]),
  };
  console.log(JSON.stringify(result, null, 2));
  if (consoleErrors.length || pageErrors.length || realRequestFailures.length) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  failures.push(error instanceof Error ? `${error.name}: ${error.message}\n${(error.stack || '').split('\n').slice(0, 8).join('\n')}` : String(error));
  console.error(JSON.stringify({ failures }, null, 2));
  process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}
