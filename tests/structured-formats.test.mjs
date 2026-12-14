import assert from 'node:assert/strict';
import test from 'node:test';

import { serializeWorkfile } from '../lib/manuscript.js';
import {
  MAX_STRUCTURED_FILE_BYTES,
  MAX_STRUCTURED_SEGMENTS,
  StructuredFormatError,
  exportStructuredDocument,
  isReservedWuwaTermJson,
  parseCsv,
  parseSrt,
  parseStructuredJson,
  parseTsv,
  reconfigureCsvColumns,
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

function fileFromBomUtf8(name, bodyWithoutBom) {
  const bodyBytes = new TextEncoder().encode(bodyWithoutBom);
  const bytes = new Uint8Array(3 + bodyBytes.byteLength);
  bytes[0] = 0xef;
  bytes[1] = 0xbb;
  bytes[2] = 0xbf;
  bytes.set(bodyBytes, 3);
  return {
    name,
    size: bytes.byteLength,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function errorCode(fn) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof StructuredFormatError, `expected StructuredFormatError, got ${err}`);
    return err.code;
  }
  assert.fail('expected StructuredFormatError to be thrown');
}

test('SRT multi-line cues, coordinates, CRLF/LF, BOM, monolingual and bilingual round-trip', () => {
  const crlfSrt = '\uFEFF' + [
    '1',
    '00:00:01,000 --> 00:00:03,500 X1:100 X2:600 Y1:400 Y2:480',
    '今汐站在今州城头，',
    '遥望远方的残象潮。',
    '',
    '2',
    '00:00:04,250 --> 00:00:06,000',
    '「天光已明。」',
    '',
  ].join('\r\n');

  const parsed = parseSrt(crlfSrt, 'pv-ep01.srt');
  assert.equal(parsed.envelope.kind, 'srt');
  assert.equal(parsed.envelope.segmentCount, 2);
  assert.equal(parsed.envelope.eol, '\r\n');
  assert.equal(parsed.envelope.hasBom, true);
  assert.equal(parsed.source, '今汐站在今州城头，\n遥望远方的残象潮。\n\n「天光已明。」');

  // Unmodified round-trip is byte-for-byte identical.
  const unchanged = exportStructuredDocument(parsed.envelope, parsed.source);
  assert.equal(unchanged.content, crlfSrt);

  // Translated monolingual export keeps exact timecodes, coordinates, BOM, CRLF, and multi-line breaks.
  const translatedTarget = 'Jinhsi stands atop Jinzhou,\ngazing at the distant Tacet Discord outbreak.\n\n"Dawn has broken."';
  const mono = exportStructuredDocument(parsed.envelope, translatedTarget);
  assert.equal(mono.filename, 'pv-ep01-translated.srt');
  assert.equal(mono.exportedCount, 2);
  assert.equal(mono.untranslatedCount, 0);
  assert.equal(mono.content, '\uFEFF' + [
    '1',
    '00:00:01,000 --> 00:00:03,500 X1:100 X2:600 Y1:400 Y2:480',
    'Jinhsi stands atop Jinzhou,',
    'gazing at the distant Tacet Discord outbreak.',
    '',
    '2',
    '00:00:04,250 --> 00:00:06,000',
    '"Dawn has broken."',
    '',
  ].join('\r\n'));

  // Bilingual SRT export puts translation above source (default target-first) with zero timecode corruption.
  const bilingual = exportStructuredDocument(parsed.envelope, translatedTarget, { bilingual: true });
  assert.equal(bilingual.filename, 'pv-ep01-bilingual.srt');
  assert.equal(bilingual.content, '\uFEFF' + [
    '1',
    '00:00:01,000 --> 00:00:03,500 X1:100 X2:600 Y1:400 Y2:480',
    'Jinhsi stands atop Jinzhou,',
    'gazing at the distant Tacet Discord outbreak.',
    '今汐站在今州城头，',
    '遥望远方的残象潮。',
    '',
    '2',
    '00:00:04,250 --> 00:00:06,000',
    '"Dawn has broken."',
    '「天光已明。」',
    '',
  ].join('\r\n'));

  // LF without trailing newline also round-trips byte-for-byte.
  const lfSrt = '10\n00:01:02,340 --> 00:01:05,120\nEcho Resonance\n\n20\n00:01:06,000 --> 00:01:08,000\n<i>Jinhsi</i>';
  const lfParsed = parseSrt(lfSrt, 'clip.srt');
  assert.equal(exportStructuredDocument(lfParsed.envelope, lfParsed.source).content, lfSrt);
});

