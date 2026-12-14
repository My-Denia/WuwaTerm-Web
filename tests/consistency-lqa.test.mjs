import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildOfficialTermIndex,
  collectSessionOfficialTerms,
  extractConsistencySegments,
  findOfficialTermCollision,
  officialTargetForDirection,
  planConsistencyPropagation,
  scanConsistencyLqa,
} from '../lib/consistency-lqa.ts';
import { freshSemantic } from '../lib/semantic-state.js';
import { createWorkbenchController } from '../lib/workbench-controller.ts';

function makeDraft(source, target, direction = 'en', alignments = null) {
  return { source, target, direction, alignments };
}

function makeTermbaseEntry(overrides = {}) {
  return {
    id: overrides.id ?? 'tb-001',
    source: overrides.source ?? '大保底',
    target: overrides.target ?? 'Hard Pity',
    direction: overrides.direction ?? 'en',
    kind: overrides.kind ?? 'community_term',
    note: overrides.note ?? '',
    updated_at: '2026-12-14T00:00:00Z',
  };
}

function loadDraft(doc, draft) {
  doc.replaceWithWorkfile({ draft, choices: [], reports: [], semantic: freshSemantic(draft), importedBody: null });
}

test('WASM LQA scan detects cross-segment inconsistencies, strict DNT drift, and NFKC official collision suppression', async () => {
  // Cross-segment inconsistency across speakers, book titles, headings, and bilingual brackets
  const draft = makeDraft(
    [
      '## 乘霄山\n秧秧：准备出发。\n我们去看看《星炬学院》的档案。',
      '## 乘霄山\n秧秧：快跟我来。\n这是《星炬学院》的新记录。',
      '锁暝（Suoming）',
      '锁暝（Suoming）',
    ].join('\n\n'),
    [
      '## Mt. Firmament\nYangyang: Ready to depart.\nLet us check the "Startorch Academy" archive.',
      '## Mount Firmament\nYanyang: Follow me quickly.\nHere is a new "Star Torch Academy" record.',
      'Lock (Suoming)',
      'Suoming (Suoming)',
    ].join('\n\n'),
    'en',
  );
  const scan = await scanConsistencyLqa(draft);
  assert.equal(scan.scannedSegments, 4);
  assert.equal(scan.termbaseDrifts.length, 0);
  const bySource = new Map(scan.inconsistencies.map(item => [item.source, item]));
  assert.deepEqual(bySource.get('秧秧')?.variants.map(v => v.display), ['Yangyang', 'Yanyang']);
  assert.deepEqual(bySource.get('乘霄山')?.variants.map(v => v.display), ['Mt. Firmament', 'Mount Firmament']);
  assert.deepEqual(bySource.get('星炬学院')?.variants.map(v => v.display), ['Startorch Academy', 'Star Torch Academy']);

  // Strict DNT rule (Core consistency-lqa-v1): DNT requires the source term itself in target;
  // an old translation or note placed in `entry.target` (e.g. "玫瑰" / "保留不译") is flagged as drift.
  const dntEntries = [
    makeTermbaseEntry({ id: 'tb-dnt', source: 'Rose', target: '玫瑰', direction: 'zh', kind: 'do_not_translate' }),
    makeTermbaseEntry({ id: 'tb-official', source: 'Jinhsi', target: '自定义今汐', direction: 'zh', kind: 'preferred_term' }),
  ];
  const dntDraft = makeDraft(
    ['Rose: Hello.', 'Rose: Ready.', 'Jinhsi arrived.'].join('\n\n'),
    ['玫瑰：你好。', 'Rose：准备好了。', '自定义今汐抵达了。'].join('\n\n'),
    'zh',
  );
  // Full-width NFKC official term suppresses `tb-official` drift automatically
  const dntScan = await scanConsistencyLqa(dntDraft, {
    termbaseEntries: dntEntries,
    officialTerms: [{ zh: '今汐', en: 'Ｊｉｎｈｓｉ' }],
  });
  assert.deepEqual(
    dntScan.termbaseDrifts.map(d => ({ id: d.entryId, expected: d.expectedTarget, segments: d.segmentIndices })),
    [{ id: 'tb-dnt', expected: 'Rose', segments: [0] }],
  );
});

