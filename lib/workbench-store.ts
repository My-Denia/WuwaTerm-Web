// Shared store types, constants, pure manuscript helpers, and internal host
// contract for the WuwaTerm workbench controller submodules. Zero React imports.
import {
  CAPABILITY_KNOWLEDGE_RETRIEVAL,
  CAPABILITY_PROMPT_REFERENCES,
  projectPromptReferences,
  validPromptReferences,
} from './knowledge-query.js';
import { workfileParts, type TargetedReviewState } from './long-review.ts';
import {
  MAX_V4_CHOICES,
  canonicalManuscript,
  recoverableWorkPresent,
  type AlignmentRemap,
  type InvalidatedAlignment,
} from './manuscript.js';
import { msg } from './messages.ts';
import { CAPABILITY_TRANSLATION_CONTEXT } from './semantic-review.js';
import { longHoldsWork } from './semantic-state.js';
import type { StructureState } from './structure-layer.ts';
import type { LocalStructureChecker, StructureKernelClient } from './structure-worker-client.ts';
import type { TmServiceBasis } from './tm-live-provenance.ts';
import type { TmEntry } from './translation-memory.ts';
import type { UiLanguage } from './ui-language.ts';
import { semanticWorkfileParts } from './workbench-persistence.ts';
import type {
  Choice, DocumentCheckpoint, DocumentPhase, Draft, DraftEditSplices, ErrorState,
  LongCtx, LongState, NoticeState, Pair, PairView, PromptReferenceRecord, PromptReferencesData,
  RunItem, RunKind, RunState, SemanticActionRecord, SemanticState, SessionBasis, Snapshot, Span,
  TmRunReceipt, TranslationRetrievalMode, Undo,
} from './workbench-model.ts';

export const MAX_CHOICES = MAX_V4_CHOICES;
export const MAX_UNDO = 50;
export const TYPING_COALESCE_MS = 1200;
export const EMPTY_DRAFT: Draft = { source: '', target: '', direction: 'en', alignments: null };

/**
 * Precedents are sent by default only because the Core evaluation's M′ gates
 * (same-sense reuse and led-astray) were met for them; re-read the C2 receipt
 * when the backend pin moves and turn this off if they are not.
 */
export const PRECEDENTS_DEFAULT_ON = true;

export const chars = (text: string) => Array.from(text);
export const slice = (list: string[], start: number, end: number) => list.slice(start, end).join('');
export const sliceEquals = (text: string, span: Span | null) => !!span && slice(chars(text), span.start, span.end) === span.text;

/**
 * The notice of an edit transaction that touched explicit alignments: `editedAlignments` when it left none of them,
 * `editedAlignmentsPartial` when it invalidated only some, else null (kept, shifted, resized or emptied-target entries only).
 */
export const alignmentNotice = (prev: Draft['alignments'], remap: AlignmentRemap): 'editedAlignments' | 'editedAlignmentsPartial' | null =>
  prev === null || prev.length === 0 ? null
    : remap.alignments !== null && remap.alignments.length === 0 ? 'editedAlignments'
      : remap.invalidated.length > 0 ? 'editedAlignmentsPartial' : null;

/** The session list of invalidated alignments keeps the latest entries, at most the 64 an alignment list can hold. */
export const MAX_SESSION_INVALIDATIONS = 64;
export const appendInvalidations = (list: readonly InvalidatedAlignment[], added: readonly InvalidatedAlignment[]): InvalidatedAlignment[] =>
  (added.length ? [...list, ...added].slice(-MAX_SESSION_INVALIDATIONS) : [...list]);

/**
 * One undo or redo step: the workbench state before (undo) or after (redo) one edit transaction, with the session list of
 * alignments that edits invalidated, so stepping back restores every entry a transaction took out. `checkpoint` is the protected
 * document checkpoint an undo of a document replacement cleared, restored when that replacement is redone.
 */
export type UndoEntry = Undo & { invalidations?: InvalidatedAlignment[]; checkpoint?: DocumentCheckpoint };
export const invalidationsOf = (entry: Undo): InvalidatedAlignment[] => (entry as UndoEntry).invalidations ?? [];
export const defaultUid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

export type WorkbenchPost = (
  path: string,
  body: object,
  options?: { signal?: AbortSignal; reviewFeatures?: boolean | readonly string[]; allowInvalidJson?: boolean },
) => Promise<{ response: Response; value: unknown }>;

