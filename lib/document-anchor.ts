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
};

const ANCHOR_SEGMENT_WINDOW = 8;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const QUOTED_SPAN_RE = /[《「『“]([^《》「」『』“”\n]{1,40})[》」』”]/gu;
const LATIN_NAME_RE = /[A-Z][A-Za-z0-9'’-]{1,}/gu;
const LIST_MARKER_RE = /^[ \t]*(?:[-*+>]|[0-9]+[.)])[ \t]+/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;
const QUOTED_PROPER_RE = /《([^《》\n]{1,40})》|「([^「」\n]{1,40})」|『([^『』\n]{1,40})』|“([^“”\n]{1,50})”|"([^"\n]{1,50})"/gu;
const CAP_MULTIWORD_RE = /\b[A-Z][A-Za-z0-9'’.-]*(?:\s+(?:(?:of|the|and|in|on|at|to|for|de|la|du)\s+){0,2}[A-Z][A-Za-z0-9'’.-]*){1,4}\b/gu;
const CJK_THEN_PAREN_LATIN_RE = /([\p{Script=Han}][\p{Script=Han}\p{N}·\-]{0,15})\s*[（(]([^()（）\n]{4,50})[)）]/gu;
const LATIN_THEN_PAREN_CJK_RE = /\b([A-Z][A-Za-z0-9'’.-]*(?:\s+(?:(?:of|the|and|in|on|at|to|for|de|la|du)\s+){0,2}[A-Z][A-Za-z0-9'’.-]*){1,4})\s*[（(]([\p{Script=Han}][\p{Script=Han}\p{N}·\-]{0,15})[)）]/gu;
const SENTENCE_PUNCT_RE = /[。！？!?；;\n\r]/u;
const SPEAKER_BAD_PUNCT_RE = /[。！？.!?,，;；\n\r]/u;
const NON_CJK_WORD = String.raw`(?!\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul})[\p{L}\p{N}_]`;
const NON_CJK_WORD_START = new RegExp(`^${NON_CJK_WORD}`, 'u');
const NON_CJK_WORD_END = new RegExp(`${NON_CJK_WORD}$`, 'u');
const HAS_HAN_RE = /\p{Script=Han}/u;
const HAS_LATIN_UPPER_RE = /[A-Z]/;
const PURE_NUMBER_OR_PUNCT_RE = /^[\d\s\p{P}\p{S}]+$/u;

const NON_SPEAKER_LABELS = new Set([
  'note', 'notes', 'tip', 'tips', 'warning', 'caution', 'summary', 'example', 'examples',
  'effect', 'effects', 'description', 'details', 'title', 'time', 'date', 'location',
  'condition', 'target', 'step', 'steps', 'reason', 'result', 'conclusion', 'source',
  'translation', 'context', 'reference', 'references', 'status', 'type', 'kind', 'mode',
  '注意', '提示', '警告', '说明', '效果', '简介', '备注', '总结', '示例', '例子',
  '标题', '时间', '日期', '地点', '条件', '目标', '步骤', '原因', '结果', '结论',
  '原文', '译文', '参考', '状态', '类型', '模式', '来源',
]);

const PROMPT_REF_PRIORITY: Readonly<Record<string, number>> = {
  locked_term: 0,
  user_glossary: 1,
  dictionary_reference: 2,
  domain_knowledge: 3,
};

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
    if (used + len > USER_MEMORY_CONTEXT_LIMITS.documentAnchorBase) break;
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function surfaceMatchInText(haystack: string, needle: string): string | null {
  if (!haystack || !needle) return null;
  const before = NON_CJK_WORD_START.test(needle) ? `(?<!${NON_CJK_WORD})` : '';
  const after = NON_CJK_WORD_END.test(needle) ? `(?!${NON_CJK_WORD})` : '';
  const re = new RegExp(`${before}${escapeRegExp(needle)}${after}`, 'iu');
  const m = re.exec(haystack);
  return m ? m[0] : null;
}

