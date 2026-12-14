// Pure client-side CAT segment status classification, filtering, clean-segment batch TM
// confirmation, and safe auto-propagation for identical segments.
// Zero React imports, zero third-party packages, ES2017 safe.
import type { ConsistencyScanResult } from './consistency-lqa.ts';
import { scalarLength } from './editor-coords.ts';
import { isAmbiguousMention, segmentInputs } from './long-review.ts';
import { validAlignments, type InvalidatedAlignment } from './manuscript.js';
import { core } from './segmentation.ts';
import { judgedReport, type StructureView } from './structure-layer.ts';
import { applySegmentSuggestionResult, segmentParagraphs, type TmSegment } from './tm-segment.ts';
import {
  MAX_TM_ENTRIES,
  TM_FORMAT,
  TM_LIMITS,
  TM_ORIGIN_HUMAN,
  TM_SCHEMA_VERSION,
  TranslationMemoryError,
  confirmTranslationMemoryEntry,
  mergeTranslationMemoryEntries,
  serializeTranslationMemory,
  tmNow,
  type TmConfirmCandidate,
  type TmDirection,
  type TmEntry,
} from './translation-memory.ts';
import {
  scalarOffset,
  type Alignment,
  type Draft,
  type PairView,
  type ScalarOffset,
  type SemanticState,
  type Snapshot,
  type Span,
  type Splice,
} from './workbench-model.ts';

export const SEGMENT_FILTER_KINDS = ['all', 'untranslated', 'issues', 'dirty', 'confirmed'] as const;
export type SegmentFilterKind = (typeof SEGMENT_FILTER_KINDS)[number];

export type SegmentFilterCounts = Record<SegmentFilterKind, number>;

export type SegmentStatusRow = {
  index: number;
  sourceText: string;
  targetText: string;
  prevSource: string | null;
  nextSource: string | null;
  sourceSpan: Span;
  targetSpan: Span | null;
  aligned: boolean;
  untranslated: boolean;
  hasL1Issue: boolean;
  hasTermIssue: boolean;
  hasConsistencyIssue: boolean;
  hasIssue: boolean;
  l1Count: number;
  termCount: number;
  consistencyCount: number;
  dirty: boolean;
  tmConfirmed: boolean;
  manuallyEdited: boolean;
  finished: boolean;
  eligibleForBatchConfirm: boolean;
};

export type SegmentFilterBuildInput = {
  draft: Draft;
  layer1?: readonly StructureView[] | null;
  consistencyScan?: ConsistencyScanResult | null;
  latestReport?: Snapshot | null;
  semantic?: Pick<SemanticState, 'results' | 'placed' | 'decisions' | 'long'> | null;
  pairViews?: readonly PairView[] | null;
  tmEntries?: readonly TmEntry[] | null;
  manuallyEditedSegments?: readonly number[] | ReadonlySet<number> | null;
};

export type AutoPropagateSkipReason =
  | 'origin'
  | 'source_mismatch'
  | 'already_matches'
  | 'manually_edited'
  | 'already_confirmed'
  | 'locked_finished'
  | 'semantic_decided'
  | 'unaligned'
  | 'multi_paragraph_target'
  | 'gap_occupied'
  | 'whitespace_alignment';

export type AutoPropagateSkippedSegment = {
  segmentIndex: number;
  reason: AutoPropagateSkipReason;
};

export type AutoPropagateDraftResult = {
  draft: Draft;
  invalidated: InvalidatedAlignment[];
  singleSplice: Splice | null;
  applied: number;
  appliedSegments: number[];
  skippedEdited: number;
  skippedConfirmed: number;
  skippedUnaligned: number;
  skippedSegments: AutoPropagateSkippedSegment[];
};

export type BatchConfirmTmResult = {
  entries: TmEntry[];
  batchEntries: TmEntry[];
  added: number;
  updated: number;
  confirmedIndices: number[];
  skippedInvalid: { index: number; error: string }[];
  stoppedError: 'list_full' | 'list_too_large' | null;
};

type AlignedParagraphSlot = {
  index: number;
  source: TmSegment;
  sourceText: string;
  targetText: string;
  sourceSpan: Span;
  targetSpan: Span | null;
  aligned: boolean;
  targetCoreStart: ScalarOffset | null;
  targetCoreEnd: ScalarOffset | null;
};

function tmExactKey(direction: TmDirection, sourceText: string, targetText: string): string {
  return `${direction}\u0000${sourceText.trim()}\u0000${targetText.trim()}`;
}

function buildTmConfirmedSet(entries: readonly TmEntry[] | null | undefined): Set<string> {
  const set = new Set<string>();
  if (!entries || entries.length === 0) return set;
  for (const entry of entries) {
    set.add(tmExactKey(entry.direction, entry.source_text, entry.target_text));
  }
  return set;
}

function toIndexSet(input: readonly number[] | ReadonlySet<number> | null | undefined): ReadonlySet<number> {
  if (!input) return new Set<number>();
  if (input instanceof Set) return input;
  return new Set<number>(input);
}

