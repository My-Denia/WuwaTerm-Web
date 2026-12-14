// Bounded read-only document anchor extraction for `user-memory-context-v1` (Core ADR 0021).
// Pure and deterministic: mirrors Core's `extract_document_anchor` and `bounded_anchor_parts`,
// plus optional established (source, target) renderings from earlier segments in the manuscript.
import { USER_MEMORY_CONTEXT_LIMITS } from './knowledge-query.js';
import {
  ENGLISH_FUNCTION_WORDS,
  HAS_HAN_RE,
  HEADING_RE,
  LIST_MARKER_RE,
  PURE_NUMBER_OR_PUNCT_RE,
  SENTENCE_PUNCT_RE,
  buildSurfaceRegExp,
  cleanControlText,
  clipScalars,
  extractHeadingSpan,
  extractQuotedSpans,
  extractSpeakerSpan,
  scalarCount,
  splitNonEmptyLines,
  surfaceMatchInText,
} from './text-surface-helpers.ts';

export type DocumentAnchorRenderingPayload = {
  source: string;
  target: string;
};

export type ExtractedRenderingOrigin =
  | 'prompt_ref'
  | 'speaker'
  | 'quoted'
  | 'heading'
  | 'bracket'
  | 'proper_noun';

export type ExtractedRenderingCandidate = DocumentAnchorRenderingPayload & {
  origin: ExtractedRenderingOrigin;
};

export type DocumentAnchorPayload = {
  topic: string;
  section_heading: string;
  active_entities: string[];
  established_renderings?: DocumentAnchorRenderingPayload[];
};

export type EstablishedRenderingPromptRef = {
  kind: string;
  source: string;
  zh: string;
  en: string;
};

export type EstablishedRenderingSegment = {
  source: string;
  target: string;
  promptReferences?: readonly EstablishedRenderingPromptRef[] | null;
};

export const ESTABLISHED_RENDERINGS_POOL_LIMIT = 256;

export type ExtractEstablishedRenderingsOptions = {
  direction: 'en' | 'zh';
  /** Explicit human-confirmed renderings that take priority (first-wins). */
  explicit?: readonly DocumentAnchorRenderingPayload[];
  /** Optional current segment source text used to keep relevant renderings within the 6-pair cap. */
  currentSource?: string;
  /** Optional cap override, clamped to `USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings` (6). */
  maxPairs?: number;
  /** Optional total scalar budget, clamped to `USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal` (420). */
  maxTotalScalars?: number;
  /** Optional document-level pool cap (defaults to `ESTABLISHED_RENDERINGS_POOL_LIMIT`, 256). */
  poolLimit?: number;
};

export type EstablishedRenderingAccumulatorOptions = {
  direction: 'en' | 'zh';
  explicit?: readonly DocumentAnchorRenderingPayload[];
  poolLimit?: number;
};

export type EstablishedRenderingProjectionOptions = {
  currentSource?: string;
  maxPairs?: number;
  maxTotalScalars?: number;
};

export type EstablishedRenderingAccumulator = {
  addSegment(segment: EstablishedRenderingSegment): void;
  project(options?: EstablishedRenderingProjectionOptions): DocumentAnchorRenderingPayload[];
  poolSize(): number;
};

