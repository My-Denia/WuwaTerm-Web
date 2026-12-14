import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createWorkbenchController } from '../lib/workbench-controller.ts';

// The workbench boundary while entity profiles are not consumed there: a v7 manuscript is rejected before any state change,
// so an import can never silently drop its skeleton, protection, profiles or semantic state.

const fileOf = (name, text) => {
  const bytes = new TextEncoder().encode(text);
  return { name, size: bytes.byteLength, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
};

test('a v7 manuscript is rejected at the workbench boundary and leaves the open manuscript untouched', async () => {
  const doc = createWorkbenchController();
  doc.replaceWithText('今汐出发。\n\n声骸出现。');
  doc.editText('target', 'Jinhsi leaves.\n\nEcho appears.');
  const before = doc.getSnapshot();
  const beforeSave = doc.save().content;

  // A v7 file with everything the boundary could lose: a structured skeleton, protection and a profile.
  const v6 = JSON.parse(readFileSync(new URL('../contracts/manuscript-v6/valid-v6-protected.json', import.meta.url), 'utf8'));
  const v7 = JSON.stringify({
    ...v6,
    format: 'wuwaterm-manuscript-v7',
    entity_profiles: [{ name: '今汐', rendering: 'Jinhsi', pronoun: 'she', address: '' }],
  });

  const outcome = await doc.importFile(fileOf('wuwaterm-manuscript.json', v7));
  assert.equal(outcome.status, 'error');
  const after = doc.getSnapshot();
  assert.equal(after.error.code, 'workfile_unsupported_format');
  for (const key of ['draft', 'choices', 'reports', 'semantic', 'formatEnvelope', 'paragraphProtection', 'entityProfiles']) {
    assert.deepEqual(after[key], before[key], key);
  }
  assert.equal(doc.save().content, beforeSave, 'the saved manuscript is unchanged');
});
