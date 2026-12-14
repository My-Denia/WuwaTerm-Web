// Pure client-side lossless round-trip adapters for structured localization
// formats (SRT subtitles, RFC 4180 CSV/TSV bilingual tables, and flat/nested
// key-value JSON). Zero third-party dependencies, zero React imports, ES2017 safe.
import { MAX_SEGMENTS, MAX_WORKFILE_BYTES, validAlignments } from './manuscript.js';
import { core, paragraphRanges } from './segmentation.ts';
import { scalarOffset, type Alignment, type Span } from './workbench-model.ts';

export const MAX_STRUCTURED_FILE_BYTES = MAX_WORKFILE_BYTES; // 1 MiB
export const MAX_STRUCTURED_SEGMENTS = MAX_SEGMENTS; // 512
export const MAX_JSON_DEPTH = 64;

const MAX_AUTO_ALIGNMENTS = 64;

export type StructuredFormatKind = 'srt' | 'csv' | 'tsv' | 'json';

export type StructuredFormatErrorCode =
  | 'structured_empty_file'
  | 'structured_binary_content'
  | 'structured_too_large'
  | 'structured_too_many_segments'
  | 'structured_too_deep'
  | 'structured_invalid_srt'
  | 'structured_invalid_csv'
  | 'structured_invalid_json'
  | 'structured_no_segments'
  | 'structured_reserved_wuwaterm_json'
  | 'structured_forbidden_key'
  | 'structured_export_alignment_mismatch';

export class StructuredFormatError extends Error {
  readonly code: StructuredFormatErrorCode;
  readonly line?: number;

  constructor(code: StructuredFormatErrorCode, message?: string, line?: number) {
    super(message ?? code);
    this.name = 'StructuredFormatError';
    this.code = code;
    this.line = line;
  }
}

export type SlotSplitMeta = {
  leadingWs: string;
  trailingWs: string;
  subSeparators: string[];
  slotCount: number;
  internalEol: '\r\n' | '\n';
};

export type SrtCueEntry = {
  indexLine: string | null;
  indexTerm: string;
  timingLine: string;
  timingTerm: string;
  originalText: string;
  originalBody: string;
  bodyTerms: string[];
  translatable: boolean;
  slotMeta: SlotSplitMeta | null;
  leadingGap: string;
};

export type SrtEnvelope = {
  kind: 'srt';
  filename: string;
  hasBom: boolean;
  eol: '\r\n' | '\n';
  trailingGap: string;
  cues: SrtCueEntry[];
  sourceSlots: string[];
  segmentCount: number;
  slotCount: number;
};

export type CsvRowEntry = {
  rawCells: string[];
  values: string[];
  rowEol: '\r\n' | '\n' | '';
  /** 1-based physical line number where this record starts in the source body. */
  startLine: number;
};

export type CsvEntryMapping = {
  rowIndex: number;
  originalSource: string;
  existingTarget: string;
  originalTargetSlots: string[];
  originalTargetMeta: SlotSplitMeta | null;
  slotMeta: SlotSplitMeta;
};

export type CsvEnvelope = {
  kind: 'csv' | 'tsv';
  filename: string;
  delimiter: ',' | '\t';
  hasBom: boolean;
  eol: '\r\n' | '\n';
  hasTrailingNewline: boolean;
  headers: string[];
  rows: CsvRowEntry[];
  sourceColIndex: number;
  targetColIndex: number;
  appendedTargetHeader: string;
  entries: CsvEntryMapping[];
  sourceSlots: string[];
  initialSource: string;
  initialTarget: string;
  segmentCount: number;
  slotCount: number;
};

export type JsonLeafEntry = {
  start: number;
  end: number;
  originalText: string;
  originalSlots: string[];
  slotMeta: SlotSplitMeta;
};

export type JsonEnvelope = {
  kind: 'json';
  filename: string;
  hasBom: boolean;
  rawBody: string;
  entries: JsonLeafEntry[];
  sourceSlots: string[];
  segmentCount: number;
  slotCount: number;
};

export type StructuredFormatEnvelope = SrtEnvelope | CsvEnvelope | JsonEnvelope;

export type StructuredParseResult = {
  envelope: StructuredFormatEnvelope;
  source: string;
  target: string;
  alignments: Alignment[] | null;
};

export type StructuredExportOptions = {
  sourceText?: string;
  bilingual?: boolean;
  bilingualOrder?: 'target-first' | 'source-first';
  alignments?: readonly Alignment[] | null;
};

export type StructuredExportResult = {
  filename: string;
  content: string;
  mimeType: string;
  exportedCount: number;
  totalCount: number;
  untranslatedCount: number;
};

const FORBIDDEN_JSON_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

const RESERVED_WUWATERM_FORMAT_RE = /^wuwaterm-/iu;

// Strict ES2017 timing line regex (no named capture groups, no lookbehind).
const SRT_TIMING_RE = /^[ \t]*(\d{1,}:\d{2}:\d{2}[,.]\d{3})[ \t]*-->[ \t]*(\d{1,}:\d{2}:\d{2}[,.]\d{3})(.*)$/;

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

/**
 * Rejects NUL (`\u0000`), isolated UTF-16 surrogates (`U+D800–U+DFFF`), and
 * C0 control characters other than `\t`, `\n`, and `\r` (`\x01–\x08`,
 * `\x0b–\x0c`, `\x0e–\x1f`). Applied to both raw input files and decoded JSON
 * string values so `\uXXXX` escapes cannot smuggle unrepresentable characters
 * into the workbench or manuscript schema.
 */
function assertTranslatableText(text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      code === 0
      || (code >= 0x01 && code <= 0x08)
      || code === 0x0b
      || code === 0x0c
      || (code >= 0x0e && code <= 0x1f)
    ) {
      throw new StructuredFormatError('structured_binary_content');
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new StructuredFormatError('structured_binary_content');
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new StructuredFormatError('structured_binary_content');
    }
  }
}

function assertValidRawText(text: string): void {
  if (utf8ByteLength(text) > MAX_STRUCTURED_FILE_BYTES) {
    throw new StructuredFormatError('structured_too_large');
  }
  assertTranslatableText(text);
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!stripped.trim()) {
    throw new StructuredFormatError('structured_empty_file');
  }
}

