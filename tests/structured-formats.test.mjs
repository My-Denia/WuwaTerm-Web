import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

import { serializeWorkfile } from '../lib/manuscript.js';
import { formatsEnvelopeKey } from '../lib/kernel-sessions.ts';
import { setSharedTextKernelClientOverride } from '../lib/structure-worker-client.ts';
import { loadKernel } from '../lib/wasm/index.mjs';
import {
  StructuredFormatError,
  exportStructuredDocument,
  isReservedWuwaTermJson,
  parseCsv,
  parseSrt,
  parseStructuredFile,
  parseStructuredJson,
  parseTsv,
  reconfigureCsvColumns,
  validateStructuredSlots,
} from '../lib/structured-formats.ts';
import { createWorkbenchController } from '../lib/workbench-controller.ts';
import { scalarOffset } from '../lib/workbench-model.ts';

function fileFromText(name, text) {
  const bytes = new TextEncoder().encode(text);
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

async function errorCode(fn) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof StructuredFormatError, `expected StructuredFormatError, got ${err}`);
    return err.code;
  }
  assert.fail('expected StructuredFormatError to be thrown');
}

test('WASM structured-formats round-trips representative SRT, CSV/TSV, and key-value JSON and surfaces kernel errors', async () => {
  // SRT with BOM + CRLF + coordinates + monolingual & bilingual export + CPS metrics
  const crlfSrt = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500 X1:100\r\n今汐\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,000\r\n声骸\r\n';
  const srt = await parseSrt(crlfSrt, 'pv-ep01.srt', { includeSrtMetrics: true });
  assert.equal(srt.envelope.kind, 'srt');
  assert.equal(srt.envelope.hasBom, true);
  assert.equal(srt.envelope.eol, '\r\n');
  assert.equal(srt.envelope.srtMetrics?.[0]?.duration_ms, 2500);
  assert.equal((await exportStructuredDocument(srt.envelope, srt.source)).content, crlfSrt);
  const srtBilingual = await exportStructuredDocument(srt.envelope, 'Jinhsi\n\nEcho', { bilingual: true });
  assert.equal(srtBilingual.filename, 'pv-ep01-bilingual.srt');
  assert.ok(srtBilingual.content.includes('Jinhsi\r\n今汐\r\n'));

  // CSV with quotes, embedded newline, column switch, and slot validation
  const csvRaw = 'id,zh,en\r\n1,"今汐, 令尹",\r\n2,"第一行\n第二行",\r\n';
  const csv = await parseCsv(csvRaw, 'dialog.csv');
  assert.equal(csv.envelope.kind, 'csv');
  assert.deepEqual(csv.envelope.headers, ['id', 'zh', 'en']);
  const switched = await reconfigureCsvColumns(csv.envelope, 0, 2);
  assert.equal(switched.source, '1\n\n2');
  const csvOut = await exportStructuredDocument(csv.envelope, 'Jinhsi, Magistrate\n\nLine 1\nLine 2');
  assert.equal(csvOut.content, 'id,zh,en\r\n1,"今汐, 令尹","Jinhsi, Magistrate"\r\n2,"第一行\n第二行","Line 1\nLine 2"\r\n');
  const valid = await validateStructuredSlots(csv.envelope, 'Jinhsi\n\nLine 1\nLine 2', {
    expectedRawSha256: csv.envelope.rawSha256,
    expectedSourceSlotsSha256: csv.envelope.sourceSlotsSha256,
  });
  assert.equal(valid.valid, true);

  // TSV partial translations preserve explicit alignments
  const tsv = await parseTsv('key\tsource\ttarget\n1\t今汐\tJinhsi\n2\t声骸\t\n', 'ui.tsv');
  assert.equal(tsv.alignments?.length, 2);
  assert.equal(tsv.alignments?.[1].target, null);

  // JSON preserves 64-bit integer verbatim and rejects forbidden/reserved/unsupported inputs
  const jsonRaw = '{\n  "id": 9007199254740993,\n  "hero": "今汐"\n}\n';
  const kv = await parseStructuredJson(jsonRaw, 'strings.json');
  assert.equal((await exportStructuredDocument(kv.envelope, 'Jinhsi')).content, '{\n  "id": 9007199254740993,\n  "hero": "Jinhsi"\n}\n');
  assert.equal(isReservedWuwaTermJson({ format: 'wuwaterm-manuscript-v6' }), 'wuwaterm-manuscript-v6');
  assert.equal(await errorCode(() => parseStructuredJson('{"__proto__": {"a": "b"}}')), 'structured_forbidden_key');
  assert.equal(await errorCode(() => parseStructuredJson('{"format": "wuwaterm-termbase-v1"}')), 'structured_reserved_wuwaterm_json');
  assert.equal(await errorCode(() => parseStructuredFile('notes.xml', '<a/>')), 'structured_unsupported_type');
});

