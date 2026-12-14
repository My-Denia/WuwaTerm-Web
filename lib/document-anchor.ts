// Bounded read-only document anchor extraction for `user-memory-context-v1` (Core ADR 0021)
// and `long-doc-ledger-v1` (Core ADR 0026).
// Pure and deterministic: mirrors Core's `SectionPathTracker`, `extract_document_anchor`,
// and `bounded_anchor_parts`, plus established renderings and character profiles.
import {
  DOCUMENT_ANCHOR_ENTITY_PROFILE_PRONOUNS,
  DOCUMENT_ANCHOR_RENDERING_AUTHORITIES,
  LONG_DOC_LEDGER_LIMITS,
  USER_MEMORY_CONTEXT_LIMITS,
} from './knowledge-query.js';
import {
  ENGLISH_FUNCTION_WORDS,
  HAS_HAN_RE,
  HEADING_RE,
  LIST_MARKER_RE,
  LONE_SURROGATE,
  PURE_NUMBER_OR_PUNCT_RE,
  SENTENCE_PUNCT_RE,
  buildSurfaceRegExp,
  cleanControlText,
  clipScalars,
  extractHeadingSpan,
  extractQuotedSpans,
  extractSpeakerSpan,
  scalarCount,
  splitNonEmptyLines,
  surfaceMatchInText,
} from './text-surface-helpers.ts';

export type DocumentAnchorRenderingAuthority = 'human' | 'auto';

export type DocumentAnchorRenderingPayload = {
  source: string;
  target: string;
  authority?: DocumentAnchorRenderingAuthority;
};

export type EntityProfilePronoun = '' | 'he' | 'she' | 'it' | 'they';

export type EntityProfile = {
  name: string;
  rendering: string;
  pronoun: EntityProfilePronoun;
  address: string;
};

export type DocumentAnchorEntityProfilePayload = {
  name: string;
  rendering?: string;
  pronoun?: EntityProfilePronoun;
  address?: string;
};

export type EntityProfileValidationErrorCode =
  | 'name_required'
  | 'name_too_long'
  | 'rendering_too_long'
  | 'address_too_long'
  | 'invalid_pronoun'
  | 'invalid_chars'
  | 'duplicate_name'
  | 'limit_reached'
  | 'budget_exceeded';

export type EntityProfileValidationResult =
  | { ok: true; profile: EntityProfile; totalScalars: number }
  | { ok: false; code: EntityProfileValidationErrorCode; max?: number };

export type ExtractedRenderingOrigin =
  | 'prompt_ref'
  | 'speaker'
  | 'quoted'
  | 'heading'
  | 'bracket'
  | 'proper_noun';

export type ExtractedRenderingCandidate = {
  source: string;
  target: string;
  origin: ExtractedRenderingOrigin;
};

export type DocumentAnchorPayload = {
  topic: string;
  section_heading?: string;
  section_path?: string[];
  active_entities: string[];
  established_renderings?: DocumentAnchorRenderingPayload[];
  entity_profiles?: DocumentAnchorEntityProfilePayload[];
};

export type ExtractDocumentAnchorOptions = {
  /** Enable `long-doc-ledger-v1` (Core ADR 0026) bounds and fields (12 pairs / 720 scalars / section_path / authority / entity_profiles). */
  longDocLedger?: boolean;
  /** Caller-maintained Markdown heading breadcrumb (e.g. from `SectionPathTracker`). */
  sectionPath?: readonly string[];
  /** Session character profiles (only emitted when `longDocLedger` is true). */
  entityProfiles?: readonly DocumentAnchorEntityProfilePayload[];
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
  /**
   * Source authority of this segment's translation:
   * - `'human'` for explicitly confirmed segments or human-edited segments; when `baselineTarget`
   *   is also provided, only candidates whose target changed from the baseline extraction are
   *   marked `'human'`, while unchanged candidates remain `'auto'`.
   * - `'auto'` (default) for untouched model output or unconfirmed text.
   */
  authority?: DocumentAnchorRenderingAuthority;
  /** Optional pre-edit machine baseline target used for pair-level edit attribution. */
  baselineTarget?: string | null;
};

export const ESTABLISHED_RENDERINGS_POOL_LIMIT = 256;

export type ExtractEstablishedRenderingsOptions = {
  direction: 'en' | 'zh';
  /** Explicit human-confirmed renderings that take priority (first-wins). */
  explicit?: readonly DocumentAnchorRenderingPayload[];
  /** Optional current segment source text used to keep relevant renderings within the pair cap. */
  currentSource?: string;
  /** Enable `long-doc-ledger-v1` (12 pairs / 720 scalars / authority / recurrence ranking). Defaults to false (pre-ledger 6 pairs / 420 scalars). */
  longDocLedger?: boolean;
  /** Optional cap override, clamped to 12 when `longDocLedger` is true or 6 otherwise. */
  maxPairs?: number;
  /** Optional total scalar budget, clamped to 720 when `longDocLedger` is true or 420 otherwise. */
  maxTotalScalars?: number;
  /** Optional document-level pool cap (defaults to `ESTABLISHED_RENDERINGS_POOL_LIMIT`, 256). */
  poolLimit?: number;
};

export type EstablishedRenderingAccumulatorOptions = {
  direction: 'en' | 'zh';
  explicit?: readonly DocumentAnchorRenderingPayload[];
  poolLimit?: number;
};

export type EstablishedRenderingProjectionOptions = {
  currentSource?: string;
  /** Enable `long-doc-ledger-v1` (12 pairs / 720 scalars / authority / recurrence ranking). Defaults to false (pre-ledger 6 pairs / 420 scalars). */
  longDocLedger?: boolean;
  maxPairs?: number;
  maxTotalScalars?: number;
};

export type EstablishedRenderingAccumulator = {
  addSegment(segment: EstablishedRenderingSegment): void;
  project(options?: EstablishedRenderingProjectionOptions): DocumentAnchorRenderingPayload[];
  poolSize(): number;
};

