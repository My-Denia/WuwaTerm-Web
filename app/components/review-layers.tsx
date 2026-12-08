'use client';

// Layer 1 (deterministic structure checks) and layer 3 (reserved style suggestions) of the layered review. Layer 2 is the semantic
// track in semantic-workbench.tsx. Nothing here is saved: the structure results live in the controller's session state, and the
// layer 3 switch is component state only (no browser storage).
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  canApplyRepairPreview,
  focusedTermOrder,
  hasTargetedRepairCapability,
  hasTargetedReviewCapability,
  isLong,
  prioritizeTargetedSegments,
  sessionReviewFeatures,
  targetedReviewPlan,
  termPlan,
  type RepairPreviewResult,
} from '../../lib/long-review';
import { compactScalarContext } from '../../lib/review-navigation.js';
import { highlightSegments } from '../../lib/review-report.js';
import { CAPABILITY_SEMANTIC_REVIEW } from '../../lib/semantic-review.js';
import { semanticSegmentViews } from '../../lib/semantic-state.js';
import { CAPABILITY_STRUCTURE_CHECK } from '../../lib/structure-check.js';
import { structurePlan, structureSummary, structureViews, type StructureView } from '../../lib/structure-layer';
import { fill, failureDetails, msg } from '../../lib/messages';
import { semanticMsg } from '../../lib/semantic-messages';
import type { PoolView } from '../../lib/runtime-store';
import type { UiLanguage } from '../../lib/ui-language';
import { isRunActive, type WorkbenchController, type WorkbenchSnapshot } from '../../lib/workbench-controller';
import type { PairView, Span } from '../../lib/workbench-model';

/** Segments with findings listed at most; the rest are counted. */
const SEGMENTS_SHOWN = 60;

function Context({ text, span }: { text: string; span: Span }) {
  const compact = highlightSegments(text, span) ? compactScalarContext(text, span) : null;
  if (!compact) return <span className="review-excerpt">{span.text}</span>;
  return <span className="review-excerpt">{compact.clippedBefore ? '…' : null}{compact.before}<mark>{compact.hit}</mark>{compact.after}{compact.clippedAfter ? '…' : null}</span>;
}

