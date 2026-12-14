// Pure, zero-LLM client-side cross-segment consistency LQA scanner, safe deterministic
// one-click propagator, and session official-term collision helper.
// Zero third-party libraries, zero React imports; compiles under tsconfig ES2017 target.
import {
  extractSegmentRenderingCandidates,
  type EstablishedRenderingPromptRef,
  type ExtractedRenderingCandidate,
} from './document-anchor.ts';
import { segmentInputs, spliceTargetSpan, type RuntimeRecord } from './long-review.ts';
import { remapForSplice, validAlignments, type InvalidatedAlignment } from './manuscript.js';
import { alignmentsLeaveGaps } from './segmentation.ts';
import type { TermbaseDirection, TermbaseEntry } from './termbase.ts';
import {
  HAS_HAN_RE,
  buildSurfaceRegExp,
  cleanControlText,
  findScalarSpans,
  scalarCount,
  surfaceMatchInText,
} from './text-surface-helpers.ts';
import { segmentParagraphs } from './tm-segment.ts';
import {
  scalarOffset,
  type Draft,
  type PromptReferenceRecord,
  type ScalarOffset,
  type Snapshot,
  type Span,
  type Splice,
} from './workbench-model.ts';

// ---- Official-term session collision helpers (shared by Consistency LQA & MyTerms UI) ----

export type KnownOfficialTerm = {
  zh: string;
  en: string;
  /** Optional matched surface in a specific direction when distinct from `zh`/`en`. */
  source?: string;
  direction?: TermbaseDirection;
};

export type OfficialTermIndex = {
  byDirection: {
    en: Map<string, KnownOfficialTerm>;
    zh: Map<string, KnownOfficialTerm>;
  };
  terms: readonly KnownOfficialTerm[];
};

export type SessionOfficialTermSources = {
  reports?: readonly Pick<Snapshot, 'direction' | 'report'>[] | null;
  longRecords?: readonly Pick<RuntimeRecord, 'direction' | 'result' | 'report'>[] | null;
  documentPromptReference?: Pick<PromptReferenceRecord, 'references'> | null;
  segmentPromptReferences?: Readonly<Record<number, Pick<PromptReferenceRecord, 'references'>>> | null;
  lookupMatches?: readonly { zh: string; en: string }[] | null;
};

const EMPTY_OFFICIAL_INDEX: OfficialTermIndex = {
  byDirection: { en: new Map(), zh: new Map() },
  terms: [],
};

// ES2017-safe punctuation/symbol ranges: strictly excludes letters, digits, superscripts/subscripts,
// Roman numerals/fractions (U+2150–U+218F), enclosed alphanumerics (U+2460–U+24FF), Dingbat circled
// digits (U+2776–U+2793), and CJK numerals/iteration marks.
const PUNCT_OR_SYMBOL_RUN_RE = /[\u0021-\u002F\u003A-\u0040\u005B-\u0060\u007B-\u007E\u00A1-\u00A9\u00AB-\u00B1\u00B4\u00B6-\u00B8\u00BB\u00BF\u00D7\u00F7\u2000-\u206F\u20A0-\u20CF\u2190-\u21FF\u2500-\u26FF\u2700-\u2775\u2794-\u27BF\u3000-\u3004\u3008-\u3020\u3030\u303D-\u303F\uFE10-\uFE19\uFE30-\uFE6B\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65\uFFE0-\uFFEE]+/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

function collisionKey(surface: string): string {
  return cleanControlText(surface).trim().toLowerCase();
}

function isOfficialTermIndex(value: OfficialTermIndex | readonly KnownOfficialTerm[]): value is OfficialTermIndex {
  return !Array.isArray(value) && typeof value === 'object' && value !== null && 'byDirection' in value;
}

/** Builds a fast O(1) lookup index of known official terms keyed by direction and casefolded surface. */
export function buildOfficialTermIndex(terms: readonly KnownOfficialTerm[] | null | undefined): OfficialTermIndex {
  if (!terms || terms.length === 0) return EMPTY_OFFICIAL_INDEX;
  const enMap = new Map<string, KnownOfficialTerm>();
  const zhMap = new Map<string, KnownOfficialTerm>();
  const deduped: KnownOfficialTerm[] = [];
  const seenPairs = new Set<string>();

  for (const raw of terms) {
    const zh = cleanControlText(raw.zh ?? '').trim();
    const en = cleanControlText(raw.en ?? '').trim();
    const source = raw.source ? cleanControlText(raw.source).trim() : '';
    if (!zh && !en && !source) continue;
    const term: KnownOfficialTerm = {
      zh,
      en,
      ...(source ? { source } : {}),
      ...(raw.direction ? { direction: raw.direction } : {}),
    };
    const pairKey = `${zh.toLowerCase()}\u0000${en.toLowerCase()}\u0000${source.toLowerCase()}`;
    if (!seenPairs.has(pairKey)) {
      seenPairs.add(pairKey);
      deduped.push(term);
    }
    if (zh) {
      const k = zh.toLowerCase();
      const prev = enMap.get(k);
      if (!prev || (!prev.en && en)) enMap.set(k, term);
    }
    if (en) {
      const k = en.toLowerCase();
      const prev = zhMap.get(k);
      if (!prev || (!prev.zh && zh)) zhMap.set(k, term);
    }
    if (source && raw.direction) {
      const targetMap = raw.direction === 'en' ? enMap : zhMap;
      const k = source.toLowerCase();
      if (!targetMap.has(k)) targetMap.set(k, term);
    }
  }

  return {
    byDirection: { en: enMap, zh: zhMap },
    terms: deduped,
  };
}

/**
 * Extracts known official dictionary terms already present in the current workbench session
 * (term review reports, long-manuscript records, translation `prompt_references` of official kinds,
 * and quick official term lookup results). Sends zero network requests and touches no Core API.
 */
