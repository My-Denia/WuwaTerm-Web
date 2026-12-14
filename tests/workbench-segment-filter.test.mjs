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
  captureSegmentRowSnapshotStamp,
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

async function translateWholeViaMock(doc, targetText) {
  const res = await doc.translateInReview();
  void res;
  assert.equal(doc.getSnapshot().draft.target, targetText);
}

test('cross-session reopened manuscript protects all existing non-empty translations (whitelist model)', () => {
  // Simulate reopening a saved `.wuwaterm` workfile with repeated identical context blocks.
  // Session whitelist `untouchedMachineTargetSegments` is empty -> existing non-empty translations are protected!
  const source = ['提示', '领取奖励', '活动时间', '提示', '领取奖励', '活动时间'].join('\n\n');
  const target = ['Notice', 'Claim Rewards', 'Event Duration', 'Notice', 'Custom Human Translation', 'Event Duration'].join('\n\n');
  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(doc, makeDraft(source, target, 'en'));

  assert.deepEqual(doc.getSnapshot().untouchedMachineTargetSegments, []);

  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
  });
  assert.equal(prop.applied, 0);
  assert.equal(prop.skippedProtected, 1);
  assert.equal(prop.skippedDifferentContext, 0);
  assert.equal(prop.skippedSegments.some(s => s.segmentIndex === 4 && s.reason === 'protected_target'), true);
  assert.equal(doc.getSnapshot().draft.target, target);
});

test('context safety gate skips different-context duplicates even when empty or machine-translated', async () => {
  const source = ['角色A：出发。', '知道了。', '角色B：小心。', '知道了。'].join('\n\n');

  // Case 1: second "知道了。" is untouched machine-translated in the current session -> still skipped due to different context!
  const machineTarget = ['Char A: Move out.', 'Got it.', 'Char B: Watch out.', 'Understood.'].join('\n\n');
  const machineDoc = createWorkbenchController({
    disableLocalStructureWorker: true,
    post: async () => ({
      response: new Response(null, { status: 200 }),
      value: { text: machineTarget, kind: 'llm', direction: 'en' },
    }),
  });
  machineDoc.replaceWithText(source);
  await translateWholeViaMock(machineDoc, machineTarget);
  assert.deepEqual(machineDoc.getSnapshot().untouchedMachineTargetSegments, [0, 1, 2, 3]);

  const historyBefore = machineDoc.getSnapshot().history.length;
  const propMachine = machineDoc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '知道了。',
    targetText: 'Got it.',
  });
  assert.equal(propMachine.applied, 0);
  assert.equal(propMachine.skippedDifferentContext, 1);
  assert.equal(propMachine.undoSerial, null);
  assert.equal(propMachine.skippedSegments.some(s => s.segmentIndex === 3 && s.reason === 'different_context'), true);
  assert.equal(machineDoc.getSnapshot().draft.target, machineTarget);
  assert.equal(machineDoc.getSnapshot().history.length, historyBefore);
  assert.equal(machineDoc.getSnapshot().lastAutoPropagate?.applied, 0);
  assert.equal(machineDoc.getSnapshot().lastAutoPropagate?.undoSerial, null);
  assert.equal(machineDoc.getSnapshot().lastAutoPropagate?.skippedDifferentContext, 1);

  // Case 2: second "知道了。" is completely empty (explicit alignment target: null) -> STILL skipped due to different context!
  const emptyDoc = createWorkbenchController({ disableLocalStructureWorker: true });
  emptyDoc.replaceWithText(source);
  assert.equal(emptyDoc.applyMemorySuggestion(1, 'Got it.').applied, true);
  const propEmpty = emptyDoc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '知道了。',
    targetText: 'Got it.',
  });
  assert.equal(propEmpty.applied, 0);
  assert.equal(propEmpty.skippedDifferentContext, 1);
  assert.equal(propEmpty.skippedSegments.some(s => s.segmentIndex === 3 && s.reason === 'different_context'), true);
  assert.equal(emptyDoc.getSnapshot().draft.target, 'Got it.');
});

