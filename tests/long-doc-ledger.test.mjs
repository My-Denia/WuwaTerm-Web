// Behavioral tests for long-doc-ledger-v1 (Core ADR 0026): the widened document anchor
// wire shape, its BFF validation, and the projection back to the pre-ledger shape for a
// Core that does not advertise the capability.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPABILITY_LONG_DOC_LEDGER,
  CAPABILITY_USER_MEMORY_CONTEXT,
  DOCUMENT_ANCHOR_ENTITY_PROFILE_PRONOUNS,
  DOCUMENT_ANCHOR_RENDERING_AUTHORITIES,
} from '../lib/knowledge-query.js';
import {
  CAPABILITY_TRANSLATION_CONTEXT,
  KNOWN_CAPABILITIES,
  projectDocumentAnchorForCore,
  validTranslationContext,
} from '../lib/semantic-review.js';
import { proxyTranslationRequest } from '../lib/wuwaterm-proxy.js';
import { createPool, fixtureEnvironment } from './helpers/pool-fixture.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

async function withPool(run) {
  const DB = createPool();
  try {
    return await run(fixtureEnvironment(DB));
  } finally {
    DB.close();
  }
}

function makeUpstream({ capabilities = [] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = url.pathname.replace('/wuwaterm-api/', '');
    calls.push({ path, body: init?.body ? JSON.parse(init.body) : undefined });
    if (path === 'v1/capabilities') {
      return json({ api_version: 'v1', capabilities, request_id: 'req-caps' });
    }
    assert.equal(path, 'v1/translations');
    return json({
      kind: 'llm',
      text: 'Translated text.',
      direction: 'en',
      dictionary_miss: false,
      request_id: 'req-tr',
    });
  };
  return { calls, fetchImpl };
}

const pair = (i, side = 10) => ({ source: `source-${i}`.padEnd(side, 's'), target: `target-${i}`.padEnd(side, 't') });

test('long-doc-ledger-v1 is a known capability with the published enums', () => {
  assert.equal(CAPABILITY_LONG_DOC_LEDGER, 'long-doc-ledger-v1');
  assert.ok(KNOWN_CAPABILITIES.includes(CAPABILITY_LONG_DOC_LEDGER));
  assert.deepEqual([...DOCUMENT_ANCHOR_RENDERING_AUTHORITIES], ['human', 'auto']);
  assert.deepEqual([...DOCUMENT_ANCHOR_ENTITY_PROFILE_PRONOUNS], ['', 'he', 'she', 'it', 'they']);
});

test('validTranslationContext accepts the long-doc-ledger anchor at its widened bounds', () => {
  const full = {
    topic: 'Guide',
    section_heading: 'Combat',
    section_path: ['A'.repeat(40), 'B'.repeat(40), 'C'.repeat(40)],
    active_entities: ['Jinhsi'],
    established_renderings: [
      { source: '主C', target: 'main DPS', authority: 'human' },
      { source: '今汐', target: 'Jinhsi', authority: 'auto' },
      { source: '共鸣', target: 'Resonance' },
    ],
    entity_profiles: [
      { name: '今汐', rendering: 'Jinhsi', pronoun: 'she', address: 'Miss' },
      { name: '漂泊者', pronoun: 'they' },
      { name: '无冠者', rendering: 'Crownless', pronoun: 'it', address: '' },
    ],
  };
  assert.equal(validTranslationContext({ document_anchor: full }), true);
  // Empty lists and a bare pair keep their pre-ledger meaning.
  assert.equal(validTranslationContext({
    document_anchor: { section_path: [], entity_profiles: [], established_renderings: [{ source: 'a', target: 'b' }] },
  }), true);
  // Exactly 720 total scalars is accepted: 280 base + 4 x 110 rendering scalars.
  assert.equal(validTranslationContext({
    document_anchor: {
      topic: 'a'.repeat(120),
      section_heading: 'b'.repeat(120),
      active_entities: ['c'.repeat(40)],
      established_renderings: [
        { source: 's'.repeat(55), target: 't'.repeat(55) },
        { source: 'u'.repeat(55), target: 'v'.repeat(55) },
        { source: 'w'.repeat(55), target: 'x'.repeat(55) },
        { source: 'y'.repeat(55), target: 'z'.repeat(55) },
      ],
    },
  }), true);
});

