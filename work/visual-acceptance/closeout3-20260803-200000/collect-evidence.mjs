import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const root = process.cwd();
const evidence = join(root, 'work', 'visual-acceptance', 'closeout3-20260803-200000');
const screenshots = join(evidence, 'screenshots');
mkdirSync(screenshots, { recursive: true });
const port = 4176;
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp' };
const server = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const relative = decodeURIComponent(url.pathname.replace(/^\/+/, '')) || 'frontend/index.html';
  const file = normalize(join(root, relative));
  if (!file.startsWith(root) || !existsSync(file)) { res.writeHead(404); res.end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': mime[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
});

const assetPaths = [
  'frontend/assets/images/avatar.webp',
  'frontend/assets/images/checklist.webp',
  'frontend/assets/images/news.webp',
  'frontend/assets/images/books.webp',
  'frontend/assets/images/ai.webp'
];
const browser = await chromium.launch({ headless: true });
const result = { generatedAt: '2026-08-03T20:00:00+08:00', port, url: `http://127.0.0.1:${port}/frontend/index.html#nowelcome`, modes: {}, assets: [], screenshots: [], runtime: {} };
await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));

for (const mode of [{ name: 'normal', reducedMotion: 'no-preference', scale: 1 }, { name: 'reduced-motion', reducedMotion: 'reduce', scale: 1 }, { name: 'zoom-200', reducedMotion: 'no-preference', scale: 2 }]) {
  const context = await browser.newContext({ viewport: { width: 430, height: 932 }, reducedMotion: mode.reducedMotion });
  await context.addInitScript(scale => { document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.zoom = String(scale); }); }, mode.scale);
  const page = await context.newPage();
  const consoleErrors = [], pageErrors = [], requestFailures = [], responses = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', error => pageErrors.push({ message: String(error), stack: error.stack || '' }));
  page.on('requestfailed', request => requestFailures.push({ url: request.url(), error: request.failure()?.errorText || '' }));
  page.on('response', response => { if (response.url().includes('/frontend/assets/')) responses.push({ url: response.url(), status: response.status() }); });
  await page.goto(result.url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.querySelector('.p-title')?.textContent === '每日计划');
  const state = await page.evaluate(() => {
    const root = document.documentElement;
    const imageData = [...document.images].map(image => ({ src: image.currentSrc || image.src, complete: image.complete, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height, alt: image.alt, loading: image.loading || 'eager' }));
    const geometry = selectors => Object.fromEntries(selectors.map(selector => { const el = document.querySelector(selector); if (!el) return [selector, null]; const rect = el.getBoundingClientRect(); return [selector, { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height, visible: !!(rect.width && rect.height) }]; }));
    const computed = selector => { const el = document.querySelector(selector); if (!el) return null; const style = getComputedStyle(el); return { animationName: style.animationName, animationDuration: style.animationDuration, transitionDuration: style.transitionDuration, opacity: style.opacity, visibility: style.visibility }; };
    return {
      viewport: { width: innerWidth, height: innerHeight, devicePixelRatio },
      domNodes: document.querySelectorAll('*').length,
      images: imageData,
      geometry: geometry(['.sidebar', 'main', '#robot', '#setPanel', '#aiFull', '#modalMask', '#welcomeMask']),
      motion: { page: computed('.page'), robot: computed('#robot'), pseudo: getComputedStyle(document.querySelector('.robot') || document.body, '::before').animationName },
      overflow: { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth, horizontal: root.scrollWidth > innerWidth },
      focusables: [...document.querySelectorAll('button,input,textarea,select,[tabindex]')].filter(el => !el.hidden && el.getAttribute('aria-hidden') !== 'true').length,
      visibleText: document.querySelector('main')?.textContent?.trim().slice(0, 160) || ''
    };
  });
  result.modes[mode.name] = { state, consoleErrors, pageErrors, requestFailures, assetResponses: responses };
  const imagePath = join(screenshots, `${mode.name}-daily.png`);
  await page.screenshot({ path: imagePath, fullPage: false });
  result.screenshots.push({ mode: mode.name, path: imagePath, bytes: statSync(imagePath).size });
  await context.close();
}

const assetContext = await browser.newContext();
const assetPage = await assetContext.newPage();
for (const path of assetPaths) {
  const response = await assetPage.request.get(`http://127.0.0.1:${port}/${path}`);
  const buffer = await response.body();
  result.assets.push({ path, status: response.status(), bytes: buffer.length, format: extname(path).slice(1), mtime: statSync(join(root, path)).mtime.toISOString() });
}
await assetContext.close();
result.runtime = { asset404: result.assets.filter(asset => asset.status !== 200).length, modeErrors: Object.fromEntries(Object.entries(result.modes).map(([name, item]) => [name, { consoleErrors: item.consoleErrors.length, pageErrors: item.pageErrors.length, requestFailures: item.requestFailures.length, horizontalOverflow: item.state.overflow.horizontal }])) };
await browser.close();
server.close();
console.log(JSON.stringify(result, null, 2));