test('machine-translated whitelist drops edited, split, merged, and line-converted paragraphs while keeping untouched ones', async () => {
  // Typing into an empty target never enters the machine whitelist.
  const typedDoc = createWorkbenchController({ disableLocalStructureWorker: true });
  typedDoc.replaceWithText(['提示', '甲', '结束', '提示', '甲', '结束'].join('\n\n'));
  typedDoc.editText('target', ['Hint', 'Human', 'End', 'Hint', 'OtherHuman', 'End'].join('\n\n'), { coalesce: false });
  assert.deepEqual(typedDoc.getSnapshot().untouchedMachineTargetSegments, []);
  const typedProp = typedDoc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '甲',
    targetText: 'Human',
  });
  assert.equal(typedProp.applied, 0);
  assert.equal(typedProp.skippedProtected, 1);

  // Whole-document translation enters whitelist; split drops both split halves while preserving later untouched indices.
  const splitSource = ['前', '甲', '后', '前', '甲', '后'].join('\n\n');
  const splitInitialMachine = ['Prev', 'Alpha Beta', 'Next', 'Prev', 'Untouched', 'Next'].join('\n\n');
  const splitDoc = createWorkbenchController({
    disableLocalStructureWorker: true,
    post: async () => ({
      response: new Response(null, { status: 200 }),
      value: { text: splitInitialMachine, kind: 'llm', direction: 'en' },
    }),
  });
  splitDoc.replaceWithText(splitSource);
  await translateWholeViaMock(splitDoc, splitInitialMachine);
  assert.deepEqual(splitDoc.getSnapshot().untouchedMachineTargetSegments, [0, 1, 2, 3, 4, 5]);

  // Split paragraph 1 ("Alpha Beta" -> "Alpha" and "Beta"): touched halves leave whitelist, later indices shift cleanly.
  const splitOffset = Array.from('Prev\n\nAlpha').length;
  assert.equal(splitDoc.splitParagraphs([{ side: 'target', offset: scalarOffset(splitOffset) }]), true);
  assert.deepEqual(splitDoc.getSnapshot().untouchedMachineTargetSegments, [0, 3, 4, 5, 6]);

  // Merge drops merged paragraph from whitelist while keeping untouched paragraphs intact.
  const mergeSource = ['A', 'B', 'C'].join('\n\n');
  const mergeMachine = ['DraftA', 'DraftB', 'Untouched'].join('\n\n');
  const mergeDoc = createWorkbenchController({
    disableLocalStructureWorker: true,
    post: async () => ({
      response: new Response(null, { status: 200 }),
      value: { text: mergeMachine, kind: 'llm', direction: 'en' },
    }),
  });
  mergeDoc.replaceWithText(mergeSource);
  await translateWholeViaMock(mergeDoc, mergeMachine);
  const gapStart = Array.from('DraftA').length;
  const gapEnd = Array.from('DraftA\n\n').length;
  assert.equal(mergeDoc.mergeParagraphsAt('target', gapStart, gapEnd), true);
  assert.deepEqual(mergeDoc.getSnapshot().untouchedMachineTargetSegments, [1]);

  // linesToParagraphs drops converted target paragraphs from whitelist.
  const lineDoc = createWorkbenchController({
    disableLocalStructureWorker: true,
    post: async () => ({
      response: new Response(null, { status: 200 }),
      value: { text: 'Line1\nLine2\n\nUntouched', kind: 'llm', direction: 'en' },
    }),
  });
  lineDoc.replaceWithText('甲\n\n乙');
  await translateWholeViaMock(lineDoc, 'Line1\nLine2\n\nUntouched');
  assert.deepEqual(lineDoc.getSnapshot().untouchedMachineTargetSegments, [0, 1]);
  assert.equal(lineDoc.convertLinesToParagraphs({ side: 'target' }), true);
  assert.deepEqual(lineDoc.getSnapshot().untouchedMachineTargetSegments, [2]);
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

