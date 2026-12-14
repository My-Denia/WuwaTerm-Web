// Thin async WASM adapter for lossless structured localization formats (SRT
// subtitles, RFC 4180 CSV/TSV bilingual tables, and flat/nested key-value JSON)
// backed by the shared Core Rust text kernel (`structured-formats-v1`, 0.3.0).
// Stateless raw-text-driven envelopes: no cross-language AST, zero React imports.
import { MAX_SEGMENTS, MAX_WORKFILE_BYTES } from './manuscript.js';
import { formatsEnvelopeKey } from './kernel-sessions.ts';
import {
  TextKernelUnavailableError,
  wasmFormatsExport,
  wasmFormatsParse,
  wasmFormatsReconfigure,
  wasmFormatsRelease,
  wasmFormatsValidateSlots,
  wasmRfc4180FormatRows,
  wasmRfc4180ParseRows,
} from './structure-worker-client.ts';
import type {
  AlignmentItem,
  FormatsParseData,
  FormatsValidateSlotsData,
  SrtCueMetric,
  StructuredError,
  StructuredFormatErrorCode as KernelStructuredFormatErrorCode,
  StructuredFormatKind as KernelStructuredFormatKind,
} from './wasm/index.mjs';
import { scalarOffset, type Alignment } from './workbench-model.ts';

export const MAX_STRUCTURED_FILE_BYTES = MAX_WORKFILE_BYTES; // 1 MiB
export const MAX_STRUCTURED_SEGMENTS = MAX_SEGMENTS; // 512
export const MAX_JSON_DEPTH = 64;

export type StructuredFormatKind = KernelStructuredFormatKind;

export type StructuredFormatErrorCode =
  | KernelStructuredFormatErrorCode
  | 'structured_kernel_unavailable';

export class StructuredFormatError extends Error {
  readonly code: StructuredFormatErrorCode;
  readonly line?: number;
  readonly slotIndex?: number;
  readonly cueIndex?: number;

  constructor(
    code: StructuredFormatErrorCode,
    message?: string,
    meta?: { line?: number; slotIndex?: number; cueIndex?: number },
  ) {
    super(message ?? code);
    this.name = 'StructuredFormatError';
    this.code = code;
    this.line = meta?.line;
    this.slotIndex = meta?.slotIndex;
    this.cueIndex = meta?.cueIndex;
  }
}

export type SrtEnvelope = {
  kind: 'srt';
  filename: string;
  raw: string;
  hasBom: boolean;
  eol: '\r\n' | '\n';
  segmentCount: number;
  slotCount: number;
  rawSha256: string;
  sourceSlotsSha256: string;
  srtMetrics: SrtCueMetric[] | null;
};

export type CsvRowEntry = {
  values: string[];
  rowEol: '\r\n' | '\n' | '\r' | '';
  /** 1-based physical line number where this record starts in the source body. */
  startLine: number;
  isBlank: boolean;
};

export type CsvEnvelope = {
  kind: 'csv' | 'tsv';
  filename: string;
  raw: string;
  delimiter: ',' | '\t';
  hasBom: boolean;
  eol: '\r\n' | '\n';
  headers: string[];
  sourceColIndex: number;
  targetColIndex: number;
  appendedTargetHeader: string;
  initialSource: string;
  initialTarget: string;
  segmentCount: number;
  slotCount: number;
  rawSha256: string;
  sourceSlotsSha256: string;
};

export type JsonEnvelope = {
  kind: 'json';
  filename: string;
  raw: string;
  hasBom: boolean;
  eol: '\r\n' | '\n';
  segmentCount: number;
  slotCount: number;
  rawSha256: string;
  sourceSlotsSha256: string;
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
  includeSrtMetrics?: boolean;
};

export type StructuredExportResult = {
  filename: string;
  content: string;
  mimeType: string;
  exportedCount: number;
  totalCount: number;
  untranslatedCount: number;
  srtMetrics: SrtCueMetric[] | null;
};

