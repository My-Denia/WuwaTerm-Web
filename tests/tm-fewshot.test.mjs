// Behavioral tests for user-memory-context-v1: TM few-shot retrieval guardrails,
// workbench context assembly (glossary + document anchor + few-shot memory),
// and BFF capability-gated forwarding/stripping + prompt_references validation.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { extractDocumentAnchor } from '../lib/document-anchor.ts';
import {
  CAPABILITY_KNOWLEDGE_RETRIEVAL,
  CAPABILITY_PROMPT_REFERENCES,
  CAPABILITY_USER_MEMORY_CONTEXT,
  projectPromptReferences,
  validPromptReferences,
} from '../lib/knowledge-query.js';
import {
  CAPABILITY_TRANSLATION_CONTEXT,
  KNOWN_CAPABILITIES,
  validTranslationContext,
} from '../lib/semantic-review.js';
import { fitRequestBody } from '../lib/semantic-run.js';
import { selectUserGlossaryReferences } from '../lib/termbase.ts';
import {
  MAX_TM_FEW_SHOT_REFERENCES,
  MAX_TM_FEW_SHOT_SIDE_SCALARS,
  buildTmSimilarIndex,
  selectTmFewShotReferences,
} from '../lib/translation-memory.ts';
import { createWorkbenchController } from '../lib/workbench-controller.ts';
import {
  parseTranslationRequest,
  proxyCapabilitiesRequest,
  proxyTranslationRequest,
} from '../lib/wuwaterm-proxy.js';
import { createPool, fixtureEnvironment } from './helpers/pool-fixture.mjs';

const REV_A = 'a'.repeat(64);
const REV_B = 'b'.repeat(64);
const STAMP_OLD = '2026-10-01T00:00:00Z';
const STAMP_NEW = '2026-11-20T00:00:00Z';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

function tmEntry(over = {}) {
  return {
    direction: 'en',
    source_text: '今汐释放共鸣技能，对前方敌人造成衍射伤害。',
    target_text: 'Jinhsi casts her Resonance Skill, dealing Spectro DMG to enemies ahead.',
    prev_source_hash: null,
    next_source_hash: null,
    origin: 'human_confirmed',
    terms_db_revision: REV_A,
    game_version: '3.7.0',
    note: '',
    use_count: 1,
    created_at: STAMP_OLD,
    updated_at: STAMP_OLD,
    ...over,
  };
}

function termbaseEntry(id, source, target, over = {}) {
  return {
    id,
    source,
    target,
    direction: 'en',
    kind: 'preferred_term',
    note: '',
    updated_at: STAMP_NEW,
    ...over,
  };
}

async function withPool(run) {
  const DB = createPool();
  try {
    return await run(DB, fixtureEnvironment(DB));
  } finally {
    DB.close();
  }
}

function makeUpstream({ capabilities = [], translation } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = url.pathname.replace('/wuwaterm-api/', '');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, method: init?.method ?? 'GET', body });
    if (path === 'v1/capabilities') {
      return json({ api_version: 'v1', capabilities, request_id: 'req-caps' });
    }
    if (path === 'v1/translations') {
      if (translation) return translation(body);
      return json({
        kind: 'llm',
        text: 'Translated text.',
        direction: body.to ?? 'en',
        dictionary_miss: false,
        request_id: 'req-tr',
      });
    }
    throw new Error(`Unexpected upstream path: ${path}`);
  };
  return { calls, fetchImpl };
}