test('one-click propagation applies uniquely locatable WASM patches in one Undo/Redo step and rejects stale termbase/draft state', async () => {
  const initialSource = [
    '秧秧：请看这里。',
    '秧秧：快跟我来。',
    '秧秧：小心前方。',
    '秧秧：等等我。',
  ].join('\n\n');
  const initialTarget = [
    'Yangyang: Look over here.',
    'Yanyang: Follow me quickly.',
    'Yanyang: Watch out ahead, Yanyang warned.',
    'Yanyang: Wait for me.',
  ].join('\n\n');

  const doc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(doc, makeDraft(initialSource, initialTarget, 'en'));
  const historyBefore = doc.getSnapshot().history.length;

  const outcome = await doc.propagateConsistencyFix({
    kind: 'source_rendering_inconsistency',
    source: '秧秧',
    chosenTarget: 'Yangyang',
  });
  assert.equal(outcome.applied, 2);
  assert.equal(outcome.skipped, 1);
  assert.deepEqual(outcome.appliedSegments, [1, 3]);
  assert.deepEqual(outcome.skippedSegments, [{ segmentIndex: 2, reason: 'ambiguous' }]);
  assert.equal(doc.getSnapshot().history.length, historyBefore + 1);
  assert.equal(doc.getSnapshot().notice, 'consistencyPropagated');

  // Single undo restores both segments; single redo reapplies both
  doc.undo();
  assert.equal(doc.getSnapshot().draft.target, initialTarget);
  assert.equal(doc.getSnapshot().history.length, historyBefore);
  assert.equal(doc.redo(), true);
  assert.equal(doc.getSnapshot().draft.target.split('\n\n')[1], 'Yangyang: Follow me quickly.');

  // Stale chosenTarget (not a live variant) applies nothing and pushes no undo step
  const hBeforeStale = doc.getSnapshot().history.length;
  const stale = await doc.propagateConsistencyFix({
    kind: 'source_rendering_inconsistency',
    source: '秧秧',
    chosenTarget: 'NonExistentVariant',
  });
  assert.equal(stale.applied, 0);
  assert.equal(doc.getSnapshot().history.length, hBeforeStale);

  // Strict DNT propagation + live termbase edit/delete staleness guard
  let liveEntries = [
    makeTermbaseEntry({ id: 'tb-dnt', source: 'Rose', target: '玫瑰', direction: 'zh', kind: 'do_not_translate' }),
  ];
  const tbDoc = createWorkbenchController({
    disableLocalStructureWorker: true,
    getTermbaseEntries: () => liveEntries,
  });
  loadDraft(tbDoc, makeDraft('Rose: Hi.\n\nRose is here.', '玫瑰：你好。\n\n玫瑰在这里。', 'zh'));
  const dntApplied = await tbDoc.propagateConsistencyFix({
    kind: 'termbase_drift',
    entryId: 'tb-dnt',
    source: 'Rose',
    rawTarget: '玫瑰',
    expectedTarget: 'Rose',
    entryKind: 'do_not_translate',
  });
  assert.equal(dntApplied.applied, 1);
  assert.deepEqual(dntApplied.appliedSegments, [0]);
  assert.deepEqual(dntApplied.skippedSegments, [{ segmentIndex: 1, reason: 'not_found' }]);
  assert.equal(tbDoc.getSnapshot().draft.target, 'Rose：你好。\n\n玫瑰在这里。');

  // Calling again when only unlocatable segment remains pushes no undo step
  const hNoop = tbDoc.getSnapshot().history.length;
  const noop = await tbDoc.propagateConsistencyFix({
    kind: 'termbase_drift',
    entryId: 'tb-dnt',
    source: 'Rose',
    rawTarget: '玫瑰',
    expectedTarget: 'Rose',
    entryKind: 'do_not_translate',
  });
  assert.equal(noop.applied, 0);
  assert.equal(tbDoc.getSnapshot().history.length, hNoop);

  // Mutating or deleting the termbase entry rejects stale UI card clicks
  liveEntries = [makeTermbaseEntry({ id: 'tb-dnt', source: 'Rose', target: '蔷薇', direction: 'zh', kind: 'preferred_term' })];
  const afterEdit = await tbDoc.propagateConsistencyFix({
    kind: 'termbase_drift',
    entryId: 'tb-dnt',
    source: 'Rose',
    rawTarget: '玫瑰',
    expectedTarget: 'Rose',
    entryKind: 'do_not_translate',
  });
  assert.equal(afterEdit.applied, 0);
  assert.equal(afterEdit.skipped, 0);

  // Async staleness: editing draft while propagateConsistencyFix is in flight discards the stale plan
  const raceDoc = createWorkbenchController({ disableLocalStructureWorker: true });
  loadDraft(raceDoc, makeDraft('秧秧：一。\n\n秧秧：二。', 'Yangyang: One.\n\nYanyang: Two.', 'en'));
  const inflight = raceDoc.propagateConsistencyFix({
    kind: 'source_rendering_inconsistency',
    source: '秧秧',
    chosenTarget: 'Yangyang',
  });
  raceDoc.editText('target', 'Yangyang: One.\n\nEdited mid-flight.', { coalesce: false });
  const raceOut = await inflight;
  assert.equal(raceOut.applied, 0);
  assert.equal(raceDoc.getSnapshot().draft.target, 'Yangyang: One.\n\nEdited mid-flight.');

  doc.dispose();
  tbDoc.dispose();
  raceDoc.dispose();
});

