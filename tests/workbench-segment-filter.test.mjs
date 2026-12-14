import assert from 'node:assert/strict';
import test from 'node:test';

import { scanConsistencyLqa } from '../lib/consistency-lqa.ts';
import { segmentInputs } from '../lib/long-review.ts';
import { freshSemantic } from '../lib/semantic-state.js';
import { parseStructuredFile } from '../lib/structured-formats.ts';
import { structureViews } from '../lib/structure-layer.ts';
import {
  MAX_TM_BYTES,
  MAX_TM_ENTRIES,
  TM_FORMAT,
  TM_ORIGIN_HUMAN,
  TM_SCHEMA_VERSION,
  confirmTranslationMemoryEntry,
  parseTranslationMemoryText,
  serializeTranslationMemory,
  tmNow,
} from '../lib/translation-memory.ts';
import { createWorkbenchController } from '../lib/workbench-controller.ts';
import { scalarOffset, segmentIndex } from '../lib/workbench-model.ts';
import {
  applyAutoPropagateToDraft,
  batchConfirmSegmentsToTm,
  buildSegmentStatusRows,
  countSegmentStatuses,
  filterSegmentRows,
  isSegmentRowSnapshotCurrent,
  selectBatchConfirmEligible,
} from '../lib/workbench-segment-filter.ts';

function makeDraft(source, target, direction = 'en', alignments = null) {
  return { source, target, direction, alignments };
}

function makeTmEntry(sourceText, targetText, overrides = {}) {
  const res = confirmTranslationMemoryEntry([], {
    sourceText,
    targetText,
    direction: overrides.direction ?? 'en',
    origin: TM_ORIGIN_HUMAN,
    prevSource: overrides.prevSource ?? null,
    nextSource: overrides.nextSource ?? null,
    termsDbRevision: overrides.termsDbRevision ?? null,
    gameVersion: overrides.gameVersion ?? null,
  }, new Date('2026-12-14T00:00:00Z'));
  assert.equal(res.status, 'added');
  return res.entry;
}

function loadDraft(doc, draft) {
  doc.replaceWithWorkfile({ draft, choices: [], reports: [], semantic: freshSemantic(draft), importedBody: null });
}