test('CSV RFC 4180 quotes, commas, embedded newlines, internal blank lines, BOM, and metadata column preservation', () => {
  const csvInput = '\uFEFF' + [
    'id,speaker,source,target,note',
    '101,"今汐, 令尹","她说：""欢迎来到今州，\r\n请随我来。""","","开场, 带逗号"',
    '102,忌炎,"第一段\r\n\r\n第二段","","含空行"',
    '103,系统,"","","空原文行"',
    '',
  ].join('\r\n');

  const parsed = parseCsv(csvInput, 'dialogue.csv');
  assert.equal(parsed.envelope.kind, 'csv');
  assert.equal(parsed.envelope.sourceColIndex, 2);
  assert.equal(parsed.envelope.targetColIndex, 3);
  assert.equal(parsed.envelope.segmentCount, 2);
  assert.equal(parsed.envelope.slotCount, 3);
  assert.equal(parsed.target, '');

  // Untranslated export preserves the entire file byte-for-byte.
  assert.equal(exportStructuredDocument(parsed.envelope, '').content, csvInput);

  // Translated export updates ONLY the target column, preserves BOM, CRLF, raw metadata columns, and RFC 4180 escaping.
  const translated = [
    'She said: "Welcome to Jinzhou,\nplease follow me."',
    'Paragraph one, translated',
    'Paragraph two',
  ].join('\n\n');
  const exported = exportStructuredDocument(parsed.envelope, translated);
  assert.equal(exported.filename, 'dialogue-translated.csv');
  assert.equal(exported.exportedCount, 2);
  assert.equal(exported.content, '\uFEFF' + [
    'id,speaker,source,target,note',
    '101,"今汐, 令尹","她说：""欢迎来到今州，\r\n请随我来。""","She said: ""Welcome to Jinzhou,\r\nplease follow me.""","开场, 带逗号"',
    '102,忌炎,"第一段\r\n\r\n第二段","Paragraph one, translated\r\n\r\nParagraph two","含空行"',
    '103,系统,"","","空原文行"',
    '',
  ].join('\r\n'));
});

