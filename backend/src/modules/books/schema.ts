import { z } from 'zod';

export const discoverSchema = z.object({
  direction: z.string().trim().min(1).max(120),
  userName: z.string().trim().min(1).max(80).optional(),
  language: z.string().trim().min(2).max(16).default('zh-CN'),
  limit: z.number().int().min(1).max(20).default(10),
});

export const resolveSchema = z.object({
  title: z.string().trim().min(1).max(200),
  author: z.string().trim().min(1).max(160).optional(),
  isbn: z.string().trim().min(10).max(20).optional(),
  editionId: z.string().uuid().optional(),
  userName: z.string().trim().min(1).max(80).optional(),
});

export const providerBookSchema = z.object({
  title: z.string().trim().min(1).max(200),
  authors: z.array(z.string().trim().min(1).max(160)).max(20).default([]),
  language: z.string().trim().min(2).max(16).default('zh-CN'),
  external: z.object({ provider: z.string().trim().min(1).max(80), workId: z.string().trim().max(200).nullable().default(null), volumeId: z.string().trim().max(200).nullable().default(null) }).nullable().default(null),
  editions: z.array(z.object({
    provider: z.string().trim().min(1).max(80).nullable().default(null),
    providerEditionId: z.string().trim().max(200).nullable().default(null),
    isbn: z.string().trim().max(20).nullable().default(null),
    language: z.string().trim().min(2).max(16).default('zh-CN'),
    publisher: z.string().trim().max(160).nullable().default(null),
    publicationYear: z.number().int().min(0).max(3000).nullable().default(null),
    format: z.string().trim().max(40).nullable().default(null),
    metadata: z.record(z.string(), z.unknown()).default({}),
    sources: z.array(z.object({
      type: z.string().trim().min(1).max(40),
      url: z.string().url().max(2000),
      provider: z.string().trim().min(1).max(80),
      licenseStatus: z.string().trim().min(1).max(80),
      accessStatus: z.string().trim().min(1).max(80),
      claimedCompleteness: z.enum(['full', 'partial', 'none']).default('none'),
      actualContent: z.enum(['full', 'partial', 'none']).default('none'),
      chapters: z.array(z.object({ number: z.number().int().min(1), title: z.string().trim().min(1).max(200), locator: z.string().max(500).nullable().default(null), availability: z.enum(['full', 'partial', 'none', 'unknown']).default('unknown') })).default([]),
      evidence: z.array(z.object({ kind: z.string().trim().min(1).max(40), locator: z.string().max(500).nullable().default(null), contentHash: z.string().max(128).nullable().default(null), provenance: z.string().trim().min(1).max(500) })).default([]),
      metadata: z.record(z.string(), z.unknown()).default({}),
    })).default([]),
  })).default([]),
});

export const buildEvidenceSchema = z.object({
  sourceId: z.string().uuid(),
  fetchedAt: z.coerce.date(),
  provenance: z.string().trim().min(1).max(500),
  chapters: z.array(z.object({
    chapterId: z.string().uuid(),
    paragraphs: z.array(z.object({
      sequence: z.number().int().min(1),
      locator: z.string().trim().min(1).max(500).nullable().optional(),
      content: z.string().min(1).max(200_000),
    })).min(1),
  })).min(1),
}).superRefine((value, context) => {
  const chapterIds = new Set<string>();
  for (const chapter of value.chapters) {
    if (chapterIds.has(chapter.chapterId)) context.addIssue({ code: 'custom', message: '章节不能重复', path: ['chapters'] });
    chapterIds.add(chapter.chapterId);
    const sequences = [...chapter.paragraphs.map((paragraph) => paragraph.sequence)].sort((a, b) => a - b);
    if (sequences.some((sequence, index) => sequence !== index + 1)) context.addIssue({ code: 'custom', message: '段落序号必须从 1 连续编号', path: ['chapters'] });
  }
});

export const evidenceQuerySchema = z.object({
  editionId: z.string().uuid().optional(),
  sourceId: z.string().uuid().optional(),
  chapterId: z.string().uuid().optional(),
  includeRetired: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export type DiscoverInput = z.infer<typeof discoverSchema>;
export type ResolveInput = z.infer<typeof resolveSchema>;
export type ProviderBook = z.infer<typeof providerBookSchema>;
export type ProviderSource = ProviderBook['editions'][number]['sources'][number];
export type BuildEvidenceInput = z.infer<typeof buildEvidenceSchema>;

export interface BookProvider {
  discover(input: DiscoverInput): Promise<ProviderBook[]>;
  resolve(input: ResolveInput): Promise<ProviderBook[]>;
}