export type WorkbenchFetchCapabilities = (signal: AbortSignal) => Promise<string[]>;

/**
 * How the one document workspace is laid out. `quick`: a short source and its translation side by side; `manuscript`: the
 * same document with alignments, term and semantic review, save and export. Both modes edit the same draft, history and
 * reports; a long document, an imported manuscript or the user's explicit switch moves to `manuscript`, never back on its own.
 */
export type WorkspaceMode = 'quick' | 'manuscript';

/** What the last whole-text translation returned, for the quick view; it describes the draft only while both texts match. */
export type QuickTranslation = {
  source: string;
  text: string;
  kind: 'noop' | 'exact' | 'fuzzy' | 'llm' | null;
  direction: 'en' | 'zh';
  dictionaryMiss: boolean;
  requestId: string | null;
};

export type WorkbenchClock = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
};

export type WorkbenchControllerOptions = {
  post?: WorkbenchPost;
  fetchCapabilities?: WorkbenchFetchCapabilities;
  clock?: WorkbenchClock;
  onPoolRefresh?: () => void;
  uid?: () => string;
  initialCapabilities?: string[] | null;
  initialLang?: UiLanguage;
  initialMode?: WorkspaceMode;
  /** Current confirmed TM entries held by the workspace (page memory or self-hosted SQLite). */
  getTmEntries?: () => readonly TmEntry[];
  /** Freshly resolves live server dictionary identity before batch TM auto-reuse; must fail closed when unavailable. */
  resolveTmAutoReuseBasis?: (latest: Snapshot | null) => Promise<TmServiceBasis>;
  /** Optional local structure-check runner override (defaults to the lazy WASM Web Worker client). */
  localStructureCheck?: LocalStructureChecker;
  /** Disable spawning the local WASM Web Worker (forces transparent HTTP fallback). */
  disableLocalStructureWorker?: boolean;
};

export type WorkbenchSnapshot = {
  draft: Draft;
  choices: Choice[];
  imported: Choice[];
  reports: Snapshot[];
  history: UndoEntry[];
  documentCheckpoint: DocumentCheckpoint | null;
  /**
   * Alignments that edit transactions took out of the list this session (reason and the entry before the edit). Session state
   * only: undo entries and the document checkpoint carry it, a saved manuscript never does, and nothing writes it to browser storage.
   */
  alignmentInvalidations: InvalidatedAlignment[];
  semantic: SemanticState;
  basis: SessionBasis;
  capabilities: string[] | null;
  phase: DocumentPhase;
  translating: boolean;
  sourceDirtyForTranslation: boolean;
  notice: NoticeState;
  error: ErrorState;
  pairTranslating: number | null;
  importedCanonical: string | null;
  downloadedCanonical: string | null;
  run: RunState;
  now: number;
  /** Monotonic per-side raw-text revision counters used to validate editor EditRangeHint ranges. */
  sourceRevision: number;
  targetRevision: number;
  resetSignal: number;
  documentEpoch: number;
  generation: number;
  inFlight: boolean;
  lang: UiLanguage;
  usePrecedents: boolean;
  lastSemanticAction: SemanticActionRecord | null;
  workspaceMode: WorkspaceMode;
  /** Quick mode only: translate without a target language and take the direction the service detected. */
  autoDirection: boolean;
  lastTranslation: QuickTranslation | null;
  /** How many undone steps redo can bring back; kept in the snapshot so a view re-renders when it changes. */
  redoCount: number;
  /**
   * Layer 1 structure checks (Core ADR 0022): session state only. Undo entries, the document checkpoint and every manuscript
   * format leave it out, and nothing writes it to browser storage; a result shows only while its segment's texts are unchanged.
   */
  structure: StructureState;
  /**
   * Targeted review targets (Core ADR 0024 stage 2, `POST /v1/reviews/targets`): session state only. Keyed by segment content
   * hashes, never persisted to manuscripts, undo history or browser storage.
   */
  targetedReview: TargetedReviewState;
  /**
   * Non-text TM incremental reuse receipt for the most recent multi-segment translation run (ADR 0023):
   * counts and provenance only, never segment text, never written to manuscripts or browser storage.
   */
  tmReceipt: TmRunReceipt | null;
  /** True while an incremental TM run is resolving dictionary identity or Layer 1 structure checks before batch translation. */
  tmPreparing: boolean;
  /** Session-only retrieval mode for translation context (`auto` | `off` | `lexical`); never persisted. */
  retrievalMode: TranslationRetrievalMode;
  /** Session-only toggle for requesting `prompt_references` on `/api/translations`; never persisted. */
  includePromptReferences: boolean;
  /** Session-only prompt-references record for the latest whole-document translation; never persisted. */
  documentPromptReference: PromptReferenceRecord | null;
  /** Session-only prompt-references records keyed by 0-based segment index; never persisted. */
  segmentPromptReferences: Record<number, PromptReferenceRecord>;
};