function locateExactAlignment(
  sourceChars: readonly string[],
  seg: TmSegment,
  alignments: readonly Alignment[],
): Alignment | null {
  let matched: Alignment | null = null;
  for (let i = 0; i < alignments.length; i += 1) {
    const entry = alignments[i]!;
    const [eCoreStart, eCoreEnd] = core(sourceChars, entry.source.start, entry.source.end);
    if (eCoreStart < seg.coreEnd && eCoreEnd > seg.coreStart) {
      if (matched !== null) return null;
      if (eCoreStart !== seg.coreStart || eCoreEnd !== seg.coreEnd) return null;
      matched = entry;
    }
  }
  return matched;
}

/**
 * Extracts deterministic paragraph-level segment slots with verified target alignment.
 * Mirrors `tm-segment.ts` alignment safety: refuses positional guessing when multi-paragraph
 * target count disagrees with source without explicit alignments.
 */
function extractAlignedParagraphSlots(draft: Draft): AlignedParagraphSlot[] {
  const sourceSegments = segmentParagraphs(draft.source);
  const total = sourceSegments.length;
  if (total === 0) return [];

  const targetSegments = segmentParagraphs(draft.target);
  const effectiveAlignments =
    draft.alignments && draft.alignments.length > 0 && validAlignments(draft.alignments, draft.source, draft.target)
      ? draft.alignments
      : null;

  if (effectiveAlignments !== null) {
    const sourceChars = Array.from(draft.source);
    const targetChars = Array.from(draft.target);
    return sourceSegments.map((seg, index): AlignedParagraphSlot => {
      const sourceSpan: Span = { start: seg.coreStart, end: seg.coreEnd, text: seg.text };
      const align = locateExactAlignment(sourceChars, seg, effectiveAlignments);
      if (!align) {
        return {
          index,
          source: seg,
          sourceText: seg.text,
          targetText: '',
          sourceSpan,
          targetSpan: null,
          aligned: false,
          targetCoreStart: null,
          targetCoreEnd: null,
        };
      }
      if (align.target === null) {
        return {
          index,
          source: seg,
          sourceText: seg.text,
          targetText: '',
          sourceSpan,
          targetSpan: null,
          aligned: true,
          targetCoreStart: null,
          targetCoreEnd: null,
        };
      }
      const [tCoreStart, tCoreEnd] = core(targetChars, align.target.start, align.target.end);
      if (tCoreStart >= tCoreEnd) {
        return {
          index,
          source: seg,
          sourceText: seg.text,
          targetText: '',
          sourceSpan,
          targetSpan: null,
          aligned: false,
          targetCoreStart: null,
          targetCoreEnd: null,
        };
      }
      const targetText = targetChars.slice(tCoreStart, tCoreEnd).join('');
      return {
        index,
        source: seg,
        sourceText: seg.text,
        targetText,
        sourceSpan,
        targetSpan: { start: scalarOffset(tCoreStart), end: scalarOffset(tCoreEnd), text: targetText },
        aligned: true,
        targetCoreStart: scalarOffset(tCoreStart),
        targetCoreEnd: scalarOffset(tCoreEnd),
      };
    });
  }

  if (total === 1) {
    const seg = sourceSegments[0]!;
    const sourceSpan: Span = { start: seg.coreStart, end: seg.coreEnd, text: seg.text };
    const tChars = Array.from(draft.target);
    if (!draft.target.trim()) {
      return [{
        index: 0,
        source: seg,
        sourceText: seg.text,
        targetText: '',
        sourceSpan,
        targetSpan: null,
        aligned: true,
        targetCoreStart: null,
        targetCoreEnd: null,
      }];
    }
    const [tCoreStart, tCoreEnd] = core(tChars, 0, tChars.length);
    const targetText = tChars.slice(tCoreStart, tCoreEnd).join('');
    return [{
      index: 0,
      source: seg,
      sourceText: seg.text,
      targetText,
      sourceSpan,
      targetSpan: { start: scalarOffset(tCoreStart), end: scalarOffset(tCoreEnd), text: targetText },
      aligned: true,
      targetCoreStart: scalarOffset(tCoreStart),
      targetCoreEnd: scalarOffset(tCoreEnd),
    }];
  }

  // Multi-paragraph without explicit alignments.
  const exactPositional = targetSegments.length === total;
  const allBlankTarget = targetSegments.length === 0;
  return sourceSegments.map((seg, index): AlignedParagraphSlot => {
    const sourceSpan: Span = { start: seg.coreStart, end: seg.coreEnd, text: seg.text };
    if (exactPositional) {
      const tSeg = targetSegments[index]!;
      return {
        index,
        source: seg,
        sourceText: seg.text,
        targetText: tSeg.text,
        sourceSpan,
        targetSpan: { start: tSeg.coreStart, end: tSeg.coreEnd, text: tSeg.text },
        aligned: true,
        targetCoreStart: tSeg.coreStart,
        targetCoreEnd: tSeg.coreEnd,
      };
    }
    return {
      index,
      source: seg,
      sourceText: seg.text,
      targetText: '',
      sourceSpan,
      targetSpan: null,
      aligned: allBlankTarget,
      targetCoreStart: null,
      targetCoreEnd: null,
    };
  });
}

/**
 * Finds all slot indices whose `[sourceSpan.start, sourceSpan.end)` overlaps `[start, end)` via binary search.
 * Slots are strictly ordered by non-overlapping `sourceSpan.start`.
 */
