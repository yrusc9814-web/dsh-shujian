/**
 * Import limits with no dotenv, path, or process side effects.
 * Standalone config loads the environment first and then calls these helpers.
 * The plugin supplies the same defaults without locating the repository root.
 */

export type ImportLimits = {
  maxFiles: number;
  maxTxtBytes: number;
  maxEpubBytes: number;
  maxEpubEntries: number;
  maxEpubEntryBytes: number;
  maxEpubUncompressedBytes: number;
  maxEpubCompressionRatio: number;
  maxCoverBytes: number;
  claimTtlMs: number;
};

const MIB = 1024 * 1024;

/** Values that already take effect. Unused character caps stay unused. */
export const defaultImportLimits: ImportLimits = {
  maxFiles: 20,
  maxTxtBytes: 50 * MIB,
  maxEpubBytes: 50 * MIB,
  maxEpubEntries: 5000,
  maxEpubEntryBytes: 20 * MIB,
  maxEpubUncompressedBytes: 100 * MIB,
  maxEpubCompressionRatio: 100,
  maxCoverBytes: 5 * MIB,
  claimTtlMs: 120_000,
};

export function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Read the import limits that are already wired. Missing or invalid values keep the defaults. */
export function importLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): ImportLimits {
  return {
    maxFiles: positiveInteger(env.IMPORT_MAX_FILES, defaultImportLimits.maxFiles),
    maxTxtBytes: positiveInteger(env.IMPORT_MAX_TXT_BYTES, defaultImportLimits.maxTxtBytes),
    maxEpubBytes: positiveInteger(env.IMPORT_MAX_EPUB_BYTES, defaultImportLimits.maxEpubBytes),
    maxEpubEntries: positiveInteger(env.IMPORT_MAX_EPUB_ENTRIES, defaultImportLimits.maxEpubEntries),
    maxEpubEntryBytes: positiveInteger(env.IMPORT_MAX_EPUB_ENTRY_BYTES, defaultImportLimits.maxEpubEntryBytes),
    maxEpubUncompressedBytes: positiveInteger(env.IMPORT_MAX_EPUB_UNCOMPRESSED_BYTES, defaultImportLimits.maxEpubUncompressedBytes),
    maxEpubCompressionRatio: positiveInteger(env.IMPORT_MAX_EPUB_COMPRESSION_RATIO, defaultImportLimits.maxEpubCompressionRatio),
    maxCoverBytes: positiveInteger(env.IMPORT_MAX_COVER_BYTES, defaultImportLimits.maxCoverBytes),
    claimTtlMs: positiveInteger(env.IMPORT_CLAIM_TTL_MS, defaultImportLimits.claimTtlMs),
  };
}
