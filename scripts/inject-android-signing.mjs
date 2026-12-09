#!/usr/bin/env node
/**
 * Glint M0-4 cloud-only signing injector.
 *
 * Usage:
 *   node scripts/inject-android-signing.mjs --gradle-file <path-to-build.gradle>
 *
 * Reads signing material from env (never printed):
 *   ANDROID_KEYSTORE_FILE, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD
 *
 * Responsibilities:
 *  1. Anchor-validated injection of a `release` signingConfig into android/build.gradle.
 *  2. Flip release buildType from signingConfigs.debug -> signingConfigs.release.
 *  3. Append a `printGlintSdkVersions` diagnostics Gradle task (idempotent).
 *
 * This file is committed; the changes it makes to app/build.gradle are cloud-only
 * build artifacts produced by CI (post `expo prebuild`) and are never committed.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isAbsolute } from 'node:path';

function fail(msg) {
  console.error(`[inject-android-signing] ERROR: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { gradleFile: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--gradle-file') {
      args.gradleFile = argv[i + 1];
      i++;
    }
  }
  return args;
}

// ---- args ----
const { gradleFile } = parseArgs(process.argv.slice(2));
if (!gradleFile) {
  fail('missing required argument --gradle-file <path>');
}
const gradlePath = isAbsolute(gradleFile) ? gradleFile : resolve(gradleFile);

// ---- env ----
const envKeys = [
  'ANDROID_KEYSTORE_FILE',
  'ANDROID_KEYSTORE_PASSWORD',
  'ANDROID_KEY_ALIAS',
  'ANDROID_KEY_PASSWORD',
];
const missing = envKeys.filter((k) => !process.env[k] || process.env[k].length === 0);
if (missing.length > 0) {
  fail(`missing required environment variable(s): ${missing.join(', ')}`);
}
const keystoreFile = process.env.ANDROID_KEYSTORE_FILE;
const keystorePassword = process.env.ANDROID_KEYSTORE_PASSWORD;
const keyAlias = process.env.ANDROID_KEY_ALIAS;
const keyPassword = process.env.ANDROID_KEY_PASSWORD;

// ---- read ----
let content;
try {
  content = readFileSync(gradlePath, 'utf8');
} catch (e) {
  fail(`cannot read gradle file: ${gradlePath} (${e.code || e.message})`);
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

const ANCHOR_SIGNING_CONFIGS = 'signingConfigs {';
const ANCHOR_DEBUG_BLOCK = 'debug {';
const ANCHOR_RELEASE_SIGNING_DEBUG = 'signingConfig signingConfigs.debug';
const ANCHOR_BUILD_TYPES = 'buildTypes {';
const ANCHOR_RELEASE_BLOCK = 'release {';

// ---- anchor validation (must each match exactly once) ----
const nSigningConfigs = countOccurrences(content, ANCHOR_SIGNING_CONFIGS);
if (nSigningConfigs !== 1) {
  fail(`anchor "${ANCHOR_SIGNING_CONFIGS}" matched ${nSigningConfigs} times, expected exactly 1`);
}
const nBuildTypes = countOccurrences(content, ANCHOR_BUILD_TYPES);
if (nBuildTypes !== 1) {
  fail(`anchor "${ANCHOR_BUILD_TYPES}" matched ${nBuildTypes} times, expected exactly 1`);
}

// The `signingConfig signingConfigs.debug` anchor is only valid inside the
// release buildType (the debug buildType legitimately contains the same line),
// so scope the count to the release { ... } block inside buildTypes.
function extractBlock(text, header, fromIndex = 0) {
  const headerIdx = text.indexOf(header, fromIndex);
  if (headerIdx === -1) return null;
  const open = text.indexOf('{', headerIdx);
  if (open === -1) return null;
  const close = findMatchingBrace(text, open);
  if (close === -1) return null;
  return { start: headerIdx, open, close, body: text.slice(open, close + 1) };
}

const releaseBuildType = extractBlock(content, ANCHOR_RELEASE_BLOCK, content.indexOf(ANCHOR_BUILD_TYPES));
if (!releaseBuildType) {
  fail('release { block not found under buildTypes');
}
const alreadyInjected = countOccurrences(content, 'signingConfigs.release') > 0;
const nReleaseSigningDebug = countOccurrences(releaseBuildType.body, ANCHOR_RELEASE_SIGNING_DEBUG);
if (alreadyInjected) {
  if (nReleaseSigningDebug !== 0) {
    fail('signingConfigs.release exists but release buildType still points to signingConfigs.debug');
  }
} else if (nReleaseSigningDebug !== 1) {
  fail(
    `anchor "${ANCHOR_RELEASE_SIGNING_DEBUG}" matched ${nReleaseSigningDebug} times inside buildTypes.release, expected exactly 1`,
  );
}

// ---- helpers to extract blocks by brace matching ----
function findBlockStart(text, startIndex) {
  // returns index of the opening '{' at/after startIndex, or -1
  return text.indexOf('{', startIndex);
}
function findMatchingBrace(text, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < text.length; i++) {
    const c = text[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// ---- build the release signingConfig block ----
const escapeGroovy = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const keystoreFileGroovy = escapeGroovy(keystoreFile);
const releaseConfigBlock = [
  '        release {',
  `            storeFile file('${keystoreFileGroovy}')`,
  `            storePassword '${escapeGroovy(keystorePassword)}'`,
  `            keyAlias '${escapeGroovy(keyAlias)}'`,
  `            keyPassword '${escapeGroovy(keyPassword)}'`,
  '        }',
].join('\n');

const DIAGNOSTICS_MARKER = 'printGlintSdkVersions';
// Read rootProject.ext (populated by ExpoRootProjectPlugin from the expoLibs
// version catalog, which honours android.minSdkVersion / android.compileSdkVersion
// / android.targetSdkVersion in gradle.properties). AGP 8.12 returns plain
// Integers/Strings from the android { } DSL instead of legacy objects, so DSL
// reflection is unreliable; ext is the authoritative, already-resolved value.
const DIAGNOSTICS_BLOCK = `
// --- Glint M0-4 cloud-only diagnostics (injected, never committed) ---
tasks.register("${DIAGNOSTICS_MARKER}") {
  doLast {
    def readExt = { String key ->
      rootProject.ext.has(key) ? rootProject.ext.get(key) : "MISSING"
    }
    println "GLINT_SDK minSdk=" + readExt("minSdkVersion")
    println "GLINT_SDK compileSdk=" + readExt("compileSdkVersion")
    println "GLINT_SDK targetSdk=" + readExt("targetSdkVersion")
    println "GLINT_SDK ndk=" + readExt("ndkVersion")
    println "GLINT_SDK buildTools=" + readExt("buildToolsVersion")
    println "GLINT_SDK reactNativeArchitectures=" + (project.findProperty("reactNativeArchitectures") ?: "unknown")
    println "GLINT_SDK androidMinSdkProp=" + (project.findProperty("android.minSdkVersion") ?: "unset")
  }
}
`;

let next = content;

// ---- 1. inject release signingConfig (after debug block, before closing brace) ----
if (alreadyInjected) {
  // verify existing values match current env
  if (!next.includes(`storeFile file('${keystoreFileGroovy}')`)) {
    fail('signingConfigs.release already present but storeFile does not match ANDROID_KEYSTORE_FILE');
  }
  if (!next.includes(`storePassword '${escapeGroovy(keystorePassword)}'`)) {
    fail('signingConfigs.release already present but storePassword does not match env');
  }
  if (!next.includes(`keyAlias '${escapeGroovy(keyAlias)}'`)) {
    fail('signingConfigs.release already present but keyAlias does not match ANDROID_KEY_ALIAS');
  }
  if (!next.includes(`keyPassword '${escapeGroovy(keyPassword)}'`)) {
    fail('signingConfigs.release already present but keyPassword does not match env');
  }
  console.error('[inject-android-signing] signingConfigs.release already present and consistent with env');
} else {
  const scOpen = next.indexOf(ANCHOR_SIGNING_CONFIGS);
  const scBrace = findBlockStart(next, scOpen);
  const scClose = findMatchingBrace(next, scBrace);
  if (scClose === -1) {
    fail('could not find closing brace of signingConfigs block');
  }
  // locate the debug { ... } block inside signingConfigs
  const dbgIdx = next.indexOf(ANCHOR_DEBUG_BLOCK, scBrace);
  if (dbgIdx === -1 || dbgIdx > scClose) {
    fail('debug { block not found inside signingConfigs');
  }
  const dbgBrace = findBlockStart(next, dbgIdx);
  const dbgClose = findMatchingBrace(next, dbgBrace);
  if (dbgClose === -1 || dbgClose > scClose) {
    fail('could not resolve debug { } block boundaries inside signingConfigs');
  }
  // insert release block after the debug block's closing brace
  const insertAt = dbgClose + 1;
  // keep newline handling simple: insert "\n" + block before the existing newline following dbgClose
  next = next.slice(0, insertAt) + '\n' + releaseConfigBlock + next.slice(insertAt);
}

// ---- 2. flip release buildType signingConfig (scoped to the release block) ----
if (!alreadyInjected) {
  const releaseStart = next.indexOf(ANCHOR_RELEASE_BLOCK, next.indexOf(ANCHOR_BUILD_TYPES));
  const relOpen = next.indexOf('{', releaseStart);
  const relClose = findMatchingBrace(next, relOpen);
  if (relOpen === -1 || relClose === -1) {
    fail('could not resolve release buildType boundaries after injection');
  }
  const before = next.slice(0, relOpen);
  const body = next.slice(relOpen, relClose + 1);
  const after = next.slice(relClose + 1);
  if (countOccurrences(body, ANCHOR_RELEASE_SIGNING_DEBUG) !== 1) {
    fail('release buildType does not contain exactly one "signingConfig signingConfigs.debug" to replace');
  }
  next = before + body.replace(ANCHOR_RELEASE_SIGNING_DEBUG, 'signingConfig signingConfigs.release') + after;
}

// ---- 3. append diagnostics task if absent ----
if (!next.includes(DIAGNOSTICS_MARKER)) {
  next = next.replace(/\s*$/, '\n') + DIAGNOSTICS_BLOCK;
}

// ---- 4. final assertions ----
if (!next.includes('signingConfigs.release')) {
  fail('final assertion failed: signingConfigs.release missing after injection');
}
{
  const releaseStart = next.indexOf(ANCHOR_RELEASE_BLOCK, next.indexOf(ANCHOR_BUILD_TYPES));
  const relOpen = next.indexOf('{', releaseStart);
  const relClose = findMatchingBrace(next, relOpen);
  const relBody = next.slice(relOpen, relClose + 1);
  if (countOccurrences(relBody, ANCHOR_RELEASE_SIGNING_DEBUG) !== 0) {
    fail('final assertion failed: release buildType still points to signingConfigs.debug');
  }
  if (countOccurrences(relBody, 'signingConfig signingConfigs.release') !== 1) {
    fail('final assertion failed: release buildType does not point to signingConfigs.release exactly once');
  }
}
if (!next.includes(DIAGNOSTICS_MARKER)) {
  fail('final assertion failed: diagnostics task missing');
}

// ---- write ----
writeFileSync(gradlePath, next, 'utf8');
console.log(`Injected release signing config into ${gradlePath}`);