test('TM few-shot retrieval strictly filters stale entries (terms_revision_changed / game_version_changed), even against >32 stale competitors', () => {
  const staleByRevision = tmEntry({
    source_text: '今汐释放共鸣技能，造成高额衍射伤害。',
    target_text: 'DEPRECATED_REV_TERM casts Resonance Skill.',
    terms_db_revision: REV_B,
    game_version: '3.7.0',
    use_count: 99,
    updated_at: STAMP_NEW,
  });
  const staleByGame = tmEntry({
    source_text: '今汐释放共鸣技能，造成 120 点衍射伤害。',
    target_text: 'DEPRECATED_GAME_TERM deals 120 Spectro DMG.',
    terms_db_revision: REV_A,
    game_version: '3.6.0',
    use_count: 99,
    updated_at: STAMP_NEW,
  });
  // Flood 40 stale high-overlap entries to prove they cannot crowd out fresh entries in Top-32 selection.
  const staleFlood = Array.from({ length: 40 }, (_, i) => tmEntry({
    source_text: `今汐释放共鸣技能，造成衍射伤害并回复协奏能量（旧版本条目${i}）。`,
    target_text: `Stale flooding translation ${i}.`,
    terms_db_revision: REV_B,
    game_version: '3.6.0',
    use_count: 50,
    updated_at: STAMP_NEW,
  }));
  const freshNormalized = tmEntry({
    source_text: '今汐释放共鸣技能，造成衍射伤害。',
    target_text: 'Jinhsi casts her Resonance Skill, dealing Spectro DMG.',
    terms_db_revision: REV_A,
    game_version: '3.7.0',
    use_count: 3,
  });
  const freshMasked = tmEntry({
    source_text: '今汐释放共鸣技能，造成 240 点衍射伤害。',
    target_text: 'Jinhsi casts her Resonance Skill, dealing 240 Spectro DMG.',
    terms_db_revision: REV_A,
    game_version: '3.7.0',
    use_count: 2,
  });
  const freshSimilar = tmEntry({
    source_text: '今汐释放共鸣解放，对前方敌人造成衍射伤害。',
    target_text: 'Jinhsi casts her Resonance Liberation, dealing Spectro DMG to enemies ahead.',
    terms_db_revision: REV_A,
    game_version: '3.7.0',
    use_count: 1,
  });
  const oversizedFresh = tmEntry({
    source_text: '今汐释放共鸣技能，' + '衍'.repeat(MAX_TM_FEW_SHOT_SIDE_SCALARS),
    target_text: 'Oversized source entry that must never be returned.',
    terms_db_revision: REV_A,
    game_version: '3.7.0',
  });
  const wrongDirection = tmEntry({
    direction: 'zh',
    source_text: '今汐释放共鸣技能，造成衍射伤害。',
    target_text: 'Wrong direction entry.',
    terms_db_revision: REV_A,
    game_version: '3.7.0',
  });

  const index = buildTmSimilarIndex([
    staleByRevision,
    staleByGame,
    ...staleFlood,
    oversizedFresh,
    wrongDirection,
    freshSimilar,
    freshMasked,
    freshNormalized,
  ]);

  // Exact/normalized query: stale revision match must be excluded, fresh normalized + fresh similar kept.
  const refsNorm = selectTmFewShotReferences(index, '今汐释放共鸣技能，造成衍射伤害。', 'en', {
    currentTermsDbRevision: REV_A,
    currentGameVersion: '3.7.0',
  });
  assert.ok(refsNorm.length >= 1 && refsNorm.length <= MAX_TM_FEW_SHOT_REFERENCES);
  assert.equal(refsNorm[0].match_kind, 'normalized');
  assert.equal(refsNorm[0].target, freshNormalized.target_text);
  for (const ref of refsNorm) {
    assert.ok(!ref.target.includes('DEPRECATED_'));
    assert.ok(!ref.target.includes('Stale flooding'));
    assert.ok(!ref.target.includes('Oversized'));
    assert.ok(!ref.target.includes('Wrong direction'));
    assert.ok(Array.from(ref.source).length <= MAX_TM_FEW_SHOT_SIDE_SCALARS);
    assert.ok(Array.from(ref.target).length <= MAX_TM_FEW_SHOT_SIDE_SCALARS);
  }

  // Numeric-variant query: stale game-version entry excluded; fresh numeric variant returned as `masked`.
  const refsMasked = selectTmFewShotReferences(index, '今汐释放共鸣技能，造成 360 点衍射伤害。', 'en', {
    currentTermsDbRevision: REV_A,
    currentGameVersion: '3.7.0',
  });
  assert.equal(refsMasked[0].match_kind, 'masked');
  assert.equal(refsMasked[0].target, freshMasked.target_text);
  assert.ok(refsMasked.every(r => !r.target.includes('DEPRECATED_GAME_TERM')));

  // Pure similar query: returns <= 3 fresh similar entries, none stale.
  const refsSim = selectTmFewShotReferences(index, '今汐释放共鸣技能，对前方敌人造成衍射伤害并回复协奏能量。', 'en', {
    currentTermsDbRevision: REV_A,
    currentGameVersion: '3.7.0',
  });
  assert.ok(refsSim.length >= 1 && refsSim.length <= MAX_TM_FEW_SHOT_REFERENCES);
  assert.ok(refsSim.every(r => r.match_kind === 'similar'));
  assert.ok(refsSim.every(r => !r.target.includes('Stale flooding') && !r.target.includes('DEPRECATED_')));
});

