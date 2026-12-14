// RFC 4180 CSV/TSV tabular import/export and merge helpers for the personal termbase
// (`wuwaterm-termbase-v1`). Reuses `parseRfc4180Rows` and `formatCsvCell` from
// `structured-formats.ts` and `findOfficialTermCollision` from `consistency-lqa.ts`.
// Pure and in-memory only; zero React/DOM/storage/network imports.
import {
  findOfficialTermCollision,
  type KnownOfficialTerm,
  type OfficialTermIndex,
} from './consistency-lqa.ts';
import { TERMBASE_LIMITS } from './generated/termbase-contract.ts';
import {
  StructuredFormatError,
  formatCsvCell,
  parseRfc4180Rows,
  type CsvRowEntry,
} from './structured-formats.ts';
import {
  MAX_TERMBASE_BYTES,
  MAX_TERMBASE_ENTRIES,
  TERMBASE_FORMAT,
  TermbaseError,
  inferDirection,
  serializeTermbase,
  termbaseNow,
  validateTermbase,
  type Termbase,
  type TermbaseDirection,
  type TermbaseEntry,
  type TermbaseKind,
} from './termbase.ts';

export const MAX_CSV_ROW_ERRORS = 50;

export type TermbaseCsvDelimiter = ',' | '\t';

export type TermbaseCsvRowErrorField = 'row' | 'source' | 'target' | 'direction' | 'kind' | 'note';

export type TermbaseCsvRowErrorReason =
  | 'missing_columns'
  | 'missing_source'
  | 'missing_target'
  | 'field_too_long'
  | 'nul_char'
  | 'lone_surrogate'
  | 'control_char'
  | 'invalid_direction'
  | 'invalid_kind';

export type TermbaseCsvRowError = {
  line: number;
  field: TermbaseCsvRowErrorField;
  reason: TermbaseCsvRowErrorReason;
  max?: number;
};

export type TermbaseCsvErrorCode =
  | 'csv_too_large'
  | 'csv_invalid_utf8'
  | 'csv_empty'
  | 'csv_syntax_error'
  | 'csv_duplicate_header'
  | 'csv_too_many_entries'
  | 'csv_row_errors';

export type ParseTermbaseCsvOptions = {
  filename?: string;
  delimiter?: TermbaseCsvDelimiter;
  now?: Date;
};

export type ParseTermbaseCsvResult =
  | {
      ok: true;
      termbase: Termbase;
      delimiter: TermbaseCsvDelimiter;
      hasHeader: boolean;
      hasBom: boolean;
    }
  | {
      ok: false;
      errorCode: TermbaseCsvErrorCode;
      delimiter?: TermbaseCsvDelimiter;
      hasHeader?: boolean;
      syntaxLine?: number;
      entryCount?: number;
      rowErrors: TermbaseCsvRowError[];
      totalRowErrors: number;
    };

export type TermbaseImportSummary = {
  incomingCount: number;
  added: number;
  updated: number;
  unchanged: number;
  officialCollisions: number;
};

export type TermbaseMergeResult = {
  entries: TermbaseEntry[];
  added: number;
  updated: number;
  unchanged: number;
};

const SOURCE_HEADERS = new Set([
  'source', 'source_text', 'sourcetext', 'src', 'term', 'original', 'orig',
  '原文', '源文', '源词', '术语', '词条',
]);

const TARGET_HEADERS = new Set([
  'target', 'target_text', 'targettext', 'tgt', 'translation', 'translated',
  'rendering', 'reference', 'reference_rendering',
  '译文', '译法', '参考译法', '翻译', '目标', '目标词',
]);

const DIRECTION_HEADERS = new Set([
  'direction', 'dir', 'lang', 'language', 'pair',
  '方向', '语言方向', '语向',
]);

const KIND_HEADERS = new Set([
  'kind', 'type', 'category',
  '类型', '分类', '种类',
]);

const NOTE_HEADERS = new Set([
  'note', 'notes', 'comment', 'comments', 'remark', 'remarks', 'description',
  '备注', '说明', '注释',
]);

const ZH_HEADERS = new Set(['zh', 'zh_cn', 'zh_hans', 'cn', 'chs', 'chinese', '中文', '简体中文']);
const EN_HEADERS = new Set(['en', 'en_us', 'en_gb', 'eng', 'english', '英文', '英语']);

const DIRECTION_EN_ALIASES = new Set([
  'en', 'zh->en', 'zh-en', 'zh_en', 'zh→en', 'zh2en', 'cn->en', 'cn-en',
  'chinese->english', 'chinese→english', '中译英', '中英', '中文→英文', '中文->英文',
]);