export type TranslateRunStep =
  | { kind: 'blank'; segment: { start: number; end: number; core_start: number; core_end: number } }
  | { kind: 'pair'; sourceCoreStart: number; sourceCoreEnd: number }
  | { kind: 'partial_tail'; segment: { start: number; end: number; core_start: number; core_end: number } };

export type TranslateRunPlan = {
  kind: 'blank' | 'untranslated_pairs' | 'partial_prefix';
  source: string;
  direction: 'en' | 'zh';
  steps: TranslateRunStep[];
  pieces: string[];
  base: string;
  expectedTarget: string;
  appendPrefix: string;
  tailStart: number;
  initialBefore: { source: string; target: string } | null;
  trackTmModelCalls?: boolean;
  /**
   * Deferred commit for `sourceDirtyForTranslation` incremental updates: keeps the user's
   * existing target untouched in the editor until the first untranslated segment succeeds.
   */
  staged?: {
    draft: Draft;
    structure: StructureState;
    tmReceipt: TmRunReceipt;
    /** The alignments the run started from; a later change to them ends the staged commit (compared by value, never serialized). */
    baseAlignments: Draft['alignments'];
    segmentPromptReferences?: Record<number, PromptReferenceRecord>;
  };
};

export type CompositionState = {
  side: 'source' | 'target';
  base: Draft;
  invalidations: InvalidatedAlignment[];
  semantic: SemanticState;
  mapped: SemanticState | null;
};

export type CommitInput = {
  draft?: Draft;
  splices?: DraftEditSplices;
  semantic?: (state: SemanticState) => SemanticState;
  notice?: string | null;
  remember?: boolean;
  invalidated?: readonly InvalidatedAlignment[];
  extraPatch?: (nextSemantic: SemanticState, serial: number | null) => Partial<WorkbenchSnapshot>;
};

export type WorkbenchRuntimeState = {
  disposed: boolean;
  docAbort: AbortController | null;
  docGeneration: number;
  importAttempt: number;
  historySerial: number;
  activeTypingTx: { side: 'source' | 'target'; at: number; serial: number } | null;
  future: UndoEntry[];
  composition: CompositionState | null;
  documentEpoch: number;
  reconcileGeneration: number;
  capabilitiesAbort: AbortController | null;
  capabilitiesPromise: Promise<string[]> | null;
  structureAbort: AbortController | null;
  structureWorker: StructureKernelClient | null;
  targetedAbort: AbortController | null;
  tmPrepareAbort: AbortController | null;
  tmPrepareGeneration: number;
  runGeneration: number;
  runAbort: AbortController | null;
  inflight: { key: string; attempt: number } | null;
  translateRun: TranslateRunPlan | null;
  pairAbort: AbortController | null;
  waitTimeout: unknown;
  waitInterval: unknown;
  waitTarget: number | null;
  pumping: boolean;
};