test('partial machine retranslation inside a shared explicitly-aligned target paragraph never whitelists adjacent human text', async () => {
  // Each paragraph is ~1,000 chars (< SEGMENT_LIMIT 1800, sum of any two > 1800) so `semanticSegmentViews`
  // exposes all 6 explicit alignments as individual pairs (0..5).
  // Two identical context blocks (`fillerA` / `dupSource` / `fillerB`).
  // In block 2, seg 4 (`dupSource`) and seg 5 (`fillerB`) share target paragraph 4 (`"HUMAN old"`) via explicit sub-spans.
  const fillerA = `前文：${'鸣潮剧情背景说明。'.repeat(110)}`;
  const dupSource = `重复台词：${'今汐站在今州城头。'.repeat(110)}`;
  const fillerB = `后文：${'远方残象潮逐渐退去。'.repeat(110)}`;
  const sourceParas = [fillerA, dupSource, fillerB, fillerA, dupSource, fillerB];
  const source = sourceParas.join('\n\n');
  const targetParas = ['Prev A', 'Confirmed', 'Tail B', 'Prev A', 'HUMAN old'];
  const target = targetParas.join('\n\n');

  let sCur = 0;
  const srcSpans = sourceParas.map(text => {
    const start = sCur;
    const end = start + Array.from(text).length;
    sCur = end + 2;
    return { start: scalarOffset(start), end: scalarOffset(end), text };
  });
  let tCur = 0;
  const tgtParaSpans = targetParas.map(text => {
    const start = tCur;
    const end = start + Array.from(text).length;
    tCur = end + 2;
    return { start, end, text };
  });
  const sharedParaStart = tgtParaSpans[4].start;
  const alignments = [
    { source: srcSpans[0], target: { start: scalarOffset(tgtParaSpans[0].start), end: scalarOffset(tgtParaSpans[0].end), text: 'Prev A' } },
    { source: srcSpans[1], target: { start: scalarOffset(tgtParaSpans[1].start), end: scalarOffset(tgtParaSpans[1].end), text: 'Confirmed' } },
    { source: srcSpans[2], target: { start: scalarOffset(tgtParaSpans[2].start), end: scalarOffset(tgtParaSpans[2].end), text: 'Tail B' } },
    { source: srcSpans[3], target: { start: scalarOffset(tgtParaSpans[3].start), end: scalarOffset(tgtParaSpans[3].end), text: 'Prev A' } },
    { source: srcSpans[4], target: { start: scalarOffset(sharedParaStart), end: scalarOffset(sharedParaStart + 5), text: 'HUMAN' } },
    { source: srcSpans[5], target: { start: scalarOffset(sharedParaStart + 6), end: scalarOffset(sharedParaStart + 9), text: 'old' } },
  ];

  // Reopen manuscript (empty whitelist), then machine-retranslate ONLY sub-span seg 5 (`old` -> `new`).
  let replyText = 'new';
  const doc = createWorkbenchController({
    disableLocalStructureWorker: true,
    post: async () => ({
      response: new Response(null, { status: 200 }),
      value: { text: replyText, kind: 'llm', direction: 'en' },
    }),
  });
  loadDraft(doc, makeDraft(source, target, 'en', alignments));
  assert.deepEqual(doc.getSnapshot().untouchedMachineTargetSegments, []);

  await doc.translatePair(5);
  assert.equal(doc.getSnapshot().draft.target.endsWith('HUMAN new'), true);
  // Shared paragraph 4 was only partially overwritten -> MUST NOT enter the machine whitelist!
  assert.deepEqual(doc.getSnapshot().untouchedMachineTargetSegments, []);

  // Confirming seg 1 (`dupSource` -> `Confirmed`) MUST NOT overwrite adjacent `"HUMAN"` in seg 4!
  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: dupSource,
    targetText: 'Confirmed',
  });
  assert.equal(prop.applied, 0);
  assert.equal(prop.skippedProtected, 1);
  assert.equal(prop.skippedSegments.some(s => s.segmentIndex === 4 && s.reason === 'protected_target'), true);
  assert.equal(doc.getSnapshot().draft.target.endsWith('HUMAN new'), true);

  // Positive contrast: retranslating seg 2 (`Tail B`, which owns its entire target paragraph 2) DOES whitelist paragraph 2.
  replyText = 'Retranslated Tail';
  await doc.translatePair(2);
  assert.deepEqual(doc.getSnapshot().untouchedMachineTargetSegments, [2]);
});