function stripBom(text: string): { hasBom: boolean; body: string } {
  if (text.charCodeAt(0) === 0xfeff) {
    return { hasBom: true, body: text.slice(1) };
  }
  return { hasBom: false, body: text };
}

function detectEol(text: string): '\r\n' | '\n' {
  const crlf = text.indexOf('\r\n');
  const lf = text.indexOf('\n');
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return '\r\n';
  return '\n';
}

function normalizeInternalNewlines(text: string): { normalized: string; internalEol: '\r\n' | '\n' } {
  const internalEol: '\r\n' | '\n' = text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return { normalized, internalEol };
}

function restoreInternalNewlines(text: string, eol: '\r\n' | '\n'): string {
  const lfOnly = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return eol === '\r\n' ? lfOnly.replace(/\n/g, '\r\n') : lfOnly;
}

function joinSrtLines(text: string, terms: readonly string[], eol: '\r\n' | '\n'): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let out = '';
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      out += terms[i - 1] ?? eol;
    }
    out += lines[i];
  }
  return out;
}

/**
 * Splits a single translatable text value into workbench paragraph slots so
 * that `paragraphRanges(joinedSource)` maps deterministically 1-to-1 even when
 * a CSV cell or JSON string contains internal blank lines (`\n\n`).
 */
function splitIntoSlots(rawValue: string): { slots: string[]; meta: SlotSplitMeta } {
  const { normalized, internalEol } = normalizeInternalNewlines(rawValue);
  const chars = Array.from(normalized);
  const ranges = paragraphRanges(chars);
  if (ranges.length === 0) {
    return {
      slots: [],
      meta: { leadingWs: '', trailingWs: '', subSeparators: [], slotCount: 0, internalEol },
    };
  }
  const slots: string[] = [];
  const subSeparators: string[] = [];
  let firstCoreStart = 0;
  let lastCoreEnd = chars.length;

  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i];
    const [cs, ce] = core(chars, start, end);
    if (i === 0) firstCoreStart = cs;
    if (i > 0) {
      subSeparators.push(chars.slice(lastCoreEnd, cs).join(''));
    }
    slots.push(chars.slice(cs, ce).join(''));
    lastCoreEnd = ce;
  }

  return {
    slots,
    meta: {
      leadingWs: chars.slice(0, firstCoreStart).join(''),
      trailingWs: chars.slice(lastCoreEnd).join(''),
      subSeparators,
      slotCount: slots.length,
      internalEol,
    },
  };
}

function reassembleSlots(slotValues: readonly string[], meta: SlotSplitMeta): string {
  let out = meta.leadingWs;
  for (let i = 0; i < slotValues.length; i += 1) {
    if (i > 0) {
      out += meta.subSeparators[i - 1] ?? '\n\n';
    }
    out += slotValues[i];
  }
  out += meta.trailingWs;
  return restoreInternalNewlines(out, meta.internalEol);
}

function extractParagraphTexts(text: string): string[] {
  if (!text) return [];
  const chars = Array.from(text);
  const ranges = paragraphRanges(chars);
  const out: string[] = [];
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i];
    const [cs, ce] = core(chars, start, end);
    out.push(chars.slice(cs, ce).join(''));
  }
  return out;
}

/**
 * Resolves each imported paragraph slot to its verified target string (or `null`
 * when intentionally untranslated). Fails closed with
 * `structured_export_alignment_mismatch` whenever source/target paragraphs or
 * explicit alignments cannot be uniquely mapped to the imported skeleton.
 */
function resolveExportSlots(
  envelope: StructuredFormatEnvelope,
  targetText: string,
  options: StructuredExportOptions,
): (string | null)[] {
  const expected = envelope.slotCount;
  const alignments = options.alignments ?? null;

  if (options.sourceText !== undefined) {
    const liveSourceSlots = extractParagraphTexts(options.sourceText);
    if (liveSourceSlots.length !== expected) {
      throw new StructuredFormatError('structured_export_alignment_mismatch');
    }
    for (let i = 0; i < expected; i += 1) {
      if (liveSourceSlots[i] !== envelope.sourceSlots[i]) {
        throw new StructuredFormatError('structured_export_alignment_mismatch');
      }
    }
  }

  if (alignments !== null) {
    if (alignments.length === 0) {
      if (targetText.trim().length === 0) {
        return new Array<string | null>(expected).fill(null);
      }
      throw new StructuredFormatError('structured_export_alignment_mismatch');
    }
    if (alignments.length !== expected) {
      throw new StructuredFormatError('structured_export_alignment_mismatch');
    }
    const checkSource = options.sourceText ?? envelope.sourceSlots.join('\n\n');
    if (!validAlignments(alignments, checkSource, targetText)) {
      throw new StructuredFormatError('structured_export_alignment_mismatch');
    }
    const sourceChars = Array.from(checkSource);
    const sourceRanges = paragraphRanges(sourceChars);
    if (sourceRanges.length !== expected) {
      throw new StructuredFormatError('structured_export_alignment_mismatch');
    }
    const resolved: (string | null)[] = [];
    const targetSpans: { start: number; end: number }[] = [];
    for (let i = 0; i < expected; i += 1) {
      const [pStart, pEnd] = sourceRanges[i];
      const [coreStart, coreEnd] = core(sourceChars, pStart, pEnd);
      if (
        alignments[i].source.start !== coreStart
        || alignments[i].source.end !== coreEnd
        || alignments[i].source.text !== envelope.sourceSlots[i]
      ) {
        throw new StructuredFormatError('structured_export_alignment_mismatch');
      }
      const targetSpan = alignments[i].target;
      if (targetSpan && targetSpan.text.trim().length > 0) {
        targetSpans.push({ start: targetSpan.start, end: targetSpan.end });
        resolved.push(targetSpan.text);
      } else {
        resolved.push(null);
      }
    }
    // Fail closed if any non-whitespace target text sits outside the aligned target spans.
    targetSpans.sort((a, b) => a.start - b.start);
    const targetChars = Array.from(targetText);
    let coveredEnd = 0;
    for (let i = 0; i < targetSpans.length; i += 1) {
      const span = targetSpans[i];
      if (span.start < coveredEnd || targetChars.slice(coveredEnd, span.start).join('').trim().length > 0) {
        throw new StructuredFormatError('structured_export_alignment_mismatch');
      }
      coveredEnd = span.end;
    }
    if (targetChars.slice(coveredEnd).join('').trim().length > 0) {
      throw new StructuredFormatError('structured_export_alignment_mismatch');
    }
    return resolved;
  }

  if (targetText.trim().length === 0) {
    return new Array<string | null>(expected).fill(null);
  }

  const targetSlots = extractParagraphTexts(targetText);
  if (targetSlots.length !== expected) {
    throw new StructuredFormatError('structured_export_alignment_mismatch');
  }
  return targetSlots;
}