/** Internal narrow host interface shared by controller submodules. */
export type WorkbenchHost = {
  readonly post: WorkbenchPost;
  readonly fetchCapabilities: WorkbenchFetchCapabilities;
  readonly clock: WorkbenchClock;
  readonly onPoolRefresh: () => void;
  readonly uid: () => string;
  readonly resolveTmAutoReuseBasis: (latest: Snapshot | null) => Promise<TmServiceBasis>;
  readonly runLocalStructureChecks: LocalStructureChecker;
  readonly rt: WorkbenchRuntimeState;
  getState(): WorkbenchSnapshot;
  setState(update: Partial<WorkbenchSnapshot>): void;
  currentTmEntries(): readonly TmEntry[];
  reviewFeatures(): string[] | null;
  longCtx(basis?: SessionBasis): LongCtx;
  requestFeatures(): Promise<string[]>;
  discardInFlight(): void;
  abortRunInternal(): void;
  replaceDocumentState(nextPatch: Partial<WorkbenchSnapshot>, nextSemantic: SemanticState): void;
  pushUndo(): { history: UndoEntry[]; serial: number };
  pushDocumentUndo(kind?: DocumentCheckpoint['kind']): { history: UndoEntry[]; checkpoint: DocumentCheckpoint | null };
  canUndoLast(serial: number): boolean;
  applySemantic(update: (state: SemanticState) => SemanticState): void;
  commit(input: CommitInput): number | null;
  commitLong(update: (state: LongState) => { long: LongState; error?: string | null } | LongState, notice?: string | null): boolean;
  viewsFor(): { draft: Draft; long: boolean; pairs: Pair[]; items: PairView[] };
  precedentItems(d: Draft, state: SemanticState): { span: Span; choice: string; rendering: string | null }[];
  clearWaitTimers(): void;
  syncWaitTimer(): void;
  dispatchRun(event: Record<string, unknown>): void;
  failRun(event: Record<string, unknown> & { now: number }): void;
  startBatch(kind: RunKind, items: { key: string; index: number }[]): void;
  resetRun(): void;
  undo(): void;
  executeRunItem(kind: RunKind, item: RunItem, signal: AbortSignal, generation: number, epoch: number): Promise<void>;
  startTranslateRun(): Promise<void>;
  startIncrementalTmTranslateRun(
    startDraft: Draft,
    tmEntries: readonly TmEntry[],
    isBlankMode: boolean,
    options?: { requireReuse?: boolean; stageUntilFirstSuccess?: boolean },
  ): Promise<boolean>;
};

export const defaultClock: WorkbenchClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: id => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: id => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
};

const TEXT_FINGERPRINT_CACHE_LIMIT = 16;
const textFingerprintCache = new Map<string, string>();

function rotl32(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r));
}

function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Allocation-free 128-bit MurmurHash3-x86-128 fingerprint over exact UTF-16 code units
 * (preserving lone surrogates, astral pairs, and CRLF vs LF) paired with exact UTF-16 length.
 */
function fingerprintText(text: string): string {
  const len = text.length;
  const byteLen = len * 2;
  let h1 = 0x9e3779b9;
  let h2 = 0x85ebca6b;
  let h3 = 0xc2b2ae35;
  let h4 = 0x27d4eb2f;

  const c1 = 0x239b961b;
  const c2 = 0xab0e9789;
  const c3 = 0x38b34ae5;
  const c4 = 0xa1e38b93;

  const blockEnd = len & ~7;
  for (let i = 0; i < blockEnd; i += 8) {
    let k1 = text.charCodeAt(i) | (text.charCodeAt(i + 1) << 16);
    let k2 = text.charCodeAt(i + 2) | (text.charCodeAt(i + 3) << 16);
    let k3 = text.charCodeAt(i + 4) | (text.charCodeAt(i + 5) << 16);
    let k4 = text.charCodeAt(i + 6) | (text.charCodeAt(i + 7) << 16);

    k1 = Math.imul(k1, c1); k1 = rotl32(k1, 15); k1 = Math.imul(k1, c2); h1 ^= k1;
    h1 = rotl32(h1, 19); h1 = (h1 + h2) | 0; h1 = (Math.imul(h1, 5) + 0x561ccd1b) | 0;

    k2 = Math.imul(k2, c2); k2 = rotl32(k2, 16); k2 = Math.imul(k2, c3); h2 ^= k2;
    h2 = rotl32(h2, 17); h2 = (h2 + h3) | 0; h2 = (Math.imul(h2, 5) + 0x0bcaa747) | 0;

    k3 = Math.imul(k3, c3); k3 = rotl32(k3, 17); k3 = Math.imul(k3, c4); h3 ^= k3;
    h3 = rotl32(h3, 15); h3 = (h3 + h4) | 0; h3 = (Math.imul(h3, 5) + 0x96cd1c35) | 0;

    k4 = Math.imul(k4, c4); k4 = rotl32(k4, 18); k4 = Math.imul(k4, c1); h4 ^= k4;
    h4 = rotl32(h4, 13); h4 = (h4 + h1) | 0; h4 = (Math.imul(h4, 5) + 0x32ac3b17) | 0;
  }

  const rem = len - blockEnd;
  if (rem > 0) {
    let k1 = text.charCodeAt(blockEnd) | (rem > 1 ? text.charCodeAt(blockEnd + 1) << 16 : 0);
    k1 = Math.imul(k1, c1); k1 = rotl32(k1, 15); k1 = Math.imul(k1, c2); h1 ^= k1;
  }
  if (rem > 2) {
    let k2 = text.charCodeAt(blockEnd + 2) | (rem > 3 ? text.charCodeAt(blockEnd + 3) << 16 : 0);
    k2 = Math.imul(k2, c2); k2 = rotl32(k2, 16); k2 = Math.imul(k2, c3); h2 ^= k2;
  }
  if (rem > 4) {
    let k3 = text.charCodeAt(blockEnd + 4) | (rem > 5 ? text.charCodeAt(blockEnd + 5) << 16 : 0);
    k3 = Math.imul(k3, c3); k3 = rotl32(k3, 17); k3 = Math.imul(k3, c4); h3 ^= k3;
  }
  if (rem > 6) {
    let k4 = text.charCodeAt(blockEnd + 6);
    k4 = Math.imul(k4, c4); k4 = rotl32(k4, 18); k4 = Math.imul(k4, c1); h4 ^= k4;
  }

  h1 ^= byteLen; h2 ^= byteLen; h3 ^= byteLen; h4 ^= byteLen;

  h1 = (h1 + h2) | 0; h1 = (h1 + h3) | 0; h1 = (h1 + h4) | 0;
  h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;

  h1 = fmix32(h1);
  h2 = fmix32(h2);
  h3 = fmix32(h3);
  h4 = fmix32(h4);

  h1 = (h1 + h2) | 0; h1 = (h1 + h3) | 0; h1 = (h1 + h4) | 0;
  h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;

  return `${len.toString(36)}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}${(h3 >>> 0).toString(16).padStart(8, '0')}${(h4 >>> 0).toString(16).padStart(8, '0')}`;
}