test('classifies all 5 segment statuses, computes exact counts, and combines status + case-insensitive search', () => {
  const s0 = '领取奖励';
  const s1 = '获得 3 个声骸';
  const s2 = '今汐与椿出发';
  const s3 = '秧秧：准备战斗。';
  const s4 = '秧秧：立刻前往。';
  const s5 = '活动时间说明';

  const t0 = 'Claim Rewards';
  const t1 = 'Obtain Echoes'; // missing number 3 -> L1 alert
  const t2 = 'Jinhsi and Camellya depart'; // confirmed conflict on 今汐 in latestReport
  const t3 = 'Yangyang: Prepare for battle.'; // consistency speaker variant 1
  const t4 = 'Yanyang: Head out now.'; // consistency speaker variant 2
  // s5 is untranslated via explicit alignment target: null

  const source = [s0, s1, s2, s3, s4, s5].join('\n\n');
  const target = [t0, t1, t2, t3, t4].join('\n\n');
  const sParas = [s0, s1, s2, s3, s4, s5];
  const tParas = [t0, t1, t2, t3, t4];

  let sCursor = 0;
  let tCursor = 0;
  const alignments = sParas.map((text, idx) => {
    const sStart = sCursor;
    const sEnd = sStart + Array.from(text).length;
    sCursor = sEnd + 2;
    if (idx === 5) {
      return { source: { start: scalarOffset(sStart), end: scalarOffset(sEnd), text }, target: null };
    }
    const tText = tParas[idx];
    const tStart = tCursor;
    const tEnd = tStart + Array.from(tText).length;
    tCursor = tEnd + 2;
    return {
      source: { start: scalarOffset(sStart), end: scalarOffset(sEnd), text },
      target: { start: scalarOffset(tStart), end: scalarOffset(tEnd), text: tText },
    };
  });

  const draft = makeDraft(source, target, 'en', alignments);

  const baseViews = structureViews(draft, { phase: 'done', results: {}, skipped: 0, checks: ['numbers'], error: null });
  const layer1 = baseViews.map((v, idx) => (idx === 1 ? {
    ...v,
    result: {
      findings: [{
        rule_id: 'number_missing',
        source_span: { start: scalarOffset(v.sourceStart + 3), end: scalarOffset(v.sourceStart + 4), text: '3' },
        target_span: null,
      }],
      omitted: 0,
      layout: { source_paragraphs: 1, target_paragraphs: 1, source_lines: 1, target_lines: 1 },
    },
  } : v));

  const s2Start = alignments[2].source.start;
  const latestReport = {
    source,
    target,
    direction: 'en',
    alignments,
    trusted: true,
    resolutions: null,
    report: {
      request_id: 'req-1',
      source_revision: 'a'.repeat(64),
      target_revision: 'b'.repeat(64),
      rule_version: 'review-v2',
      dictionary: { schema_version: '2', source_commit: 'abc', term_count: 10, revision: 'c'.repeat(64) },
      coverage: { evaluated: 2, not_evaluated: 1, rules: ['review.term_pair'] },
      findings: [
        {
          id: '0:4:领取奖励',
          rule_id: 'review.term_pair',
          verdict: 'verified_constraint',
          source_span: { start: scalarOffset(0), end: scalarOffset(4), text: '领取奖励' },
          target_span: null,
          candidates: [],
          candidates_truncated: false,
        },
        {
          id: `${s2Start}:${s2Start + 2}:今汐`,
          rule_id: 'review.term_pair',
          verdict: 'confirmed_conflict',
          source_span: { start: scalarOffset(s2Start), end: scalarOffset(s2Start + 2), text: '今汐' },
          target_span: null,
          candidates: [],
          candidates_truncated: false,
        },
        {
          id: `${s2Start + 3}:${s2Start + 4}:椿`,
          rule_id: 'review.term_pair',
          verdict: 'not_evaluated',
          reason: 'ambiguous_mention',
          source_span: { start: scalarOffset(s2Start + 3), end: scalarOffset(s2Start + 4), text: '椿' },
          target_span: null,
          candidates: [],
          candidates_truncated: false,
        },
      ],
      truncated: false,
    },
  };

  const consistencyScan = scanConsistencyLqa(draft);
  assert.equal(consistencyScan.inconsistencies.length, 1);

  const pairViews = [{
    pair: {
      index: segmentIndex(3),
      status: 'ready',
      hard_cut: false,
      source: {
        start: alignments[3].source.start,
        end: alignments[3].source.end,
        core_start: alignments[3].source.start,
        core_end: alignments[3].source.end,
      },
      target: {
        start: alignments[3].target.start,
        end: alignments[3].target.end,
        core_start: alignments[3].target.start,
        core_end: alignments[3].target.end,
      },
    },
    sCore: s3,
    tCore: t3,
    key: 'k3',
    itemKey: 'k3#0',
    termKey: 't3',
    result: null,
    edited: true,
    record: null,
  }];

  const tmEntries = [makeTmEntry(s0, t0)];

  const rows = buildSegmentStatusRows({
    draft,
    layer1,
    consistencyScan,
    latestReport,
    pairViews,
    tmEntries,
  });

  assert.equal(rows.length, 6);
  assert.deepEqual(countSegmentStatuses(rows), {
    all: 6,
    untranslated: 1,
    issues: 4,
    dirty: 1,
    confirmed: 1,
  });

  assert.equal(rows[0].tmConfirmed, true);
  assert.equal(rows[0].hasIssue, false);
  assert.equal(rows[1].hasL1Issue, true);
  assert.equal(rows[2].hasTermIssue, true);
  assert.equal(rows[2].termCount, 1);
  assert.equal(rows[3].hasConsistencyIssue, true);
  assert.equal(rows[3].dirty, true);
  assert.equal(rows[4].hasConsistencyIssue, true);
  assert.equal(rows[5].untranslated, true);

  assert.deepEqual(filterSegmentRows(rows, 'all', 'CAMELLYA').map(r => r.index), [2]);
  assert.deepEqual(filterSegmentRows(rows, 'issues', 'yanyang').map(r => r.index), [4]);
  assert.deepEqual(filterSegmentRows(rows, 'untranslated', '活动').map(r => r.index), [5]);
  assert.deepEqual(filterSegmentRows(rows, 'confirmed', 'claim').map(r => r.index), [0]);
  assert.deepEqual(filterSegmentRows(rows, 'dirty', 'prepare').map(r => r.index), [3]);
  assert.deepEqual(filterSegmentRows(rows, 'confirmed', 'prepare'), []);
});

