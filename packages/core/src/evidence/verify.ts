/**
 * 证据引文逐字校验器（VAN-229）。
 *
 * 在归一化后的候选原文中做 substring 命中判定，并返回可审计的定位信息
 * （命中下标与实际匹配片段），供 UI 展示与对齐器使用。
 *
 * 平台无关：无 Node 专属 API。
 */
import { normalizeForEvidence } from './normalize';

/** 校验结论：命中 / 引文为空 / 未命中。 */
export type EvidenceQuoteReason = 'matched' | 'empty_quote' | 'not_found';

/** 单条引文的校验结果。 */
export interface EvidenceQuoteVerification {
  readonly verified: boolean;
  readonly normalizedQuote: string;
  readonly normalizedText: string;
  /** 归一化文本中的起始下标，未命中为 -1 */
  readonly matchIndex: number;
  /** 命中时为归一化文本中的实际匹配片段，否则 null */
  readonly matchedText: string | null;
  readonly reason: EvidenceQuoteReason;
}

/**
 * 校验 `quote` 是否逐字出现在 `candidateText` 中（两侧先归一化）。
 *
 * 关键红线：归一化后引文为空时必须返回 `verified: false` 且
 * `reason: 'empty_quote'`，绝不能用 `includes('')` 把空引文当成命中。
 */
export function verifyEvidenceQuote(
  quote: string,
  candidateText: string,
): EvidenceQuoteVerification {
  const normalizedQuote = normalizeForEvidence(quote);
  const normalizedText = normalizeForEvidence(candidateText);

  if (normalizedQuote.length === 0) {
    return {
      verified: false,
      normalizedQuote,
      normalizedText,
      matchIndex: -1,
      matchedText: null,
      reason: 'empty_quote',
    };
  }

  const matchIndex = normalizedText.indexOf(normalizedQuote);
  if (matchIndex === -1) {
    return {
      verified: false,
      normalizedQuote,
      normalizedText,
      matchIndex: -1,
      matchedText: null,
      reason: 'not_found',
    };
  }

  return {
    verified: true,
    normalizedQuote,
    normalizedText,
    matchIndex,
    matchedText: normalizedText.slice(matchIndex, matchIndex + normalizedQuote.length),
    reason: 'matched',
  };
}

/** 只要命中与否的轻量封装（内部复用 `verifyEvidenceQuote`）。 */
export function hasVerifiedEvidenceQuote(quote: string, candidateText: string): boolean {
  return verifyEvidenceQuote(quote, candidateText).verified;
}
