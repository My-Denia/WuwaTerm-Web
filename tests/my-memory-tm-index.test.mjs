// The MyMemory panel re-runs its TM lookup on every keystroke and segment
// switch. It must query the memoized TmLookupIndex snapshot instead of
// re-scanning (re-normalizing and re-masking) every entry per query, and
// the snapshot must rebuild whenever `entries` changes so a lookup can
// never read stale entries. Equivalence of the indexed hits themselves is
// pinned by tm-lookup-index.test.mjs; this guards the component wiring.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const component = readFileSync(
  fileURLToPath(new URL('../app/components/my-memory.tsx', import.meta.url)),
  'utf8',
);

test('MyMemory builds one TmLookupIndex per entries array and queries it', () => {
  assert.equal(component.includes('matchTranslationMemory'), false);
  assert.match(component, /\bbuildTmLookupIndex\b/);
  assert.match(component, /\bmatchTmLookupIndex\b/);
  assert.match(
    component,
    /const tmIndex = useMemo\(\(\) => buildTmLookupIndex\(entries\), \[entries\]\);/,
  );
  assert.match(
    component,
    /matches: matchTmLookupIndex\(tmIndex, deferredQuery\.sourceText, direction, \{/,
  );
});

test('MyMemory match memo depends on the index snapshot, never on stale entries', () => {
  // The match recomputes when the index object changes; the index itself
  // is rebuilt above exactly when the `entries` identity changes.
  assert.match(
    component,
    /\[tmIndex, deferredQuery, direction, currentTermsDbRevision, currentGameVersion\]/,
  );
});