test('short-mode report drift preserves term alerts on unchanged segments and excludes drifted segments from batch confirm', () => {
  const source = '今汐准备出发。\n\n前往下一处营地。';
  const reviewedTarget = 'WrongName prepares to leave.\n\nHead to the next camp.';
  const editedTarget = 'WrongName prepares to leave.\n\nProceed to the next camp.';

  const latestReport = {
    source,
    target: reviewedTarget,
    direction: 'en',
    alignments: null,
    trusted: true,
    resolutions: null,
    report: {
      request_id: 'req-short-drift',
      source_revision: 'a'.repeat(64),
      target_revision: 'b'.repeat(64),
      rule_version: 'review-v2',
      dictionary: { schema_version: '2', source_commit: 'abc', term_count: 10, revision: 'c'.repeat(64) },
      coverage: { evaluated: 1, not_evaluated: 0, rules: ['review.term_pair'] },
      findings: [
        {
          id: '0:2:今汐',
          rule_id: 'review.term_pair',
          verdict: 'confirmed_conflict',
          source_span: { start: scalarOffset(0), end: scalarOffset(2), text: '今汐' },
          target_span: null,
          candidates: [],
          candidates_truncated: false,
        },
      ],
      truncated: false,
    },
  };

  // Editing only segment 1 leaves segment 0 unchanged: segment 0 MUST retain its term conflict alert
  // and remain ineligible for batch confirm; segment 1 becomes dirty and also ineligible until re-checked.
  const rowsAfterEdit = buildSegmentStatusRows({
    draft: makeDraft(source, editedTarget, 'en'),
    latestReport,
  });
  assert.equal(rowsAfterEdit[0].hasTermIssue, true);
  assert.equal(rowsAfterEdit[0].termCount, 1);
  assert.equal(rowsAfterEdit[0].dirty, false);
  assert.equal(rowsAfterEdit[0].eligibleForBatchConfirm, false);
  assert.equal(rowsAfterEdit[1].hasTermIssue, false);
  assert.equal(rowsAfterEdit[1].dirty, true);
  assert.equal(rowsAfterEdit[1].eligibleForBatchConfirm, false);
  assert.deepEqual(selectBatchConfirmEligible(rowsAfterEdit), []);

  // Paragraph count drift (2 -> 3): findings cannot be reliably mapped -> all segments marked dirty & excluded.
  const driftedRows = buildSegmentStatusRows({
    draft: makeDraft(
      '今汐准备出发。\n\n前往下一处营地。\n\n第三段。',
      'WrongName prepares to leave.\n\nProceed to the next camp.\n\nThird paragraph.',
      'en',
    ),
    latestReport,
  });
  assert.equal(driftedRows.every(row => row.dirty && !row.eligibleForBatchConfirm), true);
  assert.deepEqual(selectBatchConfirmEligible(driftedRows), []);
});

test('batch confirm enforces TM cap and deduplicates identical-context candidates for self-hosted /api/tm merge', () => {
  const draft = makeDraft(
    ['第一段', '第二段', '第三段', '第四段'].join('\n\n'),
    ['First paragraph', 'Second paragraph', 'Third paragraph', 'Fourth paragraph'].join('\n\n'),
    'en',
  );
  const baseViews = structureViews(draft, { phase: 'done', results: {}, skipped: 0, checks: ['numbers'], error: null });
  const seg1Start = Array.from('第一段\n\n').length;
  const layer1 = baseViews.map((v, idx) => (idx === 0 ? {
    ...v,
    result: {
      findings: [{
        rule_id: 'number_missing',
        source_span: { start: scalarOffset(seg1Start), end: scalarOffset(seg1Start + 3), text: '第二段' },
        target_span: null,
      }],
      omitted: 0,
      layout: { source_paragraphs: 4, target_paragraphs: 4, source_lines: 4, target_lines: 4 },
    },
  } : v));
  const tmEntries = [makeTmEntry('第一段', 'First paragraph')];

  const rows = buildSegmentStatusRows({ draft, layer1, tmEntries });
  const eligible = selectBatchConfirmEligible(rows);
  assert.deepEqual(eligible.map(r => r.index), [2, 3]);

  const result = batchConfirmSegmentsToTm(tmEntries, eligible, {
    direction: 'en',
    termsDbRevision: 'rev-1234',
    gameVersion: '2.4',
    now: new Date('2026-12-14T12:00:00Z'),
  });
  assert.equal(result.stoppedError, null);
  assert.equal(result.added, 2);
  assert.deepEqual(result.confirmedIndices, [2, 3]);
  assert.equal(result.entries.length, 3);
  assert.equal(result.entries[1].origin, TM_ORIGIN_HUMAN);
  assert.equal(result.entries[1].terms_db_revision, 'rev-1234');
  assert.equal(result.entries[1].game_version, '2.4');

  const rowsAfter = buildSegmentStatusRows({ draft, layer1, tmEntries: result.entries });
  assert.equal(countSegmentStatuses(rowsAfter).confirmed, 3);
  assert.deepEqual(selectBatchConfirmEligible(rowsAfter), []);

  // Unaligned multi-paragraph draft refuses batch confirm eligibility.
  const unalignedDraft = makeDraft('段一\n\n段二\n\n段三', 'Para 1\n\nPara 2', 'en');
  assert.deepEqual(selectBatchConfirmEligible(buildSegmentStatusRows({ draft: unalignedDraft })), []);

  // Regression: 9,998 existing TM entries + 2 identical-context duplicate candidates + 2 new candidates.
  // Must deduplicate `batchEntries` in place (zero duplicate candidate error in strict wuwaterm-tm-v1 parser),
  // confirm both duplicates + 1 new entry (hitting 10,000 exact cap), and stop before the 2nd new entry.
  const nearCapEntries = Array.from({ length: MAX_TM_ENTRIES - 2 }, (_, i) => ({
    direction: 'en',
    source_text: `s-${i}`,
    target_text: `t-${i}`,
    prev_source_hash: null,
    next_source_hash: null,
    origin: TM_ORIGIN_HUMAN,
    terms_db_revision: null,
    game_version: null,
    note: '',
    use_count: 1,
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
  }));
  const duplicateContextDraft = makeDraft(
    ['前文', '重复词', '后文', '前文', '重复词', '后文', '新增甲', '新增乙'].join('\n\n'),
    ['Prev', 'Dup Term', 'Next', 'Prev', 'Dup Term', 'Next', 'New A', 'New B'].join('\n\n'),
    'en',
  );
  const dupRows = buildSegmentStatusRows({ draft: duplicateContextDraft });
  const batchSubset = [dupRows[1], dupRows[4], dupRows[6], dupRows[7]];
  const capNow = new Date('2026-12-14T12:00:00Z');
  const capOutcome = batchConfirmSegmentsToTm(nearCapEntries, batchSubset, {
    direction: 'en',
    now: capNow,
  });

  assert.equal(capOutcome.stoppedError, 'list_full');
  assert.equal(capOutcome.entries.length, MAX_TM_ENTRIES);
  assert.deepEqual(capOutcome.confirmedIndices, [1, 4, 6]);
  // Two unique identities in batchEntries (indices 1 & 4 share identical prev/source/next/target and merge with use_count = 2).
  assert.equal(capOutcome.batchEntries.length, 2);
  assert.equal(capOutcome.batchEntries[0].source_text, '重复词');
  assert.equal(capOutcome.batchEntries[0].use_count, 2);
  assert.equal(capOutcome.batchEntries[1].source_text, '新增甲');

  // Strict `parseTranslationMemoryText` (same validator `/api/tm` uses on merge) must accept `batchEntries` cleanly.
  const serializedBatch = serializeTranslationMemory({
    format: TM_FORMAT,
    schema_version: TM_SCHEMA_VERSION,
    exported_at: tmNow(capNow),
    entries: capOutcome.batchEntries,
  });
  const reparsed = parseTranslationMemoryText(serializedBatch);
  assert.equal(reparsed.entries.length, 2);
});