test('validTranslationContext rejects out-of-bounds or malformed long-doc-ledger fields', () => {
  const good = { document_anchor: { section_path: ['A'], entity_profiles: [{ name: '今汐' }] } };
  assert.equal(validTranslationContext(good), true);
  const bad = [
    // section_path: 4 levels, a blank level, a 121-scalar level, >120 scalars in total, NUL, lone surrogate.
    { document_anchor: { section_path: ['A', 'B', 'C', 'D'] } },
    { document_anchor: { section_path: ['A', '  '] } },
    { document_anchor: { section_path: ['A', '\u0085'] } },
    { document_anchor: { section_path: ['A'.repeat(121)] } },
    { document_anchor: { section_path: ['A'.repeat(41), 'B'.repeat(40), 'C'.repeat(40)] } },
    { document_anchor: { section_path: ['A\u0000B'] } },
    { document_anchor: { section_path: ['A\uD800B'] } },
    // section_path shares the 280-scalar base budget with topic, section_heading and active_entities.
    { document_anchor: { topic: 't'.repeat(120), section_heading: 'h'.repeat(120), section_path: ['p'.repeat(41)] } },
    // authority must be one of the published values.
    { document_anchor: { established_renderings: [{ source: 'a', target: 'b', authority: 'model' }] } },
    // established_renderings: 13 items, NUL, lone surrogate, blank side.
    {
      document_anchor: {
        established_renderings: Array.from({ length: 13 }, (_, i) => ({ source: `s${i}`, target: `t${i}` })),
      },
    },
    { document_anchor: { established_renderings: [{ source: 'a\u0000', target: 'b' }] } },
    { document_anchor: { established_renderings: [{ source: 'a\uDC00', target: 'b' }] } },
    { document_anchor: { established_renderings: [{ source: ' ', target: 'b' }] } },
    // entity_profiles: 7 items, >180 scalars in total, blank/NUL/surrogate/oversized name,
    // >60-scalar rendering, unknown pronoun, >24-scalar address.
    {
      document_anchor: {
        entity_profiles: Array.from({ length: 7 }, (_, i) => ({ name: `n${i}` })),
      },
    },
    {
      document_anchor: {
        entity_profiles: Array.from({ length: 6 }, () => ({ name: 'n'.repeat(60) })),
      },
    },
    { document_anchor: { entity_profiles: [{ name: ' ' }] } },
    { document_anchor: { entity_profiles: [{ name: '\u0085' }] } },
    { document_anchor: { entity_profiles: [{ name: 'a\u0000b' }] } },
    { document_anchor: { entity_profiles: [{ name: 'a\uD800b' }] } },
    { document_anchor: { entity_profiles: [{ name: 'n'.repeat(61) }] } },
    { document_anchor: { entity_profiles: [{ name: 'a', rendering: 'r'.repeat(61) }] } },
    { document_anchor: { entity_profiles: [{ name: 'a', pronoun: 'ze' }] } },
    { document_anchor: { entity_profiles: [{ name: 'a', address: 'x'.repeat(25) }] } },
    { document_anchor: { entity_profiles: [{ name: 'a', unknown: 'x' }] } },
    // 721 total scalars: 280 base + 3 x 120 + 81.
    {
      document_anchor: {
        topic: 'a'.repeat(120),
        section_heading: 'b'.repeat(120),
        active_entities: ['c'.repeat(40)],
        established_renderings: [
          { source: 's'.repeat(60), target: 't'.repeat(60) },
          { source: 'u'.repeat(60), target: 'v'.repeat(60) },
          { source: 'w'.repeat(60), target: 'x'.repeat(60) },
          { source: 'y'.repeat(41), target: 'z'.repeat(40) },
        ],
      },
    },
  ];
  for (const value of bad) {
    assert.equal(validTranslationContext(value), false, JSON.stringify(value));
  }
});

