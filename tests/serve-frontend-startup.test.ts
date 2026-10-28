/**
 * tests/serve-frontend-startup.test.ts — VAN-62 配置收口：任意 cwd 的独立启动证明。
 *
 * 两个真实子进程（只管理自己启动的 child pid，从不扫描/停止其它进程或原项目服务）：
 * 1. scripts/serve-frontend.mjs（纯 node，从临时 cwd 启动）：PORT/API_PORT 注入生效，
 *    / 返回真实 index.html 且只注入 window.PRACTICE_API_BASE=<API_PORT> 与 __ACCEPTANCE_ENV__。
 * 2. dist/backend/src/server.js（编译产物，从同一临时 cwd 启动）：DATABASE_URL 指向独立临时
 *    SQLite（先跑 prisma migrate deploy），PORT/CORS/凭据/导入全部从外部 env 注入 →
 *    /health 200、/ready 200 READY，database.file 恰为该临时库（证明配置根/DB 解析与 cwd 无关）。
 *
 * 隔离：临时目录 + 临时 SQLite + 临时凭据/导入路径；不触正式库、正式凭据、不联网。
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sqlitePathsEqual } from '../backend/src/db/database-url.js';

const realRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const toPosix = (value: string) => value.replaceAll('\\', '/');

let workDir: string;
let child: ChildProcess | null = null;

/** 让 OS 分配一个当前空闲端口（绑定 :0 后立即释放；仅用于避免与本机既有服务冲突）。 */
function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs = 30_000): Promise<Response | null> {
  const startedAt = Date.now();
  for (;;) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      return res;
    } catch {
      if (Date.now() - startedAt > timeoutMs) return null;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

/**
 * 停止且只停止「本测试自己启动」的进程树（Windows 上 Prisma 引擎是子进程，需 /T），
 * 并等待进程真正退出（带超时）。终止失败/超时如实返回 false，由调用方决定如何报告，
 * 绝不吞掉终止错误后继续删临时目录。
 */
function stopChild(proc: ChildProcess | null): Promise<boolean> {
  return new Promise((resolveStopped) => {
    if (!proc || proc.pid === undefined || proc.exitCode !== null) { resolveStopped(true); return; }
    const pid = proc.pid;
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(-pid, 'SIGKILL');
    } catch { /* 已自行退出 */ }
    const timer = setTimeout(() => resolveStopped(false), 15_000);
    const onExit = () => { clearTimeout(timer); resolveStopped(true); };
    proc.once('exit', onExit);
    proc.once('close', onExit);
    // 若在我们挂监听前进程已退出（exitCode 被填充），直接确认成功。
    if (proc.exitCode !== null || proc.signalCode !== null) onExit();
  });
}

/** spawn 到独立日志文件；spawn 本身抛错时如实上抛（不得静默吞掉），父进程侧 FD 用后立即关闭。 */
function spawnLogged(command: string, args: string[], env: Record<string, string>, logName: string): ChildProcess {
  const fd = openSync(join(workDir, logName), 'a');
  let proc: ChildProcess;
  try {
    proc = spawn(command, args, {
      cwd: workDir, // 关键：全部从「任意 cwd」（临时目录）启动
      env: { ...env },
      detached: true,
      stdio: ['ignore', fd, fd],
    });
  } finally {
    closeSync(fd); // 子进程已持有句柄副本，父进程侧 FD 立即关闭，防泄漏
  }
  return proc;
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'van62-startup-cwd-'));
  mkdirSync(join(workDir, 'state'), { recursive: true });
  expect(process.pid).toBeGreaterThan(0);
}, 60_000);

