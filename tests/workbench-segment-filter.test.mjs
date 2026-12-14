import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { scanConsistencyLqa } from '../lib/consistency-lqa.ts';
import { freshSemantic } from '../lib/semantic-state.js';
import { parseStructuredFile } from '../lib/structured-formats.ts';
import { structureViews } from '../lib/structure-layer.ts';
import {
  MAX_TM_ENTRIES,
  TM_ORIGIN_HUMAN,
  confirmTranslationMemoryEntry,
} from '../lib/translation-memory.ts';
import { createWorkbenchController } from '../lib/workbench-controller.ts';
import { scalarOffset, segmentIndex } from '../lib/workbench-model.ts';
import {
  applyAutoPropagateToDraft,
  batchConfirmSegmentsToTm,
  buildSegmentStatusRows,
  countSegmentStatuses,
  filterSegmentRows,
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

test('lib/workbench-segment-filter.ts has zero React imports and zero third-party package imports', () => {
  const src = readFileSync(fileURLToPath(new URL('../lib/workbench-segment-filter.ts', import.meta.url)), 'utf8');
  assert.equal(/\bfrom\s+['"]react['"]/u.test(src), false);
  const specifiers = [...src.matchAll(/\bfrom\s+['"]([^'"]+)['"]/gu)].map(m => m[1]);
  assert.equal(specifiers.length > 0, true);
  for (const spec of specifiers) {
    assert.equal(spec.startsWith('./'), true, `unexpected external import: ${spec}`);
  }
});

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

  // Layer 1 structure finding on segment 1.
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

  // Short-mode trusted report: 1 confirmed_conflict on seg 2, 1 verified_constraint on seg 0 (NOT an alert),
  // and 1 ambiguous_mention on seg 2 (excluded by judgedReport).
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

  // Mark segment 3 as semantic dirty via pairViews (`edited: true`).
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
    untranslated: 1, // seg 5
    issues: 4, // seg 1 (L1), seg 2 (term), seg 3 & 4 (consistency)
    dirty: 1, // seg 3 (edited semantic pairView)
    confirmed: 1, // seg 0 (TM)
  });

  assert.equal(rows[0].tmConfirmed, true);
  assert.equal(rows[0].hasIssue, false);
  assert.equal(rows[1].hasL1Issue, true);
  assert.equal(rows[2].hasTermIssue, true);
  assert.equal(rows[2].termCount, 1); // ambiguous_mention ignored
  assert.equal(rows[3].hasConsistencyIssue, true);
  assert.equal(rows[3].dirty, true);
  assert.equal(rows[4].hasConsistencyIssue, true);
  assert.equal(rows[5].untranslated, true);

  // Filter + case-insensitive text search across source and target.
  assert.deepEqual(filterSegmentRows(rows, 'all', 'CAMELLYA').map(r => r.index), [2]);
  assert.deepEqual(filterSegmentRows(rows, 'issues', 'yanyang').map(r => r.index), [4]);
  assert.deepEqual(filterSegmentRows(rows, 'untranslated', '活动').map(r => r.index), [5]);
  assert.deepEqual(filterSegmentRows(rows, 'confirmed', 'claim').map(r => r.index), [0]);
  assert.deepEqual(filterSegmentRows(rows, 'dirty', 'prepare').map(r => r.index), [3]);
  assert.deepEqual(filterSegmentRows(rows, 'confirmed', 'prepare'), []);
});