function overlappingSourceSlots(slots: readonly AlignedParagraphSlot[], start: number, end: number): number[] {
  const n = slots.length;
  if (n === 0 || end <= start) return [];
  let lo = 0;
  let hi = n - 1;
  let first = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (slots[mid]!.sourceSpan.end > start) {
      first = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  const matched: number[] = [];
  for (let i = first; i < n; i += 1) {
    const slot = slots[i]!;
    if (slot.sourceSpan.start >= end) break;
    if (slot.sourceSpan.end > start) matched.push(i);
  }
  return matched;
}

/** Finds all aligned slot indices whose target span overlaps `[start, end)`. */
function overlappingTargetSlots(
  alignedTargetSlots: readonly { index: number; start: number; end: number }[],
  start: number,
  end: number,
): number[] {
  const n = alignedTargetSlots.length;
  if (n === 0 || end <= start) return [];
  let lo = 0;
  let hi = n - 1;
  let first = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (alignedTargetSlots[mid]!.end > start) {
      first = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  const matched: number[] = [];
  for (let i = first; i < n; i += 1) {
    const entry = alignedTargetSlots[i]!;
    if (entry.start >= end) break;
    if (entry.end > start) matched.push(entry.index);
  }
  return matched;
}

function buildSortedTargetSlotIndex(slots: readonly AlignedParagraphSlot[]): { index: number; start: number; end: number }[] {
  const list: { index: number; start: number; end: number }[] = [];
  for (const slot of slots) {
    if (slot.targetSpan) {
      list.push({ index: slot.index, start: slot.targetSpan.start, end: slot.targetSpan.end });
    }
  }
  list.sort((a, b) => a.start - b.start || a.end - b.end);
  return list;
}

/**
 * Classifies every paragraph segment in `draft` across all CAT statuses in O(N + M + F):
 * untranslated, Layer 1 / Term / Consistency LQA alerts, dirty/stale review state,
 * TM confirmation status, manual edit state, and batch-confirm eligibility.
 */
export function buildSegmentStatusRows(input: SegmentFilterBuildInput): SegmentStatusRow[] {
  const { draft } = input;
  const slots = extractAlignedParagraphSlots(draft);
  const count = slots.length;
  if (count === 0) return [];

  const targetIndex = buildSortedTargetSlotIndex(slots);
  const tmConfirmedSet = buildTmConfirmedSet(input.tmEntries);
  const manuallyEditedSet = toIndexSet(input.manuallyEditedSegments);

  const l1Counts = new Array<number>(count).fill(0);
  const termCounts = new Array<number>(count).fill(0);
  const consistencyCounts = new Array<number>(count).fill(0);
  const dirtyFlags = new Array<boolean>(count).fill(false);
  const finishedFlags = new Array<boolean>(count).fill(false);
  const pairUntranslatedFlags = new Array<boolean>(count).fill(false);

  // 1. Layer 1 structure findings.
  if (input.layer1 && input.layer1.length > 0) {
    for (const view of input.layer1) {
      const res = view.result;
      if (!res || (res.findings.length === 0 && res.omitted === 0)) continue;
      if (res.omitted > 0) {
        for (const idx of overlappingSourceSlots(slots, view.sourceStart, view.sourceEnd)) {
          l1Counts[idx] += res.omitted;
        }
      }
      for (const finding of res.findings) {
        let hits: number[] = [];
        if (finding.source_span) {
          hits = overlappingSourceSlots(slots, finding.source_span.start, finding.source_span.end);
        }
        if (hits.length === 0 && finding.target_span) {
          hits = overlappingTargetSlots(targetIndex, finding.target_span.start, finding.target_span.end);
        }
        if (hits.length === 0) {
          hits = overlappingSourceSlots(slots, view.sourceStart, view.sourceEnd);
        }
        for (const idx of hits) l1Counts[idx] += 1;
      }
    }
  }

  // 2. Term review findings (short mode `latestReport` + long mode `semantic.long.records`).
  const latest = input.latestReport;
  if (latest?.trusted && latest.direction === draft.direction) {
    const exactMatch = latest.source === draft.source && latest.target === draft.target;
    if (exactMatch) {
      const clean = judgedReport(latest.report);
      for (const finding of clean.report.findings) {
        if (finding.verdict === 'verified_constraint') continue;
        const hits = overlappingSourceSlots(slots, finding.source_span.start, finding.source_span.end);
        for (const idx of hits) termCounts[idx] += 1;
      }
    } else {
      // Short-mode report existed, then draft was edited -> mark changed segments as dirty.
      const prevSourceParas = segmentParagraphs(latest.source);
      const prevTargetParas = segmentParagraphs(latest.target);
      for (let i = 0; i < count; i += 1) {
        const slot = slots[i]!;
        const oldS = prevSourceParas[i]?.text;
        const oldT = prevTargetParas[i]?.text;
        if (oldS !== slot.sourceText || (slot.aligned && oldT !== slot.targetText)) {
          dirtyFlags[i] = true;
        }
      }
    }
  }

  const longState = input.semantic?.long;
  if (longState && longState.records.length > 0) {
    const inputs = segmentInputs(draft).items;
    const completedSet = new Set<number>(longState.progress.completed);
    for (let rIdx = 0; rIdx < longState.records.length; rIdx += 1) {
      const rec = longState.records[rIdx];
      const segItem = inputs[rIdx];
      if (!rec || !segItem) continue;
      const pairStart = segItem.pair.source.core_start;
      const pairEnd = segItem.pair.source.core_end;
      const coveredSlots = overlappingSourceSlots(slots, pairStart, pairEnd);
      if (completedSet.has(rIdx)) {
        for (const idx of coveredSlots) finishedFlags[idx] = true;
      }
      if (rec.result && rec.result.findings.length > 0) {
        for (const finding of rec.result.findings) {
          if (isAmbiguousMention(finding) || finding.verdict === 'verified_constraint') continue;
          const docStart = pairStart + finding.source[0];
          const docEnd = pairStart + finding.source[1];
          const hits = overlappingSourceSlots(slots, docStart, docEnd);
          const targets = hits.length > 0 ? hits : coveredSlots;
          for (const idx of targets) termCounts[idx] += 1;
        }
      }
    }
  }

  // 3. Cross-segment consistency LQA findings.
  if (input.consistencyScan && input.consistencyScan.issues.length > 0) {
    for (const issue of input.consistencyScan.issues) {
      const hitSet = new Set<number>();
      if (issue.kind === 'source_rendering_inconsistency') {
        for (const variant of issue.variants) {
          for (const occ of variant.occurrences) {
            if (occ.sourceSpan) {
              for (const idx of overlappingSourceSlots(slots, occ.sourceSpan.start, occ.sourceSpan.end)) {
                hitSet.add(idx);
              }
            } else if (occ.segmentIndex >= 0 && occ.segmentIndex < count) {
              hitSet.add(occ.segmentIndex);
            }
          }
        }
      } else {
        for (const seg of issue.segments) {
          if (seg.sourceSpan) {
            for (const idx of overlappingSourceSlots(slots, seg.sourceSpan.start, seg.sourceSpan.end)) {
              hitSet.add(idx);
            }
          } else if (seg.segmentIndex >= 0 && seg.segmentIndex < count) {
            hitSet.add(seg.segmentIndex);
          }
        }
      }
      for (const idx of hitSet) consistencyCounts[idx] += 1;
    }
  }

  // 4. Semantic dirty / stale / PairView status signals.
  if (input.pairViews && input.pairViews.length > 0) {
    for (const view of input.pairViews) {
      const covered = overlappingSourceSlots(slots, view.pair.source.core_start, view.pair.source.core_end);
      if (view.pair.status === 'untranslated') {
        for (const idx of covered) pairUntranslatedFlags[idx] = true;
      }
      const isDirtyView = view.edited || view.record?.state === 'stale';
      if (isDirtyView) {
        for (const idx of covered) dirtyFlags[idx] = true;
      }
      if (view.record?.finished) {
        for (const idx of covered) finishedFlags[idx] = true;
      }
    }
  }

  if (input.semantic?.placed && input.semantic.placed.length > 0) {
    const resultsById = new Map(input.semantic.results.map(r => [r.id, r]));
    for (const placed of input.semantic.placed) {
      if (!placed.stale) continue;
      let hits: number[] = [];
      if (placed.live.source_span) {
        hits = overlappingSourceSlots(slots, placed.live.source_span.start, placed.live.source_span.end);
      } else if (placed.live.target_span) {
        hits = overlappingTargetSlots(targetIndex, placed.live.target_span.start, placed.live.target_span.end);
      } else {
        const res = resultsById.get(placed.resultId);
        if (res) {
          hits = overlappingSourceSlots(slots, res.region.source.start, res.region.source.end);
        }
      }
      for (const idx of hits) dirtyFlags[idx] = true;
    }
  }

  return slots.map((slot, i): SegmentStatusRow => {
    const prevSource = i > 0 ? slots[i - 1]!.sourceText : null;
    const nextSource = i + 1 < count ? slots[i + 1]!.sourceText : null;
    const hasTargetText = slot.targetText.trim().length > 0;
    const untranslated = (slot.aligned && !hasTargetText) || pairUntranslatedFlags[i]!;
    const l1Count = l1Counts[i]!;
    const termCount = termCounts[i]!;
    const consistencyCount = consistencyCounts[i]!;
    const hasL1Issue = l1Count > 0;
    const hasTermIssue = termCount > 0;
    const hasConsistencyIssue = consistencyCount > 0;
    const hasIssue = hasL1Issue || hasTermIssue || hasConsistencyIssue;
    const dirty = dirtyFlags[i]!;
    const tmConfirmed =
      slot.aligned
      && hasTargetText
      && tmConfirmedSet.has(tmExactKey(draft.direction, slot.sourceText, slot.targetText));
    const withinTmLimits =
      scalarLength(slot.sourceText) <= TM_LIMITS.source.max
      && scalarLength(slot.targetText) <= TM_LIMITS.target.max;
    const eligibleForBatchConfirm =
      slot.aligned
      && hasTargetText
      && !untranslated
      && !hasIssue
      && !tmConfirmed
      && withinTmLimits;

    return {
      index: slot.index,
      sourceText: slot.sourceText,
      targetText: slot.targetText,
      prevSource,
      nextSource,
      sourceSpan: slot.sourceSpan,
      targetSpan: slot.targetSpan,
      aligned: slot.aligned,
      untranslated,
      hasL1Issue,
      hasTermIssue,
      hasConsistencyIssue,
      hasIssue,
      l1Count,
      termCount,
      consistencyCount,
      dirty,
      tmConfirmed,
      manuallyEdited: manuallyEditedSet.has(slot.index),
      finished: finishedFlags[i]!,
      eligibleForBatchConfirm,
    };
  });
}

/** O(N) count summary across all 5 CAT filter chips. */
export function countSegmentStatuses(rows: readonly SegmentStatusRow[]): SegmentFilterCounts {
  const counts: SegmentFilterCounts = {
    all: rows.length,
    untranslated: 0,
    issues: 0,
    dirty: 0,
    confirmed: 0,
  };
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.untranslated) counts.untranslated += 1;
    if (row.hasIssue) counts.issues += 1;
    if (row.dirty) counts.dirty += 1;
    if (row.tmConfirmed) counts.confirmed += 1;
  }
  return counts;
}

