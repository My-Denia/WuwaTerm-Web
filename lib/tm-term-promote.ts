// Pure, deterministic lexical-edit extraction for suggesting a one-click
// "Also save to My terms" promotion when a user edits a translation and
// confirms it into Translation Memory. Zero React or storage dependencies.
import { TERMBASE_LIMITS } from './generated/termbase-contract.ts';
import {
  findMatchingTermbaseEntry,
  type TermbaseDirection,
  type TermbaseEntry,
  type TermbaseKind,
} from './termbase.ts';

export type TmLexicalTermReference = {
  source: string;
  zh: string;
  en: string;
  kind?: string;
};

export type TmLexicalTermCandidate = {
  source: string;
  target: string;
  direction: TermbaseDirection;
  kind: TermbaseKind;
  beforeTargetFragment: string;
};

export type ExtractTmLexicalTermInput = {
  sourceText: string;
  beforeTarget: string;
  afterTarget: string;
  direction: TermbaseDirection;
  promptReferences?: readonly TmLexicalTermReference[] | null;
  existingTermbase?: readonly TermbaseEntry[];
};

const MAX_PROMOTE_SOURCE_SCALARS = Math.min(40, TERMBASE_LIMITS.source.max);
const MAX_PROMOTE_TARGET_SCALARS = Math.min(48, TERMBASE_LIMITS.target.max);
const MAX_PROMOTE_CJK_SCALARS = 20;
const MAX_PROMOTE_LATIN_WORDS = 6;
const MAX_SHORT_SOURCE_CJK_SCALARS = 16;
const MAX_SHORT_SOURCE_LATIN_WORDS = 5;
const MAX_REWRITE_RATIO = 0.6;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const SENTENCE_PUNCT_RE = /[。！？!?；;\n\r]/u;
const PURE_NUMBER_OR_PUNCT_RE = /^[\d\s\p{P}\p{S}]+$/u;
const NOISE_ONLY_RE = /[\s\p{P}\p{S}]+/gu;
const HAS_HAN_RE = /\p{Script=Han}/u;
const NON_CJK_WORD = String.raw`(?!\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul})[\p{L}\p{N}_]`;
const NON_CJK_WORD_CHAR_RE = new RegExp(`^${NON_CJK_WORD}$`, 'u');
const NON_CJK_WORD_START_RE = new RegExp(`^${NON_CJK_WORD}`, 'u');
const NON_CJK_WORD_END_RE = new RegExp(`${NON_CJK_WORD}$`, 'u');
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const QUOTED_SPAN_RE = /《([^《》\n]{1,40})》|「([^「」\n]{1,40})」|『([^『』\n]{1,40})』|“([^“”\n]{1,50})”|"([^"\n]{1,50})"/gu;

const ENGLISH_FUNCTION_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is',
  'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'were', 'with',
]);