export function StructureLayer({ doc, snapshot, lang, pool, locate }: {
  doc: WorkbenchController;
  snapshot: WorkbenchSnapshot;
  lang: UiLanguage;
  pool: PoolView;
  locate: (side: 'source' | 'target', span: Span) => void;
}) {
  const { draft, structure, capabilities } = snapshot;
  const l = semanticMsg(lang).layers;
  const m = msg(lang);
  const plan = useMemo(() => structurePlan(draft), [draft]);
  const views = useMemo(() => structureViews(draft, structure), [draft, structure]);
  if (!capabilities?.includes(CAPABILITY_STRUCTURE_CHECK)) return null;
  const summary = structureSummary(views);
  const running = structure.phase === 'running';
  const reviewsClosed = pool.kind === 'success' && pool.data.reviews.remaining === 0;
  const flagged = views.filter(v => v.result && (v.result.findings.length > 0 || v.result.omitted > 0));
  const shown = flagged.slice(0, SEGMENTS_SHOWN);
  const reason = structure.error ? ((m.rMsg as Record<string, string>)[structure.error.reason] ?? (m.tMsg as Record<string, string>)[structure.error.reason] ?? m.rMsg.fallback) : '';
  const details = structure.error ? failureDetails(lang, { kind: 'review', reason: structure.error.reason, requestId: structure.error.requestId }) : [];
  const ruleText = (rule: string) => l.rules[rule] ?? rule;
  const renderView = (view: StructureView) => {
    const result = view.result!;
    const layout = result.layout;
    const layoutOff = layout.source_paragraphs !== layout.target_paragraphs || layout.source_lines !== layout.target_lines;
    return <article className="structure-segment" key={view.index} data-segment={view.index} data-findings={result.findings.length}>
      <p className="result-summary"><strong>{fill(semanticMsg(lang).segmentLabel, { n: view.index + 1 })}</strong>
        {layoutOff ? <span className="structure-layout"> · {fill(l.l1Layout, { sp: layout.source_paragraphs, tp: layout.target_paragraphs, sl: layout.source_lines, tl: layout.target_lines })}</span> : null}</p>
      <ul className="structure-findings">
        {result.findings.map((finding, i) => {
          const span = finding.source_span ?? finding.target_span;
          const side: 'source' | 'target' = finding.source_span ? 'source' : 'target';
          return <li key={i} className="structure-finding" data-rule={finding.rule_id}>
            <span className="rule-badge" data-rule={finding.rule_id}>{ruleText(finding.rule_id)}</span>
            {span ? <>
              <span className="excerpt-tag">{side === 'source' ? l.l1SourceLabel : l.l1TargetLabel}</span>
              <Context text={side === 'source' ? draft.source : draft.target} span={span} />
              <button type="button" className="text-button" onClick={() => locate(side, span)}>{side === 'source' ? m.review.jumpSource : m.review.jumpTarget}</button>
            </> : null}
          </li>;
        })}
      </ul>
      {result.omitted > 0 && <p className="track-note">{fill(l.l1Omitted, { n: result.omitted })}</p>}
    </article>;
  };
  return <section className="layer-panel layer-structure" aria-labelledby="layer1-title" data-layer="1" data-phase={structure.phase}>
    <div className="track-head">
      <h3 id="layer1-title">{l.l1Title}</h3>
      <p className="track-note">{l.l1Note}</p>
    </div>
    {plan.items.length === 0 ? <p className="track-note">{l.l1None}</p> : <>
      <p className="run-estimate">{fill(l.l1Cost, { n: plan.batches.length })}</p>
      <div className="actions">
        <button type="button" className="secondary-button" disabled={running || reviewsClosed || plan.batches.length === 0} onClick={() => void doc.runStructureChecks()}>
          {running ? l.l1Running : fill(summary.checked ? l.l1Rerun : l.l1Run, { n: plan.items.length - plan.skipped.length })}
        </button>
      </div>
    </>}
    <div className="structure-status" role="status" aria-live="polite">
      {structure.phase === 'failed' && <p className="review-stale">{fill(l.l1Failed, { reason })}{details.length ? ` ${details.join(' ')}` : ''}</p>}
      {summary.checked > 0 && (summary.findings === 0 && summary.omitted === 0
        ? <p className="review-current">{fill(l.l1Clean, { checked: summary.checked })}</p>
        : <p>{fill(l.l1Summary, { checked: summary.checked, segments: summary.withFindings, n: summary.findings + summary.omitted })}</p>)}
      {summary.checked > 0 && summary.unchecked > 0 && <p className="track-note">{fill(l.l1Unchecked, { n: summary.unchecked })}</p>}
      {plan.skipped.length > 0 && <p className="track-note">{fill(l.l1Skipped, { n: plan.skipped.length })}</p>}
    </div>
    {shown.map(renderView)}
    {flagged.length > shown.length && <p className="track-note">{fill(semanticMsg(lang).longTermsMore, { n: flagged.length - shown.length })}</p>}
  </section>;
}

