#!/usr/bin/env node
/**
 * Glint 架构红线静态守卫（零第三方依赖）。
 *
 * 检查内容：
 * A. apps/mobile/package.json 依赖字段红线：
 *    - 禁止 expo-blur / expo-linear-gradient；
 *    - expo 主版本必须为 57；
 *    - react-native-gesture-handler 主版本必须为 2；
 *    - @gorhom/bottom-sheet 主版本必须为 5。
 * B. 共享 scoring 防双写：
 *    - packages/core/src/scoring/index.ts 必须存在；
 *    - apps/mobile 与 apps/cloud 源码目录不得出现文件名含 scoring 的
 *      .ts/.tsx/.js/.jsx/.mjs 文件；
 *    - 不得重复定义积分规则标识符（import 引用 @glint/core 不算违规）。
 * D. 中文衬线字体子集：
 *    - apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf 必须存在；
 *    - 字节数必须落在 1,000,000–4,500,000 之间。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 仓库根目录：基于脚本自身位置推导，不依赖 process.cwd()。
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const violations = [];
const okLines = [];

function reportOk(msg) {
  okLines.push(`[ok] ${msg}`);
}

function reportViolation(msg) {
  violations.push(`[arch] 违规: ${msg}`);
}

/** 提取版本号首个数字段作为主版本，如 "~57.0.34" -> 57；无法提取返回 null。 */
function extractMajor(version) {
  const m = /\d+/.exec(String(version));
  return m ? Number(m[0]) : null;
}

// ---------------------------------------------------------------------------
// A. apps/mobile/package.json 依赖红线
// ---------------------------------------------------------------------------
const MOBILE_PKG_PATH = path.join(REPO_ROOT, 'apps', 'mobile', 'package.json');
const FORBIDDEN_DEPS = ['expo-blur', 'expo-linear-gradient', '@expo-google-fonts/noto-serif-sc'];
const FORBIDDEN_DEP_REASONS = {
  'expo-blur': '该依赖被架构红线禁止，请改用其他实现方式。',
  'expo-linear-gradient': '该依赖被架构红线禁止，请改用其他实现方式。',
  '@expo-google-fonts/noto-serif-sc':
    '该包携带 14.8MB 全量 TTF，会把整个字体打进 APK；请使用 apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf 构建期子集。',
};
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const VERSION_RULES = [
  { name: 'expo', expectedMajor: 57 },
  { name: 'react-native-gesture-handler', expectedMajor: 2 },
  { name: '@gorhom/bottom-sheet', expectedMajor: 5 },
];

let mobilePkg;
try {
  const raw = fs.readFileSync(MOBILE_PKG_PATH, 'utf8');
  mobilePkg = JSON.parse(raw);
} catch (err) {
  reportViolation(`无法读取或解析 ${MOBILE_PKG_PATH}：${err.message}`);
  mobilePkg = null;
}

if (mobilePkg) {
  let checkedFieldCount = 0;
  for (const field of DEP_FIELDS) {
    const deps = mobilePkg[field] ?? {};
    checkedFieldCount++;
    for (const depName of FORBIDDEN_DEPS) {
      if (Object.hasOwn(deps, depName)) {
        reportViolation(`apps/mobile/package.json 的 ${field} 中出现禁止依赖 "${depName}"（版本 "${deps[depName]}"）。${FORBIDDEN_DEP_REASONS[depName]}`);
      }
    }
    for (const rule of VERSION_RULES) {
      const declared = deps[rule.name];
      if (declared === undefined) continue;
      const major = extractMajor(declared);
      if (major !== rule.expectedMajor) {
        reportViolation(`apps/mobile/package.json 的 ${field} 中 "${rule.name}" 版本为 "${declared}"，主版本必须为 ${rule.expectedMajor}。`);
      }
    }
  }
  reportOk(`apps/mobile/package.json: checked ${checkedFieldCount} dependency field(s)`);
}

// ---------------------------------------------------------------------------
// B. 共享 scoring 防双写
// ---------------------------------------------------------------------------
const SCORING_INDEX = path.join(REPO_ROOT, 'packages', 'core', 'src', 'scoring', 'index.ts');
if (fs.existsSync(SCORING_INDEX)) {
  reportOk('packages/core/src/scoring/index.ts 存在（共享 scoring 唯一真源）');
} else {
  reportViolation('缺少 packages/core/src/scoring/index.ts：共享积分规则必须落在 packages/core/src/scoring 下。');
}

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs']);
const EXCLUDED_DIRS = new Set(['node_modules', 'android', 'ios', '.expo', 'dist', 'build', '.wrangler']);

// 各 workspace 的源码目录（不存在则跳过，不视为违规）。
// 直接扫整个 workspace，未来新增 components/ 等目录也能被覆盖；
// node_modules / android / ios / .expo / dist / build / .wrangler 已在 EXCLUDED_DIRS 中排除。
const SOURCE_ROOTS = [
  path.join(REPO_ROOT, 'apps', 'mobile'),
  path.join(REPO_ROOT, 'apps', 'cloud'),
];