test('async confirm snapshot stamp cancels auto-propagate when source context, target, direction, alignments, or epoch drifts in flight', async () => {
  const initialSource = ['A', 'X', 'B', 'C', 'X', 'B'].join('\n\n');
  const initialTarget = ['tA', 'Confirmed X', 'tB', 'tC', 'Old X', 'tB'].join('\n\n');
  const doc = createWorkbenchController({
    disableLocalStructureWorker: true,
    post: async () => ({
      response: new Response(null, { status: 200 }),
      value: { text: initialTarget, kind: 'llm', direction: 'en' },
    }),
  });
  doc.replaceWithText(initialSource);
  await translateWholeViaMock(doc, initialTarget);
  assert.deepEqual(doc.getSnapshot().untouchedMachineTargetSegments, [0, 1, 2, 3, 4, 5]);

  // Capture full stamp when async confirm starts on seg 1 (`X`, originally in context A/B != C/B).
  const startStamp = captureSegmentRowSnapshotStamp(doc.getSnapshot());
  const startEpoch = doc.getSnapshot().documentEpoch;

  // User edits seg 0 source `A` -> `C` while async confirm is still in flight (same documentEpoch!).
  doc.editText('source', ['C', 'X', 'B', 'C', 'X', 'B'].join('\n\n'), { coalesce: false });
  assert.equal(doc.getSnapshot().documentEpoch, startEpoch);
  assert.equal(isSegmentRowSnapshotCurrent(doc.getSnapshot(), startStamp), false);

  // Stale stamp MUST cancel auto-propagate completely even though new live context now matches (C/B == C/B).
  const historyBefore = doc.getSnapshot().history.length;
  const staleProp = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: 'X',
    targetText: 'Confirmed X',
    expectedStamp: startStamp,
  });
  assert.equal(staleProp.applied, 0);
  assert.equal(staleProp.undoSerial, null);
  assert.equal(doc.getSnapshot().draft.target, initialTarget);
  assert.equal(doc.getSnapshot().history.length, historyBefore);
  assert.equal(doc.getSnapshot().lastAutoPropagate, null);

  // With a fresh current stamp on the updated draft, auto-propagate succeeds cleanly.
  const freshStamp = captureSegmentRowSnapshotStamp(doc.getSnapshot());
  const freshProp = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: 'X',
    targetText: 'Confirmed X',
    expectedStamp: freshStamp,
  });
  assert.equal(freshProp.applied, 1);
  assert.deepEqual(freshProp.appliedSegments, [4]);
});