function stripMatchingWrapper(value: string): string {
  const trimmed = value.trim();
  const pairs: readonly [string, string][] = [
    ['【', '】'],
    ['[', ']'],
    ['「', '」'],
    ['『', '』'],
    ['《', '》'],
  ];
  for (const [open, close] of pairs) {
    if (trimmed.startsWith(open) && trimmed.endsWith(close) && trimmed.length > open.length + close.length) {
      return trimmed.slice(open.length, trimmed.length - close.length).trim();
    }
  }
  return trimmed;
}

function extractSpeakerLabel(line: string, isLatinSide: boolean): string | null {
  const stripped = line.trim().replace(LIST_MARKER_RE, '');
  if (!stripped || stripped.includes('://')) return null;
  const colonIdx = stripped.search(/[:：]/u);
  if (colonIdx <= 0) return null;
  const rest = stripped.slice(colonIdx + 1).trim();
  if (!rest) return null;
  const label = stripMatchingWrapper(stripped.slice(0, colonIdx));
  if (!label || PURE_NUMBER_OR_PUNCT_RE.test(label) || SPEAKER_BAD_PUNCT_RE.test(label)) return null;
  if (NON_SPEAKER_LABELS.has(label.toLowerCase())) return null;
  const len = scalarCount(label);
  if (isLatinSide) {
    if (len < 2 || len > 40 || !HAS_LATIN_UPPER_RE.test(label)) return null;
    const words = label.split(/\s+/u).filter(Boolean);
    if (words.length > 4) return null;
    if (words.length === 1 && ENGLISH_FUNCTION_WORDS.has(words[0]!.toLowerCase())) return null;
  } else {
    if (len < 1 || len > 16) return null;
  }
  return label;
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
  } else {
    if (len < 1 || len > 24) return false;
  }
  return true;
}

function extractQuotedProperSpans(text: string, isLatinSide: boolean): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(QUOTED_PROPER_RE)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '').trim();
    if (isProperQuotedSpan(raw, isLatinSide)) {
      out.push(raw);
    }
  }
  return out;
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

