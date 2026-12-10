#!/usr/bin/env node
/**
 * Glint 字体字形覆盖检查（零第三方依赖）。
 *
 * 手写 SFNT / cmap 解析（Format 4 + Format 12），检查仓库真实文本中用到的每个
 * Unicode 码点在 apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf 中都有实际字形
 * （glyphId > 0，指向 .notdef 不算收录）。
 *
 * 用法：
 *   node scripts/check-serif-glyphs.mjs
 *   node scripts/check-serif-glyphs.mjs --extra-text "𰻞"
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// 仓库根目录：基于脚本自身位置推导，不依赖 process.cwd()。
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FONT_PATH = path.join(REPO_ROOT, 'apps', 'mobile', 'assets', 'fonts', 'GlintSerifSC-Regular.ttf');

// 固定扫描目录（必须存在）与可选示范书目录（存在才扫）。
const FIXED_SCAN_DIRS = [
  { dir: path.join(REPO_ROOT, 'packages', 'core', 'src', 'copy'), exts: ['.ts', '.tsx', '.json'] },
  { dir: path.join(REPO_ROOT, 'apps', 'mobile', 'app'), exts: ['.ts', '.tsx', '.json'] },
  { dir: path.join(REPO_ROOT, 'apps', 'mobile', 'src'), exts: ['.ts', '.tsx', '.json'] },
];
const OPTIONAL_SCAN_DIRS = [
  { dir: path.join(REPO_ROOT, 'apps', 'mobile', 'assets', 'demo-books'), exts: ['.json', '.txt', '.md', '.ts'] },
  { dir: path.join(REPO_ROOT, 'packages', 'core', 'assets', 'demo-books'), exts: ['.json', '.txt', '.md', '.ts'] },
  { dir: path.join(REPO_ROOT, 'packages', 'core', 'src', 'demo-books'), exts: ['.json', '.txt', '.md', '.ts'] },
];
const SKIP_DIR_NAMES = new Set(['node_modules', '.expo', '__typetests__']);

const USAGE = `用法：node scripts/check-serif-glyphs.mjs [--extra-text <字符串>]...`;

/** CLI 用法错误：退出码 2。 */
function usageError(msg) {
  console.error(`[error] ${msg}`);
  console.error(USAGE);
  process.exit(2);
}

