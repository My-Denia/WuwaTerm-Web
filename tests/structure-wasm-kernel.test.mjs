import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CAPABILITY_STRUCTURE_CHECK,
  STRUCTURE_CHECK_VERSION,
  STRUCTURE_LIMITS,
  validStructureCheckResponse,
} from '../lib/structure-check.js';
import { structurePlan, structureViews } from '../lib/structure-layer.ts';
import {
  STRUCTURE_KERNEL_SOURCE_COMMIT,
  STRUCTURE_KERNEL_VERSION,
  STRUCTURE_KERNEL_WASM_PATH,
  STRUCTURE_KERNEL_WASM_SHA256,
  TEXT_KERNEL_REQUIRED_CAPABILITIES,
  createStructureKernelClient,
  resolveStructureKernelWasmUrl,
} from '../lib/structure-worker-client.ts';
import { confirmTranslationMemoryEntry } from '../lib/translation-memory.ts';
import {
  CONSISTENCY_LQA_VERSION,
  DOCUMENT_ANCHOR_EXTRACT_VERSION,
  STRUCTURED_FORMATS_VERSION,
  loadKernel,
} from '../lib/wasm/index.mjs';
import { createWorkbenchController } from '../lib/workbench-controller.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WASM_PATH = join(ROOT, 'public', 'wasm', 'wuwaterm_text_kernel_wasm.wasm');
const MANIFEST_PATH = join(ROOT, 'public', 'wasm', 'manifest.json');

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

let cachedKernelPromise = null;
function loadLocalTestKernel() {
  cachedKernelPromise ??= loadKernel(readFileSync(WASM_PATH));
  return cachedKernelPromise;
}

class FakeWorker {
  constructor(handler) {
    this.handler = handler;
    this.listeners = new Map();
    this.terminated = false;
    this.messages = [];
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type, event) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  postMessage(data) {
    this.messages.push(data);
    this.handler(data, this);
  }
  terminate() {
    this.terminated = true;
  }
}

test('WASM manifest, committed binary, wrapper files, and pinned client metadata match exact SHA-256', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.name, 'wuwaterm-text-kernel-wasm');
  assert.equal(manifest.source_commit, STRUCTURE_KERNEL_SOURCE_COMMIT);
  assert.equal(manifest.kernel_version, STRUCTURE_KERNEL_VERSION);

  const byName = new Map(manifest.files.map(entry => [entry.name, entry]));
  const targets = [
    ['wuwaterm_text_kernel_wasm.wasm', WASM_PATH],
    ['index.mjs', join(ROOT, 'lib', 'wasm', 'index.mjs')],
    ['index.d.mts', join(ROOT, 'lib', 'wasm', 'index.d.mts')],
  ];
  for (const [name, filePath] of targets) {
    const entry = byName.get(name);
    assert.ok(entry, `manifest must declare ${name}`);
    const bytes = readFileSync(filePath);
    assert.equal(bytes.length, entry.size, `${name} byte size must match manifest`);
    assert.equal(sha256(bytes), entry.sha256, `${name} sha256 must match manifest`);
  }
  assert.equal(byName.get('wuwaterm_text_kernel_wasm.wasm').sha256, STRUCTURE_KERNEL_WASM_SHA256);
});