const NON_SPEAKER_LABELS = new Set([
  'note', 'notes', 'tip', 'tips', 'warning', 'caution', 'summary', 'example', 'examples',
  'effect', 'effects', 'description', 'details', 'title', 'time', 'date', 'location',
  'condition', 'target', 'step', 'steps', 'reason', 'result', 'conclusion', 'source',
  'translation', 'context', 'reference', 'references', 'status', 'type', 'kind', 'mode',
  '注意', '提示', '警告', '说明', '效果', '简介', '备注', '总结', '示例', '例子',
  '标题', '时间', '日期', '地点', '条件', '目标', '步骤', '原因', '结果', '结论',
  '原文', '译文', '参考', '状态', '类型', '模式', '来源',
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scalarCount(text: string): number {
  return Array.from(text).length;
}

function stripNoise(text: string): string {
  return text.replace(NOISE_ONLY_RE, '').toLowerCase();
}

function buildSurfaceRegExp(needle: string, global = false): RegExp {
  const before = NON_CJK_WORD_START_RE.test(needle) ? `(?<!${NON_CJK_WORD})` : '';
  const after = NON_CJK_WORD_END_RE.test(needle) ? `(?!${NON_CJK_WORD})` : '';
  return new RegExp(`${before}${escapeRegExp(needle)}${after}`, global ? 'giu' : 'iu');
}

function surfaceMatchInText(haystack: string, needle: string): string | null {
  if (!haystack || !needle) return null;
  const hit = buildSurfaceRegExp(needle, false).exec(haystack);
  return hit ? hit[0] : null;
}

function utf16ToScalarIndex(text: string, utf16Index: number): number {
  let scalars = 0;
  for (let i = 0; i < utf16Index && i < text.length; scalars += 1) {
    i += text.codePointAt(i)! > 0xffff ? 2 : 1;
  }
  return scalars;
}

function findScalarSpans(text: string, needle: string): { start: number; end: number; text: string }[] {
  if (!text || !needle) return [];
  const spans: { start: number; end: number; text: string }[] = [];
  for (const hit of text.matchAll(buildSurfaceRegExp(needle, true))) {
    const start = utf16ToScalarIndex(text, hit.index!);
    const matched = hit[0]!;
    spans.push({ start, end: start + scalarCount(matched), text: matched });
  }
  return spans;
}

function isLatinWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch === '-' || ch === "'" || ch === '’' || NON_CJK_WORD_CHAR_RE.test(ch);
}

function hasScatteredInteriorMatch(oldText: string, newText: string): boolean {
  const oldClean = oldText.trim();
  const newClean = newText.trim();
  if (!oldClean || !newClean) return false;

  const oldWords = oldClean.split(/\s+/u).filter(Boolean);
  const newWords = newClean.split(/\s+/u).filter(Boolean);
  if (oldWords.length >= 4 && newWords.length >= 4) {
    const newSet = new Set(newWords.map(w => w.toLowerCase()));
    let shared = 0;
    for (const w of oldWords) {
      if (newSet.has(w.toLowerCase())) shared += 1;
    }
    if (shared >= 3) return true;
  }

  // For CJK-heavy spans, check whether an interior run of >= 6 non-space scalars appears in both.
  const oldCompact = Array.from(oldClean.replace(/\s+/gu, ''));
  const newCompact = newClean.replace(/\s+/gu, '');
  if (oldCompact.length >= 8 && scalarCount(newCompact) >= 8) {
    for (let i = 1; i + 6 < oldCompact.length; i += 1) {
      const sub = oldCompact.slice(i, i + 6).join('');
      if (newCompact.includes(sub)) return true;
    }
  }
  return false;
}

function isValidTermSide(value: string, maxScalars: number): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes('\u0000') || LONE_SURROGATE.test(trimmed)) return false;
  if (PURE_NUMBER_OR_PUNCT_RE.test(trimmed)) return false;
  if (SENTENCE_PUNCT_RE.test(trimmed) || trimmed.endsWith('.')) return false;
  if (trimmed.includes(', ') || trimmed.includes('，')) return false;
  const len = scalarCount(trimmed);
  if (len < 1 || len > maxScalars) return false;
  if (HAS_HAN_RE.test(trimmed)) {
    if (len > MAX_PROMOTE_CJK_SCALARS) return false;
  } else {
    const words = trimmed.split(/\s+/u).filter(Boolean);
    if (words.length > MAX_PROMOTE_LATIN_WORDS) return false;
    if (words.length === 1 && len < 2) return false;
  }
  return true;
}

function isShortTermSegment(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes('\n') || SENTENCE_PUNCT_RE.test(trimmed) || trimmed.endsWith('.')) return false;
  if (trimmed.includes(', ') || trimmed.includes('，')) return false;
  if (PURE_NUMBER_OR_PUNCT_RE.test(trimmed)) return false;
  const len = scalarCount(trimmed);
  if (HAS_HAN_RE.test(trimmed)) {
    return len >= 1 && len <= MAX_SHORT_SOURCE_CJK_SCALARS;
  }
  const words = trimmed.split(/\s+/u).filter(Boolean);
  return len >= 2 && len <= MAX_PROMOTE_SOURCE_SCALARS && words.length <= MAX_SHORT_SOURCE_LATIN_WORDS;
}

type LineSpan = { lineIndex: number; start: number; end: number; text: string };

function splitLinesWithScalarOffsets(text: string): LineSpan[] {
  const out: LineSpan[] = [];
  const parts = text.split(/\r?\n/u);
  let cursor = 0;
  let lineIndex = 0;
  let rawCursor = 0;
  for (const part of parts) {
    const partScalars = scalarCount(part);
    if (part.trim().length > 0) {
      out.push({ lineIndex, start: cursor, end: cursor + partScalars, text: part });
      lineIndex += 1;
    }
    rawCursor += part.length;
    cursor += partScalars;
    if (text.startsWith('\r\n', rawCursor)) {
      rawCursor += 2;
      cursor += 2;
    } else if (text[rawCursor] === '\n') {
      rawCursor += 1;
      cursor += 1;
    }
  }
  return out;
}

