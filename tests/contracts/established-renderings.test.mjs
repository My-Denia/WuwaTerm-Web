// Cross-checks the vendored fixture in `tests/fixtures/established-renderings-v1.json`
// against the pinned backend checkout's own copy. The copy is vendored because the
// current release pin (Core v0.24.0, f48597a...) predates the fixture's introduction
// in Core 9f8b1362928f86b134f18d9bbcc58f937101982d; until the pin catches up this
// test skips with that reason, and from then on any drift between the Web copy and
// Core's fixture fails the contract job (including Core CI, which passes its own
// candidate commit as the backend root). Behavior itself is pinned by
// `tests/established-renderings-contract.test.mjs`, which needs no backend checkout.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { requireBackendCheckout } from './backend-source.mjs';

test('vendored established-renderings fixture matches the backend checkout', (t) => {
  const backendRoot = requireBackendCheckout();
  const backendFixturePath = join(backendRoot, 'contracts', 'established-renderings-v1.json');
  if (!existsSync(backendFixturePath)) {
    t.skip('pinned backend predates contracts/established-renderings-v1.json (Core 9f8b1362); vendored copy is pinned by tests/established-renderings-contract.test.mjs');
    return;
  }
  const vendored = JSON.parse(readFileSync(new URL('../fixtures/established-renderings-v1.json', import.meta.url), 'utf8'));
  const backend = JSON.parse(readFileSync(backendFixturePath, 'utf8'));
  assert.deepEqual(vendored, backend);
});