test('CSV without target column auto-adds target column and TSV preserves metadata columns', () => {
  const sourceOnlyCsv = 'id,speaker,zh,timestamp\n1,今汐,"你好, 漂泊者",00:01\n2,长离,幸会,00:05\n';
  const parsedCsv = parseCsv(sourceOnlyCsv, 'lines.csv');
  assert.equal(parsedCsv.envelope.sourceColIndex, 2);
  assert.equal(parsedCsv.envelope.targetColIndex, -1);
  assert.equal(parsedCsv.envelope.appendedTargetHeader, 'target');

  const outCsv = exportStructuredDocument(parsedCsv.envelope, 'Hello, Rover\n\nPleased to meet you');
  assert.equal(
    outCsv.content,
    'id,speaker,zh,timestamp,target\n1,今汐,"你好, 漂泊者",00:01,"Hello, Rover"\n2,长离,幸会,00:05,Pleased to meet you\n',
  );

  // Column reconfiguration switches source/target cleanly.
  const reconfigured = reconfigureCsvColumns(parsedCsv.envelope, 1, -1);
  assert.equal(reconfigured.source, '今汐\n\n长离');
  assert.equal(reconfigured.envelope.sourceColIndex, 1);

  // TSV with existing partial translations uses explicit alignments without shifting untranslated rows.
  const tsvInput = 'id\toriginal\ttranslated\tnote\n1\t今汐\tJinhsi\t主角\n2\t声骸\t\t术语\n3\t忌炎\tJiyan\t将军\n';
  const parsedTsv = parseTsv(tsvInput, 'terms.tsv');
  assert.equal(parsedTsv.envelope.kind, 'tsv');
  assert.equal(parsedTsv.envelope.sourceColIndex, 1);
  assert.equal(parsedTsv.envelope.targetColIndex, 2);
  assert.equal(parsedTsv.alignments?.length, 3);
  assert.equal(parsedTsv.alignments?.[0].target?.text, 'Jinhsi');
  assert.equal(parsedTsv.alignments?.[1].target, null);
  assert.equal(parsedTsv.alignments?.[2].target?.text, 'Jiyan');

  // Exporting with partial alignments preserves the untouched empty row byte-for-byte.
  const unchangedTsv = exportStructuredDocument(parsedTsv.envelope, parsedTsv.target, {
    sourceText: parsedTsv.source,
    alignments: parsedTsv.alignments,
  });
  assert.equal(unchangedTsv.content, tsvInput);

  // Filling all 3 rows updates only the translated column while keeping metadata and tab delimiter.
  const fullTsv = exportStructuredDocument(parsedTsv.envelope, 'Jinhsi\n\nEcho\n\nJiyan');
  assert.equal(fullTsv.filename, 'terms-translated.tsv');
  assert.equal(fullTsv.content, 'id\toriginal\ttranslated\tnote\n1\t今汐\tJinhsi\t主角\n2\t声骸\tEcho\t术语\n3\t忌炎\tJiyan\t将军\n');
});

test('nested key-value JSON preserves 64-bit integer IDs, floats, key paths, indentation, CRLF, and rejects WuwaTerm internal schemas', () => {
  const nestedJson = [
    '{',
    '    "meta": {',
    '        "id": 9007199254740993,',
    '        "ratio": 1.00,',
    '        "active": true,',
    '        "empty": "",',
    '        "note": null',
    '    },',
    '    "ui": {',
    '        "title": "今州城",',
    '        "toString": "共鸣回路",',
    '        "lines": [',
    '            "第一句台词",',
    '            "第二句\\n换行台词"',
    '        ]',
    '    }',
    '}',
    '',
  ].join('\r\n');

  const parsed = parseStructuredJson(nestedJson, 'dialog.json');
  assert.equal(parsed.envelope.kind, 'json');
  assert.equal(parsed.envelope.segmentCount, 4);
  assert.equal(parsed.source, '今州城\n\n共鸣回路\n\n第一句台词\n\n第二句\n换行台词');

  // Unmodified round-trip matches byte-for-byte including 64-bit integer and 1.00 float literal.
  assert.equal(exportStructuredDocument(parsed.envelope, parsed.source).content, nestedJson);

  // Translated export replaces only string literals so 9007199254740993 and 1.00 stay exact.
  const translated = 'Jinzhou City\n\nForte Circuit\n\nFirst dialogue line\n\nSecond\nwrapped line';
  const out = exportStructuredDocument(parsed.envelope, translated);
  assert.equal(out.filename, 'dialog-translated.json');
  assert.equal(out.exportedCount, 4);
  assert.equal(out.content.includes('"id": 9007199254740993,'), true);
  assert.equal(out.content.includes('"ratio": 1.00,'), true);
  assert.equal(out.content.includes('\r\n    "ui": {\r\n'), true);
  const reparsed = JSON.parse(out.content);
  assert.deepEqual(reparsed.ui, {
    title: 'Jinzhou City',
    toString: 'Forte Circuit',
    lines: ['First dialogue line', 'Second\nwrapped line'],
  });

  // Minified JSON stays minified on export.
  const minified = '{"bigId":9007199254740993,"a":"今汐","b":42}';
  const minParsed = parseStructuredJson(minified, 'min.json');
  assert.equal(
    exportStructuredDocument(minParsed.envelope, 'Jinhsi').content,
    '{"bigId":9007199254740993,"a":"Jinhsi","b":42}',
  );

  // Reserved WuwaTerm schemas are explicitly rejected by parseStructuredJson.
  const manuscriptV1 = serializeWorkfile({ source: '今汐', target: 'Jinhsi', direction: 'en', alignments: null, choices: [], history: [] });
  assert.equal(isReservedWuwaTermJson(JSON.parse(manuscriptV1)), 'wuwaterm-manuscript-v1');
  assert.equal(errorCode(() => parseStructuredJson(manuscriptV1)), 'structured_reserved_wuwaterm_json');

  const termbaseV1 = JSON.stringify({ format: 'wuwaterm-termbase-v1', schema_version: 1, updated_at: '2026-01-01T00:00:00Z', entries: [] });
  assert.equal(isReservedWuwaTermJson(JSON.parse(termbaseV1)), 'wuwaterm-termbase-v1');
  assert.equal(errorCode(() => parseStructuredJson(termbaseV1)), 'structured_reserved_wuwaterm_json');

  const tmV1 = JSON.stringify({ format: 'wuwaterm-tm-v1', schema_version: 1, exported_at: '2026-01-01T00:00:00Z', entries: [] });
  assert.equal(isReservedWuwaTermJson(JSON.parse(tmV1)), 'wuwaterm-tm-v1');
  assert.equal(errorCode(() => parseStructuredJson(tmV1)), 'structured_reserved_wuwaterm_json');

  const resultV2 = JSON.stringify({ format: 'wuwaterm-result-v2', source: '今汐', target: 'Jinhsi' });
  assert.equal(isReservedWuwaTermJson(JSON.parse(resultV2)), 'wuwaterm-result-v2');
  assert.equal(errorCode(() => parseStructuredJson(resultV2)), 'structured_reserved_wuwaterm_json');
});