function takeResolvedSlots(
  resolvedSlots: readonly (string | null)[],
  cursor: number,
  needed: number,
): string[] | null {
  const taken: string[] = [];
  let missingCount = 0;
  for (let s = 0; s < needed; s += 1) {
    const value = resolvedSlots[cursor + s] ?? null;
    if (value === null) {
      missingCount += 1;
    } else {
      taken.push(value);
    }
  }
  if (missingCount === needed) return null;
  if (missingCount > 0) {
    throw new StructuredFormatError('structured_export_alignment_mismatch');
  }
  return taken;
}

/**
 * Consumes `meta.slotCount` verified slots for one structured entry. If a
 * multi-slot entry has only a subset of its internal slots translated, fails
 * closed rather than mixing translated and untranslated fragments.
 */
function consumeResolvedSlots(
  resolvedSlots: readonly (string | null)[],
  cursor: number,
  meta: SlotSplitMeta,
): string | null {
  const taken = takeResolvedSlots(resolvedSlots, cursor, meta.slotCount);
  return taken === null ? null : reassembleSlots(taken, meta);
}

function makeOutputFilename(inputName: string, ext: string, suffix: string): string {
  const safeBase = inputName
    .replace(/^.*[/\\]/, '')
    .replace(/\.[^.]+$/, '')
    .trim();
  const base = safeBase || 'wuwaterm-export';
  return `${base}${suffix}${ext}`;
}

/**
 * Checks whether a parsed JSON value uses a reserved WuwaTerm schema
 * (`wuwaterm-manuscript-*`, `wuwaterm-termbase-*`, `wuwaterm-tm-*`, `wuwaterm-result-*`).
 */
export function isReservedWuwaTermJson(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const format = (value as Record<string, unknown>).format;
  if (typeof format === 'string' && RESERVED_WUWATERM_FORMAT_RE.test(format)) {
    return format;
  }
  return null;
}

// ============================================================================
// 1. SRT Subtitle Adapter
// ============================================================================

export function parseSrt(text: string, filename = 'subtitles.srt'): StructuredParseResult {
  assertValidRawText(text);
  const { hasBom, body } = stripBom(text);
  const eol = detectEol(body);

  // Tokenize into lines while preserving exact line terminators for lossless round-trip.
  const lines: { text: string; term: string }[] = [];
  let cursor = 0;
  while (cursor < body.length) {
    const lf = body.indexOf('\n', cursor);
    if (lf < 0) {
      const segment = body.slice(cursor);
      if (segment.endsWith('\r')) {
        lines.push({ text: segment.slice(0, -1), term: '\r' });
      } else {
        lines.push({ text: segment, term: '' });
      }
      cursor = body.length;
    } else if (lf > cursor && body.charCodeAt(lf - 1) === 0x0d) {
      lines.push({ text: body.slice(cursor, lf - 1), term: '\r\n' });
      cursor = lf + 1;
    } else {
      lines.push({ text: body.slice(cursor, lf), term: '\n' });
      cursor = lf + 1;
    }
  }

  const cues: SrtCueEntry[] = [];
  const allSlots: string[] = [];
  let segmentCount = 0;
  let i = 0;
  let pendingGap = '';

  while (i < lines.length) {
    if (lines[i].text.trim() === '') {
      pendingGap += lines[i].text + lines[i].term;
      i += 1;
      continue;
    }

    const blockStart = i;
    while (i < lines.length && lines[i].text.trim() !== '') {
      i += 1;
    }
    const blockLines = lines.slice(blockStart, i);

    let indexLine: string | null = null;
    let indexTerm = '';
    let timingIdx = -1;
    if (SRT_TIMING_RE.test(blockLines[0].text)) {
      timingIdx = 0;
    } else if (blockLines.length >= 2 && SRT_TIMING_RE.test(blockLines[1].text)) {
      if (!/^[ \t]*\d+[ \t]*$/.test(blockLines[0].text)) {
        throw new StructuredFormatError('structured_invalid_srt');
      }
      indexLine = blockLines[0].text;
      indexTerm = blockLines[0].term;
      timingIdx = 1;
    } else {
      throw new StructuredFormatError('structured_invalid_srt');
    }

    const timingLine = blockLines[timingIdx].text;
    const timingTerm = blockLines[timingIdx].term;
    const textLines = blockLines.slice(timingIdx + 1);
    const rawCueText = textLines.map(l => l.text).join('\n');
    let originalBody = '';
    const bodyTerms: string[] = [];
    for (let t = 0; t < textLines.length; t += 1) {
      if (t < textLines.length - 1) {
        originalBody += textLines[t].text + textLines[t].term;
        bodyTerms.push(textLines[t].term);
      } else {
        originalBody += textLines[t].text;
      }
    }
    const translatable = rawCueText.trim().length > 0;

    let slotMeta: SlotSplitMeta | null = null;
    if (translatable) {
      const split = splitIntoSlots(rawCueText);
      slotMeta = { ...split.meta, internalEol: eol };
      segmentCount += 1;
      if (allSlots.length + split.slots.length > MAX_STRUCTURED_SEGMENTS) {
        throw new StructuredFormatError('structured_too_many_segments');
      }
      for (let s = 0; s < split.slots.length; s += 1) {
        allSlots.push(split.slots[s]);
      }
    }

    cues.push({
      indexLine,
      indexTerm,
      timingLine,
      timingTerm,
      originalText: rawCueText,
      originalBody,
      bodyTerms,
      translatable,
      slotMeta,
      leadingGap: pendingGap,
    });
    pendingGap = blockLines[blockLines.length - 1].term;
  }

  if (cues.length === 0) {
    throw new StructuredFormatError('structured_invalid_srt');
  }
  if (segmentCount === 0) {
    throw new StructuredFormatError('structured_no_segments');
  }

  const envelope: SrtEnvelope = {
    kind: 'srt',
    filename,
    hasBom,
    eol,
    trailingGap: pendingGap,
    cues,
    sourceSlots: allSlots,
    segmentCount,
    slotCount: allSlots.length,
  };

  return {
    envelope,
    source: allSlots.join('\n\n'),
    target: '',
    alignments: null,
  };
}