function uniqueStrings(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function extractSegmentCandidates(
  segment: EstablishedRenderingSegment,
  direction: 'en' | 'zh',
  knownBySource: ReadonlyMap<string, string>,
): DocumentAnchorRenderingPayload[] {
  const sourceText = cleanText(segment.source ?? '');
  const targetText = cleanText(segment.target ?? '');
  if (!sourceText.trim() || !targetText.trim()) return [];

  const out: DocumentAnchorRenderingPayload[] = [];
  const localKnown = new Map<string, string>(knownBySource);
  const maxSide = USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide;
  const record = (source: string, target: string) => {
    out.push({ source, target });
    const key = source.toLowerCase();
    if (!localKnown.has(key)) localKnown.set(key, target);
  };

  // 1. Verified `prompt_references` from Core responses (highest confidence; covers single-char names like 心 -> Hsin).
  if (Array.isArray(segment.promptReferences) && segment.promptReferences.length > 0) {
    const rankedRefs = segment.promptReferences
      .map((ref, idx) => ({ ref, idx, prio: PROMPT_REF_PRIORITY[ref.kind] }))
      .filter((item): item is { ref: EstablishedRenderingPromptRef; idx: number; prio: number } => item.prio !== undefined)
      .sort((a, b) => a.prio - b.prio || a.idx - b.idx);

    for (const { ref } of rankedRefs) {
      const rawSrc = cleanText(ref.source || (direction === 'en' ? ref.zh : ref.en)).trim();
      const rawTgt = cleanText(direction === 'en' ? ref.en : ref.zh).trim();
      if (!rawSrc || !rawTgt) continue;
      if (scalarCount(rawSrc) > maxSide || scalarCount(rawTgt) > maxSide) continue;
      const srcHit = surfaceMatchInText(sourceText, rawSrc);
      const tgtHit = surfaceMatchInText(targetText, rawTgt);
      if (srcHit && tgtHit) {
        record(rawSrc, rawTgt);
      }
    }
  }

  const srcIsLatin = direction === 'zh';
  const tgtIsLatin = direction === 'en';
  const srcLines = sourceText.split(/\r?\n/u).map(l => l.trim()).filter(Boolean);
  const tgtLines = targetText.split(/\r?\n/u).map(l => l.trim()).filter(Boolean);

  // 2. Line-aligned speaker tags (e.g. `秧秧：...` <-> `Yangyang: ...`).
  if (srcLines.length > 0 && srcLines.length === tgtLines.length) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcSpeaker = extractSpeakerLabel(srcLines[i]!, srcIsLatin);
      const tgtSpeaker = extractSpeakerLabel(tgtLines[i]!, tgtIsLatin);
      if (srcSpeaker && tgtSpeaker && scalarCount(srcSpeaker) <= maxSide && scalarCount(tgtSpeaker) <= maxSide) {
        record(srcSpeaker, tgtSpeaker);
      }
    }
  }

  // 3. Quoted and book-title proper nouns (`《》`, `「」`, `『』`, `“”`, `""`).
  // Eliminate already-known renderings first so ZH/EN modifier order inversions (e.g. `《A》的《B》` -> `"B" of "A"`)
  // never cross-pair; pair only when exactly one unmatched quoted span remains on each side.
  const pairQuotedLists = (rawSrcList: readonly string[], rawTgtList: readonly string[]) => {
    const srcUnique = uniqueStrings(rawSrcList);
    const tgtUnique = uniqueStrings(rawTgtList);
    if (srcUnique.length === 0 || tgtUnique.length === 0) return;
    const remainingSrc: string[] = [];
    const consumedTargets = new Set<string>();
    for (const s of srcUnique) {
      const knownTgt = localKnown.get(s.toLowerCase());
      if (knownTgt) {
        const hit = tgtUnique.find(t => t.toLowerCase() === knownTgt.toLowerCase());
        if (hit) {
          consumedTargets.add(hit.toLowerCase());
          continue;
        }
      }
      const verbatim = tgtUnique.find(t => t.toLowerCase() === s.toLowerCase() && !consumedTargets.has(t.toLowerCase()));
      if (verbatim) {
        record(s, verbatim);
        consumedTargets.add(verbatim.toLowerCase());
        continue;
      }
      remainingSrc.push(s);
    }
    const remainingTgt = tgtUnique.filter(t => !consumedTargets.has(t.toLowerCase()));
    if (remainingSrc.length === 1 && remainingTgt.length === 1) {
      record(remainingSrc[0]!, remainingTgt[0]!);
    }
  };

  if (srcLines.length > 1 && srcLines.length === tgtLines.length) {
    for (let i = 0; i < srcLines.length; i += 1) {
      pairQuotedLists(
        extractQuotedProperSpans(srcLines[i]!, srcIsLatin),
        extractQuotedProperSpans(tgtLines[i]!, tgtIsLatin),
      );
    }
  }
  pairQuotedLists(
    extractQuotedProperSpans(sourceText, srcIsLatin),
    extractQuotedProperSpans(targetText, tgtIsLatin),
  );

  // 4. Capitalized multi-word proper nouns:
  // 4a. Heading-aligned short proper nouns (`## 乘霄山` <-> `## Mt. Firmament`).
  if (srcLines.length > 0 && srcLines.length === tgtLines.length) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcHeading = headingOf(srcLines[i]!);
      const tgtHeading = headingOf(tgtLines[i]!);
      if (!srcHeading || !tgtHeading) continue;
      if (direction === 'en') {
        const cap = normalizeCapMultiWord(tgtHeading);
        if (cap && cap === tgtHeading && isConciseNonSentencePhrase(srcHeading, 16) && HAS_HAN_RE.test(srcHeading)) {
          record(srcHeading, tgtHeading);
        }
      } else {
        const cap = normalizeCapMultiWord(srcHeading);
        if (cap && cap === srcHeading && isConciseNonSentencePhrase(tgtHeading, 16) && HAS_HAN_RE.test(tgtHeading)) {
          record(srcHeading, tgtHeading);
        }
      }
    }
  }

  // 4b. Inline bilingual parenthetical forms in target (`黑海岸（Black Shores）` or `Black Shores (黑海岸)`).
  for (const match of targetText.matchAll(CJK_THEN_PAREN_LATIN_RE)) {
    const cjk = match[1]!.trim();
    const latin = normalizeCapMultiWord(match[2]!);
    if (!cjk || !latin || latin !== match[2]!.trim()) continue;
    if (scalarCount(cjk) > maxSide || scalarCount(latin) > maxSide) continue;
    if (direction === 'en' && surfaceMatchInText(sourceText, cjk)) {
      record(cjk, latin);
    } else if (direction === 'zh' && surfaceMatchInText(sourceText, latin)) {
      record(latin, cjk);
    }
  }
  for (const match of targetText.matchAll(LATIN_THEN_PAREN_CJK_RE)) {
    const latin = normalizeCapMultiWord(match[1]!);
    const cjk = match[2]!.trim();
    if (!latin || !cjk) continue;
    if (scalarCount(cjk) > maxSide || scalarCount(latin) > maxSide) continue;
    if (direction === 'en' && surfaceMatchInText(sourceText, cjk)) {
      record(cjk, latin);
    } else if (direction === 'zh' && surfaceMatchInText(sourceText, latin)) {
      record(latin, cjk);
    }
  }

  // 4c. Capitalized multi-word proper nouns preserved verbatim across source and target.
  for (const noun of extractCapMultiWordNouns(sourceText)) {
    const tgtHit = surfaceMatchInText(targetText, noun);
    if (tgtHit && scalarCount(tgtHit) <= maxSide) {
      record(noun, tgtHit);
    }
  }

  return out;
}