/** Filters segment rows by status chip plus optional case-insensitive substring query on source or target. */
export function filterSegmentRows(
  rows: readonly SegmentStatusRow[],
  filter: SegmentFilterKind,
  query = '',
): SegmentStatusRow[] {
  const needle = query.trim().toLowerCase();
  const out: SegmentStatusRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (filter === 'untranslated' && !row.untranslated) continue;
    if (filter === 'issues' && !row.hasIssue) continue;
    if (filter === 'dirty' && !row.dirty) continue;
    if (filter === 'confirmed' && !row.tmConfirmed) continue;
    if (needle) {
      const hitSource = row.sourceText.toLowerCase().includes(needle);
      const hitTarget = row.targetText.length > 0 && row.targetText.toLowerCase().includes(needle);
      if (!hitSource && !hitTarget) continue;
    }
    out.push(row);
  }
  return out;
}

/** Picks segments from the visible list that are translated, aligned, alert-free, and not yet confirmed in TM. */
export function selectBatchConfirmEligible(visibleRows: readonly SegmentStatusRow[]): SegmentStatusRow[] {
  return visibleRows.filter(row => row.eligibleForBatchConfirm);
}

/**
 * Batch-confirms eligible segments into the TM library while strictly reusing `confirmTranslationMemoryEntry`
 * for single-entry validation and `mergeTranslationMemoryEntries` / `serializeTranslationMemory` for the
 * 10,000-entry and 8 MiB caps. Never bypasses validation or overflows caps.
 */
