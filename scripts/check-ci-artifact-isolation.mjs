// Falsifiable isolation checks for the two CI builds.
//
// public:   the vinext artifact in dist/ exists, no self-host output
//           (.next-selfhost/) sits next to it, and no client-emitted file
//           carries the self-host `/private` base path. Secret scanning
//           itself is `npm run verify:no-client-secret`, run alongside.
// selfhost: the Next standalone output exists under .next-selfhost/,
//           the public dist/ and vinext .next/ trees were not created,
//           and no client-emitted self-host file carries a server-only
//           environment name or a synthetic secret canary. The
//           `/private` base path is expected here and is not a finding;
//           the standalone smoke test proves it is actually applied.
//
// Usage: node scripts/check-ci-artifact-isolation.mjs <public|selfhost> [root]
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireBuiltArtifact } from './check-built-artifact.mjs';

const mode = process.argv[2];
const root = process.argv[3]
  ? join(process.argv[3])
  : fileURLToPath(new URL('../', import.meta.url));

const serverEnvNames = [
  'WUWATERM_API_BASE_URL',
  'WUWATERM_API_ALLOWED_HOST',
  'WUWATERM_SITE_DEVICE_TOKEN',
];
const syntheticCanaries = [
  'SYNTHETIC_DEVICE_SENTINEL_74A1C9',
  'SYNTHETIC_PRODUCT_TOKEN_61E8',
  'not-a-real-service.invalid',
  'api.wuwaterm-test.net',
];
const scanExtensions = new Set(['.html', '.js', '.css', '.json']);

function* walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

function scan(roots, needles, label) {
  let scanned = 0;
  for (const emittedRoot of roots) {
    const absolute = join(root, emittedRoot);
    if (!existsSync(absolute)) continue;
    for (const file of walk(absolute)) {
      if (!scanExtensions.has(extname(file))) continue;
      scanned += 1;
      const text = readFileSync(file, 'utf8');
      for (const needle of needles) {
        assert.equal(text.includes(needle), false, `${label}: ${relative(root, file)} exposes ${needle}`);
      }
    }
  }
  assert.ok(scanned > 0, `${label}: no scannable client artifacts`);
  return scanned;
}

if (mode === 'public') {
  requireBuiltArtifact(root);
  assert.equal(existsSync(join(root, '.next-selfhost')), false,
    'public build polluted by self-host output (.next-selfhost present)');
  const scanned = scan(['dist/client', 'dist/assets'], ['/private'], 'public isolation');
  console.log(`check-ci-artifact-isolation public PASS (${scanned} client artifacts scanned, no /private, no .next-selfhost)`);
} else if (mode === 'selfhost') {
  const standalone = join(root, '.next-selfhost', 'standalone');
  assert.equal(existsSync(join(standalone, 'server.js')), true,
    'self-host standalone server missing; run build:selfhost first');
  assert.equal(existsSync(join(root, 'dist')), false,
    'self-host build polluted the public dist/ output');
  assert.equal(existsSync(join(root, '.next')), false,
    'self-host build polluted the vinext .next/ output (distDir must stay .next-selfhost)');
  const scanned = scan(
    ['.next-selfhost/standalone/.next-selfhost/static'],
    [...serverEnvNames, ...syntheticCanaries],
    'selfhost isolation',
  );
  console.log(`check-ci-artifact-isolation selfhost PASS (${scanned} client artifacts scanned, no server env names, no dist/ or .next/)`);
} else {
  console.error('usage: check-ci-artifact-isolation.mjs <public|selfhost> [root]');
  process.exitCode = 2;
}