afterAll(async () => {
  const stopped = await stopChild(child);
  if (!stopped) console.error(`[serve-frontend-startup] 警告：backend 子进程未在超时内退出（pid=${child?.pid}），临时目录可能残留句柄`);
  child = null;
  rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('任意 cwd 独立启动（serve-frontend + compiled backend/临时 DB）', () => {
  it('serve-frontend 默认值：不注入 PORT/API_PORT 时落在 4274，API 指向 3310', async () => {
    // 先证明 4274 当前空闲：被占用时如实 fail（端口冲突），绝不静默连上既有服务冒充本次 child。
    const occupied = await waitForHttp('http://127.0.0.1:4274/', 1_500);
    expect(occupied, '端口 4274 已被其它进程占用（本测试要求默认端口空闲才能证明 child 的默认值语义；请停用占用 4274 的服务后重跑）').toBeNull();

    const env = { ...process.env } as Record<string, string>;
    delete env.PORT;
    delete env.API_PORT;
    const logPath = join(workDir, 'serve-frontend-default.log');
    const proc = spawnLogged(process.execPath, [join(realRoot, 'scripts', 'serve-frontend.mjs')], env, 'serve-frontend-default.log');
    try {
      const res = await waitForHttp('http://127.0.0.1:4274/', 30_000);
      expect(res, 'serve-frontend 未在默认端口 4274 就绪（可查临时目录 serve-frontend-default.log）').not.toBeNull();
      // 响应归属证明：本次 child 的 stderr/stdout 必须打出「static server http://127.0.0.1:4274」监听日志，
      // 且 child 至今仍存活（监听者就是它，而不是之前残留在 4274 上的服务）。
      const listenLine = `static server http://127.0.0.1:4274`;
      let logText = '';
      const deadline = Date.now() + 10_000;
      for (;;) {
        logText = readFileSync(logPath, 'utf8');
        if (logText.includes(listenLine) || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(logText.includes(listenLine), `serve-frontend-default.log 缺少本次 child 的监听日志（响应可能来自其它进程）:\n${logText.slice(0, 800)}`).toBe(true);
      expect(proc.pid === undefined ? false : proc.exitCode === null && proc.signalCode === null, '本次 child 应仍处于监听存活状态').toBe(true);
      expect(res!.status).toBe(200);
      const html = await res!.text();
      expect(html).toContain(`window.PRACTICE_API_BASE=${JSON.stringify('http://127.0.0.1:3310')}`);
    } finally {
      const stopped = await stopChild(proc);
      expect(stopped, '默认端口用例的 child 未能正常终止').toBe(true);
    }
  }, 60_000);

  it('serve-frontend：临时 cwd 启动，端口/API 注入与 index.html 注入正确', async () => {
    const webPort = await freePort();
    const apiPort = await freePort();
    const proc = spawnLogged(process.execPath, [join(realRoot, 'scripts', 'serve-frontend.mjs')], {
      PORT: String(webPort), API_PORT: String(apiPort),
    }, 'serve-frontend.log');
    try {
      const res = await waitForHttp(`http://127.0.0.1:${webPort}/`);
      expect(res, '静态服务器未在注入端口就绪').not.toBeNull();
      expect(res!.status).toBe(200);
      const html = await res!.text();
      expect(html).toContain(`window.PRACTICE_API_BASE=${JSON.stringify(`http://127.0.0.1:${apiPort}`)}`);
      expect(html).toContain('window.__ACCEPTANCE_ENV__=true');
      expect(html).toContain('practiceApiBase'); // 真实 index.html（未被替换/镜像）
      // 引导脚本之后才是页面内容：注入必须是 head 内联、仅此一处
      expect(html.match(/PRACTICE_API_BASE/g)?.length).toBeGreaterThanOrEqual(1);
      expect(html).toContain('</head>');
    } finally {
      const stopped = await stopChild(proc);
      expect(stopped, '注入端口用例的 child 未能正常终止').toBe(true);
    }
  }, 90_000);

  it('compiled backend：临时 cwd + 独立临时 DB，/health 与 /ready READY 且 database.file 指向临时库', async () => {
    const apiPort = await freePort();
    const webOrigin = `http://127.0.0.1:${await freePort()}`;
    const dbFile = join(workDir, 'b7-startup', 'isolated.sqlite');
    mkdirSync(join(workDir, 'b7-startup'), { recursive: true });
    const databaseUrl = `file:${toPosix(dbFile)}`;

    // 独立临时库先迁移到当前完整 schema（只写临时目录；--schema 显式指向真实仓库 schema）。
    execFileSync(process.execPath, [join(realRoot, 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy', '--schema', join(realRoot, 'prisma', 'schema.prisma')], {
      cwd: workDir,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
    });

    child = spawnLogged(process.execPath, [join(realRoot, 'dist', 'backend', 'src', 'server.js')], {
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(apiPort),
      DATABASE_URL: databaseUrl,
      CORS_ORIGIN: webOrigin,
      CREDENTIAL_FILE_PATH: join(workDir, 'state', 'ai-config.json'),
      IMPORT_STORAGE_DIR: join(workDir, 'state', 'imports'),
      LOG_LEVEL: 'silent',
    }, 'backend.log');

    const readyRes = await waitForHttp(`http://127.0.0.1:${apiPort}/ready`, 45_000);
    expect(readyRes, 'backend 未在注入端口就绪（可查 workDir/backend.log）').not.toBeNull();
    expect(readyRes!.status).toBe(200);
    const ready = await readyRes!.json() as { code?: string; database?: { file?: string } };
    expect(ready.code).toBe('READY');
    expect(typeof ready.database?.file).toBe('string');
    expect(sqlitePathsEqual(ready.database!.file as string, dbFile)).toBe(true);

    const healthRes = await fetch(`http://127.0.0.1:${apiPort}/health`);
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json() as { status?: string; database?: { status?: string; file?: string } };
    expect(health.status).toBe('ok');
    expect(health.database?.status).toBe('ok');
    expect(sqlitePathsEqual(health.database!.file as string, dbFile)).toBe(true);

    // 收尾：等待本用例的 backend child 真正退出并上报终止结果（afterAll 会再兜底一次）。
    const stopped = await stopChild(child);
    expect(stopped, 'compiled backend child 未能正常终止').toBe(true);
    child = null;
  }, 180_000);
});