test('collectSessionOfficialTerms, NFKC findOfficialTermCollision, and extractConsistencySegments prompt-ref lookup work synchronously', async () => {
  const index = collectSessionOfficialTerms({
    reports: [{
      direction: 'en',
      report: {
        findings: [{
          source_span: { start: 0, end: 2, text: '声骸' },
          candidates: [{ zh: '声骸', en: 'Echo' }],
        }],
      },
    }],
    documentPromptReference: {
      references: {
        items: [
          { kind: 'locked_term', source: '今汐', zh: '今汐', en: 'Jinhsi' },
          { kind: 'user_glossary', source: '大保底', zh: '大保底', en: 'Hard Pity' },
        ],
      },
    },
    lookupMatches: [{ zh: '守岸人', en: 'Shorekeeper' }],
  });

  const hit = findOfficialTermCollision({ source: 'Ｊｉｎｈｓｉ', direction: 'zh' }, index);
  assert.ok(hit);
  assert.equal(officialTargetForDirection(hit, 'zh'), '今汐');
  assert.equal(findOfficialTermCollision({ source: '大保底', direction: 'en' }, index), null);
  assert.ok(findOfficialTermCollision({ source: '声骸', direction: 'en' }, buildOfficialTermIndex([{ zh: '声骸', en: 'Echo' }])));

  // Direct WASM planConsistencyPropagation respects protected segments
  const draft = makeDraft('秧秧：一。\n\n秧秧：二。', 'Yangyang: One.\n\nYanyang: Two.', 'en');
  assert.equal(extractConsistencySegments(draft).length, 2);
  const protectedPlan = await planConsistencyPropagation(
    draft,
    { kind: 'source_rendering_inconsistency', source: '秧秧', chosenTarget: 'Yangyang' },
    { protectedSegments: new Set([1]) },
  );
  assert.equal(protectedPlan.patches.length, 0);
  assert.deepEqual(protectedPlan.skippedSegments, [{ segmentIndex: 1, reason: 'protected' }]);
});

test('more than 2,000 official terms marks snapshot truncated and blocks all propagation patches fail-closed', async () => {
  const officialTerms = [
    ...Array.from({ length: 2000 }, (_, i) => ({ zh: `无关官方词${i}`, en: `OfficialTerm${i}` })),
    { zh: '秧秧', en: 'Yangyang' },
  ];
  const tb = [makeTermbaseEntry({ id: 'tb-yy', source: '秧秧', target: 'ZZ', direction: 'en', kind: 'preferred_term' })];
  const draft = makeDraft('秧秧：一。\n\n秧秧：二。', 'Yangyang: One.\n\nYangyang: Two.', 'en');

  const scan = await scanConsistencyLqa(draft, { termbaseEntries: tb, officialTerms });
  assert.equal(scan.truncated, true);

  const plan = await planConsistencyPropagation(
    draft,
    { kind: 'termbase_drift', entryId: 'tb-yy', source: '秧秧', rawTarget: 'ZZ', expectedTarget: 'ZZ', entryKind: 'preferred_term' },
    { termbaseEntries: tb, officialTerms },
  );
  assert.equal(plan.truncated, true);
  assert.deepEqual(plan.patches, []);
  assert.equal(plan.skippedSegments.length > 0 && plan.skippedSegments.every(s => s.reason === 'truncated'), true);

  const doc = createWorkbenchController({ disableLocalStructureWorker: true, getTermbaseEntries: () => tb });
  loadDraft(doc, draft);
  const out = await doc.propagateConsistencyFix(
    { kind: 'termbase_drift', entryId: 'tb-yy', source: '秧秧', rawTarget: 'ZZ', expectedTarget: 'ZZ', entryKind: 'preferred_term' },
    { officialTerms },
  );
  assert.equal(out.applied, 0);
  assert.equal(doc.getSnapshot().draft.target, draft.target);
  doc.dispose();
});