test('corrupt, empty, binary, oversized, over-segment, and prototype-polluting inputs fail safely', () => {
  assert.equal(errorCode(() => parseSrt('   \n\t  ')), 'structured_empty_file');
  assert.equal(errorCode(() => parseSrt('1\n00:00:01,000 --> 00:00:02,000\nhello\u0000world')), 'structured_binary_content');
  assert.equal(errorCode(() => parseSrt('not an srt file at all')), 'structured_invalid_srt');
  assert.equal(errorCode(() => parseSrt('1\n00:00:01,000 --> 00:00:02,000\n   ')), 'structured_no_segments');

  assert.equal(errorCode(() => parseCsv('')), 'structured_empty_file');
  assert.equal(errorCode(() => parseCsv('source,target\n"unclosed quote,foo')), 'structured_invalid_csv');
  assert.equal(errorCode(() => parseCsv('source,target\n"abc"junk,foo')), 'structured_invalid_csv');
  assert.equal(errorCode(() => parseCsv('source,target\n')), 'structured_no_segments');

  assert.equal(errorCode(() => parseStructuredJson('{bad json')), 'structured_invalid_json');
  assert.equal(errorCode(() => parseStructuredJson('"bare string"')), 'structured_invalid_json');
  assert.equal(errorCode(() => parseStructuredJson('{"count": 1, "empty": "  "}')), 'structured_no_segments');
  assert.equal(errorCode(() => parseStructuredJson('{"__proto__": {"a": "b"}, "ok": "hi"}')), 'structured_forbidden_key');

  // Size ceiling (> 1 MiB)
  const hugeSrt = '1\n00:00:01,000 --> 00:00:02,000\n' + 'a'.repeat(MAX_STRUCTURED_FILE_BYTES + 16);
  assert.equal(errorCode(() => parseSrt(hugeSrt)), 'structured_too_large');

  // Segment ceiling (> 512 segments)
  const tooManyRows = ['source', ...Array.from({ length: MAX_STRUCTURED_SEGMENTS + 1 }, (_, i) => `row-${i}`)].join('\n');
  assert.equal(errorCode(() => parseCsv(tooManyRows)), 'structured_too_many_segments');

  // Deep JSON nesting (> 64 levels)
  const deepJson = '{"a":'.repeat(70) + '"hi"' + '}'.repeat(70);
  assert.equal(errorCode(() => parseStructuredJson(deepJson)), 'structured_too_deep');
});