export function batchConfirmSegmentsToTm(
  existingEntries: readonly TmEntry[],
  segments: readonly SegmentStatusRow[],
  options: {
    direction: TmDirection;
    termsDbRevision?: string | null;
    gameVersion?: string | null;
    now?: Date;
  },
): BatchConfirmTmResult {
  const now = options.now ?? new Date();
  const eligible = selectBatchConfirmEligible(segments);
  if (eligible.length === 0) {
    return {
      entries: [...existingEntries],
      batchEntries: [],
      added: 0,
      updated: 0,
      confirmedIndices: [],
      skippedInvalid: [],
      stoppedError: null,
    };
  }

  const existingCount = existingEntries.length;
  let batchEntries: TmEntry[] = [];
  const confirmedIndices: number[] = [];
  const skippedInvalid: { index: number; error: string }[] = [];
  let added = 0;
  let updated = 0;
  let stoppedError: 'list_full' | 'list_too_large' | null = null;

  for (const seg of eligible) {
    const candidate: TmConfirmCandidate = {
      sourceText: seg.sourceText,
      targetText: seg.targetText,
      direction: options.direction,
      prevSource: seg.prevSource,
      nextSource: seg.nextSource,
      origin: TM_ORIGIN_HUMAN,
      termsDbRevision: options.termsDbRevision ?? null,
      gameVersion: options.gameVersion ?? null,
    };
    // Validate each candidate through the single authoritative TM confirmation gate.
    const single = confirmTranslationMemoryEntry(batchEntries, candidate, now);
    if (single.status === 'invalid') {
      if (single.error === 'list_full' || single.error === 'list_too_large') {
        stoppedError = single.error;
        break;
      }
      skippedInvalid.push({ index: seg.index, error: single.error });
      continue;
    }
    if (single.status === 'added' && existingCount + single.entries.length > MAX_TM_ENTRIES) {
      // Check against existing entries accurately when near MAX_TM_ENTRIES.
      const probe = confirmTranslationMemoryEntry(existingEntries, candidate, now);
      if (probe.status === 'invalid') {
        if (probe.error === 'list_full' || probe.error === 'list_too_large') {
          stoppedError = probe.error;
          break;
        }
        skippedInvalid.push({ index: seg.index, error: probe.error });
        continue;
      }
    }
    batchEntries = single.entries;
    if (single.status === 'added') added += 1;
    else updated += 1;
    confirmedIndices.push(seg.index);
  }

  if (batchEntries.length === 0) {
    return {
      entries: [...existingEntries],
      batchEntries: [],
      added: 0,
      updated: 0,
      confirmedIndices: [],
      skippedInvalid,
      stoppedError,
    };
  }

  try {
    const merged = mergeTranslationMemoryEntries(existingEntries, batchEntries);
    return {
      entries: merged,
      batchEntries,
      added,
      updated,
      confirmedIndices,
      skippedInvalid,
      stoppedError,
    };
  } catch (cause) {
    // Fallback to exact sequential confirmation when approaching entry count or byte cap so valid
    // prefix entries are still kept cleanly and the exact cap error is reported.
    if (
      cause instanceof TranslationMemoryError
      && (cause.code === 'tm_too_many_entries' || cause.code === 'tm_too_large')
    ) {
      let currentEntries = [...existingEntries];
      const acceptedBatch: TmEntry[] = [];
      const acceptedIndices: number[] = [];
      let seqAdded = 0;
      let seqUpdated = 0;
      let capError: 'list_full' | 'list_too_large' = cause.code === 'tm_too_large' ? 'list_too_large' : 'list_full';

      for (const seg of eligible) {
        const candidate: TmConfirmCandidate = {
          sourceText: seg.sourceText,
          targetText: seg.targetText,
          direction: options.direction,
          prevSource: seg.prevSource,
          nextSource: seg.nextSource,
          origin: TM_ORIGIN_HUMAN,
          termsDbRevision: options.termsDbRevision ?? null,
          gameVersion: options.gameVersion ?? null,
        };
        const res = confirmTranslationMemoryEntry(currentEntries, candidate, now);
        if (res.status === 'invalid') {
          if (res.error === 'list_full' || res.error === 'list_too_large') {
            capError = res.error;
            break;
          }
          continue;
        }
        currentEntries = res.entries;
        acceptedBatch.push(res.entry);
        acceptedIndices.push(seg.index);
        if (res.status === 'added') seqAdded += 1;
        else seqUpdated += 1;
      }

      // Ensure final serialization stays strictly valid.
      if (acceptedBatch.length > 0) {
        serializeTranslationMemory({
          format: TM_FORMAT,
          schema_version: TM_SCHEMA_VERSION,
          exported_at: tmNow(now),
          entries: currentEntries,
        });
      }

      return {
        entries: currentEntries,
        batchEntries: acceptedBatch,
        added: seqAdded,
        updated: seqUpdated,
        confirmedIndices: acceptedIndices,
        skippedInvalid,
        stoppedError: capError,
      };
    }
    throw cause;
  }
}

