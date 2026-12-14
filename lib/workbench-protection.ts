// The v6 runtime side of the manuscript container (contracts/manuscript-v6/SPEC.md):
// turning a live structured skeleton into a persisted format envelope, verifying
// one when a file is reopened, and carrying paragraph protection across edits.
// Pure functions over plain values; zero React imports.
import { sourceSlotsSha256, textSha256, validFormatEnvelope } from './manuscript.js';
import type { Direction, FormatEnvelopeV6, ParagraphProtectionEntry } from './workbench-model.ts';
import { parseCsv, parseSrt, parseStructuredJson, parseTsv, type StructuredFormatEnvelope } from './structured-formats.ts';
import { diffSplice } from './semantic-run.js';
import { segmentParagraphs } from './tm-segment.ts';

/** The `source-target` language pair of the app's Direction, which names the target language. */
export function languageDirectionOf(direction: Direction): 'en-zh' | 'zh-en' {
  return direction === 'en' ? 'zh-en' : 'en-zh';
}

/** The envelope a structured skeleton is persisted as. `raw` is the exact imported file text (BOM included). */
export function formatEnvelopeOf(envelope: StructuredFormatEnvelope, raw: string): FormatEnvelopeV6 {
  return {
    kind: envelope.kind,
    raw,
    columns: envelope.kind === 'csv' || envelope.kind === 'tsv'
      ? { source: envelope.sourceColIndex, target: envelope.targetColIndex >= 0 ? envelope.targetColIndex : null }
      : null,
    raw_sha256: textSha256(raw),
    slot_count: envelope.slotCount,
    source_slots_sha256: sourceSlotsSha256(envelope.sourceSlots),
  };
}

/** Why a stored envelope could not be turned back into a skeleton. */
export type FormatEnvelopeRejection = 'raw_sha256' | 'parse' | 'slot_count' | 'source_slots_sha256';

export type FormatEnvelopeRestore =
  | { status: 'absent' }
  | { status: 'restored'; envelope: FormatEnvelopeV6; structured: StructuredFormatEnvelope }
  | { status: 'rejected'; reason: FormatEnvelopeRejection };

/**
 * Re-parses a stored envelope with its recorded kind and columns and checks both digests and the slot count. The shape was
 * already checked by the container reader; anything that does not reproduce exactly is rejected here, so the caller can keep
 * the bilingual manuscript and disable only the original-format export skeleton.
 */
export function restoreFormatEnvelope(stored: unknown): FormatEnvelopeRestore {
  if (stored === null || stored === undefined) return { status: 'absent' };
  if (!validFormatEnvelope(stored)) return { status: 'rejected', reason: 'parse' };
  const envelope = stored as FormatEnvelopeV6;
  if (textSha256(envelope.raw) !== envelope.raw_sha256) return { status: 'rejected', reason: 'raw_sha256' };
  let structured: StructuredFormatEnvelope;
  try {
    if (envelope.kind === 'srt') structured = parseSrt(envelope.raw).envelope;
    else if (envelope.kind === 'json') structured = parseStructuredJson(envelope.raw).envelope;
    else {
      if (envelope.columns === null) return { status: 'rejected', reason: 'parse' };
      const options = { sourceColIndex: envelope.columns.source, targetColIndex: envelope.columns.target ?? -1 };
      structured = envelope.kind === 'csv'
        ? parseCsv(envelope.raw, 'table.csv', options).envelope
        : parseTsv(envelope.raw, 'table.tsv', options).envelope;
    }
  } catch {
    return { status: 'rejected', reason: 'parse' };
  }
  if (structured.slotCount !== envelope.slot_count) return { status: 'rejected', reason: 'slot_count' };
  if (sourceSlotsSha256(structured.sourceSlots) !== envelope.source_slots_sha256) {
    return { status: 'rejected', reason: 'source_slots_sha256' };
  }
  return { status: 'restored', envelope, structured };
}

/**
 * Index of every protected paragraph of `target`, resolved at use time:
 * - an entry whose index still holds its hash protects that index;
 * - an entry whose hash is found at exactly one other index protects that one (the text moved);
 * - an entry whose hash is nowhere still protects its original index while it exists (fail-safe: never silently
 *   re-enable automatic overwrite of a human translation);
 * - an entry past the current paragraph count is ignored.
 */
export function protectedParagraphIndices(entries: readonly ParagraphProtectionEntry[] | null | undefined, target: string): Set<number> {
  const protectedIndices = new Set<number>();
  if (!entries || entries.length === 0) return protectedIndices;
  const paragraphs = segmentParagraphs(target);
  const hashes = paragraphs.map(paragraph => textSha256(paragraph.text));
  for (const entry of entries) {
    if (entry.target_index < paragraphs.length && hashes[entry.target_index] === entry.target_hash) {
      protectedIndices.add(entry.target_index);
      continue;
    }
    const matches: number[] = [];
    hashes.forEach((hash, index) => { if (hash === entry.target_hash) matches.push(index); });
    if (matches.length === 1) protectedIndices.add(matches[0]);
    else if (entry.target_index < paragraphs.length) protectedIndices.add(entry.target_index);
  }
  return protectedIndices;
}