test('batch confirm accepts an exact 8 MiB (8,388,608-byte) TM document and rejects 8,388,609 bytes', () => {
  const fixedNow = new Date('2026-12-14T12:00:00Z');
  const stamp = tmNow(fixedNow);
  const encoder = new TextEncoder();

  // Build existing entries (~8 MiB minus ~1,200 bytes) using 2,000-char source/target entries (~4,375 bytes each).
  const chunkCount = 1917;
  const existing = Array.from({ length: chunkCount }, (_, i) => {
    const tag = String(i).padStart(4, '0');
    return {
      direction: 'en',
      source_text: `S${tag}${'a'.repeat(1995)}`,
      target_text: `T${tag}${'b'.repeat(1995)}`,
      prev_source_hash: null,
      next_source_hash: null,
      origin: TM_ORIGIN_HUMAN,
      terms_db_revision: null,
      game_version: null,
      note: '',
      use_count: 1,
      created_at: stamp,
      updated_at: stamp,
    };
  });

  // Measure the serialized size of existing + a probe candidate, then pad the final candidate's target_text
  // so total canonical serialized UTF-8 byte length is EXACTLY MAX_TM_BYTES (8,388,608).
  const probeRow = buildSegmentStatusRows({
    draft: makeDraft('exact-cap-source', 'x', 'en'),
  })[0];
  const probeMerged = batchConfirmSegmentsToTm(existing, [probeRow], { direction: 'en', now: fixedNow });
  assert.equal(probeMerged.stoppedError, null);
  const probeBytes = encoder.encode(serializeTranslationMemory({
    format: TM_FORMAT,
    schema_version: TM_SCHEMA_VERSION,
    exported_at: stamp,
    entries: probeMerged.entries,
  })).byteLength;

  const deltaNeeded = MAX_TM_BYTES - probeBytes;
  assert.equal(deltaNeeded > 0 && deltaNeeded < 1999, true, `unexpected deltaNeeded=${deltaNeeded}`);

  const exactFitRow = buildSegmentStatusRows({
    draft: makeDraft('exact-cap-source', `x${'z'.repeat(deltaNeeded)}`, 'en'),
  })[0];
  const exactOutcome = batchConfirmSegmentsToTm(existing, [exactFitRow], { direction: 'en', now: fixedNow });
  assert.equal(exactOutcome.stoppedError, null);
  assert.deepEqual(exactOutcome.confirmedIndices, [0]);
  const exactSerialized = serializeTranslationMemory({
    format: TM_FORMAT,
    schema_version: TM_SCHEMA_VERSION,
    exported_at: stamp,
    entries: exactOutcome.entries,
  });
  assert.equal(encoder.encode(exactSerialized).byteLength, MAX_TM_BYTES);

  // Adding 1 single extra byte (8,388,609 bytes total) MUST be rejected with list_too_large.
  const oneByteOverRow = buildSegmentStatusRows({
    draft: makeDraft('exact-cap-source', `x${'z'.repeat(deltaNeeded + 1)}`, 'en'),
  })[0];
  const overOutcome = batchConfirmSegmentsToTm(existing, [oneByteOverRow], { direction: 'en', now: fixedNow });
  assert.equal(overOutcome.stoppedError, 'list_too_large');
  assert.deepEqual(overOutcome.confirmedIndices, []);
  assert.equal(overOutcome.entries.length, existing.length);
});