test('structured JSON rejects decoded NUL, lone surrogates, and illegal C0 controls while allowing valid surrogate pairs and whitespace escapes', async () => {
  const rejected = [
    '{"dialogue": "今汐\\u0000你好"}', // decoded NUL
    '{"k": "\\ud800"}',                 // lone high surrogate
    '{"k": "\\udfff"}',                 // lone low surrogate
    '{"k": "\\udc00\\ud800"}',          // reversed surrogate pair
    '{"k": "a\\u0007b"}',               // C0 BEL
    '{"k": "\\u0001"}',                 // C0 SOH
    '{"k": "\\u000b"}',                 // C0 VT (even whitespace-only)
    '{"k": "\\u000c"}',                 // C0 FF (even whitespace-only)
    '{"k": "a\\u001fb"}',               // C0 US
  ];
  for (const body of rejected) {
    assert.equal(errorCode(() => parseStructuredJson(body)), 'structured_binary_content', body);
  }

  // Valid emoji surrogate pair (\uD83D\uDE00 = 😀) and \n / \t / \r escapes are allowed.
  const validJson = '{"emoji": "今汐\\uD83D\\uDE00", "multiline": "第一行\\n\\t第二行\\r\\n第三行"}';
  const parsed = parseStructuredJson(validJson, 'valid.json');
  assert.equal(parsed.envelope.segmentCount, 2);
  assert.equal(parsed.source, '今汐😀\n\n第一行\n\t第二行\n第三行');
  assert.equal(exportStructuredDocument(parsed.envelope, parsed.source).content, validJson);

  // WorkbenchController.importFile also surfaces structured_binary_content cleanly without replacing current draft.
  const doc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });
  doc.replaceWithText('保留原稿');
  const outcome = await doc.importFile(fileFromText('bad-escape.json', '{"dialogue": "今汐\\u0000你好"}'));
  assert.equal(outcome.status, 'error');
  assert.equal(doc.getSnapshot().error?.code, 'structured_binary_content');
  assert.equal(doc.getSnapshot().draft.source, '保留原稿');
});

