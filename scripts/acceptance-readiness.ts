/**
 * Human Acceptance / Deployment Readiness 验收脚本（只读）。
 *
 * 默认检查对象 = 当前 DATABASE_URL（含 .env 加载）指向的库，即真人验收正式库——这是有意的。
 * 只读：绝不调用 prisma migrate deploy / db push / migrate dev。
 *
 * 步骤：
 * 1. 解析并打印实际 DB 文件路径（CLI 按 schema 目录解析 + 运行时 PRAGMA database_list），避免指错库。
 *    解析使用 backend/src/db/database-url.ts 的同一份实现（与运行时 createPrismaClient 一致）。
 * 2. `prisma migrate status --schema prisma/schema.prisma`（只读）作为 Gate 权威源：pending → 非 0 退出。
 * 3. schema-readiness helper 交叉验证（同一份实现，运行时 /health /ready 也用这份）——
 *    helper 用**已解析的绝对 URL** 连接，保证它检查的就是 CLI 目标库本身。
 * 4. Split-brain 防线：helper/运行时 PRAGMA 实际文件 ≠ CLI 目标库 → 直接 FAIL（即使 helper 说 ok）；
 *    live 模式下同样比对运行中 backend 上报的 database.file。
 * 5. 默认 live 模式：检查 http://127.0.0.1:3310/health、/ready 与 http://127.0.0.1:4274/；
 *    --db-only 跳过 HTTP。
 *
 * 退出码：任何 required pending migration → 1；库文件不一致（指错库）→ 1；
 * live 模式下 /ready 非 200、backend 未上报 database.file 或前端不可达 → 1。
 *
 * VAN-62 配置收口：基准目录 = 真实仓库根（import.meta.url 上溯），与进程 cwd 无关，
 * 源码/编译产物/任意 cwd 执行语义一致；本脚本显式从根 .env 加载且不覆盖外部 env。
 * Gate 子进程显式 cwd = 仓库根（Prisma 不得从外 cwd 读配置/.env），且 DATABASE_URL
 * 显式传入与运行时 config 相同 trim/回落语义解析出的绝对 URL，CLI 与 helper 必查同一库。
 *
 * 用法：npm run check:acceptance-readiness [-- --db-only]
 */
import { config as loadDotenv } from 'dotenv';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { projectRoot } from '../backend/src/project-root.js';
import { checkSchemaReadiness, getDatabaseFilePath } from '../backend/src/db/schema-readiness.js';
import { defaultPrismaSchemaDir, resolveSqliteDatabaseUrl, sqliteFilePathFromUrl, sqlitePathsEqual } from '../backend/src/db/database-url.js';

const args = process.argv.slice(2);
const dbOnly = args.includes('--db-only');
const live = !dbOnly;

const repoRoot = projectRoot();
loadDotenv({ path: join(repoRoot, '.env'), override: false, quiet: true });
const schemaPath = join(repoRoot, 'prisma', 'schema.prisma');
const schemaDir = defaultPrismaSchemaDir();
const prismaCli = join(repoRoot, 'node_modules', 'prisma', 'build', 'index.js');

// 与运行时 config 相同的 trim/空白回落语义（config.ts: value?.trim() || fallback）：
// 空串/纯空白的 DATABASE_URL 视为未配置，回落默认库，而不是把空串传给 Prisma。
const databaseUrl = process.env.DATABASE_URL?.trim() || 'file:./shujian.sqlite';
/** 与运行时 createPrismaClient 同一份解析：相对 file URL 相对 schema 目录解析成绝对路径。 */
const resolvedDatabaseUrl = resolveSqliteDatabaseUrl(databaseUrl, schemaDir);

let failed = false;
const fail = (reason: string) => {
  console.log(`[acceptance-readiness] FAIL: ${reason}`);
  failed = true;
};

/** 从 prisma migrate status 输出中提取 pending migration 名（形如 20260729000000_xxx）。 */
function extractPending(text: string): string[] {
  return [...text.matchAll(/^\s*(\d{10,}_.+?)\s*$/gm)].map((match) => match[1].trim());
}