function cachedTextFingerprint(text: string): string {
  const cached = textFingerprintCache.get(text);
  if (cached !== undefined) {
    textFingerprintCache.delete(text);
    textFingerprintCache.set(text, cached);
    return cached;
  }
  const digest = fingerprintText(text);
  if (textFingerprintCache.size >= TEXT_FINGERPRINT_CACHE_LIMIT) {
    const oldest = textFingerprintCache.keys().next().value;
    if (oldest !== undefined) textFingerprintCache.delete(oldest);
  }
  textFingerprintCache.set(text, digest);
  return digest;
}

function alignmentSignature(alignments: Draft['alignments']): string {
  if (alignments === null) return 'null';
  if (alignments.length === 0) return '[]';
  const parts = new Array<string>(alignments.length);
  for (let i = 0; i < alignments.length; i += 1) {
    const { source, target } = alignments[i];
    const src = `${source.start},${source.end},${fingerprintText(source.text)}`;
    const tgt = target === null ? 'null' : `${target.start},${target.end},${fingerprintText(target.text)}`;
    parts[i] = `${src}>${tgt}`;
  }
  return `[${parts.join(';')}]`;
}

export function documentSignature(draft: Draft, resolutions: object[]): string {
  const res = resolutions.length === 0 ? '[]' : JSON.stringify(resolutions);
  return `v1|${draft.direction.length}:${draft.direction}|${cachedTextFingerprint(draft.source)}|${cachedTextFingerprint(draft.target)}|${alignmentSignature(draft.alignments)}|${res}`;
}

export function cleanSnapshot(snapshot: Snapshot) {
  const { source, target, direction, alignments, report } = snapshot;
  return { source, target, direction, alignments, report, ...(snapshot.resolutions === null ? {} : { resolutions: snapshot.resolutions }) };
}

/**
 * The manuscript payload: the v1/v2 parts and, for long-mode term review, the v3 parts (manuscript-v3 SPEC "Writing").
 * `basis` is the session basis, so a record whose result another live response superseded is written stale.
 * Throws long_state_out_of_sync when the long state does not line up with the segments.
 */