function exportSrt(
  envelope: SrtEnvelope,
  resolvedSlots: readonly (string | null)[],
  options: StructuredExportOptions,
): StructuredExportResult {
  const bilingual = options.bilingual === true;
  const bilingualOrder = options.bilingualOrder ?? 'target-first';

  const chunks: string[] = [];
  let slotCursor = 0;
  let exportedCount = 0;
  let untranslatedCount = 0;

  for (let c = 0; c < envelope.cues.length; c += 1) {
    const cue = envelope.cues[c];
    let block = cue.leadingGap;
    if (cue.indexLine !== null) {
      block += cue.indexLine + cue.indexTerm;
    }
    block += cue.timingLine;

    if (!cue.translatable || !cue.slotMeta) {
      chunks.push(block);
      continue;
    }

    const translatedText = consumeResolvedSlots(resolvedSlots, slotCursor, cue.slotMeta);
    if (translatedText !== null) exportedCount += 1;
    else untranslatedCount += 1;
    slotCursor += cue.slotMeta.slotCount;

    let bodyText: string;
    if (translatedText === null) {
      bodyText = cue.originalBody;
    } else if (bilingual && translatedText.trim() !== cue.originalText.trim()) {
      const translatedFormatted = joinSrtLines(translatedText, cue.bodyTerms, envelope.eol);
      bodyText = bilingualOrder === 'source-first'
        ? `${cue.originalBody}${envelope.eol}${translatedFormatted}`
        : `${translatedFormatted}${envelope.eol}${cue.originalBody}`;
    } else {
      bodyText = joinSrtLines(translatedText, cue.bodyTerms, envelope.eol);
    }

    block += cue.timingTerm + bodyText;
    chunks.push(block);
  }

  const content = (envelope.hasBom ? '\uFEFF' : '') + chunks.join('') + envelope.trailingGap;
  return {
    filename: makeOutputFilename(envelope.filename, '.srt', bilingual ? '-bilingual' : '-translated'),
    content,
    mimeType: 'application/x-subrip;charset=utf-8',
    exportedCount,
    totalCount: envelope.segmentCount,
    untranslatedCount,
  };
}

// ============================================================================
// 2. RFC 4180 CSV / TSV Adapter
// ============================================================================

const SOURCE_HEADER_EXACT = [
  'source', 'source_text', 'sourcetext', 'src', 'original', 'orig', 'original_text',
  'text', 'content', 'string', 'message', 'dialogue', 'line',
  '原文', '源文', '台词', '文本', '内容',
];

const TARGET_HEADER_EXACT = [
  'target', 'target_text', 'targettext', 'tgt', 'translation', 'translated', 'translated_text',
  'trans', 'localized', 'localization',
  '译文', '翻译', '目标', '目标译文',
];

const ZH_HEADER_EXACT = ['zh', 'zh-cn', 'zh_cn', 'zh-hans', 'zh_hans', 'cn', 'chs', 'chinese', '中文', '简体中文'];
const EN_HEADER_EXACT = ['en', 'en-us', 'en_us', 'en-gb', 'en_gb', 'eng', 'english', '英文', '英语'];

const METADATA_HEADER_EXACT = [
  'id', 'key', 'index', 'idx', '#', 'no', 'num', 'number', 'row',
  'time', 'timestamp', 'start', 'end', 'duration',
  'speaker', 'character', 'char', 'actor', 'role', 'voice',
  'note', 'notes', 'comment', 'comments', 'remark', 'remarks', 'context', 'status', 'category', 'type',
  '编号', '序号', '说话人', '角色', '备注', '说明', '注释', '时间戳', '分类', '状态',
];

function normalizeHeaderName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '_');
}

function findHeaderIndex(headers: readonly string[], candidates: readonly string[], exclude = -1): number {
  const normalized = headers.map(normalizeHeaderName);
  for (let c = 0; c < candidates.length; c += 1) {
    const idx = normalized.indexOf(candidates[c]);
    if (idx >= 0 && idx !== exclude) return idx;
  }
  return -1;
}

function detectCsvColumns(headers: readonly string[], dataRows: readonly CsvRowEntry[]): { sourceColIndex: number; targetColIndex: number } {
  let sourceColIndex = findHeaderIndex(headers, SOURCE_HEADER_EXACT);
  let targetColIndex = findHeaderIndex(headers, TARGET_HEADER_EXACT, sourceColIndex);

  const zhIndex = findHeaderIndex(headers, ZH_HEADER_EXACT);
  const enIndex = findHeaderIndex(headers, EN_HEADER_EXACT);

  if (sourceColIndex < 0) {
    if (zhIndex >= 0 && enIndex >= 0) {
      sourceColIndex = Math.min(zhIndex, enIndex);
      if (targetColIndex < 0) {
        targetColIndex = Math.max(zhIndex, enIndex);
      }
    } else if (zhIndex >= 0) {
      sourceColIndex = zhIndex;
    } else if (enIndex >= 0) {
      sourceColIndex = enIndex;
    }
  } else if (targetColIndex < 0) {
    if (sourceColIndex === zhIndex && enIndex >= 0) targetColIndex = enIndex;
    else if (sourceColIndex === enIndex && zhIndex >= 0) targetColIndex = zhIndex;
  }

  if (sourceColIndex < 0) {
    const metadataSet = new Set(METADATA_HEADER_EXACT);
    for (let col = 0; col < headers.length; col += 1) {
      if (col === targetColIndex) continue;
      if (metadataSet.has(normalizeHeaderName(headers[col]))) continue;
      const hasText = dataRows.some(r => (r.values[col] ?? '').trim().length > 0);
      if (hasText) {
        sourceColIndex = col;
        break;
      }
    }
  }

  if (sourceColIndex < 0) {
    sourceColIndex = targetColIndex === 0 && headers.length > 1 ? 1 : 0;
  }
  if (targetColIndex === sourceColIndex) {
    targetColIndex = -1;
  }

  return { sourceColIndex, targetColIndex };
}

