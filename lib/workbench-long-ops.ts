// Long-manuscript term actions, semantic decisions, manual paragraph splitting,
// and Layer 1 structure checks for WorkbenchController. Zero React imports.
import {
  applyConsistencyPatchesToDraft,
  collectSessionOfficialTerms,
  planConsistencyPropagation,
  type ConsistencyPropagationRequest,
  type ConsistencyPropagationResult,
  type KnownOfficialTerm,
  type OfficialTermIndex,
} from './consistency-lqa.ts';
import {
  buildRepairPreviewRequest,
  canApplyRepairPreview,
  chooseTerm,
  emptyTargetedReview,
  hasTargetedRepairCapability,
  hasTargetedReviewCapability,
  reconfirmChoice,
  removeChoice,
  removeHistoryEntry,
  restorableHistory,
  restoreHistoryEntry,
  reviseSegmentTarget,
  segmentInputs,
  setCurrent,
  setFinished,
  spliceTargetSpan,
  summarizeRepairPreview,
  targetedReviewPlan,
  type RepairPreviewResult,
  type TargetedReviewReason,
  type TargetedReviewState,
} from './long-review.ts';
import { insertParagraphBreak, linesToParagraphs, mergeParagraphs } from './manual-split.ts';
import { remapForSplice } from './manuscript.js';
import { makeSemanticDecision } from './semantic-decisions.js';
import { applySemanticSuggestion } from './semantic-review.js';
import { isHandled, issueStatus, occurrenceKey, removeDecision, upsertDecision } from './semantic-state.js';
import { CAPABILITY_STRUCTURE_CHECK } from './structure-check.js';
import { runStructureChecksLocalFirst } from './structure-check-runner.ts';
import {
  validTargetedRepairResponse,
  validTargetedReviewResponse,
  verifyTargetedRepairIdentity,
} from './targeted-review.js';
import { emptyStructure, structurePlan } from './structure-layer.ts';
import type { TmEntry } from './translation-memory.ts';
import {
  applyAutoPropagateToDraft,
  remapManualTargetParagraphs,
  type AutoPropagateSkippedSegment,
} from './workbench-segment-filter.ts';
import { scalarOffset } from './workbench-model.ts';
import type {
  Decision, Draft, ParagraphCut, Region, SemanticDecisionCommand, SemanticDecisionResult,
  SemanticState, Span, Splice, TermCandidateRef, TermFindingRef, TermOccurrenceAction,
} from './workbench-model.ts';
import { chars, slice, sliceEquals, type WorkbenchHost } from './workbench-store.ts';
import { runFailure } from './workbench-transport.ts';

export async function runStructureChecks(host: WorkbenchHost): Promise<void> {
  const state = host.getState();
  if (!state.capabilities?.includes(CAPABILITY_STRUCTURE_CHECK) || state.structure.phase === 'running') return;
  const { items, batches, skipped } = structurePlan(state.draft);
  if (!batches.length) {
    host.setState({ structure: { ...emptyStructure(), phase: 'done', skipped: skipped.length } });
    return;
  }
  host.rt.structureAbort?.abort();
  const abort = new AbortController();
  host.rt.structureAbort = abort;
  const epoch = host.rt.documentEpoch;
  const live = () => !host.rt.disposed && !abort.signal.aborted && host.rt.documentEpoch === epoch && host.rt.structureAbort === abort;
  host.setState({ structure: { ...state.structure, phase: 'running', error: null } });
  try {
    const outcome = await runStructureChecksLocalFirst({
      host,
      items,
      batches,
      signal: abort.signal,
      isLive: live,
    });
    if (outcome.status === 'aborted' || !live()) return;
    if (outcome.status === 'failed') {
      host.setState({
        structure: {
          phase: 'failed',
          results: outcome.results,
          skipped: skipped.length,
          checks: outcome.checks,
          error: outcome.error,
        },
      });
      return;
    }
    host.setState({
      structure: {
        phase: 'done',
        results: outcome.results,
        skipped: skipped.length,
        checks: outcome.checks,
        error: null,
      },
    });
  } finally {
    if (host.rt.structureAbort === abort) host.rt.structureAbort = null;
  }
}