test('implicit-alignment sequential typing, split, merge, and lines-to-paragraphs protect human translations from auto-propagate', () => {
  // Exact counterexample: typing paragraph by paragraph into an empty target under 3 identical source paragraphs.
  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  doc.replaceWithText('甲\n\n甲\n\n甲');
  doc.editText('target', 'Human', { coalesce: false });
  doc.editText('target', 'Human\n\nChosen', { coalesce: false });
  doc.editText('target', 'Human\n\nChosen\n\nThird', { coalesce: false });

  assert.deepEqual(doc.getSnapshot().manuallyEditedSegments, [0, 1, 2]);
  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '甲',
    targetText: 'Chosen',
  });
  assert.equal(prop.applied, 0);
  assert.equal(prop.skippedEdited, 2);
  assert.equal(doc.getSnapshot().draft.target, 'Human\n\nChosen\n\nThird');

  // Split / merge / lines-to-paragraphs keep manual provenance mapped safely.
  const splitDoc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(splitDoc, makeDraft('甲\n\n甲\n\n甲', 'Alpha Beta\n\nUntouched', 'en'));
  // Edit first target paragraph so it is human-authored, then split it into 2 paragraphs -> both halves stay manual.
  splitDoc.editText('target', 'HumanA HumanB\n\nUntouched', { coalesce: false });
  assert.deepEqual(splitDoc.getSnapshot().manuallyEditedSegments, [0]);
  const splitOk = splitDoc.splitParagraphs([{ side: 'target', offset: scalarOffset(6) }]);
  assert.equal(splitOk, true);
  assert.deepEqual(splitDoc.getSnapshot().manuallyEditedSegments, [0, 1]);

  // Confirming seg 1 ("HumanB") must NOT overwrite seg 0 ("HumanA"), while seg 2 ("Untouched") still propagates.
  const splitProp = splitDoc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '甲',
    targetText: 'HumanB',
  });
  assert.equal(splitProp.applied, 1);
  assert.deepEqual(splitProp.appliedSegments, [2]);
  assert.equal(splitProp.skippedEdited, 1);
  assert.equal(splitDoc.getSnapshot().draft.target.startsWith('HumanA\n\nHumanB\n\nHumanB'), true);

  // Merge keeps manual provenance on merged paragraph while preserving non-manual provenance on untouched paragraphs.
  const mergeDoc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(mergeDoc, makeDraft('甲\n\n甲', 'DraftA\n\nDraftB\n\nUntouched', 'en'));
  mergeDoc.editText('target', 'HumanA\n\nDraftB\n\nUntouched', { coalesce: false });
  assert.deepEqual(mergeDoc.getSnapshot().manuallyEditedSegments, [0]);
  // Merge target paragraphs 0 and 1 ("HumanA\n\nDraftB" -> "HumanA\nDraftB"), leaving paragraph 1 ("Untouched") untouched.
  const gapStart = Array.from('HumanA').length;
  const gapEnd = Array.from('HumanA\n\n').length;
  assert.equal(mergeDoc.mergeParagraphsAt('target', gapStart, gapEnd), true);
  assert.deepEqual(mergeDoc.getSnapshot().manuallyEditedSegments, [0]);
  // Confirming seg 1 ("Untouched") must NOT overwrite merged manual seg 0 ("HumanA\nDraftB").
  const mergeProp = mergeDoc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '甲',
    targetText: 'Untouched',
  });
  assert.equal(mergeProp.applied, 0);
  assert.equal(mergeProp.skippedEdited, 1);
  assert.equal(mergeDoc.getSnapshot().draft.target, 'HumanA DraftB\n\nUntouched');

  // linesToParagraphs keeps manual provenance on split lines.
  const lineDoc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(lineDoc, makeDraft('甲\n\n甲', 'Draft1\nDraft2', 'en'));
  lineDoc.editText('target', 'HumanLine1\nHumanLine2', { coalesce: false });
  assert.equal(lineDoc.convertLinesToParagraphs({ side: 'target' }), true);
  assert.deepEqual(lineDoc.getSnapshot().manuallyEditedSegments, [0, 1]);
  const lineProp = lineDoc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '甲',
    targetText: 'HumanLine2',
  });
  assert.equal(lineProp.applied, 0);
  assert.equal(lineProp.skippedEdited, 1);
  assert.equal(lineDoc.getSnapshot().draft.target, 'HumanLine1\n\nHumanLine2');
});

