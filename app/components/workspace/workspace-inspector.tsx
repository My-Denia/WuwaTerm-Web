'use client';

import type { Dispatch, ReactNode, SetStateAction } from 'react';
import type { ConsistencyScanResult, OfficialTermIndex } from '../../../lib/consistency-lqa';
import { fill, msg } from '../../../lib/messages';
import type { PoolView } from '../../../lib/runtime-store';
import { semanticMsg } from '../../../lib/semantic-messages';
import type { structureSummary } from '../../../lib/structure-layer';
import type { SrtQaPreset } from '../../../lib/structured-formats';
import type { PromoteResult, TermbaseDirection, TermbaseEntry, TermbaseKind } from '../../../lib/termbase';
import type { TmActiveSegment, TmSegmentAlignmentStatus } from '../../../lib/tm-segment';
import type { TmLexicalTermReference } from '../../../lib/tm-term-promote';
import type { TmDirection, TmEntry } from '../../../lib/translation-memory';
import type { UiLanguage } from '../../../lib/ui-language';
import type { WorkbenchController, WorkbenchSnapshot } from '../../../lib/workbench-controller';
import type { Span } from '../../../lib/workbench-model';
import type { SegmentRowSnapshotStamp, SegmentStatusRow } from '../../../lib/workbench-segment-filter';
import {
  ConcordancePanel,
  type ConcordancePersisted,
  type ConcordanceRequestManager,
  type ConcordanceSeed,
} from '../concordance-panel';
import { KnowledgeLookup, type KnowledgeLookupPersisted, type KnowledgeLookupRequestManager } from '../knowledge-lookup';
import { MyMemory, type ApplySuggestionOutcome, type TmDictionaryStatusView, type TmPersistenceAdapter } from '../my-memory';
import { MyTerms, type MyTermsPersisted, type TermbaseDraftSeed, type TermbaseExternalFeedback } from '../my-terms';
import { QuickTermLookup, type QuickTermLookupPersisted, type QuickTermLookupRequestManager } from '../quick-term-lookup';
import { ConsistencyLqaLayer, StructureLayer, StyleLayer, SubtitleQaLayer, TargetedReviewLayer } from '../review-layers';
import { SemanticWorkbench } from '../semantic-workbench';
import { EntityProfilesCard } from './entity-profiles-card';
import { SegmentFilterBar } from './segment-filter-bar';