test('WorkbenchController routes structured vs reserved JSON, protects edits on column switch, and supports undo', async () => {
  const doc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });

  // Import SRT and edit target
  const srt = '1\n00:00:01,000 --> 00:00:03,000\n今汐\n\n2\n00:00:04,000 --> 00:00:06,000\n声骸\n';
  assert.equal((await doc.importFile(fileFromText('trailer.srt', srt))).status, 'imported');
  assert.equal(doc.getSnapshot().workspaceMode, 'manuscript');
  doc.editText('target', 'Jinhsi\n\nEcho');

  // Reserved WuwaTerm JSONs are never stolen by key-value JSON import
  const tbOutcome = await doc.importFile(fileFromText(
    'wuwaterm-termbase.json',
    JSON.stringify({ format: 'wuwaterm-termbase-v1', schema_version: 1, updated_at: '2026-01-01T00:00:00Z', entries: [] }),
  ));
  assert.equal(tbOutcome.status, 'error');
  assert.equal(doc.getSnapshot().error?.code, 'importTermbaseInManuscript');
  assert.equal(doc.getSnapshot().structuredFormat?.kind, 'srt');

  const tmOutcome = await doc.importFile(fileFromText(
    'wuwaterm-tm.json',
    JSON.stringify({ format: 'wuwaterm-tm-v1', schema_version: 1, exported_at: '2026-01-01T00:00:00Z', entries: [] }),
  ));
  assert.equal(tmOutcome.status, 'error');
  assert.equal(doc.getSnapshot().error?.code, 'importTmInManuscript');

  const badJson = await doc.importFile(fileFromText('corrupt.json', 'not json'));
  assert.equal(badJson.status, 'error');
  assert.equal(doc.getSnapshot().error?.code, 'workfile_not_json');

  const wf = serializeWorkfile({ source: '今汐。', target: 'Jinhsi.', direction: 'en', alignments: null, choices: [], history: [] });
  assert.equal((await doc.importFile(fileFromText('saved.json', wf))).status, 'needs_confirm_workfile');

  // Importing KV JSON over dirty SRT asks confirmation; Undo restores SRT skeleton + draft
  const kvOutcome = await doc.importFile(fileFromText('strings.json', '{"id": 9007199254740993, "hero": "今汐"}'));
  assert.equal(kvOutcome.status, 'needs_confirm_structured');
  doc.replaceWithStructured(kvOutcome.pendingStructured);
  doc.editText('target', 'Jinhsi');
  const kvExport = await doc.exportStructured();
  assert.equal(kvExport?.content, '{"id": 9007199254740993, "hero": "Jinhsi"}');
  doc.undo();
  doc.undo();
  assert.equal(doc.getSnapshot().structuredFormat?.kind, 'srt');
  assert.equal(doc.getSnapshot().draft.target, 'Jinhsi\n\nEcho');

  // CSV column switch: immediate when clean, gated by confirmation once edited, undoable
  const tableDoc = createWorkbenchController({ post: async () => { throw new Error('unexpected network call'); } });
  await tableDoc.importFile(fileFromText('cols.csv', 'speaker,source,note\n今汐,天光已明,开场\n长离,棋局已成,过场\n'));
  assert.equal((await tableDoc.setStructuredCsvColumns(0, -1)).status, 'updated');
  assert.equal(tableDoc.getSnapshot().draft.source, '今汐\n\n长离');
  tableDoc.editText('target', 'Jinhsi\n\nChangli');
  const gated = await tableDoc.setStructuredCsvColumns(1, -1);
  assert.equal(gated.status, 'needs_confirm');
  tableDoc.replaceWithStructured(gated.pendingStructured);
  assert.equal(tableDoc.getSnapshot().draft.source, '天光已明\n\n棋局已成');
  tableDoc.undo();
  assert.equal(tableDoc.getSnapshot().draft.target, 'Jinhsi\n\nChangli');
  assert.equal(tableDoc.getSnapshot().structuredFormat?.sourceColIndex, 0);
});