export function collectSessionOfficialTerms(sources: SessionOfficialTermSources): OfficialTermIndex {
  const collected: KnownOfficialTerm[] = [];

  if (sources.reports && sources.reports.length > 0) {
    for (let i = sources.reports.length - 1; i >= 0; i -= 1) {
      const snap = sources.reports[i];
      if (!snap?.report?.findings) continue;
      for (const finding of snap.report.findings) {
        if (!Array.isArray(finding.candidates) || finding.candidates.length === 0) continue;
        for (const cand of finding.candidates) {
          collected.push({ zh: cand.zh, en: cand.en });
        }
        const spanText = finding.source_span?.text?.trim();
        if (spanText) {
          const first = finding.candidates[0]!;
          collected.push({ zh: first.zh, en: first.en, source: spanText, direction: snap.direction });
        }
      }
    }
  }

  if (sources.longRecords && sources.longRecords.length > 0) {
    for (const rec of sources.longRecords) {
      const compactFindings = rec?.result?.findings;
      if (Array.isArray(compactFindings)) {
        for (const finding of compactFindings) {
          if (!Array.isArray(finding.candidates)) continue;
          for (const cand of finding.candidates) {
            collected.push({ zh: cand.zh, en: cand.en });
          }
        }
      }
      const fullFindings = rec?.report?.findings;
      if (Array.isArray(fullFindings)) {
        for (const finding of fullFindings) {
          if (!Array.isArray(finding.candidates) || finding.candidates.length === 0) continue;
          for (const cand of finding.candidates) {
            collected.push({ zh: cand.zh, en: cand.en });
          }
          const spanText = finding.source_span?.text?.trim();
          if (spanText && rec.direction) {
            const first = finding.candidates[0]!;
            collected.push({ zh: first.zh, en: first.en, source: spanText, direction: rec.direction });
          }
        }
      }
    }
  }

  const pushPromptRefRecord = (record: Pick<PromptReferenceRecord, 'references'> | null | undefined) => {
    const items = record?.references?.items;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (item.kind !== 'locked_term' && item.kind !== 'dictionary_reference') continue;
      const src = item.source?.trim() ?? '';
      let direction: TermbaseDirection | undefined;
      if (src) {
        const lower = src.toLowerCase();
        if (item.zh && lower === item.zh.trim().toLowerCase()) direction = 'en';
        else if (item.en && lower === item.en.trim().toLowerCase()) direction = 'zh';
        else direction = HAS_HAN_RE.test(src) ? 'en' : 'zh';
      }
      collected.push({
        zh: item.zh ?? '',
        en: item.en ?? '',
        ...(src ? { source: src, direction } : {}),
      });
    }
  };

  pushPromptRefRecord(sources.documentPromptReference);
  if (sources.segmentPromptReferences) {
    for (const key of Object.keys(sources.segmentPromptReferences)) {
      pushPromptRefRecord(sources.segmentPromptReferences[Number(key)]);
    }
  }

  if (sources.lookupMatches && sources.lookupMatches.length > 0) {
    for (const match of sources.lookupMatches) {
      collected.push({ zh: match.zh, en: match.en });
    }
  }

  return buildOfficialTermIndex(collected);
}

/**
 * Checks whether a personal termbase entry collides with a known official dictionary term
 * for the same direction (case-insensitive, surrounding whitespace trimmed — mirroring Core's
 * official-precedence collision gate).
 */
export function findOfficialTermCollision(
  entry: Pick<TermbaseEntry, 'source' | 'direction'>,
  officialTerms: OfficialTermIndex | readonly KnownOfficialTerm[] | null | undefined,
): KnownOfficialTerm | null {
  if (!officialTerms) return null;
  const key = collisionKey(entry.source);
  if (!key) return null;
  const index = isOfficialTermIndex(officialTerms) ? officialTerms : buildOfficialTermIndex(officialTerms);
  return index.byDirection[entry.direction].get(key) ?? null;
}

/** Returns the official target rendering for `direction` (`en` -> English, `zh` -> Chinese). */
export function officialTargetForDirection(term: KnownOfficialTerm, direction: TermbaseDirection): string {
  return (direction === 'en' ? term.en : term.zh).trim();
}

// ---- Normalization helpers ----

/** Normalizes a source surface for cross-segment grouping (trimmed, collapsed spaces, casefolded). */
export function normalizeSourceKey(text: string): string {
  return cleanControlText(text).trim().replace(WHITESPACE_RUN_RE, ' ').toLowerCase();
}

/**
 * Normalizes a target rendering for substantive inequality checks: ignores case,
 * punctuation/symbol-only differences, and leading/trailing/repeated whitespace.
 */
export function normalizeTargetKey(text: string): string {
  const cleaned = cleanControlText(text).trim();
  if (!cleaned) return '';
  const stripped = cleaned
    .replace(PUNCT_OR_SYMBOL_RUN_RE, ' ')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim()
    .toLowerCase();
  return stripped || cleaned.replace(WHITESPACE_RUN_RE, ' ').toLowerCase();
}

// ---- Consistency LQA types ----

export type ConsistencySegment = {
  index: number;
  source: string;
  target: string;
  sourceStart: ScalarOffset;
  sourceEnd: ScalarOffset;
  targetStart: ScalarOffset;
  targetEnd: ScalarOffset;
  promptReferences?: readonly EstablishedRenderingPromptRef[] | null;
};

export type RenderingVariantOccurrence = {
  segmentIndex: number;
  /** Distinct raw rendering surfaces observed in this segment for this variant. */
  surfaces: string[];
  count: number;
  sourceSpan: Span | null;
  targetSpan: Span | null;
};