function describeFile(path: string): string {
  if (!existsSync(path)) return `不存在（${path}）`;
  const stat = statSync(path);
  return `${path}（size=${stat.size}，mtime=${stat.mtime.toISOString()}）`;
}

console.log('==============================================================');
console.log('[acceptance-readiness] DATABASE_URL =', databaseUrl);
console.log('[acceptance-readiness] 解析后 URL =', resolvedDatabaseUrl, `（schema 目录 ${schemaDir}）`);
const targetFile = resolvedDatabaseUrl.startsWith('file:') ? sqliteFilePathFromUrl(resolvedDatabaseUrl) : null;
console.log('[acceptance-readiness] 目标库（按 prisma schema 目录解析）:', targetFile ? describeFile(targetFile) : '(非 file: URL，无法解析)');

// ---------------------------------------------------------------------------
// Gate：prisma migrate status（只读、权威）
// ---------------------------------------------------------------------------
console.log('\n[acceptance-readiness] Gate：npx prisma migrate status --schema prisma/schema.prisma（只读）');
let gateExitCode = 0;
let gatePending: string[] | null = null;
try {
  const out = execFileSync(process.execPath, [prismaCli, 'migrate', 'status', '--schema', schemaPath], {
    cwd: repoRoot, // 关键：CLI 子进程必须基于仓库根运行——Prisma 按cwd查找配置/.env，外 cwd 会读到别处
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: resolvedDatabaseUrl }, // 显式传入已解析 URL，CLI 目标库与本脚本一致
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  console.log(out.trim());
} catch (error) {
  const err = error as { stdout?: Buffer | string; stderr?: Buffer | string; status?: number };
  gateExitCode = err.status ?? 1;
  const text = [err.stdout, err.stderr].filter(Boolean).map((part) => String(part).trim()).join('\n');
  console.log(text.trim());
  gatePending = extractPending(text);
  if (gatePending && gatePending.length > 0) {
    console.log(`[acceptance-readiness] Gate 判定：${gatePending.length} 个 required migration 未应用：`);
    for (const name of gatePending) console.log(`  - ${name}`);
  }
}

// ---------------------------------------------------------------------------
// 交叉验证：schema-readiness helper（与运行时 /health /ready 同一份实现）
// ---------------------------------------------------------------------------
console.log('\n[acceptance-readiness] 交叉验证：schema-readiness helper（只读）');
let helperPending: string[] | null = null;
let helperClient: PrismaClient | null = null;
let runtimeFile: string | null = null;
try {
  // 关键：helper 必须连「已解析的绝对 URL」，否则 Prisma Client 会按 generate 目录解析相对 URL，
  // 静默连到别处的 sqlite 副本（split-brain），交叉验证就失去意义。
  helperClient = new PrismaClient({ datasources: { db: { url: resolvedDatabaseUrl } } });
  runtimeFile = await getDatabaseFilePath(helperClient);
  console.log(`[acceptance-readiness] 运行时实际库文件: ${runtimeFile ? describeFile(runtimeFile) : '(无法读取)'}`);
  const result = await checkSchemaReadiness(helperClient);
  console.log(`[acceptance-readiness] helper 结果: ${JSON.stringify(result)}`);
  if (!result.ok) helperPending = result.pending;
} catch (error) {
  console.log(`[acceptance-readiness] helper 交叉验证异常: ${error instanceof Error ? error.message : String(error)}`);
  fail('helper 交叉验证失败（数据库不可达或异常）');
} finally {
  if (helperClient) await helperClient.$disconnect().catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Split-brain 防线：目标库必须就是运行时/服务实际打开的库文件
// ---------------------------------------------------------------------------
if (!runtimeFile) {
  fail('无法确认运行时实际打开的 sqlite 文件（PRAGMA database_list 无 main.file）');
} else if (targetFile && !sqlitePathsEqual(targetFile, runtimeFile)) {
  fail(`数据库 split-brain：CLI 目标库 ${targetFile} ≠ 运行时实际库 ${runtimeFile}（client/代码指错库，不得宣布 READY）`);
} else if (targetFile) {
  console.log('[acceptance-readiness] 目标库与运行时实际库一致 ✓');
}

// ---------------------------------------------------------------------------
// HTTP 探活（live 模式默认开启；--db-only 跳过）
// ---------------------------------------------------------------------------
const httpResults: Array<{ name: string; url: string; status: number; body: unknown }> = [];
if (live) {
  console.log('\n[acceptance-readiness] HTTP 探活（live 模式）');
  for (const [name, url] of [
    ['health', 'http://127.0.0.1:3310/health'],
    ['ready', 'http://127.0.0.1:3310/ready'],
    ['frontend', 'http://127.0.0.1:4274/'],
  ] as const) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'manual' });
      const text = await res.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = text.slice(0, 160);
      }
      httpResults.push({ name, url, status: res.status, body });
      console.log(`[acceptance-readiness] ${name} ${url} → HTTP ${res.status}`);
    } catch (error) {
      httpResults.push({ name, url, status: 0, body: error instanceof Error ? error.message : String(error) });
      console.log(`[acceptance-readiness] ${name} ${url} → 不可达: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 汇总与退出码
// ---------------------------------------------------------------------------
console.log('\n[acceptance-readiness] 汇总');
const pending = gatePending ?? helperPending;
if (gateExitCode !== 0) {
  if (pending && pending.length > 0) fail(`存在 ${pending.length} 个 required pending migration（数据库结构落后于代码）`);
  else fail('prisma migrate status 非 0 退出（数据库不可达或状态异常）');
} else if (helperPending && helperPending.length > 0) {
  fail(`helper 交叉验证发现 ${helperPending.length} 个 pending migration`);
}
if (live) {
  const ready = httpResults.find((result) => result.name === 'ready');
  const frontend = httpResults.find((result) => result.name === 'frontend');
  const health = httpResults.find((result) => result.name === 'health');
  if (!ready || ready.status !== 200) {
    const detail = ready ? `HTTP ${ready.status}（${JSON.stringify(ready.body)}）` : '不可达';
    fail(`NOT READY：GET /ready ${detail}（数据库未就绪或 backend 未启动）`);
  } else if (ready.body && typeof ready.body === 'object' && (ready.body as { code?: string }).code !== 'READY') {
    fail(`NOT READY：GET /ready 返回 ${JSON.stringify(ready.body)}`);
  }
  if (!frontend || frontend.status !== 200) {
    fail(`前端不可达：http://127.0.0.1:4274/ ${frontend ? `HTTP ${frontend.status}` : ''}`);
  }
  if (health && health.status !== 200) {
    fail(`backend 探活异常：GET /health HTTP ${health.status}（进程可能不健康）`);
  }
  // 正在运行的 backend 也必须连同一个库：它的 database.file 与 CLI 目标库不一致即为 split-brain。
  if (targetFile) {
    for (const probe of [health, ready]) {
      if (!probe || probe.status === 0) continue; // 不可达已在上面判负，这里只比对有响应的探测
      const reported = (probe.body as { database?: { file?: unknown } } | undefined)?.database?.file;
      if (typeof reported !== 'string' || reported.length === 0) {
        fail(`${probe.name} 未上报 database.file，无法确认运行中 backend 连的是哪个库`);
      } else if (!sqlitePathsEqual(targetFile, reported)) {
        fail(`数据库 split-brain（运行中 backend）：${probe.name} 实际连 ${reported}，CLI 目标库是 ${targetFile}`);
      } else {
        console.log(`[acceptance-readiness] ${probe.name} 上报的 database.file 与目标库一致 ✓`);
      }
    }
  }
}

console.log('\n--------------------------------------------------------------');
if (failed) {
  console.log('[acceptance-readiness] 结论：NOT READY（详见上方 FAIL 项）');
  process.exitCode = 1;
} else {
  console.log('[acceptance-readiness] 结论：READY（数据库结构与代码一致，验收探活通过）');
  process.exitCode = 0;
}