export type SharedToolsProps = {
  source: string;
  effectiveTermbaseDirection: TermbaseDirection;
  localizedTermsOn: boolean;
  localizedTermsCandidatesOn: boolean;
  lookupPersisted: QuickTermLookupPersisted;
  onLookupPersistedChange: Dispatch<SetStateAction<QuickTermLookupPersisted>>;
  lookupRequestManager: QuickTermLookupRequestManager;
  onSeedLocalizedTermbase: (item: { sourceLang: 'zh' | 'en'; query: string }) => void;
  knowledgeOn: boolean;
  knowledgePersisted: KnowledgeLookupPersisted;
  onKnowledgePersistedChange: Dispatch<SetStateAction<KnowledgeLookupPersisted>>;
  knowledgeRequestManager: KnowledgeLookupRequestManager;
  onInsertTerm: (text: string) => void;
  onMoveQueryToSource: (text: string) => void;
  termbaseEntries: TermbaseEntry[];
  onTermbaseEntriesChange: Dispatch<SetStateAction<TermbaseEntry[]>>;
  termbaseOpen: boolean;
  onTermbaseOpenChange: Dispatch<SetStateAction<boolean>>;
  termbaseDraftSeed: TermbaseDraftSeed | null;
  termbaseFeedback: TermbaseExternalFeedback | null;
  myTermsPersisted: MyTermsPersisted;
  onMyTermsPersistedChange: Dispatch<SetStateAction<MyTermsPersisted>>;
  knownOfficialTerms: OfficialTermIndex;
  activeTmSegment: TmActiveSegment;
  tmAlignmentStatus: TmSegmentAlignmentStatus;
  currentTermsDbRevision: string | null;
  currentGameVersion: string | null;
  getDisplayTmBasis: () => { currentTermsDbRevision: string | null; currentGameVersion: string | null };
  getConfirmTmBasis: () => { currentTermsDbRevision: string | null; currentGameVersion: string | null };
  tmDictionaryStatus: TmDictionaryStatusView;
  selfHosted: boolean;
  tmStorageState: 'idle' | 'loading' | 'ready' | 'error';
  onRetryLoadTm?: () => void;
  tmPersistence?: TmPersistenceAdapter;
  tmEntries: TmEntry[];
  onTmEntriesChange: Dispatch<SetStateAction<TmEntry[]>>;
  onApplyMemorySuggestion: (text: string) => ApplySuggestionOutcome | boolean | void;
  onSelectTmSegment: (index: number) => void;
  tmOpen: boolean;
  onTmOpenChange: Dispatch<SetStateAction<boolean>>;
  concordanceOpen: boolean;
  onConcordanceOpenChange: Dispatch<SetStateAction<boolean>>;
  concordanceSeed: ConcordanceSeed | null;
  concordancePersisted: ConcordancePersisted;
  onConcordancePersistedChange: Dispatch<SetStateAction<ConcordancePersisted>>;
  concordanceRequestManager: ConcordanceRequestManager;
  onInsertConcordanceTarget: (text: string) => void;
  documentEpoch: number;
  getDocumentEpoch: () => number;
  getSnapshotStamp: () => SegmentRowSnapshotStamp;
  getTermPromoteContext: (direction: TmDirection, sourceText: string) => {
    beforeTarget: string | null;
    promptReferences: readonly TmLexicalTermReference[];
  };
  onConfirmedTmBaseline: (direction: TmDirection, sourceText: string, targetText: string, expectedEpoch?: number) => void;
  onConfirmedTmSegment: (info: {
    segmentIndex: number;
    sourceText: string;
    targetText: string;
    entries: readonly TmEntry[];
    expectedStamp: SegmentRowSnapshotStamp;
  }) => void;
  autoPropagateOnConfirm: boolean;
  onAutoPropagateOnConfirmChange: (enabled: boolean) => void;
  onPromoteTerm: (candidate: {
    source: string;
    target: string;
    direction: TmDirection;
    kind: TermbaseKind;
    replaceSameSource?: boolean;
  }) => PromoteResult;
};

function LookupPanel({ quick, embedded, tools }: { quick: boolean; embedded?: boolean; tools: SharedToolsProps }) {
  return <QuickTermLookup
    quick={quick}
    embedded={embedded}
    localizedTermsOn={tools.localizedTermsOn}
    localizedTermsCandidatesOn={tools.localizedTermsCandidatesOn}
    persisted={tools.lookupPersisted}
    onPersistedChange={tools.onLookupPersistedChange}
    requestManager={tools.lookupRequestManager}
    onInsert={tools.onInsertTerm}
    onUseQuery={tools.onMoveQueryToSource}
    onSeedTermbase={tools.onSeedLocalizedTermbase}
  />;
}

function KnowledgePanel({ quick, embedded, tools }: { quick: boolean; embedded?: boolean; tools: SharedToolsProps }) {
  return <KnowledgeLookup
    enabled={tools.knowledgeOn}
    quick={quick}
    embedded={embedded}
    persisted={tools.knowledgePersisted}
    onPersistedChange={tools.onKnowledgePersistedChange}
    requestManager={tools.knowledgeRequestManager}
  />;
}

function TermsPanel({ tools }: { tools: SharedToolsProps }) {
  return <MyTerms
    source={tools.source}
    direction={tools.effectiveTermbaseDirection}
    entries={tools.termbaseEntries}
    setEntries={tools.onTermbaseEntriesChange}
    open={tools.termbaseOpen}
    onOpenChange={tools.onTermbaseOpenChange}
    draftSeed={tools.termbaseDraftSeed}
    externalFeedback={tools.termbaseFeedback}
    persisted={tools.myTermsPersisted}
    onPersistedChange={tools.onMyTermsPersistedChange}
    knownOfficialTerms={tools.knownOfficialTerms}
  />;
}