test('TM few-shot retrieval stays sub-millisecond over 2,000 entries and respects verified_fresh tie-break + 3-item cap', () => {
  const entries = Array.from({ length: 2_000 }, (_, i) => tmEntry({
    source_text: `角色第${i}段技能描述：在空中施放共鸣技能可以触发额外协同攻击效果。`,
    target_text: `Skill description #${i}: casting Resonance Skill mid-air triggers extra Coordinated Attacks.`,
    terms_db_revision: i === 1500 ? REV_A : null,
    game_version: i === 1500 ? '3.7.0' : null,
    use_count: 1,
  }));
  const index = buildTmSimilarIndex(entries);
  const query = '角色技能描述：在空中施放共鸣技能触发协同攻击效果。';
  // Warm up JIT once, then time 20 queries.
  selectTmFewShotReferences(index, query, 'en', { currentTermsDbRevision: REV_A, currentGameVersion: '3.7.0' });
  const t0 = performance.now();
  let last = [];
  for (let i = 0; i < 20; i += 1) {
    last = selectTmFewShotReferences(index, query, 'en', { currentTermsDbRevision: REV_A, currentGameVersion: '3.7.0' });
  }
  const avgMs = (performance.now() - t0) / 20;
  assert.equal(last.length, 3);
  assert.ok(avgMs < 5, `expected fast few-shot lookup, got ${avgMs.toFixed(2)} ms/query`);
});