const RESERVED_WUWATERM_FORMAT_RE = /^wuwaterm-/iu;

/**
 * Checks whether a parsed JSON value is a reserved WuwaTerm envelope
 * (`wuwaterm-manuscript-*`, `wuwaterm-result-*`, `wuwaterm-termbase-*`, `wuwaterm-tm-*`).
 */
export function isReservedWuwaTermJson(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const format = (parsed as Record<string, unknown>).format;
  if (typeof format === 'string' && RESERVED_WUWATERM_FORMAT_RE.test(format.trim())) {
    return format.trim();
  }
  return null;
}

function toStructuredError(error: StructuredError): StructuredFormatError {
  return new StructuredFormatError(error.code, error.code, {
    line: error.line,
    slotIndex: error.slot_index,
    cueIndex: error.cue_index,
  });
}

function wrapKernelFailure(cause: unknown): never {
  if (cause instanceof StructuredFormatError) throw cause;
  if (cause instanceof TextKernelUnavailableError) {
    throw new StructuredFormatError('structured_kernel_unavailable', cause.message);
  }
  throw new StructuredFormatError(
    'structured_kernel_unavailable',
    cause instanceof Error ? cause.message : 'WASM structured format error',
  );
}

function toWebAlignments(items: AlignmentItem[] | null): Alignment[] | null {
  if (!items) return null;
  return items.map(item => ({
    source: {
      start: scalarOffset(item.source.start),
      end: scalarOffset(item.source.end),
      text: item.source.text,
    },
    target: item.target
      ? {
          start: scalarOffset(item.target.start),
          end: scalarOffset(item.target.end),
          text: item.target.text,
        }
      : null,
  }));
}

function toKernelAlignments(items: readonly Alignment[] | null | undefined): AlignmentItem[] | null {
  if (!items) return null;
  return items.map(item => ({
    source: {
      start: Number(item.source.start),
      end: Number(item.source.end),
      text: item.source.text,
    },
    target: item.target
      ? {
          start: Number(item.target.start),
          end: Number(item.target.end),
          text: item.target.text,
        }
      : null,
  }));
}

