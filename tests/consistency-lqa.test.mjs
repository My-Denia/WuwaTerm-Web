import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildOfficialTermIndex,
  collectSessionOfficialTerms,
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

function makeTermbaseEntry(overrides) {
  return {
    id: overrides.id ?? 'tb-001',
    source: overrides.source,
    target: overrides.target,
    direction: overrides.direction ?? 'en',
    kind: overrides.kind ?? 'community_term',
    note: overrides.note ?? '',
    updated_at: '2026-12-14T00:00:00Z',
  };
}

function loadDraft(doc, draft) {
  doc.replaceWithWorkfile({ draft, choices: [], reports: [], semantic: freshSemantic(draft), importedBody: null });
}

test('lib/consistency-lqa.ts has zero React imports and zero third-party package imports', () => {
  const src = readFileSync(fileURLToPath(new URL('../lib/consistency-lqa.ts', import.meta.url)), 'utf8');
  assert.equal(/\bfrom\s+['"]react['"]/u.test(src), false);
  const specifiers = [...src.matchAll(/\bfrom\s+['"]([^'"]+)['"]/gu)].map(m => m[1]);
  assert.equal(specifiers.length > 0, true);
  for (const spec of specifiers) {
    assert.equal(spec.startsWith('./'), true, `unexpected external import: ${spec}`);
  }
});

test('detects same-source cross-segment inconsistencies for speakers, book titles, headings, and bilingual brackets', () => {
  const draft = makeDraft(
    [
      '## 乘霄山',
      '秧秧：我们先去调查《无冠者》。',
      '秧秧：据说《无冠者》出现在峡谷深处。',
      '## 乘霄山',
      '秧秧：准备迎接战斗。',
    ].join('\n\n'),
    [
      '## Mt. Firmament',
      'Yangyang: Let us investigate "Crownless" first.',
      'Yanyang: Rumor says "The Uncrowned" appeared deep in the canyon.',
      '## Mount Firmament',
      'Yanyang: Get ready for battle.',
    ].join('\n\n'),
    'en',
  );

  const scan = scanConsistencyLqa(draft);
  assert.equal(scan.scannedSegments, 5);
  assert.equal(scan.termbaseDrifts.length, 0);
  assert.equal(scan.inconsistencies.length, 3);

  const bySource = new Map(scan.inconsistencies.map(item => [item.source, item]));

  const speaker = bySource.get('秧秧');
  assert.ok(speaker);
  assert.deepEqual(speaker.segmentIndices, [1, 2, 4]);
  assert.deepEqual(
    speaker.variants.map(v => ({ display: v.display, count: v.count, segmentIndices: v.segmentIndices })),
    [
      { display: 'Yanyang', count: 2, segmentIndices: [2, 4] },
      { display: 'Yangyang', count: 1, segmentIndices: [1] },
    ],
  );

  const title = bySource.get('无冠者');
  assert.ok(title);
  assert.deepEqual(title.segmentIndices, [1, 2]);
  assert.deepEqual(title.variants.map(v => v.display).sort(), ['Crownless', 'The Uncrowned']);

  const heading = bySource.get('乘霄山');
  assert.ok(heading);
  assert.deepEqual(heading.segmentIndices, [0, 3]);
  assert.deepEqual(heading.variants.map(v => v.display).sort(), ['Mount Firmament', 'Mt. Firmament']);
});

test('produces zero false positives when renderings are consistent or differ only in case, punctuation, or outer spaces', () => {
  const draft = makeDraft(
    [
      '## 乘霄山',
      '秧秧：查看《黑海岸》的档案。',
      '## 乘霄山',
      '秧秧：离开《黑海岸》前再确认一次。',
      '秧秧：准备前往《黑海岸》。',
    ].join('\n\n'),
    [
      '## Mt. Firmament',
      'Yangyang: Check the archives of "Black Shores".',
      '## Mt Firmament',
      'yangyang: Double-check before leaving "Black-Shores".',
      'Yangyang: Prepare to head to "  Black Shores  ".',
    ].join('\n\n'),
    'en',
  );

  const scan = scanConsistencyLqa(draft);
  assert.equal(scan.scannedSegments, 5);
  assert.deepEqual(scan.inconsistencies, []);
  assert.deepEqual(scan.issues, []);
});

test('detects EN->ZH speaker and heading cross-segment inconsistencies', () => {
  const draft = makeDraft(
    [
      'Yangyang: Welcome to Jinzhou.',
      'Yangyang: Follow me closely.',
    ].join('\n\n'),
    [
      '秧秧：欢迎来到今州。',
      '杨杨：紧跟我。',
    ].join('\n\n'),
    'zh',
  );

  const scan = scanConsistencyLqa(draft);
  assert.equal(scan.inconsistencies.length, 1);
  assert.equal(scan.inconsistencies[0].source, 'Yangyang');
  assert.deepEqual(scan.inconsistencies[0].variants.map(v => v.display), ['秧秧', '杨杨']);
});

test('personal termbase drift enforces English word boundaries, CJK substrings, DNT non-false-positive, and official collision exclusion', () => {
  // EN -> ZH: word boundary prevents `art` from matching `start` or `party`, while matching whole word `art`;
  // `do_not_translate` with descriptive target note does not false-positive when source is kept verbatim.
  const enToZhDraft = makeDraft(
    [
      'Let us start the party at dawn.',
      'The concept art looks sharp.',
      'Rover keeps WuWa logs locally.',
      'Rover translates Astrite rewards.',
    ].join('\n\n'),
    [
      '我们在黎明开始派对。',
      '概念图看起来很清晰。',
      'Rover 在本地保存 WuWa 日志。',
      '漂泊者翻译了星声奖励。',
    ].join('\n\n'),
    'zh',
  );

  const officialTerms = buildOfficialTermIndex([{ zh: '星声', en: 'Astrite' }]);
  const enToZhEntries = [
    makeTermbaseEntry({ id: 'tb-art', source: 'art', target: '美术设定', direction: 'zh', kind: 'preferred_term' }),
    makeTermbaseEntry({ id: 'tb-dnt-kept', source: 'WuWa', target: '保留不译', direction: 'zh', kind: 'do_not_translate' }),
    makeTermbaseEntry({ id: 'tb-dnt-lost', source: 'Rover', target: 'Rover', direction: 'zh', kind: 'do_not_translate' }),
    // Collides with official `Astrite -> 星声` so it must be ignored by personal termbase drift.
    makeTermbaseEntry({ id: 'tb-official', source: 'Astrite', target: '星之声', direction: 'zh', kind: 'preferred_term' }),
  ];

  const scanZh = scanConsistencyLqa(enToZhDraft, { termbaseEntries: enToZhEntries, officialTerms });
  assert.deepEqual(
    scanZh.termbaseDrifts.map(item => ({ id: item.entryId, expected: item.expectedTarget, segments: item.segmentIndices })),
    [
      { id: 'tb-art', expected: '美术设定', segments: [1] },
      { id: 'tb-dnt-lost', expected: 'Rover', segments: [3] },
    ],
  );

  // ZH -> EN: CJK substring matches inside longer Chinese sentences; English target checks whole word.
  const zhToEnDraft = makeDraft(
    [
      '本次卡池已触发大保底机制。',
      '下次保底不会触发大保底。',
      '消耗星声进行唤取。',
    ].join('\n\n'),
    [
      'This banner triggered the Hard Pity mechanic.',
      'The next pull will not trigger guaranteed pity.',
      'Spend Astrite to convene.',
    ].join('\n\n'),
    'en',
  );

  const zhToEnEntries = [
    makeTermbaseEntry({ id: 'tb-pity', source: '大保底', target: 'Hard Pity', direction: 'en', kind: 'community_term' }),
    // Collides with official `星声 -> Astrite` -> excluded.
    makeTermbaseEntry({ id: 'tb-astrite', source: '星声', target: 'Star Sound', direction: 'en', kind: 'preferred_term' }),
  ];

  const scanEn = scanConsistencyLqa(zhToEnDraft, { termbaseEntries: zhToEnEntries, officialTerms });
  assert.equal(scanEn.termbaseDrifts.length, 1);
  assert.equal(scanEn.termbaseDrifts[0].entryId, 'tb-pity');
  assert.deepEqual(scanEn.termbaseDrifts[0].segmentIndices, [1]);
});

test('one-click propagation replaces uniquely locatable segments, safely skips ambiguous/overlap segments, and undoes in a single WorkbenchController step', () => {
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

  const outcome = doc.propagateConsistencyFix({
    kind: 'source_rendering_inconsistency',
    source: '秧秧',
    chosenTarget: 'Yangyang',
  });

  // Segments 1 and 3 have a unique `Yanyang` match and are updated;
  // Segment 2 has TWO `Yanyang` matches and is safely skipped as `ambiguous`.
  assert.equal(outcome.applied, 2);
  assert.equal(outcome.skipped, 1);
  assert.deepEqual(outcome.appliedSegments, [1, 3]);
  assert.deepEqual(outcome.skippedSegments, [{ segmentIndex: 2, reason: 'ambiguous' }]);

  const after = doc.getSnapshot();
  assert.equal(after.history.length, historyBefore + 1, 'propagation must push exactly one undo step');
  assert.equal(after.notice, 'consistencyPropagated');
  assert.equal(
    after.draft.target,
    [
      'Yangyang: Look over here.',
      'Yangyang: Follow me quickly.',
      'Yanyang: Watch out ahead, Yanyang warned.',
      'Yangyang: Wait for me.',
    ].join('\n\n'),
  );

  // Single undo step restores BOTH replaced segments completely.
  doc.undo();
  assert.equal(doc.getSnapshot().draft.target, initialTarget);
  assert.equal(doc.getSnapshot().history.length, historyBefore);

  // Single redo step reapplies BOTH replaced segments.
  assert.equal(doc.redo(), true);
  assert.equal(
    doc.getSnapshot().draft.target,
    [
      'Yangyang: Look over here.',
      'Yangyang: Follow me quickly.',
      'Yanyang: Watch out ahead, Yanyang warned.',
      'Yangyang: Wait for me.',
    ].join('\n\n'),
  );

  doc.dispose();
});

test('termbase drift propagation replaces uniquely locatable segments, skips unlocatable ones without mutating them, and pushes no undo when nothing applies', () => {
  const source = [
    '《大保底》是保底机制。',
    '这里直接出现了大保底。',
    '这一段换成了完全不同的表述大保底。',
  ].join('\n\n');
  const target = [
    '"Guaranteed Pity" is a pity mechanic.',
    'Here 大保底 appeared untranslated.',
    'This segment used a completely unrelated phrase.',
  ].join('\n\n');

  const tb = [makeTermbaseEntry({ id: 'tb-pity', source: '大保底', target: 'Hard Pity', direction: 'en', kind: 'community_term' })];

  const doc = createWorkbenchController({
    disableLocalStructureWorker: true,
    getTermbaseEntries: () => tb,
  });
  loadDraft(doc, makeDraft(source, target, 'en'));

  const result = doc.propagateConsistencyFix({
    kind: 'termbase_drift',
    entryId: 'tb-pity',
    source: '大保底',
    expectedTarget: 'Hard Pity',
    entryKind: 'community_term',
  });

  // Segment 0 replaced via structural quote extraction ("Guaranteed Pity" -> "Hard Pity");
  // Segment 1 replaced via verbatim untranslated source (`大保底` -> `Hard Pity`);
  // Segment 2 has no unambiguous old rendering and is safely skipped (`not_found`).
  assert.equal(result.applied, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.appliedSegments, [0, 1]);
  assert.deepEqual(result.skippedSegments, [{ segmentIndex: 2, reason: 'not_found' }]);
  assert.equal(
    doc.getSnapshot().draft.target,
    [
      '"Hard Pity" is a pity mechanic.',
      'Here Hard Pity appeared untranslated.',
      'This segment used a completely unrelated phrase.',
    ].join('\n\n'),
  );

  // Calling propagation again now only sees Segment 2 (unlocatable): 0 applied, 1 skipped, NO extra undo entry.
  const historyBeforeNoop = doc.getSnapshot().history.length;
  const noopResult = doc.propagateConsistencyFix({
    kind: 'termbase_drift',
    entryId: 'tb-pity',
    source: '大保底',
    expectedTarget: 'Hard Pity',
    entryKind: 'community_term',
  });
  assert.equal(noopResult.applied, 0);
  assert.equal(noopResult.skipped, 1);
  assert.equal(doc.getSnapshot().history.length, historyBeforeNoop);

  // Single undo restores both segment 0 and segment 1 together.
  doc.undo();
  assert.equal(doc.getSnapshot().draft.target, target);
  doc.dispose();
});

test('propagation guards against replacing an old substring nested inside the chosen rendering', () => {
  const draft = makeDraft(
    [
      '《无音区》位于山谷中。',
      '《无音区》再次出现。',
    ].join('\n\n'),
    [
      '"Tacet Field" lies in the valley.',
      '"Field" appears inside Tacet Field.',
    ].join('\n\n'),
    'en',
  );

  const plan = planConsistencyPropagation(draft, {
    kind: 'source_rendering_inconsistency',
    source: '无音区',
    chosenTarget: 'Tacet Field',
  });

  // In segment 1, `"Field"` is outside `Tacet Field` while the second `Field` is inside `Tacet Field`,
  // so only the standalone `"Field"` is replaced and `Tacet Field` is never corrupted to `Tacet Tacet Field`.
  assert.equal(plan.patches.length, 1);
  assert.equal(plan.patches[0].docSpan.start, draft.target.indexOf('"Field"') + 1);
});

test('collectSessionOfficialTerms and findOfficialTermCollision identify official collisions across review, prompt refs, and lookup without flagging community terms', () => {
  const index = collectSessionOfficialTerms({
    reports: [
      {
        direction: 'en',
        report: {
          request_id: 'r1',
          source_revision: 'a'.repeat(64),
          target_revision: 'b'.repeat(64),
          rule_version: 'review-v2',
          dictionary: { schema_version: '2', source_commit: 'c0ffee', term_count: 1, revision: 'd'.repeat(64) },
          coverage: { evaluated: 1, not_evaluated: 0, rules: ['review.term_pair'] },
          findings: [
            {
              id: '0:2:星声',
              rule_id: 'review.term_pair',
              verdict: 'verified_constraint',
              source_span: { start: 0, end: 2, text: '星声' },
              target_span: null,
              candidates: [{ candidate_id: 'c1', zh: '星声', en: 'Astrite', category: 'item', sources: [] }],
              candidates_truncated: false,
            },
          ],
          truncated: false,
        },
      },
    ],
    documentPromptReference: {
      references: {
        calls: [],
        knowledge_revisions: [],
        truncated: false,
        items: [
          {
            kind: 'locked_term',
            source: '共鸣者',
            zh: '共鸣者',
            en: 'Resonator',
            category: 'lore',
            entity_id: null,
            entity_type: null,
            trust_tier: 'official_authoritative',
            retrieval_channel: null,
            gloss: null,
            call_indexes: [0],
          },
          // Personal user_glossary and memory_reference must NEVER be treated as official terms.
          {
            kind: 'user_glossary',
            source: '大保底',
            zh: '大保底',
            en: 'Hard Pity',
            category: null,
            entity_id: null,
            entity_type: null,
            trust_tier: null,
            retrieval_channel: null,
            gloss: null,
            call_indexes: [0],
          },
        ],
      },
    },
    lookupMatches: [
      { zh: '今汐', en: 'Jinhsi' },
    ],
  });

  // Official hits (exact, case-insensitive, and padded whitespace)
  const hitZh = findOfficialTermCollision({ source: ' 星声 ', direction: 'en' }, index);
  assert.ok(hitZh);
  assert.equal(officialTargetForDirection(hitZh, 'en'), 'Astrite');

  const hitEn = findOfficialTermCollision({ source: 'astrite', direction: 'zh' }, index);
  assert.ok(hitEn);
  assert.equal(officialTargetForDirection(hitEn, 'zh'), '星声');

  const hitLocked = findOfficialTermCollision({ source: '共鸣者', direction: 'en' }, index);
  assert.ok(hitLocked);
  assert.equal(officialTargetForDirection(hitLocked, 'en'), 'Resonator');

  const hitLookup = findOfficialTermCollision({ source: 'Jinhsi', direction: 'zh' }, index);
  assert.ok(hitLookup);
  assert.equal(officialTargetForDirection(hitLookup, 'zh'), '今汐');

  // Non-colliding community term and wrong-direction surface return null
  assert.equal(findOfficialTermCollision({ source: '大保底', direction: 'en' }, index), null);
  assert.equal(findOfficialTermCollision({ source: 'Astrite', direction: 'en' }, index), null);
  assert.equal(findOfficialTermCollision({ source: '小保底', direction: 'en' }, index), null);
});

test('scans a large multi-segment manuscript quickly without O(N^2) blowup', () => {
  const segCount = 150;
  const srcParts = [];
  const tgtParts = [];
  for (let i = 0; i < segCount; i += 1) {
    srcParts.push(`秧秧：第 ${i + 1} 段关于《无冠者》和日常探索的记录文本，用于验证扫描性能与零误报行为。`.repeat(4));
    const speaker = i === 120 ? 'Yanyang' : 'Yangyang';
    tgtParts.push(`${speaker}: Segment ${i + 1} notes on "Crownless" and daily exploration used to verify scan speed.`.repeat(4));
  }
  const draft = makeDraft(srcParts.join('\n\n'), tgtParts.join('\n\n'), 'en');
  const termbase = Array.from({ length: 20 }, (_, i) =>
    makeTermbaseEntry({ id: `tb-${i}`, source: `自建词${i}`, target: `CustomTerm${i}`, direction: 'en' }),
  );

  const t0 = performance.now();
  const scan = scanConsistencyLqa(draft, { termbaseEntries: termbase });
  const elapsedMs = performance.now() - t0;

  assert.equal(scan.scannedSegments, segCount);
  assert.equal(scan.inconsistencies.length, 1);
  assert.equal(scan.inconsistencies[0].source, '秧秧');
  assert.equal(elapsedMs < 100, true, `expected fast scan (<100ms), got ${elapsedMs.toFixed(2)}ms`);
});