test('WorkbenchController fails closed on alignment mismatch and discards stale async exports/column switches', async () => {
  const doc = createWorkbenchController({ post: async () => { throw new Error('unexpected network call'); } });
  await doc.importFile(fileFromText('abc.json', '{"a": "A", "b": "B", "c": "C"}'));

  // Missing target slot fails closed; explicit alignment exports cleanly without shifting
  doc.editText('target', 'AA\n\nCC');
  assert.equal(await doc.exportStructured(), null);
  assert.equal(doc.getSnapshot().error?.code, 'structured_export_alignment_mismatch');

  doc.edit({
    ...doc.getSnapshot().draft,
    alignments: [
      { source: { start: scalarOffset(0), end: scalarOffset(1), text: 'A' }, target: { start: scalarOffset(0), end: scalarOffset(2), text: 'AA' } },
      { source: { start: scalarOffset(3), end: scalarOffset(4), text: 'B' }, target: null },
      { source: { start: scalarOffset(6), end: scalarOffset(7), text: 'C' }, target: { start: scalarOffset(4), end: scalarOffset(6), text: 'CC' } },
    ],
  });
  assert.equal((await doc.exportStructured())?.content, '{"a": "AA", "b": "B", "c": "CC"}');

  // Stale async export / column switch when document is replaced mid-flight must return null / unchanged
  const raceDoc = createWorkbenchController({ post: async () => { throw new Error('unexpected network call'); } });
  await raceDoc.importFile(fileFromText('race.csv', 'a,b\n甲,A\n乙,B\n'));
  const pendingExport = raceDoc.exportStructured();
  const pendingColSwitch = raceDoc.setStructuredCsvColumns(1, -1);
  raceDoc.replaceWithText('全新纯文本');
  assert.equal(await pendingExport, null);
  assert.equal((await pendingColSwitch).status, 'unchanged');
  assert.equal(raceDoc.getSnapshot().structuredFormat, null);
  assert.equal(raceDoc.getSnapshot().draft.source, '全新纯文本');
});

