import { createHash } from 'node:crypto';

export type EvidenceParagraphInput = { sequence: number; locator?: string | null; content: string };
export type EvidenceChunkPlan = { sequence: number; content: string; contentHash: string; characterCount: number; paragraphStart: number; paragraphEnd: number; locator: string | null };

export const normalizeEvidenceText = (value: string) => value.normalize('NFKC').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
export const evidenceHash = (value: string) => createHash('sha256').update(value).digest('hex');
export const codePointLength = (value: string) => Array.from(value).length;

function splitAtBoundary(value: string, min: number, max: number): string[] {
  const chars = Array.from(value);
  if (chars.length <= max) return [value];
  const result: string[] = [];
  let rest = chars;
  while (rest.length > max) {
    const ideal = rest.length - max < min ? Math.ceil(rest.length / 2) : max;
    let position = ideal;
    for (let index = ideal; index >= Math.max(min, ideal - 240); index -= 1) {
      if ('。！？；；，、\n'.includes(rest[index - 1] ?? '') && codePointLength(rest.slice(0, index).join('').trim()) >= min && codePointLength(rest.slice(index).join('').trim()) >= min) { position = index; break; }
    }
    result.push(rest.slice(0, position).join('').trim());
    rest = rest.slice(position);
  }
  if (rest.length) result.push(rest.join('').trim());
  return result.filter(Boolean);
}

export function planEvidenceChunks(paragraphs: EvidenceParagraphInput[], min = 500, max = 1200): EvidenceChunkPlan[] {
  const segments = paragraphs.flatMap((paragraph) => splitAtBoundary(normalizeEvidenceText(paragraph.content), min, max).map((content) => ({ ...paragraph, content })));
  type Span = { start: number; end: number; sequence: number; locator: string | null };
  const planned: Array<{ content: string; paragraphStart: number; paragraphEnd: number; locator: string | null; spans: Span[] }> = [];
  const startChunk = (segment: typeof segments[number]): typeof planned[number] => ({ content: segment.content, paragraphStart: segment.sequence, paragraphEnd: segment.sequence, locator: segment.locator ?? null, spans: [{ start: 0, end: segment.content.length, sequence: segment.sequence, locator: segment.locator ?? null }] });
  let current: typeof planned[number] | null = null;
  for (const segment of segments) {
    if (!current) { current = startChunk(segment); continue; }
    const joined = `${current.content}\n${segment.content}`;
    if (codePointLength(joined) <= max) {
      current.spans.push({ start: current.content.length + 1, end: joined.length, sequence: segment.sequence, locator: segment.locator ?? null });
      current.content = joined; current.paragraphEnd = segment.sequence; current.locator = current.locator ?? segment.locator ?? null;
    } else {
      planned.push(current); current = startChunk(segment);
    }
  }
  if (current) planned.push(current);
  for (let index = 0; index < planned.length && planned.length > 1; index += 1) {
    if (codePointLength(planned[index].content) >= min) continue;
    const startIndex = index === planned.length - 1 ? index - 1 : index;
    const [previous, last] = planned.splice(startIndex, 2);
    const balanced: typeof planned = [];
    const merged = `${previous.content}\n${last.content}`;
    const offset = previous.content.length + 1;
    const spans = [...previous.spans, ...last.spans.map((span) => ({ ...span, start: span.start + offset, end: span.end + offset }))];
    let cursor = 0;
    for (const content of splitAtBoundary(merged, min, max)) {
      const start = merged.indexOf(content, cursor);
      const end = start + content.length;
      const covered = spans.filter((span) => span.end > start && span.start < end);
      balanced.push({ content, paragraphStart: covered[0]!.sequence, paragraphEnd: covered.at(-1)!.sequence, locator: covered.find((span) => span.locator)?.locator ?? null, spans: covered.map((span) => ({ ...span, start: Math.max(span.start, start) - start, end: Math.min(span.end, end) - start })) });
      cursor = end;
    }
    planned.splice(startIndex, 0, ...balanced);
    index = startIndex - 1;
  }
  return planned.filter((chunk) => codePointLength(chunk.content) >= min && codePointLength(chunk.content) <= max).map(({ spans: _spans, ...chunk }, index) => ({ ...chunk, sequence: index + 1, contentHash: evidenceHash(chunk.content), characterCount: codePointLength(chunk.content) }));
}