const ANCHOR_SEGMENT_WINDOW = 8;
const QUOTED_SPAN_RE = /[《「『“]([^《》「」『』“”\n]{1,40})[》」』”]/gu;
const LATIN_NAME_RE = /[A-Z][A-Za-z0-9'’-]{1,}/gu;
const CAP_MULTIWORD_RE = /\b[A-Z][A-Za-z0-9'’.-]*(?:\s+(?:(?:of|the|and|in|on|at|to|for|de|la|du)\s+){0,2}[A-Z][A-Za-z0-9'’.-]*){1,4}\b/gu;
// Bracketed bilingual names, positively bounded forms only (mirrors Core
// `document_anchor.py`): a whole-line standalone `name（译名）` line, and a Latin
// proper name annotated with a pure-CJK name in parentheses. Mid-sentence CJK
// left sides have no reliable word boundary and are never harvested.
// Positional capture groups only: the ES2017 target rejects named groups.
const WHOLE_LINE_BRACKET_PARTS_RE = /^([^（(，。；：、,.!?！？「『“”"']{1,30}?)[ \t]*[（(]([^（）()，。；：、,.!?！？「『“”"']{1,30})[）)]$/u;
// The only lowercase words a strict Title Case name may contain, as middle
// words. One set feeds both the annotated-bracket regex below and
// `isStrictLatinName` so the two can never drift apart.
const STRICT_TITLE_CONNECTORS: ReadonlySet<string> = new Set(['of', 'the', 'in', 'on', 'to', 'for', 'and']);
const STRICT_TITLE_CONNECTOR_RE_SOURCE = [...STRICT_TITLE_CONNECTORS].sort().join('|');
// The Latin side keeps those connectors as lowercase middle words, so
// `City of Echoes（回音城）` annotates the full name, never just its tail
// word; `isStrictLatinName` re-validates the captured shape. The consumed
// prefix enforces the same left boundary as Core's lookbehind.
const ANNOTATED_LATIN_BRACKET_RE = new RegExp(
  `(?:^|[^A-Za-z0-9])([A-Z][A-Za-z0-9'’\\-]*(?:[ \\t]+(?:[A-Z][A-Za-z0-9'’\\-]*|${STRICT_TITLE_CONNECTOR_RE_SOURCE})){0,5})[ \\t]*[（(]([\\u4e00-\\u9fff]{1,12})[）)]`,
  'gu',
);
const LATIN_TOKEN_RE = /[A-Za-z][A-Za-z0-9'’\-]*/gu;

const PROMPT_REF_PRIORITY: Readonly<Record<string, number>> = {
  locked_term: 0,
  user_glossary: 1,
  dictionary_reference: 2,
  domain_knowledge: 3,
};

// Matches Python `str.strip()` edge whitespace (JS `\s` plus U+001C..U+001F and U+0085 NEL)
// so trimmed fields always satisfy Core and BFF `UNICODE_EDGE_BLANK` checks.
const UNICODE_EDGE_TRIM_RE = /^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/gu;

function trimUnicode(text: string): string {
  return text.replace(UNICODE_EDGE_TRIM_RE, '');
}

function isRenderingAuthority(value: unknown): value is DocumentAnchorRenderingAuthority {
  return typeof value === 'string' && (DOCUMENT_ANCHOR_RENDERING_AUTHORITIES as readonly string[]).includes(value);
}

function isEntityProfilePronoun(value: unknown): value is EntityProfilePronoun {
  return typeof value === 'string' && (DOCUMENT_ANCHOR_ENTITY_PROFILE_PRONOUNS as readonly string[]).includes(value);
}

/**
 * Clamp a Markdown heading breadcrumb to at most 3 levels and 120 scalars total,
 * dropping outermost levels first (mirrors Core `_bounded_path`).
 */
export function boundedSectionPath(rawPath: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(rawPath) || rawPath.length === 0) return [];
  const levels: string[] = [];
  for (const item of rawPath) {
    if (levels.length >= LONG_DOC_LEDGER_LIMITS.documentAnchorPathLevels) break;
    if (typeof item !== 'string') break;
    const level = trimUnicode(clipScalars(cleanControlText(item), USER_MEMORY_CONTEXT_LIMITS.documentAnchorHeading));
    if (!level) break;
    levels.push(level);
  }
  const totalScalars = () => levels.reduce((sum, level) => sum + scalarCount(level), 0);
  while (levels.length > 1 && totalScalars() > LONG_DOC_LEDGER_LIMITS.documentAnchorPath) {
    levels.shift();
  }
  if (levels.length === 1) {
    const clipped = trimUnicode(clipScalars(levels[0]!, LONG_DOC_LEDGER_LIMITS.documentAnchorPath));
    return clipped ? [clipped] : [];
  }
  return levels;
}

/**
 * Incremental Markdown heading depth stack (mirrors Core `SectionPathTracker`).
 * Keeps each heading's true Markdown `#` depth, pops all stack entries at `>= depth`
 * before pushing, and slices the displayed breadcrumb to the deepest 3 levels / <= 120 scalars.
 */
export class SectionPathTracker {
  private readonly levels: Array<{ depth: number; title: string }> = [];

  feed(segment: string): string[] {
    if (typeof segment !== 'string' || !segment) return this.path;
    for (const line of segment.split(/\r?\n/u)) {
      const match = HEADING_RE.exec(line);
      if (!match) continue;
      const title = trimUnicode(cleanControlText(match[2]!));
      if (!title) continue;
      const depth = match[1]!.length;
      while (this.levels.length > 0 && this.levels[this.levels.length - 1]!.depth >= depth) {
        this.levels.pop();
      }
      this.levels.push({ depth, title });
    }
    return this.path;
  }

  get path(): string[] {
    if (this.levels.length === 0) return [];
    const tail = this.levels.slice(-LONG_DOC_LEDGER_LIMITS.documentAnchorPathLevels).map(item => item.title);
    return boundedSectionPath(tail);
  }
}

/** Computes the active heading breadcrumb before `currentIndex` across all preceding segments. */
export function extractSectionPath(segments: readonly string[], currentIndex: number): string[] {
  if (!Number.isInteger(currentIndex) || currentIndex <= 0) return [];
  const limit = Math.min(currentIndex, segments.length);
  const tracker = new SectionPathTracker();
  for (let i = 0; i < limit; i += 1) {
    tracker.feed(segments[i] ?? '');
  }
  return tracker.path;
}

export function entityProfileScalarCount(
  profile: Pick<DocumentAnchorEntityProfilePayload, 'name' | 'rendering' | 'pronoun' | 'address'>,
): number {
  return scalarCount(profile.name)
    + scalarCount(profile.rendering ?? '')
    + scalarCount(profile.pronoun ?? '')
    + scalarCount(profile.address ?? '');
}

export function totalEntityProfileScalars(profiles: readonly EntityProfile[]): number {
  let total = 0;
  for (const profile of profiles) {
    total += entityProfileScalarCount(profile);
  }
  return total;
}

/**
 * Trims and validates one character profile draft against Core ADR 0026 & BFF
 * `validDocumentAnchorEntityProfile` / `LONG_DOC_LEDGER_LIMITS` bounds.
 */
export function validateEntityProfileDraft(
  draft: { name: string; rendering?: string; pronoun?: string; address?: string },
  existing: readonly EntityProfile[],
  editingIndex: number | null = null,
): EntityProfileValidationResult {
  const rawName = draft.name ?? '';
  const rawRendering = draft.rendering ?? '';
  const rawPronoun = draft.pronoun ?? '';
  const rawAddress = draft.address ?? '';
  for (const raw of [rawName, rawRendering, rawAddress]) {
    if (raw.includes('\u0000') || LONE_SURROGATE.test(raw)) {
      return { ok: false, code: 'invalid_chars' };
    }
  }
  if (!isEntityProfilePronoun(rawPronoun)) {
    return { ok: false, code: 'invalid_pronoun' };
  }
  const name = trimUnicode(rawName);
  const rendering = trimUnicode(rawRendering);
  const address = trimUnicode(rawAddress);
  if (!name) {
    return { ok: false, code: 'name_required' };
  }
  if (scalarCount(name) > USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntity) {
    return { ok: false, code: 'name_too_long', max: USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntity };
  }
  if (scalarCount(rendering) > USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide) {
    return { ok: false, code: 'rendering_too_long', max: USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide };
  }
  if (scalarCount(address) > LONG_DOC_LEDGER_LIMITS.documentAnchorProfileAddress) {
    return { ok: false, code: 'address_too_long', max: LONG_DOC_LEDGER_LIMITS.documentAnchorProfileAddress };
  }
  const normalizedName = name.toLowerCase();
  const isEditing = editingIndex !== null && Number.isInteger(editingIndex) && editingIndex >= 0 && editingIndex < existing.length;
  for (let i = 0; i < existing.length; i += 1) {
    if (isEditing && i === editingIndex) continue;
    if (existing[i]!.name.toLowerCase() === normalizedName) {
      return { ok: false, code: 'duplicate_name' };
    }
  }
  if (!isEditing && existing.length >= LONG_DOC_LEDGER_LIMITS.documentAnchorEntityProfiles) {
    return { ok: false, code: 'limit_reached', max: LONG_DOC_LEDGER_LIMITS.documentAnchorEntityProfiles };
  }
  const profile: EntityProfile = { name, rendering, pronoun: rawPronoun, address };
  const nextList = isEditing
    ? existing.map((item, idx) => (idx === editingIndex ? profile : item))
    : [...existing, profile];
  const totalScalars = totalEntityProfileScalars(nextList);
  if (totalScalars > LONG_DOC_LEDGER_LIMITS.documentAnchorEntityProfileScalars) {
    return { ok: false, code: 'budget_exceeded', max: LONG_DOC_LEDGER_LIMITS.documentAnchorEntityProfileScalars };
  }
  return { ok: true, profile, totalScalars };
}

/**
 * Clamps and projects character profiles to the wire shape accepted by Core & BFF
 * (at most 6 entries, <= 180 profile scalars, and fitting within `remainingTotalBudget`).
 * Omits empty optional fields, matching Core `EntityProfile.as_prompt_dict()`.
 */
export function sanitizeEntityProfilesForAnchor(
  rawProfiles: readonly DocumentAnchorEntityProfilePayload[] | null | undefined,
  remainingTotalBudget: number = LONG_DOC_LEDGER_LIMITS.documentAnchorTotal,
): DocumentAnchorEntityProfilePayload[] {
  if (!Array.isArray(rawProfiles) || rawProfiles.length === 0 || remainingTotalBudget <= 0) return [];
  const out: DocumentAnchorEntityProfilePayload[] = [];
  const seen = new Set<string>();
  let profileScalars = 0;
  for (const item of rawProfiles) {
    if (out.length >= LONG_DOC_LEDGER_LIMITS.documentAnchorEntityProfiles) break;
    if (!item || typeof item.name !== 'string') continue;
    const name = trimUnicode(clipScalars(cleanControlText(item.name), USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntity));
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    const rendering = typeof item.rendering === 'string'
      ? trimUnicode(clipScalars(cleanControlText(item.rendering), USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide))
      : '';
    const pronoun: EntityProfilePronoun = isEntityProfilePronoun(item.pronoun) ? item.pronoun : '';
    const address = typeof item.address === 'string'
      ? trimUnicode(clipScalars(cleanControlText(item.address), LONG_DOC_LEDGER_LIMITS.documentAnchorProfileAddress))
      : '';
    const cost = scalarCount(name) + scalarCount(rendering) + scalarCount(pronoun) + scalarCount(address);
    if (profileScalars + cost > LONG_DOC_LEDGER_LIMITS.documentAnchorEntityProfileScalars) break;
    if (profileScalars + cost > remainingTotalBudget) break;
    seen.add(key);
    out.push({
      name,
      ...(rendering ? { rendering } : {}),
      ...(pronoun ? { pronoun } : {}),
      ...(address ? { address } : {}),
    });
    profileScalars += cost;
  }
  return out;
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

export type DocumentAnchorBase = {
  topic: string;
  sectionHeading: string;
  sectionPath: string[];
  useSectionPath: boolean;
  activeEntities: string[];
  entityProfiles: DocumentAnchorEntityProfilePayload[];
  baseUsedScalars: number;
  maxPairs: number;
  maxTotalScalars: number;
  remainingRenderingScalars: number;
};

/**
 * Computes the base document anchor fields (`topic`, `section_heading`/`section_path`,
 * `active_entities`, and `entity_profiles` in `longDocLedger` mode) plus the exact
 * remaining scalar budget available for `established_renderings`.
 */
export function extractDocumentAnchorBase(
  segments: readonly string[],
  currentIndex: number,
  options: ExtractDocumentAnchorOptions = {},
): DocumentAnchorBase | null {
  if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= segments.length) {
    return null;
  }
  const longDocLedger = options.longDocLedger === true;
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

  const boundedPath = boundedSectionPath(options.sectionPath);
  let rawHeading = '';
  if (boundedPath.length > 0) {
    if (!longDocLedger) {
      rawHeading = boundedPath[boundedPath.length - 1]!;
    }
  } else {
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
  }

  const rawEntities = activeEntitiesOf(preceding);

  const topic = trimUnicode(clipScalars(cleanControlText(rawTopic), USER_MEMORY_CONTEXT_LIMITS.documentAnchorTopic));
  const useSectionPath = longDocLedger && boundedPath.length > 0;
  const sectionHeading = useSectionPath
    ? ''
    : trimUnicode(clipScalars(cleanControlText(rawHeading), USER_MEMORY_CONTEXT_LIMITS.documentAnchorHeading));
  const pathScalars = useSectionPath
    ? boundedPath.reduce((sum, level) => sum + scalarCount(level), 0)
    : 0;
  let used = scalarCount(topic) + (useSectionPath ? pathScalars : scalarCount(sectionHeading));

  const activeEntities: string[] = [];
  for (const item of rawEntities) {
    if (activeEntities.length >= USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntities) break;
    const entity = trimUnicode(clipScalars(cleanControlText(item), USER_MEMORY_CONTEXT_LIMITS.documentAnchorEntity));
    if (!entity || activeEntities.includes(entity)) continue;
    const len = scalarCount(entity);
    if (used + len > USER_MEMORY_CONTEXT_LIMITS.documentAnchorBase) break;
    activeEntities.push(entity);
    used += len;
  }

  const maxPairs = longDocLedger
    ? LONG_DOC_LEDGER_LIMITS.documentAnchorEstablishedRenderings
    : USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings;
  const maxTotalScalars = longDocLedger
    ? LONG_DOC_LEDGER_LIMITS.documentAnchorTotal
    : USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal;

  // Reserve explicit user-authored character profiles first in long-doc mode
  // (<= 180 scalars, and base <= 280 -> 460 <= 720) so auto-harvested renderings never crowd them out.
  const entityProfiles = longDocLedger
    ? sanitizeEntityProfilesForAnchor(options.entityProfiles, maxTotalScalars - used)
    : [];
  const profileScalars = entityProfiles.reduce((sum, p) => sum + entityProfileScalarCount(p), 0);
  used += profileScalars;

  return {
    topic,
    sectionHeading,
    sectionPath: boundedPath,
    useSectionPath,
    activeEntities,
    entityProfiles,
    baseUsedScalars: used,
    maxPairs,
    maxTotalScalars,
    remainingRenderingScalars: Math.max(0, maxTotalScalars - used),
  };
}

/**
 * Attaches bounded `established_renderings` to a precomputed `DocumentAnchorBase`.
 * In `longDocLedger` mode, if raw renderings still exceed `base.remainingRenderingScalars`
 * or `base.maxPairs`, selects current-segment hits first (then `human` before `auto` within
 * each tier) before emitting selected pairs in Core's authority order (`human` before `auto`).
 */
export function finalizeDocumentAnchor(
  base: DocumentAnchorBase,
  establishedRenderings: readonly DocumentAnchorRenderingPayload[] = [],
  options: { longDocLedger?: boolean; currentSource?: string } = {},
): DocumentAnchorPayload | null {
  const longDocLedger = options.longDocLedger === true;

  // Deduplicate established renderings by source (one rendering per source; `human` replaces `auto`).
  type MergedEntry = {
    key: string;
    source: string;
    target: string;
    authority: DocumentAnchorRenderingAuthority;
    pairLen: number;
    originalIndex: number;
  };
  const merged = new Map<string, MergedEntry>();
  const mergedOrder: string[] = [];
  for (const item of establishedRenderings) {
    const source = trimUnicode(clipScalars(cleanControlText(item.source), USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide));
    const target = trimUnicode(clipScalars(cleanControlText(item.target), USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide));
    if (!source || !target) continue;
    const authority: DocumentAnchorRenderingAuthority = isRenderingAuthority(item.authority) ? item.authority : 'auto';
    const key = source.toLowerCase();
    const pairLen = scalarCount(source) + scalarCount(target);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { key, source, target, authority, pairLen, originalIndex: mergedOrder.length });
      mergedOrder.push(key);
    } else if (authority === 'human' && existing.authority !== 'human') {
      merged.set(key, { key, source, target, authority, pairLen, originalIndex: existing.originalIndex });
    }
  }

  let renderings: DocumentAnchorRenderingPayload[];
  if (longDocLedger) {
    const entries = mergedOrder.map(key => merged.get(key)!);
    const totalScalars = entries.reduce((sum, entry) => sum + entry.pairLen, 0);
    const needsTrim = entries.length > base.maxPairs || totalScalars > base.remainingRenderingScalars;
    let selected: MergedEntry[];
    if (!needsTrim) {
      selected = entries;
    } else {
      const currentSource = options.currentSource ?? '';
      const ranked = entries.map(entry => ({
        entry,
        inCurrent: currentSource.length > 0 && surfaceMatchInText(currentSource, entry.source) !== null ? 0 : 1,
        authorityRank: entry.authority === 'human' ? 0 : 1,
      }));
      ranked.sort((a, b) => (
        (a.inCurrent - b.inCurrent)
        || (a.authorityRank - b.authorityRank)
        || (a.entry.originalIndex - b.entry.originalIndex)
      ));
      selected = [];
      let usedScalars = 0;
      for (const { entry } of ranked) {
        if (selected.length >= base.maxPairs) break;
        if (usedScalars + entry.pairLen > base.remainingRenderingScalars) continue;
        selected.push(entry);
        usedScalars += entry.pairLen;
      }
    }
    const orderedOut = [
      ...selected.filter(entry => entry.authority === 'human'),
      ...selected.filter(entry => entry.authority !== 'human'),
    ];
    renderings = orderedOut.map(entry => ({
      source: entry.source,
      target: entry.target,
      authority: entry.authority,
    }));
  } else {
    renderings = [];
    let usedScalars = 0;
    for (const key of mergedOrder) {
      if (renderings.length >= base.maxPairs) break;
      const entry = merged.get(key)!;
      if (usedScalars + entry.pairLen > base.remainingRenderingScalars) break;
      renderings.push({ source: entry.source, target: entry.target });
      usedScalars += entry.pairLen;
    }
  }

  if (
    !base.topic
    && !base.sectionHeading
    && !base.useSectionPath
    && base.activeEntities.length === 0
    && renderings.length === 0
    && base.entityProfiles.length === 0
  ) {
    return null;
  }

  return {
    topic: base.topic,
    ...(base.useSectionPath ? { section_path: base.sectionPath } : { section_heading: base.sectionHeading }),
    active_entities: base.activeEntities,
    ...(renderings.length > 0 ? { established_renderings: renderings } : {}),
    ...(base.entityProfiles.length > 0 ? { entity_profiles: base.entityProfiles } : {}),
  };
}

/**
 * Extracts a bounded, read-only `DocumentAnchorBody` for segment `currentIndex` of `segments`,
 * optionally carrying established `(source, target)` renderings, a Markdown `sectionPath`,
 * and session `entityProfiles`.
 *
 * When `options.longDocLedger` is true (`long-doc-ledger-v1`, Core ADR 0026):
 * - Emits `section_path` (omitting `section_heading`) when a non-empty breadcrumb is available;
 * - Clamps `established_renderings` to at most 12 pairs and the exact remaining scalar budget
 *   after base anchor and `entity_profiles` (total <= 720), selecting current-segment hits first
 *   and emitting selected pairs in Core's authority order (`human` before `auto`);
 * - Emits `entity_profiles` (at most 6 entries / 180 scalars).
 *
 * When `options.longDocLedger` is false/omitted (pre-ledger Core):
 * - Falls back the deepest level of `sectionPath` to `section_heading` and omits `section_path`;
 * - Clamps `established_renderings` to 6 pairs / 420 scalars without `authority`;
 * - Omits `entity_profiles`.
 *
 * Returns `null` when nothing is populated (e.g. first segment with no preceding context or profiles).
 */
export function extractDocumentAnchor(
  segments: readonly string[],
  currentIndex: number,
  establishedRenderings: readonly DocumentAnchorRenderingPayload[] = [],
  options: ExtractDocumentAnchorOptions = {},
): DocumentAnchorPayload | null {
  const base = extractDocumentAnchorBase(segments, currentIndex, options);
  if (base === null) return null;
  return finalizeDocumentAnchor(base, establishedRenderings, {
    longDocLedger: options.longDocLedger === true,
    currentSource: segments[currentIndex] ?? '',
  });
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
  } else if (len < 1 || len > 24) {
    return false;
  }
  return true;
}