export type RenderingVariant = {
  key: string;
  display: string;
  count: number;
  segmentIndices: number[];
  occurrences: RenderingVariantOccurrence[];
};

export type SourceInconsistencyIssue = {
  kind: 'source_rendering_inconsistency';
  id: string;
  source: string;
  sourceKey: string;
  variants: RenderingVariant[];
  segmentIndices: number[];
};

export type TermbaseDriftSegment = {
  segmentIndex: number;
  sourceSpan: Span | null;
  targetSpan: Span | null;
  /** Structurally extracted rendering(s) for this source surface in this segment, if any. */
  observedRenderings: string[];
};

export type TermbaseDriftIssue = {
  kind: 'termbase_drift';
  id: string;
  entryId: string;
  source: string;
  rawTarget: string;
  expectedTarget: string;
  entryKind: TermbaseEntry['kind'];
  segmentIndices: number[];
  segments: TermbaseDriftSegment[];
};

export type ConsistencyIssue = SourceInconsistencyIssue | TermbaseDriftIssue;

export type ConsistencyScanOptions = {
  termbaseEntries?: readonly TermbaseEntry[];
  officialTerms?: OfficialTermIndex | readonly KnownOfficialTerm[] | null;
  segmentPromptReferences?: Readonly<Record<number, Pick<PromptReferenceRecord, 'sourceText' | 'references'>>> | null;
};

export type ConsistencyScanResult = {
  issues: ConsistencyIssue[];
  inconsistencies: SourceInconsistencyIssue[];
  termbaseDrifts: TermbaseDriftIssue[];
  scannedSegments: number;
};

export type ConsistencyPropagationRequest =
  | {
      kind: 'source_rendering_inconsistency';
      source: string;
      chosenTarget: string;
      segmentIndices?: readonly number[];
    }
  | {
      kind: 'termbase_drift';
      entryId: string;
      source: string;
      rawTarget: string;
      expectedTarget: string;
      entryKind: TermbaseEntry['kind'];
      segmentIndices?: readonly number[];
    };

export type ConsistencySkippedReason =
  | 'missing_segment'
  | 'already_matches'
  | 'not_found'
  | 'ambiguous'
  | 'overlap';

export type ConsistencySkippedSegment = {
  segmentIndex: number;
  reason: ConsistencySkippedReason;
};

export type ConsistencySegmentPatch = {
  segmentIndex: number;
  docSpan: Span;
  replacement: string;
  oldSurface: string;
};

export type ConsistencyPropagationPlan = {
  patches: ConsistencySegmentPatch[];
  appliedSegments: number[];
  skippedSegments: ConsistencySkippedSegment[];
};

export type ConsistencyPropagationResult = {
  applied: number;
  skipped: number;
  appliedSegments: number[];
  skippedSegments: ConsistencySkippedSegment[];
};

// ---- Segment extraction ----

type PromptRefLookup = {
  byIndex: Readonly<Record<number, Pick<PromptReferenceRecord, 'sourceText' | 'references'>>>;
  bySourceText: Map<string, readonly EstablishedRenderingPromptRef[]>;
};

function buildPromptRefLookup(
  records: Readonly<Record<number, Pick<PromptReferenceRecord, 'sourceText' | 'references'>>> | null | undefined,
): PromptRefLookup | null {
  if (!records) return null;
  const bySourceText = new Map<string, readonly EstablishedRenderingPromptRef[]>();
  const numericKeys = Object.keys(records)
    .map(key => Number(key))
    .filter(num => Number.isFinite(num))
    .sort((a, b) => a - b);
  for (const key of numericKeys) {
    const rec = records[key];
    if (rec && rec.references?.items?.length && !bySourceText.has(rec.sourceText)) {
      bySourceText.set(rec.sourceText, rec.references.items);
    }
  }
  return { byIndex: records, bySourceText };
}

function resolvePromptRefsForSegment(
  sourceText: string,
  index: number,
  lookup: PromptRefLookup | null,
): readonly EstablishedRenderingPromptRef[] | null {
  if (!lookup) return null;
  const direct = lookup.byIndex[index];
  if (direct && direct.sourceText === sourceText && direct.references?.items?.length) {
    return direct.references.items;
  }
  return lookup.bySourceText.get(sourceText) ?? null;
}

/**
 * Extracts translated `(source, target)` segments with exact document-level Unicode scalar spans.
 * Preserves 1-to-1 paragraph granularity when paragraphs align (even under the 2,000-char API
 * chunk ceiling) and honors explicit alignments when present.
 */