const DIRECTION_ZH_ALIASES = new Set([
  'zh', 'en->zh', 'en-zh', 'en_zh', 'en→zh', 'en2zh', 'en->cn', 'en-cn',
  'english->chinese', 'english→chinese', '英译中', '英中', '英文→中文', '英文->中文',
]);

const KIND_ALIASES: Record<string, TermbaseKind> = {
  community_term: 'community_term',
  community: 'community_term',
  '社区用语': 'community_term',
  '社区词': 'community_term',
  preferred_term: 'preferred_term',
  preferred: 'preferred_term',
  '偏好译法': 'preferred_term',
  '偏好': 'preferred_term',
  do_not_translate: 'do_not_translate',
  dnt: 'do_not_translate',
  keep: 'do_not_translate',
  '保留不译': 'do_not_translate',
  '不译': 'do_not_translate',
  '禁译': 'do_not_translate',
};

const scalarLength = (text: string): number => Array.from(text).length;

function normalizeHeader(cell: string): string {
  return cell.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '');
}

/** Checks a string for NUL, lone UTF-16 surrogates, or illegal C0 control chars (ES2017 safe, no lookbehind). */
function checkIllegalChars(text: string): 'nul_char' | 'lone_surrogate' | 'control_char' | null {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) return 'nul_char';
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return 'lone_surrogate';
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return 'lone_surrogate';
    if (
      (code >= 0x01 && code <= 0x08)
      || code === 0x0b
      || code === 0x0c
      || (code >= 0x0e && code <= 0x1f)
    ) {
      return 'control_char';
    }
  }
  return null;
}

/** Detects whether comma or tab separates columns on the first non-empty record (outside quotes). */
export function detectTermbaseDelimiter(body: string, filename?: string): TermbaseCsvDelimiter {
  const preferTab = typeof filename === 'string' && /\.tsv$/i.test(filename.trim());
  let pos = 0;
  const len = body.length;

  // Skip leading blank lines.
  while (pos < len) {
    let lineEnd = pos;
    while (lineEnd < len && body[lineEnd] !== '\n' && body[lineEnd] !== '\r') lineEnd += 1;
    if (body.slice(pos, lineEnd).trim().length > 0) break;
    pos = lineEnd + (body[lineEnd] === '\r' && body[lineEnd + 1] === '\n' ? 2 : 1);
  }

  let commas = 0;
  let tabs = 0;
  let inQuotes = false;
  while (pos < len) {
    const ch = body[pos]!;
    if (inQuotes) {
      if (ch === '"') {
        if (pos + 1 < len && body[pos + 1] === '"') {
          pos += 2;
          continue;
        }
        inQuotes = false;
      }
      pos += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      commas += 1;
    } else if (ch === '\t') {
      tabs += 1;
    } else if (ch === '\n' || ch === '\r') {
      break;
    }
    pos += 1;
  }

  if (preferTab) {
    return tabs > 0 || commas === 0 ? '\t' : ',';
  }
  if (tabs > 0 && commas === 0) return '\t';
  if (tabs > commas) return '\t';
  return ',';
}

/** Finds the 1-based physical line number where an RFC 4180 quote error occurs. */
function findCsvSyntaxErrorLine(body: string, delimiter: TermbaseCsvDelimiter): number {
  let pos = 0;
  const len = body.length;
  let line = 1;

  while (pos < len) {
    const isQuoted = body.charCodeAt(pos) === 0x22;
    if (isQuoted) {
      const openLine = line;
      pos += 1;
      let closed = false;
      while (pos < len) {
        const ch = body[pos]!;
        if (ch === '"') {
          if (pos + 1 < len && body[pos + 1] === '"') {
            pos += 2;
          } else {
            pos += 1;
            closed = true;
            break;
          }
        } else {
          if (ch === '\r' && body[pos + 1] === '\n') {
            line += 1;
            pos += 2;
          } else {
            if (ch === '\n' || ch === '\r') line += 1;
            pos += 1;
          }
        }
      }
      if (!closed) return openLine;
    } else {
      while (pos < len) {
        const ch = body[pos]!;
        if (ch === delimiter || ch === '\n' || ch === '\r') break;
        if (ch === '"') return line;
        pos += 1;
      }
    }

    if (pos >= len) break;
    const next = body[pos]!;
    if (next === delimiter) {
      pos += 1;
    } else if (next === '\r' && body[pos + 1] === '\n') {
      line += 1;
      pos += 2;
    } else if (next === '\n' || (!isQuoted && next === '\r')) {
      line += 1;
      pos += 1;
    } else {
      return line;
    }
  }
  return line;
}

