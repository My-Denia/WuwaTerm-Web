import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '../lib/long-review.ts';
import { RuntimeStore } from '../lib/runtime-store.ts';
import { CAPABILITY_DICTIONARY_IDENTITY } from '../lib/semantic-review.js';
import { structurePlan, structureViews } from '../lib/structure-layer.ts';
import { scalarOffset } from '../lib/workbench-model.ts';
import { proxyDictionaryRequest, proxyTermsRequest } from '../lib/wuwaterm-proxy.js';
import { createPool, fixtureEnvironment } from './helpers/pool-fixture.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

const POOL = {
  status: 'available',
  translation_enabled: true,
  terms: { used: 0, limit: 100, remaining: 100 },
  translations: { used: 0, limit: 100, remaining: 100 },
  characters: { used: 0, limit: 10000, remaining: 10000 },
  reviews: { used: 0, limit: 60, remaining: 60 },
  reset_at: '2099-01-01T00:00:00Z',
};

test('structurePlan and structureViews reuse contentHash and cache structureUnits per draft object', () => {
  const s1 = '获得 3 个声骸。';
  const t1 = 'Obtain 3 Echoes.';
  const s2a = '甲'.repeat(1100);
  const s2b = `${'乙'.repeat(1100)}前往{0}。`;
  const t2a = 'a'.repeat(1100);
  const t2b = `${'b'.repeat(1100)} Go to {0}.`;
  const s2 = `${s2a}\n\n${s2b}`;
  const t2 = `${t2a}\n\n${t2b}`;
  const source = `${s1}\n\n${s2}`;
  const target = `${t1}\n\n${t2}`;
  const s2Start = Array.from(`${s1}\n\n`).length;
  const t2Start = Array.from(`${t1}\n\n`).length;
  const alignments = [
    {
      source: { start: scalarOffset(0), end: scalarOffset(Array.from(s1).length), text: s1 },
      target: { start: scalarOffset(0), end: scalarOffset(Array.from(t1).length), text: t1 },
    },
    {
      source: { start: scalarOffset(s2Start), end: scalarOffset(Array.from(source).length), text: s2 },
      target: { start: scalarOffset(t2Start), end: scalarOffset(Array.from(target).length), text: t2 },
    },
  ];

  let alignmentReads = 0;
  const draft = {
    source,
    target,
    direction: 'en',
    get alignments() {
      alignmentReads += 1;
      return alignments;
    },
  };

  const plan = structurePlan(draft);
  assert.equal(alignmentReads, 1);
  assert.equal(plan.items[0].key, `${contentHash(s1)}:${contentHash(t1)}`);
  assert.equal(plan.items.length, 3);
  assert.equal(plan.items[1].key, `${contentHash(s2a)}:${contentHash(t2a)}`);
  assert.equal(plan.items[2].key, `${contentHash(s2b)}:${contentHash(t2b)}`);

  // Repeated structurePlan / structureViews on the same draft hit the WeakMap cache.
  const plan2 = structurePlan(draft);
  assert.deepEqual(plan2, plan);
  assert.equal(alignmentReads, 1);

  const structure = {
    phase: 'done',
    results: {
      [plan.items[0].key]: {
        findings: [{ rule_id: 'number_missing', source_span: { start: 3, end: 4, text: '3' }, target_span: null }],
        omitted: 0,
        layout: { source_paragraphs: 1, target_paragraphs: 1, source_lines: 1, target_lines: 1 },
      },
    },
    skipped: 0,
    checks: ['numbers'],
    error: null,
  };
  const views = structureViews(draft, structure);
  assert.equal(alignmentReads, 1);
  assert.equal(views[0].result?.findings.length, 1);

  // A distinct draft object misses the WeakMap cache and recomputes while keeping matching keys.
  const cloned = { source, target, direction: 'en', alignments };
  assert.deepEqual(structurePlan(cloned).items, plan.items);
});