/** 运行时错误（字体/目录/文件读取失败）：退出码 1。 */
function fail(msg) {
  console.error(`[error] ${msg}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// SFNT / cmap 解析
// ---------------------------------------------------------------------------
const SFNT_VERSIONS = new Set([0x00010000, 0x4f54544f /* OTTO */, 0x74727565 /* true */]);

function readU16(buf, off) {
  if (off < 0 || off + 2 > buf.length) return null;
  return buf.readUInt16BE(off);
}

function readI16(buf, off) {
  if (off < 0 || off + 2 > buf.length) return null;
  return buf.readInt16BE(off);
}

function readU32(buf, off) {
  if (off < 0 || off + 4 > buf.length) return null;
  return buf.readUInt32BE(off);
}

/** Format 4（BMP）子表：只收录 glyphId > 0 的码点。 */
function parseFormat4(buf, subBase, codes) {
  const segCountX2 = readU16(buf, subBase + 6);
  if (segCountX2 === null) return;
  const segCount = segCountX2 / 2;
  const endCodePos = subBase + 14;
  const startCodePos = endCodePos + segCountX2 + 2; // 跳过 reservedPad
  const idDeltaPos = startCodePos + segCountX2;
  const idRangeOffsetPos = idDeltaPos + segCountX2;
  const glyphIdArrayPos = idRangeOffsetPos + segCountX2;

  for (let i = 0; i < segCount; i++) {
    const endCode = readU16(buf, endCodePos + i * 2);
    const startCode = readU16(buf, startCodePos + i * 2);
    const idDelta = readI16(buf, idDeltaPos + i * 2);
    const idRangeOffset = readU16(buf, idRangeOffsetPos + i * 2);
    if (endCode === null || startCode === null || idDelta === null || idRangeOffset === null) continue;
    if (startCode > endCode) continue;

    const rangeOffsetFieldPos = idRangeOffsetPos + i * 2;
    for (let code = startCode; code <= endCode; code++) {
      let glyphId;
      if (idRangeOffset === 0) {
        glyphId = (code + idDelta) & 0xffff;
      } else {
        const pos = rangeOffsetFieldPos + idRangeOffset + 2 * (code - startCode);
        if (pos < glyphIdArrayPos) continue;
        const g = readU16(buf, pos);
        if (g === null || g === 0) glyphId = 0;
        else glyphId = (g + idDelta) & 0xffff;
      }
      if (glyphId > 0) codes.add(code);
    }
  }
}

/** Format 12（UCS-4）子表：只收录 glyphId > 0 的码点。 */
function parseFormat12(buf, subBase, codes) {
  const nGroups = readU32(buf, subBase + 12);
  if (nGroups === null) return;
  const groupsPos = subBase + 16;
  if (nGroups > Math.floor((buf.length - groupsPos) / 12)) return; // 损坏数据，放弃该子表
  for (let i = 0; i < nGroups; i++) {
    const base = groupsPos + i * 12;
    const startChar = readU32(buf, base);
    const endChar = readU32(buf, base + 4);
    const startGlyph = readU32(buf, base + 8);
    if (startChar === null || endChar === null || startGlyph === null) continue;
    if (startChar > endChar) continue;
    for (let code = startChar; code <= endChar; code++) {
      const glyphId = startGlyph + (code - startChar);
      if (glyphId > 0) codes.add(code);
    }
  }
}

/** 解析字体 cmap，返回收录码点集合（Format 4 与 Format 12 取并集）。 */
function readCmapCodes(buf) {
  const sfntVersion = readU32(buf, 0);
  const numTables = readU16(buf, 4);
  if (sfntVersion === null || numTables === null) fail('字体文件过短，无法读取 SFNT 头部。');
  if (!SFNT_VERSIONS.has(sfntVersion)) fail(`不支持的 sfntVersion：0x${sfntVersion.toString(16)}`);

  let cmapOffset = null;
  let cmapLength = null;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > buf.length) break;
    const tag = buf.toString('latin1', rec, rec + 4);
    if (tag !== 'cmap') continue;
    cmapOffset = readU32(buf, rec + 8);
    cmapLength = readU32(buf, rec + 12);
    break;
  }
  if (cmapOffset === null || cmapLength === null) fail('字体缺少 cmap 表。');
  if (cmapOffset + cmapLength > buf.length) fail('cmap 表超出文件长度，字体可能已损坏。');

  const cmapNumTables = readU16(buf, cmapOffset + 2);
  if (cmapNumTables === null) fail('cmap 表头不完整。');

  const codes = new Set();
  const seenSubtables = new Set();
  const parsedFormats = new Set();

  for (let i = 0; i < cmapNumTables; i++) {
    const rec = cmapOffset + 4 + i * 8;
    const subtableOffset = readU32(buf, rec + 4);
    if (subtableOffset === null) continue;
    const subBase = cmapOffset + subtableOffset;
    if (subBase + 2 > buf.length) continue;
    const format = readU16(buf, subBase);
    if (format === null) continue;
    const key = `${format}@${subtableOffset}`;
    if (seenSubtables.has(key)) continue;
    seenSubtables.add(key);
    if (format === 4) {
      parseFormat4(buf, subBase, codes);
      parsedFormats.add(4);
    } else if (format === 12) {
      parseFormat12(buf, subBase, codes);
      parsedFormats.add(12);
    }
  }

  if (parsedFormats.size === 0) fail('cmap 中没有受支持的 Format 4 / Format 12 子表。');
  return codes;
}

// ---------------------------------------------------------------------------
// 文件扫描
// ---------------------------------------------------------------------------
function collectTextFiles(dir, exts, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    fail(`无法读取目录 ${path.relative(REPO_ROOT, dir)}：${err.message}`);
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      collectTextFiles(full, exts, out);
    } else if (entry.isFile() && exts.includes(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
}

function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`无法以 UTF-8 读取 ${path.relative(REPO_ROOT, file)}：${err.message}`);
  }
}

function isSkippedCodePoint(cp) {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return true;
  if (cp >= 0xe000 && cp <= 0xf8ff) return true;
  if (cp >= 0xf0000 && cp <= 0x10fffd) return true;
  return false;
}

function formatCodePoint(cp) {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const extraTexts = [];
const unknownArgs = [];

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--extra-text') {
    if (i + 1 >= argv.length) {
      usageError('--extra-text 需要一个字符串参数。');
    }
    extraTexts.push(argv[++i]);
  } else if (arg.startsWith('--extra-text=')) {
    extraTexts.push(arg.slice('--extra-text='.length));
  } else if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else {
    unknownArgs.push(arg);
  }
}

if (unknownArgs.length > 0) {
  console.error(`[error] 未知参数：${unknownArgs.join(' ')}`);
  console.error(USAGE);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
let fontBuf;
try {
  fontBuf = fs.readFileSync(FONT_PATH);
} catch (err) {
  fail(`无法读取字体 ${path.relative(REPO_ROOT, FONT_PATH)}：${err.message}`);
}
const fontCodes = readCmapCodes(fontBuf);

// 1) 固定目录必须存在。
for (const { dir } of FIXED_SCAN_DIRS) {
  if (!fs.existsSync(dir)) fail(`必需扫描目录不存在：${path.relative(REPO_ROOT, dir)}`);
}

const files = [];
for (const { dir, exts } of FIXED_SCAN_DIRS) collectTextFiles(dir, exts, files);
for (const { dir, exts } of OPTIONAL_SCAN_DIRS) {
  if (fs.existsSync(dir)) collectTextFiles(dir, exts, files);
}

const missing = new Map(); // cp -> { rel, line, col, ch, count }
let totalChars = 0;

function checkContent(content, relPath) {
  let line = 1;
  let col = 0;
  for (const ch of content) {
    const cp = ch.codePointAt(0);
    totalChars++;
    if (cp === 0x0a) {
      line++;
      col = 0;
      continue;
    }
    if (cp === 0x0d) continue; // CR 不占列，避免 CRLF 文件列号偏移。
    col++;
    if (isSkippedCodePoint(cp)) continue;
    if (fontCodes.has(cp)) continue;
    const existing = missing.get(cp);
    if (existing) {
      existing.count++;
    } else {
      missing.set(cp, { rel: relPath, line, col, ch, count: 1 });
    }
  }
}

for (const file of files) {
  checkContent(readTextFile(file), path.relative(REPO_ROOT, file).split(path.sep).join('/'));
}

for (const text of extraTexts) {
  checkContent(text, '<--extra-text>');
}

if (missing.size > 0) {
  const sorted = [...missing.entries()].sort((a, b) => a[0] - b[0]);
  let occurrences = 0;
  for (const [cp, info] of sorted) {
    occurrences += info.count;
    const where = info.rel === '<--extra-text>' ? info.rel : `${info.rel}:${info.line}:${info.col}`;
    const shown = info.ch === '\n' ? '\\n' : info.ch;
    console.log(`[缺字] ${where} '${shown}' ${formatCodePoint(cp)}`);
  }
  console.log(`\n共 ${sorted.length} 个缺失码点 / ${occurrences} 处出现；字体 ${path.relative(REPO_ROOT, FONT_PATH)} 未覆盖上述字符。`);
  process.exit(1);
}

console.log(
  `[ok] 字体 cmap 收录 ${fontCodes.size} 个码点；扫描 ${files.length} 个文件、${totalChars} 个字符；缺失 0`,
);
process.exit(0);