test('real WASM kernel 0.3.0 advertises all capabilities and runs structure-check, structured-formats, rfc4180, consistency-lqa, and anchor-extract', async () => {
  const kernel = await loadLocalTestKernel();
  const ver = kernel.version();
  assert.equal(ver.version, STRUCTURE_KERNEL_VERSION);
  assert.equal(ver.segment_limit, 1800);
  assert.equal(ver.structured_formats_version, STRUCTURED_FORMATS_VERSION);
  assert.equal(ver.consistency_lqa_version, CONSISTENCY_LQA_VERSION);
  assert.equal(ver.document_anchor_extract_version, DOCUMENT_ANCHOR_EXTRACT_VERSION);
  for (const cap of TEXT_KERNEL_REQUIRED_CAPABILITIES) {
    assert.ok(ver.capabilities.includes(cap), `missing capability ${cap}`);
  }

  // structured-formats-v1 & RFC 4180
  const srtRaw = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\n今汐\r\n';
  const parsedSrt = kernel.formatsParse({ raw: srtRaw, kind: 'srt', filename: 'ep01.srt', include_srt_metrics: true });
  assert.equal(parsedSrt.ok, true);
  assert.equal(parsedSrt.data.source, '今汐');
  assert.equal(parsedSrt.data.srt_metrics?.[0]?.duration_ms, 2500);
  const exportedSrt = kernel.formatsExport({ raw: srtRaw, kind: 'srt', filename: 'ep01.srt', target: 'Jinhsi' });
  assert.equal(exportedSrt.ok, true);
  assert.equal(exportedSrt.data.content, '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\nJinhsi\r\n');
  const validated = kernel.formatsValidateSlots({
    raw: srtRaw,
    kind: 'srt',
    target: 'Jinhsi',
    expected_raw_sha256: parsedSrt.data.raw_sha256,
    expected_source_slots_sha256: parsedSrt.data.source_slots_sha256,
  });
  assert.equal(validated.ok, true);
  assert.equal(validated.data.valid, true);

  const formattedCsv = kernel.rfc4180FormatRows({
    rows: [['source', 'target'], ['主C', 'Main DPS, "Carry"']],
    delimiter: ',',
    eol: '\r\n',
    include_bom: true,
    trailing_newline: true,
  });
  assert.equal(formattedCsv.ok, true);
  const parsedRows = kernel.rfc4180ParseRows({ raw: formattedCsv.data.content, delimiter: ',', strip_bom: true });
  assert.equal(parsedRows.ok, true);
  assert.equal(parsedRows.data.has_bom, true);
  assert.deepEqual(parsedRows.data.rows[1].values, ['主C', 'Main DPS, "Carry"']);

  // consistency-lqa-v1 & document-anchor-extract-v1
  const lqa = kernel.lqaScan({
    direction: 'zh',
    terms: [{ direction: 'zh', source: 'Rose', target: '玫瑰', kind: 'do_not_translate' }],
    segments: [
      { source: 'Rose: Hi.', target: '玫瑰：你好。' },
      { source: 'Rose: Bye.', target: 'Rose：再见。' },
    ],
  });
  assert.equal(lqa.ok, true);
  assert.deepEqual(lqa.data.drifts['0'], [0]);
  const plan = kernel.lqaPlan({
    snapshot: {
      direction: 'zh',
      terms: [{ direction: 'zh', source: 'Rose', target: '玫瑰', kind: 'do_not_translate' }],
      segments: [{ source: 'Rose: Hi.', target: '玫瑰：你好。' }],
    },
    source: 'Rose',
    replacement: 'Rose',
    segment_indices: [0],
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.data.patches.length, 1);
  assert.equal(plan.data.patches[0].expected_slice, '玫瑰');

  const anchors = kernel.anchorExtract({
    segments: [{ source_text: '## 乘霄山\n今汐：出发。', target_text: '## Mt. Firmament\nJinhsi: Move out.' }],
  });
  assert.equal(anchors.ok, true);
  assert.deepEqual(anchors.data[0].headings, [[2, '乘霄山']]);
  assert.deepEqual(anchors.data[0].renderings, [['今汐', 'Jinhsi'], ['乘霄山', 'Mt. Firmament']]);

  const segments = [
    {
      segment_id: 's0',
      source: '今汐、椿姐、守岸人一起出发。途中获得 3 个声骸。',
      target: 'Jinhsi, Camellya and the Shorekeeper set out. On the way they obtain Echoes.',
    },
    {
      segment_id: 's1',
      source: '😀前往{0}。',
      target: '😀Go there.',
    },
    {
      segment_id: 's2',
      source: '空译文测试。',
      target: '',
    },
    {
      segment_id: 's3',
      source: '第一行\n第二行',
      target: 'Single line only',
    },
    {
      segment_id: 's4',
      source: '1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18',
      target: 'no digits here',
    },
    {
      segment_id: 's5',
      source: '<b>高亮</b>',
      target: '</b>bold<b>',
    },
  ];
  const result = kernel.checkStructureBatch(segments, { maxFindings: STRUCTURE_LIMITS.findings, includeUtf16: false });
  assert.equal(result.check_version, STRUCTURE_CHECK_VERSION);
  assert.equal(validStructureCheckResponse({ request_id: 'local-wasm', ...result }, { segments }), true);

  // s0: missing number '3' at exact scalar span
  assert.deepEqual(result.segments[0].findings, [
    { rule_id: 'number_missing', source_span: { start: 19, end: 20, text: '3' }, target_span: null },
  ]);
  // s1: surrogate emoji '😀' counts as 1 Unicode scalar -> '{0}' starts at scalar index 3
  const placeholderFinding = result.segments[1].findings.find(f => f.rule_id === 'placeholder_missing');
  assert.deepEqual(placeholderFinding?.source_span, { start: 3, end: 6, text: '{0}' });
  // s2: empty target
  assert.deepEqual(result.segments[2].findings.map(f => f.rule_id), ['empty_target']);
  // s3: line count mismatch
  assert.ok(result.segments[3].findings.some(f => f.rule_id === 'line_count_mismatch'));
  // s4: capped at 16 findings with 2 omitted
  assert.equal(result.segments[4].findings.length, STRUCTURE_LIMITS.findings);
  assert.equal(result.segments[4].omitted_findings, 2);
  // s5: unbalanced tags
  assert.ok(result.segments[5].findings.some(f => f.rule_id === 'tag_unbalanced'));
});

test('resolveStructureKernelWasmUrl honors root and self-host base paths with SHA-256 cache-busting query', () => {
  const prevSelfhost = process.env.NEXT_PUBLIC_WUWATERM_SELFHOST;
  const prevBase = process.env.NEXT_PUBLIC_WUWATERM_BASE_PATH;
  try {
    delete process.env.NEXT_PUBLIC_WUWATERM_SELFHOST;
    delete process.env.NEXT_PUBLIC_WUWATERM_BASE_PATH;
    const rootUrl = resolveStructureKernelWasmUrl('https://wuwaterm.example/workbench');
    assert.equal(rootUrl, `https://wuwaterm.example${STRUCTURE_KERNEL_WASM_PATH}?v=${STRUCTURE_KERNEL_WASM_SHA256.slice(0, 12)}`);

    process.env.NEXT_PUBLIC_WUWATERM_SELFHOST = '1';
    process.env.NEXT_PUBLIC_WUWATERM_BASE_PATH = '/private';
    const selfhostUrl = resolveStructureKernelWasmUrl('https://wuwaterm.example/private/');
    assert.equal(selfhostUrl, `https://wuwaterm.example/private${STRUCTURE_KERNEL_WASM_PATH}?v=${STRUCTURE_KERNEL_WASM_SHA256.slice(0, 12)}`);
  } finally {
    if (prevSelfhost === undefined) delete process.env.NEXT_PUBLIC_WUWATERM_SELFHOST;
    else process.env.NEXT_PUBLIC_WUWATERM_SELFHOST = prevSelfhost;
    if (prevBase === undefined) delete process.env.NEXT_PUBLIC_WUWATERM_BASE_PATH;
    else process.env.NEXT_PUBLIC_WUWATERM_BASE_PATH = prevBase;
  }
});

test('StructureKernelClient caches Worker, discards aborted stale replies, and tears down on load/worker error', async () => {
  const kernel = await loadLocalTestKernel();
  let spawned = 0;
  let lastWorker = null;
  let holdFirst = null;

  const client = createStructureKernelClient({
    wasmUrl: 'https://site.test/wasm/wuwaterm_text_kernel_wasm.wasm',
    workerFactory: () => {
      spawned += 1;
      lastWorker = new FakeWorker((req, worker) => {
        if (req.id === 1) {
          holdFirst = () => {
            const result = kernel.checkStructureBatch(req.segments, { maxFindings: req.maxFindings, includeUtf16: false });
            worker.emit('message', { data: { id: req.id, ok: true, result } });
          };
          return;
        }
        const result = kernel.checkStructureBatch(req.segments, { maxFindings: req.maxFindings, includeUtf16: false });
        queueMicrotask(() => worker.emit('message', { data: { id: req.id, ok: true, result } }));
      });
      return lastWorker;
    },
  });

  // 1) Aborted request settles immediately and ignores late worker reply.
  const abort1 = new AbortController();
  const p1 = client.checkBatch([{ segment_id: 's0', source: '测试 3', target: 'test' }], abort1.signal);
  abort1.abort();
  assert.deepEqual(await p1, { ok: false, reason: 'aborted' });
  holdFirst();

  // 2) Subsequent call reuses the same Worker instance and returns exact WASM result.
  const out2 = await client.checkBatch([{ segment_id: 's0', source: '获得 3 个声骸。', target: 'Obtain Echoes.' }]);
  assert.equal(spawned, 1);
  assert.equal(out2.ok, true);
  assert.equal(out2.result.segments[0].findings[0].rule_id, 'number_missing');

  // 3) Worker wasm_load_failed tears down Worker and marks unavailable for subsequent calls.
  client.dispose();
  assert.equal(lastWorker.terminated, true);

  let failSpawns = 0;
  let failingWorker = null;
  const failingClient = createStructureKernelClient({
    wasmUrl: 'https://site.test/wasm/wuwaterm_text_kernel_wasm.wasm',
    workerFactory: () => {
      failSpawns += 1;
      failingWorker = new FakeWorker((req, worker) => {
        queueMicrotask(() => worker.emit('message', {
          data: { id: req.id, ok: false, reason: 'wasm_load_failed', message: 'HTTP 404' },
        }));
      });
      return failingWorker;
    },
  });
  assert.deepEqual(
    await failingClient.checkBatch([{ segment_id: 's0', source: 'a', target: 'b' }]),
    { ok: false, reason: 'wasm_load_failed' },
  );
  assert.equal(failingWorker.terminated, true);
  assert.deepEqual(
    await failingClient.checkBatch([{ segment_id: 's0', source: 'a', target: 'b' }]),
    { ok: false, reason: 'unavailable' },
  );
  assert.equal(failSpawns, 1, 'broken worker must not respawn on subsequent calls');
});

test('StructureKernelClient times out a hung Worker, tears it down, and triggers HTTP fallback', async () => {
  let hungWorker = null;
  const hungClient = createStructureKernelClient({
    wasmUrl: 'https://site.test/wasm/wuwaterm_text_kernel_wasm.wasm',
    timeoutMs: 25,
    workerFactory: () => {
      hungWorker = new FakeWorker(() => { /* never replies */ });
      return hungWorker;
    },
  });
  const httpCalls = [];
  const doc = createWorkbenchController({
    initialCapabilities: [CAPABILITY_STRUCTURE_CHECK],
    onPoolRefresh: () => {},
    localStructureCheck: (segments, signal) => hungClient.checkBatch(segments, signal),
    post: async (path, body) => {
      httpCalls.push(path);
      return {
        response: jsonResponse({}),
        value: {
          request_id: 'req-timeout-fallback',
          check_version: STRUCTURE_CHECK_VERSION,
          checks: ['numbers'],
          segments: body.segments.map((seg, index) => ({
            index,
            segment_id: seg.segment_id,
            findings: [{ rule_id: 'number_missing', source_span: { start: 3, end: 4, text: '3' }, target_span: null }],
            omitted_findings: 0,
            layout: { source_paragraphs: 1, target_paragraphs: 1, source_lines: 1, target_lines: 1 },
          })),
        },
      };
    },
  });
  doc.editText('source', '获得 3 个声骸。');
  doc.editText('target', 'Obtain Echoes.');
  await doc.runStructureChecks();
  assert.equal(hungWorker?.terminated, true);
  assert.equal(doc.getSnapshot().structure.phase, 'done');
  assert.deepEqual(httpCalls, ['/api/structure-checks']);
  assert.deepEqual(
    await hungClient.checkBatch([{ segment_id: 's0', source: 'a', target: 'b' }]),
    { ok: false, reason: 'unavailable' },
  );
  hungClient.dispose();
  doc.dispose();
});

test('runStructureChecks runs a 500-segment manuscript locally via WASM with 0 HTTP requests', async () => {
  const kernel = await loadLocalTestKernel();
  const httpCalls = [];
  let localCalls = 0;

  const doc = createWorkbenchController({
    initialCapabilities: [CAPABILITY_STRUCTURE_CHECK],
    onPoolRefresh: () => {},
    post: async (path, body) => {
      httpCalls.push({ path, body });
      throw new Error(`Unexpected HTTP call: ${path}`);
    },
    localStructureCheck: async (segments) => {
      localCalls += 1;
      return {
        ok: true,
        result: kernel.checkStructureBatch(segments, { maxFindings: STRUCTURE_LIMITS.findings, includeUtf16: false }),
      };
    },
  });

  // 500 distinct long paragraphs (> 1000 scalars each so segmentation-v1 keeps all 500 separate).
  const padZh = '文'.repeat(1000);
  const padEn = 'a'.repeat(1000);
  const source = Array.from({ length: 500 }, (_, i) => (i % 25 === 0 ? `获得 7 个声骸。${padZh}` : `普通段落。${padZh}`)).join('\n\n');
  const target = Array.from({ length: 500 }, () => `Obtain Echoes.${padEn}`).join('\n\n');
  doc.editText('source', source);
  doc.editText('target', target);

  const plan = structurePlan(doc.getSnapshot().draft);
  assert.equal(plan.items.length, 500);
  assert.ok(plan.batches.length >= 8, 'HTTP path would have needed >= 8 batches');

  await doc.runStructureChecks();
  const snap = doc.getSnapshot();
  assert.equal(snap.structure.phase, 'done');
  assert.equal(localCalls, 1, 'all 500 segments must run in one local WASM batch');
  assert.equal(httpCalls.length, 0, 'zero HTTP /api/structure-checks requests');

  const views = structureViews(snap.draft, snap.structure);
  assert.equal(views.length, 500);
  assert.equal(views.filter(v => v.result !== null).length, 500);
  assert.equal(views.filter(v => v.result && v.result.findings.length > 0).length, 20);
  doc.dispose();
});

test('runStructureChecks transparently falls back to HTTP on local failure or schema mismatch, and discards stale local results', async () => {
  // Part A: Local WASM failure -> automatic HTTP fallback
  const httpCalls = [];
  const docFallback = createWorkbenchController({
    initialCapabilities: [CAPABILITY_STRUCTURE_CHECK],
    onPoolRefresh: () => {},
    localStructureCheck: async () => ({ ok: false, reason: 'wasm_load_failed' }),
    post: async (path, body) => {
      httpCalls.push(path);
      return {
        response: jsonResponse({}),
        value: {
          request_id: 'req-fallback',
          check_version: STRUCTURE_CHECK_VERSION,
          checks: ['empty_target', 'numbers', 'placeholders', 'paragraphs'],
          segments: body.segments.map((seg, index) => ({
            index,
            segment_id: seg.segment_id,
            findings: [{ rule_id: 'number_missing', source_span: { start: 3, end: 4, text: '3' }, target_span: null }],
            omitted_findings: 0,
            layout: { source_paragraphs: 1, target_paragraphs: 1, source_lines: 1, target_lines: 1 },
          })),
        },
      };
    },
  });
  docFallback.editText('source', '获得 3 个声骸。');
  docFallback.editText('target', 'Obtain Echoes.');
  await docFallback.runStructureChecks();
  assert.equal(docFallback.getSnapshot().structure.phase, 'done');
  assert.deepEqual(httpCalls, ['/api/structure-checks']);
  docFallback.dispose();

  // Part B: Local WASM returns invalid/tampered payload -> schema validator triggers HTTP fallback
  const mismatchHttpCalls = [];
  const docMismatch = createWorkbenchController({
    initialCapabilities: [CAPABILITY_STRUCTURE_CHECK],
    onPoolRefresh: () => {},
    localStructureCheck: async () => ({
      ok: true,
      result: {
        check_version: 'structure-check-v1',
        checks: ['numbers'],
        segments: [{
          index: 0,
          segment_id: 's0',
          findings: [{ rule_id: 'number_missing', source_span: { start: 0, end: 1, text: 'WRONG' }, target_span: null }],
          omitted_findings: 0,
          layout: { source_paragraphs: 1, target_paragraphs: 1, source_lines: 1, target_lines: 1 },
        }],
      },
    }),
    post: async (path, body) => {
      mismatchHttpCalls.push(path);
      return {
        response: jsonResponse({}),
        value: {
          request_id: 'req-mismatch-fallback',
          check_version: STRUCTURE_CHECK_VERSION,
          checks: ['numbers'],
          segments: body.segments.map((seg, index) => ({
            index,
            segment_id: seg.segment_id,
            findings: [{ rule_id: 'number_missing', source_span: { start: 3, end: 4, text: '3' }, target_span: null }],
            omitted_findings: 0,
            layout: { source_paragraphs: 1, target_paragraphs: 1, source_lines: 1, target_lines: 1 },
          })),
        },
      };
    },
  });
  docMismatch.editText('source', '获得 3 个声骸。');
  docMismatch.editText('target', 'Obtain Echoes.');
  await docMismatch.runStructureChecks();
  assert.equal(docMismatch.getSnapshot().structure.phase, 'done');
  assert.deepEqual(mismatchHttpCalls, ['/api/structure-checks']);
  docMismatch.dispose();

  // Part C: Stale revision cancellation when document is replaced while local WASM check is in flight
  const kernel = await loadLocalTestKernel();
  let releaseLocal;
  const docStale = createWorkbenchController({
    initialCapabilities: [CAPABILITY_STRUCTURE_CHECK],
    onPoolRefresh: () => {},
    localStructureCheck: (segments) => new Promise(resolve => {
      releaseLocal = () => resolve({
        ok: true,
        result: kernel.checkStructureBatch(segments, { maxFindings: STRUCTURE_LIMITS.findings, includeUtf16: false }),
      });
    }),
  });
  docStale.editText('source', '获得 3 个声骸。');
  docStale.editText('target', 'Obtain Echoes.');
  const inflight = docStale.runStructureChecks();
  assert.equal(docStale.getSnapshot().structure.phase, 'running');
  docStale.replaceWithText('全新文档，无数字。');
  releaseLocal();
  await inflight;
  assert.equal(docStale.getSnapshot().structure.phase, 'idle');
  assert.deepEqual(docStale.getSnapshot().structure.results, {});
  docStale.dispose();
});

test('incremental TM reuse runs unified local WASM structure verification with 0 HTTP structure calls and demotes findings', async () => {
  const kernel = await loadLocalTestKernel();
  const httpPaths = [];
  const dictRev = 'a'.repeat(64);
  const s1 = '首段：今汐共鸣效率提高 10%。';
  const t1 = 'First: Jinhsi Energy Regen +10%.';
  const s2 = '中段：获得 3 个声骸。';
  const t2Bad = 'Middle: Obtain Echoes.'; // missing number '3' -> WASM must catch and demote!

  const tmEntries = [
    confirmTranslationMemoryEntry([], {
      direction: 'en',
      sourceText: s1,
      targetText: t1,
      prevSource: null,
      nextSource: s2,
      termsDbRevision: dictRev,
      gameVersion: '3.7.0',
    }).entries[0],
    confirmTranslationMemoryEntry([], {
      direction: 'en',
      sourceText: s2,
      targetText: t2Bad,
      prevSource: s1,
      nextSource: null,
      termsDbRevision: dictRev,
      gameVersion: '3.7.0',
    }).entries[0],
  ];

  let localCalls = 0;
  const doc = createWorkbenchController({
    initialCapabilities: [CAPABILITY_STRUCTURE_CHECK],
    onPoolRefresh: () => {},
    getTmEntries: () => tmEntries,
    resolveTmAutoReuseBasis: async () => ({ currentTermsDbRevision: dictRev, currentGameVersion: '3.7.0' }),
    localStructureCheck: async (segments) => {
      localCalls += 1;
      return {
        ok: true,
        result: kernel.checkStructureBatch(segments, { maxFindings: STRUCTURE_LIMITS.findings, includeUtf16: false }),
      };
    },
    post: async (path) => {
      httpPaths.push(path);
      throw new Error(`Unexpected HTTP call: ${path}`);
    },
  });

  doc.editText('source', `${s1}\n\n${s2}`);
  await doc.startTranslateRun();

  const snap = doc.getSnapshot();
  assert.equal(localCalls, 1);
  assert.deepEqual(httpPaths, [], 'zero /api/structure-checks HTTP requests on local WASM path');
  assert.equal(snap.tmReceipt?.reused, 2);
  assert.equal(snap.tmReceipt?.structureCheckStatus, 'findings');
  assert.equal(snap.tmReceipt?.demotedByStructureCheck, 1);
  assert.deepEqual(snap.tmReceipt?.demotedSegmentIndices, [1]);
  assert.equal(snap.structure.phase, 'done');
  doc.dispose();
});
