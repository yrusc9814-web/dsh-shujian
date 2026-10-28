import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const root = process.cwd();
const port = 4175;
const labels = [
  ['daily', '01-daily'], ['todo', '02-todo'], ['weekly', '03-weekly'],
  ['tips', '04-tips'], ['books', '05-books'], ['news', '06-news']
];
const sizes = [[1440, 900, '1440x900'], [1280, 800, '1280x800'], [1024, 768, '1024x768'], [900, 700, '900x700'], [860, 700, '860x700'], [768, 1024, '768x1024'], [430, 932, '430x932'], [390, 844, '390x844'], [360, 800, '360x800']];
const screenshotRoot = join(root, 'tests', 'screenshots');
sizes.forEach(([, , dir]) => mkdirSync(join(screenshotRoot, dir), { recursive: true }));
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp' };

function percentile(values, p) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[index].toFixed(2));
}
function summarizeSamples(samples) {
  return { raw: samples.map(value => Number(value.toFixed(2))), median: percentile(samples, 50), p95: percentile(samples, 95) };
}
function performanceData(size) {
  const now = '2026-08-02T00:00:00.000Z';
  const date = '2026-08-02';
  return {
    version: '1.0.0',
    settings: { userName: '性能测试', activePage: 'daily', bookTab: 'practice', theme: 'light', lastSavedAt: '', demoCleared: true, aiEnabled: false, aiUrl: '', aiModel: '', aiTestOk: false, aiKeyConfigured: false, practiceBookId: '', practiceQuestionCount: 10 },
    dailyPlans: Array.from({ length: size }, (_, index) => ({ id: `perf-task-${index}`, title: `性能待办 ${index + 1}`, desc: `用于长列表测量的任务 ${index + 1}`, priority: ['high', 'mid', 'low'][index % 3], category: ['工作', '学习', '生活'][index % 3], date, startTime: '', endTime: '', remind: '', lastReminderKey: '', done: index % 4 === 0, createdAt: now, updatedAt: now })),
    weeklySummaries: [],
    aiTips: Array.from({ length: size }, (_, index) => ({ id: `perf-tip-${index}`, title: `性能技巧 ${index + 1}`, category: ['办公', '学习', '生活'][index % 3], desc: `技巧说明 ${index + 1}`, prompt: `请整理性能样本 ${index + 1}`, scene: '性能测量', tags: ['性能'], fav: index % 5 === 0, createdAt: now, updatedAt: now })),
    books: [], readingNotes: [], quotes: [],
    newsItems: Array.from({ length: size }, (_, index) => ({ id: `perf-news-${index}`, title: `性能新闻 ${index + 1}`, summary: `用于新闻长列表测量的摘要 ${index + 1}`, category: ['科技', 'AI', '财经'][index % 3], source: '性能测试', time: now, fav: index % 7 === 0, createdAt: now, updatedAt: now })),
    aiReads: [], backups: []
  };
}
async function runPhase5Performance(browser, url) {
  const sizesToMeasure = [50, 200, 500];
  const report = { definition: { cold: 'fresh context/page, first navigation and first render', warm: 'same context after warm-up reload; first warm-up excluded' }, sizes: {} };
  for (const size of sizesToMeasure) {
    const cold = [], warm = [], actions = { daily: [], todo: [], tips: [], news: [], todoSearch: [], tipSearch: [], resize: [], layoutReadProxy: [], scroll: [] }, structural = [];
    for (let sample = 0; sample < 5; sample += 1) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await context.addInitScript(data => {
        localStorage.setItem('sheep_workbench_data', JSON.stringify(data));
        localStorage.setItem('sheep_wb_welcomed', '1');
      }, performanceData(size));
      const page = await context.newPage();
      try {
        const coldStart = performance.now();
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '每日计划');
        cold.push(performance.now() - coldStart);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '每日计划');
        for (let warmSample = 0; warmSample < 1; warmSample += 1) {
          const warmStart = performance.now();
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '每日计划');
          warm.push(performance.now() - warmStart);
        }
        const measureSwitch = async (key, title) => {
          const started = await page.evaluate(() => performance.now());
          await page.evaluate(next => document.querySelector(`[data-page="${next}"]`)?.click(), key);
          await page.waitForFunction(expected => document.querySelector('.p-title')?.textContent === expected, title);
          actions[key].push((await page.evaluate(() => performance.now())) - started);
        };
        await measureSwitch('daily', '每日计划');
        await measureSwitch('todo', '待办事项');
        const todoSearch = await page.evaluate(() => {
          const input = document.querySelector('#todoQ');
          const started = performance.now(); input.value = '不存在的性能词'; input.dispatchEvent(new Event('input', { bubbles: true }));
          const elapsed = performance.now() - started; return { elapsed, count: document.querySelectorAll('#todoList .task').length, empty: document.querySelector('#todoList')?.textContent.includes('这里空空如也') };
        });
        actions.todoSearch.push(todoSearch.elapsed);
        await page.evaluate(() => { const input = document.querySelector('#todoQ'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); });
        await measureSwitch('tips', 'AI 技巧库');
        const tipSearch = await page.evaluate(() => {
          const input = document.querySelector('#tipQ');
          const started = performance.now(); input.value = '不存在的性能词'; input.dispatchEvent(new Event('input', { bubbles: true }));
          return { elapsed: performance.now() - started, listExists: !!document.querySelector('#tipList'), hidden: [...document.querySelectorAll('#tipList .tip')].every(card => card.hidden), empty: !document.querySelector('#tipEmpty')?.hidden };
        });
        actions.tipSearch.push(tipSearch.elapsed);
        await page.evaluate(() => { const input = document.querySelector('#tipQ'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); });
        await measureSwitch('news', '时事热点');
        const measured = await page.evaluate(() => {
          const longTasks = [];
          let observer;
          if ('PerformanceObserver' in window && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
            observer = new PerformanceObserver(list => {
              list.getEntries().forEach(entry => longTasks.push(entry.duration));
            });
            observer.observe({ type: 'longtask', buffered: true });
          }
          const started = performance.now(); const root = document.documentElement; const list = document.querySelector('#newsList') || document.querySelector('main'); const reads = { root: root.scrollHeight, list: list?.scrollHeight || 0, width: root.scrollWidth }; const layoutReadProxy = performance.now() - started;
          const listScroll = list ? { scrollHeight: list.scrollHeight, clientHeight: list.clientHeight, scrollable: list.scrollHeight > list.clientHeight } : null;
          return { dom: { tasks: document.querySelectorAll('.task').length, tips: document.querySelectorAll('.tip').length, news: document.querySelectorAll('.news').length }, horizontalOverflow: root.scrollWidth > innerWidth, layoutReadProxy, reads, listScroll, longTaskSupported: !!observer, longTasks };
        });
        actions.layoutReadProxy.push(measured.layoutReadProxy); actions.scroll.push(measured.listScroll?.scrollable ? 1 : 0); structural.push(measured);
        for (const [width, height] of [[1280, 800], [1024, 768], [860, 700], [430, 932], [1440, 900]]) {
          const started = await page.evaluate(() => performance.now()); await page.setViewportSize({ width, height }); await page.waitForTimeout(20); actions.resize.push((await page.evaluate(() => performance.now())) - started);
        }
      } finally { await context.close(); }
    }
    report.sizes[size] = { cold: summarizeSamples(cold), warm: summarizeSamples(warm), actions: Object.fromEntries(Object.entries(actions).map(([key, values]) => [key, summarizeSamples(values)])), structural, unsupported: structural.every(item => !item.longTaskSupported) ? ['longtask PerformanceObserver'] : [] };
  }
  return report;
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  const relative = decodeURIComponent(url.pathname.replace(/^\/+/, '')) || 'frontend/index.html';
  const file = normalize(join(root, relative));
  if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); res.end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
});

