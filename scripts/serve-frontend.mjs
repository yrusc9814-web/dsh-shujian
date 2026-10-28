/**
 * scripts/serve-frontend.mjs — 书见静态前端服务器（独立进程；开发/验收共用入口）。
 *
 * 纯 node http，零第三方依赖（不再 npx serve）。默认：前端 4274、API 指向隔离 backend 3310；
 * 只对 index.html 注入 window.PRACTICE_API_BASE（前端既有 API base 覆盖机制）+ 验收标记，
 * 其余文件按原样返回。根目录以本文件位置上溯（任意 cwd 启动一致）。
 *
 * 环境变量：PORT（本服务器端口，默认 4274）、API_PORT（后端端口，默认 3310）。
 */
import { createReadStream, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 4274);
const apiPort = Number(process.env.API_PORT || 3310);

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const bootstrap = `<script>window.PRACTICE_API_BASE=${JSON.stringify(`http://127.0.0.1:${apiPort}`)};window.__ACCEPTANCE_ENV__=true;</script>`;
const frontendRoot = join(repoRoot, 'frontend');

createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const safePath = normalize(urlPath).replace(/^([./\\])+/, '');
  const isIndex = safePath === 'index.html' || safePath === '';
  const filePath = join(frontendRoot, isIndex ? 'index.html' : safePath);
  if (!filePath.startsWith(frontendRoot)) { res.writeHead(403); res.end(); return; }
  res.setHeader('Content-Type', mime[extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  if (isIndex) {
    try {
      const html = readFileSync(filePath, 'utf8').replace('</head>', `${bootstrap}\n</head>`);
      res.end(html);
      return;
    } catch { res.writeHead(404); res.end('not found'); return; }
  }
  createReadStream(filePath).on('error', () => { res.writeHead(404); res.end('not found'); }).pipe(res);
}).listen(port, '127.0.0.1', () => console.log(`static server http://127.0.0.1:${port} (frontend, api → http://127.0.0.1:${apiPort})`));