function MemoryPanel({ tools }: { tools: SharedToolsProps }) {
  return <MyMemory
    sourceText={tools.activeTmSegment.sourceText}
    targetText={tools.activeTmSegment.targetText}
    prevSource={tools.activeTmSegment.prevSource}
    nextSource={tools.activeTmSegment.nextSource}
    segmentIndex={tools.activeTmSegment.index}
    segmentTotal={tools.activeTmSegment.total}
    alignmentStatus={tools.tmAlignmentStatus}
    direction={tools.effectiveTermbaseDirection}
    currentTermsDbRevision={tools.currentTermsDbRevision}
    currentGameVersion={tools.currentGameVersion}
    getDisplayBasis={tools.getDisplayTmBasis}
    getConfirmBasis={tools.getConfirmTmBasis}
    dictionaryStatus={tools.tmDictionaryStatus}
    storageMode={tools.selfHosted ? 'selfhost_sqlite' : 'public_memory'}
    storageState={tools.tmStorageState}
    onRetryLoad={tools.onRetryLoadTm}
    persistence={tools.tmPersistence}
    entries={tools.tmEntries}
    setEntries={tools.onTmEntriesChange}
    onApplySuggestion={tools.onApplyMemorySuggestion}
    onSelectSegment={tools.onSelectTmSegment}
    open={tools.tmOpen}
    onOpenChange={tools.onTmOpenChange}
    termbaseEntries={tools.termbaseEntries}
    documentEpoch={tools.documentEpoch}
    getDocumentEpoch={tools.getDocumentEpoch}
    getSnapshotStamp={tools.getSnapshotStamp}
    getTermPromoteContext={tools.getTermPromoteContext}
    onConfirmedBaseline={tools.onConfirmedTmBaseline}
    onConfirmedSegment={tools.onConfirmedTmSegment}
    autoPropagateOnConfirm={tools.autoPropagateOnConfirm}
    onAutoPropagateOnConfirmChange={tools.onAutoPropagateOnConfirmChange}
    onPromoteTerm={tools.onPromoteTerm}
  />;
}

function ConcordanceSection({ embedded, tools }: { embedded?: boolean; tools: SharedToolsProps }) {
  return <ConcordancePanel
    entries={tools.tmEntries}
    preferredDirection={tools.effectiveTermbaseDirection}
    knowledgeOn={tools.knowledgeOn}
    embedded={embedded}
    open={tools.concordanceOpen}
    onOpenChange={tools.onConcordanceOpenChange}
    seed={tools.concordanceSeed}
    persisted={tools.concordancePersisted}
    onPersistedChange={tools.onConcordancePersistedChange}
    requestManager={tools.concordanceRequestManager}
    onInsertTarget={tools.onInsertConcordanceTarget}
  />;
}

export function WorkspaceQuickSide({ tools }: { tools: SharedToolsProps }) {
  return <div className="workspace-side">
    <LookupPanel quick tools={tools} />
    <KnowledgePanel quick tools={tools} />
    <TermsPanel tools={tools} />
    <ConcordanceSection tools={tools} />
    <MemoryPanel tools={tools} />
  </div>;
}

