// Bounded read-only document anchor extraction for `user-memory-context-v1` (Core ADR 0021).
// Pure and deterministic: mirrors Core's `extract_document_anchor` and `bounded_anchor_parts`,
// plus optional established (source, target) renderings from earlier segments in the manuscript.
import { USER_MEMORY_CONTEXT_LIMITS } from './knowledge-query.js';

export type DocumentAnchorRenderingPayload = {
  source: string;
  target: string;
};

export type DocumentAnchorPayload = {
  topic: string;
  section_heading: string;
  active_entities: string[];
  established_renderings?: DocumentAnchorRenderingPayload[];
};

const ANCHOR_SEGMENT_WINDOW = 8;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const QUOTED_SPAN_RE = /[《「『“]([^《》「」『』“”\n]{1,40})[》」』”]/gu;
const LATIN_NAME_RE = /[A-Z][A-Za-z0-9'’-]{1,}/gu;
const LIST_MARKER_RE = /^[ \t]*(?:[-*+>]|[0-9]+[.)])[ \t]+/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

const ENGLISH_FUNCTION_WORDS = new Set([
  'a', 'about', 'across', 'after', 'again', 'against', 'all', 'along',
  'also', 'although', 'among', 'an', 'and', 'another', 'any', 'are',
  'around', 'as', 'at', 'be', 'because', 'before', 'behind', 'being',
  'below', 'beside', 'between', 'beyond', 'both', 'but', 'by', 'can',
  'could', 'despite', 'did', 'do', 'does', 'during', 'each', 'either',
  'else', 'even', 'every', 'except', 'far', 'few', 'for', 'from',
  'further', 'had', 'has', 'have', 'he', 'her', 'here', 'hers',
  'herself', 'him', 'himself', 'his', 'how', 'however', 'i', 'if',
  'in', 'inside', 'into', 'is', 'it', 'its', 'itself', 'just', 'may',
  'me', 'might', 'more', 'most', 'much', 'must', 'my', 'myself',
  'neither', 'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once',
  'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out', 'outside',
  'over', 'own', 'same', 'she', 'should', 'since', 'so', 'some',
  'still', 'such', 'than', 'that', 'the', 'their', 'theirs', 'them',
  'themselves', 'then', 'there', 'these', 'they', 'this', 'those',
  'though', 'through', 'thus', 'to', 'today', 'too', 'toward', 'towards',
  'under', 'unless', 'until', 'up', 'upon', 'us', 'very', 'was', 'we',
  'were', 'what', 'when', 'where', 'whether', 'which', 'while', 'who',
  'whom', 'why', 'will', 'with', 'within', 'without', 'would', 'yet',
  'you', 'your', 'yours', 'yourself', 'yourselves',
]);

function cleanText(text: string): string {
  return text.replace(LONE_SURROGATE, '').replaceAll('\u0000', '');
}

function clipScalars(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(0, limit).join('');
}

function scalarCount(text: string): number {
  return Array.from(text).length;
}

function headingOf(line: string): string | null {
  const match = HEADING_RE.exec(line);
  if (!match) return null;
  const text = match[2]!.trim();
  return text || null;
}

function firstLineTitle(segment: string): string | null {
  for (const line of segment.split(/\r?\n/u)) {
    let candidate = line.trim().replace(LIST_MARKER_RE, '');
    const heading = headingOf(candidate);
    if (heading !== null) candidate = heading;
    candidate = candidate.trim();
    if (candidate) return candidate;
  }
  return null;
}

