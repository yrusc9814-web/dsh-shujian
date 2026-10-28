import { config as loadDotenv } from 'dotenv';
import { join, resolve } from 'node:path';
import { importLimitsFromEnv } from './modules/book-import/options.js';
import { projectRoot } from './project-root.js';

const root = projectRoot();

// VAN-62 配置收口：显式从「真实仓库根」加载 .env（与进程 cwd 无关，源码/dist 一致）。
// override:false 保证外部注入的环境变量优先于 .env 文件（测试/验收用外部 env 覆写）；
// quiet 关闭 dotenv 的加载横幅，避免污染以 stdout 解析 JSON 的探针脚本。
loadDotenv({ path: join(root, '.env'), override: false, quiet: true });

const required = (value: string | undefined, fallback: string) => value?.trim() || fallback;
const allowedOrigins = (value: string | undefined, fallback: string) => {
  const origins = required(value, fallback).split(',').map((origin) => origin.trim()).filter(Boolean);
  if (!origins.length || origins.some((origin) => origin === '*')) throw new Error('CORS_ORIGIN 必须配置为明确的网页来源，不能使用 *');
  return origins;
};
const positiveInteger = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};
/** 目录/文件类默认值一律以仓库根为基准解析：任意 cwd 启动语义一致；显式 env（含相对路径）也同样相对根。 */
const rootPath = (value: string | undefined, fallback: string) => resolve(root, value?.trim() || fallback);
const importLimits = importLimitsFromEnv(process.env);

export const config = {
  nodeEnv: required(process.env.NODE_ENV, 'development'),
  host: required(process.env.HOST, '127.0.0.1'),
  // VAN-62 收口：隔离工作台默认端口 3310、CORS 网页来源 127.0.0.1:4274（不占用源工作台 3000/4174）。
  port: Number(process.env.PORT || 3310),
  // 原始 env 字符串：相对 file URL 由 backend/src/db/database-url.ts 在构造 PrismaClient 时
  // 解析成绝对路径（基准 = 仓库根 prisma 目录，见 defaultPrismaSchemaDir），这里不做解析以免改变 config 的既有语义。
  databaseUrl: required(process.env.DATABASE_URL, 'file:./shujian.sqlite'),
  corsOrigin: allowedOrigins(process.env.CORS_ORIGIN, 'http://127.0.0.1:4274'),
  logLevel: required(process.env.LOG_LEVEL, 'info'),
  // 默认落在仓库内 .local-state/：绝不回落到 %APPDATA%\SheepWorkbench（源工作台凭据位置）。
  credentialFilePath: rootPath(process.env.CREDENTIAL_FILE_PATH, join('.local-state', 'ai-config.json')),
  importStorageDir: rootPath(process.env.IMPORT_STORAGE_DIR, join('data', 'imports')),
  importMaxFiles: importLimits.maxFiles,
  importMaxTxtBytes: importLimits.maxTxtBytes,
  importMaxEpubBytes: importLimits.maxEpubBytes,
  importMaxEpubEntries: importLimits.maxEpubEntries,
  importMaxEpubEntryBytes: importLimits.maxEpubEntryBytes,
  importMaxEpubUncompressedBytes: importLimits.maxEpubUncompressedBytes,
  importMaxEpubCompressionRatio: importLimits.maxEpubCompressionRatio,
  importMaxCoverBytes: importLimits.maxCoverBytes,
  importMaxBookCharacters: positiveInteger(process.env.IMPORT_MAX_BOOK_CHARACTERS, 5_000_000),
  importMaxChapterCharacters: positiveInteger(process.env.IMPORT_MAX_CHAPTER_CHARACTERS, 500_000),
  importWorkerHeartbeatMs: positiveInteger(process.env.IMPORT_WORKER_HEARTBEAT_MS, 15_000),
  importClaimTtlMs: importLimits.claimTtlMs,
  aiConnectTimeoutMs: positiveInteger(process.env.AI_CONNECT_TIMEOUT_MS, 10_000),
  aiIdleTimeoutMs: positiveInteger(process.env.AI_IDLE_TIMEOUT_MS, 30_000),
  aiTotalTimeoutMs: positiveInteger(process.env.AI_TOTAL_TIMEOUT_MS, 60_000),
};
