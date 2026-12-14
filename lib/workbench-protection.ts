// The v6 runtime side of the manuscript container (contracts/manuscript-v6/SPEC.md):
// turning a live structured skeleton into a persisted format envelope, verifying
// one when a file is reopened, and carrying paragraph protection across edits.
// Pure functions over plain values; zero React imports.
import { validFormatEnvelope } from './manuscript.js';
import { sha256Hex } from './sha256.js';
import type { Direction, FormatEnvelopeV6, ParagraphProtectionEntry } from './workbench-model.ts';
import {
  StructuredFormatError,
  parseCsv,
  parseSrt,
  parseStructuredJson,
  parseTsv,
  type StructuredFormatEnvelope,
} from './structured-formats.ts';
import { TextKernelUnavailableError } from './structure-worker-client.ts';
import { diffSplice } from './semantic-run.js';
import { segmentParagraphs } from './tm-segment.ts';

/** SHA-256, lowercase hex, of a string's UTF-8 bytes: the hash every v6 field carries. */
export function textSha256(value: string): string { return sha256Hex(value); }

/**
 * The canonical `source_slots_sha256` of a v6 envelope: SHA-256 of the slot cores joined by U+0000, in order. A slot may not
 * contain U+0000 (the structured parser rejects it), so the separator is unambiguous.
 */
export function sourceSlotsSha256(slots: readonly string[]): string {
  for (const slot of slots) if (slot.includes('\u0000')) throw new TypeError('a source slot may not contain U+0000');
  return sha256Hex(slots.join('\u0000'));
}

/** The `source-target` language pair of the app's Direction, which names the target language. */
export function languageDirectionOf(direction: Direction): 'en-zh' | 'zh-en' {
  return direction === 'en' ? 'zh-en' : 'en-zh';
}

/** The envelope a structured skeleton is persisted as. `raw` is the exact imported file text (BOM included). */
export function formatEnvelopeOf(envelope: StructuredFormatEnvelope, raw = envelope.raw): FormatEnvelopeV6 {
  return {
    kind: envelope.kind,
    raw,
    columns: envelope.kind === 'csv' || envelope.kind === 'tsv'
      ? { source: envelope.sourceColIndex, target: envelope.targetColIndex >= 0 ? envelope.targetColIndex : null }
      : null,
    raw_sha256: raw === envelope.raw ? envelope.rawSha256 : textSha256(raw),
    slot_count: envelope.slotCount,
    source_slots_sha256: envelope.sourceSlotsSha256,
  };
}

/** Why a stored envelope could not be turned back into a skeleton. */
export type FormatEnvelopeRejection = 'raw_sha256' | 'parse' | 'slot_count' | 'source_slots_sha256';

export type FormatEnvelopeRestore =
  | { status: 'absent' }
  | { status: 'restored'; envelope: FormatEnvelopeV6; structured: StructuredFormatEnvelope }
  | { status: 'kernel_unavailable'; envelope: FormatEnvelopeV6 }
  | { status: 'rejected'; reason: FormatEnvelopeRejection };

/**
 * Re-parses a stored envelope with its recorded kind and columns and checks both digests and the slot count. The shape was
 * already checked by the container reader; anything that does not reproduce exactly is rejected here, so the caller can keep
 * the bilingual manuscript and disable only the original-format export skeleton. When the local WASM kernel is temporarily
 * unavailable, the valid stored envelope is returned intact as `kernel_unavailable` so saving never destroys it.
 */