/** Keep the strongest origin and the lowest index for entries that resolve to the same paragraph. */
function normalized(entries: Iterable<ParagraphProtectionEntry>): ParagraphProtectionEntry[] {
  const byIndex = new Map<number, ParagraphProtectionEntry>();
  for (const entry of entries) {
    const previous = byIndex.get(entry.target_index);
    if (!previous || (previous.origin !== 'confirmed' && entry.origin === 'confirmed')) byIndex.set(entry.target_index, entry);
  }
  // No truncation: over the contract's 512 entries the manuscript writer fails closed instead of dropping protection.
  return [...byIndex.values()].sort((a, b) => a.target_index - b.target_index);
}

/**
 * Restores the protection list of a reopened v6 file into its runtime form (SPEC "Runtime: reopening", step 2):
 * matching indices stay, a uniquely relocated hash moves, an unresolvable one keeps its index with the current hash,
 * an out-of-range one is dropped.
 */
export function restoreParagraphProtection(
  entries: readonly ParagraphProtectionEntry[],
  target: string,
): ParagraphProtectionEntry[] {
  if (entries.length === 0) return [];
  const paragraphs = segmentParagraphs(target).filter(paragraph => paragraph.text.trim().length > 0);
  const hashes = paragraphs.map(paragraph => textSha256(paragraph.text));
  const restored: ParagraphProtectionEntry[] = [];
  for (const entry of entries) {
    if (entry.target_index >= paragraphs.length) continue;
    if (hashes[entry.target_index] === entry.target_hash) {
      restored.push(entry);
      continue;
    }
    const matches: number[] = [];
    hashes.forEach((hash, i) => { if (hash === entry.target_hash) matches.push(i); });
    if (matches.length === 1) restored.push({ ...entry, target_index: matches[0] });
    else restored.push({ ...entry, target_hash: hashes[entry.target_index] });
  }
  return normalized(restored);
}

/**
 * The protection list as it is saved: each entry anchored to the paragraph now at its index (so the next session starts
 * from current content), entries past the end or on an empty paragraph dropped. Over the contract's 512 entries the
 * manuscript writer fails closed rather than dropping protection.
 */
export function paragraphProtectionForSave(
  entries: readonly ParagraphProtectionEntry[] | null | undefined,
  target: string,
): ParagraphProtectionEntry[] {
  if (!entries || entries.length === 0) return [];
  const paragraphs = segmentParagraphs(target);
  const kept: ParagraphProtectionEntry[] = [];
  for (const entry of entries) {
    const paragraph = paragraphs[entry.target_index];
    if (!paragraph || paragraph.text.trim().length === 0) continue;
    kept.push({ ...entry, target_hash: textSha256(paragraph.text) });
  }
  return normalized(kept);
}

/** Adds protection for the given paragraph indices, keeping a `confirmed` origin only where it was one. */
export function addParagraphProtection(
  entries: readonly ParagraphProtectionEntry[],
  target: string,
  indices: readonly number[],
  origin: 'manual' | 'confirmed',
  pair?: { source: string; direction: Direction },
): ParagraphProtectionEntry[] {
  if (indices.length === 0) return [...entries];
  const paragraphs = segmentParagraphs(target);
  const byIndex = new Map(entries.map(entry => [entry.target_index, entry]));
  for (const index of indices) {
    const paragraph = paragraphs[index];
    if (!paragraph || paragraph.text.trim().length === 0) continue;
    byIndex.set(index, {
      target_index: index,
      target_hash: textSha256(paragraph.text),
      origin,
      source_hash: origin === 'confirmed' && pair ? textSha256(pair.source) : null,
      direction: origin === 'confirmed' && pair ? languageDirectionOf(pair.direction) : null,
    });
  }
  return normalized(byIndex.values());
}

/**
 * The paragraphs an edit touched, as indices of `afterTarget`: the paragraphs overlapping the minimal splice, or the
 * paragraph holding its position for a pure deletion.
 */
export function touchedTargetParagraphs(beforeTarget: string, afterTarget: string): number[] {
  const splice = diffSplice(beforeTarget, afterTarget);
  if (!splice) return [];
  const paragraphs = segmentParagraphs(afterTarget);
  const touched = new Set<number>();
  if (splice.newEnd > splice.start) {
    for (const paragraph of paragraphs) {
      if (paragraph.end > splice.start && paragraph.start < splice.newEnd) touched.add(paragraph.index);
    }
  } else {
    const holder = paragraphs.find(paragraph => paragraph.start <= splice.start && paragraph.end >= splice.start);
    if (holder) touched.add(holder.index);
  }
  return [...touched].sort((a, b) => a - b);
}

/** Protection after a manual target edit: every touched non-empty paragraph becomes (or stays) protected. */
export function protectEditedTarget(
  entries: readonly ParagraphProtectionEntry[],
  beforeTarget: string,
  afterTarget: string,
): ParagraphProtectionEntry[] {
  if (beforeTarget === afterTarget) return [...entries];
  return addParagraphProtection(entries, afterTarget, touchedTargetParagraphs(beforeTarget, afterTarget), 'manual');
}