test('batch confirm selects strictly translated, alert-free, unconfirmed visible segments and enforces TM cap', () => {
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
  // Seg 0 already confirmed; seg 1 has L1 alert; seg 2 & 3 are clean and unconfirmed.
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

  // Re-evaluating rows with updated TM marks all 3 clean segments as confirmed and leaves 0 eligible.
  const rowsAfter = buildSegmentStatusRows({ draft, layer1, tmEntries: result.entries });
  assert.equal(countSegmentStatuses(rowsAfter).confirmed, 3);
  assert.deepEqual(selectBatchConfirmEligible(rowsAfter), []);

  // Unaligned multi-paragraph draft refuses batch confirm eligibility.
  const unalignedDraft = makeDraft('段一\n\n段二\n\n段三', 'Para 1\n\nPara 2', 'en');
  assert.deepEqual(selectBatchConfirmEligible(buildSegmentStatusRows({ draft: unalignedDraft })), []);

  // Capacity limit enforcement at MAX_TM_ENTRIES: adds only up to cap and reports list_full.
  const nearCapEntries = Array.from({ length: MAX_TM_ENTRIES - 1 }, (_, i) => ({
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
  const capOutcome = batchConfirmSegmentsToTm(nearCapEntries, eligible, {
    direction: 'en',
    now: new Date('2026-12-14T12:00:00Z'),
  });
  assert.equal(capOutcome.stoppedError, 'list_full');
  assert.equal(capOutcome.entries.length, MAX_TM_ENTRIES);
  assert.deepEqual(capOutcome.confirmedIndices, [2]);
});

test('auto-propagate updates untouched duplicates in one atomic undo step and strictly skips manually edited, confirmed, and finished segments', () => {
  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  const source = [
    '领取奖励', // 0: origin to confirm
    '其他说明', // 1: different source
    '领取奖励', // 2: manually edited -> MUST SKIP
    '领取奖励', // 3: already confirmed in TM with another wording -> MUST SKIP
    '领取奖励', // 4: untouched duplicate -> MUST PROPAGATE
    '领取奖励', // 5: untouched duplicate -> MUST PROPAGATE
  ].join('\n\n');
  const initialTarget = [
    'Claim Rewards',
    'Other notes',
    'Old reward text',
    'Collect Rewards',
    'Old reward text',
    'Old reward text',
  ].join('\n\n');

  loadDraft(doc, makeDraft(source, initialTarget, 'en'));

  // User manually edits segment 2 target from "Old reward text" -> "Redeem Bonus".
  const editedTarget = initialTarget.replace('Old reward text', 'Redeem Bonus');
  doc.editText('target', editedTarget, { coalesce: false });
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(2), true);
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(4), false);
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(5), false);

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
  assert.deepEqual(prop.appliedSegments, [4, 5]);
  assert.equal(prop.skippedEdited, 1); // seg 2
  assert.equal(prop.skippedConfirmed, 1); // seg 3
  assert.notEqual(prop.undoSerial, null);
  assert.equal(doc.getSnapshot().history.length, historyBefore + 1);
  assert.equal(doc.canUndoLast(prop.undoSerial), true);
  assert.equal(doc.getSnapshot().lastAutoPropagate?.applied, 2);

  const expectedAfter = [
    'Claim Rewards',
    'Other notes',
    'Redeem Bonus', // preserved!
    'Collect Rewards', // preserved!
    'Claim Rewards', // propagated!
    'Claim Rewards', // propagated!
  ].join('\n\n');
  assert.equal(doc.getSnapshot().draft.target, expectedAfter);

  // Single undo step rolls back ALL propagated segments and clears banner state.
  doc.undo();
  assert.equal(doc.getSnapshot().draft.target, targetBeforePropagate);
  assert.equal(doc.getSnapshot().lastAutoPropagate, null);
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(2), true);

  // Redo restores the propagation cleanly.
  assert.equal(doc.redo(), true);
  assert.equal(doc.getSnapshot().draft.target, expectedAfter);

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

  // Translate only cue 1 via TM suggestion (creates explicit alignments with target: null on cues 2, 3, 4).
  const applied0 = doc.applyMemorySuggestion(0, 'Confirm');
  assert.equal(applied0.applied, true);

  // Auto-propagate cue 1 -> cues 3 & 4 (indices 2 and 3), leaving cue 2 untranslated.
  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 0,
    sourceText: '确认',
    targetText: 'Confirm',
  });
  assert.equal(prop.applied, 2);
  assert.deepEqual(prop.appliedSegments, [2, 3]);

  // Structured SRT export still succeeds losslessly with exact timecodes and cue indices!
  const exported = doc.exportStructured({ bilingual: false });
  assert.ok(exported);
  assert.match(exported.content, /00:00:01,000 --> 00:00:03,000\nConfirm/u);
  assert.match(exported.content, /00:00:04,000 --> 00:00:06,000\n开始任务/u);
  assert.match(exported.content, /00:00:07,000 --> 00:00:09,000\nConfirm/u);
  assert.match(exported.content, /00:00:10,000 --> 00:00:12,000\nConfirm/u);

  // Undo reverts cues 3 and 4 back to untranslated while keeping SRT export valid.
  doc.undo();
  const exportedAfterUndo = doc.exportStructured({ bilingual: false });
  assert.ok(exportedAfterUndo);
  assert.match(exportedAfterUndo.content, /00:00:01,000 --> 00:00:03,000\nConfirm/u);
  assert.match(exportedAfterUndo.content, /00:00:07,000 --> 00:00:09,000\n确认/u);

  // CSV round-trip: auto-propagate updates untouched duplicate rows while preserving extra metadata columns and row count.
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

  // Manually edit duplicate at paragraph index 20 so auto-propagate must skip it.
  const editedTargetList = [...targetList];
  editedTargetList[20] = 'Collect Event Bonus';
  doc.editText('target', editedTargetList.join('\n\n'), { coalesce: false });
  assert.equal(doc.getSnapshot().manuallyEditedSegments.includes(20), true);

  // Confirm seg 0 into TM, then auto-propagate across all 300 segments.
  const tmEntries = [makeTmEntry('领取奖励', 'Claim Rewards')];
  doc.setTmEntries(tmEntries);

  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 0,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
    tmEntries,
  });

  // 30 total occurrences of "领取奖励" (0, 10, 20, ..., 290):
  // - index 0 is origin
  // - index 20 was manually edited (skipped)
  // - remaining 28 occurrences propagated in one atomic step!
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
  assert.equal(counts.confirmed, 29); // origin + 28 propagated segments match (en, 领取奖励, Claim Rewards)

  // Search narrows cleanly across 300 segments.
  assert.equal(filterSegmentRows(rows, 'all', 'event duration').length, 30);
  assert.equal(filterSegmentRows(rows, 'all', 'collect event bonus').map(r => r.index)[0], 20);

  // Batch confirm clean visible segments from "Event Duration" search -> confirms all 30.
  const eventRows = filterSegmentRows(rows, 'all', 'event duration');
  const batch = batchConfirmSegmentsToTm(tmEntries, eventRows, { direction: 'en' });
  assert.equal(batch.stoppedError, null);
  assert.equal(batch.confirmedIndices.length, 30);

  // Single undo reverts all 28 propagated segments in one step.
  const beforeUndoTarget = doc.getSnapshot().draft.target;
  doc.undo();
  assert.notEqual(doc.getSnapshot().draft.target, beforeUndoTarget);
  const rowsAfterUndo = buildSegmentStatusRows({
    draft: doc.getSnapshot().draft,
    tmEntries,
    manuallyEditedSegments: doc.getSnapshot().manuallyEditedSegments,
  });
  assert.equal(countSegmentStatuses(rowsAfterUndo).confirmed, 1); // only origin seg 0
  assert.equal(rowsAfterUndo[20].targetText, 'Collect Event Bonus');
  assert.equal(rowsAfterUndo[290].targetText, 'Receive Rewards');
});