test('stale deferred snapshot stamp rejects confirmation after edit, alignment change, direction switch, or document replace', () => {
  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(doc, makeDraft('甲\n\n乙', 'A\n\nB', 'en'));
  const stampOf = snap => ({
    documentEpoch: snap.documentEpoch,
    sourceRevision: snap.sourceRevision,
    targetRevision: snap.targetRevision,
    direction: snap.draft.direction,
    alignments: snap.draft.alignments,
  });

  const stamp0 = stampOf(doc.getSnapshot());
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), stamp0), true);

  // Re-aligning segment 0 source ("甲") to segment 1 target ("B") changes `draft.alignments`
  // WITHOUT changing sourceRevision, targetRevision, documentEpoch, or direction -> stamp MUST be rejected.
  const alignedOk = doc.recordAlignment(
    { start: scalarOffset(0), end: scalarOffset(1), text: '甲' },
    { start: scalarOffset(3), end: scalarOffset(4), text: 'B' },
  );
  assert.equal(alignedOk, true);
  assert.equal(doc.getSnapshot().sourceRevision, stamp0.sourceRevision);
  assert.equal(doc.getSnapshot().targetRevision, stamp0.targetRevision);
  assert.equal(doc.getSnapshot().documentEpoch, stamp0.documentEpoch);
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), stamp0), false);

  const stampAligned = stampOf(doc.getSnapshot());
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), stampAligned), true);

  // Target edit invalidates targetRevision.
  doc.editText('target', 'A!\n\nB', { coalesce: false });
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), stampAligned), false);

  const stamp1 = stampOf(doc.getSnapshot());
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), stamp1), true);

  // Direction change invalidates direction.
  doc.setDirection('zh');
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), stamp1), false);

  const stamp2 = stampOf(doc.getSnapshot());
  // Replacing document invalidates documentEpoch.
  doc.replaceWithText('丙\n\n丁');
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), stamp2), false);
});