const ANCHOR_SEGMENT_WINDOW = 8;
const QUOTED_SPAN_RE = /[《「『“]([^《》「」『』“”\n]{1,40})[》」』”]/gu;
const LATIN_NAME_RE = /[A-Z][A-Za-z0-9'’-]{1,}/gu;
const CAP_MULTIWORD_RE = /\b[A-Z][A-Za-z0-9'’.-]*(?:\s+(?:(?:of|the|and|in|on|at|to|for|de|la|du)\s+){0,2}[A-Z][A-Za-z0-9'’.-]*){1,4}\b/gu;
// Bracketed bilingual names, positively bounded forms only (mirrors Core
// `document_anchor.py`): a whole-line standalone `name（译名）` line, and a Latin
// proper name annotated with a pure-CJK name in parentheses. Mid-sentence CJK
// left sides have no reliable word boundary and are never harvested.
// Positional capture groups only: the ES2017 target rejects named groups.
const WHOLE_LINE_BRACKET_PARTS_RE = /^([^（(，。；：、,.!?！？「『“”"']{1,30}?)[ \t]*[（(]([^（）()，。；：、,.!?！？「『“”"']{1,30})[）)]$/u;
// The only lowercase words a strict Title Case name may contain, as middle
// words. One set feeds both the annotated-bracket regex below and
// `isStrictLatinName` so the two can never drift apart.
const STRICT_TITLE_CONNECTORS: ReadonlySet<string> = new Set(['of', 'the', 'in', 'on', 'to', 'for', 'and']);
const STRICT_TITLE_CONNECTOR_RE_SOURCE = [...STRICT_TITLE_CONNECTORS].sort().join('|');
// The Latin side keeps those connectors as lowercase middle words, so
// `City of Echoes（回音城）` annotates the full name, never just its tail
// word; `isStrictLatinName` re-validates the captured shape. The consumed
// prefix enforces the same left boundary as Core's lookbehind.
const ANNOTATED_LATIN_BRACKET_RE = new RegExp(
  `(?:^|[^A-Za-z0-9])([A-Z][A-Za-z0-9'’\\-]*(?:[ \\t]+(?:[A-Z][A-Za-z0-9'’\\-]*|${STRICT_TITLE_CONNECTOR_RE_SOURCE})){0,5})[ \\t]*[（(]([\\u4e00-\\u9fff]{1,12})[）)]`,
  'gu',
);
const LATIN_TOKEN_RE = /[A-Za-z][A-Za-z0-9'’\-]*/gu;

const PROMPT_REF_PRIORITY: Readonly<Record<string, number>> = {
  locked_term: 0,
  user_glossary: 1,
  dictionary_reference: 2,
  domain_knowledge: 3,
};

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

  const topic = clipScalars(cleanControlText(rawTopic).trim(), USER_MEMORY_CONTEXT_LIMITS.documentAnchorTopic);
  const sectionHeading = clipScalars(cleanControlText(rawHeading).trim(), USER_MEMORY_CONTEXT_LIMITS.documentAnchorHeading);
  let used = scalarCount(topic) + scalarCount(sectionHeading);

  const activeEntities: string[] = [];
  for (const item of rawEntities) {
    if (activeEntities.length >= USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntities) break;
    const entity = clipScalars(cleanControlText(item), USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntity).trim();
    if (!entity || activeEntities.includes(entity)) continue;
    const len = scalarCount(entity);
    if (used + len > USER_MEMORY_CONTEXT_LIMITS.documentAnchorBase) break;
    activeEntities.push(entity);
    used += len;
  }

  const renderings: DocumentAnchorRenderingPayload[] = [];
  const seenRenderings = new Set<string>();
  for (const item of establishedRenderings) {
    if (renderings.length >= USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings) break;
    const source = clipScalars(cleanControlText(item.source), USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide).trim();
    const target = clipScalars(cleanControlText(item.target), USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide).trim();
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

function isProperQuotedSpan(span: string, isLatinSide: boolean): boolean {
  const trimmed = span.trim();
  if (!trimmed || PURE_NUMBER_OR_PUNCT_RE.test(trimmed) || SENTENCE_PUNCT_RE.test(trimmed)) return false;
  if (trimmed.endsWith('.') || trimmed.includes(', ') || trimmed.includes('，')) return false;
  const len = scalarCount(trimmed);
  if (len > USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide) return false;
  if (isLatinSide) {
    if (len < 2 || len > 50) return false;
    const words = trimmed.split(/\s+/u).filter(Boolean);
    if (words.length > 6) return false;
    if (words.length === 1 && ENGLISH_FUNCTION_WORDS.has(words[0]!.toLowerCase())) return false;
  } else if (len < 1 || len > 24) {
    return false;
  }
  return true;
}

/**
 * Strict Title Case proper-name shape for a Latin span (mirrors Core
 * `_is_strict_latin_name`): every content word capitalized, no contractions,
 * first/last words never function words, and only small connectors
 * (of/the/in/on/to/for/and) may appear lowercase in the middle.
 */
function isStrictLatinName(span: string, minTokens = 1): boolean {
  if (/[\u4e00-\u9fff]/u.test(span)) return false;
  const tokens = span.match(LATIN_TOKEN_RE) ?? [];
  if (tokens.length < minTokens || tokens.length > 6) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.includes("'") || token.includes('’')) return false;
    const folded = token.toLowerCase();
    if (i === 0 || i === tokens.length - 1) {
      if (!/^[A-Z]/u.test(token) || ENGLISH_FUNCTION_WORDS.has(folded)) return false;
    } else if (STRICT_TITLE_CONNECTORS.has(folded)) {
      continue;
    } else if (!/^[A-Z]/u.test(token) || ENGLISH_FUNCTION_WORDS.has(folded)) {
      return false;
    }
  }
  return true;
}

type QuoteSpan = { text: string; kind: 'book' | 'other'; standalone: boolean };

function extractQuotedProperSpans(text: string, isLatinSide: boolean): QuoteSpan[] {
  const chars = Array.from(text);
  return extractQuotedSpans(text)
    .filter(span => isProperQuotedSpan(span.text, isLatinSide))
    .map((span) => {
      // `extractQuotedSpans` coords point at the trimmed inner text, so walk
      // outward over padding to the real delimiters: `《 无冠者 》` is still a
      // book title (mirrors Core's span kinds).
      let open = span.start - 1;
      while (open >= 0 && (chars[open] === ' ' || chars[open] === '\t')) open -= 1;
      let close = span.end;
      while (close < chars.length && (chars[close] === ' ' || chars[close] === '\t')) close += 1;
      // Only 《...》 is positive title evidence on its own; 「」/『』/“”/"" are
      // ordinary quotes (mirrors Core's book/other span kinds).
      const kind = chars[open] === '《' && chars[close] === '》' ? 'book' as const : 'other' as const;
      const remainder = (
        chars.slice(0, open >= 0 ? open : span.start).join('')
        + chars.slice(close + 1).join('')
      ).replace(/^[\s，。；！？.!?;：:]+/u, '').replace(/[\s，。；！？.!?;：:]+$/u, '');
      return { text: span.text, kind, standalone: remainder === '' };
    });
}

/**
 * Pair-level quote evidence (mirrors Core): a 《》 title on either side, or an
 * English side that is a >=2-word strict Title Case name. Single-word ordinary
 * quotes (`"Run"`, `"Suoming"`) and dialogue quotes never pair. A pair of
 * ordinary quotes where either side is a standalone whole-line quote is
 * dialogue, not a name mention (Core `_span_base_clean`); a 《》 title on
 * either side keeps its whole-line harvest.
 */
function hasQuoteEvidence(src: QuoteSpan, tgt: QuoteSpan): boolean {
  if (src.kind === 'other' && tgt.kind === 'other' && (src.standalone || tgt.standalone)) return false;
  return src.kind === 'book'
    || tgt.kind === 'book'
    || isStrictLatinName(src.text, 2)
    || isStrictLatinName(tgt.text, 2);
}

function normalizeCapMultiWord(raw: string): string | null {
  const words = raw.trim().split(/\s+/u).filter(Boolean);
  while (words.length > 0 && ENGLISH_FUNCTION_WORDS.has(words[0]!.toLowerCase())) {
    words.shift();
  }
  while (words.length > 0 && ENGLISH_FUNCTION_WORDS.has(words[words.length - 1]!.toLowerCase())) {
    words.pop();
  }
  if (words.length < 2 || words.length > 5) return null;
  let contentCapCount = 0;
  for (const word of words) {
    if (ENGLISH_FUNCTION_WORDS.has(word.toLowerCase())) continue;
    if (!/^[A-Z]/u.test(word)) return null;
    contentCapCount += 1;
  }
  if (contentCapCount < 2) return null;
  const joined = words.join(' ');
  const len = scalarCount(joined);
  if (len < 4 || len > USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide) return null;
  return joined;
}

function extractCapMultiWordNouns(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(CAP_MULTIWORD_RE)) {
    const normalized = normalizeCapMultiWord(match[0]!);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

function isConciseNonSentencePhrase(text: string, maxScalars: number): boolean {
  const trimmed = text.trim();
  if (!trimmed || PURE_NUMBER_OR_PUNCT_RE.test(trimmed) || SENTENCE_PUNCT_RE.test(trimmed)) return false;
  if (trimmed.endsWith('.') || trimmed.includes('，') || trimmed.includes(', ')) return false;
  return scalarCount(trimmed) <= maxScalars;
}

function uniqueQuoteSpans(list: readonly QuoteSpan[]): QuoteSpan[] {
  const seen = new Set<string>();
  const out: QuoteSpan[] = [];
  for (const item of list) {
    const key = item.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Pure per-segment rendering extractor shared by `document_anchor.established_renderings`
 * and client-side cross-segment consistency LQA (`lib/consistency-lqa.ts`).
 * Reuses the exact speaker-tag, book-title/quoted, heading, bracketed bilingual, and
 * strict proper-noun rules without duplicating them.
 */
export function extractSegmentRenderingCandidates(
  segment: EstablishedRenderingSegment,
  direction: 'en' | 'zh',
  knownBySource: ReadonlyMap<string, string> = new Map(),
  options: { includeKnownHits?: boolean } = {},
): ExtractedRenderingCandidate[] {
  const sourceText = cleanControlText(segment.source ?? '');
  const targetText = cleanControlText(segment.target ?? '');
  if (!sourceText.trim() || !targetText.trim()) return [];

  const includeKnownHits = options.includeKnownHits === true;
  const out: ExtractedRenderingCandidate[] = [];
  const localKnown = new Map<string, string>();
  const lookupKnown = (key: string) => localKnown.get(key) ?? knownBySource.get(key);
  const maxSide = USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide;
  const record = (source: string, target: string, origin: ExtractedRenderingOrigin) => {
    out.push({ source, target, origin });
    const key = source.toLowerCase();
    if (!localKnown.has(key) && !knownBySource.has(key)) localKnown.set(key, target);
  };

  // 1. Verified `prompt_references` from Core responses (highest confidence; covers single-char names like 心 -> Hsin).
  if (Array.isArray(segment.promptReferences) && segment.promptReferences.length > 0) {
    const rankedRefs = segment.promptReferences
      .map((ref, idx) => ({ ref, idx, prio: PROMPT_REF_PRIORITY[ref.kind] }))
      .filter((item): item is { ref: EstablishedRenderingPromptRef; idx: number; prio: number } => item.prio !== undefined)
      .sort((a, b) => a.prio - b.prio || a.idx - b.idx);

    for (const { ref } of rankedRefs) {
      const rawSrc = cleanControlText(ref.source || (direction === 'en' ? ref.zh : ref.en)).trim();
      const rawTgt = cleanControlText(direction === 'en' ? ref.en : ref.zh).trim();
      if (!rawSrc || !rawTgt) continue;
      if (scalarCount(rawSrc) > maxSide || scalarCount(rawTgt) > maxSide) continue;
      if (surfaceMatchInText(sourceText, rawSrc) && surfaceMatchInText(targetText, rawTgt)) {
        record(rawSrc, rawTgt, 'prompt_ref');
      }
    }
  }

  const srcIsLatin = direction === 'zh';
  const tgtIsLatin = direction === 'en';
  const srcLines = splitNonEmptyLines(sourceText);
  const tgtLines = splitNonEmptyLines(targetText);
  const sameLineCount = srcLines.length > 0 && srcLines.length === tgtLines.length;

  // 2. Line-aligned speaker tags (e.g. `秧秧：...` <-> `Yangyang: ...`).
  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcSpeaker = extractSpeakerSpan(srcLines[i]!, { stripListMarker: true, isLatinSide: srcIsLatin });
      const tgtSpeaker = extractSpeakerSpan(tgtLines[i]!, { stripListMarker: true, isLatinSide: tgtIsLatin });
      if (srcSpeaker && tgtSpeaker && scalarCount(srcSpeaker.text) <= maxSide && scalarCount(tgtSpeaker.text) <= maxSide) {
        record(srcSpeaker.text, tgtSpeaker.text, 'speaker');
      }
    }
  }

  // 3. Quoted and book-title proper nouns (`《》`, `「」`, `『』`, `“”`, `""`).
  // Eliminate already-known renderings first so ZH/EN modifier order inversions never cross-pair,
  // and pair strictly within aligned lines (never falling back to cross-line pairing).
  const pairQuotedLists = (rawSrcList: readonly QuoteSpan[], rawTgtList: readonly QuoteSpan[]) => {
    const srcUnique = uniqueQuoteSpans(rawSrcList);
    const tgtUnique = uniqueQuoteSpans(rawTgtList);
    if (srcUnique.length === 0 || tgtUnique.length === 0) return;
    const remainingSrc: QuoteSpan[] = [];
    const consumedTargets = new Set<string>();
    for (const s of srcUnique) {
      const knownTgt = lookupKnown(s.text.toLowerCase());
      if (knownTgt) {
        const hit = tgtUnique.find(t => t.text.toLowerCase() === knownTgt.toLowerCase());
        if (hit) {
          if (includeKnownHits && hasQuoteEvidence(s, hit)) record(s.text, hit.text, 'quoted');
          consumedTargets.add(hit.text.toLowerCase());
          continue;
        }
      }
      const verbatim = tgtUnique.find(t => t.text.toLowerCase() === s.text.toLowerCase() && !consumedTargets.has(t.text.toLowerCase()));
      if (verbatim) {
        if (hasQuoteEvidence(s, verbatim)) record(s.text, verbatim.text, 'quoted');
        consumedTargets.add(verbatim.text.toLowerCase());
        continue;
      }
      remainingSrc.push(s);
    }
    const remainingTgt = tgtUnique.filter(t => !consumedTargets.has(t.text.toLowerCase()));
    if (remainingSrc.length === 1 && remainingTgt.length === 1 && hasQuoteEvidence(remainingSrc[0]!, remainingTgt[0]!)) {
      record(remainingSrc[0]!.text, remainingTgt[0]!.text, 'quoted');
    }
  };

  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      pairQuotedLists(
        extractQuotedProperSpans(srcLines[i]!.text, srcIsLatin),
        extractQuotedProperSpans(tgtLines[i]!.text, tgtIsLatin),
      );
    }
  }

  // 4. Capitalized multi-word proper nouns:
  // 4a. Heading-aligned short proper nouns (`## 乘霄山` <-> `## Mt. Firmament`).
  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcHeading = extractHeadingSpan(srcLines[i]!)?.text ?? null;
      const tgtHeading = extractHeadingSpan(tgtLines[i]!)?.text ?? null;
      if (!srcHeading || !tgtHeading) continue;
      if (direction === 'en') {
        const cap = normalizeCapMultiWord(tgtHeading);
        if (cap && cap === tgtHeading && isConciseNonSentencePhrase(srcHeading, 16) && HAS_HAN_RE.test(srcHeading)) {
          record(srcHeading, tgtHeading, 'heading');
        }
      } else {
        const cap = normalizeCapMultiWord(srcHeading);
        if (cap && cap === srcHeading && isConciseNonSentencePhrase(tgtHeading, 16) && HAS_HAN_RE.test(tgtHeading)) {
          record(srcHeading, tgtHeading, 'heading');
        }
      }
    }
  }

  // 4b. Bracketed bilingual names, positively bounded forms only (mirrors Core):
  // a whole-line standalone `name（译名）` on both aligned lines (one side retained
  // verbatim anchors the pair), or a Latin proper name annotated with a pure-CJK
  // name. Mid-sentence CJK brackets are never harvested, and never guess
  // unbounded CJK prefixes before `（Latin）`.
  const wholeLineSideOk = (token: string): boolean => {
    if (!token) return false;
    const latinTokens = token.match(LATIN_TOKEN_RE) ?? [];
    if (latinTokens.length > 0) return isStrictLatinName(latinTokens.join(' '));
    const len = scalarCount(token);
    return len >= 1 && len <= 6;
  };
  const wholeLineBracket = (line: string): [string, string] | null => {
    const candidate = line.trim().replace(LIST_MARKER_RE, '');
    const match = WHOLE_LINE_BRACKET_PARTS_RE.exec(candidate);
    if (!match) return null;
    const left = match[1]!.trim();
    const right = match[2]!.trim();
    if (!wholeLineSideOk(left) || !wholeLineSideOk(right)) return null;
    return left && right ? [left, right] : null;
  };
  const annotatedBrackets = (line: string): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    for (const match of line.matchAll(ANNOTATED_LATIN_BRACKET_RE)) {
      const latin = match[1]!;
      // A sentence-initial capitalized function word (`In the Black
      // Shores（黑海岸）` / `The City of Echoes（回音城）`) is bridged into
      // the capture by the lowercase connector and would make strict
      // validation reject the whole name, skipping past the bracket
      // entirely. Strip leading function-word tokens by offset
      // (preserving the captured spacing) and validate the remainder;
      // possessive tokens are never stripped. Callers consume only this
      // stripped candidate, so the verbatim exclusion set below holds the
      // exact proper name, never the sentence-initial whole.
      let start = 0;
      for (const token of latin.matchAll(LATIN_TOKEN_RE)) {
        const text = token[0]!;
        if (text.includes("'") || text.includes('’')) break;
        if (!ENGLISH_FUNCTION_WORDS.has(text.toLowerCase())) break;
        start = (token.index ?? 0) + text.length;
      }
      const candidate = latin.slice(start).replace(/^[ \t]+|[ \t]+$/gu, '');
      if (isStrictLatinName(candidate)) out.push([candidate, match[2]!]);
    }
    return out;
  };
  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcLineText = srcLines[i]!.text;
      const tgtLineText = tgtLines[i]!.text;
      const srcWhole = wholeLineBracket(srcLineText);
      const tgtWhole = wholeLineBracket(tgtLineText);
      if (srcWhole && tgtWhole) {
        const [srcLeft, srcRight] = srcWhole;
        const [tgtLeft, tgtRight] = tgtWhole;
        if (srcLeft === tgtLeft && srcRight !== tgtRight) record(srcRight, tgtRight, 'bracket');
        else if (srcRight === tgtRight && srcLeft !== tgtLeft) record(srcLeft, tgtLeft, 'bracket');
        else if (srcLeft === tgtRight && srcRight === tgtLeft) record(srcLeft, tgtLeft, 'bracket');
        continue;
      }
      const srcAnnotations = annotatedBrackets(srcLineText);
      const tgtAnnotations = annotatedBrackets(tgtLineText);
      const matchedLatin = new Set(
        srcAnnotations.map(([latin]) => latin).filter(latin => tgtAnnotations.some(([tgtLatin]) => tgtLatin === latin)),
      );
      for (const [srcLatin, srcCjk] of srcAnnotations) {
        if (!matchedLatin.has(srcLatin)) continue;
        for (const [tgtLatin, tgtCjk] of tgtAnnotations) {
          if (tgtLatin === srcLatin && tgtCjk !== srcCjk) record(srcCjk, tgtCjk, 'bracket');
        }
      }
      if (srcAnnotations.length > 0 && tgtAnnotations.length === 0) {
        for (const [latin, cjk] of srcAnnotations) {
          if (surfaceMatchInText(tgtLineText, cjk)) record(latin, cjk, 'bracket');
          else if (surfaceMatchInText(tgtLineText, latin)) record(cjk, latin, 'bracket');
        }
      } else if (tgtAnnotations.length > 0 && srcAnnotations.length === 0) {
        for (const [latin, cjk] of tgtAnnotations) {
          if (surfaceMatchInText(srcLineText, cjk)) record(cjk, latin, 'bracket');
          else if (surfaceMatchInText(srcLineText, latin)) record(latin, cjk, 'bracket');
        }
      }
    }
  }

  // 4c. Capitalized multi-word proper nouns preserved verbatim in target prose (excluding parenthetical source glosses).
  // A noun annotated with a parenthetical gloss on either side is owned by
  // the bracket step above, not by verbatim preservation (no self-pairs).
  const annotatedLatins = new Set([
    ...annotatedBrackets(sourceText).map(([latin]) => latin),
    ...annotatedBrackets(targetText).map(([latin]) => latin),
  ]);
  const targetWithoutParens = targetText.replace(/[（(][^()（）\n]*[)）]/gu, ' ');
  for (const noun of extractCapMultiWordNouns(sourceText)) {
    if (annotatedLatins.has(noun)) continue;
    const tgtHit = surfaceMatchInText(targetWithoutParens, noun);
    if (tgtHit && scalarCount(tgtHit) <= maxSide) {
      record(noun, tgtHit, 'proper_noun');
    }
  }

  return out;
}