export function extractConsistencySegments(
  draft: Draft,
  options: Pick<ConsistencyScanOptions, 'segmentPromptReferences'> = {},
): ConsistencySegment[] {
  if (!draft.source.trim() || !draft.target.trim()) return [];
  const refLookup = buildPromptRefLookup(options.segmentPromptReferences);

  if (!draft.alignments || draft.alignments.length === 0) {
    const sParas = segmentParagraphs(draft.source);
    const tParas = segmentParagraphs(draft.target);
    if (sParas.length > 0 && sParas.length === tParas.length) {
      const out: ConsistencySegment[] = [];
      for (let i = 0; i < sParas.length; i += 1) {
        const sp = sParas[i]!;
        const tp = tParas[i]!;
        if (!sp.text.trim() || !tp.text.trim()) continue;
        out.push({
          index: i,
          source: sp.text,
          target: tp.text,
          sourceStart: sp.coreStart,
          sourceEnd: sp.coreEnd,
          targetStart: tp.coreStart,
          targetEnd: tp.coreEnd,
          promptReferences: resolvePromptRefsForSegment(sp.text, i, refLookup),
        });
      }
      return out;
    }
  } else if (
    validAlignments(draft.alignments, draft.source, draft.target)
    && !alignmentsLeaveGaps(draft.source, draft.target, draft.alignments)
  ) {
    const out: ConsistencySegment[] = [];
    for (let i = 0; i < draft.alignments.length; i += 1) {
      const align = draft.alignments[i]!;
      if (!align.target) continue;
      if (!align.source.text.trim() || !align.target.text.trim()) continue;
      out.push({
        index: i,
        source: align.source.text,
        target: align.target.text,
        sourceStart: align.source.start,
        sourceEnd: align.source.end,
        targetStart: align.target.start,
        targetEnd: align.target.end,
        promptReferences: resolvePromptRefsForSegment(align.source.text, i, refLookup),
      });
    }
    return out;
  }

  const { items } = segmentInputs(draft);
  const out: ConsistencySegment[] = [];
  for (const item of items) {
    if (item.pair.status !== 'ready') continue;
    if (!item.sourceCore.trim() || !item.targetCore.trim()) continue;
    out.push({
      index: item.pair.index,
      source: item.sourceCore,
      target: item.targetCore,
      sourceStart: item.range.source_start,
      sourceEnd: item.range.source_end,
      targetStart: item.range.target_start,
      targetEnd: item.range.target_end,
      promptReferences: resolvePromptRefsForSegment(item.sourceCore, item.pair.index, refLookup),
    });
  }
  return out;
}

// ---- Core 0-LLM Consistency Scanner ----

function makeDocSpan(segStart: ScalarOffset, localText: string, needle: string): Span | null {
  const hits = findScalarSpans(localText, needle);
  if (hits.length > 0) {
    const first = hits[0]!;
    return {
      start: scalarOffset(segStart + first.start),
      end: scalarOffset(segStart + first.end),
      text: first.text,
    };
  }
  const len = scalarCount(localText);
  if (len <= 0) return null;
  return {
    start: segStart,
    end: scalarOffset(segStart + len),
    text: localText,
  };
}

function segmentFallbackSpan(segStart: ScalarOffset, localText: string): Span | null {
  const len = scalarCount(localText);
  if (len <= 0) return null;
  return {
    start: segStart,
    end: scalarOffset(segStart + len),
    text: localText,
  };
}

type VariantBucket = {
  key: string;
  surfaceCounts: Map<string, { count: number; firstSeq: number }>;
  totalCount: number;
  earliestSeg: number;
  bySegment: Map<number, { surfaces: string[]; surfaceSet: Set<string>; count: number }>;
};

type SourceBucket = {
  sourceKey: string;
  sourceCounts: Map<string, { count: number; firstSeq: number }>;
  variants: Map<string, VariantBucket>;
  earliestSeg: number;
};

function bestDisplayForm(counts: ReadonlyMap<string, { count: number; firstSeq: number }>): string {
  let best = '';
  let bestCount = -1;
  let bestSeq = Number.MAX_SAFE_INTEGER;
  for (const [surface, meta] of counts.entries()) {
    if (meta.count > bestCount || (meta.count === bestCount && meta.firstSeq < bestSeq)) {
      best = surface;
      bestCount = meta.count;
      bestSeq = meta.firstSeq;
    }
  }
  return best;
}

type ExtractedCorpus = {
  sourceBuckets: Map<string, SourceBucket>;
  /** Per-segment structurally extracted target renderings keyed by `${segmentIndex}\u0000${sourceKey}`. */
  segmentObservedRenderings: Map<string, string[]>;
  /** Document-wide structurally extracted target renderings keyed by `sourceKey`. */
  docObservedRenderings: Map<string, string[]>;
};

function collectExtractedCorpus(
  segments: readonly ConsistencySegment[],
  direction: TermbaseDirection,
): ExtractedCorpus {
  const sourceBuckets = new Map<string, SourceBucket>();
  const segmentObservedRenderings = new Map<string, string[]>();
  const docObservedRenderings = new Map<string, string[]>();
  const seenSources = new Map<string, string>();
  let seq = 0;

  for (const seg of segments) {
    const rawCandidates: ExtractedRenderingCandidate[] = extractSegmentRenderingCandidates(
      {
        source: seg.source,
        target: seg.target,
        promptReferences: seg.promptReferences,
      },
      direction,
      seenSources,
      { includeKnownHits: true },
    );

    if (rawCandidates.length === 0) continue;

    // Avoid double-counting when both a prompt_ref and a structural rule emit the same source in one segment.
    const structuralSourcesInSeg = new Set<string>();
    for (const c of rawCandidates) {
      if (c.origin !== 'prompt_ref') {
        const sKey = normalizeSourceKey(c.source);
        if (sKey) structuralSourcesInSeg.add(sKey);
      }
    }

    for (const cand of rawCandidates) {
      const source = cleanControlText(cand.source).trim();
      const target = cleanControlText(cand.target).trim();
      const sourceKey = normalizeSourceKey(source);
      const targetKey = normalizeTargetKey(target);
      if (!sourceKey || !targetKey) continue;
      if (cand.origin === 'prompt_ref' && structuralSourcesInSeg.has(sourceKey)) continue;

      if (!seenSources.has(source.toLowerCase())) {
        seenSources.set(source.toLowerCase(), target);
      }

      if (cand.origin !== 'prompt_ref') {
        const segObsKey = `${seg.index}\u0000${sourceKey}`;
        let segList = segmentObservedRenderings.get(segObsKey);
        if (!segList) {
          segList = [];
          segmentObservedRenderings.set(segObsKey, segList);
        }
        if (!segList.some(existing => existing.toLowerCase() === target.toLowerCase())) {
          segList.push(target);
        }

        let docList = docObservedRenderings.get(sourceKey);
        if (!docList) {
          docList = [];
          docObservedRenderings.set(sourceKey, docList);
        }
        if (!docList.some(existing => existing.toLowerCase() === target.toLowerCase())) {
          docList.push(target);
        }
      }

      seq += 1;
      let bucket = sourceBuckets.get(sourceKey);
      if (!bucket) {
        bucket = {
          sourceKey,
          sourceCounts: new Map(),
          variants: new Map(),
          earliestSeg: seg.index,
        };
        sourceBuckets.set(sourceKey, bucket);
      }
      if (seg.index < bucket.earliestSeg) bucket.earliestSeg = seg.index;

      const sMeta = bucket.sourceCounts.get(source);
      if (sMeta) sMeta.count += 1;
      else bucket.sourceCounts.set(source, { count: 1, firstSeq: seq });

      let variant = bucket.variants.get(targetKey);
      if (!variant) {
        variant = {
          key: targetKey,
          surfaceCounts: new Map(),
          totalCount: 0,
          earliestSeg: seg.index,
          bySegment: new Map(),
        };
        bucket.variants.set(targetKey, variant);
      }
      variant.totalCount += 1;
      if (seg.index < variant.earliestSeg) variant.earliestSeg = seg.index;

      const tMeta = variant.surfaceCounts.get(target);
      if (tMeta) tMeta.count += 1;
      else variant.surfaceCounts.set(target, { count: 1, firstSeq: seq });

      let segRec = variant.bySegment.get(seg.index);
      if (!segRec) {
        segRec = {
          surfaces: [],
          surfaceSet: new Set(),
          count: 0,
        };
        variant.bySegment.set(seg.index, segRec);
      }
      segRec.count += 1;
      if (!segRec.surfaceSet.has(target)) {
        segRec.surfaceSet.add(target);
        segRec.surfaces.push(target);
      }
    }
  }

  return { sourceBuckets, segmentObservedRenderings, docObservedRenderings };
}