export async function restoreFormatEnvelope(stored: unknown): Promise<FormatEnvelopeRestore> {
  if (stored === null || stored === undefined) return { status: 'absent' };
  if (!validFormatEnvelope(stored)) return { status: 'rejected', reason: 'parse' };
  const envelope = stored as FormatEnvelopeV6;
  if (textSha256(envelope.raw) !== envelope.raw_sha256) return { status: 'rejected', reason: 'raw_sha256' };
  let structured: StructuredFormatEnvelope;
  try {
    if (envelope.kind === 'srt') structured = (await parseSrt(envelope.raw)).envelope;
    else if (envelope.kind === 'json') structured = (await parseStructuredJson(envelope.raw)).envelope;
    else {
      if (envelope.columns === null) return { status: 'rejected', reason: 'parse' };
      const options = { sourceColIndex: envelope.columns.source, targetColIndex: envelope.columns.target ?? -1 };
      structured = envelope.kind === 'csv'
        ? (await parseCsv(envelope.raw, 'table.csv', options)).envelope
        : (await parseTsv(envelope.raw, 'table.tsv', options)).envelope;
    }
  } catch (cause) {
    if (
      (cause instanceof StructuredFormatError && cause.code === 'structured_kernel_unavailable')
      || cause instanceof TextKernelUnavailableError
    ) {
      return { status: 'kernel_unavailable', envelope };
    }
    return { status: 'rejected', reason: 'parse' };
  }
  if (structured.slotCount !== envelope.slot_count) return { status: 'rejected', reason: 'slot_count' };
  // A column outside the table is clamped or rejected by the parser; the envelope must name the columns it really used.
  if (envelope.columns !== null) {
    if (structured.kind !== 'csv' && structured.kind !== 'tsv') return { status: 'rejected', reason: 'parse' };
    const effectiveTarget = structured.targetColIndex >= 0 ? structured.targetColIndex : null;
    if (structured.sourceColIndex !== envelope.columns.source || effectiveTarget !== envelope.columns.target) {
      return { status: 'rejected', reason: 'parse' };
    }
  }
  if (structured.sourceSlotsSha256 !== envelope.source_slots_sha256) {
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
 * matching indices stay, a uniquely relocated hash moves (even from an out-of-range index), an unresolvable one keeps
 * its index with the current hash but drops to `manual`, and one that resolves nowhere is dropped.
 */
export function restoreParagraphProtection(
  entries: readonly ParagraphProtectionEntry[],
  target: string,
): ParagraphProtectionEntry[] {
  if (entries.length === 0) return [];
  const paragraphs = segmentParagraphs(target);
  const hashes = paragraphs.map(paragraph => textSha256(paragraph.text));
  const restored: ParagraphProtectionEntry[] = [];
  for (const entry of entries) {
    const inRange = entry.target_index < paragraphs.length;
    if (inRange && hashes[entry.target_index] === entry.target_hash) {
      restored.push(entry);
      continue;
    }
    // The text may merely have moved, even past the old end: relocate on a unique hash first.
    const matches: number[] = [];
    hashes.forEach((hash, i) => { if (hash === entry.target_hash) matches.push(i); });
    if (matches.length === 1) {
      restored.push({ ...entry, target_index: matches[0] });
      continue;
    }
    if (!inRange) continue;
    // Fail-safe: keep the index, but the text is not the confirmed one any more, so it is only a manual edit.
    restored.push({ ...entry, target_hash: hashes[entry.target_index], origin: 'manual', source_hash: null, direction: null });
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
    const hash = textSha256(paragraph.text);
    kept.push(hash === entry.target_hash
      ? entry
      : { ...entry, target_hash: hash, origin: 'manual', source_hash: null, direction: null });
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

/** Whether a document needs paragraph protection at all: it has a skeleton, protection already, or a mixed session. */
export function paragraphProtectionNeeded(state: {
  formatEnvelope?: FormatEnvelopeV6 | null;
  paragraphProtection?: readonly ParagraphProtectionEntry[];
  untouchedMachineTargetSegments?: readonly number[];
}): boolean {
  return (state.formatEnvelope ?? null) !== null
    || (state.paragraphProtection?.length ?? 0) > 0
    || (state.untouchedMachineTargetSegments?.length ?? 0) > 0;
}

export type ParagraphProtectionRemapOptions = {
  splice?: { start: number; oldEnd: number; newEnd: number } | null;
  /** Protect the paragraphs the edit touched as manual edits (only when the document needs protection). */
  protectTouched?: boolean;
};

/**
 * Carries paragraph protection across a target edit, the protection-side twin of
 * remapUntouchedMachineTargetParagraphs:
 * - paragraphs outside the splice keep their entry only through a 1-to-1 match of core coordinates and text, so an
 *   inserted, split or deleted paragraph above never re-anchors P1's entry onto P2;
 * - a paragraph the splice touched keeps its protection (downgraded to `manual` because its text changed) when a
 *   protected paragraph covered the edit;
 * - with `protectTouched`, each touched non-empty paragraph also becomes a manual protection (a person edited it);
 * - an entry whose paragraph no longer exists is dropped.
 */
export function remapParagraphProtection(
  beforeTarget: string,
  afterTarget: string,
  entries: readonly ParagraphProtectionEntry[],
  options: ParagraphProtectionRemapOptions = {},
): ParagraphProtectionEntry[] {
  const protectTouched = options.protectTouched === true;
  if (beforeTarget === afterTarget) return normalized(entries);
  if (entries.length === 0 && !protectTouched) return [];
  const beforeParagraphs = segmentParagraphs(beforeTarget);
  const afterParagraphs = segmentParagraphs(afterTarget);
  const splice = options.splice !== undefined && options.splice !== null
    ? options.splice
    : diffSplice(beforeTarget, afterTarget);
  if (!splice) {
    // No minimal splice between different texts: keep only entries whose paragraph is unchanged at its index.
    return normalized(entries.filter(entry => {
      const before = beforeParagraphs[entry.target_index];
      const after = afterParagraphs[entry.target_index];
      return before !== undefined && after !== undefined && before.text === after.text && textSha256(after.text) === entry.target_hash;
    }));
  }
  const byIndex = new Map(entries.map(entry => [entry.target_index, entry]));
  const beforeByCore = new Map(beforeParagraphs.map(paragraph => [`${paragraph.coreStart}:${paragraph.coreEnd}`, paragraph]));
  const delta = splice.newEnd - splice.oldEnd;
  const pureInsert = splice.oldEnd === splice.start;
  const protectedBefore = entries.flatMap(entry => {
    const paragraph = beforeParagraphs[entry.target_index];
    return paragraph ? [paragraph] : [];
  });
  const out: ParagraphProtectionEntry[] = [];
  for (const paragraph of afterParagraphs) {
    if (!paragraph.text.trim()) continue;
    const strictlyBefore = pureInsert
      ? paragraph.coreEnd <= splice.start && paragraph.coreStart < splice.start
      : paragraph.coreEnd < splice.start;
    const strictlyAfter = pureInsert
      ? paragraph.coreStart >= splice.newEnd && paragraph.coreEnd > splice.newEnd
      : paragraph.coreStart > splice.newEnd;
    if (strictlyBefore || strictlyAfter) {
      const shift = strictlyBefore ? 0 : delta;
      const before = beforeByCore.get(`${paragraph.coreStart - shift}:${paragraph.coreEnd - shift}`);
      const entry = before ? byIndex.get(before.index) : undefined;
      if (before && entry && before.text === paragraph.text) {
        out.push({ ...entry, target_index: paragraph.index, target_hash: textSha256(paragraph.text) });
      }
      continue;
    }
    // A paragraph that merely shifted may sit exactly on the splice boundary: try the exact mapping with both shifts first.
    const shifts = paragraph.start >= splice.start ? [delta, 0] : [0, delta];
    const exact = shifts
      .map(shift => beforeByCore.get(`${paragraph.coreStart - shift}:${paragraph.coreEnd - shift}`))
      .find(before => before && before.text === paragraph.text && byIndex.has(before.index));
    if (exact) {
      out.push({ ...byIndex.get(exact.index)!, target_index: paragraph.index, target_hash: textSha256(paragraph.text) });
      continue;
    }
    // Touched by the splice: a covering protected paragraph keeps protection here, downgraded to manual.
    const covered = protectedBefore.some(before => {
      const mappedStart = (pureInsert ? before.start < splice.start : before.start <= splice.start)
        ? before.start
        : before.start + delta;
      const mappedEnd = before.end <= splice.start ? before.end : before.end + delta;
      return paragraph.end > mappedStart && paragraph.start < mappedEnd;
    });
    if (covered || protectTouched) {
      out.push({
        target_index: paragraph.index,
        target_hash: textSha256(paragraph.text),
        origin: 'manual',
        source_hash: null,
        direction: null,
      });
    }
  }
  return normalized(out);
}