test('CSV unedited cells/short rows and mixed CRLF/LF SRT round-trip byte-for-byte (Windows parity)', () => {
  const csvSamples = [
    'source,target\nA," B "\n',                       // quoted padding around translation
    'source,target\nA\nB,b\n\nC',                     // short rows with missing target column
    'source,target\r\n"a ""quoted"", cell",  \r\n',   // unquoted whitespace-only target cell
    'source\nA,metadata\n\nB',                        // extra metadata cell, no target column
  ];
  for (const sample of csvSamples) {
    const parsed = parseCsv(sample, 'parity.csv');
    const out = exportStructuredDocument(parsed.envelope, parsed.target, {
      sourceText: parsed.source,
      alignments: parsed.alignments,
    });
    assert.equal(out.content, sample, sample);
  }

  // Editing a padded CSV target cell preserves its original cell padding.
  const padded = parseCsv('source,target\nA," B "\n', 'pad.csv');
  assert.equal(exportStructuredDocument(padded.envelope, 'See').content, 'source,target\nA, See \n');

  // Mixed CRLF/LF SRT preserves every line terminator on both unmodified and translated export.
  const mixedSrt =
    '1\r\n00:00:01,000 --> 00:00:02,000\n今汐\r\n'
    + '\r\n'
    + '2\n00:00:03,000 --> 00:00:04,000\r\n天光已明\n';
  const parsedSrt = parseSrt(mixedSrt, 'mixed.srt');
  assert.equal(exportStructuredDocument(parsedSrt.envelope, parsedSrt.source).content, mixedSrt);
  assert.equal(
    exportStructuredDocument(parsedSrt.envelope, 'Jinhsi\n\nDawn').content,
    '1\r\n00:00:01,000 --> 00:00:02,000\nJinhsi\r\n\r\n2\n00:00:03,000 --> 00:00:04,000\r\nDawn\n',
  );

  // Mixed-EOL multi-line SRT (CRLF header + LF multi-line cue body): bilingual export must not
  // mistake CRLF-reconstructed source text for a translation and duplicate the cue body.
  const mixedMultilineSrt = '1\r\n00:00:01,000 --> 00:00:02,000\n甲\n乙\n';
  const parsedMixedMulti = parseSrt(mixedMultilineSrt, 'mixed-multi.srt');
  assert.equal(parsedMixedMulti.envelope.eol, '\r\n');
  assert.equal(
    exportStructuredDocument(parsedMixedMulti.envelope, parsedMixedMulti.source, { bilingual: true }).content,
    mixedMultilineSrt,
  );
  assert.equal(
    exportStructuredDocument(parsedMixedMulti.envelope, 'Alpha\nBeta', { bilingual: true }).content,
    '1\r\n00:00:01,000 --> 00:00:02,000\nAlpha\nBeta\r\n甲\n乙\n',
  );
});

test('WorkbenchController preserves UTF-8 BOM across SRT, CSV, and JSON import/export', async () => {
  const cases = [
    {
      name: 'bom.srt',
      body: '1\r\n00:00:01,000 --> 00:00:02,000\r\n今汐\r\n',
      target: 'Jinhsi',
      expectedBody: '1\r\n00:00:01,000 --> 00:00:02,000\r\nJinhsi\r\n',
    },
    {
      name: 'bom.csv',
      body: 'source,target\r\n今汐,\r\n',
      target: 'Jinhsi',
      expectedBody: 'source,target\r\n今汐,Jinhsi\r\n',
    },
    {
      name: 'bom.json',
      body: '{\n  "id": 9007199254740993,\n  "hero": "今汐"\n}\n',
      target: 'Jinhsi',
      expectedBody: '{\n  "id": 9007199254740993,\n  "hero": "Jinhsi"\n}\n',
    },
  ];

  for (const tc of cases) {
    const doc = createWorkbenchController({
      post: async () => { throw new Error('unexpected network call'); },
    });
    const outcome = await doc.importFile(fileFromBomUtf8(tc.name, tc.body));
    assert.equal(outcome.status, 'imported', tc.name);
    assert.equal(doc.getSnapshot().structuredFormat?.hasBom, true, `${tc.name} must preserve BOM flag`);
    doc.editText('target', tc.target);
    const exported = doc.exportStructured();
    assert.ok(exported, `${tc.name} export must succeed`);
    assert.equal(exported.content.charCodeAt(0), 0xfeff, `${tc.name} export must start with UTF-8 BOM`);
    assert.equal(exported.content, '\uFEFF' + tc.expectedBody, tc.name);
  }
});