/**
 * Pure 0-LLM scan over already-extracted translated segments.
 * Detects:
 *  (a) Same-source cross-segment rendering inconsistencies (reusing `lib/document-anchor.ts` rules);
 *  (b) Personal termbase drift on active non-colliding entries (word-boundary for Latin, substring for CJK).
 */
export function scanConsistencySegments(
  segments: readonly ConsistencySegment[],
  direction: TermbaseDirection,
  options: ConsistencyScanOptions = {},
): ConsistencyScanResult {
  if (segments.length === 0) {
    return { issues: [], inconsistencies: [], termbaseDrifts: [], scannedSegments: 0 };
  }

  const officialIndex = options.officialTerms
    ? (isOfficialTermIndex(options.officialTerms) ? options.officialTerms : buildOfficialTermIndex(options.officialTerms))
    : EMPTY_OFFICIAL_INDEX;

  const corpus = collectExtractedCorpus(segments, direction);
  const segByIndex = new Map<number, ConsistencySegment>(segments.map(s => [s.index, s]));

  // (a) Same-source rendering inconsistencies (>= 2 substantively distinct variants).
  const inconsistencies: SourceInconsistencyIssue[] = [];
  for (const bucket of corpus.sourceBuckets.values()) {
    if (bucket.variants.size < 2) continue;

    const sourceDisplay = bestDisplayForm(bucket.sourceCounts);
    const variants: RenderingVariant[] = [];
    const allSegs = new Set<number>();

    for (const v of bucket.variants.values()) {
      const segEntries = [...v.bySegment.entries()].sort((a, b) => a[0] - b[0]);
      const segmentIndices: number[] = [];
      const occurrences: RenderingVariantOccurrence[] = [];
      for (const [segIdx, rec] of segEntries) {
        segmentIndices.push(segIdx);
        allSegs.add(segIdx);
        const seg = segByIndex.get(segIdx);
        const targetNeedle = rec.surfaces[0] ?? '';
        occurrences.push({
          segmentIndex: segIdx,
          surfaces: rec.surfaces,
          count: rec.count,
          sourceSpan: seg ? makeDocSpan(seg.sourceStart, seg.source, sourceDisplay) : null,
          targetSpan: seg ? makeDocSpan(seg.targetStart, seg.target, targetNeedle) : null,
        });
      }
      variants.push({
        key: v.key,
        display: bestDisplayForm(v.surfaceCounts),
        count: v.totalCount,
        segmentIndices,
        occurrences,
      });
    }

    variants.sort((a, b) => (b.count - a.count) || (a.segmentIndices[0]! - b.segmentIndices[0]!));
    inconsistencies.push({
      kind: 'source_rendering_inconsistency',
      id: `inconsistency:${bucket.sourceKey}`,
      source: sourceDisplay,
      sourceKey: bucket.sourceKey,
      variants,
      segmentIndices: [...allSegs].sort((a, b) => a - b),
    });
  }
  inconsistencies.sort((a, b) => (a.segmentIndices[0]! - b.segmentIndices[0]!) || a.sourceKey.localeCompare(b.sourceKey));

  // (b) Personal termbase drift on active, non-colliding entries for the current direction.
  const termbaseDrifts: TermbaseDriftIssue[] = [];
  const activeRules = resolveActiveTermbaseRules(options.termbaseEntries, direction, officialIndex);
  for (const rule of activeRules) {
    const drifted: TermbaseDriftSegment[] = [];
    const segmentIndices: number[] = [];

    for (const seg of segments) {
      if (evaluateTermbaseSegment(seg, rule) !== 'drifted') continue;
      const observed = corpus.segmentObservedRenderings.get(`${seg.index}\u0000${rule.sourceKey}`) ?? [];
      drifted.push({
        segmentIndex: seg.index,
        sourceSpan: makeDocSpan(seg.sourceStart, seg.source, rule.source),
        targetSpan: observed.length === 1
          ? makeDocSpan(seg.targetStart, seg.target, observed[0]!)
          : segmentFallbackSpan(seg.targetStart, seg.target),
        observedRenderings: [...observed],
      });
      segmentIndices.push(seg.index);
    }

    if (drifted.length > 0) {
      termbaseDrifts.push({
        kind: 'termbase_drift',
        id: `termbase:${rule.entryId}`,
        entryId: rule.entryId,
        source: rule.source,
        rawTarget: rule.rawTarget,
        expectedTarget: rule.expectedTarget,
        entryKind: rule.entryKind,
        segmentIndices,
        segments: drifted,
      });
    }
  }

  return {
    issues: [...inconsistencies, ...termbaseDrifts],
    inconsistencies,
    termbaseDrifts,
    scannedSegments: segments.length,
  };
}