export async function runTargetedReview(host: WorkbenchHost): Promise<void> {
  const state = host.getState();
  if (!hasTargetedReviewCapability(state.capabilities) || state.targetedReview.phase === 'running') return;
  const { items, batches, skipped } = targetedReviewPlan(state.draft);
  if (!batches.length) {
    host.setState({ targetedReview: { ...emptyTargetedReview(), phase: 'done', skipped: skipped.length } });
    return;
  }
  host.rt.targetedAbort?.abort();
  const abort = new AbortController();
  host.rt.targetedAbort = abort;
  const epoch = host.rt.documentEpoch;
  const live = () => !host.rt.disposed && !abort.signal.aborted && host.rt.documentEpoch === epoch && host.rt.targetedAbort === abort;
  const keyOf = new Map(items.map(item => [item.id, item.key]));
  const results: TargetedReviewState['results'] = {};
  const checkedKeys: TargetedReviewState['checkedKeys'] = {};
  host.setState({ targetedReview: { ...state.targetedReview, phase: 'running', error: null } });
  try {
    for (const batch of batches) {
      const { response, value } = await host.post('/api/reviews/targets', batch, { signal: abort.signal, allowInvalidJson: true });
      if (!live()) return;
      host.onPoolRefresh();
      const body = value && typeof value === 'object' ? value as Record<string, unknown> : null;
      if (!response.ok) {
        const failure = runFailure(response, body);
        host.setState({
          targetedReview: {
            phase: 'failed',
            results,
            checkedKeys,
            skipped: skipped.length,
            error: { reason: failure.code, ...(failure.requestId ? { requestId: failure.requestId } : {}) },
          },
        });
        return;
      }
      if (!validTargetedReviewResponse(body, batch)) {
        host.setState({
          targetedReview: {
            phase: 'failed',
            results,
            checkedKeys,
            skipped: skipped.length,
            error: { reason: 'responseInvalid' },
          },
        });
        return;
      }
      for (const segment of batch.segments) {
        const key = keyOf.get(segment.segment_id);
        if (key) checkedKeys[key] = true;
      }
      const answer = body as { targets: { segment_id: string | null; priority: number; reasons: TargetedReviewReason[] }[] };
      for (const target of answer.targets) {
        if (!target.segment_id) continue;
        const key = keyOf.get(target.segment_id);
        if (key) results[key] = { priority: target.priority, reasons: [...target.reasons] };
      }
    }
    host.setState({ targetedReview: { phase: 'done', results, checkedKeys, skipped: skipped.length, error: null } });
  } catch {
    if (live()) {
      host.setState({
        targetedReview: {
          phase: 'failed',
          results,
          checkedKeys,
          skipped: skipped.length,
          error: { reason: 'requestFailed' },
        },
      });
    }
  } finally {
    if (host.rt.targetedAbort === abort) host.rt.targetedAbort = null;
  }
}

export async function previewTargetedRepair(
  host: WorkbenchHost,
  input: { segmentIndex: number; targetSpan: Span; replacement: string },
): Promise<{ ok: true; preview: RepairPreviewResult } | { ok: false; reason: string; requestId?: string }> {
  const state = host.getState();
  if (!hasTargetedRepairCapability(state.capabilities)) {
    return { ok: false, reason: 'targeted_repair_unavailable' };
  }
  const built = buildRepairPreviewRequest(state.draft, input.segmentIndex, input.targetSpan, input.replacement);
  if (!built.ok) {
    return { ok: false, reason: built.error };
  }
  const epoch = host.rt.documentEpoch;
  try {
    const { response, value } = await host.post('/api/reviews/repair-preview', built.request, { allowInvalidJson: true });
    if (host.rt.disposed || host.rt.documentEpoch !== epoch) {
      return { ok: false, reason: 'stale' };
    }
    host.onPoolRefresh();
    const body = value && typeof value === 'object' ? value as Record<string, unknown> : null;
    if (!response.ok) {
      const failure = runFailure(response, body);
      return { ok: false, reason: failure.code, ...(failure.requestId ? { requestId: failure.requestId } : {}) };
    }
    if (!validTargetedRepairResponse(body, built.request)
      || !await verifyTargetedRepairIdentity(body as { target_revision_before: string; target_revision_after: string; repaired_target: string }, built.request)) {
      return { ok: false, reason: 'responseInvalid' };
    }
    if (host.rt.disposed || host.rt.documentEpoch !== epoch) {
      return { ok: false, reason: 'stale' };
    }
    return {
      ok: true,
      preview: summarizeRepairPreview(
        body as {
          request_id: string;
          repaired_target: string;
          target_revision_before: string;
          target_revision_after: string;
          term_effect: string;
          structure_delta: { resolved_rules: string[]; introduced_rules: string[] };
          attribution_cleared: boolean;
          safe_to_apply: boolean;
        },
        {
          segmentIndex: built.segmentIndex,
          targetCoreBefore: built.targetCoreBefore,
          targetSpan: input.targetSpan,
          replacement: input.replacement,
        },
      ),
    };
  } catch {
    return { ok: false, reason: 'requestFailed' };
  }
}

