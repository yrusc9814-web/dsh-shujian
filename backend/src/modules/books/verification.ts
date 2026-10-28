import type { ProviderSource } from './schema.js';

const allowedTypes = new Set(['full_text', 'legal_preview', 'excerpt']);
const blockedTypes = new Set(['retail_description', 'review', 'forum', 'self_media', 'search_snippet', 'ai_summary', 'pirated']);

export function verifySource(source: ProviderSource) {
  const type = source.type.toLowerCase();
  const hasEvidence = source.evidence.length > 0;
  const legal = /licensed|authorized|public_domain|official/i.test(source.licenseStatus);
  const accessible = /available|ok|accessible/i.test(source.accessStatus);
  const allowedType = allowedTypes.has(type);
  const blockedType = blockedTypes.has(type);
  const full = source.claimedCompleteness === 'full' && source.chapters.length > 0 && source.chapters.every((chapter) => chapter.availability === 'full');
  const partial = source.claimedCompleteness === 'partial' || source.chapters.some((chapter) => chapter.availability === 'partial');

  const actualFull = source.actualContent === 'full';
  const actualPartial = source.actualContent === 'partial';
  if (blockedType || !allowedType) return { grade: 'C', allowedForLearning: false, reason: 'SOURCE_TYPE_NOT_ALLOWED' } as const;
  if (!legal || !accessible || !hasEvidence) return { grade: 'C', allowedForLearning: false, reason: 'SOURCE_NOT_VERIFIED' } as const;
  if (actualFull && full) return { grade: 'A', allowedForLearning: true, reason: null } as const;
  if (actualPartial || partial) return { grade: 'B', allowedForLearning: true, reason: null } as const;
  return { grade: 'C', allowedForLearning: false, reason: 'LEGAL_CONTENT_INCOMPLETE' } as const;
}