test('concurrent async CSV column switches converge to the latest selection (including switching back to the current column)', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const kernel = await loadKernel(readFileSync(join(root, 'public', 'wasm', 'wuwaterm_text_kernel_wasm.wasm')));
  const doc = createWorkbenchController({ post: async () => { throw new Error('unexpected network call'); } });
  const csv = 'id,zh,fr,de\n1,今汐,FR-1,DE-1\n2,声骸,FR-2,DE-2\n';
  assert.equal((await doc.importFile(fileFromText('multi.csv', csv))).status, 'imported');
  assert.equal(doc.getSnapshot().structuredFormat?.sourceColIndex, 1);

  const gates = [];
  setSharedTextKernelClientOverride({
    formatsParse: (req) => new Promise(resolve => {
      gates.push(() => resolve({ ok: true, result: kernel.formatsParse(req) }));
    }),
  });
  try {
    // 1. User selects col 2 (FR), then concurrently selects col 3 (DE); FR resolves first -> DE must win.
    const pFr = doc.setStructuredCsvColumns(1, 2);
    const pDe = doc.setStructuredCsvColumns(1, 3);
    assert.equal(gates.length, 2);
    gates[0]();
    assert.deepEqual(await pFr, { status: 'unchanged' });
    gates[1]();
    assert.deepEqual(await pDe, { status: 'updated' });
    assert.equal(doc.getSnapshot().draft.target, 'DE-1\n\nDE-2');
    assert.equal(doc.getSnapshot().structuredFormat?.targetColIndex, 3);

    // 2. User selects col 2 (FR), then immediately selects back to current col 3 (DE) -> FR must be invalidated.
    gates.length = 0;
    const pFr2 = doc.setStructuredCsvColumns(1, 2);
    const pBackToDe = doc.setStructuredCsvColumns(1, 3);
    assert.deepEqual(await pBackToDe, { status: 'unchanged' });
    assert.equal(gates.length, 1);
    gates[0]();
    assert.deepEqual(await pFr2, { status: 'unchanged' });
    assert.equal(doc.getSnapshot().draft.target, 'DE-1\n\nDE-2');
    assert.equal(doc.getSnapshot().structuredFormat?.targetColIndex, 3);
  } finally {
    setSharedTextKernelClientOverride(null);
  }
});

test('structured kernel handle survives repeated exports and CSV switches, and evicts cleanly for another document', async () => {
  const csvRaw = 'id,zh,en\r\n1,今汐,\r\n2,声骸,\r\n';
  const csv = await parseCsv(csvRaw, 'first.csv');
  const firstTarget = 'Jinhsi\n\nEcho';
  const firstExpected = await exportStructuredDocument((await parseCsv(csvRaw, 'first.csv')).envelope, firstTarget);

  // Repeated exports reuse the one cached document and stay exact.
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(await exportStructuredDocument(csv.envelope, firstTarget), firstExpected);
  }

  // Column switch goes through the cached document; the switched envelope
  // exports exactly like a fresh parse with the new columns.
  const switched = await reconfigureCsvColumns(csv.envelope, 0, 2);
  assert.equal(switched.envelope.targetColIndex, 2);
  const switchedExpected = await exportStructuredDocument((await parseCsv(csvRaw, 'first.csv', { sourceColIndex: 0, targetColIndex: 2 })).envelope, '1\n\n2');
  assert.deepEqual(await exportStructuredDocument(switched.envelope, '1\n\n2'), switchedExpected);

  // Another document evicts the first handle; the old envelope must fall back
  // to the stateless kernel and still produce the identical export.
  await parseSrt('1\n00:00:01,000 --> 00:00:02,000\n哦\n', 'second.srt');
  assert.deepEqual(await exportStructuredDocument(csv.envelope, firstTarget), firstExpected);
  assert.deepEqual(await exportStructuredDocument(switched.envelope, '1\n\n2'), switchedExpected);
});

test('same bytes under two file names never share a kernel document handle', async () => {
  const raw = 'id,zh,en\r\n1,今汐,\r\n2,声骸,\r\n';
  const a = await parseCsv(raw, 'a.csv');
  const b = await parseCsv(raw, 'b.csv');
  assert.equal(a.envelope.rawSha256, b.envelope.rawSha256, 'the fixture must be byte-identical');
  assert.notEqual(formatsEnvelopeKey(a.envelope), formatsEnvelopeKey(b.envelope));

  // b.csv is the cached document now. If the key ignored the file name, this
  // export would borrow b's handle and return `b-translated.csv`.
  assert.equal((await exportStructuredDocument(a.envelope, 'Jinhsi\n\nEcho')).filename, 'a-translated.csv');
  assert.equal((await exportStructuredDocument(b.envelope, 'Jinhsi\n\nEcho')).filename, 'b-translated.csv');

  // A column switch keeps the switched envelope's own identity too.
  const switched = await reconfigureCsvColumns(a.envelope, 0, 2);
  assert.equal(switched.envelope.filename, 'a.csv');
  assert.equal((await exportStructuredDocument(switched.envelope, '1\n\n2')).filename, 'a-translated.csv');
});