export function applyPreviewedRepair(
  host: WorkbenchHost,
  preview: RepairPreviewResult,
): { applied: boolean; error?: string } {
  const currentCore = segmentTargetCore(host, preview.segmentIndex);
  if (!canApplyRepairPreview(preview, currentCore)) {
    return { applied: false, error: preview.safeToApply ? 'core_mismatch' : 'unsafe_repair' };
  }
  return reviseSegmentText(host, preview.segmentIndex, preview.targetCoreBefore, preview.repairedTarget);
}

export async function applySemanticDecision(host: WorkbenchHost, command: SemanticDecisionCommand): Promise<SemanticDecisionResult> {
  const state = host.getState();
  const placed = state.semantic.placed.find(item => item.id === command.placedId);
  if (!placed) return { applied: false, reason: 'missing' };
  const result = state.semantic.results.find(item => item.id === placed.resultId);
  if (!result) return { applied: false, reason: 'missing' };

  const startDraft = state.draft;
  const startEpoch = host.rt.documentEpoch;
  let nextTarget: string | null = null;
  let applied: string | null = null;
  let spliceStart = 0;
  let spliceEnd = 0;

  if (command.kind === 'accepted') {
    if (!placed.issue.suggestion || placed.issue.suggestion_withheld !== null || !placed.live.suggestion_span) {
      return { applied: false, reason: 'invalid' };
    }
    const replacement = command.useAlternative && placed.issue.alternatives[0]
      ? placed.issue.alternatives[0].replacement
      : placed.issue.suggestion.replacement;
    const applied0 = applySemanticSuggestion({
      target: startDraft.target,
      issue: { suggestion: { ...placed.issue.suggestion, target_span: placed.live.suggestion_span }, suggestion_withheld: null },
      offset: 0,
      replacement,
    });
    if (applied0.error || applied0.target === undefined) {
      host.commit({ semantic: x => x, notice: 'sem:needsReconfirm', remember: false });
      return { applied: false, reason: 'needs_reconfirm' };
    }
    spliceStart = placed.live.suggestion_span.start;
    spliceEnd = placed.live.suggestion_span.end;
    nextTarget = applied0.target;
    applied = replacement;
  } else if (command.kind === 'adjusted') {
    const range = placed.live.suggestion_span ?? placed.live.target_span;
    if (!range || !command.text.trim() || chars(command.text).length > 2000 || !sliceEquals(startDraft.target, range)) {
      host.commit({ semantic: x => x, notice: 'sem:needsReconfirm', remember: false });
      return { applied: false, reason: 'needs_reconfirm' };
    }
    const tc = chars(startDraft.target);
    spliceStart = range.start;
    spliceEnd = range.end;
    nextTarget = slice(tc, 0, range.start) + command.text + slice(tc, range.end, tc.length);
    applied = command.text;
  }

  const decision = await makeSemanticDecision({
    issue: placed.issue,
    segmentIndex: placed.issue.segment_index,
    source: result.doc.source,
    target: result.doc.target,
    termBasis: result.report.term_basis,
    decision: command.kind,
    appliedText: applied,
  }) as Decision;

  if (host.rt.disposed || host.rt.documentEpoch !== startEpoch) return { applied: false, reason: 'stale' };
  const nowSnap = host.getState();
  if (nowSnap.draft !== startDraft) {
    host.commit({ semantic: x => x, notice: 'sem:needsReconfirm', remember: false });
    return { applied: false, reason: 'needs_reconfirm' };
  }
  const probe = upsertDecision(nowSnap.semantic, decision, placed.id);
  if (!probe) {
    host.commit({ semantic: x => x, notice: 'sem:decisionLimit', remember: false });
    return { applied: false, reason: 'decision_limit' };
  }

  const appliedLen = applied === null ? 0 : chars(applied).length;
  const remap = nextTarget === null
    ? null
    : remapForSplice(startDraft.alignments, 'target', startDraft.source, nextTarget, spliceStart, spliceEnd, appliedLen);
  const nextDraft = nextTarget === null || remap === null
    ? undefined
    : { ...startDraft, target: nextTarget, alignments: remap.alignments };
  const targetSplice = nextTarget === null
    ? null
    : {
        start: scalarOffset(spliceStart),
        oldEnd: scalarOffset(spliceEnd),
        newEnd: scalarOffset(spliceStart + appliedLen),
      };
  const nextManuallyEdited = nextDraft !== undefined && targetSplice !== null
    ? remapManualTargetParagraphs(startDraft.target, nextDraft.target, nowSnap.manuallyEditedSegments, {
        splice: targetSplice,
        markTouchedAsManual: true,
      })
    : nowSnap.manuallyEditedSegments;
  let allHandled = false;
  const serial = host.commit({
    draft: nextDraft,
    invalidated: remap?.invalidated,
    ...(targetSplice === null ? {} : { splices: { target: targetSplice } }),
    semantic: cur => (upsertDecision(cur, decision, placed.id) as SemanticState) ?? cur,
    extraPatch: (nextSemantic, committedSerial) => {
      allHandled = !nextSemantic.placed.some(p => !isHandled((issueStatus(nextSemantic, p) as { status: string }).status) && !p.stale);
      return {
        notice: allHandled ? 'sem:allHandled' : `sem:${command.kind}`,
        lastSemanticAction: committedSerial === null ? null : { placedId: placed.id, marker: committedSerial, kind: command.kind },
        manuallyEditedSegments: nextManuallyEdited,
      };
    },
  });
  return { applied: true, placedId: placed.id, kind: command.kind, serial, allHandled };
}