/**
 * Strict Title Case proper-name shape for a Latin span (mirrors Core
 * `_is_strict_latin_name`): every content word capitalized, no contractions,
 * first/last words never function words, and only small connectors
 * (of/the/in/on/to/for/and) may appear lowercase in the middle.
 */
function isStrictLatinName(span: string, minTokens = 1): boolean {
  if (/[\u4e00-\u9fff]/u.test(span)) return false;
  const tokens = span.match(LATIN_TOKEN_RE) ?? [];
  if (tokens.length < minTokens || tokens.length > 6) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.includes("'") || token.includes('’')) return false;
    const folded = token.toLowerCase();
    if (i === 0 || i === tokens.length - 1) {
      if (!/^[A-Z]/u.test(token) || ENGLISH_FUNCTION_WORDS.has(folded)) return false;
    } else if (STRICT_TITLE_CONNECTORS.has(folded)) {
      continue;
    } else if (!/^[A-Z]/u.test(token) || ENGLISH_FUNCTION_WORDS.has(folded)) {
      return false;
    }
  }
  return true;
}

type QuoteSpan = { text: string; kind: 'book' | 'other'; standalone: boolean };

function extractQuotedProperSpans(text: string, isLatinSide: boolean): QuoteSpan[] {
  const chars = Array.from(text);
  return extractQuotedSpans(text)
    .filter(span => isProperQuotedSpan(span.text, isLatinSide))
    .map((span) => {
      // `extractQuotedSpans` coords point at the trimmed inner text, so walk
      // outward over padding to the real delimiters: `《 无冠者 》` is still a
      // book title (mirrors Core's span kinds).
      let open = span.start - 1;
      while (open >= 0 && (chars[open] === ' ' || chars[open] === '\t')) open -= 1;
      let close = span.end;
      while (close < chars.length && (chars[close] === ' ' || chars[close] === '\t')) close += 1;
      // Only 《...》 is positive title evidence on its own; 「」/『』/“”/"" are
      // ordinary quotes (mirrors Core's book/other span kinds).
      const kind = chars[open] === '《' && chars[close] === '》' ? 'book' as const : 'other' as const;
      const remainder = (
        chars.slice(0, open >= 0 ? open : span.start).join('')
        + chars.slice(close + 1).join('')
      ).replace(/^[\s，。；！？.!?;：:]+/u, '').replace(/[\s，。；！？.!?;：:]+$/u, '');
      return { text: span.text, kind, standalone: remainder === '' };
    });
}