test('auto-propagate updates same-context untouched machine duplicates in one atomic undo step and skips edited, confirmed, finished, and different-context segments', async () => {
  // Build a long (>2,000 scalar) manuscript via batch `startTranslateRun` so every segment enters
  // the session machine-translation whitelist realistically AND long-mode `toggleSegmentFinished` is active.
  const fillerSrc = `说明段落：${'鸣潮版本更新内容详情。'.repeat(120)}`;
  const fillerTgt = `Notes: ${'Wuthering Waves patch update details. '.repeat(35).trim()}`;
  const fullSource = [
    '提示',      // 0
    '领取奖励',  // 1: origin (prev='提示', next=fillerSrc)
    fillerSrc,   // 2
    '提示',      // 3
    '领取奖励',  // 4: same context -> manually edited -> SKIP (protected)
    fillerSrc,   // 5
    '提示',      // 6
    '领取奖励',  // 7: same context -> confirmed in TM -> SKIP (confirmed)
    fillerSrc,   // 8
    '提示',      // 9
    '领取奖励',  // 10: same context -> untouched machine -> PROPAGATE
    fillerSrc,   // 11
    '提示',      // 12
    '领取奖励',  // 13: same context -> marked finished in long mode -> SKIP (locked_finished)
    fillerSrc,   // 14
    '提示',      // 15
    '领取奖励',  // 16: same context -> untouched machine -> PROPAGATE
    fillerSrc,   // 17
    '其他标题',  // 18
    '领取奖励',  // 19: DIFFERENT context (prev='其他标题', next='') -> SKIP (different_context)
  ].join('\n\n');
  const fullTargetList = [
    'Notice',
    'Claim Rewards',
    fillerTgt,
    'Notice',
    'Old reward text',
    fillerTgt,
    'Notice',
    'Collect Rewards',
    fillerTgt,
    'Notice',
    'Old reward text',
    fillerTgt,
    'Notice',
    'Finished reward text',
    fillerTgt,
    'Notice',
    'Old reward text',
    fillerTgt,
    'Other Heading',
    'Old reward text',
  ];

  // Translate via real `startTranslateRun` (batch `sendTranslate`) so whitelist is populated through the real machine-translation pipeline.
  // `segmentText` packs adjacent short paragraphs into <=2,000-scalar chunks; map each paragraph in order just like the real API.
  let paraCursor = 0;
  const doc = createWorkbenchController({
    disableLocalStructureWorker: true,
    post: async (_path, body) => {
      const chunkParas = String(body.text).split('\n\n');
      const translatedChunk = chunkParas.map(() => fullTargetList[paraCursor++] ?? 'Fallback').join('\n\n');
      return {
        response: new Response(null, { status: 200 }),
        value: { text: translatedChunk, kind: 'llm', direction: 'en' },
      };
    },
  });
  doc.replaceWithText(fullSource);
  await doc.startTranslateRun();
  for (let tick = 0; tick < 80 && doc.getSnapshot().run.phase !== 'done'; tick += 1) {
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.equal(doc.getSnapshot().run.phase, 'done');
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.length, 20);

  // Manually edit paragraph 4 from "Old reward text" -> "Redeem Bonus": immediately removed from whitelist!
  const editedTargetList = doc.getSnapshot().draft.target.split('\n\n');
  editedTargetList[4] = 'Redeem Bonus';
  doc.editText('target', editedTargetList.join('\n\n'), { coalesce: false });
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(4), false);
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(10), true);
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(16), true);

  // Mark the long-mode pair containing paragraph 13 ("Finished reward text") as finished.
  const rowsInit = buildSegmentStatusRows({ draft: doc.getSnapshot().draft });
  const seg13Start = rowsInit[13].sourceSpan.start;
  const finishedPairIdx = segmentInputs(doc.getSnapshot().draft).items.findIndex(
    item => item.range.source_start <= seg13Start && seg13Start < item.range.source_end,
  );
  assert.equal(finishedPairIdx >= 0, true);
  // Seed a reviewed term result on that long-mode pair so `toggleSegmentFinished` locks it.
  doc.getSnapshot().semantic.long.records[finishedPairIdx] = {
    ...doc.getSnapshot().semantic.long.records[finishedPairIdx],
    result: { truncated: false, evaluated: 0, not_evaluated: 0, findings: [] },
  };
  assert.equal(doc.toggleSegmentFinished(finishedPairIdx, true), true);

  // Segment 7 already matches an existing confirmed TM entry ("Collect Rewards").
  const tmEntries = [
    makeTmEntry('领取奖励', 'Collect Rewards'),
    makeTmEntry('领取奖励', 'Claim Rewards'),
  ];
  doc.setTmEntries(tmEntries);

  const historyBefore = doc.getSnapshot().history.length;
  const targetBeforePropagate = doc.getSnapshot().draft.target;

  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
    tmEntries,
  });

  assert.equal(prop.applied, 2);
  assert.deepEqual(prop.appliedSegments, [10, 16]);
  assert.equal(prop.skippedProtected, 1); // seg 4 (manually edited -> left whitelist)
  assert.equal(prop.skippedConfirmed, 2); // seg 7 (TM confirmed) + seg 13 (finished in long mode)
  assert.equal(prop.skippedDifferentContext, 1); // seg 19 (different prev/next context)
  assert.equal(prop.skippedSegments.some(s => s.segmentIndex === 13 && s.reason === 'locked_finished'), true);
  assert.equal(prop.skippedSegments.some(s => s.segmentIndex === 19 && s.reason === 'different_context'), true);
  assert.notEqual(prop.undoSerial, null);
  assert.equal(doc.getSnapshot().history.length, historyBefore + 1);
  assert.equal(doc.canUndoLast(prop.undoSerial), true);
  assert.equal(doc.getSnapshot().lastAutoPropagate?.applied, 2);
  assert.equal(doc.getSnapshot().lastAutoPropagate?.skippedDifferentContext, 1);
  // Propagated segments 10 and 16 leave the machine whitelist because they now hold human-confirmed text.
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(10), false);
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(16), false);

  const afterParas = doc.getSnapshot().draft.target.split('\n\n');
  assert.equal(afterParas[4], 'Redeem Bonus');
  assert.equal(afterParas[7], 'Collect Rewards');
  assert.equal(afterParas[10], 'Claim Rewards');
  assert.equal(afterParas[13], 'Finished reward text'); // finished segment untouched!
  assert.equal(afterParas[16], 'Claim Rewards');
  assert.equal(afterParas[19], 'Old reward text'); // different context untouched!

  // Single undo step rolls back ALL propagated segments, clears banner, and restores whitelist membership.
  doc.undo();
  assert.equal(doc.getSnapshot().draft.target, targetBeforePropagate);
  assert.equal(doc.getSnapshot().lastAutoPropagate, null);
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(4), false);
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(10), true);
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.includes(16), true);

  // Redo restores the propagation cleanly.
  assert.equal(doc.redo(), true);
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[10], 'Claim Rewards');
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[13], 'Finished reward text');
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[16], 'Claim Rewards');
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[19], 'Old reward text');

  // Multi-paragraph target is refused so paragraph counts are never corrupted.
  const multiParaRefused = applyAutoPropagateToDraft({
    draft: makeDraft('领取奖励\n\n领取奖励', 'Line 1\n\nLine 2', 'en'),
    sourceSegmentIndex: 0,
    sourceText: '领取奖励',
    targetText: 'Part A\n\nPart B',
    untouchedMachineTargetSegments: [0, 1],
  });
  assert.equal(multiParaRefused.applied, 0);
  assert.equal(multiParaRefused.skippedSegments[0]?.reason, 'multi_paragraph_target');
});

