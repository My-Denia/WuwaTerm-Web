// Classify a pull request's changed paths into CI jobs.
//
// Prints `name=true|false` lines for $GITHUB_OUTPUT. Routing is fail-wide:
// a path that matches no known category enables every job, and an empty
// file list does too. Docs-only changes enable nothing.
//
// Usage:
//   node classify-ci-changes.mjs --all
//   node classify-ci-changes.mjs --files <path-with-one-path-per-line>
//   node classify-ci-changes.mjs < paths.txt
import { readFileSync } from 'node:fs';

const ALL = { public: true, checks: true, browser: true, selfhost: true, contract: true };
const flags = { public: false, checks: false, browser: false, selfhost: false, contract: false };

function enable(names) {
  for (const name of names) flags[name] = true;
}

const ROOT_CONFIG = /^(?:package\.json|package-lock\.json|\.npmrc|tsconfig[^/]*\.json|eslint\.config\.[^/]+|vite\.config\.[^/]+|next\.config\.[^/]+|playwright\.config\.[^/]+|drizzle\.config\.[^/]+)$/;

function classify(path) {
  const p = path.replace(/^\.\//, '');
  // Cross-repository contract data and its tests. Checked before the
  // Markdown rule so contract SPEC.md files stay contract changes.
  if (p.startsWith('contracts/') || p.startsWith('tests/contracts/')) {
    enable(['contract', 'checks']);
  } else if (p.endsWith('.md') || p === 'LICENSE' || p.startsWith('licenses/')) {
    // Documentation only: no build, browser, self-host or contract job.
  } else if (/^scripts\/(?:package-selfhost|start-selfhost|publish-selfhost).*\.mjs$/.test(p)) {
    enable(['selfhost', 'checks']);
  } else if (p === 'Dockerfile' || p === '.dockerignore') {
    enable(['selfhost']);
  } else if (
    p.startsWith('.github/') || p.startsWith('scripts/') || p.startsWith('vendor/') ||
    p.startsWith('drizzle/') || p.startsWith('migration/') || ROOT_CONFIG.test(p)
  ) {
    enable(Object.keys(ALL));
  } else if (p === 'proxy.ts' || /^middleware\./.test(p)) {
    // The same-origin proxy runs in both builds and fronts the BFF.
    enable(Object.keys(ALL));
  } else if (p.startsWith('lib/generated/') || p.startsWith('app/api/')) {
    // Shared contract types and BFF routes.
    enable(['public', 'checks', 'browser', 'contract']);
  } else if (p.startsWith('lib/runtime/')) {
    enable(['selfhost', 'checks']);
  } else if (p === 'instrumentation.ts') {
    enable(['public', 'checks', 'selfhost']);
  } else if (
    p === 'tests/helpers/private-standalone-smoke.mjs' ||
    p === 'tests/selfhost-publication.test.mjs' ||
    p === 'tests/node-runtime.test.mjs' ||
    p === 'tests/private-auth.test.mjs'
  ) {
    enable(['selfhost', 'checks']);
  } else if (p.startsWith('tests/built/')) {
    enable(['public', 'checks']);
  } else if (p.startsWith('tests/browser/') || p.startsWith('tests/')) {
    enable(['public', 'checks', 'browser']);
  } else if (p.startsWith('app/') || p.startsWith('lib/') || p.startsWith('public/')) {
    enable(['public', 'checks', 'browser']);
  } else {
    // Unknown path: run everything rather than guessing it is inert.
    enable(Object.keys(ALL));
  }
}

const args = process.argv.slice(2);
let files;
if (args[0] === '--all') {
  enable(Object.keys(ALL));
  files = [];
} else {
  const text = args[0] === '--files' ? readFileSync(args[1], 'utf8') : readFileSync(0, 'utf8');
  files = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (files.length === 0) enable(Object.keys(ALL));
  for (const file of files) classify(file);
}

// Invariants the workflow relies on: contract changes also run the
// unit/built checks, and `checks`/`browser` consume the public artifact.
if (flags.contract) flags.checks = true;
if (flags.checks || flags.browser) flags.public = true;

for (const name of ['public', 'checks', 'browser', 'selfhost', 'contract']) {
  console.log(`${name}=${flags[name]}`);
}
console.error(
  `classify-ci-changes: files=${files.length} public=${flags.public} checks=${flags.checks} ` +
  `browser=${flags.browser} selfhost=${flags.selfhost} contract=${flags.contract}`,
);
