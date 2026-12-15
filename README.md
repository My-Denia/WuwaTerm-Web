# WuwaTerm Web

The public WuwaTerm workbench: official-term lookup, term-locked translation,
review of existing translations, and resumable local manuscripts. The browser
uses a same-origin proxy; authoritative terminology and translation logic remain
in the [Python backend](https://github.com/My-Denia/WuwaTerm).

> **The Web source now lives in the main repository.** The workbench is
> maintained in [`web/`](https://github.com/My-Denia/WuwaTerm/tree/main/web)
> of [My-Denia/WuwaTerm](https://github.com/My-Denia/WuwaTerm), the single
> maintained source for the workbench. File issues in the
> [main repository tracker](https://github.com/My-Denia/WuwaTerm/issues). Web
> product releases (`web-v*`) are published there too; see
> [Web product releases](https://github.com/My-Denia/WuwaTerm/blob/main/docs/web-release.md).
> This repository keeps its history and the releases published before the
> move, including `v0.17.0`, which remain downloadable for pinned consumers.
> The public site at <https://wuwaterm.denia-official.chatgpt.site> is unchanged.

Public beta: <https://wuwaterm.denia-official.chatgpt.site>. This is a shared,
best-effort pool with no SLA or per-visitor fairness guarantee.

The same workbench can also run privately on your own host with a configured
Core API and an authenticated HTTPS reverse proxy. See the
[self-hosting guide](docs/self-hosting.md) for the standalone and Docker paths.

For local use, `npm run build:local` emits a standalone static tree in
`dist-local/`. Serve it at the root of a compatible local Core and open the
one-time launch link printed by Core. Core sets an HttpOnly session and redirects
to `/`. The workbench uses same-origin `/v1` routes without a Web proxy or shared
pool. Initialize the pinned dictionary on first use. Model settings last until
Core exits. Save manuscripts as `.wuwaterm` files and export confirmed translation
memory separately before closing the tab. The static build does not package Core.

The workbench cannot confirm the download reached disk. Link departures ask first
when work cannot be restored from the imported manuscript. Cross-page links load
a full document, so Back, Forward and reload use the browser's own warning.
Cancelling leaves the current manuscript, decisions and reports in place.
A crash or forced quit can also discard the page. See the
[privacy boundary](docs/privacy-and-llm.md) and [product guide](docs/sites.md).

**Send personal references** is off by default. When the backend supports
`user-memory-context-v1` and translation context, you can enable it to send
matching personal terms and notes and up to three similar confirmed translations
per segment to the connected backend and model. This site remembers the choice
in browser local storage. Turning it off takes effect on the next request.
Document anchors follow the manuscript context setting independently.

## Development and verification

New Web work goes to the main repository. For the code kept here, verification
runs on CI. Push a branch and open a pull request (a draft is
enough): `Web CI` starts on every pull request and on pushes to `main`, and a
push to another branch alone starts nothing. Its `web` job runs, with Node 24
and npm 11.6.2:

```sh
npm ci --no-audit
npm test
npm run typecheck
npm run lint
npm run build
npm run verify:no-client-secret
npm run test:built
npx playwright install chromium
WUWATERM_BROWSER_BUILT=1 npm run test:browser
```

and then the self-host bundle build and the `/private` standalone smoke. To
reproduce a failed run of those two CI steps, the build needs the path prefix
and the smoke needs a state directory:

```sh
NEXT_PUBLIC_WUWATERM_BASE_PATH=/private npm run build:selfhost
TASK_STATE_ROOT="$(mktemp -d)" node tests/helpers/private-standalone-smoke.mjs /private
```

To reproduce one failing test, run its file, for example
`node --test tests/dictionary-labels.test.mjs`; put
`--test-name-pattern='<name>'` before the file to run only the tests whose name
matches that regular expression. The commands above are the reference for
reproducing a red CI job.

`npm audit --json` runs in the manual `audit` CI job (`workflow_dispatch`). The
`dependency-audit` workflow additionally gates the production tree
(`npm audit --omit=dev --json`) on pull requests that touch a dependency file and
on pushes to `main`. Both commands can also be run locally when updating
dependencies.
`npm run dev` starts local development. Tests use synthetic upstream responses
and local D1 storage;
they do not consume production quota. Details and limits of the evidence are in
[tests/README.md](tests/README.md).

## Backend compatibility and delivery

[contracts/backend-ref.txt](contracts/backend-ref.txt) pins the producer checked
by CI. The contract job checks real Python `/v1/meta` responses through this
repository's BFF and compares dictionary label keys and desktop Chinese labels.
CI runs it on every pull request. To reproduce a red run, check out the backend
and the Windows client at the commits CI uses (`contracts/backend-ref.txt` and
`contracts/windows-ref.txt`), install the backend, and run the contract tests:

```sh
git clone https://github.com/My-Denia/WuwaTerm.git /path/to/backend
git -C /path/to/backend checkout --detach "$(cat contracts/backend-ref.txt)"
git clone https://github.com/My-Denia/WuwaTerm-Windows.git /path/to/windows
git -C /path/to/windows checkout --detach "$(cat contracts/windows-ref.txt)"
# Core v0.23.0+ requires the native _wuwaterm_text_kernel extension (no
# pure-Python fallback); build and install its wheel first. This needs a
# Rust toolchain (cargo) on PATH, exactly as in the contract CI job:
python -m pip install maturin==1.16.0
WUWATERM_KERNEL_SOURCE_COMMIT="$(cat contracts/backend-ref.txt)" maturin build --locked --release --manifest-path /path/to/backend/crates/wuwaterm-text-kernel-py/Cargo.toml --interpreter python --out /tmp/wuwaterm-native-wheel
python -m pip install --force-reinstall /tmp/wuwaterm-native-wheel/*.whl
python -m pip install -e '/path/to/backend[dev]'
WUWATERM_BACKEND_ROOT=/path/to/backend WUWATERM_WINDOWS_ROOT=/path/to/windows npm run test:contract
cd /path/to/backend
WUWATERM_WEB_ROOT=/path/to/web python -m pytest -m cross_component tests/test_meta_site_contract.py
```

`test:contract` requires each folder to be a repository root. The Windows folder
must have the commit named in `contracts/windows-ref.txt` checked out, with its
sources unmodified. The backend folder must have an unmodified `src/`; CI uses
the commit in `contracts/backend-ref.txt`, and the test does not compare the
backend commit with that file, so a Core candidate commit also works.

The backend checkout needs its documented Python development dependencies. The
contract job also starts that checkout's own `POST /v1/reviews` on a loopback
socket and sends `dense-128`/`reason-v1` requests through this repository's BFF,
including one body above 32 KiB, so it needs an interpreter that can import the
backend; the suite takes the checkout's `.venv` or `python3`, and
`WUWATERM_CORE_PYTHON` names another one.
Changes to strict response shapes require coordinated consumer/producer PRs;
adding a `/v1` field is not automatically compatible with the strict BFF.
See [cross-repository delivery](docs/cross-repository-delivery.md).

Work remains coordinated through the existing WuwaTerm Project and its
[unified GitHub entry](https://github.com/users/My-Denia/projects/1). Do not
create a parallel authoritative backlog. The Core repository owns authoritative
translation, terminology review, HTTP API, dictionary construction/validation,
common deployment/recovery tools and the Web workbench source under `web/`.
[Telegram](https://github.com/My-Denia/WuwaTerm-Telegram)
and [Windows](https://github.com/My-Denia/WuwaTerm-Windows) own their product
source and delivery, reusing the pinned Core package and protected HTTP API
respectively. Public and self-hosted Web are built from `web/`; Sites is its
hosting target. Repository and release status is recorded separately from
production adoption.

## Publishing a self-host release

Self-host release candidates and publication are maintained in the main
repository. [Web product releases](https://github.com/My-Denia/WuwaTerm/blob/main/docs/web-release.md)
documents the `web-v*` candidate/publication flow and its assets.

Releases already published here, including `v0.17.0`, stay available for
download. They are not rebuilt or republished from this repository, so pinned
consumers keep working.

## Source and hosting

This repository starts from the tracked `site/` tree at backend commit
`3c51ca340f0e5c1dc0c0cf4e32ff6703af9ba841`. Every original file blob is recorded
in [migration/source.json](migration/source.json); earlier history remains in
the backend repository. Extraction adapts the test paths and adds repository
CI and documentation. It does not establish a new production deployment. The
Web source is now maintained in the main repository under `web/`; this
repository keeps the history and the releases published before the move.

The existing `.openai/hosting.json` resource binding is preserved. Publishing,
credential changes and production migrations are separate operations. Never
commit credentials, generated dictionaries, upstream game data or production logs.

Source code is MIT licensed. Game data and terminology are not redistributed.