type ActiveTermbaseRule = {
  entryId: string;
  source: string;
  sourceKey: string;
  rawTarget: string;
  expectedTarget: string;
  expectedKey: string;
  entryKind: TermbaseEntry['kind'];
  sourceRe: RegExp;
  expectedRe: RegExp;
  rawTargetRe: RegExp | null;
};

/**
 * Single source of truth for personal termbase entry eligibility used by both scanning
 * and propagation: filters by direction, official-term precedence, and first-wins source
 * deduplication, and resolves `do_not_translate` expected target to `source`.
 */
function resolveActiveTermbaseRules(
  entries: readonly TermbaseEntry[] | undefined,
  direction: TermbaseDirection,
  officialIndex: OfficialTermIndex,
): ActiveTermbaseRule[] {
  if (!entries || entries.length === 0) return [];
  const rules: ActiveTermbaseRule[] = [];
  const seenSources = new Set<string>();
  for (const entry of entries) {
    if (entry.direction !== direction) continue;
    const source = cleanControlText(entry.source).trim();
    const rawTarget = cleanControlText(entry.target).trim();
    if (!source || !rawTarget) continue;
    // Skip entries colliding with known official dictionary terms (Core strips them before prompt).
    if (findOfficialTermCollision({ source, direction: entry.direction }, officialIndex)) continue;
    const sourceKey = normalizeSourceKey(source);
    if (!sourceKey || seenSources.has(sourceKey)) continue;
    seenSources.add(sourceKey);

    // For `do_not_translate`, the expected surface in target is `source` itself (never a descriptive
    // note placed in `entry.target`), preventing false positives when the source term is kept verbatim.
    const expectedTarget = entry.kind === 'do_not_translate' ? source : rawTarget;
    const expectedKey = normalizeTargetKey(expectedTarget);
    if (!expectedKey) continue;

    rules.push({
      entryId: entry.id,
      source,
      sourceKey,
      rawTarget,
      expectedTarget,
      expectedKey,
      entryKind: entry.kind,
      sourceRe: buildSurfaceRegExp(source, false),
      expectedRe: buildSurfaceRegExp(expectedTarget, false),
      rawTargetRe: entry.kind === 'do_not_translate' && rawTarget !== source
        ? buildSurfaceRegExp(rawTarget, false)
        : null,
    });
  }
  return rules;
}

/**
 * Single source of truth for whether a translated segment drifts from an active termbase rule.
 */
function evaluateTermbaseSegment(
  seg: Pick<ConsistencySegment, 'source' | 'target'>,
  rule: ActiveTermbaseRule,
): 'not_applicable' | 'satisfied' | 'drifted' {
  if (!rule.sourceRe.test(seg.source)) return 'not_applicable';
  if (rule.expectedRe.test(seg.target)) return 'satisfied';
  if (rule.rawTargetRe && rule.rawTargetRe.test(seg.target)) return 'satisfied';
  return 'drifted';
}

/** Runs the full 0-LLM cross-segment consistency LQA scan directly on a workbench `Draft`. */
export function scanConsistencyLqa(
  draft: Draft,
  options: ConsistencyScanOptions = {},
): ConsistencyScanResult {
  const segments = extractConsistencySegments(draft, options);
  return scanConsistencySegments(segments, draft.direction, options);
}

// ---- Safe Deterministic One-Click Propagation ----

function spansOverlap(a: { start: number; end: number }, b: { start: number; end: number }): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * Enumerates all boundary-aware matches of `needle` in `text`, including overlapping
 * occurrences (e.g. `秧秧` inside `秧秧秧来了。`), by advancing one Unicode scalar after each hit.
 */
function findOverlappingScalarSpans(text: string, needle: string): Array<{ start: number; end: number; text: string }> {
  if (!text || !needle) return [];
  const re = buildSurfaceRegExp(needle, true);
  const out: Array<{ start: number; end: number; text: string }> = [];
  const isBmp = scalarCount(text) === text.length;
  let utf16ToScalar: Map<number, number> | null = null;
  const toScalar = (utf16Index: number): number => {
    if (isBmp) return utf16Index;
    if (!utf16ToScalar) {
      utf16ToScalar = new Map<number, number>();
      let scalar = 0;
      for (let u = 0; u < text.length; scalar += 1) {
        utf16ToScalar.set(u, scalar);
        u += text.codePointAt(u)! > 0xffff ? 2 : 1;
      }
      utf16ToScalar.set(text.length, scalar);
    }
    return utf16ToScalar.get(utf16Index) ?? scalarCount(text);
  };

  let searchFromUtf16 = 0;
  while (searchFromUtf16 <= text.length) {
    re.lastIndex = searchFromUtf16;
    const hit = re.exec(text);
    if (!hit) break;
    const matchText = hit[0]!;
    if (matchText.length === 0) break;
    const startUtf16 = hit.index;
    const startScalar = toScalar(startUtf16);
    out.push({
      start: startScalar,
      end: startScalar + scalarCount(matchText),
      text: matchText,
    });
    const step = text.codePointAt(startUtf16)! > 0xffff ? 2 : 1;
    searchFromUtf16 = startUtf16 + step;
  }

  return out;
}