// ---- Manual edit tracking for Safe Auto-Propagate ----

/** Appends unique sorted segment indices to `priorEdited`. */
export function markSegmentIndicesEdited(
  priorEdited: readonly number[],
  indices: readonly number[],
): number[] {
  if (indices.length === 0) return priorEdited.length === 0 ? [] : [...priorEdited];
  const next = new Set<number>(priorEdited);
  for (const idx of indices) {
    if (Number.isInteger(idx) && idx >= 0) next.add(idx);
  }
  return [...next].sort((a, b) => a - b);
}

/**
 * Determines which target paragraph segment indices were manually edited by a user target edit.
 * Bulk pasting a full multi-paragraph draft into an empty target box is treated as initial draft
 * loading rather than individual manual edits so translators can still auto-propagate after loading
 * an external draft.
 */
export function detectManuallyEditedTargetSegments(
  beforeDraft: Draft,
  afterDraft: Draft,
  splice: Splice | null,
  priorEdited: readonly number[],
): number[] {
  if (beforeDraft.target === afterDraft.target) return [...priorEdited];
  const afterSlots = extractAlignedParagraphSlots(afterDraft);
  if (afterSlots.length === 0) return [];

  if (!beforeDraft.target.trim()) {
    const afterTargetParas = segmentParagraphs(afterDraft.target);
    if (afterTargetParas.length > 1) {
      return [];
    }
  }

  const next = new Set<number>(priorEdited.filter(idx => idx >= 0 && idx < afterSlots.length));
  if (splice !== null) {
    const editStart = splice.start;
    const editEnd = splice.newEnd;
    let matchedAny = false;
    for (const slot of afterSlots) {
      if (!slot.targetSpan) continue;
      // Inclusive boundary check so appending/deleting at the end of a paragraph marks that paragraph.
      if (editStart <= slot.targetSpan.end && editEnd >= slot.targetSpan.start) {
        next.add(slot.index);
        matchedAny = true;
      }
    }
    if (!matchedAny) {
      // Fallback: mark any segment whose target text actually changed relative to beforeDraft.
      const beforeSlots = extractAlignedParagraphSlots(beforeDraft);
      for (let i = 0; i < afterSlots.length; i += 1) {
        if (beforeSlots[i]?.targetText !== afterSlots[i]!.targetText) {
          next.add(afterSlots[i]!.index);
        }
      }
    }
  } else {
    const beforeSlots = extractAlignedParagraphSlots(beforeDraft);
    for (let i = 0; i < afterSlots.length; i += 1) {
      if (beforeSlots[i]?.targetText !== afterSlots[i]!.targetText) {
        next.add(afterSlots[i]!.index);
      }
    }
  }

  return [...next].sort((a, b) => a - b);
}