function extractSpeakerSpan(line: LineSpan): { start: number; end: number; label: string } | null {
  const raw = line.text;
  if (raw.includes('://')) return null;
  const colonIdx = raw.search(/[:：]/u);
  if (colonIdx <= 0) return null;
  if (!raw.slice(colonIdx + 1).trim()) return null;
  let startUtf16 = 0;
  while (startUtf16 < colonIdx && /\s/u.test(raw[startUtf16]!)) startUtf16 += 1;
  let endUtf16 = colonIdx;
  while (endUtf16 > startUtf16 && /\s/u.test(raw[endUtf16 - 1]!)) endUtf16 -= 1;
  const pairs: readonly [string, string][] = [['【', '】'], ['[', ']'], ['「', '」'], ['『', '』']];
  for (const [open, close] of pairs) {
    if (
      endUtf16 - startUtf16 > open.length + close.length
      && raw.slice(startUtf16, startUtf16 + open.length) === open
      && raw.slice(endUtf16 - close.length, endUtf16) === close
    ) {
      startUtf16 += open.length;
      endUtf16 -= close.length;
      break;
    }
  }
  const label = raw.slice(startUtf16, endUtf16).trim();
  if (!label || PURE_NUMBER_OR_PUNCT_RE.test(label) || NON_SPEAKER_LABELS.has(label.toLowerCase())) return null;
  if (!isValidTermSide(label, MAX_PROMOTE_TARGET_SCALARS)) return null;
  const start = line.start + utf16ToScalarIndex(raw, startUtf16);
  const end = line.start + utf16ToScalarIndex(raw, endUtf16);
  return { start, end, label };
}

function extractHeadingSpan(line: LineSpan): { start: number; end: number; text: string } | null {
  const m = HEADING_RE.exec(line.text);
  if (!m) return null;
  const headingText = m[2]!.trim();
  if (!headingText) return null;
  const utf16Start = line.text.indexOf(headingText, m[1]!.length);
  if (utf16Start < 0) return null;
  const start = line.start + utf16ToScalarIndex(line.text, utf16Start);
  return { start, end: start + scalarCount(headingText), text: headingText };
}

function extractQuotedInnerSpans(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  for (const match of text.matchAll(QUOTED_SPAN_RE)) {
    const inner = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? '').trim();
    if (!inner || !isValidTermSide(inner, MAX_PROMOTE_TARGET_SCALARS)) continue;
    const fullStart = match.index!;
    const innerOffset = match[0]!.indexOf(inner);
    if (innerOffset < 0) continue;
    const start = utf16ToScalarIndex(text, fullStart + innerOffset);
    out.push({ start, end: start + scalarCount(inner), text: inner });
  }
  return out;
}

/**
 * Compares a pre-edit/model translation (`beforeTarget`) with the user's edited and TM-confirmed
 * translation (`afterTarget`) to detect a single clean lexical/phrase edit that can be promoted
 * into the local in-memory termbase (`wuwaterm-termbase-v1`).
 *
 * Returns `null` when the change looks like a whole-sentence rewrite, scattered multi-edit,
 * punctuation/whitespace-only tweak, oversized phrase, unaligned prose change, or an entry
 * already present in `existingTermbase`.
 */