export function canUndoSemanticDecision(host: WorkbenchHost, placedId: string): boolean {
  const state = host.getState();
  const placed = state.semantic.placed.find(item => item.id === placedId);
  if (!placed) return false;
  const info = issueStatus(state.semantic, placed) as { status: string; decision: Decision | null; reference: Decision | null };
  if (!info.decision) return false;
  if (info.decision.decision === 'ignored') return true;
  return state.lastSemanticAction?.placedId === placedId && host.canUndoLast(state.lastSemanticAction.marker);
}

export function undoSemanticDecision(host: WorkbenchHost, placedId: string): boolean {
  const state = host.getState();
  const placed = state.semantic.placed.find(item => item.id === placedId);
  if (!placed) return false;
  const info = issueStatus(state.semantic, placed) as { status: string; decision: Decision | null; reference: Decision | null };
  if (!info.decision) return false;
  if (info.decision.decision === 'ignored') {
    const key = occurrenceKey(info.decision);
    host.commit({
      semantic: cur => {
        const removed = removeDecision(cur, key) as SemanticState;
        return {
          ...removed,
          outcomes: removed.outcomes.filter(o => occurrenceKey(o.decision) !== key),
        };
      },
      notice: 'sem:undone',
      extraPatch: () => ({ lastSemanticAction: null }),
    });
    return true;
  }
  if (state.lastSemanticAction?.placedId === placedId && host.canUndoLast(state.lastSemanticAction.marker)) {
    host.undo();
    return true;
  }
  return false;
}