// ---- Safe Auto-Propagate ----

function collectLockedSemanticSegments(
  draft: Draft,
  slots: readonly AlignedParagraphSlot[],
  semantic: Pick<SemanticState, 'decisions' | 'long'> | null | undefined,
): { finished: Set<number>; semanticDecided: Set<number> } {
  const finished = new Set<number>();
  const semanticDecided = new Set<number>();
  if (!semantic) return { finished, semanticDecided };

  if (semantic.long && semantic.long.progress.completed.length > 0) {
    const items = segmentInputs(draft).items;
    for (const completedIdx of semantic.long.progress.completed) {
      const item = items[completedIdx];
      if (!item) continue;
      for (const slotIdx of overlappingSourceSlots(slots, item.pair.source.core_start, item.pair.source.core_end)) {
        finished.add(slotIdx);
      }
    }
  }

  if (semantic.decisions && semantic.decisions.length > 0) {
    const items = segmentInputs(draft).items;
    for (const decision of semantic.decisions) {
      if (decision.decision !== 'accepted' && decision.decision !== 'adjusted') continue;
      const item = items[decision.segment_index];
      if (item) {
        for (const slotIdx of overlappingSourceSlots(slots, item.pair.source.core_start, item.pair.source.core_end)) {
          semanticDecided.add(slotIdx);
        }
      } else if (decision.segment_index >= 0 && decision.segment_index < slots.length) {
        semanticDecided.add(decision.segment_index);
      }
    }
  }

  return { finished, semanticDecided };
}

/**
 * Safely propagates a confirmed segment translation to other identical-source segments in `draft`
 * that have NEVER been manually edited, confirmed in TM, marked finished, or locked by a human
 * semantic decision. Preserves paragraph/slot counts for SRT/CSV/JSON round-trip integrity and
 * returns a single atomic next `Draft`.
 */
