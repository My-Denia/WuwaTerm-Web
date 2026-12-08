import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ciPath = fileURLToPath(new URL('../.github/workflows/ci.yml', import.meta.url));
const ciSource = readFileSync(ciPath, 'utf8');

function parseJobs(source) {
  const lines = source.split(/\r?\n/);
  const jobsIndex = lines.findIndex(line => line === 'jobs:');
  assert.notEqual(jobsIndex, -1, 'ci.yml must define top-level jobs:');
  const jobs = {};
  let currentName = null;
  let currentLines = [];
  for (let i = jobsIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^[a-zA-Z0-9_-]+:/.test(line)) break;
    const match = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (match) {
      if (currentName) jobs[currentName] = currentLines.join('\n');
      currentName = match[1];
      currentLines = [];
    } else if (currentName) {
      currentLines.push(line);
    }
  }
  if (currentName) jobs[currentName] = currentLines.join('\n');
  return jobs;
}

test('Web CI browser shards match --shard denominator and produce unique artifact names', () => {
  const jobs = parseJobs(ciSource);
  assert.ok(jobs.browser, 'browser job must exist');
  const matrixMatch = /^\s+shard:\s*\[([^\]]+)\]/m.exec(jobs.browser);
  assert.ok(matrixMatch, 'browser job must define matrix.shard');
  const shards = matrixMatch[1].split(',').map(part => Number(part.trim()));
  assert.deepEqual(shards, shards.map((_, i) => i + 1), 'shards must be 1..N without gaps');

  const shardCmdMatch = /npx playwright test --shard=\$\{\{\s*matrix\.shard\s*\}\}\/(\d+)/.exec(jobs.browser);
  assert.ok(shardCmdMatch, 'browser job must invoke playwright test with matrix.shard/total');
  assert.equal(Number(shardCmdMatch[1]), shards.length, 'playwright --shard total must match matrix.shard count');

  assert.match(
    jobs.browser,
    /name:\s*browser-results-shard-\$\{\{\s*matrix\.shard\s*\}\}/,
    'browser artifact upload must use a shard-unique name',
  );
});

test('Web CI aggregator job web gates all parallel web sub-jobs', () => {
  const jobs = parseJobs(ciSource);
  assert.ok(jobs.web, 'aggregator web job must exist');
  assert.match(jobs.web, /^\s+if:\s*always\(\)\s*&&\s*github\.event_name != 'schedule'/m);

  const expectedSubJobs = Object.keys(jobs).filter(name => !['web', 'contract', 'audit'].includes(name));
  assert.deepEqual(expectedSubJobs, ['checks', 'browser']);

  const needsMatch = /^\s+needs:\s*\[([^\]]+)\]/m.exec(jobs.web);
  assert.ok(needsMatch, 'web job must declare needs: [...]');
  const needs = needsMatch[1].split(',').map(part => part.trim());
  assert.deepEqual(needs.sort(), [...expectedSubJobs].sort());

  for (const subJob of expectedSubJobs) {
    assert.match(
      jobs.web,
      new RegExp(`\\$\\{\\{\\s*needs\\.${subJob}\\.result\\s*\\}\\}`),
      `web gate must inspect needs.${subJob}.result`,
    );
  }
});

test('Web CI checks keeps post-selfhost typecheck and build without trailing duplicate typecheck', () => {
  const jobs = parseJobs(ciSource);
  assert.ok(jobs.checks, 'checks job must exist');
  const postSelfhost = jobs.checks.split('npm run build:selfhost')[1];
  assert.ok(postSelfhost, 'checks job must run npm run build:selfhost');
  const postRuns = [...postSelfhost.matchAll(/^\s+- run:\s*(.+)$/gm)].map(m => m[1].trim());
  assert.deepEqual(postRuns, [
    'node tests/helpers/private-standalone-smoke.mjs /private',
    'npm run typecheck',
    'npm run build',
  ]);
});
