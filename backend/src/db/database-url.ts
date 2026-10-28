/**
 * Prisma SQLite `file:` URL 的单一解析实现（运行时 / CLI / 验收脚本共用）。
 *
 * 背景（split-brain 根因）：
 * Prisma Client 对**相对** `file:` URL 是按「generate 时 schema 所在目录」解析的，而不是按进程 cwd。
 * 一旦 client 是从别处（例如临时目录里的 schema 副本）generate 出来的，运行时就会静默连到错误的
 * sqlite 文件，而 `prisma migrate status --schema prisma/schema.prisma` 却指向正式库，两者悄悄分叉。
 *
 * 因此运行时必须在构造 PrismaClient 之前把相对 URL 显式解析成绝对 URL，
 * 解析基准与 Prisma CLI 一致：schema 所在目录（本仓库为 `<cwd>/prisma`）。
 *
 * Windows 注意：Prisma 的 SQLite 绝对 URL 必须写成 `file:C:/path/x.sqlite`；
 * `file:///C:/path/x.sqlite` 会被 sqlite 当成非法文件名（os error 161）。
 */
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { projectRoot } from '../project-root.js';

const FILE_PREFIX = 'file:';

/**
 * 本仓库 Prisma schema 目录的默认位置（与 Prisma CLI、schema-readiness helper 的约定一致）。
 * VAN-62 配置收口：基准从 process.cwd() 改为真实仓库根——任意 cwd 启动都解析到同一个库，
 * 不会误读 cwd 里的同名外项目 prisma 目录。
 */
export function defaultPrismaSchemaDir(): string {
  return join(projectRoot(), 'prisma');
}

const toForwardSlashes = (value: string) => value.replaceAll('\\', '/');

const isDrivePath = (value: string) => /^[A-Za-z]:[\\/]/.test(value);

/** 归一绝对路径的分隔符与 `.` / `..` 段，不依赖宿主平台 cwd（`C:/…` 在 POSIX 上不算绝对路径）。 */
function normalizeAbsolutePath(path: string): string {
  const forward = toForwardSlashes(path);
  const isDrive = /^[A-Za-z]:\//.test(forward);
  const root = isDrive ? forward.slice(0, 3) : '/';
  const segments: string[] = [];
  for (const segment of forward.slice(root.length).split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return root + segments.join('/');
}

/**
 * 把 `file:` URL 的 body 拆成（不带查询串的）路径形式与查询串。
 * 归一 `file:///C:/x`、`file://localhost/x` 等变体；不做相对 → 绝对解析。
 */
function splitFileUrlBody(url: string): { body: string; query: string } | null {
  const trimmed = url.trim();
  if (!trimmed.startsWith(FILE_PREFIX)) return null;
  let body = trimmed.slice(FILE_PREFIX.length);
  let query = '';
  const queryIndex = body.indexOf('?');
  if (queryIndex >= 0) {
    query = body.slice(queryIndex);
    body = body.slice(0, queryIndex);
  }
  if (body.startsWith('//localhost/')) body = body.slice('//localhost'.length); // → '/x'
  else if (body.startsWith('///')) body = body.slice(2); // → '/C:/x' 或 '/x'
  else if (body.startsWith('//')) body = body.slice(2); // file://host/x → 'host/x'
  if (/^\/[A-Za-z]:[\\/]/.test(body)) body = body.slice(1); // '/C:/x' → 'C:/x'
  return { body, query };
}

/** 内存库 / 空路径等「不按文件系统解析」的目标。 */
function isNonFilesystemTarget(body: string): boolean {
  return body === '' || body.startsWith(':memory:');
}

/**
 * 从 `file:` URL（或裸路径）取出文件系统路径；查询串已剥离，盘符前导斜杠已去掉。
 * 相对 URL 返回其相对部分（不解析基准）。空串返回 null。
 */
export function sqliteFilePathFromUrl(url: string): string | null {
  if (typeof url !== 'string') return null;
  const split = splitFileUrlBody(url);
  const body = split ? split.body : url.trim();
  return body.length > 0 ? body : null;
}

/**
 * 把 Prisma 的 `file:` URL 解析成**绝对**路径形式，杜绝跟 generate 目录走。
 *
 * - 非 `file:`（mysql/postgres 等协议）原样返回。
 * - 相对路径（`file:./workbench.sqlite`）相对 `schemaDir` 解析。
 * - 已是绝对路径（`file:C:/x`、`file:///C:/x`、`file:/var/x`）保持盘符/挂载点语义，仅规范化分隔符。
 * - 内存库与纯参数形式原样返回。
 * - 输出统一为 `file:` + 正斜杠绝对路径（Windows 下**不会**出现 `file:///`）。
 */
export function resolveSqliteDatabaseUrl(url: string, schemaDir: string = defaultPrismaSchemaDir()): string {
  if (typeof url !== 'string') return url;
  const split = splitFileUrlBody(url);
  if (!split) return url; // 非 sqlite file URL：交给 Prisma 自己处理
  const { body, query } = split;
  if (isNonFilesystemTarget(body)) return url.trim();

  const absolute = isDrivePath(body) || body.startsWith('/');
  const absolutePath = absolute
    ? normalizeAbsolutePath(body)
    : normalizeAbsolutePath(resolve(join(schemaDir, body))); // resolve 负责相对 schemaDir 与 ../
  return `${FILE_PREFIX}${absolutePath}${query}`;
}

/** 比较用规范化：正斜杠、去掉盘符前导斜杠、Windows 下大小写不敏感。 */
function normalizePathForCompare(path: string): string {
  let value = toForwardSlashes(path.trim());
  if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);
  if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function safeRealpath(path: string): string | null {
  try {
    return existsSync(path) ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

/**
 * 两个 sqlite 目标是否指向同一个文件（接受 `file:` URL 或裸路径）。
 * 两侧都存在时用 realpath 兜住软链接与 8.3 短名；否则按字面路径归一比较。
 */
export function sqlitePathsEqual(a: string, b: string): boolean {
  const pathA = sqliteFilePathFromUrl(a) ?? '';
  const pathB = sqliteFilePathFromUrl(b) ?? '';
  if (isNonFilesystemTarget(pathA) || isNonFilesystemTarget(pathB)) {
    return normalizePathForCompare(pathA) === normalizePathForCompare(pathB);
  }
  const realA = safeRealpath(pathA);
  const realB = safeRealpath(pathB);
  if (realA && realB && normalizePathForCompare(realA) === normalizePathForCompare(realB)) return true;
  return normalizePathForCompare(pathA) === normalizePathForCompare(pathB);
}
