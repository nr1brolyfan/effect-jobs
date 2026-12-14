# CI

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on pull requests to
any branch. Manual dispatch and the nightly run (03:23 UTC) select all suites.
It does not publish, deploy, push changes or modify branch protection. Repository
owners can require `Verify` as the stable aggregate check.

## Local toolchain

Use Node 24.15.0 and Bun 1.4.2. Run `bun install --frozen-lockfile --ignore-scripts`
then `bun run workspace:prepare` to build the library and refresh local packages.
When upgrading an existing checkout, start with a clean dependency installation:
an old `node_modules/oxlint-tsgolint` can override the version supplied by Vite+.

`vite.config.ts` defines the workspace test projects, formatter and lint rules.
Use `bun run format` to format and sort imports, and `bun run lint` and
`bun run playground:lint` for type-aware checks. For fixes on selected files,
run `bun run effect-tsgo vp lint --fix <paths>`. The wrapper loads the Effect
rules from `tools/lint/oxlint.json`. Runtime-specific PostgreSQL tests invoke
Vitest directly so the chosen Node or Bun process runs the tests.

## Jobs

- **Select checks** compares the PR test merge to its first parent, counting
  renames as deletion plus addition. [CiScope](../scripts/CiScope.ts) combines
  checks for all paths. README and changelog need core only; docs add website,
  the playground guide also adds playground, and landing changes add website
  and landing. Dashboard sources and UI tests add playground. Driver changes
  run all application suites and their corresponding backend. Shared, unknown
  or empty diffs run the full PR matrix.
- **Check** runs `bun run verify:<suite>` in parallel on separate runners:
  - `core` (always): types, lint, format, workspace and website unit tests,
    release imports, API examples and soak harness tests.
  - `playground`: dashboard browser and E2E tests, UI controls and a three-project
    provider cleanup smoke test.
  - `native`: serializer, four local application profiles and the SQLite demo.
  - `website`: API reference, site types, site E2E, alignment and islands.
  - `landing`: row geometry and playback controls in headless Chromium.
  - `lifecycle` (nightly/manual): resource release across all website test files.
- **Verify** fails if selection fails, a selected check fails or a backend job
  is unexpectedly skipped. Inspect the selection log for the actual coverage.
- **DO SQLite qualification** runs local workerd and Alchemy in isolation.
- **PostgreSQL crash recovery** installs the isolated fixture with `npm ci`, pulls
  `postgres:16.15-alpine` explicitly, then runs the real-PG Vitest suite with JUnit.
  The suite owns its random loopback-only container and removes it on teardown.
  Missing infrastructure and failed assertions fail the job, not skip it.
- **PostgreSQL (node/bun)** runs the storage, operator, D6 transaction-bridge,
  schema and playground persistence suites against a fresh `postgres:16.15-alpine`
  container per runtime. Demo publication, detail reads and migration enforcement
  use this same disposable database with independent schemas.
  Root and both fixture dependency trees use frozen Bun locks. Files run serially
  because backend/D6 fixtures revoke and restore database-wide PUBLIC TEMP privileges.
  The runner checks the JSON report against [the suite inventory](../tests/postgresql/MatrixReport.ts):
  missing, empty, skipped, pending or failed suites/tests cannot produce a green job.
  Setup waits up to 30 seconds for an authenticated query through the same host
  port used by the suites; test failures themselves are never retried.

Jobs use ephemeral Ubuntu 24.04 runners with Node **24.15.0** and Bun **1.4.2** where needed.
Third-party actions are pinned to full commit SHAs; comments identify releases.
No repository/application secrets or existing database URLs are required.
The workflow uses `pull_request`, not `pull_request_target`, read-only contents
permission, and checkout without persisted credentials. New runs cancel older
runs for the same event and PR/ref. Suite timeouts are 15 minutes, backend timeouts 10.

The **30-minute soak is deliberately not part of this PR workflow**. Its
[development harness](../tests/benchmarks/postgresql/README.md) is available through
`bun run soak:postgresql` (plan only) or `bun run soak:postgresql --run` after its
documented setup. No scheduled soak job or manual soak workflow is added here.
The fast, database-free harness
support tests run through `test:soak` as part of the normal `verify` gate.

## Reports

Each Check suite uploads captured command logs on failure. The integration job uploads its
JUnit report, captured command logs, and available non-secret fixture
`metadata.json`/`resource.json` receipts even on failure. Artifacts expire after
seven days. GitHub's normal step logs remain available for setup failures before
file capture begins; a report cannot be guaranteed if the runner is lost.
The runtime matrix also uploads JSON/JUnit results and its cleanup receipt using
explicit report filenames. Its private `postgres.env` and `private-config.json` files
are removed on teardown and never included in artifacts, even if teardown fails.
The parent bounds each test child to seven minutes, and checks ownership before
container removal on success, failure, timeout or handled SIGINT/SIGTERM. SIGKILL
or runner loss cannot execute teardown; CI runners are disposable.

Artifact paths are an explicit allowlist under `/tmp/opencode/ci-evidence`.
Never upload entire `/tmp/opencode/effect-jobs-worker-crash-*` directories:
interrupted teardown can leave `postgres.env` or `private.json` credentials there.
JUnit generation does not convert failures into success: all command steps use
Bash `-e -o pipefail`, including pipelines through `tee`.

## Local reproduction

With the pinned tools installed, reproduce a suite by name:

```sh
bun install --frozen-lockfile --ignore-scripts
npm ci --prefix tests/qualification/do-sqlite-atomicity --ignore-scripts --no-audit --no-fund
npm ci --prefix tests/qualification/do-sqlite-alchemy --ignore-scripts --no-audit --no-fund
bun run test:browser:install
bun run verify:core
```

`bun run verify` runs the combined local build and test gate. For the full set
of application checks including provider cleanup, use `bun run verify:full`
with Docker and the digest-pinned PostgreSQL image from the native job.
Backend qualifications are separate.

For the runtime matrix, a Linux Docker host is also required:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
bun install --cwd tests/postgresql --frozen-lockfile --ignore-scripts
bun install --cwd tests/qualification/d6-pg --frozen-lockfile --ignore-scripts
docker pull postgres:16.15-alpine
bun run test:postgresql:matrix all
```

Use `node` or `bun` instead of `all` for a single variant. Reports default to a
fresh `/tmp/opencode/effect-jobs-pg-matrix-*/reports` directory; optionally set
`PG_MATRIX_EVIDENCE_DIRECTORY` to place reports under its runtime subdirectories.
No external database connection options are accepted. The older raw
`test:postgresql:node`/`bun` commands still require manually prepared resources;
they are not the CI completeness gate.

For crash recovery:

```sh
bun install --frozen-lockfile --ignore-scripts
npm ci --prefix tests/integration/worker-crash --ignore-scripts --no-audit --no-fund
docker pull postgres:16.15-alpine
mkdir -p /tmp/opencode/ci-evidence
bun run test:postgresql:crash --reporter=default --reporter=junit --outputFile.junit=/tmp/opencode/ci-evidence/worker-crash.junit.xml
```

Do not run other builds/tests in the same checkout while `verify` refreshes its
Bun-installed workspace copies. A local PASS validates these commands, not GitHub
runner setup, permissions or artifact upload. Those need the first hosted run;
adding this file does not authorize a push or workflow dispatch.