function chooseAppendedTargetHeader(headers: readonly string[]): string {
  const lower = new Set(headers.map(normalizeHeaderName));
  if (!lower.has('target')) return 'target';
  if (!lower.has('translation')) return 'translation';
  let n = 2;
  while (lower.has(`translation_${n}`)) n += 1;
  return `translation_${n}`;
}

function isBlankCsvRow(row: CsvRowEntry): boolean {
  return row.rawCells.length === 1 && row.rawCells[0] === '';
}

export function parseRfc4180Rows(body: string, delimiter: ',' | '\t'): { rows: CsvRowEntry[]; hasTrailingNewline: boolean } {
  const rows: CsvRowEntry[] = [];
  let rawCells: string[] = [];
  let values: string[] = [];
  let pos = 0;
  let line = 1;
  let rowStartLine = 1;
  const len = body.length;

  while (pos < len) {
    if (rawCells.length === 0) {
      rowStartLine = line;
    }
    const cellStart = pos;
    let value = '';
    const isQuoted = body.charCodeAt(pos) === 0x22;

    if (isQuoted) {
      const openLine = line;
      pos += 1;
      let closed = false;
      while (pos < len) {
        const ch = body.charCodeAt(pos);
        if (ch === 0x22) {
          if (pos + 1 < len && body.charCodeAt(pos + 1) === 0x22) {
            value += '"';
            pos += 2;
          } else {
            pos += 1;
            closed = true;
            break;
          }
        } else if (ch === 0x0d && pos + 1 < len && body.charCodeAt(pos + 1) === 0x0a) {
          value += '\r\n';
          line += 1;
          pos += 2;
        } else {
          if (ch === 0x0a || ch === 0x0d) line += 1;
          value += body[pos];
          pos += 1;
        }
      }
      if (!closed) {
        throw new StructuredFormatError('structured_invalid_csv', undefined, openLine);
      }
      rawCells.push(body.slice(cellStart, pos));
      values.push(value);
    } else {
      while (pos < len) {
        const ch = body[pos];
        if (ch === delimiter || ch === '\n' || ch === '\r') break;
        if (ch === '"') {
          throw new StructuredFormatError('structured_invalid_csv', undefined, line);
        }
        pos += 1;
      }
      const rawCell = body.slice(cellStart, pos);
      rawCells.push(rawCell);
      values.push(rawCell);
    }

    if (pos >= len) {
      rows.push({ rawCells, values, rowEol: '', startLine: rowStartLine });
      rawCells = [];
      values = [];
      break;
    }
    const next = body[pos];
    if (next === delimiter) {
      pos += 1;
      if (pos === len) {
        rawCells.push('');
        values.push('');
        rows.push({ rawCells, values, rowEol: '', startLine: rowStartLine });
        rawCells = [];
        values = [];
      }
    } else if (next === '\r' && pos + 1 < len && body[pos + 1] === '\n') {
      pos += 2;
      rows.push({ rawCells, values, rowEol: '\r\n', startLine: rowStartLine });
      rawCells = [];
      values = [];
      line += 1;
    } else if (next === '\n' || (!isQuoted && next === '\r')) {
      pos += 1;
      rows.push({ rawCells, values, rowEol: '\n', startLine: rowStartLine });
      rawCells = [];
      values = [];
      line += 1;
    } else {
      throw new StructuredFormatError('structured_invalid_csv', undefined, line);
    }
  }

  const hasTrailingNewline = rows.length > 0 && rows[rows.length - 1].rowEol !== '';
  return { rows, hasTrailingNewline };
}