export function applyTermOccurrenceAction(host: WorkbenchHost, action: TermOccurrenceAction): boolean {
  switch (action.type) {
    case 'adopt':
      return host.commitLong(
        state => chooseTerm(state, { index: action.segmentIndex, finding: action.finding, candidate: action.candidate }, host.longCtx()),
        'sem:longChoiceRecorded',
      );
    case 'not_a_term':
      return host.commitLong(
        state => chooseTerm(state, { index: action.segmentIndex, finding: action.finding, candidate: null }, host.longCtx()),
        'sem:longChoiceRecorded',
      );
    case 'replace': {
      if (!action.docTarget) return false;
      const d = host.getState().draft;
      const replacement = d.direction === 'en' ? action.candidate.en : action.candidate.zh;
      const out = spliceTargetSpan(d.target, action.docTarget, replacement);
      if (out.error === 'span_mismatch') {
        host.commit({ semantic: x => x, notice: 'sem:longReplaceStale', remember: false });
        return false;
      }
      if (out.target === undefined) return false;
      const remap = remapForSplice(d.alignments, 'target', d.source, out.target, action.docTarget.start, action.docTarget.end,
        chars(replacement).length);
      const targetSplice = {
        start: action.docTarget.start,
        oldEnd: action.docTarget.end,
        newEnd: out.span.end,
      };
      const nextDraft = { ...d, target: out.target, alignments: remap.alignments };
      const nextManuallyEdited = remapManualTargetParagraphs(d.target, nextDraft.target, host.getState().manuallyEditedSegments, {
        splice: targetSplice,
        markTouchedAsManual: true,
      });
      host.commit({
        draft: nextDraft,
        invalidated: remap.invalidated,
        splices: { target: targetSplice },
        notice: 'sem:longTargetReplaced',
        extraPatch: () => ({ manuallyEditedSegments: nextManuallyEdited }),
      });
      return true;
    }
    case 'reconfirm':
      return host.commitLong(
        state => reconfirmChoice(state, action.at),
        'sem:longChoiceRecorded',
      );
    case 'clear_choice':
      return host.commitLong(state => removeChoice(state, action.at));
  }
}

export function chooseLong(host: WorkbenchHost, index: number, finding: TermFindingRef, candidate: TermCandidateRef | null): boolean {
  return applyTermOccurrenceAction(
    host,
    candidate
      ? { type: 'adopt', segmentIndex: index, finding, candidate }
      : { type: 'not_a_term', segmentIndex: index, finding },
  );
}

export function segmentTargetCore(host: WorkbenchHost, index: number): string | null {
  return segmentInputs(host.getState().draft).items[index]?.targetCore ?? null;
}

export function reviseSegmentText(host: WorkbenchHost, index: number, expectedBase: string, nextText: string): { applied: boolean; error?: string } {
  const d = host.getState().draft;
  const item = segmentInputs(d).items[index];
  if (!item) {
    host.commit({ semantic: x => x, notice: 'sem:longReviseInvalid', remember: false });
    return { applied: false, error: 'core_mismatch' };
  }
  const out = reviseSegmentTarget(d.target, { start: item.range.target_start, end: item.range.target_end }, expectedBase, nextText);
  if (out.target === undefined) {
    if (out.error !== 'noop') host.commit({ semantic: x => x, notice: 'sem:longReviseInvalid', remember: false });
    return { applied: false, error: out.error };
  }
  const remap = remapForSplice(d.alignments, 'target', d.source, out.target, item.range.target_start, item.range.target_end,
    chars(nextText).length);
  const targetSplice = {
    start: item.range.target_start,
    oldEnd: item.range.target_end,
    newEnd: scalarOffset(item.range.target_start + chars(nextText).length),
  };
  const nextDraft = { ...d, target: out.target, alignments: remap.alignments };
  const nextManuallyEdited = remapManualTargetParagraphs(d.target, nextDraft.target, host.getState().manuallyEditedSegments, {
    splice: targetSplice,
    markTouchedAsManual: true,
  });
  host.commit({
    draft: nextDraft,
    invalidated: remap.invalidated,
    splices: { target: targetSplice },
    notice: 'sem:longSegmentRevised',
    extraPatch: () => ({ manuallyEditedSegments: nextManuallyEdited }),
  });
  return { applied: true };
}

export function toggleSegmentFinished(host: WorkbenchHost, index: number, finished?: boolean): boolean {
  const currentlyFinished = host.getState().semantic.long.progress.completed.includes(index);
  const target = finished ?? !currentlyFinished;
  if (target === currentlyFinished) return false;
  return host.commitLong(state => setFinished(state, index, target));
}

export function restoreTermHistoryEntry(host: WorkbenchHost, position: number, targetSegmentIndex?: number): boolean {
  const targetIndex = targetSegmentIndex ?? restorableHistory(host.getState().semantic.long, host.longCtx())[position];
  if (targetIndex === null || targetIndex === undefined) return false;
  return host.commitLong(
    state => restoreHistoryEntry(state, position, targetIndex, host.longCtx()),
  );
}

export function removeTermHistoryEntry(host: WorkbenchHost, position: number): boolean {
  return host.commitLong(state => removeHistoryEntry(state, position));
}

export function selectLongSegment(host: WorkbenchHost, index: number | null): void {
  host.commit({
    semantic: state => ({ ...state, long: setCurrent(state.long, index) }),
    remember: false,
  });
}