/** Targeted review prioritization (`targeted-review-v1`): deterministic focus list for multi-segment review. Session-only. */
export function TargetedReviewLayer({ doc, snapshot, lang, pool, locate }: {
  doc: WorkbenchController;
  snapshot: WorkbenchSnapshot;
  lang: UiLanguage;
  pool: PoolView;
  locate: (side: 'source' | 'target', span: Span) => void;
}) {
  const { draft, targetedReview, capabilities, semantic, basis, run, pairTranslating } = snapshot;
  const l = semanticMsg(lang).layers;
  const sm = semanticMsg(lang);
  const m = msg(lang);
  const enabled = hasTargetedReviewCapability(capabilities);
  const plan = useMemo(() => (enabled ? targetedReviewPlan(draft) : { items: [], batches: [], skipped: [] }), [enabled, draft]);
  const summary = useMemo(
    () => (enabled ? prioritizeTargetedSegments(draft, targetedReview) : { flagged: [], checked: 0, unchecked: 0 }),
    [enabled, draft, targetedReview],
  );
  const long = useMemo(() => isLong(draft), [draft]);
  const semanticOn = Boolean(capabilities?.includes(CAPABILITY_SEMANTIC_REVIEW));
  const reviewFeatures = useMemo(() => sessionReviewFeatures(capabilities), [capabilities]);
  const focusedTermIndices = useMemo(() => {
    if (!enabled || !long || !summary.flagged.length) return [];
    const tPlan = termPlan(semantic.long, { draft, basis, features: reviewFeatures });
    return focusedTermOrder(tPlan.order, summary.flagged);
  }, [enabled, long, summary.flagged, semantic.long, draft, basis, reviewFeatures]);
  const focusedSemanticViews = useMemo(() => {
    if (!enabled || !semanticOn || !summary.flagged.length) return [];
    const { items } = semanticSegmentViews(draft, semantic, basis, reviewFeatures) as { items: PairView[] };
    const byIndex = new Map<number, PairView>(items.filter(v => v.pair.status === 'ready').map(v => [v.pair.index, v]));
    return summary.flagged.flatMap(flag => {
      const view = byIndex.get(flag.index);
      return view ? [view] : [];
    });
  }, [enabled, semanticOn, summary.flagged, draft, semantic, basis, reviewFeatures]);
  if (!enabled) return null;

  const running = targetedReview.phase === 'running';
  const runActive = isRunActive(run, pairTranslating);
  const poolData = pool.kind === 'success' ? pool.data : null;
  const reviewsClosed = poolData !== null && poolData.reviews.remaining === 0;
  const translationClosed = poolData !== null && (!poolData.translation_enabled || poolData.translations.remaining === 0 || poolData.characters.remaining === 0);
  const shown = summary.flagged.slice(0, SEGMENTS_SHOWN);
  const reason = targetedReview.error
    ? ((m.rMsg as Record<string, string>)[targetedReview.error.reason]
      ?? (m.tMsg as Record<string, string>)[targetedReview.error.reason]
      ?? m.rMsg.fallback)
    : '';
  const details = targetedReview.error
    ? failureDetails(lang, { kind: 'review', reason: targetedReview.error.reason, requestId: targetedReview.error.requestId })
    : [];
  const sourceChars = Array.from(draft.source);

  return <section className="layer-panel layer-targeted" aria-labelledby="targeted-review-title" data-layer="targeted" data-phase={targetedReview.phase}>
    <div className="track-head">
      <h3 id="targeted-review-title">{l.trTitle}</h3>
      <p className="track-note">{l.trNote}</p>
    </div>
    {plan.items.length === 0 ? <p className="track-note">{l.trNone}</p> : <>
      <p className="run-estimate">{fill(l.trCost, { n: plan.batches.length })}</p>
      <div className="actions">
        <button type="button" className="secondary-button" disabled={running || reviewsClosed || plan.batches.length === 0} onClick={() => void doc.runTargetedReview()}>
          {running ? l.trRunning : fill(summary.checked ? l.trRerun : l.trRun, { n: plan.items.length - plan.skipped.length })}
        </button>
        {long && focusedTermIndices.length > 0 && (
          <button type="button" className="secondary-button" disabled={runActive || reviewsClosed} onClick={() => doc.startTermRun(focusedTermIndices)}>
            {fill(l.trFocusTerm, { n: focusedTermIndices.length })}
          </button>
        )}
        {semanticOn && focusedSemanticViews.length > 0 && (
          <button type="button" className="secondary-button" disabled={runActive || translationClosed} onClick={() => doc.startSemanticRun(focusedSemanticViews, lang)}>
            {fill(l.trFocusSemantic, { n: focusedSemanticViews.length })}
          </button>
        )}
      </div>
    </>}
    <div className="targeted-status" role="status" aria-live="polite">
      {targetedReview.phase === 'failed' && <p className="review-stale">{fill(l.trFailed, { reason })}{details.length ? ` ${details.join(' ')}` : ''}</p>}
      {summary.checked > 0 && (summary.flagged.length === 0
        ? <p className="review-current">{fill(l.trClean, { checked: summary.checked })}</p>
        : <p>{fill(l.trSummary, { checked: summary.checked, n: summary.flagged.length })}</p>)}
      {summary.checked > 0 && summary.unchecked > 0 && <p className="track-note">{fill(l.trUnchecked, { n: summary.unchecked })}</p>}
      {plan.skipped.length > 0 && <p className="track-note">{fill(l.trSkipped, { n: plan.skipped.length })}</p>}
    </div>
    {shown.map(flag => {
      const span: Span = {
        start: flag.sourceStart,
        end: flag.sourceEnd,
        text: sourceChars.slice(flag.sourceStart, flag.sourceEnd).join(''),
      };
      return <article className="structure-segment targeted-segment" key={flag.index} data-segment={flag.index} data-priority={flag.priority}>
        <p className="result-summary">
          <strong>{fill(sm.segmentLabel, { n: flag.index + 1 })}</strong>
          {' · '}
          <span className="rule-badge" data-priority={flag.priority}>{fill(l.trPriority, { p: flag.priority })}</span>
          {' '}
          {flag.reasons.map(code => (
            <span key={code} className="rule-badge" data-reason={code}>{l.trReasons[code] ?? code}</span>
          ))}
        </p>
        <div className="finding-actions">
          <button type="button" className="text-button" onClick={() => locate('source', span)}>{m.review.jumpSource}</button>
          {long && <button type="button" className="text-button" onClick={() => doc.selectLongSegment(flag.index)}>{l.trSelectSegment}</button>}
        </div>
      </article>;
    })}
    {summary.flagged.length > shown.length && <p className="track-note">{fill(sm.longTermsMore, { n: summary.flagged.length - shown.length })}</p>}
  </section>;
}