export function formatCsvCell(value: string, delimiter: ',' | '\t'): string {
  const needsQuote = value.indexOf(delimiter) >= 0
    || value.indexOf('"') >= 0
    || value.indexOf('\n') >= 0
    || value.indexOf('\r') >= 0;
  if (!needsQuote) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function buildCsvParseResult(
  kind: 'csv' | 'tsv',
  filename: string,
  delimiter: ',' | '\t',
  hasBom: boolean,
  eol: '\r\n' | '\n',
  hasTrailingNewline: boolean,
  rows: CsvRowEntry[],
  sourceColIndex: number,
  targetColIndex: number,
): StructuredParseResult {
  if (rows.length < 2) {
    throw new StructuredFormatError('structured_no_segments');
  }
  const headers = rows[0].values.map(h => h.trim());
  if (headers.length === 0 || sourceColIndex < 0 || sourceColIndex >= headers.length) {
    throw new StructuredFormatError('structured_invalid_csv');
  }
  const resolvedTargetCol = targetColIndex >= 0 && targetColIndex < headers.length && targetColIndex !== sourceColIndex
    ? targetColIndex
    : -1;

  const entries: CsvEntryMapping[] = [];
  const sourceSlots: string[] = [];

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const sourceVal = row.values[sourceColIndex] ?? '';
    if (!sourceVal.trim()) continue;
    const split = splitIntoSlots(sourceVal);
    if (split.slots.length === 0) continue;
    if (sourceSlots.length + split.slots.length > MAX_STRUCTURED_SEGMENTS) {
      throw new StructuredFormatError('structured_too_many_segments');
    }
    for (let s = 0; s < split.slots.length; s += 1) {
      sourceSlots.push(split.slots[s]);
    }
    const existingTarget = resolvedTargetCol >= 0 ? (row.values[resolvedTargetCol] ?? '') : '';
    let originalTargetSlots: string[] = [];
    let originalTargetMeta: SlotSplitMeta | null = null;
    if (existingTarget.trim().length > 0) {
      const tSplit = splitIntoSlots(existingTarget);
      originalTargetSlots = tSplit.slots;
      originalTargetMeta = tSplit.meta;
    }
    entries.push({
      rowIndex,
      originalSource: sourceVal,
      existingTarget,
      originalTargetSlots,
      originalTargetMeta,
      slotMeta: split.meta,
    });
  }

  if (entries.length === 0) {
    throw new StructuredFormatError('structured_no_segments');
  }

  const sourceText = sourceSlots.join('\n\n');
  let targetText = '';
  let alignments: Alignment[] | null = null;

  if (resolvedTargetCol >= 0) {
    const nonEmptyCount = entries.filter(e => e.existingTarget.trim().length > 0).length;
    if (nonEmptyCount === entries.length) {
      const targetSlots: string[] = [];
      let alignedBySlots = true;
      for (let i = 0; i < entries.length; i += 1) {
        const tSplit = splitIntoSlots(entries[i].existingTarget);
        if (tSplit.slots.length !== entries[i].slotMeta.slotCount) {
          alignedBySlots = false;
          break;
        }
        for (let s = 0; s < tSplit.slots.length; s += 1) {
          targetSlots.push(tSplit.slots[s]);
        }
      }
      if (alignedBySlots) {
        targetText = targetSlots.join('\n\n');
      }
    } else if (
      nonEmptyCount > 0
      && entries.length <= MAX_AUTO_ALIGNMENTS
      && entries.every(e => e.slotMeta.slotCount === 1)
    ) {
      const targetChunks: string[] = [];
      const builtAlignments: Alignment[] = [];
      let srcScalarCursor = 0;
      let tgtScalarCursor = 0;
      let canAlign = true;

      for (let i = 0; i < entries.length; i += 1) {
        const sSlot = sourceSlots[i];
        const sLen = Array.from(sSlot).length;
        const srcSpan: Span = {
          start: scalarOffset(srcScalarCursor),
          end: scalarOffset(srcScalarCursor + sLen),
          text: sSlot,
        };
        srcScalarCursor += sLen + 2;

        const rawTarget = entries[i].existingTarget;
        if (rawTarget.trim().length > 0) {
          const tSplit = splitIntoSlots(rawTarget);
          if (tSplit.slots.length !== 1) {
            canAlign = false;
            break;
          }
          const tSlot = tSplit.slots[0];
          const tLen = Array.from(tSlot).length;
          if (targetChunks.length > 0) tgtScalarCursor += 2;
          const tgtSpan: Span = {
            start: scalarOffset(tgtScalarCursor),
            end: scalarOffset(tgtScalarCursor + tLen),
            text: tSlot,
          };
          tgtScalarCursor += tLen;
          targetChunks.push(tSlot);
          builtAlignments.push({ source: srcSpan, target: tgtSpan });
        } else {
          builtAlignments.push({ source: srcSpan, target: null });
        }
      }

      if (canAlign) {
        targetText = targetChunks.join('\n\n');
        alignments = builtAlignments;
      }
    }
  }

  const envelope: CsvEnvelope = {
    kind,
    filename,
    delimiter,
    hasBom,
    eol,
    hasTrailingNewline,
    headers,
    rows,
    sourceColIndex,
    targetColIndex: resolvedTargetCol,
    appendedTargetHeader: chooseAppendedTargetHeader(headers),
    entries,
    sourceSlots,
    initialSource: sourceText,
    initialTarget: targetText,
    segmentCount: entries.length,
    slotCount: sourceSlots.length,
  };

  return { envelope, source: sourceText, target: targetText, alignments };
}

export function parseDelimited(
  text: string,
  delimiter: ',' | '\t',
  filename = delimiter === '\t' ? 'table.tsv' : 'table.csv',
  options?: { sourceColIndex?: number; targetColIndex?: number },
): StructuredParseResult {
  assertValidRawText(text);
  const { hasBom, body } = stripBom(text);
  const eol = detectEol(body);
  const { rows, hasTrailingNewline } = parseRfc4180Rows(body, delimiter);
  if (rows.length < 2) {
    throw new StructuredFormatError('structured_no_segments');
  }
  const headers = rows[0].values.map(h => h.trim());
  const detected = detectCsvColumns(headers, rows.slice(1));
  const sourceColIndex = options?.sourceColIndex ?? detected.sourceColIndex;
  const targetColIndex = options?.targetColIndex ?? detected.targetColIndex;

  return buildCsvParseResult(
    delimiter === '\t' ? 'tsv' : 'csv',
    filename,
    delimiter,
    hasBom,
    eol,
    hasTrailingNewline,
    rows,
    sourceColIndex,
    targetColIndex,
  );
}

export function parseCsv(
  text: string,
  filename = 'table.csv',
  options?: { sourceColIndex?: number; targetColIndex?: number },
): StructuredParseResult {
  return parseDelimited(text, ',', filename, options);
}

export function parseTsv(
  text: string,
  filename = 'table.tsv',
  options?: { sourceColIndex?: number; targetColIndex?: number },
): StructuredParseResult {
  return parseDelimited(text, '\t', filename, options);
}

export function reconfigureCsvColumns(
  envelope: CsvEnvelope,
  sourceColIndex: number,
  targetColIndex: number,
): StructuredParseResult {
  return buildCsvParseResult(
    envelope.kind,
    envelope.filename,
    envelope.delimiter,
    envelope.hasBom,
    envelope.eol,
    envelope.hasTrailingNewline,
    envelope.rows,
    sourceColIndex,
    targetColIndex,
  );
}