export function splitParagraphs(host: WorkbenchHost, cuts: ParagraphCut[]): boolean {
  if (cuts.length === 0) return false;
  const state = host.getState();
  const d = state.draft;
  let next: Draft = { ...d };
  let firstSplice: Splice | null = null;
  let targetSplice: Splice | null = null;
  let targetCutCount = 0;
  for (const cut of cuts) {
    const updated = insertParagraphBreak(next[cut.side], cut.offset);
    if (!updated) return false;
    if (cuts.length === 1) firstSplice = updated.splice;
    if (cut.side === 'target') {
      targetCutCount += 1;
      targetSplice = targetCutCount === 1 ? updated.splice : null;
    }
    next = { ...next, [cut.side]: updated.text };
  }
  const nextManuallyEdited = next.target !== d.target
    ? remapManualTargetParagraphs(d.target, next.target, state.manuallyEditedSegments, {
        splice: targetSplice,
        markTouchedAsManual: true,
      })
    : state.manuallyEditedSegments;
  host.commit({
    draft: { ...next, alignments: d.alignments === null ? null : [] },
    ...(cuts.length === 1 && firstSplice ? { splices: { [cuts[0].side]: firstSplice } } : {}),
    notice: 'sem:split',
    extraPatch: () => ({ manuallyEditedSegments: nextManuallyEdited }),
  });
  return true;
}

export function mergeParagraphsAt(host: WorkbenchHost, side: 'source' | 'target', gapStart: number, gapEnd: number): boolean {
  const state = host.getState();
  const d = state.draft;
  const merged = mergeParagraphs(d[side], gapStart, gapEnd);
  if (!merged) return false;
  const nextTarget = side === 'target' ? merged.text : d.target;
  const nextManuallyEdited = side === 'target'
    ? remapManualTargetParagraphs(d.target, nextTarget, state.manuallyEditedSegments, {
        splice: merged.splice,
        markTouchedAsManual: true,
      })
    : state.manuallyEditedSegments;
  host.commit({
    draft: { ...d, [side]: merged.text, alignments: d.alignments === null ? null : [] },
    ...(merged.splice ? { splices: { [side]: merged.splice } } : {}),
    notice: 'sem:merged',
    extraPatch: () => ({ manuallyEditedSegments: nextManuallyEdited }),
  });
  return true;
}

export function convertLinesToParagraphs(host: WorkbenchHost, scope?: { side: 'source' | 'target'; region?: Region }): boolean {
  const state = host.getState();
  const d = state.draft;
  if (!scope) {
    const s1 = linesToParagraphs(d.source);
    const t1 = linesToParagraphs(d.target);
    if (!s1 && !t1) return false;
    const nextTarget = t1?.text ?? d.target;
    const nextManuallyEdited = t1
      ? remapManualTargetParagraphs(d.target, nextTarget, state.manuallyEditedSegments, {
          markTouchedAsManual: true,
        })
      : state.manuallyEditedSegments;
    host.commit({
      draft: { ...d, source: s1?.text ?? d.source, target: nextTarget, alignments: d.alignments === null ? null : [] },
      notice: 'sem:lines',
      extraPatch: () => ({ manuallyEditedSegments: nextManuallyEdited }),
    });
    return true;
  }
  const converted = linesToParagraphs(d[scope.side], scope.region ?? null);
  if (!converted) return false;
  const nextManuallyEdited = scope.side === 'target'
    ? remapManualTargetParagraphs(d.target, converted.text, state.manuallyEditedSegments, {
        markTouchedAsManual: true,
      })
    : state.manuallyEditedSegments;
  host.commit({
    draft: { ...d, [scope.side]: converted.text, alignments: d.alignments === null ? null : [] },
    notice: 'sem:lines',
    extraPatch: () => ({ manuallyEditedSegments: nextManuallyEdited }),
  });
  return true;
}

/**
 * Applies a safe, deterministic cross-segment consistency propagation across all uniquely
 * locatable affected segments as a single atomic undo step. Never mutates or pushes undo
 * when zero segments can be safely replaced.
 */