/**
 * Pair-level quote evidence (mirrors Core): a 《》 title on either side, or an
 * English side that is a >=2-word strict Title Case name. Single-word ordinary
 * quotes (`"Run"`, `"Suoming"`) and dialogue quotes never pair. A pair of
 * ordinary quotes where either side is a standalone whole-line quote is
 * dialogue, not a name mention (Core `_span_base_clean`); a 《》 title on
 * either side keeps its whole-line harvest.
 */
function hasQuoteEvidence(src: QuoteSpan, tgt: QuoteSpan): boolean {
  if (src.kind === 'other' && tgt.kind === 'other' && (src.standalone || tgt.standalone)) return false;
  return src.kind === 'book'
    || tgt.kind === 'book'
    || isStrictLatinName(src.text, 2)
    || isStrictLatinName(tgt.text, 2);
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

function uniqueQuoteSpans(list: readonly QuoteSpan[]): QuoteSpan[] {
  const seen = new Set<string>();
  const out: QuoteSpan[] = [];
  for (const item of list) {
    const key = item.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Pure per-segment rendering extractor shared by `document_anchor.established_renderings`
 * and client-side cross-segment consistency LQA (`lib/consistency-lqa.ts`).
 * Reuses the exact speaker-tag, book-title/quoted, heading, bracketed bilingual, and
 * strict proper-noun rules without duplicating them.
 */
export function extractSegmentRenderingCandidates(
  segment: EstablishedRenderingSegment,
  direction: 'en' | 'zh',
  knownBySource: ReadonlyMap<string, string> = new Map(),
  options: { includeKnownHits?: boolean } = {},
): ExtractedRenderingCandidate[] {
  const sourceText = cleanControlText(segment.source ?? '');
  const targetText = cleanControlText(segment.target ?? '');
  if (!sourceText.trim() || !targetText.trim()) return [];

  const includeKnownHits = options.includeKnownHits === true;
  const out: ExtractedRenderingCandidate[] = [];
  const localKnown = new Map<string, string>();
  const lookupKnown = (key: string) => localKnown.get(key) ?? knownBySource.get(key);
  const maxSide = USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide;
  const record = (source: string, target: string, origin: ExtractedRenderingOrigin) => {
    out.push({ source, target, origin });
    const key = source.toLowerCase();
    if (!localKnown.has(key) && !knownBySource.has(key)) localKnown.set(key, target);
  };

  // 1. Verified `prompt_references` from Core responses (highest confidence; covers single-char names like 心 -> Hsin).
  if (Array.isArray(segment.promptReferences) && segment.promptReferences.length > 0) {
    const rankedRefs = segment.promptReferences
      .map((ref, idx) => ({ ref, idx, prio: PROMPT_REF_PRIORITY[ref.kind] }))
      .filter((item): item is { ref: EstablishedRenderingPromptRef; idx: number; prio: number } => item.prio !== undefined)
      .sort((a, b) => a.prio - b.prio || a.idx - b.idx);

    for (const { ref } of rankedRefs) {
      const rawSrc = cleanControlText(ref.source || (direction === 'en' ? ref.zh : ref.en)).trim();
      const rawTgt = cleanControlText(direction === 'en' ? ref.en : ref.zh).trim();
      if (!rawSrc || !rawTgt) continue;
      if (scalarCount(rawSrc) > maxSide || scalarCount(rawTgt) > maxSide) continue;
      if (surfaceMatchInText(sourceText, rawSrc) && surfaceMatchInText(targetText, rawTgt)) {
        record(rawSrc, rawTgt, 'prompt_ref');
      }
    }
  }

  const srcIsLatin = direction === 'zh';
  const tgtIsLatin = direction === 'en';
  const srcLines = splitNonEmptyLines(sourceText);
  const tgtLines = splitNonEmptyLines(targetText);
  const sameLineCount = srcLines.length > 0 && srcLines.length === tgtLines.length;

  // 2. Line-aligned speaker tags (e.g. `秧秧：...` <-> `Yangyang: ...`).
  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcSpeaker = extractSpeakerSpan(srcLines[i]!, { stripListMarker: true, isLatinSide: srcIsLatin });
      const tgtSpeaker = extractSpeakerSpan(tgtLines[i]!, { stripListMarker: true, isLatinSide: tgtIsLatin });
      if (srcSpeaker && tgtSpeaker && scalarCount(srcSpeaker.text) <= maxSide && scalarCount(tgtSpeaker.text) <= maxSide) {
        record(srcSpeaker.text, tgtSpeaker.text, 'speaker');
      }
    }
  }

  // 3. Quoted and book-title proper nouns (`《》`, `「」`, `『』`, `“”`, `""`).
  // Eliminate already-known renderings first so ZH/EN modifier order inversions never cross-pair,
  // and pair strictly within aligned lines (never falling back to cross-line pairing).
  const pairQuotedLists = (rawSrcList: readonly QuoteSpan[], rawTgtList: readonly QuoteSpan[]) => {
    const srcUnique = uniqueQuoteSpans(rawSrcList);
    const tgtUnique = uniqueQuoteSpans(rawTgtList);
    if (srcUnique.length === 0 || tgtUnique.length === 0) return;
    const remainingSrc: QuoteSpan[] = [];
    const consumedTargets = new Set<string>();
    for (const s of srcUnique) {
      const knownTgt = lookupKnown(s.text.toLowerCase());
      if (knownTgt) {
        const hit = tgtUnique.find(t => t.text.toLowerCase() === knownTgt.toLowerCase());
        if (hit) {
          if (includeKnownHits && hasQuoteEvidence(s, hit)) record(s.text, hit.text, 'quoted');
          consumedTargets.add(hit.text.toLowerCase());
          continue;
        }
      }
      const verbatim = tgtUnique.find(t => t.text.toLowerCase() === s.text.toLowerCase() && !consumedTargets.has(t.text.toLowerCase()));
      if (verbatim) {
        if (hasQuoteEvidence(s, verbatim)) record(s.text, verbatim.text, 'quoted');
        consumedTargets.add(verbatim.text.toLowerCase());
        continue;
      }
      remainingSrc.push(s);
    }
    const remainingTgt = tgtUnique.filter(t => !consumedTargets.has(t.text.toLowerCase()));
    if (remainingSrc.length === 1 && remainingTgt.length === 1 && hasQuoteEvidence(remainingSrc[0]!, remainingTgt[0]!)) {
      record(remainingSrc[0]!.text, remainingTgt[0]!.text, 'quoted');
    }
  };

  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      pairQuotedLists(
        extractQuotedProperSpans(srcLines[i]!.text, srcIsLatin),
        extractQuotedProperSpans(tgtLines[i]!.text, tgtIsLatin),
      );
    }
  }

  // 4. Capitalized multi-word proper nouns:
  // 4a. Heading-aligned short proper nouns (`## 乘霄山` <-> `## Mt. Firmament`).
  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcHeading = extractHeadingSpan(srcLines[i]!)?.text ?? null;
      const tgtHeading = extractHeadingSpan(tgtLines[i]!)?.text ?? null;
      if (!srcHeading || !tgtHeading) continue;
      if (direction === 'en') {
        const cap = normalizeCapMultiWord(tgtHeading);
        if (cap && cap === tgtHeading && isConciseNonSentencePhrase(srcHeading, 16) && HAS_HAN_RE.test(srcHeading)) {
          record(srcHeading, tgtHeading, 'heading');
        }
      } else {
        const cap = normalizeCapMultiWord(srcHeading);
        if (cap && cap === srcHeading && isConciseNonSentencePhrase(tgtHeading, 16) && HAS_HAN_RE.test(tgtHeading)) {
          record(srcHeading, tgtHeading, 'heading');
        }
      }
    }
  }

  // 4b. Bracketed bilingual names, positively bounded forms only (mirrors Core):
  // a whole-line standalone `name（译名）` on both aligned lines (one side retained
  // verbatim anchors the pair), or a Latin proper name annotated with a pure-CJK
  // name. Mid-sentence CJK brackets are never harvested, and never guess
  // unbounded CJK prefixes before `（Latin）`.
  const wholeLineSideOk = (token: string): boolean => {
    if (!token) return false;
    const latinTokens = token.match(LATIN_TOKEN_RE) ?? [];
    if (latinTokens.length > 0) return isStrictLatinName(latinTokens.join(' '));
    const len = scalarCount(token);
    return len >= 1 && len <= 6;
  };
  const wholeLineBracket = (line: string): [string, string] | null => {
    const candidate = line.trim().replace(LIST_MARKER_RE, '');
    const match = WHOLE_LINE_BRACKET_PARTS_RE.exec(candidate);
    if (!match) return null;
    const left = match[1]!.trim();
    const right = match[2]!.trim();
    if (!wholeLineSideOk(left) || !wholeLineSideOk(right)) return null;
    return left && right ? [left, right] : null;
  };
  const annotatedBrackets = (line: string): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    for (const match of line.matchAll(ANNOTATED_LATIN_BRACKET_RE)) {
      const latin = match[1]!;
      // A sentence-initial capitalized function word (`In the Black
      // Shores（黑海岸）` / `The City of Echoes（回音城）`) is bridged into
      // the capture by the lowercase connector and would make strict
      // validation reject the whole name, skipping past the bracket
      // entirely. Strip leading function-word tokens by offset
      // (preserving the captured spacing) and validate the remainder;
      // possessive tokens are never stripped. Callers consume only this
      // stripped candidate, so the verbatim exclusion set below holds the
      // exact proper name, never the sentence-initial whole.
      let start = 0;
      for (const token of latin.matchAll(LATIN_TOKEN_RE)) {
        const text = token[0]!;
        if (text.includes("'") || text.includes('’')) break;
        if (!ENGLISH_FUNCTION_WORDS.has(text.toLowerCase())) break;
        start = (token.index ?? 0) + text.length;
      }
      const candidate = latin.slice(start).replace(/^[ \t]+|[ \t]+$/gu, '');
      if (isStrictLatinName(candidate)) out.push([candidate, match[2]!]);
    }
    return out;
  };
  if (sameLineCount) {
    for (let i = 0; i < srcLines.length; i += 1) {
      const srcLineText = srcLines[i]!.text;
      const tgtLineText = tgtLines[i]!.text;
      const srcWhole = wholeLineBracket(srcLineText);
      const tgtWhole = wholeLineBracket(tgtLineText);
      if (srcWhole && tgtWhole) {
        const [srcLeft, srcRight] = srcWhole;
        const [tgtLeft, tgtRight] = tgtWhole;
        if (srcLeft === tgtLeft && srcRight !== tgtRight) record(srcRight, tgtRight, 'bracket');
        else if (srcRight === tgtRight && srcLeft !== tgtLeft) record(srcLeft, tgtLeft, 'bracket');
        else if (srcLeft === tgtRight && srcRight === tgtLeft) record(srcLeft, tgtLeft, 'bracket');
        continue;
      }
      const srcAnnotations = annotatedBrackets(srcLineText);
      const tgtAnnotations = annotatedBrackets(tgtLineText);
      const matchedLatin = new Set(
        srcAnnotations.map(([latin]) => latin).filter(latin => tgtAnnotations.some(([tgtLatin]) => tgtLatin === latin)),
      );
      for (const [srcLatin, srcCjk] of srcAnnotations) {
        if (!matchedLatin.has(srcLatin)) continue;
        for (const [tgtLatin, tgtCjk] of tgtAnnotations) {
          if (tgtLatin === srcLatin && tgtCjk !== srcCjk) record(srcCjk, tgtCjk, 'bracket');
        }
      }
      if (srcAnnotations.length > 0 && tgtAnnotations.length === 0) {
        for (const [latin, cjk] of srcAnnotations) {
          if (surfaceMatchInText(tgtLineText, cjk)) record(latin, cjk, 'bracket');
          else if (surfaceMatchInText(tgtLineText, latin)) record(cjk, latin, 'bracket');
        }
      } else if (tgtAnnotations.length > 0 && srcAnnotations.length === 0) {
        for (const [latin, cjk] of tgtAnnotations) {
          if (surfaceMatchInText(srcLineText, cjk)) record(cjk, latin, 'bracket');
          else if (surfaceMatchInText(srcLineText, latin)) record(latin, cjk, 'bracket');
        }
      }
    }
  }

  // 4c. Capitalized multi-word proper nouns preserved verbatim in target prose (excluding parenthetical source glosses).
  // A noun annotated with a parenthetical gloss on either side is owned by
  // the bracket step above, not by verbatim preservation (no self-pairs).
  const annotatedLatins = new Set([
    ...annotatedBrackets(sourceText).map(([latin]) => latin),
    ...annotatedBrackets(targetText).map(([latin]) => latin),
  ]);
  const targetWithoutParens = targetText.replace(/[（(][^()（）\n]*[)）]/gu, ' ');
  for (const noun of extractCapMultiWordNouns(sourceText)) {
    if (annotatedLatins.has(noun)) continue;
    const tgtHit = surfaceMatchInText(targetWithoutParens, noun);
    if (tgtHit && scalarCount(tgtHit) <= maxSide) {
      record(noun, tgtHit, 'proper_noun');
    }
  }

  return out;
}