/**
 * Constrained repair preview (`targeted-repair-v1`): calls `/api/reviews/repair-preview`, displays `safe_to_apply`,
 * verdict, `term_effect`, and `new_layer1_issues`, and applies to the in-memory edit buffer only on explicit confirmation.
 */
export function RepairPreviewBox({ doc, snapshot, lang, pool, segmentIndex, targetSpan, replacement, onApplied }: {
  doc: WorkbenchController;
  snapshot: WorkbenchSnapshot;
  lang: UiLanguage;
  pool: PoolView;
  segmentIndex: number;
  targetSpan: Span;
  replacement: string;
  onApplied?: () => void;
}) {
  const targetKey = `${segmentIndex}:${targetSpan.start}:${targetSpan.end}:${targetSpan.text}:${replacement}`;
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [preview, setPreview] = useState<RepairPreviewResult | null>(null);
  const [error, setError] = useState<{ key: string; reason: string; requestId?: string } | null>(null);
  const reqGenRef = useRef(0);
  useEffect(() => {
    reqGenRef.current += 1;
    return () => { reqGenRef.current += 1; };
  }, [targetKey]);
  const enabled = hasTargetedRepairCapability(snapshot.capabilities);
  if (!enabled) return null;

  const loading = loadingKey === targetKey;
  const activeError = error?.key === targetKey ? error : null;
  const l = semanticMsg(lang).layers;
  const sm = semanticMsg(lang);
  const m = msg(lang);
  const reviewsClosed = pool.kind === 'success' && pool.data.reviews.remaining === 0;
  const currentCore = doc.segmentTargetCore(segmentIndex);
  const currentMatches = preview !== null
    && preview.segmentIndex === segmentIndex
    && preview.replacement === replacement
    && preview.targetSpan.start === targetSpan.start
    && preview.targetSpan.end === targetSpan.end
    && preview.targetSpan.text === targetSpan.text
    && currentCore !== null
    && currentCore === preview.targetCoreBefore;
  const activePreview = currentMatches ? preview : null;
  const stalePreview = preview !== null && !currentMatches && preview.segmentIndex === segmentIndex && preview.replacement === replacement;
  const canConfirm = activePreview !== null && canApplyRepairPreview(activePreview, currentCore);

  async function runPreview() {
    const gen = ++reqGenRef.current;
    const key = targetKey;
    setLoadingKey(key);
    setError(null);
    const out = await doc.previewTargetedRepair({ segmentIndex, targetSpan, replacement });
    if (reqGenRef.current !== gen) return;
    setLoadingKey(null);
    if (!out.ok) {
      setPreview(null);
      setError({ key, reason: out.reason, ...(out.requestId ? { requestId: out.requestId } : {}) });
      return;
    }
    setPreview(out.preview);
  }

  function confirmApply() {
    if (!activePreview) return;
    const outcome = doc.applyPreviewedRepair(activePreview);
    if (outcome.applied) {
      setPreview(null);
      setError(null);
      onApplied?.();
    }
  }

  const errorText = activeError
    ? ((m.rMsg as Record<string, string>)[activeError.reason] ?? (m.tMsg as Record<string, string>)[activeError.reason] ?? m.rMsg.fallback)
    : '';
  const errorDetails = activeError
    ? failureDetails(lang, { kind: 'review', reason: activeError.reason, requestId: activeError.requestId })
    : [];
  const termEffectText = activePreview
    ? (activePreview.termEffect === 'none'
      ? l.rpTermNone
      : (sm.termEffects[activePreview.termEffect] || activePreview.termEffect))
    : '';

  return <div className="repair-preview" data-repair-preview="true">
    <div className="finding-actions">
      <button type="button" className="text-button" disabled={loading || reviewsClosed || !replacement.trim()} onClick={() => void runPreview()}>
        {loading ? l.rpRunning : l.rpButton}
      </button>
      {activePreview && (
        <button type="button" className="text-button" onClick={() => { setPreview(null); setError(null); }}>{l.rpClose}</button>
      )}
    </div>
    {activeError && <p className="review-stale" role="status">{fill(l.rpFailed, { reason: errorText })}{errorDetails.length ? ` ${errorDetails.join(' ')}` : ''}</p>}
    {stalePreview && <p className="track-note" role="status">{l.rpStale}</p>}
    {activePreview && (
      <div
        className="repair-preview-card"
        role="status"
        aria-live="polite"
        data-safe={activePreview.safeToApply ? 'true' : 'false'}
        data-verdict={activePreview.verdict}
        data-term-effect={activePreview.termEffect}
      >
        <p className={activePreview.safeToApply ? 'review-current' : 'review-stale'}>
          <strong>{activePreview.safeToApply ? l.rpSafe : l.rpBlocked}</strong>
        </p>
        <p className="review-excerpt"><del>{activePreview.targetSpan.text}</del> → <ins>{activePreview.replacement}</ins></p>
        <p className="track-note">{l.rpTermLabel}{termEffectText}</p>
        <p className="track-note">
          {l.rpLayer1Label}
          {activePreview.newLayer1Issues.length === 0
            ? l.rpLayer1None
            : activePreview.newLayer1Issues.map(rule => l.rules[rule] ?? rule).join(lang === 'en' ? ', ' : '、')}
        </p>
        {activePreview.resolvedRules.length > 0 && (
          <p className="track-note">
            {l.rpResolvedLabel}
            {activePreview.resolvedRules.map(rule => l.rules[rule] ?? rule).join(lang === 'en' ? ', ' : '、')}
          </p>
        )}
        {activePreview.attributionCleared && <p className="track-note">{l.rpAttributionCleared}</p>}
        <p className="track-note">{l.rpNoPersistNote}</p>
        <div className="actions">
          <button type="button" className="primary-button" disabled={!canConfirm} onClick={confirmApply}>
            {l.rpConfirmApply}
          </button>
        </div>
      </div>
    )}
  </div>;
}

/** Layer 3: a reserved place for style suggestions. Off by default; switching it on sends nothing and stores nothing. */
export function StyleLayer({ lang, on, setOn }: { lang: UiLanguage; on: boolean; setOn: (on: boolean) => void }) {
  const l = semanticMsg(lang).layers;
  return <section className="layer-panel layer-style" aria-labelledby="layer3-title" data-layer="3" data-on={on ? 'true' : 'false'}>
    <div className="track-head">
      <h3 id="layer3-title">{l.l3Title}</h3>
    </div>
    <label className="inline-check"><input type="checkbox" checked={on} onChange={e => setOn(e.target.checked)} />{l.l3Toggle}</label>
    <p className="track-note">{on ? l.l3On : l.l3Off}</p>
  </section>;
}