test('WorkbenchController fails closed on paragraph mismatch (no silent shift) and honors explicit alignments for SRT/JSON/CSV', async () => {
  const doc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });

  // 1. JSON with 3 entries A/B/C: deleting B in target (AA\n\nCC) must fail closed and refuse download.
  const jsonText = '{"a": "A", "b": "B", "c": "C"}';
  const imported = await doc.importFile(fileFromText('abc.json', jsonText));
  assert.equal(imported.status, 'imported');
  doc.editText('target', 'AA\n\nCC');
  assert.equal(doc.exportStructured(), null);
  assert.equal(doc.getSnapshot().error?.code, 'structured_export_alignment_mismatch');

  // Adding an extra paragraph must also fail closed (no tail swallowing).
  doc.editText('target', 'AA\n\nBB\n\nCC\n\nDD');
  assert.equal(doc.exportStructured(), null);
  assert.equal(doc.getSnapshot().error?.code, 'structured_export_alignment_mismatch');

  // With explicit alignments (A->AA, B->null, C->CC), JSON export succeeds with B untouched and zero shift!
  doc.editText('target', 'AA\n\nCC');
  const alignedDraft = {
    ...doc.getSnapshot().draft,
    alignments: [
      { source: { start: scalarOffset(0), end: scalarOffset(1), text: 'A' }, target: { start: scalarOffset(0), end: scalarOffset(2), text: 'AA' } },
      { source: { start: scalarOffset(3), end: scalarOffset(4), text: 'B' }, target: null },
      { source: { start: scalarOffset(6), end: scalarOffset(7), text: 'C' }, target: { start: scalarOffset(4), end: scalarOffset(6), text: 'CC' } },
    ],
  };
  doc.edit(alignedDraft);
  const alignedOut = doc.exportStructured();
  assert.ok(alignedOut);
  assert.equal(alignedOut.content, '{"a": "AA", "b": "B", "c": "CC"}');

  // Deleting a source paragraph also fails closed even when target matches the reduced count.
  const srtDoc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });
  await srtDoc.importFile(fileFromText(
    'abc.srt',
    '1\n00:00:01,000 --> 00:00:02,000\nA\n\n2\n00:00:03,000 --> 00:00:04,000\nB\n\n3\n00:00:05,000 --> 00:00:06,000\nC\n',
  ));
  srtDoc.editText('source', 'A\n\nC');
  srtDoc.editText('target', 'AA\n\nCC');
  assert.equal(srtDoc.exportStructured(), null);
  assert.equal(srtDoc.getSnapshot().error?.code, 'structured_export_alignment_mismatch');

  // Counterexample 1: deleting B and appending D keeps paragraph count at 3, but source slot identities changed -> must fail closed!
  const identityDoc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });
  await identityDoc.importFile(fileFromText('abc.json', '{"a": "A", "b": "B", "c": "C"}'));
  identityDoc.editText('source', 'A\n\nC\n\nD');
  identityDoc.editText('target', 'AA\n\nCC\n\nDD');
  assert.equal(identityDoc.exportStructured(), null);
  assert.equal(identityDoc.getSnapshot().error?.code, 'structured_export_alignment_mismatch');

  // Counterexample 2: partially aligned CSV where user appends uncovered target paragraph DD -> must fail closed instead of silently dropping DD!
  const partialCsvDoc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });
  await partialCsvDoc.importFile(fileFromText('partial.csv', 'source,target\nA,AA\nB,\nC,CC\n'));
  assert.equal(partialCsvDoc.getSnapshot().draft.alignments?.length, 3);
  partialCsvDoc.editText('target', 'AA\n\nCC\n\nDD');
  assert.equal(partialCsvDoc.getSnapshot().draft.alignments?.length, 3);
  assert.equal(partialCsvDoc.exportStructured(), null);
  assert.equal(partialCsvDoc.getSnapshot().error?.code, 'structured_export_alignment_mismatch');
});