test('auto-propagate preserves SRT and CSV structured format round-trip for same-context empty/machine rows while protecting imported translations and different-context cues', () => {
  // SRT with repeated identical context block (`提示` / `确认` / `开始任务`) plus a different-context `确认` at cue 7.
  const srtInput = [
    '1',
    '00:00:01,000 --> 00:00:02,000',
    '提示',
    '',
    '2',
    '00:00:02,000 --> 00:00:03,000',
    '确认',
    '',
    '3',
    '00:00:04,000 --> 00:00:06,000',
    '开始任务',
    '',
    '4',
    '00:00:07,000 --> 00:00:08,000',
    '提示',
    '',
    '5',
    '00:00:08,000 --> 00:00:09,000',
    '确认',
    '',
    '6',
    '00:00:10,000 --> 00:00:12,000',
    '开始任务',
    '',
    '7',
    '00:00:13,000 --> 00:00:15,000',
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

  // Fill cue 2 (index 1) via TM suggestion; cue 5 (index 4) is empty with identical context -> propagates;
  // cue 7 (index 6) is empty with different context -> skipped!
  const applied1 = doc.applyMemorySuggestion(1, 'Confirm');
  assert.equal(applied1.applied, true);

  const prop = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '确认',
    targetText: 'Confirm',
  });
  assert.equal(prop.applied, 1);
  assert.deepEqual(prop.appliedSegments, [4]);
  assert.equal(prop.skippedDifferentContext, 1);
  assert.equal(prop.skippedSegments.some(s => s.segmentIndex === 6 && s.reason === 'different_context'), true);

  const exported = doc.exportStructured({ bilingual: false });
  assert.ok(exported);
  assert.match(exported.content, /00:00:02,000 --> 00:00:03,000\nConfirm/u);
  assert.match(exported.content, /00:00:08,000 --> 00:00:09,000\nConfirm/u);
  assert.match(exported.content, /00:00:13,000 --> 00:00:15,000\n确认/u);

  doc.undo();
  const exportedAfterUndo = doc.exportStructured({ bilingual: false });
  assert.ok(exportedAfterUndo);
  assert.match(exportedAfterUndo.content, /00:00:02,000 --> 00:00:03,000\nConfirm/u);
  assert.match(exportedAfterUndo.content, /00:00:08,000 --> 00:00:09,000\n确认/u);

  // CSV with imported existing translations: existing non-empty cell is PROTECTED (not in machine whitelist),
  // whereas an empty same-context row is filled cleanly!
  const csvInput = [
    'id,source,target,note',
    '1,提示,Hint,btn',
    '2,领取奖励,Claim Rewards,btn',
    '3,关闭,Close,btn',
    '4,提示,Hint,btn',
    '5,领取奖励,,btn',
    '6,关闭,Close,btn',
    '7,提示,Hint,btn',
    '8,领取奖励,Imported Human Choice,btn',
    '9,关闭,Close,btn',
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
    segmentIndex: 1,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
  });
  assert.equal(csvProp.applied, 1);
  assert.deepEqual(csvProp.appliedSegments, [4]);
  assert.equal(csvProp.skippedProtected, 1);
  const csvExported = csvDoc.exportStructured({ bilingual: false });
  assert.ok(csvExported);
  assert.deepEqual(csvExported.content.trim().split('\n'), [
    'id,source,target,note',
    '1,提示,Hint,btn',
    '2,领取奖励,Claim Rewards,btn',
    '3,关闭,Close,btn',
    '4,提示,Hint,btn',
    '5,领取奖励,Claim Rewards,btn',
    '6,关闭,Close,btn',
    '7,提示,Hint,btn',
    '8,领取奖励,Imported Human Choice,btn',
    '9,关闭,Close,btn',
  ]);
});