function activeEntitiesOf(segments: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const order = new Map<string, number>();
  let position = 0;
  for (const segment of segments) {
    for (const match of segment.matchAll(QUOTED_SPAN_RE)) {
      const span = match[1]!.trim();
      if (!span) continue;
      counts.set(span, (counts.get(span) ?? 0) + 1);
      if (!order.has(span)) order.set(span, position);
      position += 1;
    }
    for (const match of segment.matchAll(LATIN_NAME_RE)) {
      const token = match[0]!;
      if (ENGLISH_FUNCTION_WORDS.has(token.toLowerCase())) continue;
      counts.set(token, (counts.get(token) ?? 0) + 1);
      if (!order.has(token)) order.set(token, position);
      position += 1;
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || (order.get(b[0]) ?? 0) - (order.get(a[0]) ?? 0))
    .map(([name]) => name);
}

/**
 * Extracts a bounded, read-only `DocumentAnchorBody` for segment `currentIndex` of `segments`,
 * optionally carrying established `(source, target)` renderings from earlier segments.
 * Returns `null` when nothing is populated (e.g. first segment with no preceding context).
 */
export function extractDocumentAnchor(
  segments: readonly string[],
  currentIndex: number,
  establishedRenderings: readonly DocumentAnchorRenderingPayload[] = [],
): DocumentAnchorPayload | null {
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= segments.length) {
    return null;
  }
  const windowStart = Math.max(0, currentIndex - ANCHOR_SEGMENT_WINDOW);
  const preceding = segments.slice(windowStart, currentIndex);
  const topicScan = segments.slice(0, Math.min(currentIndex, ANCHOR_SEGMENT_WINDOW));

  let rawTopic = '';
  for (const segment of topicScan) {
    for (const line of segment.split(/\r?\n/u)) {
      const match = HEADING_RE.exec(line);
      if (match && match[1] === '#') {
        rawTopic = match[2]!.trim();
        break;
      }
    }
    if (rawTopic) break;
  }
  if (!rawTopic && preceding.length > 0) {
    for (const segment of topicScan) {
      const candidate = firstLineTitle(segment);
      if (candidate) {
        rawTopic = candidate;
        break;
      }
    }
  }

  let rawHeading = '';
  for (let i = preceding.length - 1; i >= 0; i -= 1) {
    const lines = preceding[i]!.split(/\r?\n/u);
    for (let j = lines.length - 1; j >= 0; j -= 1) {
      const candidate = headingOf(lines[j]!);
      if (candidate !== null) {
        rawHeading = candidate;
        break;
      }
    }
    if (rawHeading) break;
  }

  const rawEntities = activeEntitiesOf(preceding);

  const topic = clipScalars(cleanText(rawTopic).trim(), USER_MEMORY_CONTEXT_LIMITS.documentAnchorTopic);
  const sectionHeading = clipScalars(cleanText(rawHeading).trim(), USER_MEMORY_CONTEXT_LIMITS.documentAnchorHeading);
  let used = scalarCount(topic) + scalarCount(sectionHeading);

  const activeEntities: string[] = [];
  for (const item of rawEntities) {
    if (activeEntities.length >= USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntities) break;
    const entity = clipScalars(cleanText(item), USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntity).trim();
    if (!entity || activeEntities.includes(entity)) continue;
    const len = scalarCount(entity);
    if (used + len > USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal) break;
    activeEntities.push(entity);
    used += len;
  }

  const renderings: DocumentAnchorRenderingPayload[] = [];
  const seenRenderings = new Set<string>();
  for (const item of establishedRenderings) {
    if (renderings.length >= USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings) break;
    const source = clipScalars(cleanText(item.source), USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide).trim();
    const target = clipScalars(cleanText(item.target), USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide).trim();
    if (!source || !target) continue;
    const key = `${source.toLowerCase()}\u0000${target.toLowerCase()}`;
    if (seenRenderings.has(key)) continue;
    const pairLen = scalarCount(source) + scalarCount(target);
    if (used + pairLen > USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal) break;
    seenRenderings.add(key);
    renderings.push({ source, target });
    used += pairLen;
  }

  if (!topic && !sectionHeading && activeEntities.length === 0 && renderings.length === 0) {
    return null;
  }

  return {
    topic,
    section_heading: sectionHeading,
    active_entities: activeEntities,
    ...(renderings.length > 0 ? { established_renderings: renderings } : {}),
  };
}