test('WorkbenchController preserves ragged CSV metadata columns, blank lines, and protects unsaved edits on column switch', async () => {
  const doc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });

  // Ragged CSV: header has 1 column, row 1 has extra metadata column, blank line between rows.
  const raggedCsv = 'source\nA,metadata\n\nB';
  const imported = await doc.importFile(fileFromText('ragged.csv', raggedCsv));
  assert.equal(imported.status, 'imported');
  doc.editText('target', 'AA\n\nBB');
  const out = doc.exportStructured();
  assert.ok(out);
  assert.equal(out.content, 'source,,target\nA,metadata,AA\n\nB,,BB');

  // Column switching on multi-column CSV: instant when unedited, gated by confirmation once edited.
  const tableDoc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });
  await tableDoc.importFile(fileFromText('cols.csv', 'speaker,source,note\n今汐,天光已明,开场\n长离,棋局已成,过场\n'));
  const immediate = tableDoc.setStructuredCsvColumns(0, -1);
  assert.equal(immediate.status, 'updated');
  assert.equal(tableDoc.getSnapshot().draft.source, '今汐\n\n长离');

  // After editing target, switching columns must ask confirmation instead of silently wiping edits.
  tableDoc.editText('target', 'Jinhsi\n\nChangli');
  const gated = tableDoc.setStructuredCsvColumns(1, -1);
  assert.equal(gated.status, 'needs_confirm');
  assert.equal(tableDoc.getSnapshot().draft.target, 'Jinhsi\n\nChangli');

  // Confirming applies the new column mapping and Undo restores the prior edited draft + column mapping.
  tableDoc.replaceWithStructured(gated.pendingStructured);
  assert.equal(tableDoc.getSnapshot().draft.source, '天光已明\n\n棋局已成');
  assert.equal(tableDoc.getSnapshot().draft.target, '');
  tableDoc.undo();
  assert.equal(tableDoc.getSnapshot().draft.target, 'Jinhsi\n\nChangli');
  assert.equal(tableDoc.getSnapshot().structuredFormat?.kind, 'csv');
  if (tableDoc.getSnapshot().structuredFormat?.kind === 'csv') {
    assert.equal(tableDoc.getSnapshot().structuredFormat.sourceColIndex, 0);
  }
});

test('WorkbenchController preserves workfile/termbase/TM boundaries and supports undo across structured imports', async () => {
  const doc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });

  const srt = '1\n00:00:01,000 --> 00:00:03,000\n今汐\n\n2\n00:00:04,000 --> 00:00:06,000\n声骸\n';
  const srtOutcome = await doc.importFile(fileFromText('trailer.srt', srt));
  assert.equal(srtOutcome.status, 'imported');
  assert.equal(doc.getSnapshot().workspaceMode, 'manuscript');
  doc.editText('target', 'Jinhsi\n\nEcho');

  // WuwaTerm termbase and TM JSONs are NEVER stolen by KV JSON import and keep current work intact.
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

  // Corrupt JSON still returns workfile_not_json for backward compatibility.
  const badJsonOutcome = await doc.importFile(fileFromText('corrupt.json', 'not json at all'));
  assert.equal(badJsonOutcome.status, 'error');
  assert.equal(doc.getSnapshot().error?.code, 'workfile_not_json');

  // WuwaTerm manuscript JSON still routes to workfile import.
  const wf = serializeWorkfile({ source: '今汐。', target: 'Jinhsi.', direction: 'en', alignments: null, choices: [], history: [] });
  const wfOutcome = await doc.importFile(fileFromText('saved.json', wf));
  assert.equal(wfOutcome.status, 'needs_confirm_workfile');

  // Importing KV JSON over unsaved SRT asks confirmation; confirming switches envelope, and Undo restores SRT envelope.
  const kvOutcome = await doc.importFile(fileFromText('strings.json', '{"id": 9007199254740993, "hero": "今汐", "weapon": "时和岁稔"}'));
  assert.equal(kvOutcome.status, 'needs_confirm_structured');
  doc.replaceWithStructured(kvOutcome.pendingStructured);
  assert.equal(doc.getSnapshot().structuredFormat?.kind, 'json');
  assert.equal(doc.getSnapshot().draft.source, '今汐\n\n时和岁稔');

  doc.editText('target', 'Jinhsi\n\nAges of Harvest');
  const kvExport = doc.exportStructured();
  assert.ok(kvExport);
  assert.equal(kvExport.content, '{"id": 9007199254740993, "hero": "Jinhsi", "weapon": "Ages of Harvest"}');

  doc.undo();
  doc.undo();
  assert.equal(doc.getSnapshot().structuredFormat?.kind, 'srt');
  assert.equal(doc.getSnapshot().draft.target, 'Jinhsi\n\nEcho');
});