test('schedulePoolRefresh coalesces rapid post-lookup refreshes and yields to immediate refreshPool', async () => {
  let poolCalls = 0;
  let remaining = 100;
  const store = new RuntimeStore({
    poolRefreshCoalesceMs: 25,
    fetch: async (path) => {
      assert.equal(path, '/api/pool');
      poolCalls += 1;
      return json({ ...POOL, terms: { used: 100 - remaining, limit: 100, remaining } });
    },
  });
  try {
    store.start();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(poolCalls, 1);

    // Burst of three lookups coalesces into one trailing /api/pool refresh.
    remaining = 97;
    store.schedulePoolRefresh();
    store.schedulePoolRefresh();
    store.schedulePoolRefresh();
    assert.equal(poolCalls, 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(poolCalls, 2);
    assert.equal(store.getSnapshot().pool.kind, 'success');
    assert.equal(store.getSnapshot().pool.data.terms.remaining, 97);

    // Manual/immediate refreshPool cancels any pending coalesced timer so only one request fires.
    remaining = 96;
    store.schedulePoolRefresh();
    store.refreshPool();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(poolCalls, 3);
    assert.equal(store.getSnapshot().pool.data.terms.remaining, 96);
  } finally {
    store.cancelScheduledPoolRefresh();
  }

  const off = new RuntimeStore({
    pool: false,
    poolRefreshCoalesceMs: 10,
    fetch: async () => { throw new Error('unexpected pool fetch'); },
  });
  off.schedulePoolRefresh();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(off.getSnapshot().pool.kind, 'off');
  off.cancelScheduledPoolRefresh();
});

test('proxyTermsRequest caches validated 200 responses with 60s TTL, revision invalidation, and 256-entry bound', async () => {
  const DB = createPool();
  try {
    const env = fixtureEnvironment(DB);
    let clock = 1_700_000_000_000;
    let dictRev = 'a'.repeat(64);
    let upstreamTermsCalls = 0;
    let upstreamDictCalls = 0;

    const fetchImpl = async (url) => {
      const path = url.pathname.replace('/wuwaterm-api/', '');
      if (path === 'v1/capabilities') {
        return json({ api_version: 'v1', capabilities: [CAPABILITY_DICTIONARY_IDENTITY], request_id: 'req-caps' });
      }
      if (path === 'v1/dictionary') {
        upstreamDictCalls += 1;
        return json({
          revision: dictRev,
          schema_version: '2',
          source_commit: 'rev-commit',
          source_game_version: '3.7.0',
          term_count: 100,
          request_id: `req-dict-${upstreamDictCalls}`,
        });
      }
      if (path === 'v1/terms') {
        upstreamTermsCalls += 1;
        const q = url.searchParams.get('q');
        return json({
          query: q,
          matches: [{ zh: q, en: `Term:${q}:${upstreamTermsCalls}`, category: 'item', score: 100, reason: 'exact' }],
          request_id: `req-terms-${upstreamTermsCalls}`,
        });
      }
      throw new Error(`unexpected path: ${path}`);
    };

    // Prime dictionaryCache with dictRev.
    const dict1 = await proxyDictionaryRequest({ environment: env, fetchImpl, now: () => clock });
    assert.equal(dict1.status, 200);

    // First term lookup hits upstream and debits terms_used.
    DB.prepare('UPDATE shared_pool SET second_key = second_key - 5 WHERE id = 1').first();
    const r1 = await proxyTermsRequest({ environment: env, query: '今汐', fetchImpl, now: () => clock });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('cache-control'), 'no-store');
    assert.equal(r1.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(r1.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    assert.equal((await r1.json()).request_id, 'req-terms-1');
    assert.equal(upstreamTermsCalls, 1);
    assert.equal(DB.row().terms_used, 1);

    // Normalized query (' 今汐 ') within 60s TTL hits cache with 0 upstream calls and 0 quota debit.
    clock += 30_000;
    const r2 = await proxyTermsRequest({ environment: env, query: ' 今汐 ', fetchImpl, now: () => clock });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('cache-control'), 'no-store');
    assert.equal(r2.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    assert.equal((await r2.json()).request_id, 'req-terms-1');
    assert.equal(upstreamTermsCalls, 1);
    assert.equal(DB.row().terms_used, 1);

    // Updating dictionary revision invalidates cached terms immediately.
    dictRev = 'b'.repeat(64);
    DB.prepare('UPDATE shared_pool SET second_key = second_key - 5 WHERE id = 1').first();
    const dict2 = await proxyDictionaryRequest({ environment: env, fetchImpl, now: () => clock, forceRefresh: true });
    assert.equal(dict2.status, 200);

    DB.prepare('UPDATE shared_pool SET second_key = second_key - 5 WHERE id = 1').first();
    const r3 = await proxyTermsRequest({ environment: env, query: '今汐', fetchImpl, now: () => clock });
    assert.equal(r3.status, 200);
    assert.equal((await r3.json()).request_id, 'req-terms-2');
    assert.equal(upstreamTermsCalls, 2);
    assert.equal(DB.row().terms_used, 2);

    // Expiring 60s TTL refreshes from upstream.
    clock += 60_001;
    DB.prepare('UPDATE shared_pool SET second_key = second_key - 5 WHERE id = 1').first();
    const r4 = await proxyTermsRequest({ environment: env, query: '今汐', fetchImpl, now: () => clock });
    assert.equal(r4.status, 200);
    assert.equal((await r4.json()).request_id, 'req-terms-3');
    assert.equal(upstreamTermsCalls, 3);

    // Bounded to 256 entries (LRU eviction): filling 256 new keys evicts '今汐'.
    for (let i = 0; i < 256; i += 1) {
      DB.prepare('UPDATE shared_pool SET second_key = 0, minute_key = 0, upstream_used = 0, terms_used = 0 WHERE id = 1').first();
      const res = await proxyTermsRequest({ environment: env, query: `k-${i}`, fetchImpl, now: () => clock });
      assert.equal(res.status, 200);
    }
    const callsAfterFill = upstreamTermsCalls;
    DB.prepare('UPDATE shared_pool SET second_key = 0, minute_key = 0, upstream_used = 0, terms_used = 0 WHERE id = 1').first();
    const evicted = await proxyTermsRequest({ environment: env, query: '今汐', fetchImpl, now: () => clock });
    assert.equal(evicted.status, 200);
    assert.equal(upstreamTermsCalls, callsAfterFill + 1);
  } finally {
    DB.close();
  }
});

test('proxyTermsRequest never caches upstream errors or schema-mismatch responses', async () => {
  const DB = createPool();
  try {
    const env = fixtureEnvironment(DB);
    let clock = 1_700_000_000_000;
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        return json({ error: { code: 'internal', message: 'boom' }, request_id: 'req-err' }, 503);
      }
      if (calls === 2) {
        return json({ query: '今汐', matches: [], request_id: 'req-bad', unexpected: true }, 200);
      }
      return json({
        query: '今汐',
        matches: [{ zh: '今汐', en: 'Jinhsi', category: 'character', score: 100, reason: 'exact' }],
        request_id: 'req-ok',
      }, 200);
    };

    const e1 = await proxyTermsRequest({ environment: env, query: '今汐', fetchImpl, now: () => clock });
    assert.equal(e1.status, 503);
    DB.prepare('UPDATE shared_pool SET second_key = second_key - 5 WHERE id = 1').first();
    const e2 = await proxyTermsRequest({ environment: env, query: '今汐', fetchImpl, now: () => clock });
    assert.equal(e2.status, 502);
    assert.equal((await e2.json()).reason, 'upstream_schema_mismatch');
    DB.prepare('UPDATE shared_pool SET second_key = second_key - 5 WHERE id = 1').first();
    const ok = await proxyTermsRequest({ environment: env, query: '今汐', fetchImpl, now: () => clock });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).request_id, 'req-ok');
    assert.equal(calls, 3);
  } finally {
    DB.close();
  }
});