function locateUniqueSafeSpan(
  seg: ConsistencySegment,
  oldSurface: string,
  replacement: string,
): { ok: true; docSpan: Span } | { ok: false; reason: ConsistencySkippedReason } {
  const candidateSpans = findOverlappingScalarSpans(seg.target, oldSurface);
  if (candidateSpans.length === 0) return { ok: false, reason: 'not_found' };

  const existingReplacementSpans = findOverlappingScalarSpans(seg.target, replacement);
  if (candidateSpans.length > 1) {
    // Filter out matches already nested inside `replacement` (e.g. "Echo" inside "Tacet Echo").
    const nonOverlapping = candidateSpans.filter(
      span => !existingReplacementSpans.some(rep => spansOverlap(span, rep)),
    );
    if (nonOverlapping.length === 0) return { ok: false, reason: 'overlap' };
    if (nonOverlapping.length > 1) return { ok: false, reason: 'ambiguous' };
    const unique = nonOverlapping[0]!;
    if (unique.text === replacement) return { ok: false, reason: 'already_matches' };
    return {
      ok: true,
      docSpan: {
        start: scalarOffset(seg.targetStart + unique.start),
        end: scalarOffset(seg.targetStart + unique.end),
        text: unique.text,
      },
    };
  }

  const only = candidateSpans[0]!;
  if (existingReplacementSpans.some(rep => spansOverlap(only, rep))) {
    return { ok: false, reason: 'overlap' };
  }
  if (only.text === replacement) return { ok: false, reason: 'already_matches' };

  return {
    ok: true,
    docSpan: {
      start: scalarOffset(seg.targetStart + only.start),
      end: scalarOffset(seg.targetStart + only.end),
      text: only.text,
    },
  };
}

/**
 * Computes an exact, deterministic propagation plan on the LIVE draft.
 * Every segment whose old rendering cannot be uniquely and safely located is skipped and
 * counted explicitly — never silently guessing or corrupting target text.
 */
export function planConsistencyPropagation(
  draft: Draft,
  request: ConsistencyPropagationRequest,
  options: ConsistencyScanOptions = {},
): ConsistencyPropagationPlan {
  const segments = extractConsistencySegments(draft, options);
  if (segments.length === 0) {
    return { patches: [], appliedSegments: [], skippedSegments: [] };
  }
  const segByIndex = new Map<number, ConsistencySegment>(segments.map(s => [s.index, s]));
  const corpus = collectExtractedCorpus(segments, draft.direction);
  const allowedSegs = request.segmentIndices ? new Set(request.segmentIndices) : null;

  const patches: ConsistencySegmentPatch[] = [];
  const appliedSegments: number[] = [];
  const skippedSegments: ConsistencySkippedSegment[] = [];

  if (request.kind === 'source_rendering_inconsistency') {
    const replacement = cleanControlText(request.chosenTarget).trim();
    if (!replacement) {
      return { patches: [], appliedSegments: [], skippedSegments: [] };
    }
    const sourceKey = normalizeSourceKey(request.source);
    const chosenKey = normalizeTargetKey(replacement);
    const bucket = corpus.sourceBuckets.get(sourceKey);
    // Require a live conflict (>= 2 variants) AND that `chosenKey` is still a live variant,
    // rejecting stale buttons rendered before edits changed or resolved the conflict.
    if (!bucket || bucket.variants.size < 2 || !bucket.variants.has(chosenKey)) {
      return { patches: [], appliedSegments: [], skippedSegments: [] };
    }

    // Collect conflicting old surfaces per segment across all variants differing from `chosenKey`.
    const oldSurfacesBySeg = new Map<number, string[]>();
    for (const [variantKey, variant] of bucket.variants.entries()) {
      if (variantKey === chosenKey) continue;
      for (const [segIdx, rec] of variant.bySegment.entries()) {
        if (allowedSegs && !allowedSegs.has(segIdx)) continue;
        let list = oldSurfacesBySeg.get(segIdx);
        if (!list) {
          list = [];
          oldSurfacesBySeg.set(segIdx, list);
        }
        for (const s of rec.surfaces) {
          if (!list.some(existing => existing.toLowerCase() === s.toLowerCase())) {
            list.push(s);
          }
        }
      }
    }

    const targetSegIndices = [...oldSurfacesBySeg.keys()].sort((a, b) => a - b);
    for (const segIdx of targetSegIndices) {
      const seg = segByIndex.get(segIdx);
      if (!seg) {
        skippedSegments.push({ segmentIndex: segIdx, reason: 'missing_segment' });
        continue;
      }
      const oldSurfaces = oldSurfacesBySeg.get(segIdx) ?? [];
      if (oldSurfaces.length !== 1) {
        skippedSegments.push({ segmentIndex: segIdx, reason: 'ambiguous' });
        continue;
      }
      const oldSurface = oldSurfaces[0]!;
      const located = locateUniqueSafeSpan(seg, oldSurface, replacement);
      if (!located.ok) {
        skippedSegments.push({ segmentIndex: segIdx, reason: located.reason });
        continue;
      }
      patches.push({
        segmentIndex: segIdx,
        docSpan: located.docSpan,
        replacement,
        oldSurface,
      });
      appliedSegments.push(segIdx);
    }

    return { patches, appliedSegments, skippedSegments };
  }

  // `termbase_drift` propagation: re-validate the live termbase entry through the exact same
  // eligibility and single-segment drift predicate used by `scanConsistencySegments`.
  const officialIndex = options.officialTerms
    ? (isOfficialTermIndex(options.officialTerms) ? options.officialTerms : buildOfficialTermIndex(options.officialTerms))
    : EMPTY_OFFICIAL_INDEX;
  const activeRules = resolveActiveTermbaseRules(options.termbaseEntries, draft.direction, officialIndex);
  const liveRule = activeRules.find(rule => rule.entryId === request.entryId);
  if (!liveRule) {
    return { patches: [], appliedSegments: [], skippedSegments: [] };
  }

  const requestedSource = cleanControlText(request.source).trim();
  const requestedRawTarget = cleanControlText(request.rawTarget).trim();
  const requestedExpected = cleanControlText(request.expectedTarget).trim();
  if (
    liveRule.source !== requestedSource
    || liveRule.rawTarget !== requestedRawTarget
    || liveRule.expectedTarget !== requestedExpected
    || liveRule.entryKind !== request.entryKind
  ) {
    return { patches: [], appliedSegments: [], skippedSegments: [] };
  }

  const replacement = liveRule.expectedTarget;
  const docObserved = (corpus.docObservedRenderings.get(liveRule.sourceKey) ?? []).filter(
    candidate => normalizeTargetKey(candidate) !== liveRule.expectedKey,
  );

  for (const seg of segments) {
    if (allowedSegs && !allowedSegs.has(seg.index)) continue;
    const verdict = evaluateTermbaseSegment(seg, liveRule);
    if (verdict === 'not_applicable') continue;
    if (verdict === 'satisfied') {
      if (allowedSegs) skippedSegments.push({ segmentIndex: seg.index, reason: 'already_matches' });
      continue;
    }

    // Tier 1: structurally extracted rendering for this source term in this exact segment.
    const segObserved = (corpus.segmentObservedRenderings.get(`${seg.index}\u0000${liveRule.sourceKey}`) ?? []).filter(
      candidate => normalizeTargetKey(candidate) !== liveRule.expectedKey,
    );
    let oldSurface: string | null = null;
    if (segObserved.length > 1) {
      skippedSegments.push({ segmentIndex: seg.index, reason: 'ambiguous' });
      continue;
    }
    if (segObserved.length === 1) {
      oldSurface = segObserved[0]!;
    } else if (liveRule.sourceKey !== liveRule.expectedKey && surfaceMatchInText(seg.target, liveRule.source)) {
      // Tier 2: untranslated source surface left verbatim in the target segment.
      oldSurface = liveRule.source;
    } else if (docObserved.length > 0) {
      // Tier 3: unambiguous document-wide structurally extracted alternate rendering present in this segment.
      const matchingDocRenderings = docObserved.filter(candidate => surfaceMatchInText(seg.target, candidate) !== null);
      if (matchingDocRenderings.length > 1) {
        skippedSegments.push({ segmentIndex: seg.index, reason: 'ambiguous' });
        continue;
      }
      if (matchingDocRenderings.length === 1) {
        oldSurface = matchingDocRenderings[0]!;
      }
    }

    if (!oldSurface) {
      skippedSegments.push({ segmentIndex: seg.index, reason: 'not_found' });
      continue;
    }

    const located = locateUniqueSafeSpan(seg, oldSurface, replacement);
    if (!located.ok) {
      skippedSegments.push({ segmentIndex: seg.index, reason: located.reason });
      continue;
    }

    patches.push({
      segmentIndex: seg.index,
      docSpan: located.docSpan,
      replacement,
      oldSurface,
    });
    appliedSegments.push(seg.index);
  }

  return { patches, appliedSegments, skippedSegments };
}