type InspectorProps = {
  lang: UiLanguage;
  doc: WorkbenchController;
  snapshot: WorkbenchSnapshot;
  pool: PoolView;
  inspectorTab: 'review' | 'terms' | 'memory';
  onSelectTab: (tab: 'review' | 'terms' | 'memory') => void;
  reviewBadgeCount: number;
  reconciled: { status: string; reason: string; code?: string; resolution: unknown }[];
  readyCount: number;
  structureOn: boolean;
  semanticOn: boolean;
  longDocLedgerOn: boolean;
  layer1Summary: ReturnType<typeof structureSummary>;
  subtitleQaPreset: SrtQaPreset;
  onSubtitleQaPresetChange: (preset: SrtQaPreset) => void;
  consistencyScan: ConsistencyScanResult;
  consistencyScanError?: boolean;
  layer2: { listed: number; pending: number; high: number; medium: number; low: number; covered: number };
  termTotal: number;
  ambiguousTotal: number;
  styleOn: boolean;
  onStyleChange: (on: boolean) => void;
  onJumpTo: (side: 'source' | 'target', span: Span) => void;
  termTrack: (longTerms: ReactNode) => ReactNode;
  onPromoteToTermbase: (item: { source: string; target: string; direction?: TermbaseDirection }) => void;
  onActiveSemanticChange: (id: string | null) => void;
  segmentStatusRows: readonly SegmentStatusRow[];
  segmentRowStamp: SegmentRowSnapshotStamp;
  segmentRowsStale: boolean;
  tmBatchBusy: boolean;
  onConfirmSegment: (
    row: SegmentStatusRow,
    stamp: SegmentRowSnapshotStamp,
  ) => Promise<{ ok: true; status: 'added' | 'updated' } | { ok: false; error: string }>;
  onBatchConfirmSegments: (
    rows: readonly SegmentStatusRow[],
    stamp: SegmentRowSnapshotStamp,
  ) => Promise<{
    confirmedCount: number;
    stoppedError: 'list_full' | 'list_too_large' | 'storage_error' | 'stale_snapshot' | null;
  }>;
  tools: SharedToolsProps;
};

