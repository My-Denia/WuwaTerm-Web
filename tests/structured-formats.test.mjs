import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

function fileFromText(name, text) {
  const bytes = new TextEncoder().encode(text);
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
  assert.equal(unchanged.segmentMismatch, false);

  // Translated monolingual export keeps exact timecodes, coordinates, BOM, CRLF, and multi-line breaks.
  const translatedTarget = 'Jinhsi stands atop Jinzhou,\ngazing at the distant Tacet Discord outbreak.\n\n"Dawn has broken."';
  const mono = exportStructuredDocument(parsed.envelope, translatedTarget);
  assert.equal(mono.filename, 'pv-ep01-translated.srt');
  assert.equal(mono.exportedCount, 2);
  assert.equal(mono.untranslatedCount, 0);
  assert.equal(mono.segmentMismatch, false);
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
  assert.equal(parsed.envelope.slotCount, 3); // row 101 (1 slot) + row 102 (2 slots due to blank line)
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
  assert.equal(exported.segmentMismatch, false);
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
  const unchangedTsv = exportStructuredDocument(parsedTsv.envelope, parsedTsv.target, { alignments: parsedTsv.alignments });
  assert.equal(unchangedTsv.content, tsvInput);

  // Filling all 3 rows updates only the translated column while keeping metadata and tab delimiter.
  const fullTsv = exportStructuredDocument(parsedTsv.envelope, 'Jinhsi\n\nEcho\n\nJiyan');
  assert.equal(fullTsv.filename, 'terms-translated.tsv');
  assert.equal(fullTsv.content, 'id\toriginal\ttranslated\tnote\n1\t今汐\tJinhsi\t主角\n2\t声骸\tEcho\t术语\n3\t忌炎\tJiyan\t将军\n');
});

test('nested key-value JSON preserves key paths, non-string fields, indentation, CRLF, and rejects WuwaTerm internal schemas', () => {
  const nestedJson = [
    '{',
    '    "meta": {',
    '        "version": 3,',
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
  assert.equal(parsed.envelope.indent, '    ');
  assert.equal(parsed.envelope.eol, '\r\n');
  assert.equal(parsed.envelope.segmentCount, 4);
  assert.equal(parsed.source, '今州城\n\n共鸣回路\n\n第一句台词\n\n第二句\n换行台词');

  // Unmodified round-trip matches byte-for-byte.
  assert.equal(exportStructuredDocument(parsed.envelope, parsed.source).content, nestedJson);

  // Translated export writes back to exact paths while keeping non-string values and 4-space CRLF formatting.
  const translated = 'Jinzhou City\n\nForte Circuit\n\nFirst dialogue line\n\nSecond\nwrapped line';
  const out = exportStructuredDocument(parsed.envelope, translated);
  assert.equal(out.filename, 'dialog-translated.json');
  assert.equal(out.exportedCount, 4);
  assert.equal(out.segmentMismatch, false);
  const reparsed = JSON.parse(out.content);
  assert.deepEqual(reparsed, {
    meta: { version: 3, active: true, empty: '', note: null },
    ui: {
      title: 'Jinzhou City',
      toString: 'Forte Circuit',
      lines: ['First dialogue line', 'Second\nwrapped line'],
    },
  });
  assert.equal(out.content.includes('\r\n    "ui": {\r\n'), true);

  // Minified JSON stays minified on export.
  const minified = '{"a":"今汐","b":42}';
  const minParsed = parseStructuredJson(minified, 'min.json');
  assert.equal(exportStructuredDocument(minParsed.envelope, 'Jinhsi').content, '{"a":"Jinhsi","b":42}');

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

test('WorkbenchController routes SRT/CSV/JSON cleanly, preserves workfile/termbase/TM boundaries, and supports undo', async () => {
  const doc = createWorkbenchController({
    post: async () => { throw new Error('unexpected network call'); },
  });

  // 1. Import SRT directly into empty workspace -> switches to manuscript mode and tracks structuredFormat.
  const srt = '1\n00:00:01,000 --> 00:00:03,000\n今汐\n\n2\n00:00:04,000 --> 00:00:06,000\n声骸\n';
  const srtOutcome = await doc.importFile(fileFromText('trailer.srt', srt));
  assert.equal(srtOutcome.status, 'imported');
  assert.equal(doc.getSnapshot().workspaceMode, 'manuscript');
  assert.equal(doc.getSnapshot().structuredFormat?.kind, 'srt');
  assert.equal(doc.getSnapshot().notice, 'importedStructuredSrt');
  assert.equal(doc.getSnapshot().draft.source, '今汐\n\n声骸');

  // Translate in editor and export monolingual + bilingual SRT.
  doc.editText('target', 'Jinhsi\n\nEcho');
  const monoOut = doc.exportStructured({ bilingual: false });
  assert.ok(monoOut);
  assert.equal(monoOut.filename, 'trailer-translated.srt');
  assert.equal(monoOut.content, '1\n00:00:01,000 --> 00:00:03,000\nJinhsi\n\n2\n00:00:04,000 --> 00:00:06,000\nEcho\n');

  const biOut = doc.exportStructured({ bilingual: true });
  assert.ok(biOut);
  assert.equal(biOut.filename, 'trailer-bilingual.srt');
  assert.equal(biOut.content, '1\n00:00:01,000 --> 00:00:03,000\nJinhsi\n今汐\n\n2\n00:00:04,000 --> 00:00:06,000\nEcho\n声骸\n');

  // 2. WuwaTerm termbase and TM JSONs are NEVER stolen by KV JSON import and keep current work intact.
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

  // 3. Corrupt JSON still returns workfile_not_json for backward compatibility.
  const badJsonOutcome = await doc.importFile(fileFromText('corrupt.json', 'not json at all'));
  assert.equal(badJsonOutcome.status, 'error');
  assert.equal(doc.getSnapshot().error?.code, 'workfile_not_json');

  // 4. WuwaTerm manuscript JSON still routes to workfile import (asks confirmation because SRT work is unsaved).
  const wf = serializeWorkfile({ source: '今汐。', target: 'Jinhsi.', direction: 'en', alignments: null, choices: [], history: [] });
  const wfOutcome = await doc.importFile(fileFromText('saved.json', wf));
  assert.equal(wfOutcome.status, 'needs_confirm_workfile');

  // 5. Importing KV JSON over unsaved SRT asks confirmation; confirming switches envelope, and Undo restores SRT envelope!
  const kvOutcome = await doc.importFile(fileFromText('strings.json', '{"hero": "今汐", "weapon": "时和岁稔"}'));
  assert.equal(kvOutcome.status, 'needs_confirm_structured');
  doc.replaceWithStructured(kvOutcome.pendingStructured);
  assert.equal(doc.getSnapshot().structuredFormat?.kind, 'json');
  assert.equal(doc.getSnapshot().draft.source, '今汐\n\n时和岁稔');

  doc.undo();
  assert.equal(doc.getSnapshot().structuredFormat?.kind, 'srt');
  assert.equal(doc.getSnapshot().draft.target, 'Jinhsi\n\nEcho');
});

test('lib/structured-formats.ts has zero React imports and stays ES2017 regex-compatible', () => {
  const src = readFileSync(fileURLToPath(new URL('../lib/structured-formats.ts', import.meta.url)), 'utf8');
  assert.equal(/\bfrom\s+['"]react['"]/u.test(src), false, 'must not import react');
  assert.equal(/\(\?<[=!]/u.test(src), false, 'must not use ES2018 lookbehind');
  assert.equal(/\(\?<[A-Za-z_]/u.test(src), false, 'must not use ES2018 named capture groups');
});