function countLineBreaks(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\r') {
      count += 1;
      if (text[i + 1] === '\n') i += 1;
    } else if (ch === '\n') {
      count += 1;
    }
  }
  return count;
}

function computeRowStartLines(rows: readonly CsvRowEntry[]): number[] {
  const starts: number[] = [];
  let currentLine = 1;
  for (let i = 0; i < rows.length; i += 1) {
    starts.push(currentLine);
    const row = rows[i]!;
    for (let c = 0; c < row.rawCells.length; c += 1) {
      currentLine += countLineBreaks(row.rawCells[c]!);
    }
    if (row.rowEol) currentLine += 1;
  }
  return starts;
}

function isBlankRow(row: CsvRowEntry): boolean {
  for (let i = 0; i < row.values.length; i += 1) {
    if (row.values[i]!.trim().length > 0) return false;
  }
  return true;
}

type ColumnMap = {
  hasHeader: boolean;
  sourceIdx: number;
  targetIdx: number;
  directionIdx: number;
  kindIdx: number;
  noteIdx: number;
  defaultDirection: TermbaseDirection | null;
  duplicateHeader?: boolean;
};

function resolveColumns(firstRow: CsvRowEntry): ColumnMap {
  let sourceIdx = -1;
  let targetIdx = -1;
  let directionIdx = -1;
  let kindIdx = -1;
  let noteIdx = -1;
  let zhIdx = -1;
  let enIdx = -1;
  let duplicate = false;

  for (let i = 0; i < firstRow.values.length; i += 1) {
    const norm = normalizeHeader(firstRow.values[i]!);
    if (!norm) continue;
    if (SOURCE_HEADERS.has(norm)) {
      if (sourceIdx >= 0) duplicate = true;
      else sourceIdx = i;
    } else if (TARGET_HEADERS.has(norm)) {
      if (targetIdx >= 0) duplicate = true;
      else targetIdx = i;
    } else if (DIRECTION_HEADERS.has(norm)) {
      if (directionIdx >= 0) duplicate = true;
      else directionIdx = i;
    } else if (KIND_HEADERS.has(norm)) {
      if (kindIdx >= 0) duplicate = true;
      else kindIdx = i;
    } else if (NOTE_HEADERS.has(norm)) {
      if (noteIdx >= 0) duplicate = true;
      else noteIdx = i;
    } else if (ZH_HEADERS.has(norm)) {
      if (zhIdx >= 0) duplicate = true;
      else zhIdx = i;
    } else if (EN_HEADERS.has(norm)) {
      if (enIdx >= 0) duplicate = true;
      else enIdx = i;
    }
  }

  if (sourceIdx >= 0 && targetIdx >= 0) {
    return {
      hasHeader: true,
      sourceIdx,
      targetIdx,
      directionIdx,
      kindIdx,
      noteIdx,
      defaultDirection: null,
      duplicateHeader: duplicate,
    };
  }

  if (sourceIdx < 0 && targetIdx < 0 && zhIdx >= 0 && enIdx >= 0) {
    const zhFirst = zhIdx < enIdx;
    return {
      hasHeader: true,
      sourceIdx: zhFirst ? zhIdx : enIdx,
      targetIdx: zhFirst ? enIdx : zhIdx,
      directionIdx,
      kindIdx,
      noteIdx,
      defaultDirection: zhFirst ? 'en' : 'zh',
      duplicateHeader: duplicate,
    };
  }

  return {
    hasHeader: false,
    sourceIdx: 0,
    targetIdx: 1,
    directionIdx: 2,
    kindIdx: 3,
    noteIdx: 4,
    defaultDirection: null,
  };
}

function parseDirectionValue(raw: string): TermbaseDirection | null {
  const token = normalizeToken(raw);
  if (DIRECTION_EN_ALIASES.has(token)) return 'en';
  if (DIRECTION_ZH_ALIASES.has(token)) return 'zh';
  return null;
}

function parseKindValue(raw: string): TermbaseKind | null {
  const token = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (Object.hasOwn(KIND_ALIASES, token)) return KIND_ALIASES[token]!;
  return null;
}