/**
 * Applies a set of non-overlapping document-level target patches from right to left so
 * earlier offsets remain exact, remapping any explicit alignments along the way.
 */
export function applyConsistencyPatchesToDraft(
  draft: Draft,
  patches: readonly ConsistencySegmentPatch[],
): {
  draft: Draft;
  invalidated: InvalidatedAlignment[];
  singleSplice: Splice | null;
  appliedCount: number;
  appliedSegments: number[];
} {
  if (patches.length === 0) {
    return { draft, invalidated: [], singleSplice: null, appliedCount: 0, appliedSegments: [] };
  }

  const ordered = [...patches].sort((a, b) => b.docSpan.start - a.docSpan.start);
  let currentTarget = draft.target;
  let currentAlignments = draft.alignments;
  const allInvalidated: InvalidatedAlignment[] = [];
  const appliedSegments: number[] = [];
  let singleSplice: Splice | null = null;
  let prevStart = Number.MAX_SAFE_INTEGER;

  for (const patch of ordered) {
    if (patch.docSpan.end > prevStart) continue;
    const out = spliceTargetSpan(currentTarget, patch.docSpan, patch.replacement);
    if (out.target === undefined) continue;
    prevStart = patch.docSpan.start;
    const remap = remapForSplice(
      currentAlignments,
      'target',
      draft.source,
      out.target,
      patch.docSpan.start,
      patch.docSpan.end,
      scalarCount(patch.replacement),
    );
    currentTarget = out.target;
    currentAlignments = remap.alignments;
    if (remap.invalidated.length > 0) allInvalidated.push(...remap.invalidated);
    appliedSegments.push(patch.segmentIndex);
    if (appliedSegments.length === 1) {
      singleSplice = {
        start: patch.docSpan.start,
        oldEnd: patch.docSpan.end,
        newEnd: out.span.end,
      };
    } else {
      singleSplice = null;
    }
  }

  if (appliedSegments.length === 0) {
    return { draft, invalidated: [], singleSplice: null, appliedCount: 0, appliedSegments: [] };
  }

  appliedSegments.sort((a, b) => a - b);
  return {
    draft: { ...draft, target: currentTarget, alignments: currentAlignments },
    invalidated: allInvalidated,
    singleSplice,
    appliedCount: appliedSegments.length,
    appliedSegments,
  };
}