/**
 * Pure, deterministic incremental extraction of `document_anchor.established_renderings` from
 * earlier completed/confirmed segments (and optional explicit human choices).
 *
 * Enforces first-wins deduplication by normalized source surface so an established rendering from
 * an earlier segment cannot drift later, and strictly caps output to at most 6 pairs, <= 60 scalars
 * per side, and <= 420 total scalars.
 */
export function extractEstablishedRenderings(
  segments: readonly EstablishedRenderingSegment[],
  options: ExtractEstablishedRenderingsOptions,
): DocumentAnchorRenderingPayload[] {
  const maxPairs = Math.max(
    0,
    Math.min(
      USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings,
      Math.trunc(options.maxPairs ?? USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings),
    ),
  );
  const maxTotal = Math.max(
    0,
    Math.min(
      USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal,
      Math.trunc(options.maxTotalScalars ?? USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal),
    ),
  );
  if (maxPairs === 0 || maxTotal === 0) return [];

  const maxSide = USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide;
  const deduped: DocumentAnchorRenderingPayload[] = [];
  const seenSources = new Map<string, string>();

  const pushPair = (rawSource: string, rawTarget: string, clipOversize: boolean) => {
    const cleanedSource = cleanText(rawSource).trim();
    const cleanedTarget = cleanText(rawTarget).trim();
    if (!cleanedSource || !cleanedTarget) return;
    if (!clipOversize && (scalarCount(cleanedSource) > maxSide || scalarCount(cleanedTarget) > maxSide)) {
      return;
    }
    const source = clipScalars(cleanedSource, maxSide).trim();
    const target = clipScalars(cleanedTarget, maxSide).trim();
    if (!source || !target) return;
    const key = source.toLowerCase();
    if (seenSources.has(key)) return;
    seenSources.set(key, target);
    deduped.push({ source, target });
  };

  if (options.explicit) {
    for (const item of options.explicit) {
      pushPair(item.source, item.target, true);
    }
  }

  for (const segment of segments) {
    for (const item of extractSegmentCandidates(segment, options.direction, seenSources)) {
      pushPair(item.source, item.target, false);
    }
  }

  const ordered = options.currentSource && deduped.length > maxPairs
    ? [
        ...deduped.filter(pair => surfaceMatchInText(options.currentSource!, pair.source) !== null),
        ...deduped.filter(pair => surfaceMatchInText(options.currentSource!, pair.source) === null),
      ]
    : deduped;

  const out: DocumentAnchorRenderingPayload[] = [];
  let usedScalars = 0;
  for (const pair of ordered) {
    if (out.length >= maxPairs) break;
    const pairLen = scalarCount(pair.source) + scalarCount(pair.target);
    if (usedScalars + pairLen > maxTotal) continue;
    out.push(pair);
    usedScalars += pairLen;
  }
  return out;
}