const failures = [];
let browser;
let performanceReport = null;
let importUploadReceived = false;
let importPollCount = 0;
try {
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  browser = await chromium.launch({ headless: true });
  if (process.env.PHASE5_PERF === '1') {
    performanceReport = await runPhase5Performance(browser, `http://127.0.0.1:${port}/frontend/index.html#nowelcome`);
    console.log(JSON.stringify({ phase5Performance: performanceReport }, null, 2));
  }
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const consoleErrors = [], pageErrors = [], requestFailures = [], unhandled = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => pageErrors.push(String(err)));
  page.on('requestfailed', req => {
    const failure = req.failure()?.errorText || '';
    if (req.url().endsWith('/fixture/slow') && /ABORTED/i.test(failure)) return;
    requestFailures.push(`${req.method()} ${req.url()} ${failure}`);
  });
  await page.addInitScript(() => {
    window.__unhandledPromises = [];
    window.addEventListener('unhandledrejection', e => window.__unhandledPromises.push(String(e.reason)));
  });
  await page.route('http://127.0.0.1:3000/**', async route => {
    const url = new URL(route.request().url());
    const respond = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4175', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'content-type' }, body: JSON.stringify(body) });
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': 'http://127.0.0.1:4175', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'content-type' }, body: '' });
    if (url.pathname === '/v1/credentials/chat' && route.request().method() === 'POST') return respond({ content: '受控助手回答' });
    if (url.pathname === '/v1/credentials/key' && route.request().method() === 'DELETE') return respond({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture', hasKey: false, keyTail: '' });
    if (url.pathname === '/v1/credentials/test' && route.request().method() === 'POST') return respond({ ok: true, message: '连接成功' });
    if (url.pathname === '/v1/credentials' && route.request().method() === 'POST') return respond({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture', hasKey: true, keyTail: '-key' });
    if (url.pathname === '/v1/credentials' && route.request().method() === 'GET') return respond({ enabled: true, apiUrl: 'https://fixture.test/v1/chat/completions', model: 'fixture', hasKey: true, keyTail: '-key' });
    if (url.pathname === '/books/import' && route.request().method() === 'POST') {
      const contentType = route.request().headers()['content-type'] || '';
      const body = route.request().postDataBuffer()?.toString('utf8') || '';
      if (!contentType.startsWith('multipart/form-data; boundary=') || !body.includes('name="files"') || !url.searchParams.get('userName')) throw new Error('local import upload request contract invalid');
      importUploadReceived = true;
      return respond({ items: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', originalFileName: '导入样本.txt', fileType: 'txt', fileSize: 1200, status: 'queued', progress: 0, attempt: 0, chapterCount: 0, evidenceCount: 0, characterCount: 0, warnings: [], failureCode: null, failureMessage: null, book: null, duplicateOfImportId: null, createdAt: '2026-07-31T00:00:00.000Z', startedAt: null, completedAt: null }] });
    }
    if (url.pathname === '/books/imports') return respond({ items: [] });
    if (url.pathname === '/books/imports/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa') {
      importPollCount += 1;
      return respond({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', originalFileName: '导入样本.txt', fileType: 'txt', fileSize: 1200, status: 'completed', progress: 100, attempt: 1, chapterCount: 1, evidenceCount: 2, characterCount: 1200, warnings: [], failureCode: null, failureMessage: null, book: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: '导入测试书', authors: ['测试作者'] }, duplicateOfImportId: null, createdAt: '2026-07-31T00:00:00.000Z', startedAt: '2026-07-31T00:00:01.000Z', completedAt: '2026-07-31T00:00:02.000Z' });
    }
    if (url.pathname === '/books/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/import-details') return respond({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: '导入测试书', authors: ['测试作者'], language: 'zh', coverUrl: null, chapters: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', editionId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', number: 1, title: '正文' }], evidenceCount: 2, allowedForLearning: true, warnings: [] });
    if (url.pathname === '/inspirations/today') return respond(null);
    if (url.pathname === '/inspirations/generate') return respond({ cached: false, inspiration: { id: '77777777-7777-4777-8777-777777777777', revision: 1, localDate: '2026-07-30', timezone: 'Asia/Shanghai', book: { id: '11111111-1111-4111-8111-111111111111', title: '受控灵感书', authors: ['测试作者'] }, edition: { id: '88888888-8888-4888-8888-888888888888', language: 'en', publisher: '受控出版社' }, chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), sourceGrade: 'A', locator: 'p1' }, sourceLanguage: 'en', originalText: 'A controlled evidence passage.', translation: '这是一段受控证据的中文翻译。', plainExplanation: '这是基于证据的通俗解释。', realWorldApplication: '今天完成一个最小行动。', reflectionQuestion: '我下一步可以做什么？', favorite: false, reflection: '' } });
    if (url.pathname.endsWith('/favorite')) return respond({ id: '77777777-7777-4777-8777-777777777777', revision: 1, localDate: '2026-07-30', timezone: 'Asia/Shanghai', book: { id: '11111111-1111-4111-8111-111111111111', title: '受控灵感书', authors: ['测试作者'] }, edition: { id: '88888888-8888-4888-8888-888888888888', language: 'en', publisher: '受控出版社' }, chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), sourceGrade: 'A', locator: 'p1' }, sourceLanguage: 'en', originalText: 'A controlled evidence passage.', translation: '这是一段受控证据的中文翻译。', plainExplanation: '这是基于证据的通俗解释。', realWorldApplication: '今天完成一个最小行动。', reflectionQuestion: '我下一步可以做什么？', favorite: true, reflection: '' });
    if (url.pathname.endsWith('/reflection')) return respond({ id: '77777777-7777-4777-8777-777777777777', revision: 1, localDate: '2026-07-30', timezone: 'Asia/Shanghai', book: { id: '11111111-1111-4111-8111-111111111111', title: '受控灵感书', authors: ['测试作者'] }, edition: { id: '88888888-8888-4888-8888-888888888888', language: 'en', publisher: '受控出版社' }, chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), sourceGrade: 'A', locator: 'p1' }, sourceLanguage: 'en', originalText: 'A controlled evidence passage.', translation: '这是一段受控证据的中文翻译。', plainExplanation: '这是基于证据的通俗解释。', realWorldApplication: '今天完成一个最小行动。', reflectionQuestion: '我下一步可以做什么？', favorite: true, reflection: '我会从一个小行动开始。' });
    if (url.pathname.endsWith('/evidence')) return respond({ id: '55555555-5555-4555-8555-555555555555', contentHash: 'f'.repeat(64), locator: 'p1', book: { title: '受控灵感书' }, edition: { language: 'en' }, chapter: { title: '第一章' }, content: '这是受控证据正文。' });
    if (url.pathname.endsWith('/practice-question')) return respond({ prompt: '根据灵感证据，下一步是什么？', type: 'short_answer', options: [], referenceAnswer: '完成一个小行动。', evidenceQuote: 'A controlled evidence passage.', evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' } } });
    if (url.pathname.endsWith('/replace')) return respond({ cached: false, inspiration: { id: '99999999-9999-4999-8999-999999999999', revision: 2, localDate: '2026-07-30', timezone: 'Asia/Shanghai', book: { id: '11111111-1111-4111-8111-111111111111', title: '受控灵感书', authors: ['测试作者'] }, edition: { id: '88888888-8888-4888-8888-888888888888', language: 'en', publisher: '受控出版社' }, chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', hash: 'e'.repeat(64), sourceGrade: 'B', locator: 'p2' }, sourceLanguage: 'en', originalText: 'A second controlled passage.', translation: '第二段受控证据的中文翻译。', plainExplanation: '这是替换后的解释。', realWorldApplication: '今天继续完成一个小行动。', reflectionQuestion: '什么能帮助我继续？', favorite: false, reflection: '' } });
    if (url.pathname === '/learning/practice-books') return respond({ items: [{ id: '11111111-1111-4111-8111-111111111111', title: '受控练习书', authors: ['测试作者'], eligibleChapterCount: 1, sourceGrades: ['A'] }, ...(importPollCount ? [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: '导入测试书', authors: ['测试作者'], eligibleChapterCount: 1, sourceGrades: ['C'] }] : [])] });
    if (url.pathname === '/learning/sessions/today') return respond(null);
    if (url.pathname === '/reviews/today') return respond({ localDate: '2026-07-30', dueCount: 1, overdueCount: 1, estimatedMinutes: 3, items: [{ id: '12121212-1212-4121-8121-121212121212', status: 'active', pauseReason: null, question: { id: '13131313-1313-4131-8131-131313131313', prompt: '受控复习题：证据中的主要字符是什么？', type: 'multiple_choice', options: ['证', '误'] }, referenceAnswer: '证', lastAnswer: '误', lastRationale: '依据受控证据。', chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), sourceGrade: 'A', content: '这是受控复习证据正文。' }, nextReviewDate: '2026-07-29', stage: 0, reviewCount: 0, consecutiveCorrect: 0, lastResult: 'wrong', masteryConfirmation: false }] });
    if (url.pathname === '/reviews/mistakes') return respond({ items: [{ id: '12121212-1212-4121-8121-121212121212', status: 'active', pauseReason: null, question: { id: '13131313-1313-4131-8131-131313131313', prompt: '受控复习题：证据中的主要字符是什么？', type: 'multiple_choice', options: ['证', '误'] }, referenceAnswer: '证', lastAnswer: '误', lastRationale: '依据受控证据。', chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), sourceGrade: 'A', content: '这是受控复习证据正文。' }, nextReviewDate: '2026-07-29', stage: 0, reviewCount: 0, consecutiveCorrect: 0, lastResult: 'wrong', masteryConfirmation: false }] });
    if (url.pathname.endsWith('/pause') || url.pathname.endsWith('/resume') || url.pathname.endsWith('/mastery-confirmation')) return respond({ id: '12121212-1212-4121-8121-121212121212', status: url.pathname.endsWith('/pause') ? 'paused' : 'active', pauseReason: url.pathname.endsWith('/pause') ? '用户暂停复习' : null, question: { prompt: '受控复习题：证据中的主要字符是什么？', options: ['证', '误'] }, referenceAnswer: '证', lastAnswer: '误', chapter: { title: '第一章' }, evidence: { sourceGrade: 'A', content: '这是受控复习证据正文。' }, nextReviewDate: '2026-07-29', stage: 0, reviewCount: 0, consecutiveCorrect: 0, lastResult: 'wrong', masteryConfirmation: url.pathname.endsWith('/mastery-confirmation') });
    if (url.pathname.endsWith('/answer') && url.pathname.startsWith('/reviews/')) return respond({ answer: '证', score: 10, isCorrect: true, status: 'graded', rationale: '依据受控证据。', referenceAnswer: '证', evidence: { id: '55555555-5555-4555-8555-555555555555' } });
    if (url.pathname === '/knowledge/mastery') return respond({ items: [{ id: '14141414-1414-4141-8141-141414141414', knowledgePointId: '15151515-1515-4151-8151-151515151515', title: url.searchParams.get('status') === 'mastered' ? '已掌握知识点' : '薄弱知识点', content: '受控知识点内容。', status: url.searchParams.get('status') === 'mastered' ? 'mastered' : 'weak', appearanceCount: 3, correctCount: 1, intervalReviewCount: 1, overdue: false }] });
    if (url.pathname === '/learning/history') return respond({ page: 1, pageSize: 50, total: 1, items: [{ id: '16161616-1616-4161-8161-161616161616', localDate: '2026-07-30', questionType: url.searchParams.get('type') || 'multiple_choice', source: url.searchParams.get('source') || 'new', answer: '误', score: 0, isCorrect: false, status: 'graded', rationale: '依据受控证据。', dimensionScores: {} }] });
    if (url.pathname === '/learning/path') return respond({ items: [{ id: '17171717-1717-4171-8171-171717171717', book: { id: '11111111-1111-4111-8111-111111111111', title: '受控练习书' }, chapterIds: ['33333333-3333-4333-8333-333333333333'], currentChapterId: '33333333-3333-4333-8333-333333333333', learnedChapterIds: [] }] });
    if (url.pathname === '/learning/monthly-report') return respond({ month: url.searchParams.get('month') || '2026-07', sourceSignature: 'fixture', analysisStatus: 'not_generated', analysis: null, analysisGeneratedAt: null, nextMonthPlan: null, metrics: { learningDays: 2, completedPracticeCount: 1, answerCount: 4, averageScore: 0.75, reviewAccuracy: 0.5, masteredKnowledgePointCount: 1 }, calendar: [{ date: '2026-07-02', answered: 2, sessions: 1, averageScore: 0.8 }, { date: '2026-07-15', answered: 2, sessions: 0, averageScore: 0.7 }], weeklyTrend: [{ week: '2026-06-29', averageScore: 0.75 }], dimensions: { comprehension: { answered: 2, averageScore: 0.8, accuracy: 0.5 }, scenario: { answered: 1, averageScore: 0.7, accuracy: 1 }, application: { answered: 1, averageScore: 0.7, accuracy: 0 }, review: { answered: 0, averageScore: null, accuracy: null } }, learningDirections: [], books: [{ id: '11111111-1111-4111-8111-111111111111', title: '受控练习书', answered: 4, formal: 4, validEvidence: 4, score: 30, possible: 40, averageScore: 0.75, evidenceQuestionRate: 1, evidenceTargetMet: true }], masteredKnowledgePoints: [{ id: '15151515-1515-4151-8151-151515151515', title: '已掌握知识点', lastAnsweredDate: '2026-07-15' }], weakKnowledgePoints: [{ id: '18181818-1818-4181-8181-181818181818', title: '薄弱知识点', status: 'weak', lastAnsweredDate: '2026-07-02' }], inspirations: { generatedDays: 1 } });
    if (url.pathname === '/learning/legacy-reading') return respond({ books: [], notes: [], quotes: [] });
    if (url.pathname === '/learning/legacy-reading/import') return respond({ books: [], notes: [], quotes: [] });
    if (url.pathname === '/fixture/failure') return respond({ error: { message: 'Failed to fetch raw fixture sentinel' } }, 503);
    if (url.pathname === '/fixture/slow') {
      await new Promise(resolve => setTimeout(resolve, 250));
      return respond({ ok: true });
    }
    if (url.pathname === '/learning/generate-session') return respond({ cached: false, session: { id: '22222222-2222-4222-8222-222222222222', topic: '受控练习主题', sourceGrades: ['A'], coveredChapterIds: ['33333333-3333-4333-8333-333333333333'], questionCount: 5, newQuestionCount: 5, reviewQuestionCount: 0, estimatedMinutes: 8, book: { id: '11111111-1111-4111-8111-111111111111', title: '受控练习书', authors: ['测试作者'] }, questions: [{ id: '44444444-4444-4444-8444-444444444444', sequence: 1, type: 'multiple_choice', category: 'comprehension', prompt: '受控问题：正确选项是什么？', options: ['选项甲', '选项乙'], scoringRule: 'exact_match', difficulty: 'easy', isReview: false, chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), sourceGrade: 'A' }, attempt: null }, { id: '66666666-6666-4666-8666-666666666666', sequence: 2, type: 'short_answer', category: 'application', prompt: '请根据正文说明你的理解。', options: [], scoringRule: 'manual_reference', difficulty: 'medium', isReview: false, chapter: { id: '33333333-3333-4333-8333-333333333333', number: 1, title: '第一章' }, evidence: { id: '55555555-5555-4555-8555-555555555555', hash: 'f'.repeat(64), sourceGrade: 'A' }, attempt: null }] } });
    if (url.pathname.includes('/answer')) return respond({ answer: '选项乙', score: 0, isCorrect: false, status: 'graded', rationale: '依据受控证据。', referenceAnswer: '仅服务端答案', optionExplanations: { 选项甲: '选项甲与受控证据不符。' }, evidence: { id: '55555555-5555-4555-8555-555555555555' } });
    if (url.pathname === '/learning/grade-subjective') return respond({ answer: '这是我的主观回答。', score: null, isCorrect: null, status: 'insufficient_evidence', rationale: '书本依据不足', referenceAnswer: '仅服务端参考作答', optionExplanations: {}, evidence: { id: '55555555-5555-4555-8555-555555555555' } });
    if (url.pathname.endsWith('/result')) return respond({ totalScore: 0, totalPossibleScore: 10, totalQuestions: 5, scoredCount: 1, completion: 0.2, objectiveAccuracy: 0, subjectiveAverageScore: null, insufficientEvidenceCount: 1, ungradedCount: 3, notice: '临时成绩，仍有题目未完成或未评分。', dimensions: { comprehension: { answered: 1, score: 0, accuracy: 0 }, scenario: { answered: 0, score: 0, accuracy: null }, application: { answered: 0, score: 0, accuracy: null }, review: { answered: 0, score: 0, accuracy: null } }, strengths: [], improvements: ['建议加强 核心理解'] });
    if (url.pathname === '/evidence/55555555-5555-4555-8555-555555555555') return respond({ book: { title: '受控练习书' }, chapter: { title: '第一章' }, locator: 'p1', content: '这是受控证据正文。' });
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${port}/frontend/index.html`, { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    DB.settings.aiEnabled = true;
    DB.settings.aiUrl = 'https://fixture.test/v1/chat/completions';
    DB.settings.aiModel = 'fixture';
    DB.settings.aiTestOk = true;
    localStorage.setItem('sheep_wb_ai_key', 'fixture-key');
    saveData();
  });
  for (const [width, height, dir] of sizes) {
    await page.setViewportSize({ width, height });
    await page.reload({ waitUntil: 'networkidle' });
    await page.evaluate(() => {
      DB.settings.aiEnabled = true;
      DB.settings.aiUrl = 'https://fixture.test/v1/chat/completions';
      DB.settings.aiModel = 'fixture';
      DB.settings.aiTestOk = true;
      localStorage.setItem('sheep_wb_ai_key', 'fixture-key');
    });
    for (const [pageKey, filename] of labels) {
      if (pageKey === 'tips') await page.evaluate(() => {
        DB.aiTips = [
          { id: 'tip-fixture-1', title: '周报整理', category: '办公', desc: '整理每周进展', prompt: '请整理周报', scene: '周报', tags: ['周报'], fav: false, createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z' },
          { id: 'tip-fixture-2', title: '学习计划', category: '学习', desc: '拆分学习目标', prompt: '请拆分计划', scene: '学习', tags: ['计划'], fav: true, createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z' }
        ];
      });
      const button = page.locator(`.nav-item[data-page="${pageKey}"]`);
      await page.evaluate(key => document.querySelector(`[data-page="${key}"]`).click(), pageKey);
      await page.waitForFunction(key => document.querySelector('main')?.textContent?.trim() && (document.querySelector(`[data-page="${key}"]`)?.classList.contains('active') || document.querySelector('main')?.textContent?.includes(key === 'books' ? '读书会' : '')), pageKey, { timeout: 5000 }).catch(async () => { throw new Error(`navigation to ${pageKey} timed out: ${await page.locator('main').innerText()}`); });
      if (pageKey === 'tips') {
        const tipSearchResult = await page.evaluate(() => {
          const input = document.querySelector('#tipQ');
          const cards = [...document.querySelectorAll('#tipList .tip')];
          const beforeList = document.querySelector('#tipList');
          input.focus();
          input.value = '不存在的技巧';
          input.setSelectionRange(4, 4);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          const afterList = document.querySelector('#tipList');
          const hidden = cards.every(card => card.hidden);
          const empty = !document.querySelector('#tipEmpty')?.hidden;
          const active = document.activeElement === input;
          const selection = [input.selectionStart, input.selectionEnd];
          return { sameList: beforeList === afterList, hidden, empty, active, selection, visible: cards.filter(card => !card.hidden).length };
        });
        if (!tipSearchResult.sameList || !tipSearchResult.hidden || !tipSearchResult.empty || !tipSearchResult.active || JSON.stringify(tipSearchResult.selection) !== '[4,4]') throw new Error(`${dir} tips local search failed: ${JSON.stringify(tipSearchResult)}`);
      }
      if (pageKey === 'todo') {
        const todoSearchResult = await page.evaluate(() => {
          const input = document.querySelector('#todoQ');
          const list = document.querySelector('#todoList');
          input.focus();
          input.value = '不存在的待办';
          input.setSelectionRange(5, 5);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return { sameList: list === document.querySelector('#todoList'), active: document.activeElement === input, selection: [input.selectionStart, input.selectionEnd], empty: document.querySelector('#todoList')?.textContent.includes('这里空空如也') };
        });
        if (!todoSearchResult.sameList || !todoSearchResult.active || JSON.stringify(todoSearchResult.selection) !== '[5,5]' || !todoSearchResult.empty) throw new Error(`${dir} todo local search failed: ${JSON.stringify(todoSearchResult)}`);
      }
      if (pageKey === 'daily' && dir === '1440x900') {
        const installResult = await page.evaluate(() => ({ events: !!window.__eventsInstalled, reminders: !!window.__remindersInstalled, assistant: !!window.__assistantInstalled, focusTrap: !!window.__focusTrapInstalled }));
        if (!installResult.events || !installResult.reminders || !installResult.assistant || !installResult.focusTrap) throw new Error(`idempotent setup flags missing: ${JSON.stringify(installResult)}`);
      }
      if (pageKey === 'books') {
        const bookNavResult = await page.evaluate(() => {
          const expected = {
            learning: ['practice', 'inspiration', 'reviews', 'mastery'],
            records: ['history', 'path', 'report', 'notes', 'quotes'],
            library: ['import', 'shelf', 'legacy', 'discuss']
          };
          const groups = [...document.querySelectorAll('#bookTabs .book-tab-group')];
          const validGroups = groups.length === 3 && groups.every(group =>
            JSON.stringify([...group.querySelectorAll('.tab-btn')].map(button => button.dataset.tab)) === JSON.stringify(expected[group.dataset.group])
          );
          const active = document.querySelector('#bookTabs .tab-btn.on');
          const pane = active && document.querySelector(`[data-pane="${active.dataset.tab}"]`);
          return {
            validGroups,
            labels: groups.map(group => group.querySelector('.book-tab-title')?.textContent?.trim()).join(' / '),
            aria: !!active && active.getAttribute('aria-selected') === 'true' && active.tabIndex === 0 && !!pane && !pane.classList.contains('hidden'),
            importedSource: document.body.textContent.includes('正式学习书（后端）'),
            localSource: document.body.textContent.includes('浏览器阅读记录（仅进度）')
          };
        });
        if (!bookNavResult.validGroups || bookNavResult.labels !== '学习 / 记录 / 书库与旧记录' || !bookNavResult.aria || !bookNavResult.importedSource || !bookNavResult.localSource) throw new Error(`book navigation structure invalid: ${JSON.stringify(bookNavResult)}`);
        if (width <= 860) {
          await page.locator('#menuBtn').click();
          await page.waitForFunction(() => document.querySelector('#sidebar')?.classList.contains('open') && document.querySelector('#sideMask')?.classList.contains('open') && document.querySelector('#menuBtn')?.getAttribute('aria-expanded') === 'true', undefined, { timeout: 5000 }).catch(async () => { throw new Error(`${dir} sidebar open failed: ${await page.evaluate(() => JSON.stringify({sidebar:document.querySelector('#sidebar')?.className, mask:document.querySelector('#sideMask')?.className, expanded:document.querySelector('#menuBtn')?.getAttribute('aria-expanded')}))}`); });
          if (await page.evaluate(() => document.activeElement?.classList.contains('nav-item')) !== true) throw new Error(`${dir} sidebar did not move focus into navigation`);
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => !document.querySelector('#sidebar')?.classList.contains('open') && document.querySelector('#menuBtn')?.getAttribute('aria-expanded') === 'false' && document.activeElement?.id === 'menuBtn', undefined, { timeout: 5000 }).catch(async () => { throw new Error(`${dir} sidebar escape failed: ${await page.evaluate(() => JSON.stringify({sidebar:document.querySelector('#sidebar')?.className, expanded:document.querySelector('#menuBtn')?.getAttribute('aria-expanded'), active:document.activeElement?.id}))}`); });
          await page.locator('#menuBtn').click();
          await page.locator('.nav-item[data-page="daily"]').click();
          await page.waitForFunction(() => !document.querySelector('#sidebar')?.classList.contains('open') && !document.querySelector('#sideMask')?.classList.contains('open') && document.querySelector('#mobilePage')?.textContent === '每日计划', undefined, { timeout: 5000 }).catch(async () => { throw new Error(`${dir} navigation close failed: ${await page.evaluate(() => JSON.stringify({sidebar:document.querySelector('#sidebar')?.className, mask:document.querySelector('#sideMask')?.className, page:document.querySelector('#mobilePage')?.textContent}))}`); });
          await page.locator('#menuBtn').click();
          await page.evaluate(() => document.querySelector('#sideMask')?.click());
          await page.waitForFunction(() => !document.querySelector('#sidebar')?.classList.contains('open') && !document.querySelector('#sideMask')?.classList.contains('open'), undefined, { timeout: 5000 }).catch(async () => { throw new Error(`${dir} sidebar mask close failed: ${await page.evaluate(() => JSON.stringify({sidebar:document.querySelector('#sidebar')?.className,mask:document.querySelector('#sideMask')?.className}))}`); });
          await page.evaluate(() => document.querySelector('[data-page="books"]')?.click());
          await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '读书会', undefined, { timeout: 5000 }).catch(async () => { throw new Error(`${dir} books return failed: ${await page.locator('main').innerText()}`); });
        }
        if (!importUploadReceived) {
          await page.locator('#localImportInput').setInputFiles({ name: '导入样本.txt', mimeType: 'text/plain', buffer: Buffer.from('本地导入测试内容。'.repeat(80)) });
          await page.waitForFunction(() => document.querySelector('#localImportPanel')?.textContent?.includes('导入测试书') && document.querySelector('#localImportPanel')?.textContent?.includes('100%'), undefined, { timeout: 5000 });
          const importPanelText = await page.locator('#localImportPanel').textContent();
          if (!importPanelText.includes('导入测试书') || !importPanelText.includes('已完成') || !importPanelText.includes('已完成 1') || importPanelText.includes('completed')) throw new Error('local import queue status wording invalid: '+importPanelText);
          await page.locator('[data-import-action="details"]').click();
          await page.waitForFunction(() => document.querySelector('#mBody')?.textContent?.includes('导入测试书') && document.querySelector('#mBody')?.textContent?.includes('正文'), undefined, { timeout: 5000 });
          await page.getByRole('button', { name: '关闭', exact: true }).click();
        }
        await page.evaluate(() => document.querySelector('[data-tab="practice"]')?.click());
        await page.waitForTimeout(150);
        const select = page.locator('#practiceSelect');
        if (await select.count()) { await select.click(); await page.locator('[data-practice-book]').first().click(); }
        const generatePracticeButton = page.getByRole('button', { name: '生成今日练习' });
        if (await generatePracticeButton.count()) {
          await generatePracticeButton.click();
          await page.waitForFunction(() => document.querySelector('[data-practice-answer]'), undefined, { timeout: 5000 }).catch(async () => { throw new Error(`practice generation timed out: ${await page.locator('#practiceContent').innerText()}`); });
          const before = await page.locator('#practiceContent').textContent();
          if (before.includes('仅服务端答案') || before.includes('依据受控证据')) throw new Error('practice leaked answer or explanation before answering');
          await page.locator('[data-practice-answer]').filter({ hasText: '选项乙' }).click();
          await page.waitForFunction(() => document.querySelector('#practiceContent')?.textContent?.includes('仅服务端答案'), undefined, { timeout: 5000 });
          await page.getByRole('button', { name: '查看出题依据' }).first().click();
          await page.waitForFunction(() => document.querySelector('#mBody')?.textContent?.includes('这是受控证据正文。'), undefined, { timeout: 5000 }).catch(async () => { throw new Error(`evidence modal timed out: ${await page.locator('#mBody').innerText()}`); });
          await page.getByRole('button', { name: '关闭', exact: true }).click();
          await page.locator('#practiceSubjective_66666666-6666-4666-8666-666666666666').fill('这是我的主观回答。');
          await page.getByRole('button', { name: '提交评分' }).click();
          await page.waitForFunction(() => document.querySelector('#practiceContent')?.textContent?.includes('书本依据不足'), undefined, { timeout: 5000 });
          await page.getByRole('button', { name: '查看当前结果' }).click();
          await page.waitForFunction(() => document.querySelector('#mBody')?.textContent?.includes('临时成绩，仍有题目未完成或未评分。'), undefined, { timeout: 5000 });
          await page.getByRole('button', { name: '关闭', exact: true }).click();
        }
        await page.locator('[data-tab="inspiration"]').click();
        await page.waitForFunction(() => document.querySelector('#inspirationGenerate') || document.querySelector('#inspirationFavorite'), undefined, { timeout: 5000 });
        await page.getByRole('button', { name: '生成今日灵感' }).click();
        await page.waitForFunction(() => document.querySelector('#inspirationContent')?.textContent?.includes('AI翻译：'), undefined, { timeout: 5000 });
        const inspirationText = await page.locator('#inspirationContent').textContent();
        if (!inspirationText.includes('受控灵感书') || !inspirationText.includes('受控证据') || !inspirationText.includes('现实应用')) throw new Error('inspiration content missing');
        await page.locator('#inspirationFavorite').click();
        await page.locator('#inspirationReflection').fill('我会从一个小行动开始。');
        await page.locator('#inspirationSaveReflection').click();
        await page.locator('#inspirationEvidence').click();
        await page.waitForFunction(() => document.querySelector('#mBody')?.textContent?.includes('这是受控证据正文。'), undefined, { timeout: 5000 });
        await page.getByRole('button', { name: '关闭', exact: true }).click();
        await page.locator('#inspirationPractice').click();
        await page.waitForFunction(() => document.querySelector('#mBody')?.textContent?.includes('根据灵感证据'), undefined, { timeout: 5000 });
        await page.getByRole('button', { name: '关闭', exact: true }).click();
        await page.locator('#inspirationReplace').click();
        await page.waitForFunction(() => document.querySelector('#inspirationContent')?.textContent?.includes('替换后的解释'), undefined, { timeout: 5000 });

        await page.locator('[data-tab="reviews"]').click();
        await page.waitForFunction(() => document.querySelector('#reviewContent')?.textContent?.includes('受控复习题'), undefined, { timeout: 5000 });
        const reviewText = await page.locator('#reviewContent').textContent();
        if (!reviewText.includes('逾期 1') || !reviewText.includes('受控复习题')) throw new Error('review panel content missing');
        await page.locator('[data-review-evidence]').first().click();
        await page.waitForFunction(() => document.querySelector('#mBody')?.textContent?.includes('这是受控复习证据正文。'), undefined, { timeout: 5000 });
        await page.getByRole('button', { name: '关闭', exact: true }).click();
        await page.locator('[data-review-answer]').first().click();
        await page.waitForFunction(() => document.querySelector('#reviewContent')?.textContent?.includes('受控复习题'), undefined, { timeout: 5000 });
        await page.locator('[data-review-pause]').first().click();
        await page.waitForTimeout(120);
        await page.locator('[data-review-master]').first().click();
        await page.waitForTimeout(120);
        await page.locator('[data-tab="mastery"]').click();
        await page.waitForFunction(() => document.querySelector('#masteryContent')?.textContent?.includes('薄弱知识点'), undefined, { timeout: 5000 });
        await page.locator('[data-mastery-status="mastered"]').click();
        await page.waitForFunction(() => document.querySelector('#masteryContent')?.textContent?.includes('已掌握知识点'), undefined, { timeout: 5000 });
        await page.locator('[data-tab="history"]').click();
        await page.waitForFunction(() => document.querySelector('#historyApply') && document.querySelector('#historyContent')?.textContent?.includes('受控证据'), undefined, { timeout: 5000 });
        await page.locator('#historySource').selectOption('review');
        await page.locator('#historyResult').selectOption('incorrect');
        await page.locator('#historyApply').click();
        await page.waitForFunction(() => document.querySelector('#historyContent')?.textContent?.includes('复习题'), undefined, { timeout: 5000 });
        await page.locator('[data-tab="path"]').click();
        await page.waitForFunction(() => document.querySelector('#pathContent')?.textContent?.includes('受控练习书'), undefined, { timeout: 5000 });
        await page.locator('[data-tab="report"]').click();
        await page.waitForFunction(() => document.querySelector('#reportContent')?.textContent?.includes('学习天数') && document.querySelector('#reportContent')?.textContent?.includes('受控练习书'), undefined, { timeout: 5000 });
        const reportText = await page.locator('#reportContent').textContent();
        if (!reportText.includes('75%') || !reportText.includes('已掌握知识点') || !reportText.includes('证据题目率')) throw new Error('monthly report content missing');
        await page.locator('[data-tab="legacy"]').click();
        await page.waitForFunction(() => document.querySelector('#legacyContent')?.textContent?.includes('没有可迁移的旧数据'), undefined, { timeout: 5000 });
        for (const [tab, selector] of [['notes', '#noteAdd'], ['quotes', '#quoteAdd'], ['discuss', '#discSave'], ['shelf', '[data-pane="shelf"]']]) {
          await page.locator(`[data-tab="${tab}"]`).click();
          await page.waitForFunction(([nextTab, nextSelector]) => {
            const button = document.querySelector(`[data-tab="${nextTab}"]`);
            const pane = document.querySelector(`[data-pane="${nextTab}"]`);
            return button?.classList.contains('on') && button?.getAttribute('aria-selected') === 'true' && pane && !pane.classList.contains('hidden') && !!document.querySelector(nextSelector);
          }, [tab, selector], { timeout: 5000 });
        }
        if (dir === '1440x900') {
          await page.locator('#bookAdd').click();
          await page.locator('#bfT').fill('回归阅读记录');
          await page.locator('#bfA').fill('测试作者');
          await page.locator('#bfP').fill('280');
          await page.locator('#mOk').click();
          await page.waitForFunction(() => document.querySelector('main')?.textContent?.includes('回归阅读记录') && !document.querySelector('#modalMask'));
        }
      }
      await page.waitForTimeout(250);
      const state = await page.evaluate(() => ({
        page: document.querySelector('.p-title')?.textContent || '',
        blank: !document.querySelector('main')?.textContent?.trim(),
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
        unhandled: window.__unhandledPromises?.length || 0
      }));
      if (state.blank || state.horizontalOverflow || state.unhandled) throw new Error(`${dir}/${pageKey} invalid state: ${JSON.stringify(state)}`);
      if (pageKey === 'weekly') {
        const weeklyText = await page.locator('main').textContent();
        if (weeklyText.includes('0 / 0') || weeklyText.includes('本周任务全部完成')) throw new Error(`${dir} weekly empty state is misleading`);
      }
      await page.screenshot({ path: join(screenshotRoot, dir, `${filename}.png`), fullPage: false });
    }
    await page.screenshot({ path: join(screenshotRoot, dir, '07-console.png'), fullPage: false });
  }
  await page.setViewportSize({ width: 430, height: 932 });
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('#setBtn').click();
  await page.waitForFunction(() => document.querySelector('#setPanel')?.classList.contains('open') && document.querySelector('#settingsMask')?.classList.contains('open') && document.querySelector('#setPanel')?.getAttribute('aria-hidden') === 'false' && !document.querySelector('#setPanel')?.hasAttribute('inert'), undefined, { timeout: 5000 });
  if (await page.evaluate(() => document.activeElement?.id) !== 'setUserName') throw new Error('settings did not move focus to first field');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#setPanel')?.classList.contains('open') && document.querySelector('#settingsMask')?.getAttribute('aria-hidden') === 'true' && document.activeElement?.id === 'setBtn', undefined, { timeout: 5000 });
  await page.evaluate(() => { const robot = document.querySelector('#robot'); robot?.focus(); robot?.click(); });
  await page.waitForFunction(() => !document.querySelector('#aiFull')?.classList.contains('hidden') && document.querySelector('#chatInput')?.getAttribute('aria-label') === '向小羊助手提问' && document.activeElement?.id === 'chatInput', undefined, { timeout: 5000 }).catch(async () => { throw new Error(`assistant open failed: ${await page.evaluate(() => JSON.stringify({className:document.querySelector('#aiFull')?.className,hidden:document.querySelector('#aiFull')?.getAttribute('aria-hidden'),active:document.activeElement?.id,inputLabel:document.querySelector('#chatInput')?.getAttribute('aria-label')}))}`); });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#aiFull')?.classList.contains('hidden') && document.activeElement?.id === 'robot', undefined, { timeout: 5000 }).catch(async () => { throw new Error(`assistant close failed: ${await page.evaluate(() => JSON.stringify({className:document.querySelector('#aiFull')?.className,hidden:document.querySelector('#aiFull')?.getAttribute('aria-hidden'),active:document.activeElement?.id}))}`); });
  await page.evaluate(() => document.querySelector('[data-page="books"]')?.click());
  await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '读书会');
  const errorFixtureText = await page.evaluate(() => { const error = new Error('Failed to fetch raw fixture sentinel'); error.status = 503; toast(friendlyRequestError(error, '当前无法获取学习数据，已有内容不会丢失。'), 'error'); return document.querySelector('.toast')?.textContent || ''; });
  if (!errorFixtureText.includes('本地学习服务暂时不可用') || /Failed to fetch|NetworkError|raw fixture sentinel/i.test(errorFixtureText)) throw new Error(`error formatter leaked raw text: ${errorFixtureText}`);
  const cancelResult = await page.evaluate(async () => {
    const before = document.querySelectorAll('.toast').length;
    const pending = practiceRequest('/fixture/slow').then(() => ({ resolved: true })).catch(error => ({ resolved: false, name: error.name, message: error.message, toastCount: document.querySelectorAll('.toast').length - before }));
    await new Promise(resolve => setTimeout(resolve, 25));
    stopPracticeRequests();
    return pending;
  });
  if (cancelResult.resolved || cancelResult.name !== 'AbortError' || cancelResult.toastCount !== 0) throw new Error(`request cancellation check failed: ${JSON.stringify(cancelResult)}`);
  await page.screenshot({ path: join(screenshotRoot, '430x932', '08-settings-assistant.png'), fullPage: false });

  await page.evaluate(() => document.querySelector('[data-page="weekly"]')?.click());
  await page.waitForFunction(() => document.querySelector('#weekTabs .tab-btn'));
  const weekTabResult = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('#weekTabs .tab-btn')];
    const read = () => ({
      active: document.activeElement?.dataset.tab || '',
      selected: tabs.filter(tab => tab.getAttribute('aria-selected') === 'true').map(tab => tab.dataset.tab),
      tabStops: tabs.filter(tab => tab.tabIndex === 0).map(tab => tab.dataset.tab),
      visible: [...document.querySelectorAll('#main [role="tabpanel"]')].filter(panel => !panel.hidden).map(panel => panel.id)
    });
    const activate = key => { const tab = tabs.find(item => item.dataset.tab === key); tab.focus(); tab.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); };
    const target = key => tabs.find(tab => tab.dataset.tab === key);
    const snapshots = {};
    target('trend').focus(); target('trend').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); snapshots.left = read();
    target('ai').focus(); target('ai').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); snapshots.right = read();
    target('ai').focus(); target('ai').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })); snapshots.home = read();
    target('trend').focus(); target('trend').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); snapshots.end = read();
    return snapshots;
  });
  const expectedWeekTabs = {
    left: ['ai', 'ai', 'week-pane-ai'], right: ['trend', 'trend', 'week-pane-trend'],
    home: ['trend', 'trend', 'week-pane-trend'], end: ['ai', 'ai', 'week-pane-ai']
  };
  for (const [key, expected] of Object.entries(expectedWeekTabs)) {
    const state = weekTabResult[key];
    if (!state || state.active !== expected[0] || JSON.stringify(state.selected) !== JSON.stringify([expected[1]]) || JSON.stringify(state.tabStops) !== JSON.stringify([expected[1]]) || JSON.stringify(state.visible) !== JSON.stringify([expected[2]])) throw new Error(`week tab ${key} state invalid: ${JSON.stringify(state)}`);
  }

  await page.evaluate(() => document.querySelector('[data-page="news"]')?.click());
  await page.waitForFunction(() => document.querySelector('.news-t'));
  const newsTitle = page.locator('.news-t').first();
  await newsTitle.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#mask')?.hidden && document.querySelector('#mBody')?.textContent?.trim());
  await page.keyboard.press('Escape');

  await page.evaluate(() => document.querySelector('[data-page="daily"]')?.click());
  await page.waitForFunction(() => document.querySelector('.side-foot'));
  const sideFooter = page.locator('.side-foot');
  await sideFooter.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '每日计划');
  await page.evaluate(() => document.querySelector('[data-page="todo"]')?.click());
  await page.waitForFunction(() => document.querySelector('#todoAdd'));
  await page.locator('#todoAdd').click();
  await page.locator('#mOk').click();
  const validationResult = await page.evaluate(() => {
    const input = document.querySelector('#tfTitle'); const error = document.querySelector('#tfTitle-error');
    const before = { invalid: input?.getAttribute('aria-invalid'), described: input?.getAttribute('aria-describedby'), errorRole: error?.getAttribute('role'), focus: document.activeElement?.id };
    input.value = '可访问性测试任务'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#mOk').click();
    return { before, removed: !document.querySelector('#tfTitle-error'), saved: DB.dailyPlans.some(task => task.title === '可访问性测试任务') };
  });
  if (validationResult.before.invalid !== 'true' || !validationResult.before.described?.split(/\s+/).includes('tfTitle-error') || validationResult.before.errorRole !== 'alert' || validationResult.before.focus !== 'tfTitle' || !validationResult.removed || !validationResult.saved) throw new Error(`field error association invalid: ${JSON.stringify(validationResult)}`);

  await page.evaluate(() => document.querySelector('[data-page="books"]')?.click());
  await page.waitForFunction(() => document.querySelector('#bookAdd'));
  await page.locator('#bookAdd').click();
  const labelAudit = await page.evaluate(() => {
    const collect = () => [...document.querySelectorAll('#mask .f-row')].map(row => ({ label: row.querySelector(':scope > .f-label'), control: row.querySelector(':scope > input, :scope > textarea, :scope > select') })).filter(item => item.label && item.control).map(item => ({ forId: item.label.htmlFor, id: item.control.id, linked: item.label.htmlFor === item.control.id }));
    const first = collect(); closeModal(); openBookModal(); const second = collect();
    return { first, second, duplicateIds: [...document.querySelectorAll('[id]')].map(node => node.id).filter((id, index, ids) => ids.indexOf(id) !== index) };
  });
  if (!labelAudit.first.length || !labelAudit.second.length || !labelAudit.first.every(item => item.linked) || !labelAudit.second.every(item => item.linked) || labelAudit.duplicateIds.length) throw new Error(`deterministic label audit failed: ${JSON.stringify(labelAudit)}`);
  await page.keyboard.press('Escape');

  await page.evaluate(() => document.querySelector('[data-page="daily"]')?.click());
  await page.waitForFunction(() => document.querySelector('.side-foot'));
  const sidebarResult = await page.evaluate(() => { const foot = document.querySelector('.side-foot'); updateSidebarProgress(); return { tag: foot?.tagName, label: foot?.getAttribute('aria-label'), same: foot === document.querySelector('.side-foot') }; });
  if (sidebarResult.tag !== 'BUTTON' || !/^查看今日计划，已完成 \d+ \/ \d+ 项，剩余 \d+ 项$/.test(sidebarResult.label || '') || !sidebarResult.same) throw new Error(`side footer redraw invalid: ${JSON.stringify(sidebarResult)}`);

  const accessibilityResult = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(node => node.id);
    const duplicateIds = ids.filter((id, index) => ids.indexOf(id) !== index);
    const brokenAria = [];
    document.querySelectorAll('[aria-controls],[aria-labelledby],[aria-describedby]').forEach(node => ['aria-controls','aria-labelledby','aria-describedby'].forEach(attr => (node.getAttribute(attr) || '').split(/\s+/).filter(Boolean).forEach(id => { if (!document.getElementById(id)) brokenAria.push({ attr, id, node: node.id || node.tagName }); })));
    const unnamed = [...document.querySelectorAll('button:not([aria-hidden="true"]),input:not([type="hidden"]),select,textarea')].filter(node => !node.disabled && !node.closest('[hidden],[inert],.hidden')).filter(node => !(node.getAttribute('aria-label') || node.getAttribute('aria-labelledby') || node.labels?.length || node.textContent?.trim() || node.getAttribute('title'))).map(node => ({ id: node.id || node.className || node.tagName, aria: node.getAttribute('aria-label'), placeholder: node.getAttribute('placeholder') }));
    const tooSmall = [...document.querySelectorAll('button:not([disabled])')].filter(node => { const style = getComputedStyle(node); return !node.closest('[hidden],[inert],.hidden') && style.display !== 'none' && style.visibility !== 'hidden' && style.display !== 'none'; }).map(node => ({ id: node.id || node.className, rect: node.getBoundingClientRect() })).filter(({ rect }) => rect.width < 24 || rect.height < 24).map(({ id, rect }) => ({ id, width: Math.round(rect.width), height: Math.round(rect.height) }));
    const focusTarget = document.querySelector('#setBtn'); focusTarget?.focus();
    const focusVisible = !!focusTarget && document.querySelector(':focus-visible') === focusTarget;
    return { duplicateIds, brokenAria, unnamed, tooSmall, focusVisible };
  });
  if (accessibilityResult.duplicateIds.length || accessibilityResult.brokenAria.length || accessibilityResult.unnamed.length || accessibilityResult.tooSmall.length || accessibilityResult.focusVisible === 'none') throw new Error(`accessibility structural audit failed: ${JSON.stringify(accessibilityResult)}`);

  await page.evaluate(() => document.querySelector('#setBtn')?.focus());
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#setPanel')?.hidden && document.activeElement?.id === 'setUserName');
  await page.keyboard.press('Tab');
  const settingsTrap = await page.evaluate(() => { const panel = document.querySelector('#setPanel'); const list = focusables(panel); list[list.length - 1]?.focus(); return { first: list[0]?.id, last: list[list.length - 1]?.id }; });
  await page.keyboard.press('Tab');
  if (await page.evaluate(() => document.activeElement?.id) !== settingsTrap.first) throw new Error('settings focus trap did not wrap');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#setPanel')?.hidden && document.querySelector('#setPanel')?.getAttribute('aria-hidden') === 'true' && document.querySelector('#setPanel')?.hasAttribute('inert') && document.activeElement?.id === 'setBtn');

  await page.evaluate(() => document.querySelector('#robot')?.focus());
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('#aiFull')?.hidden && document.activeElement?.id === 'chatInput');
  const aiTrap = await page.evaluate(() => { const dialog = document.querySelector('#aiFull'); const list = focusables(dialog); list[list.length - 1]?.focus(); return { first: list[0]?.id }; });
  await page.keyboard.press('Tab');
  if (await page.evaluate(() => document.activeElement?.id) !== aiTrap.first) throw new Error('assistant focus trap did not wrap');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#aiFull')?.hidden && document.querySelector('#aiFull')?.getAttribute('aria-hidden') === 'true' && document.querySelector('#aiFull')?.hasAttribute('inert') && document.activeElement?.id === 'robot');

  await page.evaluate(() => document.querySelector('[data-page="books"]')?.click());
  await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '读书会');
  for (const tab of ['reviews', 'notes', 'import']) {
    await page.locator(`[data-tab="${tab}"]`).click();
    await page.waitForTimeout(350);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForFunction(expected => {
      const button = document.querySelector(`[data-tab="${expected}"]`);
      const group = button?.closest('.book-tab-group');
      const pane = expected === 'import' ? document.querySelector('#book-pane-import') : document.querySelector(`[data-pane="${expected}"]`);
      return DB.settings.bookTab === expected && button?.classList.contains('on') && group?.classList.contains('is-active') && pane && !pane.classList.contains('hidden');
    }, tab, { timeout: 5000 });
  }
  const persistenceChecks = await page.evaluate(async () => {
    const key = 'sheep_workbench_data';
    const valid = { version: '1.0.0', settings: { userName: '持久化用户', activePage: 'daily', bookTab: 'quotes' }, dailyPlans: [{ id: 'persist-task', title: '刷新后保留', desc: '', priority: 'mid', category: '工作', date: '2026-07-31', startTime: '', endTime: '', remind: '', done: false, createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z' }], weeklySummaries: [], aiTips: [], books: [{ id: 'persist-book', title: '持久化阅读记录', author: '测试作者', totalPages: 200, readPages: 80, status: 'reading', startDate: '2026-07-31', planEnd: '', rating: 0, createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z' }], readingNotes: [{ id: 'persist-note', title: '持久化笔记', content: '记录内容', chapter: '', tags: [], createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z' }], quotes: [{ id: 'persist-quote', text: '持久化金句', bookId: 'persist-book', chapter: '', page: '', feeling: '', createdAt: '2026-07-31T00:00:00.000Z', updatedAt: '2026-07-31T00:00:00.000Z' }], newsItems: [], aiReads: [], backups: [] };
    localStorage.setItem(key, JSON.stringify(valid));
    localStorage.setItem('sheep_wb_ai_key', 'fixture-key');
    return { valid };
  });
  await page.reload({ waitUntil: 'networkidle' });
  for (let i = 0; i < 10; i += 1) await page.reload({ waitUntil: 'networkidle' });
  const persistenceResult = await page.evaluate(() => {
    const raw = localStorage.getItem('sheep_workbench_data');
    const stored = JSON.parse(raw);
    const retained = stored.dailyPlans?.[0]?.title === '刷新后保留' && DB.dailyPlans?.[0]?.title === '刷新后保留';
    const bookDataRetained = stored.books?.[0]?.title === '持久化阅读记录' && stored.readingNotes?.[0]?.title === '持久化笔记' && stored.quotes?.[0]?.text === '持久化金句' && DB.settings.bookTab === 'quotes';
    const mainHasKey = raw.includes('fixture-key');
    document.querySelector('#setBtn').click();
    const inputBlank = document.querySelector('#aiKey').value === '';
    const keyState = document.querySelector('#aiKeyState').textContent;
    document.querySelector('#setClose').click();
    return { retained, bookDataRetained, mainHasKey, inputBlank, keyState };
  });
  await page.waitForTimeout(100);
  if (!persistenceResult.retained || !persistenceResult.bookDataRetained || persistenceResult.mainHasKey || !persistenceResult.inputBlank || !/末尾 .{4}）$/.test(persistenceResult.keyState)) throw new Error(`persistence/key isolation check failed: ${JSON.stringify(persistenceResult)}`);
  await page.evaluate(() => { localStorage.removeItem('sheep_wb_ai_key'); localStorage.setItem('sheep_workbench_data', '{"version":'); location.reload(); });
  await page.waitForTimeout(200);
  const corruptResult = await page.evaluate(() => ({ raw: localStorage.getItem('sheep_workbench_data'), blocked: persistenceBlocked, tasks: DB.dailyPlans.length }));
  if (corruptResult.raw !== '{"version":' || !corruptResult.blocked || corruptResult.tasks !== 0) throw new Error(`corrupt storage check failed: ${JSON.stringify(corruptResult)}`);
  await page.evaluate(() => { localStorage.removeItem('sheep_workbench_data'); location.reload(); });
  await page.waitForTimeout(200);
  const firstRunResult = await page.evaluate(() => ({ stored: !!localStorage.getItem('sheep_workbench_data'), demo: DB.dailyPlans.length > 0 && DB.dailyPlans.every(item => item.demo) }));
  if (!firstRunResult.stored || !firstRunResult.demo) throw new Error(`first-run check failed: ${JSON.stringify(firstRunResult)}`);
  const importResult = await page.evaluate(() => {
    const base = { app: '小羊咩咩个人工作台', version: '1.0.0', data: { settings: {}, dailyPlans: [], weeklySummaries: [], aiTips: [], books: [], readingNotes: [], quotes: [], newsItems: [], aiReads: [], backups: [] } };
    const nested = JSON.parse(JSON.stringify(base)); nested.data.aiTips = [{ id: 'tip-1', title: 'x', createdAt: '', updatedAt: '', meta: { token: 'fixture-token' } }];
    const apiKey = JSON.parse(JSON.stringify(base)); apiKey.data.aiTips = [{ id: 'tip-2', title: 'x', createdAt: '', updatedAt: '', apiKey: 'fixture-key' }];
    return {
      invalid: validateImportedBackup({ app: '小羊咩咩个人工作台', version: '0.9.0', data: {} }).ok === false,
      secret: validateImportedBackup(Object.assign({}, base, { data: Object.assign({}, base.data, { aiKey: 'fixture-key' }) })).ok === false,
      nestedSecret: validateImportedBackup(nested).ok === false,
      apiKey: validateImportedBackup(apiKey).ok === false,
      readingCopy: document.body.textContent.includes('阅读记录仅用于记录阅读进度，不支持正文证据、生成练习、评分和每日灵感。')
    };
  });
  if (!importResult.invalid || !importResult.secret || !importResult.nestedSecret || !importResult.apiKey || !importResult.readingCopy) throw new Error(`import/copy check failed: ${JSON.stringify(importResult)}`);
  const atomicResult = await page.evaluate(() => {
    const before = localStorage.getItem('sheep_workbench_data');
    const liveBefore = JSON.stringify(DB);
    const original = localStorage.setItem.bind(localStorage);
    localStorage.setItem = function(name, value) { if (name === 'sheep_workbench_data') throw new Error('fixture write failure'); return original(name, value); };
    const result = commitCandidate(Object.assign({}, DB, { dailyPlans: [] }));
    localStorage.setItem = original;
    return { ok: result.ok, storageUnchanged: localStorage.getItem('sheep_workbench_data') === before, liveUnchanged: JSON.stringify(DB) === liveBefore };
  });
  if (atomicResult.ok || !atomicResult.storageUnchanged || !atomicResult.liveUnchanged) throw new Error(`atomic write failure check failed: ${JSON.stringify(atomicResult)}`);
  const final = await page.evaluate(() => ({ horizontalOverflow: document.documentElement.scrollWidth > innerWidth, unhandled: window.__unhandledPromises?.length || 0 }));
  const lifecycleResult = await page.evaluate(async () => {
    const malicious = `< > & " ' \` \${}\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\njavascript:alert(1)\ndata:text/html,<script>alert(1)</script>`;
    openMenu([{ label: malicious }], document.body);
    const menuButton = document.querySelector('.ctx-menu .ctx-it');
    const menuText = menuButton?.textContent || '';
    const escapedMarkup = menuButton?.innerHTML || '';
    closeMenu();
    const first = beginAsyncLoad('ui-lifecycle');
    const second = beginAsyncLoad('ui-lifecycle');
    const latestTokenWins = !isCurrentAsyncLoad('ui-lifecycle', first) && isCurrentAsyncLoad('ui-lifecycle', second);
    DB.dailyPlans = [{ id: 'latest-save', title: '最新保存', desc: '', priority: 'mid', category: '工作', date: '', startTime: '', endTime: '', remind: '', done: false, createdAt: nowISO(), updatedAt: nowISO() }];
    saveSoon();
    DB.dailyPlans[0].title = '最终状态';
    saveSoon();
    await new Promise(resolve => setTimeout(resolve, 380));
    const stored = JSON.parse(localStorage.getItem('sheep_workbench_data'));
    return { maliciousTextPreserved: menuText === malicious, markupEscaped: !escapedMarkup.includes('<script>') && !escapedMarkup.includes('<img'), latestTokenWins, latestSaveWins: stored.dailyPlans?.[0]?.title === '最终状态' };
  });
  if (!lifecycleResult.maliciousTextPreserved || !lifecycleResult.markupEscaped || !lifecycleResult.latestTokenWins || !lifecycleResult.latestSaveWins) throw new Error(`async/html lifecycle check failed: ${JSON.stringify(lifecycleResult)}`);
  const result = { consoleErrors, pageErrors, requestFailures, unhandledPromises: unhandled.concat(final.unhandled ? [`${final.unhandled} unhandled`] : []), horizontalOverflow: final.horizontalOverflow, persistence: { persistenceResult, corruptResult, firstRunResult }, screenshots: sizes.flatMap(([, , dir]) => ['01-daily','02-todo','03-weekly','04-tips','05-books','06-news','07-console'].map(n => { const p=join(screenshotRoot,dir,`${n}.png`); return { path:p, bytes:statSync(p).size }; })) };
  console.log(JSON.stringify(result, null, 2));
  if (consoleErrors.length || pageErrors.length || requestFailures.length || result.unhandledPromises.length || final.horizontalOverflow) process.exitCode = 1;
} catch (error) {
  failures.push(String(error)); console.error(JSON.stringify({ failures }, null, 2)); process.exitCode = 1;
} finally {
  await browser?.close();
  server.close();
}