export function applyAutoPropagateToDraft(options: {
  draft: Draft;
  sourceSegmentIndex: number;
  sourceText: string;
  targetText: string;
  tmEntries?: readonly TmEntry[] | null;
  manuallyEditedSegments?: readonly number[] | ReadonlySet<number> | null;
  semantic?: Pick<SemanticState, 'decisions' | 'long'> | null;
}): AutoPropagateDraftResult {
  const { draft, sourceSegmentIndex, sourceText, targetText } = options;
  const emptyResult: AutoPropagateDraftResult = {
    draft,
    invalidated: [],
    singleSplice: null,
    applied: 0,
    appliedSegments: [],
    skippedEdited: 0,
    skippedConfirmed: 0,
    skippedUnaligned: 0,
    skippedSegments: [],
  };

  if (!sourceText.trim() || !targetText.trim()) return emptyResult;
  const slots = extractAlignedParagraphSlots(draft);
  if (slots.length <= 1) return emptyResult;

  // Fail closed if the origin segment no longer matches the confirmed source text.
  const origin = slots[sourceSegmentIndex];
  if (!origin || origin.sourceText !== sourceText) return emptyResult;

  // Multi-paragraph replacements would break paragraph count and structured format slots (SRT/CSV/JSON).
  if (segmentParagraphs(targetText).length > 1) {
    const skippedSegments: AutoPropagateSkippedSegment[] = [];
    for (const slot of slots) {
      if (slot.index !== sourceSegmentIndex && slot.sourceText === sourceText) {
        skippedSegments.push({ segmentIndex: slot.index, reason: 'multi_paragraph_target' });
      }
    }
    return { ...emptyResult, skippedUnaligned: skippedSegments.length, skippedSegments };
  }

  const manuallyEditedSet = toIndexSet(options.manuallyEditedSegments);
  const tmConfirmedSet = buildTmConfirmedSet(options.tmEntries);
  const { finished: finishedSet, semanticDecided: semanticDecidedSet } = collectLockedSemanticSegments(
    draft,
    slots,
    options.semantic,
  );

  const eligibleSlots: AlignedParagraphSlot[] = [];
  const skippedSegments: AutoPropagateSkippedSegment[] = [];
  let skippedEdited = 0;
  let skippedConfirmed = 0;
  let skippedUnaligned = 0;

  for (const slot of slots) {
    if (slot.index === sourceSegmentIndex) continue;
    if (slot.sourceText !== sourceText) continue;

    if (!slot.aligned) {
      skippedUnaligned += 1;
      skippedSegments.push({ segmentIndex: slot.index, reason: 'unaligned' });
      continue;
    }
    if (slot.targetText === targetText) {
      skippedSegments.push({ segmentIndex: slot.index, reason: 'already_matches' });
      continue;
    }
    if (manuallyEditedSet.has(slot.index)) {
      skippedEdited += 1;
      skippedSegments.push({ segmentIndex: slot.index, reason: 'manually_edited' });
      continue;
    }
    if (slot.targetText.trim().length > 0 && tmConfirmedSet.has(tmExactKey(draft.direction, slot.sourceText, slot.targetText))) {
      skippedConfirmed += 1;
      skippedSegments.push({ segmentIndex: slot.index, reason: 'already_confirmed' });
      continue;
    }
    if (finishedSet.has(slot.index)) {
      skippedConfirmed += 1;
      skippedSegments.push({ segmentIndex: slot.index, reason: 'locked_finished' });
      continue;
    }
    if (semanticDecidedSet.has(slot.index)) {
      skippedEdited += 1;
      skippedSegments.push({ segmentIndex: slot.index, reason: 'semantic_decided' });
      continue;
    }
    eligibleSlots.push(slot);
  }

  if (eligibleSlots.length === 0) {
    return {
      ...emptyResult,
      skippedEdited,
      skippedConfirmed,
      skippedUnaligned,
      skippedSegments,
    };
  }

  const hasExplicitAlignments = draft.alignments !== null && draft.alignments.length > 0;

  // Fast O(N + L) path for plain multi-paragraph drafts (and cleared-alignment drafts with exact paragraph parity):
  // replaces all eligible target paragraph cores in a single forward pass preserving all separators and slot count.
  if (!hasExplicitAlignments) {
    const tParas = segmentParagraphs(draft.target);
    if (tParas.length !== slots.length) {
      for (const slot of eligibleSlots) {
        skippedUnaligned += 1;
        skippedSegments.push({ segmentIndex: slot.index, reason: 'unaligned' });
      }
      return {
        ...emptyResult,
        skippedEdited,
        skippedConfirmed,
        skippedUnaligned,
        skippedSegments,
      };
    }

    const tChars = Array.from(draft.target);
    const parts: string[] = [];
    const appliedSegments: number[] = [];
    let cursor = 0;
    let singleSplice: Splice | null = null;
    const repLen = scalarLength(targetText);

    for (const slot of eligibleSlots) {
      const tSeg = tParas[slot.index]!;
      if (tSeg.coreStart < cursor) continue;
      parts.push(tChars.slice(cursor, tSeg.coreStart).join(''), targetText);
      cursor = tSeg.coreEnd;
      appliedSegments.push(slot.index);
      if (appliedSegments.length === 1) {
        singleSplice = {
          start: tSeg.coreStart,
          oldEnd: tSeg.coreEnd,
          newEnd: scalarOffset(tSeg.coreStart + repLen),
        };
      } else {
        singleSplice = null;
      }
    }
    parts.push(tChars.slice(cursor).join(''));

    if (appliedSegments.length === 0) {
      return {
        ...emptyResult,
        skippedEdited,
        skippedConfirmed,
        skippedUnaligned,
        skippedSegments,
      };
    }

    return {
      draft: { ...draft, target: parts.join('') },
      invalidated: [],
      singleSplice,
      applied: appliedSegments.length,
      appliedSegments,
      skippedEdited,
      skippedConfirmed,
      skippedUnaligned,
      skippedSegments,
    };
  }

  // Explicit-alignments path (including structured SRT/CSV/JSON with partial or empty target slots):
  // apply right-to-left via `applySegmentSuggestionResult` so earlier offsets remain exact and gaps fill safely.
  const sourceSegments = segmentParagraphs(draft.source);
  let currentTarget = draft.target;
  let currentAlignments: Alignment[] | null = draft.alignments;
  const allInvalidated: InvalidatedAlignment[] = [];
  const appliedSegments: number[] = [];
  let singleSplice: Splice | null = null;

  for (let i = eligibleSlots.length - 1; i >= 0; i -= 1) {
    const slot = eligibleSlots[i]!;
    const outcome = applySegmentSuggestionResult(currentTarget, sourceSegments, slot.index, targetText, {
      source: draft.source,
      alignments: currentAlignments,
    });
    if (!outcome.applied) {
      skippedUnaligned += 1;
      const reason: AutoPropagateSkipReason =
        outcome.reason === 'target_gap_occupied'
          ? 'gap_occupied'
          : outcome.reason === 'whitespace_target_alignment'
            ? 'whitespace_alignment'
            : 'unaligned';
      skippedSegments.push({ segmentIndex: slot.index, reason });
      continue;
    }
    currentTarget = outcome.target;
    currentAlignments = outcome.alignments;
    if (outcome.invalidated.length > 0) allInvalidated.push(...outcome.invalidated);
    appliedSegments.push(slot.index);
    if (appliedSegments.length === 1) {
      singleSplice = outcome.splice;
    } else {
      singleSplice = null;
    }
  }

  if (appliedSegments.length === 0) {
    return {
      ...emptyResult,
      skippedEdited,
      skippedConfirmed,
      skippedUnaligned,
      skippedSegments,
    };
  }

  // Fail closed if explicit alignments ever became invalid.
  if (currentAlignments !== null && currentAlignments.length > 0 && !validAlignments(currentAlignments, draft.source, currentTarget)) {
    return {
      ...emptyResult,
      skippedEdited,
      skippedConfirmed,
      skippedUnaligned: skippedUnaligned + appliedSegments.length,
      skippedSegments,
    };
  }

  appliedSegments.sort((a, b) => a - b);
  return {
    draft: { ...draft, target: currentTarget, alignments: currentAlignments },
    invalidated: allInvalidated,
    singleSplice,
    applied: appliedSegments.length,
    appliedSegments,
    skippedEdited,
    skippedConfirmed,
    skippedUnaligned,
    skippedSegments,
  };
}