test('auto-propagate updates untouched duplicates in one atomic undo step and strictly skips manually edited, confirmed, and finished segments', () => {
  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  // Use a long (>2,000 scalar) manuscript so long-mode `toggleSegmentFinished` locks a real segment.
  const fillerSrc = `说明段落：${'鸣潮版本更新内容详情。'.repeat(120)}`;
  const fillerTgt = `Notes: ${'Wuthering Waves patch update details. '.repeat(35).trim()}`;
  const fullSource = [
    '领取奖励', // 0: origin
    fillerSrc, // 1
    '领取奖励', // 2: manually edited
    '领取奖励', // 3: confirmed in TM
    '领取奖励', // 4: untouched -> PROPAGATE
    fillerSrc, // 5
    '领取奖励', // 6: marked finished in long mode -> SKIP
    fillerSrc, // 7
    '领取奖励', // 8: untouched -> PROPAGATE
  ].join('\n\n');
  const fullTarget = [
    'Claim Rewards',
    fillerTgt,
    'Old reward text',
    'Collect Rewards',
    'Old reward text',
    fillerTgt,
    'Finished reward text',
    fillerTgt,
    'Old reward text',
  ].join('\n\n');

  const draft = makeDraft(fullSource, fullTarget, 'en');
  const semantic = freshSemantic(draft);
  const rowsInit = buildSegmentStatusRows({ draft });
  const seg6Start = rowsInit[6].sourceSpan.start;
  const finishedPairIdx = segmentInputs(draft).items.findIndex(
    item => item.range.source_start <= seg6Start && seg6Start < item.range.source_end,
  );
  assert.equal(finishedPairIdx >= 0, true);
  // Give `finishedPairIdx` a real reviewed term result so `doc.toggleSegmentFinished` accepts it.
  semantic.long.records[finishedPairIdx] = {
    ...semantic.long.records[finishedPairIdx],
    result: { truncated: false, evaluated: 0, not_evaluated: 0, findings: [] },
  };
  doc.replaceWithWorkfile({ draft, choices: [], reports: [], semantic, importedBody: null });

  // Manually edit paragraph 2 from "Old reward text" -> "Redeem Bonus".
  const targetParas = fullTarget.split('\n\n');
  targetParas[2] = 'Redeem Bonus';
  doc.editText('target', targetParas.join('\n\n'), { coalesce: false });
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(2), true);
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(4), false);
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(8), false);

  // Mark the long-mode pair containing paragraph 6 ("Finished reward text") as finished.
  assert.equal(doc.toggleSegmentFinished(finishedPairIdx, true), true);

  // Segment 3 already matches an existing confirmed TM entry ("Collect Rewards").
  const tmEntries = [
    makeTmEntry('领取奖励', 'Collect Rewards'),
    makeTmEntry('领取奖励', 'Claim Rewards'),
  ];
  doc.setTmEntries(tmEntries);

  const historyBefore = doc.getSnapshot().history.length;
  const targetBeforePropagate = doc.getSnapshot().draft.target;

  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 0,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
    tmEntries,
  });

  assert.equal(prop.applied, 2);
  assert.deepEqual(prop.appliedSegments, [4, 8]);
  assert.equal(prop.skippedEdited, 1); // seg 2
  assert.equal(prop.skippedConfirmed, 2); // seg 3 (TM confirmed) + seg 6 (finished in long mode)
  assert.equal(prop.skippedSegments.some(s => s.segmentIndex === 6 && s.reason === 'locked_finished'), true);
  assert.notEqual(prop.undoSerial, null);
  assert.equal(doc.getSnapshot().history.length, historyBefore + 1);
  assert.equal(doc.canUndoLast(prop.undoSerial), true);
  assert.equal(doc.getSnapshot().lastAutoPropagate?.applied, 2);

  const afterParas = doc.getSnapshot().draft.target.split('\n\n');
  assert.equal(afterParas[2], 'Redeem Bonus');
  assert.equal(afterParas[3], 'Collect Rewards');
  assert.equal(afterParas[4], 'Claim Rewards');
  assert.equal(afterParas[6], 'Finished reward text'); // finished segment untouched!
  assert.equal(afterParas[8], 'Claim Rewards');

  // Single undo step rolls back ALL propagated segments and clears banner state.
  doc.undo();
  assert.equal(doc.getSnapshot().draft.target, targetBeforePropagate);
  assert.equal(doc.getSnapshot().lastAutoPropagate, null);
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(2), true);

  // Redo restores the propagation cleanly.
  assert.equal(doc.redo(), true);
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[4], 'Claim Rewards');
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[6], 'Finished reward text');
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[8], 'Claim Rewards');

  // Multi-paragraph target is refused so paragraph counts are never corrupted.
  const multiParaRefused = applyAutoPropagateToDraft({
    draft: makeDraft('领取奖励\n\n领取奖励', 'Line 1\n\nLine 2', 'en'),
    sourceSegmentIndex: 0,
    sourceText: '领取奖励',
    targetText: 'Part A\n\nPart B',
  });
  assert.equal(multiParaRefused.applied, 0);
  assert.equal(multiParaRefused.skippedSegments[0]?.reason, 'multi_paragraph_target');
});