export function propagateConsistencyFix(
  host: WorkbenchHost,
  request: ConsistencyPropagationRequest,
  options: { officialTerms?: OfficialTermIndex | readonly KnownOfficialTerm[] | null } = {},
): ConsistencyPropagationResult {
  const state = host.getState();
  const officialTerms = options.officialTerms !== undefined
    ? options.officialTerms
    : collectSessionOfficialTerms({
        reports: state.reports,
        longRecords: state.semantic.long.records,
        documentPromptReference: state.documentPromptReference,
        segmentPromptReferences: state.segmentPromptReferences,
      });

  const plan = planConsistencyPropagation(state.draft, request, {
    termbaseEntries: host.currentTermbaseEntries(),
    officialTerms,
    segmentPromptReferences: state.segmentPromptReferences,
  });

  if (plan.patches.length === 0) {
    return {
      applied: 0,
      skipped: plan.skippedSegments.length,
      appliedSegments: [],
      skippedSegments: plan.skippedSegments,
    };
  }

  const applied = applyConsistencyPatchesToDraft(state.draft, plan.patches);
  if (applied.appliedCount === 0) {
    return {
      applied: 0,
      skipped: plan.skippedSegments.length,
      appliedSegments: [],
      skippedSegments: plan.skippedSegments,
    };
  }

  const nextManuallyEdited = remapManualTargetParagraphs(state.draft.target, applied.draft.target, state.manuallyEditedSegments, {
    splice: applied.singleSplice,
    markTouchedAsManual: true,
  });
  host.commit({
    draft: applied.draft,
    invalidated: applied.invalidated,
    ...(applied.singleSplice ? { splices: { target: applied.singleSplice } } : {}),
    notice: 'consistencyPropagated',
    extraPatch: () => ({ manuallyEditedSegments: nextManuallyEdited }),
  });

  return {
    applied: applied.appliedCount,
    skipped: plan.skippedSegments.length,
    appliedSegments: applied.appliedSegments,
    skippedSegments: plan.skippedSegments,
  };
}

export type AutoPropagateResult = {
  applied: number;
  skippedEdited: number;
  skippedConfirmed: number;
  skippedUnaligned: number;
  appliedSegments: number[];
  skippedSegments: AutoPropagateSkippedSegment[];
  undoSerial: number | null;
};

/**
 * Safely propagates a confirmed segment translation to identical-source segments in the current draft
 * that have neither been manually edited nor already confirmed/locked, as a single atomic undo step
 * (never coalesced with typing transactions).
 */
export function autoPropagateConfirmedSegment(
  host: WorkbenchHost,
  input: {
    segmentIndex: number;
    sourceText: string;
    targetText: string;
    tmEntries?: readonly TmEntry[];
  },
): AutoPropagateResult {
  const state = host.getState();
  const outcome = applyAutoPropagateToDraft({
    draft: state.draft,
    sourceSegmentIndex: input.segmentIndex,
    sourceText: input.sourceText,
    targetText: input.targetText,
    tmEntries: input.tmEntries ?? host.currentTmEntries(),
    manuallyEditedSegments: state.manuallyEditedSegments,
    semantic: state.semantic,
  });

  if (outcome.applied === 0) {
    return {
      applied: 0,
      skippedEdited: outcome.skippedEdited,
      skippedConfirmed: outcome.skippedConfirmed,
      skippedUnaligned: outcome.skippedUnaligned,
      appliedSegments: [],
      skippedSegments: outcome.skippedSegments,
      undoSerial: null,
    };
  }

  const serial = host.commit({
    draft: outcome.draft,
    invalidated: outcome.invalidated,
    ...(outcome.singleSplice ? { splices: { target: outcome.singleSplice } } : {}),
    notice: 'autoPropagated',
    remember: true,
    extraPatch: (_nextSemantic, committedSerial) => ({
      manuallyEditedSegments: outcome.nextManuallyEditedSegments,
      lastAutoPropagate: committedSerial === null ? null : {
        undoSerial: committedSerial,
        sourceSegmentIndex: input.segmentIndex,
        applied: outcome.applied,
        skippedEdited: outcome.skippedEdited,
        skippedConfirmed: outcome.skippedConfirmed,
        appliedSegments: outcome.appliedSegments,
      },
    }),
  });

  return {
    applied: outcome.applied,
    skippedEdited: outcome.skippedEdited,
    skippedConfirmed: outcome.skippedConfirmed,
    skippedUnaligned: outcome.skippedUnaligned,
    appliedSegments: outcome.appliedSegments,
    skippedSegments: outcome.skippedSegments,
    undoSerial: serial,
  };
}
