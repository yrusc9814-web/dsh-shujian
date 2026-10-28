import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const FAKE_AI_KEY = 'sk-super-secret-ai-key-12345678';
const root = process.cwd();
const staticPort = 4185;
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json' };
const staticServer = createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const safePath = normalize(urlPath).replace(/^([./\\])+/, '');
  const filePath = join(root, 'frontend', safePath === 'index.html' || safePath === '' ? 'index.html' : safePath);
  const ext = extname(filePath).toLowerCase();
  res.setHeader('Content-Type', mime[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  createReadStream(filePath).on('error', () => { res.writeHead(404); res.end('not found'); }).pipe(res);
});
await new Promise(resolve => staticServer.listen(staticPort, '127.0.0.1', resolve));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(() => localStorage.setItem('sheep_wb_welcomed', '1'));
const page = await context.newPage();
const consoleTexts = [];
page.on('console', msg => consoleTexts.push(msg.text()));
page.on('pageerror', e => consoleTexts.push(`pageerror: ${e}`));
let savedProfileCreateBody = null;
const profileFixture = [];
await page.route('http://127.0.0.1:3310/**', route => {
  const url = new URL(route.request().url());
  const respond = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
  if (url.pathname === '/v1/credentials' && route.request().method() === 'GET') return respond({ enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' });
  if (url.pathname === '/v1/credentials/models' && route.request().method() === 'POST') return respond({ models: ['fixture-gpt-4o-mini'] });
  /* ---- AI 服务（Phase B-1 UX 重构）合同 ---- */
  if (url.pathname === '/v1/ai/provider-profiles' && route.request().method() === 'GET') return respond({ profiles: profileFixture });
  if (url.pathname === '/v1/ai/provider-profiles' && route.request().method() === 'POST') {
    const body = JSON.parse(route.request().postData() || '{}');
    savedProfileCreateBody = body;
    // B-1 收口：可选 apiKey 与创建同一原子操作（mock 同语义落 hasKey）
    const item = { id: `svc-${profileFixture.length + 1}`, name: body.name, apiUrl: body.apiUrl, apiType: body.apiType || 'chat-completions', defaultModel: body.defaultModel ?? null, enabled: true, hasKey: !!body.apiKey, keyTail: String(body.apiKey || '').slice(-4), catalogFetchedAt: null, catalogStale: false, catalogState: 'never-fetched', createdAt: '2026-09-12T00:00:00.000Z', updatedAt: '2026-09-12T00:00:00.000Z' };
    profileFixture.push(item);
    return respond(item, 201);
  }
  if (url.pathname === '/v1/ai/provider-default' && route.request().method() === 'GET') return respond({ defaultProfileId: null });
  // MAJOR-2：启动期一次性、幂等 legacy → Profile 迁移端点（前端不再调用；保留 mock 防打到真实后端）。
  if (url.pathname === '/v1/ai/provider-profiles/legacy-migration' && route.request().method() === 'POST') return respond({ status: 'skipped', profileId: null, reason: 'no-legacy-key' });
  if (url.pathname === '/v1/ai/provider-profiles/connection-test' && route.request().method() === 'POST') return respond({ ok: true, code: 'CONNECTED', message: '连接成功' });
  if (url.pathname === '/v1/ai/provider-profiles/generation-test' && route.request().method() === 'POST') return respond({ ok: true, code: 'CONNECTED', message: '连接成功' });
  if (url.pathname === '/v1/ai/provider-profiles/models-preview' && route.request().method() === 'POST') return respond({ models: [{ modelId: 'fixture-gpt-4o-mini' }] });
  const svcRefreshMatch = url.pathname.match(/^\/v1\/ai\/provider-profiles\/([^/]+)\/models\/refresh$/);
  if (svcRefreshMatch && route.request().method() === 'POST') {
    const item = profileFixture.find(p => p.id === decodeURIComponent(svcRefreshMatch[1]));
    if (!item) return respond({ error: { message: 'AI 服务不存在' } }, 404);
    item.catalogFetchedAt = '2026-09-13T00:00:00.000Z'; item.catalogStale = false; item.catalogState = 'fresh';
    return respond({ profile: item, models: [{ modelId: 'fixture-gpt-4o-mini', position: 0, available: true, firstSeenAt: '2026-09-13T00:00:00.000Z', lastSeenAt: '2026-09-13T00:00:00.000Z' }] });
  }
  const svcKeyMatch = url.pathname.match(/^\/v1\/ai\/provider-profiles\/([^/]+)\/key$/);
  if (svcKeyMatch && route.request().method() === 'PUT') {
    const body = JSON.parse(route.request().postData() || '{}');
    const item = profileFixture.find(p => p.id === decodeURIComponent(svcKeyMatch[1]));
    if (!item) return respond({ error: { message: 'AI 服务不存在' } }, 404);
    item.hasKey = true; item.keyTail = (body.apiKey || '').slice(-4);
    return respond(item);
  }
  return route.continue();
});

await page.goto(`http://127.0.0.1:${staticPort}/`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => document.querySelector('.p-title') && document.querySelector('#setBtn'));

// AI key 保存（走重构后的「AI 服务」添加流程：获取模型 → 选模型 → 保存）
await page.click('#setBtn');
await page.waitForFunction(() => document.querySelector('#setPanel')?.classList.contains('open'));
await page.waitForFunction(() => !(document.querySelector('#aiSvcStatus')?.textContent || '').includes('正在读取'), undefined, { timeout: 8000 }).catch(() => {});
await page.click('[data-set-tab="ai"]');
await page.waitForFunction(() => !document.querySelector('.set-tab[data-set-panel="ai"]')?.classList.contains('hidden'));
await page.click('#aiSvcAddBtn');
await page.fill('#aiSvcName', '泄漏检查服务');
await page.fill('#aiSvcUrl', 'https://fixture.test/v1');
await page.fill('#aiSvcKey', FAKE_AI_KEY);
await page.click('#aiSvcFetchBtn');
await page.waitForFunction(() => (document.querySelector('#aiSvcFetchState')?.textContent || '').includes('已获取'), undefined, { timeout: 10000 });
await page.waitForFunction(() => !!document.querySelector('#aiSvcModel'), undefined, { timeout: 10000 });
await page.selectOption('#aiSvcModel', 'fixture-gpt-4o-mini');
await page.click('#setSave');
// 关闭规则更新：保存成功后面板保持打开，X 才是唯一关闭入口
await page.waitForFunction(() => !document.querySelector('#setSave')?.disabled && !!document.querySelector('.ai-svc-row'), undefined, { timeout: 10000 });
await page.click('#setClose');
const leakConfirmVisible = await page.evaluate(() => document.querySelector('#mTitle')?.textContent === '放弃未保存的设置？');
if (leakConfirmVisible) await page.click('#mOk');
await page.waitForFunction(() => document.querySelector('#setPanel')?.getAttribute('aria-hidden') === 'true', undefined, { timeout: 10000 });

const audit = await page.evaluate(() => {
  const dump = {};
  for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); dump[`localStorage:${k}`] = localStorage.getItem(k); }
  for (let i = 0; i < sessionStorage.length; i += 1) { const k = sessionStorage.key(i); dump[`sessionStorage:${k}`] = sessionStorage.getItem(k); }
  const inputs = [...document.querySelectorAll('input[type="password"]')].map(inp => ({ id: inp.id, value: inp.value }));
  const allText = document.body.innerText;
  return { dump, inputs, allText };
});

const haystack = JSON.stringify(audit.dump) + '\n' + JSON.stringify(audit.inputs) + '\n' + audit.allText + '\n' + consoleTexts.join('\n');
const aiLeak = haystack.includes(FAKE_AI_KEY);
const keyStateText = await page.evaluate(() => ({ aiCard: (document.querySelector('[data-ai-svc-card]')?.innerText || '').slice(0, 200) }));
const bodyContainsTail = audit.allText.includes('已配置');

console.log('AI key leaked in localStorage/sessionStorage/DOM/console:', aiLeak);
console.log('key state texts:', JSON.stringify(keyStateText));
console.log('profile create body contained key (expected, sent to backend only):', !!savedProfileCreateBody?.apiKey && savedProfileCreateBody.apiKey === FAKE_AI_KEY);
console.log('card shows 已配置 state (tail-level info only):', bodyContainsTail);

console.log('\nRESULT:', aiLeak ? 'LEAK DETECTED' : 'no key leakage found');
await browser.close();
staticServer.close();
process.exit(aiLeak ? 1 : 0);
