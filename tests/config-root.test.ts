/**
 * tests/config-root.test.ts — VAN-62 配置收口：真实仓库根解析 / cwd 独立性 / 外部 env 优先 的独立证明。
 *
 * 真实子进程（无模块内 mock、不镜像仓库）：
 * 1. cwd = 临时「诱导项目」目录：内含诱导 .env（指向别的 SQLite / 别的凭据路径 / PORT=3999，
 *    以及可被误读的 package.json + prisma/schema.prisma），模拟「在别的项目目录里/任意 cwd 启动」。
 * 2. 子进程分别加载 source（tsx → backend/src/config.ts）与 compiled（node → dist/backend/src/config.js）
 *    的 config / database-url / project-root，并把解析结果以 JSON 打到 stdout。
 * 3. 断言：根 = 真实仓库根（即使 cwd 里就有同名「项目」也不误读）；默认 DB 基准 = 根/prisma；
 *    凭据默认 = 根/.local-state/ai-config.json（绝不落 AppData）；导入默认 = 根/data/imports；
 *    root/.env 生效（PORT=3310 / CORS 4274 / DATABASE_URL=file:./shujian.sqlite）；诱导 .env 全程无效。
 * 4. 外部注入 env 优先于 root/.env（override:false）：显式 DATABASE_URL/PORT/CORS/凭据/导入
 *    即使写成相对路径也按真实仓库根解析，与 cwd 无关。
 *
 * 隔离：只读本仓库源码/dist；写入仅限系统临时目录；不启动服务器、不连正式 DB、不读任何真实凭据。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findProjectRoot } from '../backend/src/project-root.js';

const realRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tsxCli = join(realRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const norm = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '');
const pathEq = (a: string, b: string) => (process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b));

const ENV_KEYS = ['DATABASE_URL', 'PORT', 'CORS_ORIGIN', 'CREDENTIAL_FILE_PATH', 'IMPORT_STORAGE_DIR', 'HOST', 'LOG_LEVEL'] as const;

let decoyDir: string;
let probeFile: string;

type ProbeResult = {
  cwd: string;
  port: number;
  corsOrigin: string[];
  databaseUrl: string;
  credentialFilePath: string;
  importStorageDir: string;
  schemaDir: string;
  root: string;
};

function runProbe(mode: 'source' | 'compiled', extraEnv: Record<string, string> = {}): ProbeResult {
  const target = (rel: string) => pathToFileURL(join(realRoot, rel)).href;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !(ENV_KEYS as readonly string[]).includes(key)) env[key] = value;
  }
  env.TARGET_CONFIG = mode === 'source' ? target('backend/src/config.ts') : target('dist/backend/src/config.js');
  env.TARGET_DBURL = mode === 'source' ? target('backend/src/db/database-url.ts') : target('dist/backend/src/db/database-url.js');
  env.TARGET_ROOT = mode === 'source' ? target('backend/src/project-root.ts') : target('dist/backend/src/project-root.js');
  Object.assign(env, extraEnv);

  const args = mode === 'source' ? [tsxCli, probeFile] : [probeFile];
  const result = spawnSync(process.execPath, args, { cwd: decoyDir, env, encoding: 'utf8', timeout: 120_000 });
  expect(result.status, `probe(${mode}) stderr:\n${result.stderr}`).toBe(0);
  const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  expect(line, `probe(${mode}) stdout:\n${result.stdout}`).toBeTruthy();
  return JSON.parse(line as string) as ProbeResult;
}

beforeAll(() => {
  decoyDir = mkdtempSync(join(tmpdir(), 'van62-config-decoy-'));
  // 诱导 .env：旧随机 SQLite + 别的凭据路径 + 别的端口；任何一条被读到都说明 cwd 泄漏。
  writeFileSync(join(decoyDir, '.env'), [
    'DATABASE_URL=file:./decoy-old-random.sqlite',
    'PORT=3999',
    'CORS_ORIGIN=http://127.0.0.1:9999',
    `CREDENTIAL_FILE_PATH=${join(decoyDir, 'other-credential', 'ai-config.json')}`,
    `IMPORT_STORAGE_DIR=${join(decoyDir, 'decoy-imports')}`,
    '',
  ].join('\n'));
  // 诱导「另一个项目」：即使 cwd 里存在 package.json + prisma/schema.prisma，也不得被误认成根。
  writeFileSync(join(decoyDir, 'package.json'), JSON.stringify({ name: 'decoy-foreign-project', private: true }, null, 2));
  mkdirSync(join(decoyDir, 'prisma'), { recursive: true });
  writeFileSync(join(decoyDir, 'prisma', 'schema.prisma'), 'datasource db { provider = "sqlite"\n url = env("DATABASE_URL") }\n');
  probeFile = join(decoyDir, 'probe.mjs');
  writeFileSync(probeFile, [
    'const [configModule, dbUrlModule, rootModule] = await Promise.all([',
    '  import(process.env.TARGET_CONFIG),',
    '  import(process.env.TARGET_DBURL),',
    '  import(process.env.TARGET_ROOT),',
    ']);',
    'console.log(JSON.stringify({',
    '  cwd: process.cwd(),',
    '  port: configModule.config.port,',
    '  corsOrigin: configModule.config.corsOrigin,',
    '  databaseUrl: configModule.config.databaseUrl,',
    '  credentialFilePath: configModule.config.credentialFilePath,',
    '  importStorageDir: configModule.config.importStorageDir,',
    '  schemaDir: dbUrlModule.defaultPrismaSchemaDir(),',
    '  root: rootModule.projectRoot(),',
    '}));',
    '',
  ].join('\n'));
});

afterAll(() => {
  rmSync(decoyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('真实仓库根解析（cwd 独立、不误读外项目）', () => {
  it('source（tsx）在诱导 cwd 下加载：根=真实仓库根，默认全部按根解析，诱导 .env 未被读取', () => {
    const probe = runProbe('source');
    expect(pathEq(probe.cwd, decoyDir)).toBe(true); // 确实在诱导目录里跑的
    expect(pathEq(probe.root, realRoot)).toBe(true); // 根没有被诱导目录污染
    expect(pathEq(probe.schemaDir, join(realRoot, 'prisma'))).toBe(true);
    expect(probe.port).toBe(3310); // root/.env（诱导 .env 的 3999 无效）
    expect(probe.corsOrigin).toEqual(['http://127.0.0.1:4274']);
    expect(probe.databaseUrl).toBe('file:./shujian.sqlite');
    expect(pathEq(probe.credentialFilePath, join(realRoot, '.local-state', 'ai-config.json'))).toBe(true);
    expect(pathEq(probe.importStorageDir, join(realRoot, 'data', 'imports'))).toBe(true);
    expect(probe.credentialFilePath).not.toContain('other-credential');
    expect(probe.credentialFilePath).not.toContain('decoy');
    expect(probe.importStorageDir).not.toContain('decoy');
  });

  it('compiled（dist）在同一诱导 cwd 下加载：与 source 完全一致的根/默认路径（两层目录不同仍正确）', () => {
    const probe = runProbe('compiled');
    expect(pathEq(probe.cwd, decoyDir)).toBe(true);
    expect(pathEq(probe.root, realRoot)).toBe(true);
    expect(pathEq(probe.schemaDir, join(realRoot, 'prisma'))).toBe(true);
    expect(probe.port).toBe(3310);
    expect(probe.databaseUrl).toBe('file:./shujian.sqlite');
    expect(pathEq(probe.credentialFilePath, join(realRoot, '.local-state', 'ai-config.json'))).toBe(true);
    expect(pathEq(probe.importStorageDir, join(realRoot, 'data', 'imports'))).toBe(true);
    expect(probe.credentialFilePath).not.toContain('decoy');
  });

  it('外部注入 env 优先于 root/.env；相对显式路径按真实仓库根解析（不按 cwd）', () => {
    const probe = runProbe('source', {
      DATABASE_URL: 'file:./from-external-env.sqlite',
      PORT: '3555',
      CORS_ORIGIN: 'http://127.0.0.1:4555',
      CREDENTIAL_FILE_PATH: 'custom-cred/ai-config.json',
      IMPORT_STORAGE_DIR: 'custom-imports',
    });
    expect(probe.databaseUrl).toBe('file:./from-external-env.sqlite'); // root/.env 与诱导 .env 都不得覆盖
    expect(probe.port).toBe(3555);
    expect(probe.corsOrigin).toEqual(['http://127.0.0.1:4555']);
    expect(pathEq(probe.credentialFilePath, join(realRoot, 'custom-cred', 'ai-config.json'))).toBe(true);
    expect(pathEq(probe.importStorageDir, join(realRoot, 'custom-imports'))).toBe(true);
  });

  it('findProjectRoot：显式起点尊重该目录（诱导目录自成根）；起点之上无 package.json+prisma 时抛错', () => {
    expect(pathEq(findProjectRoot(decoyDir), decoyDir)).toBe(true); // 显式起点语义
    // fail-fast 反例必须使用「真正无根标记」的独立临时目录夹具：decoyDir 自带 package.json+prisma，
    // 它的子目录永远不算 clean（祖先就是根）。此处新建夹具，并验证其整个祖先链上确实没有
    // package.json+prisma，才允许断言 toThrow；宿主前提不满足时显式 skip，不把未执行计为覆盖。
    const rootlessDir = mkdtempSync(join(tmpdir(), 'van62-config-rootless-'));
    try {
      const dir = join(rootlessDir, 'deep', 'nested');
      mkdirSync(dir, { recursive: true });
      let hasRootAncestor = false;
      for (let current = rootlessDir; ;) {
        if (existsSync(join(current, 'package.json')) && existsSync(join(current, 'prisma', 'schema.prisma'))) { hasRootAncestor = true; break; }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
      if (hasRootAncestor) {
        console.warn(`[config-root] 跳过 fail-fast 断言：临时目录祖先链上意外存在 package.json+prisma（${rootlessDir}），宿主前提不满足，不计为覆盖`);
        return;
      }
      expect(() => findProjectRoot(dir)).toThrow();
    } finally {
      rmSync(rootlessDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