export function extractTmLexicalTermCandidate(
  input: ExtractTmLexicalTermInput,
): TmLexicalTermCandidate | null {
  const source = input.sourceText.trim();
  const before = input.beforeTarget.trim();
  const after = input.afterTarget.trim();
  if (!source || !before || !after || before === after) return null;
  if (source.includes('\n\n') || before.includes('\n\n') || after.includes('\n\n')) return null;
  if (
    source.includes('\u0000') || before.includes('\u0000') || after.includes('\u0000')
    || LONE_SURROGATE.test(source) || LONE_SURROGATE.test(before) || LONE_SURROGATE.test(after)
  ) {
    return null;
  }
  if (stripNoise(before) === stripNoise(after)) return null;

  const bChars = Array.from(before);
  const aChars = Array.from(after);
  const minLen = Math.min(bChars.length, aChars.length);

  let prefix = 0;
  while (prefix < minLen && bChars[prefix] === aChars[prefix]) prefix += 1;

  let suffix = 0;
  while (
    prefix + suffix < minLen
    && bChars[bChars.length - 1 - suffix] === aChars[aChars.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const rawOldStart = prefix;
  const rawOldEnd = bChars.length - suffix;
  const rawNewEnd = aChars.length - suffix;
  const delta = aChars.length - bChars.length;
  const rawOld = bChars.slice(rawOldStart, rawOldEnd).join('');
  const rawNew = aChars.slice(rawOldStart, rawNewEnd).join('');

  // Expand raw edit outward to whole Latin/alphanumeric word boundaries when a Latin word was split.
  let expStart = rawOldStart;
  let expOldEnd = rawOldEnd;
  let expNewEnd = rawNewEnd;
  const touchesLatinLeft =
    isLatinWordChar(bChars[rawOldStart])
    || isLatinWordChar(aChars[rawOldStart])
    || (rawOldStart > 0 && isLatinWordChar(bChars[rawOldStart - 1]) && isLatinWordChar(bChars[rawOldEnd]));
  if (touchesLatinLeft) {
    while (expStart > 0 && isLatinWordChar(bChars[expStart - 1])) expStart -= 1;
  }
  const touchesLatinRight =
    (rawOldEnd > rawOldStart && isLatinWordChar(bChars[rawOldEnd - 1]))
    || (rawNewEnd > rawOldStart && isLatinWordChar(aChars[rawNewEnd - 1]))
    || (rawOldEnd < bChars.length && isLatinWordChar(bChars[rawOldEnd]) && rawOldStart > 0 && isLatinWordChar(bChars[rawOldStart - 1]));
  if (touchesLatinRight) {
    while (expOldEnd < bChars.length && expNewEnd < aChars.length && isLatinWordChar(bChars[expOldEnd])) {
      expOldEnd += 1;
      expNewEnd += 1;
    }
  }
  const expOld = bChars.slice(expStart, expOldEnd).join('').trim();
  const expNew = aChars.slice(expStart, expNewEnd).join('').trim();

  const existing = input.existingTermbase ?? [];

  const finalize = (
    rawSource: string,
    rawTarget: string,
    beforeFragment: string,
    kind: TermbaseKind,
    isShortSegment: boolean,
  ): TmLexicalTermCandidate | null => {
    const candSource = rawSource.trim();
    const candTarget = rawTarget.trim();
    const oldFrag = beforeFragment.trim();
    if (!oldFrag || candTarget === oldFrag) return null;
    if (!isValidTermSide(candSource, MAX_PROMOTE_SOURCE_SCALARS)) return null;
    if (!isValidTermSide(candTarget, MAX_PROMOTE_TARGET_SCALARS)) return null;
    if (!isShortSegment) {
      const unchangedScalars = prefix + suffix;
      const changedOldLen = rawOldEnd - rawOldStart;
      const changedNewLen = rawNewEnd - rawOldStart;
      if (unchangedScalars < 3) return null;
      if (bChars.length >= 16 && (changedOldLen / bChars.length > MAX_REWRITE_RATIO || changedNewLen / aChars.length > MAX_REWRITE_RATIO)) {
        return null;
      }
      if (hasScatteredInteriorMatch(rawOld, rawNew)) return null;
    }
    if (findMatchingTermbaseEntry(existing, { source: candSource, target: candTarget, direction: input.direction })) {
      return null;
    }
    return {
      source: candSource,
      target: candTarget,
      direction: input.direction,
      kind,
      beforeTargetFragment: oldFrag,
    };
  };

  const enclosingReplacement = (spanStart: number, spanEnd: number): { oldText: string; newText: string } | null => {
    if (spanStart > rawOldStart || rawOldEnd > spanEnd) return null;
    const newEnd = spanEnd + delta;
    if (spanStart < 0 || newEnd <= spanStart || newEnd > aChars.length) return null;
    const oldText = bChars.slice(spanStart, spanEnd).join('');
    const newText = aChars.slice(spanStart, newEnd).join('');
    return { oldText, newText };
  };

  // Strategy 1: Prompt references from model translation (or review findings) whose target span encloses the edit.
  if (Array.isArray(input.promptReferences) && input.promptReferences.length > 0) {
    for (const ref of input.promptReferences) {
      if (ref.kind === 'memory_reference') continue;
      const refSource = (ref.source || (input.direction === 'en' ? ref.zh : ref.en)).trim();
      const refTarget = (input.direction === 'en' ? ref.en : ref.zh).trim();
      if (!refSource || !refTarget) continue;
      if (!surfaceMatchInText(source, refSource)) continue;
      for (const span of findScalarSpans(before, refTarget)) {
        const rep = enclosingReplacement(span.start, span.end);
        if (!rep) continue;
        const hit = finalize(refSource, rep.newText, rep.oldText, 'preferred_term', false);
        if (hit) return hit;
      }
    }
  }

  // Strategy 2: Existing local termbase entry whose rendering in `beforeTarget` was edited to a new rendering.
  for (const entry of existing) {
    if (entry.direction !== input.direction) continue;
    if (!surfaceMatchInText(source, entry.source)) continue;
    for (const span of findScalarSpans(before, entry.target)) {
      const rep = enclosingReplacement(span.start, span.end);
      if (!rep) continue;
      const hit = finalize(entry.source, rep.newText, rep.oldText, entry.kind, false);
      if (hit) return hit;
    }
  }

  // Strategy 3: Structural alignment (speaker tags, 1-to-1 quoted/book-title spans, short headings).
  const srcLines = splitLinesWithScalarOffsets(source);
  const beforeLines = splitLinesWithScalarOffsets(before);
  if (srcLines.length > 0 && srcLines.length === beforeLines.length) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcSpeaker = extractSpeakerSpan(srcLines[i]!);
      const beforeSpeaker = extractSpeakerSpan(beforeLines[i]!);
      if (srcSpeaker && beforeSpeaker) {
        const rep = enclosingReplacement(beforeSpeaker.start, beforeSpeaker.end);
        if (rep) {
          const hit = finalize(srcSpeaker.label, rep.newText, rep.oldText, 'preferred_term', false);
          if (hit) return hit;
        }
      }
      const srcHeading = extractHeadingSpan(srcLines[i]!);
      const beforeHeading = extractHeadingSpan(beforeLines[i]!);
      if (srcHeading && beforeHeading) {
        const rep = enclosingReplacement(beforeHeading.start, beforeHeading.end);
        if (rep) {
          const hit = finalize(srcHeading.text, rep.newText, rep.oldText, 'preferred_term', srcLines.length === 1);
          if (hit) return hit;
        }
      }
    }
  }

  const srcQuotes = extractQuotedInnerSpans(source);
  const beforeQuotes = extractQuotedInnerSpans(before);
  if (srcQuotes.length === 1 && beforeQuotes.length === 1) {
    const q = beforeQuotes[0]!;
    const rep = enclosingReplacement(q.start, q.end);
    if (rep) {
      const standaloneQuote = bChars.length <= (q.end - q.start) + 2;
      const hit = finalize(srcQuotes[0]!.text, rep.newText, rep.oldText, 'preferred_term', standaloneQuote);
      if (hit) return hit;
    }
  } else if (srcLines.length > 1 && srcLines.length === beforeLines.length) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const lineSrcQuotes = extractQuotedInnerSpans(srcLines[i]!.text);
      const lineBeforeQuotes = extractQuotedInnerSpans(beforeLines[i]!.text);
      if (lineSrcQuotes.length !== 1 || lineBeforeQuotes.length !== 1) continue;
      const q = lineBeforeQuotes[0]!;
      const rep = enclosingReplacement(beforeLines[i]!.start + q.start, beforeLines[i]!.start + q.end);
      if (!rep) continue;
      const hit = finalize(lineSrcQuotes[0]!.text, rep.newText, rep.oldText, 'preferred_term', false);
      if (hit) return hit;
    }
  }

  // Strategy 4: Concise single-term / short-phrase segment.
  if (isShortTermSegment(source) && isValidTermSide(before, MAX_PROMOTE_TARGET_SCALARS) && isValidTermSide(after, MAX_PROMOTE_TARGET_SCALARS)) {
    const hit = finalize(source, after, before, 'preferred_term', true);
    if (hit) return hit;
  }

  // Strategy 5: Verbatim source surface match (`expOld` kept untranslated in `before`, or `expNew` restored verbatim from `source`).
  if (expOld && expNew) {
    const oldInSource = surfaceMatchInText(source, expOld);
    if (oldInSource && !ENGLISH_FUNCTION_WORDS.has(oldInSource.toLowerCase())) {
      const hit = finalize(oldInSource, expNew, expOld, 'preferred_term', false);
      if (hit) return hit;
    }
    const newInSource = surfaceMatchInText(source, expNew);
    if (newInSource && !ENGLISH_FUNCTION_WORDS.has(newInSource.toLowerCase())) {
      const hit = finalize(newInSource, newInSource, expOld, 'do_not_translate', false);
      if (hit) return hit;
    }
  }

  return null;
}