test('auto-propagate preserves SRT and CSV structured format round-trip segment counts and indices', () => {
  const srtInput = [
    '1',
    '00:00:01,000 --> 00:00:03,000',
    '确认',
    '',
    '2',
    '00:00:04,000 --> 00:00:06,000',
    '开始任务',
    '',
    '3',
    '00:00:07,000 --> 00:00:09,000',
    '确认',
    '',
    '4',
    '00:00:10,000 --> 00:00:12,000',
    '确认',
    '',
  ].join('\n');

  const imported = parseStructuredFile('dialog.srt', srtInput);
  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  doc.replaceWithStructured({
    envelope: imported.envelope,
    source: imported.source,
    target: imported.target,
    alignments: imported.alignments,
    notice: 'importedStructuredSrt',
  });

  const applied0 = doc.applyMemorySuggestion(0, 'Confirm');
  assert.equal(applied0.applied, true);

  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 0,
    sourceText: '确认',
    targetText: 'Confirm',
  });
  assert.equal(prop.applied, 2);
  assert.deepEqual(prop.appliedSegments, [2, 3]);

  const exported = doc.exportStructured({ bilingual: false });
  assert.ok(exported);
  assert.match(exported.content, /00:00:01,000 --> 00:00:03,000\nConfirm/u);
  assert.match(exported.content, /00:00:04,000 --> 00:00:06,000\n开始任务/u);
  assert.match(exported.content, /00:00:07,000 --> 00:00:09,000\nConfirm/u);
  assert.match(exported.content, /00:00:10,000 --> 00:00:12,000\nConfirm/u);

  doc.undo();
  const exportedAfterUndo = doc.exportStructured({ bilingual: false });
  assert.ok(exportedAfterUndo);
  assert.match(exportedAfterUndo.content, /00:00:01,000 --> 00:00:03,000\nConfirm/u);
  assert.match(exportedAfterUndo.content, /00:00:07,000 --> 00:00:09,000\n确认/u);

  const csvInput = [
    'id,source,target,note',
    '1,领取奖励,Claim Rewards,btn',
    '2,关闭,Close,btn',
    '3,领取奖励,Receive Rewards,btn',
    '4,领取奖励,Receive Rewards,btn',
  ].join('\n');
  const csvImported = parseStructuredFile('ui.csv', csvInput);
  const csvDoc = createWorkbenchController({ disableLocalStructureWorker: true });
  csvDoc.replaceWithStructured({
    envelope: csvImported.envelope,
    source: csvImported.source,
    target: csvImported.target,
    alignments: csvImported.alignments,
    notice: 'importedStructuredCsv',
  });
  const csvProp = csvDoc.autoPropagateConfirmedSegment({
    segmentIndex: 0,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
  });
  assert.equal(csvProp.applied, 2);
  assert.deepEqual(csvProp.appliedSegments, [2, 3]);
  const csvExported = csvDoc.exportStructured({ bilingual: false });
  assert.ok(csvExported);
  assert.deepEqual(csvExported.content.trim().split('\n'), [
    'id,source,target,note',
    '1,领取奖励,Claim Rewards,btn',
    '2,关闭,Close,btn',
    '3,领取奖励,Claim Rewards,btn',
    '4,领取奖励,Claim Rewards,btn',
  ]);
});

test('300-segment manuscript: O(N) filter counts, batch confirm, and safe auto-propagate with single-step undo', () => {
  const N = 300;
  const sourceList = [];
  const targetList = [];
  for (let i = 0; i < N; i += 1) {
    if (i % 10 === 0) {
      sourceList.push('领取奖励');
      targetList.push(i === 0 ? 'Claim Rewards' : 'Receive Rewards');
    } else if (i % 10 === 1) {
      sourceList.push('活动时间');
      targetList.push('Event Duration');
    } else {
      sourceList.push(`版本公告条目 ${i}：详情见游戏内说明。`);
      targetList.push(`Patch note entry ${i}: see in-game notice for details.`);
    }
  }

  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(doc, makeDraft(sourceList.join('\n\n'), targetList.join('\n\n'), 'en'));

  const editedTargetList = [...targetList];
  editedTargetList[20] = 'Collect Event Bonus';
  doc.editText('target', editedTargetList.join('\n\n'), { coalesce: false });
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(20), true);

  const tmEntries = [makeTmEntry('领取奖励', 'Claim Rewards')];
  doc.setTmEntries(tmEntries);

  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 0,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
    tmEntries,
  });

  assert.equal(prop.applied, 28);
  assert.equal(prop.skippedEdited, 1);
  assert.equal(prop.appliedSegments.includes(20), false);
  assert.equal(prop.appliedSegments.includes(10), true);
  assert.equal(prop.appliedSegments.includes(290), true);

  const rows = buildSegmentStatusRows({
    draft: doc.getSnapshot().draft,
    tmEntries,
    manuallyEditedSegments: doc.getSnapshot().manuallyEditedSegments,
  });
  const counts = countSegmentStatuses(rows);
  assert.equal(counts.all, 300);
  assert.equal(counts.untranslated, 0);
  assert.equal(counts.confirmed, 29);

  assert.equal(filterSegmentRows(rows, 'all', 'event duration').length, 30);
  assert.equal(filterSegmentRows(rows, 'all', 'collect event bonus').map(r => r.index)[0], 20);

  const eventRows = filterSegmentRows(rows, 'all', 'event duration');
  const batch = batchConfirmSegmentsToTm(tmEntries, eventRows, { direction: 'en' });
  assert.equal(batch.stoppedError, null);
  assert.equal(batch.confirmedIndices.length, 30);

  const beforeUndoTarget = doc.getSnapshot().draft.target;
  doc.undo();
  assert.notEqual(doc.getSnapshot().draft.target, beforeUndoTarget);
  const rowsAfterUndo = buildSegmentStatusRows({
    draft: doc.getSnapshot().draft,
    tmEntries,
    manuallyEditedSegments: doc.getSnapshot().manuallyEditedSegments,
  });
  assert.equal(countSegmentStatuses(rowsAfterUndo).confirmed, 1);
  assert.equal(rowsAfterUndo[20].targetText, 'Collect Event Bonus');
  assert.equal(rowsAfterUndo[290].targetText, 'Receive Rewards');
});