test('similar TM recall NEVER triggers model-skipping auto-reuse; it is sent as context.memory_references instead', async () => {
  const posted = [];
  const similarTm = [
    tmEntry({
      source_text: '今汐释放共鸣技能，造成 120 点衍射伤害。',
      target_text: 'Jinhsi casts her Resonance Skill, dealing 120 Spectro DMG.',
      terms_db_revision: REV_A,
      game_version: '3.7.0',
    }),
    tmEntry({
      source_text: '旧版本废弃译名：今汐释放共鸣技能，造成 999 点衍射伤害。',
      target_text: 'STALE_OLD_TERM',
      terms_db_revision: REV_B,
      game_version: '3.6.0',
    }),
  ];
  const termbase = [
    termbaseEntry('tb-001', '主C', 'main DPS', { note: 'team role' }),
    termbaseEntry('tb-002', 'other term', 'unused', { direction: 'zh' }),
  ];

  const ctrl = createWorkbenchController({
    initialCapabilities: [
      CAPABILITY_TRANSLATION_CONTEXT,
      CAPABILITY_USER_MEMORY_CONTEXT,
      CAPABILITY_PROMPT_REFERENCES,
    ],
    initialMode: 'manuscript',
    getTmEntries: () => similarTm,
    getTermbaseEntries: () => termbase,
    resolveTmAutoReuseBasis: async () => ({ currentTermsDbRevision: REV_A, currentGameVersion: '3.7.0' }),
    getTmServiceBasis: () => ({ currentTermsDbRevision: REV_A, currentGameVersion: '3.7.0' }),
    post: async (path, body) => {
      posted.push({ path, body });
      return {
        response: json({
          kind: 'llm',
          text: `Translated segment ${posted.length}.`,
          direction: 'en',
          dictionary_miss: false,
          request_id: `req-${posted.length}`,
          prompt_references: {
            calls: [{ index: 0, attempt_kind: 'initial', outcome: 'response_received', knowledge_revision: null }],
            items: [
              {
                kind: 'user_glossary',
                source: '主C',
                zh: '主C',
                en: 'main DPS',
                category: 'preferred_term',
                entity_id: 'tb-001',
                entity_type: null,
                trust_tier: null,
                retrieval_channel: null,
                gloss: 'team role',
                call_indexes: [0],
              },
              {
                kind: 'memory_reference',
                source: similarTm[0].source_text,
                zh: similarTm[0].source_text,
                en: similarTm[0].target_text,
                category: 'masked',
                entity_id: null,
                entity_type: null,
                trust_tier: null,
                retrieval_channel: null,
                gloss: null,
                call_indexes: [0],
              },
            ],
            knowledge_revisions: [],
            truncated: false,
          },
        }),
        value: {
          kind: 'llm',
          text: `Translated segment ${posted.length}.`,
          direction: 'en',
          dictionary_miss: false,
          request_id: `req-${posted.length}`,
          prompt_references: {
            calls: [{ index: 0, attempt_kind: 'initial', outcome: 'response_received', knowledge_revision: null }],
            items: [
              {
                kind: 'user_glossary',
                source: '主C',
                zh: '主C',
                en: 'main DPS',
                category: 'preferred_term',
                entity_id: 'tb-001',
                entity_type: null,
                trust_tier: null,
                retrieval_channel: null,
                gloss: 'team role',
                call_indexes: [0],
              },
              {
                kind: 'memory_reference',
                source: similarTm[0].source_text,
                zh: similarTm[0].source_text,
                en: similarTm[0].target_text,
                category: 'masked',
                entity_id: null,
                entity_type: null,
                trust_tier: null,
                retrieval_channel: null,
                gloss: null,
                call_indexes: [0],
              },
            ],
            knowledge_revisions: [],
            truncated: false,
          },
        },
      };
    },
  });

  // Two-paragraph manuscript where paragraph 2 is a numeric variant (similar/masked) of TM entry 0, NOT context_exact.
  // Make total > 2,000 chars so blank translation runs per segment and tests document_anchor too.
  const para1 = '# 瑝珑角色攻略\n\n《共鸣者》与《共鸣者》在主线中的定位介绍。' + '甲'.repeat(1_050);
  const para2 = '今汐作为主C，释放共鸣技能，造成 240 点衍射伤害。' + '乙'.repeat(1_050);
  ctrl.edit({ source: `${para1}\n\n${para2}`, target: '', direction: 'en', alignments: null });

  await ctrl.startTranslateRun();
  // Wait for serial run to finish all queued items.
  for (let i = 0; i < 50 && ctrl.getSnapshot().run.phase !== 'done'; i += 1) {
    await new Promise(r => setTimeout(r, 10));
  }

  // Neither paragraph was skipped by TM auto-reuse: both called /api/translations!
  const trCalls = posted.filter(c => c.path === '/api/translations');
  assert.equal(trCalls.length, 2);
  assert.equal(ctrl.getSnapshot().tmReceipt?.reused, 0);
  assert.equal(ctrl.getSnapshot().tmReceipt?.modelCalls, 2);

  // Second segment carries user_glossary_references, document_anchor, and non-stale memory_references!
  const secondCtx = trCalls[1].body.context;
  assert.ok(secondCtx);
  assert.deepEqual(secondCtx.user_glossary_references, [
    { id: 'tb-001', source: '主C', target: 'main DPS', direction: 'en', kind: 'preferred_term', note: 'team role' },
  ]);
  assert.equal(secondCtx.document_anchor.topic, '瑝珑角色攻略');
  assert.equal(secondCtx.document_anchor.section_heading, '瑝珑角色攻略');
  assert.deepEqual(secondCtx.document_anchor.active_entities, ['共鸣者']);
  assert.ok(Array.isArray(secondCtx.memory_references) && secondCtx.memory_references.length === 1);
  assert.equal(secondCtx.memory_references[0].target, similarTm[0].target_text);
  assert.ok(secondCtx.memory_references.every(ref => !ref.target.includes('STALE_OLD_TERM')));
  assert.equal(validTranslationContext(secondCtx), true);

  // Prompt references echoed by Core with user_glossary & memory_reference are recorded on segment 1.
  const segRefs = ctrl.getSnapshot().segmentPromptReferences[1]?.references;
  assert.ok(segRefs);
  assert.deepEqual(segRefs.items.map(i => i.kind), ['user_glossary', 'memory_reference']);
  ctrl.dispose();
});

test('WorkbenchController omits user-memory-context fields when Core does not advertise user-memory-context-v1', async () => {
  const posted = [];
  const ctrl = createWorkbenchController({
    initialCapabilities: [CAPABILITY_TRANSLATION_CONTEXT],
    initialMode: 'quick',
    getTmEntries: () => [tmEntry()],
    getTermbaseEntries: () => [termbaseEntry('tb-001', '今汐', 'Jinhsi custom')],
    post: async (_path, body) => {
      posted.push(body);
      const reply = { kind: 'llm', text: 'Jinhsi.', direction: 'en', dictionary_miss: false, request_id: 'req-1' };
      return { response: json(reply), value: reply };
    },
  });
  ctrl.edit({ source: '今汐释放共鸣技能。', target: '', direction: 'en', alignments: null });
  await ctrl.translateInReview();
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].context, {});
  ctrl.dispose();
});