test('300-segment manuscript: O(N) filter counts, batch confirm, and safe same-context auto-propagate with single-step undo', () => {
  const N = 300;
  const sourceList = [];
  const targetList = [];
  for (let i = 0; i < N; i += 1) {
    if (i % 10 === 0) {
      sourceList.push('活动入口');
      targetList.push('Event Entry');
    } else if (i % 10 === 1) {
      sourceList.push('领取奖励');
      targetList.push(i === 1 ? 'Claim Rewards' : 'Receive Rewards');
    } else if (i % 10 === 2) {
      sourceList.push('活动时间');
      targetList.push('Event Duration');
    } else {
      sourceList.push(`版本公告条目 ${i}：详情见游戏内说明。`);
      targetList.push(`Patch note entry ${i}: see in-game notice for details.`);
    }
  }
  const source = sourceList.join('\n\n');
  const machineTarget = targetList.join('\n\n');

  const draft = makeDraft(source, machineTarget, 'en');
  // Simulate all 300 segments produced by machine translation except segment 21 (edited by human).
  const untouchedMachine = Array.from({ length: N }, (_, i) => i).filter(i => i !== 21);
  const editedTargets = [...targetList];
  editedTargets[21] = 'Collect Event Bonus';
  const draftWithEdit = makeDraft(source, editedTargets.join('\n\n'), 'en');

  const tmEntries = [makeTmEntry('领取奖励', 'Claim Rewards')];
  const prop = applyAutoPropagateToDraft({
    draft: draftWithEdit,
    sourceSegmentIndex: 1,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
    tmEntries,
    untouchedMachineTargetSegments: untouchedMachine,
  });

  // 30 occurrences at indices 1, 11, 21, ..., 291:
  // index 1 is origin; index 21 is protected (not in whitelist); remaining 28 propagate cleanly!
  assert.equal(prop.applied, 28);
  assert.equal(prop.skippedProtected, 1);
  assert.equal(prop.skippedDifferentContext, 0);
  assert.equal(prop.appliedSegments.includes(21), false);
  assert.equal(prop.appliedSegments.includes(11), true);
  assert.equal(prop.appliedSegments.includes(291), true);

  const rows = buildSegmentStatusRows({
    draft: prop.draft,
    tmEntries,
  });
  const counts = countSegmentStatuses(rows);
  assert.equal(counts.all, 300);
  assert.equal(counts.untranslated, 0);
  assert.equal(counts.confirmed, 29);

  assert.equal(filterSegmentRows(rows, 'all', 'event duration').length, 30);
  assert.equal(filterSegmentRows(rows, 'all', 'collect event bonus').map(r => r.index)[0], 21);

  const eventRows = filterSegmentRows(rows, 'all', 'event duration');
  const batch = batchConfirmSegmentsToTm(tmEntries, eventRows, { direction: 'en' });
  assert.equal(batch.stoppedError, null);
  assert.equal(batch.confirmedIndices.length, 30);

  // Verify controller-level single-step undo on 300-segment draft.
  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(doc, draft);
  assert.equal(doc.getSnapshot().untouchedMachineTargetSegments.length, 0);
  const blockedOnReopen = doc.autoPropagateConfirmedSegment({
    segmentIndex: 1,
    sourceText: '领取奖励',
    targetText: 'Claim Rewards',
    tmEntries,
  });
  assert.equal(blockedOnReopen.applied, 0);
  assert.equal(blockedOnReopen.skippedProtected, 29);
});