test('projectDocumentAnchorForCore keeps the pre-ledger shape, pair cap and scalar budget', () => {
  const counted = {
    topic: 'Guide',
    section_heading: 'Combat',
    section_path: ['Chapter 1', 'Boss'],
    active_entities: ['Jinhsi'],
    established_renderings: Array.from({ length: 12 }, (_, i) => ({ ...pair(i), authority: 'human' })),
    entity_profiles: [{ name: '今汐', rendering: 'Jinhsi', pronoun: 'she', address: 'Miss' }],
  };
  const projected = projectDocumentAnchorForCore(counted);
  assert.deepEqual(Object.keys(projected), ['topic', 'section_heading', 'active_entities', 'established_renderings']);
  assert.equal(projected.established_renderings.length, 6);
  assert.ok(projected.established_renderings.every(item => Object.keys(item).join(',') === 'source,target'));
  // 17 base scalars + 6 x 20 = 137, well inside 420: the pair cap is the binding limit here.
  assert.deepEqual(projected.established_renderings, counted.established_renderings.slice(0, 6).map(({ source, target }) => ({ source, target })));

  const wide = {
    topic: 'Guide',
    section_heading: 'Combat',
    active_entities: ['Jinhsi'],
    established_renderings: Array.from({ length: 5 }, (_, i) => pair(i, 60)),
  };
  // 17 base + 5 x 120 = 617 is a valid long-doc anchor, but only 3 pairs fit under 420.
  assert.equal(validTranslationContext({ document_anchor: wide }), true);
  assert.equal(projectDocumentAnchorForCore(wide).established_renderings.length, 3);

  assert.equal(projectDocumentAnchorForCore(null), null);
  assert.deepEqual(
    projectDocumentAnchorForCore({ section_path: ['Only', 'Path'] }),
    {},
  );
});

test('BFF forwards the long-doc anchor to a long-doc Core and projects it for an older Core', async () => {
  const context = {
    before: { source: '上一段', target: 'Previous.' },
    document_anchor: {
      topic: 'Guide',
      section_path: ['Chapter 1', 'Boss'],
      active_entities: ['Jinhsi'],
      established_renderings: [
        { source: '主C', target: 'main DPS', authority: 'human' },
        ...Array.from({ length: 7 }, (_, i) => pair(i)),
      ],
      entity_profiles: [{ name: '今汐', rendering: 'Jinhsi', pronoun: 'she', address: 'Miss' }],
    },
  };
  const input = { text: '今汐作为主C登场。', to: 'en', context };
  assert.equal(validTranslationContext(context), true);

  // New Core: all long-doc fields are forwarded unchanged.
  await withPool(async (environment) => {
    const up = makeUpstream({
      capabilities: [CAPABILITY_TRANSLATION_CONTEXT, CAPABILITY_USER_MEMORY_CONTEXT, CAPABILITY_LONG_DOC_LEDGER],
    });
    const res = await proxyTranslationRequest({ environment, input, fetchImpl: up.fetchImpl });
    assert.equal(res.status, 200);
    assert.deepEqual(up.calls.find(call => call.path === 'v1/translations').body, input);
  });

  // Old Core (user-memory-context-v1 without long-doc-ledger-v1): the anchor is projected,
  // never dropped, and the input object is not mutated.
  await withPool(async (environment) => {
    let seenCapabilities = false;
    const up = makeUpstream({ capabilities: [CAPABILITY_TRANSLATION_CONTEXT, CAPABILITY_USER_MEMORY_CONTEXT] });
    const res = await proxyTranslationRequest({ environment, input, fetchImpl: up.fetchImpl });
    assert.equal(res.status, 200);
    seenCapabilities = up.calls.some(call => call.path === 'v1/capabilities');
    assert.ok(seenCapabilities);
    const forwarded = up.calls.find(call => call.path === 'v1/translations').body;
    assert.deepEqual(forwarded.context, {
      before: context.before,
      document_anchor: {
        topic: 'Guide',
        active_entities: ['Jinhsi'],
        established_renderings: [
          { source: '主C', target: 'main DPS' },
          ...Array.from({ length: 5 }, (_, i) => pair(i)),
        ],
      },
    });
    assert.ok(Object.hasOwn(input.context.document_anchor, 'section_path'), 'input must not be mutated');
    assert.ok(Object.hasOwn(input.context.document_anchor.established_renderings[0], 'authority'));
  });

  // No user-memory-context-v1: the whole anchor is dropped as before, even with long-doc fields.
  await withPool(async (environment) => {
    const up = makeUpstream({ capabilities: [CAPABILITY_TRANSLATION_CONTEXT] });
    const res = await proxyTranslationRequest({ environment, input, fetchImpl: up.fetchImpl });
    assert.equal(res.status, 200);
    const forwarded = up.calls.find(call => call.path === 'v1/translations').body;
    assert.deepEqual(forwarded.context, { before: context.before });
  });
});