function exportCsv(
  envelope: CsvEnvelope,
  resolvedSlots: readonly (string | null)[],
): StructuredExportResult {
  const appendMode = envelope.targetColIndex < 0;

  // Use the widest row across the entire table when auto-appending a target column
  // so ragged extra metadata columns on data rows are never overwritten.
  let maxColCount = envelope.headers.length;
  for (let r = 0; r < envelope.rows.length; r += 1) {
    const rowLen = envelope.rows[r].rawCells.length;
    if (rowLen > maxColCount) maxColCount = rowLen;
  }
  const writeColIndex = appendMode ? maxColCount : envelope.targetColIndex;

  const updatedByRow = new Map<number, string>();
  let slotCursor = 0;
  let exportedCount = 0;
  let untranslatedCount = 0;

  for (let i = 0; i < envelope.entries.length; i += 1) {
    const entry = envelope.entries[i];
    const taken = takeResolvedSlots(resolvedSlots, slotCursor, entry.slotMeta.slotCount);
    slotCursor += entry.slotMeta.slotCount;
    if (taken === null) {
      untranslatedCount += 1;
      continue;
    }
    exportedCount += 1;
    const sameAsOriginal = taken.length === entry.originalTargetSlots.length
      && taken.every((slot, idx) => slot === entry.originalTargetSlots[idx]);
    if (sameAsOriginal) {
      // Unchanged target cell: keep original raw bytes, quoting, and padding verbatim.
      continue;
    }
    const targetMeta = entry.originalTargetMeta && entry.originalTargetMeta.slotCount === entry.slotMeta.slotCount
      ? entry.originalTargetMeta
      : entry.slotMeta;
    updatedByRow.set(entry.rowIndex, reassembleSlots(taken, targetMeta));
  }

  const shouldAppendColumn = appendMode && updatedByRow.size > 0;
  const outLines: string[] = [];
  for (let rowIndex = 0; rowIndex < envelope.rows.length; rowIndex += 1) {
    const row = envelope.rows[rowIndex];
    const lineEol = row.rowEol || (rowIndex < envelope.rows.length - 1 ? envelope.eol : (envelope.hasTrailingNewline ? envelope.eol : ''));

    // Preserve completely blank lines verbatim without injecting empty delimiters.
    if (rowIndex > 0 && isBlankCsvRow(row)) {
      outLines.push(lineEol);
      continue;
    }

    const cells = row.rawCells.slice();
    if (rowIndex === 0) {
      if (shouldAppendColumn) {
        while (cells.length < writeColIndex) cells.push('');
        cells.push(formatCsvCell(envelope.appendedTargetHeader, envelope.delimiter));
      }
    } else if (updatedByRow.has(rowIndex)) {
      const nextValue = updatedByRow.get(rowIndex)!;
      while (cells.length <= writeColIndex) cells.push('');
      cells[writeColIndex] = formatCsvCell(nextValue, envelope.delimiter);
    }

    outLines.push(cells.join(envelope.delimiter) + lineEol);
  }

  const content = (envelope.hasBom ? '\uFEFF' : '') + outLines.join('');
  const ext = envelope.kind === 'tsv' ? '.tsv' : '.csv';
  const mimeType = envelope.kind === 'tsv' ? 'text/tab-separated-values;charset=utf-8' : 'text/csv;charset=utf-8';
  return {
    filename: makeOutputFilename(envelope.filename, ext, '-translated'),
    content,
    mimeType,
    exportedCount,
    totalCount: envelope.segmentCount,
    untranslatedCount,
  };
}

// ============================================================================
// 3. Flat / Nested Key-Value JSON Adapter (Lossless Span Replacement)
// ============================================================================

type JsonScannerState = {
  body: string;
  pos: number;
  entries: JsonLeafEntry[];
  slots: string[];
};

function skipJsonWs(state: JsonScannerState): void {
  const { body } = state;
  while (state.pos < body.length) {
    const c = body.charCodeAt(state.pos);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      state.pos += 1;
    } else {
      break;
    }
  }
}

function scanJsonStringSpan(state: JsonScannerState): { start: number; end: number; value: string } {
  const { body } = state;
  const start = state.pos;
  if (start >= body.length || body.charCodeAt(start) !== 0x22) {
    throw new StructuredFormatError('structured_invalid_json');
  }
  state.pos += 1;
  while (state.pos < body.length) {
    const c = body.charCodeAt(state.pos);
    if (c === 0x5c) {
      // Backslash escape: skip escaped character (next 4 hex digits for \uXXXX are ordinary chars).
      state.pos += 2;
      continue;
    }
    if (c === 0x22) {
      state.pos += 1;
      const end = state.pos;
      let decoded: unknown;
      try {
        decoded = JSON.parse(body.slice(start, end));
      } catch {
        throw new StructuredFormatError('structured_invalid_json');
      }
      if (typeof decoded !== 'string') {
        throw new StructuredFormatError('structured_invalid_json');
      }
      return { start, end, value: decoded };
    }
    state.pos += 1;
  }
  throw new StructuredFormatError('structured_invalid_json');
}

function scanJsonPrimitive(state: JsonScannerState): void {
  const { body } = state;
  if (body.startsWith('true', state.pos)) { state.pos += 4; return; }
  if (body.startsWith('false', state.pos)) { state.pos += 5; return; }
  if (body.startsWith('null', state.pos)) { state.pos += 4; return; }
  // JSON number literal (RFC 8259): keep raw digits untouched so 64-bit ints and float formatting never lose precision.
  const start = state.pos;
  if (state.pos < body.length && body.charCodeAt(state.pos) === 0x2d) state.pos += 1;
  while (state.pos < body.length) {
    const c = body.charCodeAt(state.pos);
    if (
      (c >= 0x30 && c <= 0x39)
      || c === 0x2e
      || c === 0x65 || c === 0x45
      || c === 0x2b || c === 0x2d
    ) {
      state.pos += 1;
    } else {
      break;
    }
  }
  if (state.pos === start) {
    throw new StructuredFormatError('structured_invalid_json');
  }
}