/**
 * Parses a CSV/TSV personal termbase from raw UTF-8 bytes.
 * Supports UTF-8 BOM (Excel standard), comma/tab auto-detection,
 * `source,target[,direction,kind,note]` headers (English + Chinese aliases),
 * bilingual `zh,en` / `en,zh` headers, and headerless 2..5 column tables.
 * Fails closed with exact 1-based line numbers and reasons for invalid rows.
 */
export function parseTermbaseCsvBytes(
  bytes: Uint8Array,
  options: ParseTermbaseCsvOptions = {},
): ParseTermbaseCsvResult {
  if (bytes.byteLength > MAX_TERMBASE_BYTES) {
    return { ok: false, errorCode: 'csv_too_large', rowErrors: [], totalRowErrors: 0 };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, errorCode: 'csv_invalid_utf8', rowErrors: [], totalRowErrors: 0 };
  }
  return parseTermbaseCsvText(text, options);
}

/** Parses a CSV/TSV personal termbase from an in-memory string. */
export function parseTermbaseCsvText(
  text: string,
  options: ParseTermbaseCsvOptions = {},
): ParseTermbaseCsvResult {
  if (new TextEncoder().encode(text).byteLength > MAX_TERMBASE_BYTES) {
    return { ok: false, errorCode: 'csv_too_large', rowErrors: [], totalRowErrors: 0 };
  }
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const body = hasBom ? text.slice(1) : text;
  if (!body.trim()) {
    return { ok: false, errorCode: 'csv_empty', rowErrors: [], totalRowErrors: 0 };
  }

  const delimiter = options.delimiter ?? detectTermbaseDelimiter(body, options.filename);
  let rows: CsvRowEntry[];
  try {
    rows = parseRfc4180Rows(body, delimiter).rows;
  } catch (error) {
    if (error instanceof StructuredFormatError) {
      return {
        ok: false,
        errorCode: 'csv_syntax_error',
        delimiter,
        syntaxLine: findCsvSyntaxErrorLine(body, delimiter),
        rowErrors: [],
        totalRowErrors: 0,
      };
    }
    throw error;
  }

  const rowStartLines = computeRowStartLines(rows);
  const firstNonBlankIdx = rows.findIndex(row => !isBlankRow(row));
  if (firstNonBlankIdx < 0) {
    return { ok: false, errorCode: 'csv_empty', delimiter, rowErrors: [], totalRowErrors: 0 };
  }

  const firstRow = rows[firstNonBlankIdx]!;
  const columns = resolveColumns(firstRow);
  if (columns.duplicateHeader) {
    return {
      ok: false,
      errorCode: 'csv_duplicate_header',
      delimiter,
      hasHeader: true,
      syntaxLine: rowStartLines[firstNonBlankIdx],
      rowErrors: [],
      totalRowErrors: 0,
    };
  }

  const rowErrors: TermbaseCsvRowError[] = [];
  let totalRowErrors = 0;
  const pushRowError = (err: TermbaseCsvRowError) => {
    totalRowErrors += 1;
    if (rowErrors.length < MAX_CSV_ROW_ERRORS) {
      rowErrors.push(err);
    }
  };

  if (columns.hasHeader) {
    const headerLine = rowStartLines[firstNonBlankIdx]!;
    for (let c = 0; c < firstRow.values.length; c += 1) {
      const bad = checkIllegalChars(firstRow.values[c]!);
      if (bad) {
        pushRowError({ line: headerLine, field: 'row', reason: bad });
        break;
      }
    }
  }

  const stamp = termbaseNow(options.now);
  const entries: TermbaseEntry[] = [];
  const dataStartIdx = columns.hasHeader ? firstNonBlankIdx + 1 : firstNonBlankIdx;

  for (let i = dataStartIdx; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (isBlankRow(row)) continue;
    const line = rowStartLines[i]!;
    let rowBad = false;

    // Validate every cell in the row so illegal bytes in extra columns are never silently dropped.
    const mappedFieldFor = (col: number): TermbaseCsvRowErrorField => {
      if (col === columns.sourceIdx) return 'source';
      if (col === columns.targetIdx) return 'target';
      if (col === columns.directionIdx) return 'direction';
      if (col === columns.kindIdx) return 'kind';
      if (col === columns.noteIdx) return 'note';
      return 'row';
    };

    for (let c = 0; c < row.values.length; c += 1) {
      const illegal = checkIllegalChars(row.values[c]!);
      if (illegal) {
        pushRowError({ line, field: mappedFieldFor(c), reason: illegal });
        rowBad = true;
      }
    }

    if (row.values.length <= Math.max(columns.sourceIdx, columns.targetIdx)) {
      pushRowError({ line, field: 'row', reason: 'missing_columns' });
      continue;
    }

    const source = (row.values[columns.sourceIdx] ?? '').trim();
    const target = (row.values[columns.targetIdx] ?? '').trim();
    const rawDirection = columns.directionIdx >= 0 ? (row.values[columns.directionIdx] ?? '').trim() : '';
    const rawKind = columns.kindIdx >= 0 ? (row.values[columns.kindIdx] ?? '').trim() : '';
    const note = columns.noteIdx >= 0 ? (row.values[columns.noteIdx] ?? '').trim() : '';

    if (!source) {
      pushRowError({ line, field: 'source', reason: 'missing_source' });
      rowBad = true;
    } else if (scalarLength(source) > TERMBASE_LIMITS.source.max) {
      pushRowError({ line, field: 'source', reason: 'field_too_long', max: TERMBASE_LIMITS.source.max });
      rowBad = true;
    }

    if (!target) {
      pushRowError({ line, field: 'target', reason: 'missing_target' });
      rowBad = true;
    } else if (scalarLength(target) > TERMBASE_LIMITS.target.max) {
      pushRowError({ line, field: 'target', reason: 'field_too_long', max: TERMBASE_LIMITS.target.max });
      rowBad = true;
    }

    let direction: TermbaseDirection | null = null;
    if (rawDirection) {
      direction = parseDirectionValue(rawDirection);
      if (direction === null) {
        pushRowError({ line, field: 'direction', reason: 'invalid_direction' });
        rowBad = true;
      }
    } else if (source) {
      direction = columns.defaultDirection ?? inferDirection(source);
    }

    let kind: TermbaseKind = 'community_term';
    if (rawKind) {
      const parsedKind = parseKindValue(rawKind);
      if (parsedKind === null) {
        pushRowError({ line, field: 'kind', reason: 'invalid_kind' });
        rowBad = true;
      } else {
        kind = parsedKind;
      }
    }

    if (scalarLength(note) > TERMBASE_LIMITS.note.max) {
      pushRowError({ line, field: 'note', reason: 'field_too_long', max: TERMBASE_LIMITS.note.max });
      rowBad = true;
    }

    if (!rowBad && direction !== null) {
      const id = `tb-${String(entries.length + 1).padStart(3, '0')}`;
      entries.push({
        id,
        source,
        target,
        direction,
        kind,
        note,
        updated_at: stamp,
      });
    }
  }

  if (totalRowErrors > 0) {
    return {
      ok: false,
      errorCode: 'csv_row_errors',
      delimiter,
      hasHeader: columns.hasHeader,
      rowErrors,
      totalRowErrors,
    };
  }

  if (entries.length === 0) {
    return {
      ok: false,
      errorCode: 'csv_empty',
      delimiter,
      hasHeader: columns.hasHeader,
      rowErrors: [],
      totalRowErrors: 0,
    };
  }

  if (entries.length > MAX_TERMBASE_ENTRIES) {
    return {
      ok: false,
      errorCode: 'csv_too_many_entries',
      delimiter,
      hasHeader: columns.hasHeader,
      entryCount: entries.length,
      rowErrors: [],
      totalRowErrors: 0,
    };
  }

  const candidate: Termbase = {
    format: TERMBASE_FORMAT,
    schema_version: 1,
    updated_at: stamp,
    entries,
  };

  try {
    serializeTermbase(candidate);
  } catch (error) {
    if (error instanceof TermbaseError && error.code === 'termbase_too_large') {
      return {
        ok: false,
        errorCode: 'csv_too_large',
        delimiter,
        hasHeader: columns.hasHeader,
        rowErrors: [],
        totalRowErrors: 0,
      };
    }
    throw error;
  }

  return {
    ok: true,
    termbase: validateTermbase(candidate),
    delimiter,
    hasHeader: columns.hasHeader,
    hasBom,
  };
}