function toEnvelope(data: FormatsParseData, raw: string): StructuredFormatEnvelope {
  if (data.kind === 'srt') {
    return {
      kind: 'srt',
      filename: data.filename,
      raw,
      hasBom: data.has_bom,
      eol: data.eol,
      segmentCount: data.segment_count,
      slotCount: data.slot_count,
      rawSha256: data.raw_sha256,
      sourceSlotsSha256: data.source_slots_sha256,
      srtMetrics: data.srt_metrics ?? null,
    };
  }
  if (data.kind === 'json') {
    return {
      kind: 'json',
      filename: data.filename,
      raw,
      hasBom: data.has_bom,
      eol: data.eol,
      segmentCount: data.segment_count,
      slotCount: data.slot_count,
      rawSha256: data.raw_sha256,
      sourceSlotsSha256: data.source_slots_sha256,
    };
  }
  return {
    kind: data.kind,
    filename: data.filename,
    raw,
    delimiter: data.kind === 'tsv' ? '\t' : ',',
    hasBom: data.has_bom,
    eol: data.eol,
    headers: data.headers ?? [],
    sourceColIndex: data.columns?.source ?? 0,
    targetColIndex: data.columns?.target ?? -1,
    appendedTargetHeader: data.appended_target_header ?? 'translation',
    initialSource: data.source,
    initialTarget: data.target,
    segmentCount: data.segment_count,
    slotCount: data.slot_count,
    rawSha256: data.raw_sha256,
    sourceSlotsSha256: data.source_slots_sha256,
  };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function runParse(
  raw: string,
  options: {
    kind?: StructuredFormatKind;
    filename?: string;
    columns?: { source: number; target: number | null } | null;
    includeSrtMetrics?: boolean;
  },
): Promise<StructuredParseResult> {
  if (hasLoneSurrogate(raw)) {
    throw new StructuredFormatError('structured_binary_content');
  }
  try {
    const res = await wasmFormatsParse({
      raw,
      ...(options.kind ? { kind: options.kind } : {}),
      ...(options.filename !== undefined ? { filename: options.filename } : {}),
      ...(options.columns !== undefined ? { columns: options.columns } : {}),
      ...(options.includeSrtMetrics !== undefined ? { include_srt_metrics: options.includeSrtMetrics } : {}),
    });
    if (!res.ok) throw toStructuredError(res.error);
    return {
      envelope: toEnvelope(res.data, raw),
      source: res.data.source,
      target: res.data.target,
      alignments: toWebAlignments(res.data.alignments),
    };
  } catch (cause) {
    wrapKernelFailure(cause);
  }
}

export function parseSrt(
  text: string,
  filename = 'subtitles.srt',
  options: { includeSrtMetrics?: boolean } = {},
): Promise<StructuredParseResult> {
  return runParse(text, { kind: 'srt', filename, includeSrtMetrics: options.includeSrtMetrics });
}

function columnsArg(options?: { sourceColIndex?: number; targetColIndex?: number }): { source: number; target: number | null } | undefined {
  if (options?.sourceColIndex === undefined) return undefined;
  const target = options.targetColIndex !== undefined && options.targetColIndex >= 0 ? options.targetColIndex : null;
  return { source: options.sourceColIndex, target };
}

export function parseCsv(
  text: string,
  filename = 'table.csv',
  options?: { sourceColIndex?: number; targetColIndex?: number },
): Promise<StructuredParseResult> {
  return runParse(text, { kind: 'csv', filename, columns: columnsArg(options) });
}

export function parseTsv(
  text: string,
  filename = 'table.tsv',
  options?: { sourceColIndex?: number; targetColIndex?: number },
): Promise<StructuredParseResult> {
  return runParse(text, { kind: 'tsv', filename, columns: columnsArg(options) });
}

export function parseStructuredJson(text: string, filename = 'strings.json'): Promise<StructuredParseResult> {
  return runParse(text, { kind: 'json', filename });
}

export function parseStructuredFile(filename: string, text: string): Promise<StructuredParseResult> {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.srt')) return parseSrt(text, filename);
  if (lower.endsWith('.csv')) return parseCsv(text, filename);
  if (lower.endsWith('.tsv')) return parseTsv(text, filename);
  if (lower.endsWith('.json')) return parseStructuredJson(text, filename);
  return Promise.reject(new StructuredFormatError('structured_unsupported_type'));
}

export async function reconfigureCsvColumns(
  envelope: CsvEnvelope,
  sourceColIndex: number,
  targetColIndex: number,
): Promise<StructuredParseResult> {
  const columns = {
    source: sourceColIndex,
    target: targetColIndex >= 0 ? targetColIndex : null,
  };
  try {
    // Reuses the document already parsed into the kernel (no raw text crosses
    // the Worker boundary); falls back to a full parse when the handle is gone.
    const res = await wasmFormatsReconfigure(formatsEnvelopeKey(envelope), {
      raw: envelope.raw,
      kind: envelope.kind,
      filename: envelope.filename,
      columns,
    });
    if (!res.ok) throw toStructuredError(res.error);
    return {
      envelope: toEnvelope(res.data, envelope.raw),
      source: res.data.source,
      target: res.data.target,
      alignments: toWebAlignments(res.data.alignments),
    };
  } catch (cause) {
    wrapKernelFailure(cause);
  }
}

/** Frees the kernel document handle cached for `envelope` (all when omitted). */
export function releaseStructuredDocument(envelope?: StructuredFormatEnvelope | null): void {
  wasmFormatsRelease(envelope ? formatsEnvelopeKey(envelope) : undefined);
}

export async function exportStructuredDocument(
  envelope: StructuredFormatEnvelope,
  targetText: string,
  options: StructuredExportOptions = {},
): Promise<StructuredExportResult> {
  try {
    const res = await wasmFormatsExport({
      raw: envelope.raw,
      kind: envelope.kind,
      filename: envelope.filename,
      columns: envelope.kind === 'csv' || envelope.kind === 'tsv'
        ? { source: envelope.sourceColIndex, target: envelope.targetColIndex >= 0 ? envelope.targetColIndex : null }
        : null,
      source: options.sourceText ?? null,
      target: targetText,
      alignments: toKernelAlignments(options.alignments),
      bilingual: options.bilingual === true,
      bilingual_order: options.bilingualOrder ?? 'target-first',
      include_srt_metrics: options.includeSrtMetrics === true,
    }, undefined, formatsEnvelopeKey(envelope));
    if (!res.ok) throw toStructuredError(res.error);
    return {
      filename: res.data.filename,
      content: res.data.content,
      mimeType: res.data.mime_type,
      exportedCount: res.data.exported_count,
      totalCount: res.data.total_count,
      untranslatedCount: res.data.untranslated_count,
      srtMetrics: res.data.srt_metrics ?? null,
    };
  } catch (cause) {
    wrapKernelFailure(cause);
  }
}

export async function validateStructuredSlots(
  envelope: StructuredFormatEnvelope,
  targetText: string,
  options: {
    sourceText?: string | null;
    alignments?: readonly Alignment[] | null;
    expectedRawSha256?: string | null;
    expectedSourceSlotsSha256?: string | null;
  } = {},
): Promise<FormatsValidateSlotsData> {
  try {
    const res = await wasmFormatsValidateSlots({
      raw: envelope.raw,
      kind: envelope.kind,
      filename: envelope.filename,
      columns: envelope.kind === 'csv' || envelope.kind === 'tsv'
        ? { source: envelope.sourceColIndex, target: envelope.targetColIndex >= 0 ? envelope.targetColIndex : null }
        : null,
      source: options.sourceText ?? null,
      target: targetText,
      alignments: toKernelAlignments(options.alignments),
      expected_raw_sha256: options.expectedRawSha256 ?? null,
      expected_source_slots_sha256: options.expectedSourceSlotsSha256 ?? null,
    });
    if (!res.ok) throw toStructuredError(res.error);
    return res.data;
  } catch (cause) {
    wrapKernelFailure(cause);
  }
}

/** Shared bounded RFC 4180 row parser backed by `rfc4180_parse_rows_v1`. */
export async function parseRfc4180Rows(
  body: string,
  delimiter: ',' | '\t',
  options: { stripBom?: boolean; maxBytes?: number | null } = {},
): Promise<{ rows: CsvRowEntry[]; hasTrailingNewline: boolean; hasBom: boolean }> {
  try {
    const res = await wasmRfc4180ParseRows({
      raw: body,
      delimiter,
      strip_bom: options.stripBom === true,
      ...(options.maxBytes !== undefined ? { max_bytes: options.maxBytes } : {}),
    });
    if (!res.ok) throw toStructuredError(res.error);
    return {
      hasBom: res.data.has_bom,
      hasTrailingNewline: res.data.has_trailing_newline,
      rows: res.data.rows.map(row => ({
        values: row.values,
        rowEol: row.row_eol,
        startLine: row.start_line,
        isBlank: row.is_blank,
      })),
    };
  } catch (cause) {
    wrapKernelFailure(cause);
  }
}

/** Shared batch RFC 4180 serializer backed by `rfc4180_format_rows_v1`. */
export async function formatRfc4180Rows(
  rows: string[][],
  delimiter: ',' | '\t',
  options: { eol?: '\r\n' | '\n'; includeBom?: boolean; trailingNewline?: boolean } = {},
): Promise<string> {
  try {
    const res = await wasmRfc4180FormatRows({
      rows,
      delimiter,
      eol: options.eol ?? '\r\n',
      include_bom: options.includeBom === true,
      trailing_newline: options.trailingNewline ?? true,
    });
    if (!res.ok) throw toStructuredError(res.error);
    return res.data.content;
  } catch (cause) {
    wrapKernelFailure(cause);
  }
}