type PoolEntry = {
  key: string;
  source: string;
  target: string;
  authority: DocumentAnchorRenderingAuthority;
  pairScalars: number;
  orderIndex: number;
  lastSeenSeq: number;
  supportCount: number;
  surfaceRe: RegExp | null;
};

/**
 * Stateful accumulator for `document_anchor.established_renderings`.
 *
 * Maintains a bounded document pool (up to `poolLimit`, default 256) with source-authority
 * tracking (`human` overrides `auto` for the same source), per-entry recency, and cross-segment
 * recurrence support counts.
 *
 * - In `longDocLedger` mode: projects up to 12 pairs / 720 scalars with `authority`, strictly
 *   ranking `human` ahead of `auto`, and within each tier preferring current-segment hits,
 *   just-finished segment terms, recurring (`supportCount >= 2`) renderings, then recency.
 * - In pre-ledger mode (default): projects up to 6 pairs / 420 scalars without `authority`,
 *   still keeping `human` ahead of `auto` and preserving pre-ledger hit + recency ordering.
 */
export function createEstablishedRenderingAccumulator(
  options: EstablishedRenderingAccumulatorOptions,
): EstablishedRenderingAccumulator {
  const maxSide = USER_MEMORY_CONTEXT_LIMITS.documentAnchorRenderingSide;
  const poolLimit = Math.max(0, Math.trunc(options.poolLimit ?? ESTABLISHED_RENDERINGS_POOL_LIMIT));
  const entries: PoolEntry[] = [];
  const entriesByKey = new Map<string, PoolEntry>();
  const seenSources = new Map<string, string>();
  let totalPoolScalars = 0;
  let seq = 0;
  let nextOrderIndex = 0;

  const evictLowestAuto = (): number => {
    let victimIdx = -1;
    let victim: PoolEntry | null = null;
    for (let i = 0; i < entries.length; i += 1) {
      const candidate = entries[i]!;
      if (candidate.authority === 'human') continue;
      if (
        victim === null
        || candidate.supportCount < victim.supportCount
        || (candidate.supportCount === victim.supportCount && candidate.lastSeenSeq < victim.lastSeenSeq)
        || (
          candidate.supportCount === victim.supportCount
          && candidate.lastSeenSeq === victim.lastSeenSeq
          && candidate.orderIndex < victim.orderIndex
        )
      ) {
        victim = candidate;
        victimIdx = i;
      }
    }
    if (victimIdx >= 0 && victim) {
      entriesByKey.delete(victim.key);
      seenSources.delete(victim.key);
      totalPoolScalars -= victim.pairScalars;
      entries.splice(victimIdx, 1);
    }
    return victimIdx;
  };

  const pushPair = (
    rawSource: string,
    rawTarget: string,
    clipOversize: boolean,
    seenSeq: number,
    authority: DocumentAnchorRenderingAuthority,
    touchedInSegment?: Set<string>,
  ) => {
    const cleanedSource = trimUnicode(cleanControlText(rawSource));
    const cleanedTarget = trimUnicode(cleanControlText(rawTarget));
    if (!cleanedSource || !cleanedTarget) return;
    if (!clipOversize && (scalarCount(cleanedSource) > maxSide || scalarCount(cleanedTarget) > maxSide)) {
      return;
    }
    const source = trimUnicode(clipScalars(cleanedSource, maxSide));
    const target = trimUnicode(clipScalars(cleanedTarget, maxSide));
    if (!source || !target) return;
    const key = source.toLowerCase();
    const existing = entriesByKey.get(key);
    if (existing) {
      if (seenSeq > existing.lastSeenSeq) existing.lastSeenSeq = seenSeq;
      if (touchedInSegment && !touchedInSegment.has(key)) {
        existing.supportCount += 1;
        touchedInSegment.add(key);
      }
      // A human-confirmed rendering overrides an earlier auto harvest for the same source.
      if (authority === 'human' && existing.authority !== 'human') {
        const newScalars = scalarCount(source) + scalarCount(target);
        totalPoolScalars += newScalars - existing.pairScalars;
        existing.source = source;
        existing.target = target;
        existing.authority = 'human';
        existing.pairScalars = newScalars;
        existing.surfaceRe = null;
        seenSources.set(key, target);
      }
      return;
    }
    if (poolLimit <= 0) return;
    if (entries.length >= poolLimit) {
      if (authority !== 'human' || evictLowestAuto() < 0) return;
    }
    const pairScalars = scalarCount(source) + scalarCount(target);
    const entry: PoolEntry = {
      key,
      source,
      target,
      authority,
      pairScalars,
      orderIndex: nextOrderIndex++,
      lastSeenSeq: seenSeq,
      supportCount: 1,
      surfaceRe: null,
    };
    if (touchedInSegment) touchedInSegment.add(key);
    seenSources.set(key, target);
    entriesByKey.set(key, entry);
    entries.push(entry);
    totalPoolScalars += pairScalars;
  };

  if (options.explicit) {
    for (const item of options.explicit) {
      const authority: DocumentAnchorRenderingAuthority = isRenderingAuthority(item.authority)
        ? item.authority
        : 'human';
      pushPair(item.source, item.target, true, 0, authority);
    }
  }

  return {
    addSegment(segment: EstablishedRenderingSegment): void {
      const sourceText = cleanControlText(segment.source ?? '');
      const targetText = cleanControlText(segment.target ?? '');
      if (!sourceText.trim() || !targetText.trim()) return;
      seq += 1;
      const segmentAuthority: DocumentAnchorRenderingAuthority = isRenderingAuthority(segment.authority)
        ? segment.authority
        : 'auto';
      const baselineText = typeof segment.baselineTarget === 'string' && segment.baselineTarget.trim()
        ? cleanControlText(segment.baselineTarget)
        : null;
      const touchedInSegment = new Set<string>();
      for (const entry of entries) {
        entry.surfaceRe ??= buildSurfaceRegExp(entry.source, false);
        if (entry.surfaceRe.test(sourceText)) {
          entry.lastSeenSeq = seq;
          entry.supportCount += 1;
          touchedInSegment.add(entry.key);
        }
      }
      // When an edited machine-translated segment provides its pre-edit baseline target,
      // extract baseline candidates first (against the exact same `seenSources`) so ONLY
      // pairs whose target actually changed from the baseline are promoted to `'human'`,
      // while untouched auto-harvested pairs remain `'auto'`.
      let baselineTargetsBySource: Map<string, Set<string>> | null = null;
      if (segmentAuthority === 'human' && baselineText !== null) {
        baselineTargetsBySource = new Map<string, Set<string>>();
        const baselineCandidates = extractSegmentRenderingCandidates(
          { source: segment.source, target: baselineText, promptReferences: segment.promptReferences },
          options.direction,
          seenSources,
          { includeKnownHits: true },
        );
        for (const baseItem of baselineCandidates) {
          const baseKey = trimUnicode(cleanControlText(baseItem.source)).toLowerCase();
          const baseTarget = trimUnicode(cleanControlText(baseItem.target));
          if (!baseKey || !baseTarget) continue;
          let set = baselineTargetsBySource.get(baseKey);
          if (!set) {
            set = new Set<string>();
            baselineTargetsBySource.set(baseKey, set);
          }
          set.add(baseTarget);
        }
      }
      const hasExactSurfaceInBaseline = (needle: string): boolean => {
        if (!baselineText || !needle) return false;
        for (const hit of baselineText.matchAll(buildSurfaceRegExp(needle, true))) {
          if (hit[0] === needle) return true;
        }
        return false;
      };
      const candidates = extractSegmentRenderingCandidates(segment, options.direction, seenSources, {
        includeKnownHits: segmentAuthority === 'human',
      });
      for (const item of candidates) {
        let itemAuthority: DocumentAnchorRenderingAuthority = segmentAuthority;
        if (baselineTargetsBySource !== null) {
          const itemKey = trimUnicode(cleanControlText(item.source)).toLowerCase();
          const itemTarget = trimUnicode(cleanControlText(item.target));
          const baselineTargets = baselineTargetsBySource.get(itemKey);
          if (baselineTargets !== undefined) {
            if (baselineTargets.has(itemTarget)) {
              itemAuthority = 'auto';
            }
          } else if (hasExactSurfaceInBaseline(itemTarget)) {
            // Baseline could not pair this source (e.g. line-count mismatch before a newline-only fix),
            // and the candidate target already appeared verbatim in the baseline: keep it `auto`.
            itemAuthority = 'auto';
          }
        }
        pushPair(item.source, item.target, false, seq, itemAuthority, touchedInSegment);
      }
    },

    project(proj: EstablishedRenderingProjectionOptions = {}): DocumentAnchorRenderingPayload[] {
      const longDocLedger = proj.longDocLedger === true;
      const defaultMaxPairs = longDocLedger
        ? LONG_DOC_LEDGER_LIMITS.documentAnchorEstablishedRenderings
        : USER_MEMORY_CONTEXT_LIMITS.documentAnchorEstablishedRenderings;
      const defaultMaxTotal = longDocLedger
        ? LONG_DOC_LEDGER_LIMITS.documentAnchorTotal
        : USER_MEMORY_CONTEXT_LIMITS.documentAnchorTotal;
      const maxPairs = Math.max(
        0,
        Math.min(defaultMaxPairs, Math.trunc(proj.maxPairs ?? defaultMaxPairs)),
      );
      const maxTotal = Math.max(
        0,
        Math.min(defaultMaxTotal, Math.trunc(proj.maxTotalScalars ?? defaultMaxTotal)),
      );
      if (maxPairs === 0 || maxTotal === 0 || entries.length === 0) return [];

      const needsTrim = entries.length > maxPairs || totalPoolScalars > maxTotal;

      if (longDocLedger) {
        let selected: PoolEntry[];
        if (!needsTrim) {
          selected = [...entries];
        } else {
          // Select within exact remaining budget by relevance first (Tier 0: hits currentSource,
          // Tier 1: seen in just-finished segment, Tier 2: earlier segments), and strictly
          // `human` before `auto` inside each relevance tier (so unrelated historical `human`
          // pairs never starve a current-segment hit).
          const currentSource = proj.currentSource ?? '';
          const hasCurrent = currentSource.length > 0;
          const annotated = entries.map((entry) => {
            let tier: number;
            if (hasCurrent) {
              entry.surfaceRe ??= buildSurfaceRegExp(entry.source, false);
              if (entry.surfaceRe.test(currentSource)) tier = 0;
              else if (seq > 0 && entry.lastSeenSeq === seq) tier = 1;
              else tier = 2;
            } else {
              tier = 2;
            }
            return {
              entry,
              tier,
              authorityRank: entry.authority === 'human' ? 0 : 1,
              recurringRank: entry.supportCount >= 2 ? 0 : 1,
            };
          });
          annotated.sort((a, b) => {
            if (a.tier !== b.tier) return a.tier - b.tier;
            if (a.authorityRank !== b.authorityRank) return a.authorityRank - b.authorityRank;
            if (a.tier === 0) {
              return (b.entry.supportCount - a.entry.supportCount) || (a.entry.orderIndex - b.entry.orderIndex);
            }
            if (a.tier === 1) {
              return (b.entry.supportCount - a.entry.supportCount) || (b.entry.orderIndex - a.entry.orderIndex);
            }
            if (a.recurringRank !== b.recurringRank) return a.recurringRank - b.recurringRank;
            if (a.recurringRank === 0) {
              return (b.entry.supportCount - a.entry.supportCount)
                || (b.entry.lastSeenSeq - a.entry.lastSeenSeq)
                || (a.entry.orderIndex - b.entry.orderIndex);
            }
            return hasCurrent
              ? (b.entry.lastSeenSeq - a.entry.lastSeenSeq) || (b.entry.orderIndex - a.entry.orderIndex)
              : (a.entry.orderIndex - b.entry.orderIndex);
          });
          selected = [];
          let usedScalars = 0;
          for (const { entry } of annotated) {
            if (selected.length >= maxPairs) break;
            if (usedScalars + entry.pairScalars > maxTotal) continue;
            selected.push(entry);
            usedScalars += entry.pairScalars;
          }
        }
        // Emit selected entries in Core's authority order (`human` before `auto`), preserving
        // selection order inside each authority group.
        const orderedOut = [
          ...selected.filter(entry => entry.authority === 'human'),
          ...selected.filter(entry => entry.authority !== 'human'),
        ];
        return orderedOut.map(pair => ({
          source: pair.source,
          target: pair.target,
          authority: pair.authority,
        }));
      }

      // Pre-ledger mode (6 pairs / 420 scalars, no authority): preserve legacy hit + recency order.
      let ordered: readonly PoolEntry[] = entries;
      if (proj.currentSource && needsTrim) {
        const currentSource = proj.currentSource;
        const hits: PoolEntry[] = [];
        const misses: PoolEntry[] = [];
        for (const entry of entries) {
          entry.surfaceRe ??= buildSurfaceRegExp(entry.source, false);
          if (entry.surfaceRe.test(currentSource)) hits.push(entry);
          else misses.push(entry);
        }
        misses.sort((a, b) => (b.lastSeenSeq - a.lastSeenSeq) || (b.orderIndex - a.orderIndex));
        ordered = [...hits, ...misses];
      }

      const out: DocumentAnchorRenderingPayload[] = [];
      let usedScalars = 0;
      for (const pair of ordered) {
        if (out.length >= maxPairs) break;
        if (usedScalars + pair.pairScalars > maxTotal) continue;
        out.push({ source: pair.source, target: pair.target });
        usedScalars += pair.pairScalars;
      }
      return out;
    },

    poolSize(): number {
      return entries.length;
    },
  };
}

/**
 * Pure, deterministic extraction of `document_anchor.established_renderings` from
 * earlier completed/confirmed segments (and optional explicit human choices).
 *
 * Enforces source-authority deduplication (`human` overrides `auto`) inside a bounded
 * document pool (default 256 pairs), and caps projected output to 12 pairs / 720 scalars
 * (with `authority`) in `longDocLedger` mode or 6 pairs / 420 scalars (without `authority`)
 * in pre-ledger mode.
 */
export function extractEstablishedRenderings(
  segments: readonly EstablishedRenderingSegment[],
  options: ExtractEstablishedRenderingsOptions,
): DocumentAnchorRenderingPayload[] {
  const acc = createEstablishedRenderingAccumulator({
    direction: options.direction,
    explicit: options.explicit,
    poolLimit: options.poolLimit,
  });
  for (const segment of segments) {
    acc.addSegment(segment);
  }
  return acc.project({
    currentSource: options.currentSource,
    longDocLedger: options.longDocLedger,
    maxPairs: options.maxPairs,
    maxTotalScalars: options.maxTotalScalars,
  });
}
