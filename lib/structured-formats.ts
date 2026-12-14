// Pure client-side lossless round-trip adapters for structured localization
// formats (SRT subtitles, RFC 4180 CSV/TSV bilingual tables, and flat/nested
// key-value JSON). Zero third-party dependencies, zero React imports, ES2017 safe.
import { MAX_SEGMENTS, MAX_WORKFILE_BYTES } from './manuscript.js';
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
  | 'structured_forbidden_key';

export class StructuredFormatError extends Error {
  readonly code: StructuredFormatErrorCode;

  constructor(code: StructuredFormatErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'StructuredFormatError';
    this.code = code;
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
  timingLine: string;
  originalText: string;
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
  segmentCount: number;
  slotCount: number;
};

export type CsvRowEntry = {
  rawCells: string[];
  values: string[];
  rowEol: '\r\n' | '\n' | '';
};

export type CsvEntryMapping = {
  rowIndex: number;
  originalSource: string;
  existingTarget: string;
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
  segmentCount: number;
  slotCount: number;
};

export type JsonLeafEntry = {
  path: (string | number)[];
  originalText: string;
  slotMeta: SlotSplitMeta;
};

export type JsonEnvelope = {
  kind: 'json';
  filename: string;
  hasBom: boolean;
  eol: '\r\n' | '\n';
  hasTrailingNewline: boolean;
  indent: string | undefined;
  root: unknown;
  entries: JsonLeafEntry[];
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
  segmentMismatch: boolean;
};

const FORBIDDEN_JSON_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

const RESERVED_WUWATERM_FORMAT_RE = /^wuwaterm-/iu;

// Strict ES2017 timing line regex (no named capture groups, no lookbehind).
const SRT_TIMING_RE = /^[ \t]*(\d{1,}:\d{2}:\d{2}[,.]\d{3})[ \t]*-->[ \t]*(\d{1,}:\d{2}:\d{2}[,.]\d{3})(.*)$/;

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

function assertValidRawText(text: string): void {
  if (utf8ByteLength(text) > MAX_STRUCTURED_FILE_BYTES) {
    throw new StructuredFormatError('structured_too_large');
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0 || (code >= 0x01 && code <= 0x08) || (code >= 0x0e && code <= 0x1f)) {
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
    let timingIdx = -1;
    if (SRT_TIMING_RE.test(blockLines[0].text)) {
      timingIdx = 0;
    } else if (blockLines.length >= 2 && SRT_TIMING_RE.test(blockLines[1].text)) {
      if (!/^[ \t]*\d+[ \t]*$/.test(blockLines[0].text)) {
        throw new StructuredFormatError('structured_invalid_srt');
      }
      indexLine = blockLines[0].text;
      timingIdx = 1;
    } else {
      throw new StructuredFormatError('structured_invalid_srt');
    }

    const timingLine = blockLines[timingIdx].text;
    const textLines = blockLines.slice(timingIdx + 1);
    const rawCueText = textLines.map(l => l.text).join('\n');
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

    // Trailing terminator of the last line in this block belongs to the gap after it.
    cues.push({
      indexLine,
      timingLine,
      originalText: rawCueText,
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
  targetSlots: readonly string[],
  options: StructuredExportOptions,
): StructuredExportResult {
  const bilingual = options.bilingual === true;
  const bilingualOrder = options.bilingualOrder ?? 'target-first';
  const hasAnyTarget = targetSlots.length > 0;
  const segmentMismatch = hasAnyTarget && targetSlots.length !== envelope.slotCount;

  const chunks: string[] = [];
  let slotCursor = 0;
  let exportedCount = 0;
  let untranslatedCount = 0;

  for (let c = 0; c < envelope.cues.length; c += 1) {
    const cue = envelope.cues[c];
    let block = cue.leadingGap;
    if (cue.indexLine !== null) {
      block += cue.indexLine + envelope.eol;
    }
    block += cue.timingLine;

    if (!cue.translatable || !cue.slotMeta) {
      chunks.push(block);
      continue;
    }

    const needed = cue.slotMeta.slotCount;
    let translatedText: string | null = null;
    if (hasAnyTarget && slotCursor < targetSlots.length) {
      const taken: string[] = [];
      let allPresent = true;
      for (let s = 0; s < needed; s += 1) {
        const idx = slotCursor + s;
        if (idx < targetSlots.length && targetSlots[idx].trim().length > 0) {
          taken.push(targetSlots[idx]);
        } else {
          allPresent = false;
        }
      }
      if (allPresent && taken.length === needed) {
        // If this is the very last translatable cue and extra target paragraphs exist, keep them inside the last cue rather than silently dropping user work.
        const isLastTranslatable = slotCursor + needed === envelope.slotCount;
        if (isLastTranslatable && targetSlots.length > envelope.slotCount) {
          const extras = targetSlots.slice(envelope.slotCount);
          taken[taken.length - 1] = `${taken[taken.length - 1]}\n${extras.join('\n')}`;
        }
        translatedText = reassembleSlots(taken, cue.slotMeta);
        exportedCount += 1;
      } else {
        untranslatedCount += 1;
      }
    } else {
      untranslatedCount += 1;
    }
    slotCursor += needed;

    const originalFormatted = restoreInternalNewlines(cue.originalText, envelope.eol);
    let bodyText: string;
    if (translatedText === null) {
      bodyText = originalFormatted;
    } else if (bilingual && translatedText.trim() !== originalFormatted.trim()) {
      bodyText = bilingualOrder === 'source-first'
        ? `${originalFormatted}${envelope.eol}${translatedText}`
        : `${translatedText}${envelope.eol}${originalFormatted}`;
    } else {
      bodyText = translatedText;
    }

    block += envelope.eol + bodyText;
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
    segmentMismatch,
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
      // Respect left-to-right column order for bilingual zh/en tables.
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

function parseRfc4180Rows(body: string, delimiter: ',' | '\t'): { rows: CsvRowEntry[]; hasTrailingNewline: boolean } {
  const rows: CsvRowEntry[] = [];
  let rawCells: string[] = [];
  let values: string[] = [];
  let pos = 0;
  const len = body.length;

  while (pos < len) {
    const cellStart = pos;
    let value = '';

    if (body.charCodeAt(pos) === 0x22) {
      // Quoted field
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
        } else {
          value += body[pos];
          pos += 1;
        }
      }
      if (!closed) {
        throw new StructuredFormatError('structured_invalid_csv');
      }
      const rawCell = body.slice(cellStart, pos);
      rawCells.push(rawCell);
      values.push(value);

      if (pos < len) {
        const next = body[pos];
        if (next === delimiter) {
          pos += 1;
          // Trailing delimiter at EOF produces one final empty field on this row.
          if (pos === len) {
            rawCells.push('');
            values.push('');
            rows.push({ rawCells, values, rowEol: '' });
            rawCells = [];
            values = [];
          }
          continue;
        }
        if (next === '\r' && pos + 1 < len && body[pos + 1] === '\n') {
          pos += 2;
          rows.push({ rawCells, values, rowEol: '\r\n' });
          rawCells = [];
          values = [];
          continue;
        }
        if (next === '\n') {
          pos += 1;
          rows.push({ rawCells, values, rowEol: '\n' });
          rawCells = [];
          values = [];
          continue;
        }
        throw new StructuredFormatError('structured_invalid_csv');
      } else {
        rows.push({ rawCells, values, rowEol: '' });
        rawCells = [];
        values = [];
      }
    } else {
      // Unquoted field
      while (pos < len) {
        const ch = body[pos];
        if (ch === delimiter || ch === '\n' || ch === '\r') break;
        if (ch === '"') {
          throw new StructuredFormatError('structured_invalid_csv');
        }
        pos += 1;
      }
      const rawCell = body.slice(cellStart, pos);
      rawCells.push(rawCell);
      values.push(rawCell);

      if (pos < len) {
        const next = body[pos];
        if (next === delimiter) {
          pos += 1;
          if (pos === len) {
            rawCells.push('');
            values.push('');
            rows.push({ rawCells, values, rowEol: '' });
            rawCells = [];
            values = [];
          }
          continue;
        }
        if (next === '\r' && pos + 1 < len && body[pos + 1] === '\n') {
          pos += 2;
          rows.push({ rawCells, values, rowEol: '\r\n' });
          rawCells = [];
          values = [];
          continue;
        }
        if (next === '\n') {
          pos += 1;
          rows.push({ rawCells, values, rowEol: '\n' });
          rawCells = [];
          values = [];
          continue;
        }
        if (next === '\r') {
          pos += 1;
          rows.push({ rawCells, values, rowEol: '\n' });
          rawCells = [];
          values = [];
          continue;
        }
      } else {
        rows.push({ rawCells, values, rowEol: '' });
        rawCells = [];
        values = [];
      }
    }
  }

  const hasTrailingNewline = rows.length > 0 && rows[rows.length - 1].rowEol !== '';
  return { rows, hasTrailingNewline };
}

function formatCsvCell(value: string, delimiter: ',' | '\t'): string {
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
    entries.push({
      rowIndex,
      originalSource: sourceVal,
      existingTarget,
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
      // Check if every entry's existing target matches its slot count so paragraphs align 1-to-1.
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
      // Partial translation column within the 64-alignment cap: map translated rows
      // and leave untranslated rows as `target: null` so resumable batch translate works natively.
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
        srcScalarCursor += sLen + 2; // '\n\n'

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
  targetSlots: readonly string[],
  options: StructuredExportOptions,
): StructuredExportResult {
  const appendMode = envelope.targetColIndex < 0;
  const headerColCount = envelope.headers.length;
  const writeColIndex = appendMode ? headerColCount : envelope.targetColIndex;

  // Check if explicit alignments provide exact per-entry targets (used for partially translated tables).
  const alignments = options.alignments ?? null;
  const useAlignments = alignments !== null
    && alignments.length === envelope.entries.length
    && envelope.entries.every(e => e.slotMeta.slotCount === 1);

  const hasAnyTarget = useAlignments
    ? alignments!.some(a => a.target !== null && a.target.text.trim().length > 0)
    : targetSlots.length > 0;
  const segmentMismatch = !useAlignments && hasAnyTarget && targetSlots.length !== envelope.slotCount;

  const updatedByRow = new Map<number, string>();
  let slotCursor = 0;
  let exportedCount = 0;
  let untranslatedCount = 0;

  for (let i = 0; i < envelope.entries.length; i += 1) {
    const entry = envelope.entries[i];
    if (useAlignments) {
      const aligned = alignments![i];
      if (aligned.target && aligned.target.text.trim().length > 0) {
        updatedByRow.set(entry.rowIndex, reassembleSlots([aligned.target.text], entry.slotMeta));
        exportedCount += 1;
      } else {
        updatedByRow.set(entry.rowIndex, entry.existingTarget);
        untranslatedCount += 1;
      }
      continue;
    }

    const needed = entry.slotMeta.slotCount;
    if (hasAnyTarget && slotCursor < targetSlots.length) {
      const taken: string[] = [];
      let allPresent = true;
      for (let s = 0; s < needed; s += 1) {
        const idx = slotCursor + s;
        if (idx < targetSlots.length && targetSlots[idx].trim().length > 0) {
          taken.push(targetSlots[idx]);
        } else {
          allPresent = false;
        }
      }
      if (allPresent && taken.length === needed) {
        const isLastEntry = slotCursor + needed === envelope.slotCount;
        if (isLastEntry && targetSlots.length > envelope.slotCount) {
          const extras = targetSlots.slice(envelope.slotCount);
          taken[taken.length - 1] = `${taken[taken.length - 1]}\n${extras.join('\n')}`;
        }
        updatedByRow.set(entry.rowIndex, reassembleSlots(taken, entry.slotMeta));
        exportedCount += 1;
      } else {
        updatedByRow.set(entry.rowIndex, entry.existingTarget);
        untranslatedCount += 1;
      }
    } else {
      updatedByRow.set(entry.rowIndex, entry.existingTarget);
      untranslatedCount += 1;
    }
    slotCursor += needed;
  }

  const outLines: string[] = [];
  for (let rowIndex = 0; rowIndex < envelope.rows.length; rowIndex += 1) {
    const row = envelope.rows[rowIndex];
    const cells = row.rawCells.slice();

    if (rowIndex === 0) {
      if (appendMode) {
        cells.push(formatCsvCell(envelope.appendedTargetHeader, envelope.delimiter));
      }
    } else if (updatedByRow.has(rowIndex)) {
      const nextValue = updatedByRow.get(rowIndex)!;
      while (cells.length <= writeColIndex) cells.push('');
      const originalValue = !appendMode && writeColIndex < row.values.length ? row.values[writeColIndex] : null;
      if (originalValue !== null && nextValue === originalValue) {
        // Exact same value as original cell: keep raw cell token byte-for-byte.
        cells[writeColIndex] = row.rawCells[writeColIndex] ?? '';
      } else {
        cells[writeColIndex] = formatCsvCell(nextValue, envelope.delimiter);
      }
    } else if (appendMode) {
      // Non-translatable data row: keep row column count consistent with added target header.
      while (cells.length < writeColIndex) cells.push('');
      cells.push('');
    }

    const lineEol = row.rowEol || (rowIndex < envelope.rows.length - 1 ? envelope.eol : (envelope.hasTrailingNewline ? envelope.eol : ''));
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
    segmentMismatch,
  };
}

// ============================================================================
// 3. Flat / Nested Key-Value JSON Adapter
// ============================================================================

function detectJsonIndent(body: string): string | undefined {
  const match = /\r?\n([ \t]+)/.exec(body);
  if (!match) return undefined;
  const raw = match[1];
  if (raw.charCodeAt(0) === 0x09) return '\t';
  return raw.slice(0, 10);
}

function safeCloneJson(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) {
    throw new StructuredFormatError('structured_too_deep');
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      out.push(safeCloneJson(value[i], depth + 1));
    }
    return out;
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(src);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new StructuredFormatError('structured_forbidden_key');
    }
    Object.defineProperty(out, key, {
      value: safeCloneJson(src[key], depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function collectJsonLeaves(
  value: unknown,
  path: (string | number)[],
  depth: number,
  entries: JsonLeafEntry[],
  slots: string[],
): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new StructuredFormatError('structured_too_deep');
  }
  if (typeof value === 'string') {
    if (!value.trim()) return;
    const split = splitIntoSlots(value);
    if (split.slots.length === 0) return;
    if (slots.length + split.slots.length > MAX_STRUCTURED_SEGMENTS) {
      throw new StructuredFormatError('structured_too_many_segments');
    }
    for (let s = 0; s < split.slots.length; s += 1) {
      slots.push(split.slots[s]);
    }
    entries.push({
      path: path.slice(),
      originalText: value,
      slotMeta: split.meta,
    });
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      path.push(i);
      collectJsonLeaves(value[i], path, depth + 1, entries, slots);
      path.pop();
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      throw new StructuredFormatError('structured_forbidden_key');
    }
    path.push(key);
    collectJsonLeaves(obj[key], path, depth + 1, entries, slots);
    path.pop();
  }
}

function setAtJsonPath(root: unknown, path: readonly (string | number)[], nextValue: string): void {
  let curr: unknown = root;
  for (let i = 0; i < path.length - 1; i += 1) {
    const seg = path[i];
    if (Array.isArray(curr) && typeof seg === 'number') {
      curr = curr[seg];
    } else if (curr && typeof curr === 'object' && typeof seg === 'string') {
      curr = (curr as Record<string, unknown>)[seg];
    } else {
      return;
    }
  }
  const leaf = path[path.length - 1];
  if (Array.isArray(curr) && typeof leaf === 'number') {
    curr[leaf] = nextValue;
  } else if (curr && typeof curr === 'object' && typeof leaf === 'string' && !FORBIDDEN_JSON_KEYS.has(leaf)) {
    Object.defineProperty(curr, leaf, {
      value: nextValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

export function parseStructuredJson(text: string, filename = 'strings.json'): StructuredParseResult {
  assertValidRawText(text);
  const { hasBom, body } = stripBom(text);
  const eol = detectEol(body);
  const hasTrailingNewline = body.endsWith('\n') || body.endsWith('\r');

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

  const root = safeCloneJson(parsed, 0);
  const entries: JsonLeafEntry[] = [];
  const slots: string[] = [];
  collectJsonLeaves(root, [], 0, entries, slots);

  if (entries.length === 0) {
    throw new StructuredFormatError('structured_no_segments');
  }

  const envelope: JsonEnvelope = {
    kind: 'json',
    filename,
    hasBom,
    eol,
    hasTrailingNewline,
    indent: detectJsonIndent(body),
    root,
    entries,
    segmentCount: entries.length,
    slotCount: slots.length,
  };

  return {
    envelope,
    source: slots.join('\n\n'),
    target: '',
    alignments: null,
  };
}

function exportJson(
  envelope: JsonEnvelope,
  targetSlots: readonly string[],
): StructuredExportResult {
  const hasAnyTarget = targetSlots.length > 0;
  const segmentMismatch = hasAnyTarget && targetSlots.length !== envelope.slotCount;
  const cloned = safeCloneJson(envelope.root, 0);

  let slotCursor = 0;
  let exportedCount = 0;
  let untranslatedCount = 0;

  for (let i = 0; i < envelope.entries.length; i += 1) {
    const entry = envelope.entries[i];
    const needed = entry.slotMeta.slotCount;
    if (hasAnyTarget && slotCursor < targetSlots.length) {
      const taken: string[] = [];
      let allPresent = true;
      for (let s = 0; s < needed; s += 1) {
        const idx = slotCursor + s;
        if (idx < targetSlots.length && targetSlots[idx].trim().length > 0) {
          taken.push(targetSlots[idx]);
        } else {
          allPresent = false;
        }
      }
      if (allPresent && taken.length === needed) {
        const isLastEntry = slotCursor + needed === envelope.slotCount;
        if (isLastEntry && targetSlots.length > envelope.slotCount) {
          const extras = targetSlots.slice(envelope.slotCount);
          taken[taken.length - 1] = `${taken[taken.length - 1]}\n${extras.join('\n')}`;
        }
        setAtJsonPath(cloned, entry.path, reassembleSlots(taken, entry.slotMeta));
        exportedCount += 1;
      } else {
        untranslatedCount += 1;
      }
    } else {
      untranslatedCount += 1;
    }
    slotCursor += needed;
  }

  let serialized = JSON.stringify(cloned, null, envelope.indent);
  if (envelope.eol === '\r\n') {
    serialized = serialized.replace(/\n/g, '\r\n');
  }
  if (envelope.hasTrailingNewline) {
    serialized += envelope.eol;
  }
  if (envelope.hasBom) {
    serialized = '\uFEFF' + serialized;
  }

  return {
    filename: makeOutputFilename(envelope.filename, '.json', '-translated'),
    content: serialized,
    mimeType: 'application/json;charset=utf-8',
    exportedCount,
    totalCount: envelope.segmentCount,
    untranslatedCount,
    segmentMismatch,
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
  const targetSlots = extractParagraphTexts(targetText);
  if (envelope.kind === 'srt') {
    return exportSrt(envelope, targetSlots, options);
  }
  if (envelope.kind === 'csv' || envelope.kind === 'tsv') {
    return exportCsv(envelope, targetSlots, options);
  }
  return exportJson(envelope, targetSlots);
}