export function WorkspaceInspector({
  lang,
  doc,
  snapshot,
  pool,
  inspectorTab,
  onSelectTab,
  reviewBadgeCount,
  reconciled,
  readyCount,
  structureOn,
  semanticOn,
  longDocLedgerOn,
  layer1Summary,
  subtitleQaPreset,
  onSubtitleQaPresetChange,
  consistencyScan,
  consistencyScanError = false,
  layer2,
  termTotal,
  ambiguousTotal,
  styleOn,
  onStyleChange,
  onJumpTo,
  termTrack,
  onPromoteToTermbase,
  onActiveSemanticChange,
  segmentStatusRows,
  segmentRowStamp,
  segmentRowsStale,
  tmBatchBusy,
  onConfirmSegment,
  onBatchConfirmSegments,
  tools,
}: InspectorProps) {
  const m = msg(lang);
  const w = m.workspace;
  const sm = semanticMsg(lang);
  const { choices, semantic, phase, structuredFormat, subtitleQa } = snapshot;
  const isSrt = structuredFormat?.kind === 'srt';
  const subtitleQaSameDoc = isSrt && subtitleQa.structuredFormat === structuredFormat && subtitleQa.documentEpoch === snapshot.documentEpoch;
  const subtitleQaCount = subtitleQaSameDoc && subtitleQa.data ? subtitleQa.data.findings.length : 0;
  const subtitleQaError = subtitleQaSameDoc && subtitleQa.phase === 'error';
  const reviewActive = inspectorTab === 'review';
  const reasonText = (item: { reason: string; code?: string }) =>
    ((m.choiceReasons as Record<string, string>)[item.code ?? ''] ?? item.reason);
  const scrollTo = (selector: string) => document.querySelector(selector)?.scrollIntoView({ block: 'start' });

  return <aside className="manuscript-review-pane workspace-inspector" aria-label={w.inspectorAria}>
    <div className="inspector-tabs" role="tablist" aria-label={w.inspectorAria} data-testid="inspector-tabs">
      <button
        type="button"
        role="tab"
        id="inspector-tab-review"
        aria-selected={inspectorTab === 'review'}
        aria-controls="inspector-panel-review"
        data-inspector-tab="review"
        onClick={() => onSelectTab('review')}
      >
        <span>{w.inspectorReview}</span>
        {reviewBadgeCount > 0 && <span className="inspector-badge">{reviewBadgeCount}</span>}
      </button>
      <button
        type="button"
        role="tab"
        id="inspector-tab-terms"
        aria-selected={inspectorTab === 'terms'}
        aria-controls="inspector-panel-terms"
        data-inspector-tab="terms"
        onClick={() => onSelectTab('terms')}
      >
        <span>{w.inspectorTerms}</span>
        {(tools.termbaseEntries.length + snapshot.entityProfiles.length) > 0 && (
          <span className="inspector-badge">{tools.termbaseEntries.length + snapshot.entityProfiles.length}</span>
        )}
      </button>
      <button
        type="button"
        role="tab"
        id="inspector-tab-memory"
        aria-selected={inspectorTab === 'memory'}
        aria-controls="inspector-panel-memory"
        data-inspector-tab="memory"
        onClick={() => onSelectTab('memory')}
      >
        <span>{w.inspectorMemory}</span>
        {tools.tmEntries.length > 0 && <span className="inspector-badge">{tools.tmEntries.length}</span>}
      </button>
    </div>
    <div
      id="inspector-panel-review"
      role="tabpanel"
      aria-labelledby="inspector-tab-review"
      className="inspector-panel"
      hidden={inspectorTab !== 'review'}
    >
      {segmentStatusRows.length > 1 && (
        <SegmentFilterBar
          lang={lang}
          rows={segmentStatusRows}
          snapshotStamp={segmentRowStamp}
          stale={segmentRowsStale}
          activeSegmentIndex={tools.activeTmSegment.index}
          resetSignal={snapshot.resetSignal}
          autoPropagateOnConfirm={tools.autoPropagateOnConfirm}
          onAutoPropagateOnConfirmChange={tools.onAutoPropagateOnConfirmChange}
          tmBusy={tmBatchBusy}
          tmStorageUnavailable={tools.selfHosted && tools.tmStorageState !== 'ready'}
          onJumpTo={onJumpTo}
          onSelectSegment={tools.onSelectTmSegment}
          onConfirmSegment={onConfirmSegment}
          onBatchConfirm={onBatchConfirmSegments}
        />
      )}
      {choices.length > 0 && <div className="choice-records"><h3>{fill(m.review.choiceHeader, { ready: readyCount, pending: choices.length - readyCount })}</h3>
        {choices.map((choice, i) => {
          const canConfirm = reconciled[i].status === 'pending' && reconciled[i].code !== 'duplicate_position' && doc.canConfirmChoice(i);
          return <div className="choice-record" key={i}><p>{choice.candidate ? fill(m.review.choicePair, { span: choice.source_span.text, zh: choice.candidate.zh, en: choice.candidate.en }) : fill(m.review.choiceNotTerm, { span: choice.source_span.text })} — {reconciled[i].status === 'applicable' ? m.review.choiceApplicable : m.review.choicePending}</p><p>{reasonText(reconciled[i])}</p><div className="finding-actions">{canConfirm && <button type="button" className="text-button" disabled={phase === 'loading'} onClick={() => doc.confirmChoice(i)}>{m.review.choiceConfirm}</button>}<button type="button" className="text-button" onClick={() => doc.removeChoice(i)}>{m.review.choiceRemove}</button></div></div>;
        })}
      </div>}
      {(semanticOn || structureOn || consistencyScan.issues.length > 0 || isSrt) && <div className="issue-overview layer-overview" role="group" aria-label={sm.overviewAria}>
        {isSrt && <button type="button" className="secondary-button" data-layer="subtitle-qa" onClick={() => scrollTo('#subtitle-qa-title')}>
          {subtitleQaError
            ? m.subtitleQa.overviewError
            : subtitleQaCount > 0
              ? fill(m.subtitleQa.overviewCount, { n: subtitleQaCount })
              : m.subtitleQa.overviewOk}
        </button>}
        {structureOn && <button type="button" className="secondary-button" data-layer="1" onClick={() => scrollTo('#layer1-title')}>
          {layer1Summary.checked ? fill(sm.layers.ovL1, { n: layer1Summary.findings + layer1Summary.omitted }) : sm.layers.ovL1None}</button>}
        {consistencyScan.issues.length > 0 && <button type="button" className="secondary-button" data-layer="consistency" onClick={() => scrollTo('#consistency-lqa-title')}>
          {fill(m.consistency.overviewButton, { n: consistencyScan.issues.length })}</button>}
        <button type="button" className="secondary-button" onClick={() => scrollTo('#term-track-title')}>{fill(sm.overviewTerms, { n: termTotal })}</button>
        {ambiguousTotal > 0 && <button type="button" className="secondary-button" data-ambiguous={ambiguousTotal} onClick={() => scrollTo('details.ambiguous-mentions')}>{fill(sm.layers.ovAmbiguous, { n: ambiguousTotal })}</button>}
        {semanticOn && <button type="button" className="secondary-button" data-layer="2" onClick={() => scrollTo('#semantic-title')}>{layer2.listed + layer2.covered || semantic.results.length ? fill(sm.overviewSemantic, { n: layer2.listed, pending: layer2.pending }) : sm.overviewSemanticNone}</button>}
        {semanticOn && layer2.high + layer2.medium > 0 && <span className="overview-note" data-buckets={`${layer2.high}:${layer2.medium}`}>{fill(sm.layers.ovBuckets, { high: layer2.high, medium: layer2.medium })}</span>}
        {semanticOn && layer2.low > 0 && <span className="overview-note" data-low={layer2.low}>{fill(sm.layers.ovLow, { n: layer2.low })}</span>}
        {semanticOn && layer2.covered > 0 && <span className="overview-note" data-covered={layer2.covered}>{fill(sm.layers.ovCovered, { n: layer2.covered })}</span>}
        <button type="button" className="secondary-button" data-layer="3" data-on={styleOn ? 'true' : 'false'} onClick={() => scrollTo('#layer3-title')}>{styleOn ? sm.layers.ovL3On : sm.layers.ovL3Off}</button>
      </div>}
      <SubtitleQaLayer
        snapshot={snapshot}
        lang={lang}
        preset={subtitleQaPreset}
        onPresetChange={onSubtitleQaPresetChange}
        locate={onJumpTo}
        segmentStatusRows={segmentStatusRows}
      />
      <StructureLayer doc={doc} snapshot={snapshot} lang={lang} locate={onJumpTo} active={reviewActive} />
      <ConsistencyLqaLayer
        doc={doc}
        snapshot={snapshot}
        lang={lang}
        locate={onJumpTo}
        scan={consistencyScan}
        scanError={consistencyScanError}
        officialTerms={tools.knownOfficialTerms}
        active={reviewActive}
      />
      <TargetedReviewLayer doc={doc} snapshot={snapshot} lang={lang} pool={pool} locate={onJumpTo} active={reviewActive} />
      <SemanticWorkbench
        doc={doc}
        snapshot={snapshot}
        lang={lang}
        pool={pool}
        locate={onJumpTo}
        termTrack={termTrack}
        termbaseEntries={tools.termbaseEntries}
        onPromoteToTermbase={onPromoteToTermbase}
        onActiveSemanticChange={onActiveSemanticChange}
        active={reviewActive}
      />
      <StyleLayer lang={lang} on={styleOn} setOn={onStyleChange} />
    </div>
    <div
      id="inspector-panel-terms"
      role="tabpanel"
      aria-labelledby="inspector-tab-terms"
      className="inspector-panel inspector-stack"
      hidden={inspectorTab !== 'terms'}
    >
      <LookupPanel quick={false} embedded tools={tools} />
      <KnowledgePanel quick={false} embedded tools={tools} />
      <TermsPanel tools={tools} />
      <EntityProfilesCard
        lang={lang}
        profiles={snapshot.entityProfiles}
        longDocLedgerOn={longDocLedgerOn}
        capabilitiesLoaded={snapshot.capabilities !== null}
        resetSignal={snapshot.resetSignal}
        onUpsert={(input, editingIndex) => doc.upsertEntityProfile(input, editingIndex)}
        onRemove={index => doc.removeEntityProfile(index)}
        onClear={() => doc.clearEntityProfiles()}
      />
    </div>
    <div
      id="inspector-panel-memory"
      role="tabpanel"
      aria-labelledby="inspector-tab-memory"
      className="inspector-panel inspector-stack"
      hidden={inspectorTab !== 'memory'}
    >
      <ConcordanceSection embedded tools={tools} />
      <MemoryPanel tools={tools} />
    </div>
  </aside>;
}