function scanJsonValue(state: JsonScannerState, depth: number): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new StructuredFormatError('structured_too_deep');
  }
  skipJsonWs(state);
  const { body } = state;
  if (state.pos >= body.length) {
    throw new StructuredFormatError('structured_invalid_json');
  }
  const ch = body.charCodeAt(state.pos);

  if (ch === 0x22) {
    const span = scanJsonStringSpan(state);
    assertTranslatableText(span.value);
    if (!span.value.trim()) return;
    const split = splitIntoSlots(span.value);
    if (split.slots.length === 0) return;
    if (state.slots.length + split.slots.length > MAX_STRUCTURED_SEGMENTS) {
      throw new StructuredFormatError('structured_too_many_segments');
    }
    for (let s = 0; s < split.slots.length; s += 1) {
      state.slots.push(split.slots[s]);
    }
    state.entries.push({
      start: span.start,
      end: span.end,
      originalText: span.value,
      originalSlots: split.slots,
      slotMeta: split.meta,
    });
    return;
  }

  if (ch === 0x7b) {
    // Object '{'
    state.pos += 1;
    skipJsonWs(state);
    if (state.pos < body.length && body.charCodeAt(state.pos) === 0x7d) {
      state.pos += 1;
      return;
    }
    for (;;) {
      skipJsonWs(state);
      const keySpan = scanJsonStringSpan(state);
      if (FORBIDDEN_JSON_KEYS.has(keySpan.value)) {
        throw new StructuredFormatError('structured_forbidden_key');
      }
      skipJsonWs(state);
      if (state.pos >= body.length || body.charCodeAt(state.pos) !== 0x3a) {
        throw new StructuredFormatError('structured_invalid_json');
      }
      state.pos += 1;
      scanJsonValue(state, depth + 1);
      skipJsonWs(state);
      if (state.pos >= body.length) {
        throw new StructuredFormatError('structured_invalid_json');
      }
      const sep = body.charCodeAt(state.pos);
      if (sep === 0x2c) {
        state.pos += 1;
        continue;
      }
      if (sep === 0x7d) {
        state.pos += 1;
        return;
      }
      throw new StructuredFormatError('structured_invalid_json');
    }
  }

  if (ch === 0x5b) {
    // Array '['
    state.pos += 1;
    skipJsonWs(state);
    if (state.pos < body.length && body.charCodeAt(state.pos) === 0x5d) {
      state.pos += 1;
      return;
    }
    for (;;) {
      scanJsonValue(state, depth + 1);
      skipJsonWs(state);
      if (state.pos >= body.length) {
        throw new StructuredFormatError('structured_invalid_json');
      }
      const sep = body.charCodeAt(state.pos);
      if (sep === 0x2c) {
        state.pos += 1;
        continue;
      }
      if (sep === 0x5d) {
        state.pos += 1;
        return;
      }
      throw new StructuredFormatError('structured_invalid_json');
    }
  }

  scanJsonPrimitive(state);
}

export function parseStructuredJson(text: string, filename = 'strings.json'): StructuredParseResult {
  assertValidRawText(text);
  const { hasBom, body } = stripBom(text);

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new StructuredFormatError('structured_invalid_json');
  }

  if (parsed === null || typeof parsed !== 'object') {
    throw new StructuredFormatError('structured_invalid_json');
  }

  if (isReservedWuwaTermJson(parsed) !== null) {
    throw new StructuredFormatError('structured_reserved_wuwaterm_json');
  }

  const state: JsonScannerState = {
    body,
    pos: 0,
    entries: [],
    slots: [],
  };
  scanJsonValue(state, 0);
  skipJsonWs(state);
  if (state.pos !== body.length) {
    throw new StructuredFormatError('structured_invalid_json');
  }

  // Verify all recorded spans are strictly increasing and non-overlapping before accepting.
  let prevEnd = 0;
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i];
    if (entry.start < prevEnd || entry.end <= entry.start || entry.end > body.length) {
      throw new StructuredFormatError('structured_invalid_json');
    }
    prevEnd = entry.end;
  }

  if (state.entries.length === 0) {
    throw new StructuredFormatError('structured_no_segments');
  }

  const envelope: JsonEnvelope = {
    kind: 'json',
    filename,
    hasBom,
    rawBody: body,
    entries: state.entries,
    sourceSlots: state.slots,
    segmentCount: state.entries.length,
    slotCount: state.slots.length,
  };

  return {
    envelope,
    source: state.slots.join('\n\n'),
    target: '',
    alignments: null,
  };
}

function exportJson(
  envelope: JsonEnvelope,
  resolvedSlots: readonly (string | null)[],
): StructuredExportResult {
  const replacements: { start: number; end: number; literal: string }[] = [];
  let slotCursor = 0;
  let exportedCount = 0;
  let untranslatedCount = 0;

  for (let i = 0; i < envelope.entries.length; i += 1) {
    const entry = envelope.entries[i];
    const taken = takeResolvedSlots(resolvedSlots, slotCursor, entry.slotMeta.slotCount);
    slotCursor += entry.slotMeta.slotCount;
    if (taken === null) {
      untranslatedCount += 1;
      continue;
    }
    exportedCount += 1;
    const sameAsOriginal = taken.length === entry.originalSlots.length
      && taken.every((slot, idx) => slot === entry.originalSlots[idx]);
    if (sameAsOriginal) continue;
    const translated = reassembleSlots(taken, entry.slotMeta);
    if (translated !== entry.originalText) {
      replacements.push({
        start: entry.start,
        end: entry.end,
        literal: JSON.stringify(translated),
      });
    }
  }

  // Splice only the modified string literals in reverse order so 64-bit integers,
  // float formatting, key order, indentation, and EOL remain 100% byte-for-byte intact.
  let out = envelope.rawBody;
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const rep = replacements[i];
    out = out.slice(0, rep.start) + rep.literal + out.slice(rep.end);
  }
  const content = (envelope.hasBom ? '\uFEFF' : '') + out;

  return {
    filename: makeOutputFilename(envelope.filename, '.json', '-translated'),
    content,
    mimeType: 'application/json;charset=utf-8',
    exportedCount,
    totalCount: envelope.segmentCount,
    untranslatedCount,
  };
}

// ============================================================================
// Unified Dispatchers
// ============================================================================

export function parseStructuredFile(filename: string, text: string): StructuredParseResult {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.srt')) return parseSrt(text, filename);
  if (lower.endsWith('.csv')) return parseCsv(text, filename);
  if (lower.endsWith('.tsv')) return parseTsv(text, filename);
  if (lower.endsWith('.json')) return parseStructuredJson(text, filename);
  throw new StructuredFormatError('structured_invalid_json');
}

export function exportStructuredDocument(
  envelope: StructuredFormatEnvelope,
  targetText: string,
  options: StructuredExportOptions = {},
): StructuredExportResult {
  const resolvedSlots = resolveExportSlots(envelope, targetText, options);
  if (envelope.kind === 'srt') {
    return exportSrt(envelope, resolvedSlots, options);
  }
  if (envelope.kind === 'json') {
    return exportJson(envelope, resolvedSlots);
  }
  return exportCsv(envelope, resolvedSlots);
}