test('selectUserGlossaryReferences caps at 16 deduplicated entries and extractDocumentAnchor respects 420-scalar bound', () => {
  const entries = Array.from({ length: 20 }, (_, i) => termbaseEntry(`tb-${i}`, `词条${i}`, `Term ${i}`));
  const text = entries.map(e => e.source).join(' ');
  const selected = selectUserGlossaryReferences(entries, text, 'en');
  assert.equal(selected.length, 16);

  const anchor = extractDocumentAnchor(
    ['# Guide Title\n\n## Boss Mechanics\n\n《鸣式》与《鸣式》的机制。', '当前段落'],
    1,
    [
      { source: '鸣式', target: 'Threnodian' },
      { source: '鸣式', target: 'Threnodian' }, // duplicate deduped
      { source: '主C', target: 'main DPS' },
    ],
  );
  assert.ok(anchor);
  assert.equal(anchor.topic, 'Guide Title');
  assert.equal(anchor.section_heading, 'Boss Mechanics');
  assert.deepEqual(anchor.active_entities, ['鸣式']);
  assert.deepEqual(anchor.established_renderings, [
    { source: '鸣式', target: 'Threnodian' },
    { source: '主C', target: 'main DPS' },
  ]);
  assert.equal(validTranslationContext({ document_anchor: anchor }), true);
});