type PoolEntry = {
  source: string;
  target: string;
  pairScalars: number;
  orderIndex: number;
  lastSeenSeq: number;
  surfaceRe: RegExp | null;
};

/**
 * Stateful O(1)-per-segment accumulator for `document_anchor.established_renderings`.
 *
 * Maintains a bounded document pool (up to `poolLimit`, default 256) with first-wins
 * deduplication and per-entry recency tracking, then projects at most 6 pairs / 420 total
 * scalars for a target segment (prioritizing pairs matching `currentSource`, then most
 * recently appeared entries).
 */
export function createEstablishedRenderingAccumulator(
  options: EstablishedRenderingAccumulatorOptions,
): EstablishedRenderingAccumulator {
  const maxSide = USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide;
  const poolLimit = Math.max(0, Math.trunc(options.poolLimit ?? ESTABLISHED_RENDERINGS_POOL_LIMIT));
  const entries: PoolEntry[] = [];
  const entriesByKey = new Map<string, PoolEntry>();
  const seenSources = new Map<string, string>();
  let totalPoolScalars = 0;
  let seq = 0;

  const pushPair = (rawSource: string, rawTarget: string, clipOversize: boolean, seenSeq: number) => {
    const cleanedSource = cleanControlText(rawSource).trim();
    const cleanedTarget = cleanControlText(rawTarget).trim();
    if (!cleanedSource || !cleanedTarget) return;
    if (!clipOversize && (scalarCount(cleanedSource) > maxSide || scalarCount(cleanedTarget) > maxSide)) {
      return;
    }
    const source = clipScalars(cleanedSource, maxSide).trim();
    const target = clipScalars(cleanedTarget, maxSide).trim();
    if (!source || !target) return;
    const key = source.toLowerCase();
    const existing = entriesByKey.get(key);
    if (existing) {
      if (seenSeq > existing.lastSeenSeq) existing.lastSeenSeq = seenSeq;
      return;
    }
    if (entries.length >= poolLimit) return;
    const pairScalars = scalarCount(source) + scalarCount(target);
    const entry: PoolEntry = {
      source,
      target,
      pairScalars,
      orderIndex: entries.length,
      lastSeenSeq: seenSeq,
      surfaceRe: null,
    };
    seenSources.set(key, target);
    entriesByKey.set(key, entry);
    entries.push(entry);
    totalPoolScalars += pairScalars;
  };

  if (options.explicit) {
    for (const item of options.explicit) {
      pushPair(item.source, item.target, true, 0);
    }
  }

  return {
    addSegment(segment: EstablishedRenderingSegment): void {
      const sourceText = cleanControlText(segment.source ?? '');
      const targetText = cleanControlText(segment.target ?? '');
      if (!sourceText.trim() || !targetText.trim()) return;
      seq += 1;
      for (const entry of entries) {
        entry.surfaceRe ??= buildSurfaceRegExp(entry.source, false);
        if (entry.surfaceRe.test(sourceText)) {
          entry.lastSeenSeq = seq;
        }
      }
      for (const item of extractSegmentRenderingCandidates(segment, options.direction, seenSources)) {
        pushPair(item.source, item.target, false, seq);
      }
    },

    project(proj: EstablishedRenderingProjectionOptions = {}): DocumentAnchorRenderingPayload[] {
      const maxPairs = Math.max(
        0,
        Math.min(
          USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings,
          Math.trunc(proj.maxPairs ?? USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings),
        ),
      );
      const maxTotal = Math.max(
        0,
        Math.min(
          USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal,
          Math.trunc(proj.maxTotalScalars ?? USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal),
        ),
      );
      if (maxPairs === 0 || maxTotal === 0 || entries.length === 0) return [];

      let ordered: readonly PoolEntry[] = entries;
      if (proj.currentSource && (entries.length > maxPairs || totalPoolScalars > maxTotal)) {
        const currentSource = proj.currentSource;
        const hits: PoolEntry[] = [];
        const misses: PoolEntry[] = [];
        for (const entry of entries) {
          entry.surfaceRe ??= buildSurfaceRegExp(entry.source, false);
          if (entry.surfaceRe.test(currentSource)) {
            hits.push(entry);
          } else {
            misses.push(entry);
          }
        }
        misses.sort((a, b) => (b.lastSeenSeq - a.lastSeenSeq) || (b.orderIndex - a.orderIndex));
        ordered = [...hits, ...misses];
      }

      const out: DocumentAnchorRenderingPayload[] = [];
      let usedScalars = 0;
      for (const pair of ordered) {
        if (out.length >= maxPairs) break;
        if (usedScalars + pair.pairScalars > maxTotal) continue;
        out.push({ source: pair.source, target: pair.target });
        usedScalars += pair.pairScalars;
      }
      return out;
    },

    poolSize(): number {
      return entries.length;
    },
  };
}

/**
 * Pure, deterministic extraction of `document_anchor.established_renderings` from
 * earlier completed/confirmed segments (and optional explicit human choices).
 *
 * Enforces first-wins deduplication by normalized source surface inside a bounded
 * document pool (default 256 pairs), and strictly caps projected output to at most
 * 6 pairs, <= 60 scalars per side, and <= 420 total scalars.
 */
export function extractEstablishedRenderings(
  segments: readonly EstablishedRenderingSegment[],
  options: ExtractEstablishedRenderingsOptions,
): DocumentAnchorRenderingPayload[] {
  const acc = createEstablishedRenderingAccumulator({
    direction: options.direction,
    explicit: options.explicit,
    poolLimit: options.poolLimit,
  });
  for (const segment of segments) {
    acc.addSegment(segment);
  }
  return acc.project({
    currentSource: options.currentSource,
    maxPairs: options.maxPairs,
    maxTotalScalars: options.maxTotalScalars,
  });
}