/**
 * Serializes personal termbase entries to RFC 4180 CSV with UTF-8 BOM and CRLF
 * so Excel on Windows/macOS opens Chinese entries cleanly without mojibake.
 */
export function serializeTermbaseCsv(entries: readonly TermbaseEntry[]): string {
  const lines: string[] = ['source,target,direction,kind,note'];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    const fields = [e.source, e.target, e.direction, e.kind, e.note];
    for (let f = 0; f < fields.length; f += 1) {
      const bad = checkIllegalChars(fields[f]!);
      if (bad === 'nul_char') throw new TermbaseError('termbase_nul', `entries[${i}]`);
      if (bad === 'lone_surrogate') throw new TermbaseError('termbase_surrogate', `entries[${i}]`);
    }
    lines.push(fields.map(val => formatCsvCell(val, ',')).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function termbaseMergeKey(entry: Pick<TermbaseEntry, 'direction' | 'source'>): string {
  return `${entry.direction}\u0000${entry.source.trim().toLowerCase()}`;
}

/**
 * Computes a read-only preview of merging `incoming` into `existing`, including
 * official dictionary collision counts (reusing `findOfficialTermCollision`).
 */
export function summarizeTermbaseImport(
  existing: readonly TermbaseEntry[],
  incoming: readonly TermbaseEntry[],
  knownOfficialTerms?: OfficialTermIndex | readonly KnownOfficialTerm[],
): TermbaseImportSummary {
  const byKey = new Map<string, TermbaseEntry>();
  for (const item of existing) {
    byKey.set(termbaseMergeKey(item), item);
  }

  let added = 0;
  let updated = 0;
  let unchanged = 0;
  let officialCollisions = 0;

  for (const item of incoming) {
    if (knownOfficialTerms && findOfficialTermCollision(item, knownOfficialTerms)) {
      officialCollisions += 1;
    }
    const key = termbaseMergeKey(item);
    const cur = byKey.get(key);
    if (!cur) {
      added += 1;
      byKey.set(key, item);
    } else {
      const effectiveNote = item.note || cur.note;
      if (
        cur.source === item.source
        && cur.target === item.target
        && cur.kind === item.kind
        && cur.note === effectiveNote
      ) {
        unchanged += 1;
      } else {
        updated += 1;
        byKey.set(key, { ...cur, source: item.source, target: item.target, kind: item.kind, note: effectiveNote });
      }
    }
  }

  return {
    incomingCount: incoming.length,
    added,
    updated,
    unchanged,
    officialCollisions,
  };
}

/**
 * Merges validated `incoming` termbase entries into `existing` by `(direction, normalized source)`.
 * Existing matching entries are updated in place (preserving their id); new entries receive fresh ids.
 * Enforces `MAX_TERMBASE_ENTRIES` and `MAX_TERMBASE_BYTES`.
 */
export function mergeTermbaseEntries(
  existing: readonly TermbaseEntry[],
  incoming: readonly TermbaseEntry[],
  now: Date = new Date(),
): TermbaseMergeResult {
  const stamp = termbaseNow(now);
  const byKey = new Map<string, number>();
  const takenIds = new Set<string>();
  const merged: TermbaseEntry[] = existing.map((item, idx) => {
    byKey.set(termbaseMergeKey(item), idx);
    takenIds.add(item.id);
    return { ...item };
  });
  let nextIdNum = merged.length + 1;
  const allocateId = (): string => {
    for (;;) {
      const candidateId = `tb-${String(nextIdNum).padStart(3, '0')}`;
      nextIdNum += 1;
      if (!takenIds.has(candidateId)) {
        takenIds.add(candidateId);
        return candidateId;
      }
    }
  };

  let added = 0;
  let updated = 0;
  let unchanged = 0;

  for (const item of incoming) {
    const key = termbaseMergeKey(item);
    const idx = byKey.get(key);
    if (idx !== undefined) {
      const cur = merged[idx]!;
      const effectiveNote = item.note || cur.note;
      if (
        cur.source === item.source
        && cur.target === item.target
        && cur.kind === item.kind
        && cur.note === effectiveNote
      ) {
        unchanged += 1;
        continue;
      }
      merged[idx] = {
        ...cur,
        source: item.source,
        target: item.target,
        kind: item.kind,
        note: effectiveNote,
        updated_at: stamp,
      };
      updated += 1;
      continue;
    }
    if (merged.length >= MAX_TERMBASE_ENTRIES) {
      throw new TermbaseError('termbase_too_many_entries', `${merged.length + 1} entries`);
    }
    const id = allocateId();
    byKey.set(key, merged.length);
    merged.push({
      id,
      source: item.source,
      target: item.target,
      direction: item.direction,
      kind: item.kind,
      note: item.note,
      updated_at: item.updated_at || stamp,
    });
    added += 1;
  }

  const candidate: Termbase = {
    format: TERMBASE_FORMAT,
    schema_version: 1,
    updated_at: stamp,
    entries: merged,
  };
  serializeTermbase(candidate);
  const validated = validateTermbase(candidate);
  return {
    entries: validated.entries,
    added,
    updated,
    unchanged,
  };
}