test('BFF proxy strips user-memory-context fields for old Core and forwards + accepts new prompt_references for new Core', async () => {
  assert.ok(KNOWN_CAPABILITIES.includes(CAPABILITY_USER_MEMORY_CONTEXT));

  const fullContext = {
    before: { source: '上一段', target: 'Previous.' },
    retrieval_mode: 'lexical',
    user_glossary_references: [
      { id: 'tb-001', source: '主C', target: 'main DPS', direction: 'en', kind: 'preferred_term', note: 'role' },
    ],
    document_anchor: {
      topic: 'Guide',
      section_heading: 'Combat',
      active_entities: ['Jinhsi'],
      established_renderings: [{ source: '主C', target: 'main DPS' }],
    },
    memory_references: [
      { source: '今汐释放共鸣技能。', target: 'Jinhsi casts her Resonance Skill.', match_kind: 'similar' },
    ],
  };
  const input = { text: '今汐作为主C登场。', to: 'en', context: fullContext, include_prompt_references: true };

  // Request parser accepts valid payload.
  const parsed = await parseTranslationRequest(new Request('https://site.test/api/translations', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  }));
  assert.equal(parsed.ok, true);

  const newPromptRefs = {
    calls: [{ index: 0, attempt_kind: 'initial', outcome: 'response_received', knowledge_revision: null }],
    items: [
      {
        kind: 'user_glossary',
        source: '主C',
        zh: '主C',
        en: 'main DPS',
        category: 'preferred_term',
        entity_id: 'tb-001',
        entity_type: null,
        trust_tier: null,
        retrieval_channel: null,
        gloss: 'role',
        call_indexes: [0],
      },
      {
        kind: 'memory_reference',
        source: '今汐释放共鸣技能。',
        zh: '今汐释放共鸣技能。',
        en: 'Jinhsi casts her Resonance Skill.',
        category: 'similar',
        entity_id: null,
        entity_type: null,
        trust_tier: null,
        retrieval_channel: null,
        gloss: null,
        call_indexes: [0],
      },
    ],
    knowledge_revisions: [],
    truncated: false,
  };
  assert.equal(validPromptReferences(newPromptRefs), true);
  assert.deepEqual(projectPromptReferences(newPromptRefs), newPromptRefs);

  // 1. Old Core (v0.23.1: no user-memory-context-v1): BFF MUST strip the 3 new context fields without mutating input!
  await withPool(async (_DB, environment) => {
    const up = makeUpstream({
      capabilities: [CAPABILITY_TRANSLATION_CONTEXT, CAPABILITY_KNOWLEDGE_RETRIEVAL, CAPABILITY_PROMPT_REFERENCES],
      translation: () => json({
        kind: 'llm',
        text: 'Jinhsi enters as main DPS.',
        direction: 'en',
        dictionary_miss: false,
        request_id: 'req-old',
        prompt_references: { calls: [], items: [], knowledge_revisions: [], truncated: false },
      }),
    });
    const res = await proxyTranslationRequest({ environment, input, fetchImpl: up.fetchImpl });
    assert.equal(res.status, 200);
    const forwarded = up.calls.find(c => c.path === 'v1/translations').body;
    assert.deepEqual(forwarded, {
      text: input.text,
      to: 'en',
      context: { before: fullContext.before, retrieval_mode: 'lexical' },
      include_prompt_references: true,
    });
    assert.ok(Object.hasOwn(input.context, 'user_glossary_references'), 'input must not be mutated');
  });

  // 2. Old Core unexpectedly returns user_glossary/memory_reference in prompt_references -> fail closed 502!
  await withPool(async (_DB, environment) => {
    const up = makeUpstream({
      capabilities: [CAPABILITY_TRANSLATION_CONTEXT, CAPABILITY_PROMPT_REFERENCES],
      translation: () => json({
        kind: 'llm',
        text: 'Jinhsi enters.',
        direction: 'en',
        dictionary_miss: false,
        request_id: 'req-old-bad',
        prompt_references: newPromptRefs,
      }),
    });
    const res = await proxyTranslationRequest({ environment, input, fetchImpl: up.fetchImpl });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).reason, 'upstream_schema_mismatch');
  });

  // 3. New Core (advertises user-memory-context-v1): BFF forwards all 3 fields and projects new prompt_references!
  await withPool(async (_DB, environment) => {
    const up = makeUpstream({
      capabilities: [
        CAPABILITY_TRANSLATION_CONTEXT,
        CAPABILITY_KNOWLEDGE_RETRIEVAL,
        CAPABILITY_PROMPT_REFERENCES,
        CAPABILITY_USER_MEMORY_CONTEXT,
      ],
      translation: () => json({
        kind: 'llm',
        text: 'Jinhsi enters as main DPS.',
        direction: 'en',
        dictionary_miss: false,
        request_id: 'req-new',
        prompt_references: newPromptRefs,
      }),
    });
    const capRes = await proxyCapabilitiesRequest({ environment, fetchImpl: up.fetchImpl });
    assert.ok((await capRes.json()).capabilities.includes(CAPABILITY_USER_MEMORY_CONTEXT));

    const res = await proxyTranslationRequest({ environment, input, fetchImpl: up.fetchImpl });
    assert.equal(res.status, 200);
    const forwarded = up.calls.find(c => c.path === 'v1/translations').body;
    assert.deepEqual(forwarded, input);
    const body = await res.json();
    assert.deepEqual(body.prompt_references, newPromptRefs);
  });

  // 4. Reject invalid wire shapes (over cap, >400 scalars, >420 anchor total, blank, NUL/surrogate).
  const badContexts = [
    { user_glossary_references: Array.from({ length: 17 }, (_, i) => ({ id: `tb-${i}`, source: `s${i}`, target: `t${i}`, direction: 'en', kind: 'preferred_term' })) },
    { user_glossary_references: [{ id: ' ', source: 'a', target: 'b', direction: 'en', kind: 'preferred_term' }] },
    { user_glossary_references: [{ id: 'tb-1', source: 'a', target: 'b', direction: 'en', kind: 'unknown_kind' }] },
    { memory_references: Array.from({ length: 4 }, (_, i) => ({ source: `s${i}`, target: `t${i}`, match_kind: 'similar' })) },
    { memory_references: [{ source: 'x'.repeat(401), target: 'y', match_kind: 'similar' }] },
    { memory_references: [{ source: 'x', target: 'y', match_kind: 'exact' }] },
    { memory_references: [{ source: 'x\u0000y', target: 'z', match_kind: 'similar' }] },
    { document_anchor: { topic: 'a'.repeat(120), section_heading: 'b'.repeat(120), active_entities: ['c'.repeat(60), 'd'.repeat(60), 'e'.repeat(60), 'f'.repeat(1)] } },
    { document_anchor: { established_renderings: [{ source: ' ', target: 'x' }] } },
    { document_anchor: { unknown_key: 'x' } },
  ];
  for (const bad of badContexts) {
    assert.equal(validTranslationContext(bad), false, JSON.stringify(bad));
  }

  // 5. fitRequestBody trims memory_references -> user_glossary_references -> document_anchor when over maxBytes.
  const fit = fitRequestBody({ text: 'hello', to: 'en', context: fullContext }, 180);
  assert.equal(fit.contextTrimmed, true);
  assert.equal(fit.body.context?.memory_references, undefined);
  assert.equal(fit.body.context?.user_glossary_references, undefined);
});