export function manuscriptBody(nextDraft: Draft, nextChoices: Choice[], nextReports: Snapshot[], semantic: SemanticState, basis: SessionBasis) {
  const parts = workfileParts(semantic.long, nextDraft, { basis });
  const base = { ...nextDraft, choices: nextChoices, history: nextReports.map(cleanSnapshot), ...parts };
  return semanticWorkfileParts(base, semantic);
}

/**
 * Whether the workbench holds work that replacing the manuscript would lose: the texts, alignments, choices and reports,
 * semantic decisions and results, and the long-mode records, choices and choice history. One predicate for the save
 * state, clearing and a received draft, so they cannot disagree.
 */
export function workPresent(draft: Draft, choices: Choice[], reports: Snapshot[], semantic: SemanticState): boolean {
  return recoverableWorkPresent({ ...draft, choices, reports })
    || semantic.decisions.length > 0
    || semantic.results.length > 0
    || longHoldsWork(semantic.long);
}

export function canonicalOf(nextDraft: Draft, nextChoices: Choice[], nextReports: Snapshot[], semantic: SemanticState, basis: SessionBasis): string | null {
  try { return canonicalManuscript(manuscriptBody(nextDraft, nextChoices, nextReports, semantic, basis)); } catch { return null; }
}

export function isRunActive(run: RunState, pairTranslating: number | null = null): boolean {
  return run.phase === 'running'
    || run.phase === 'waiting'
    || (run.phase === 'paused' && run.items.some(i => i.status === 'sending'))
    || pairTranslating !== null;
}

export function failureFields(response: Response, value: unknown): { requestId?: string; retryAfter?: number } {
  const body = value && typeof value === 'object' ? value as { request_id?: unknown; retry_after_seconds?: unknown } : {};
  const header = Number(response.headers.get('retry-after'));
  const retryAfter = typeof body.retry_after_seconds === 'number'
    ? body.retry_after_seconds
    : Number.isFinite(header) && header > 0 ? header : undefined;
  return {
    ...(typeof body.request_id === 'string' && body.request_id ? { requestId: body.request_id } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

export function errorFrom(cause: unknown, fallbackKey: string): ErrorState {
  const code = cause instanceof Error && 'code' in cause ? String((cause as Error & { code?: unknown }).code) : '';
  const errors = msg('zh').errors as Record<string, string>;
  return code && Object.hasOwn(errors, code) ? { code } : { code: fallbackKey };
}

export function detailOf(cause: unknown): { requestId?: string; retryAfter?: number } {
  return cause && typeof cause === 'object' && 'gahDetail' in cause
    ? (cause as { gahDetail: { requestId?: string; retryAfter?: number } }).gahDetail
    : {};
}

export function emptyPromptReferencesData(): PromptReferencesData {
  return { calls: [], items: [], knowledge_revisions: [], truncated: false };
}

export function resolvePromptReferences(
  rawPromptReferences: unknown,
  kind: PromptReferenceRecord['translationKind'],
): PromptReferencesData | null {
  if (validPromptReferences(rawPromptReferences)) {
    return projectPromptReferences(rawPromptReferences as Record<string, unknown>) as PromptReferencesData;
  }
  if (rawPromptReferences === undefined && (kind === 'exact' || kind === 'fuzzy' || kind === 'noop')) {
    return emptyPromptReferencesData();
  }
  return null;
}

export function translationRequestFlags(
  capabilities: readonly string[] | null,
  includePromptReferences: boolean,
): { contextOn: boolean; retrievalOn: boolean; promptRefsOn: boolean } {
  const contextOn = Boolean(capabilities?.includes(CAPABILITY_TRANSLATION_CONTEXT));
  return {
    contextOn,
    retrievalOn: contextOn && Boolean(capabilities?.includes(CAPABILITY_KNOWLEDGE_RETRIEVAL)),
    promptRefsOn: Boolean(capabilities?.includes(CAPABILITY_PROMPT_REFERENCES) && includePromptReferences),
  };
}

export function nextDraftRevisions(
  state: Pick<WorkbenchSnapshot, 'draft' | 'sourceRevision' | 'targetRevision'>,
  nextDraft: Draft,
): { sourceRevision: number; targetRevision: number } {
  return {
    sourceRevision: nextDraft.source !== state.draft.source ? state.sourceRevision + 1 : state.sourceRevision,
    targetRevision: nextDraft.target !== state.draft.target ? state.targetRevision + 1 : state.targetRevision,
  };
}