const FORBIDDEN_NAMES = [
  'DAILY_SCORE_CAPS',
  'SCORE_RULES',
  'clampScoringDate',
  'computeSprintScore',
  'computeDailyScore',
  'reviewIntervalForStage',
  'isWeekFrozen',
];
const NAME_PATTERNS = FORBIDDEN_NAMES.map(
  (name) => ({ name, re: new RegExp(`(?:const|let|var|function|class|interface|type)\\s+${name}\\b`) }),
);

/** 递归收集目录下所有源码文件（跳过排除目录）。 */
function collectSourceFiles(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    reportViolation(`无法读取目录 ${dir}：${err.message}`);
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      collectSourceFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
}

// 1) 文件名含 scoring 的源码文件即违规。
const scoringFileHits = [];
for (const root of SOURCE_ROOTS) {
  if (!fs.existsSync(root)) continue;
  const files = [];
  collectSourceFiles(root, files);
  reportOk(`scanned source dir: ${path.relative(REPO_ROOT, root)} (${files.length} source file(s))`);
  for (const f of files) {
    if (/scoring/i.test(path.basename(f))) {
      scoringFileHits.push(f);
    }
  }
}
for (const f of scoringFileHits) {
  reportViolation(`文件名包含 "scoring" 的源码文件不允许出现在应用侧：${path.relative(REPO_ROOT, f)}。积分规则必须放在 packages/core/src/scoring 下。`);
}

// 2) 内容级防双写：应用侧源码不得定义受保护的积分标识符。
//    判定规则：逐行检查，行 trim 后以 'import ' 开头或以 '} from' 开头视为导入语句/续行而跳过；
//    否则匹配 /(?:const|let|var|function|class|interface|type)\s+NAME\b/ 即视为定义违规。
function findDefinitionViolations(file) {
  const rel = path.relative(REPO_ROOT, file);
  // packages/core/src/scoring 下的定义本身就是真源，不检查。
  if (rel.startsWith(`packages${path.sep}core${path.sep}src${path.sep}scoring`)) return [];

  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (err) {
    reportViolation(`无法读取文件 ${rel}：${err.message}`);
    return [];
  }

  const hits = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('import ') || trimmed.startsWith('} from')) continue;
    for (const { name, re } of NAME_PATTERNS) {
      if (re.test(trimmed)) {
        hits.push({ name, line: i + 1, text: trimmed });
      }
    }
  }
  return hits.map(
    (h) => `${rel}:${h.line} 重复定义了积分规则标识符 "${h.name}"（行内容：${h.text}）。请通过 import 从 @glint/core 引用。`,
  );
}

const allSourceFiles = [];
for (const root of SOURCE_ROOTS) {
  if (!fs.existsSync(root)) continue;
  collectSourceFiles(root, allSourceFiles);
}
const defViolations = [];
for (const f of allSourceFiles) {
  defViolations.push(...findDefinitionViolations(f));
}
for (const v of defViolations) {
  reportViolation(v);
}

// ---------------------------------------------------------------------------
// D. 中文衬线字体子集（构建期产物）
// ---------------------------------------------------------------------------
const SERIF_FONT_PATH = path.join(REPO_ROOT, 'apps', 'mobile', 'assets', 'fonts', 'GlintSerifSC-Regular.ttf');
const SERIF_FONT_MIN_BYTES = 1_000_000;
const SERIF_FONT_MAX_BYTES = 4_500_000;

try {
  const stat = fs.statSync(SERIF_FONT_PATH);
  if (stat.size <= SERIF_FONT_MIN_BYTES || stat.size >= SERIF_FONT_MAX_BYTES) {
    reportViolation(
      `apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf 大小为 ${stat.size.toLocaleString('en-US')} 字节，必须落在 ${SERIF_FONT_MIN_BYTES.toLocaleString('en-US')}–${SERIF_FONT_MAX_BYTES.toLocaleString('en-US')} 字节（不含边界）之间；请重跑 python scripts/build-serif-subset.py。`,
    );
  } else {
    reportOk(`apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf 存在，大小 ${stat.size} 字节`);
  }
} catch (err) {
  reportViolation(
    `缺少 apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf（或无法读取：${err.message}）；请运行 python scripts/build-serif-subset.py 生成子集。`,
  );
}

// ---------------------------------------------------------------------------
// E. 输出与退出码
// ---------------------------------------------------------------------------
for (const line of okLines) console.log(line);

if (violations.length === 0) {
  console.log(`checked 2 workspace(s), ${allSourceFiles.length} source file(s)`);
  console.log('[ok] 架构红线检查全部通过');
  process.exit(0);
} else {
  for (const line of violations) console.log(line);
  console.log(`\n共发现 ${violations.length} 条架构红线违规，检查未通过。`);
  process.exit(1);
}
