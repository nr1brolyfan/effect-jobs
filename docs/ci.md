# CI and local verification

Use **Node 24.15.0**, **npm 11.12.1** and **Bun 1.4.2** on Linux. Use a clean
checkout so another build cannot replace `dist` or the workspace file
dependency while tests are running. The browser checks use the Chromium
revision installed by the pinned Playwright package.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run test:browser:install
bun run verify
```

`verify` refreshes workspace packages, applies the pinned Effect TypeScript
patch and installs the isolated SQLite fixture with `npm ci`. It checks
types, lint and formatting, builds the playground and site, exercises the
local SQLite preview, runs all four Vitest projects and checks the examples,
release import rules, telemetry and soak harness. Use `bun run verify:full`
to include the native playground, API reference, site types, landing page
checks, static Workers hosting qualification and browser provider teardown.

For focused work, run `bun run workspace:prepare` after changing the library.
Run `npm ci --prefix tests/qualification/do-sqlite-alchemy --ignore-scripts`
before running `bun run lint` separately. Use `bun run playground:lint` for
the applications and `bun run format:check` for the whole checkout.
`vite.config.ts` defines the projects and formatting rules; `effect-tsgo`
loads the [Effect lint configuration](../tools/lint/oxlint.json).

## Type safety

The library, tests, scripts, playground and website inherit
[`tsconfig.strict.json`](../tsconfig.strict.json). Keep the two Cloudflare
examples self-contained: their compiler settings must also work when copied
outside the workspace. `bun run check` checks both the source project and
the library build, including dependency declarations. The patched compiler
also rejects lost Effect errors, missing services and floating Effects.

Use declared fields for known keys and bracket access for open dictionaries
such as `process.env`. A lookup can return `undefined`. Narrow it before use.
Model alternatives with a discriminated union when a field is valid only in
one state. Decode external data before constructing those states.
Oxlint requires exhaustive switches over unions and rejects `@ts-ignore`
and `@ts-nocheck`. Use a described `@ts-expect-error` in a negative type test
so the test fails if the invalid call becomes legal.

The [Vite+ lint options](../vite.config.ts) allow numbers and booleans in
template strings. Narrow nullable values and decode untyped input before
interpolation. Select a meaningful field for object labels and keys.
The condition check permits literal loops such as `while (true)`. When it
flags a runtime guard, keep validating external input at the boundary;
TypeScript's guarantees only hold for callers that respect the declared types.
Oxlint also rejects duplicate object keys and empty Effect pipes.

The playground, Astro, Cloudflare fixtures and the README program that
imports the Cloudflare provider use `skipLibCheck` for conflicting or missing
ambient declarations. The same strict checks still apply to their source.
[`tests/toolchain.test.ts`](../tests/toolchain.test.ts) compiles invalid
programs to verify the diagnostics used by CI.

## Database and Worker checks

PostgreSQL requires Docker and the image below. Each suite owns a temporary
loopback-only database. The harness verifies container identity before removal.
Never pass a production URL. Bun runs the shared SQLite suite as well.

```sh
docker pull postgres:16.15-alpine
bun run check:postgresql
bun run test:postgresql:node
bun run test:postgresql:bun
bun run test:postgresql:crash
bun run soak:postgresql --run --smoke
bun run qualify:docs:orders
bun run qualify:cloudflare:alchemy
```

The crash suite kills a real worker process and checks recovery and fencing.
The [soak harness](../tests/benchmarks/postgresql/README.md) defaults to
printing a plan. `--run` without `--smoke` starts the separate 30-minute
workload. The coordinator example installs its locked dependencies before
running local Alchemy and workerd against disposable PostgreSQL.

For SQLite alone:

```sh
bun run test:sqlite:bun
ALCHEMY_TEST_DEV=true bun run qualify:cloudflare:sqlite
```

The Durable Object harness requires `unshare -Urnp`, `ip`, `timeout` and
permission to bring up loopback in a new network namespace. It checks the
local-mode guard, installs the locked toolchain in a temporary directory
and discards workerd state on exit. For the packed tests, follow
[the candidate procedure](releasing.md) and keep the same archive and
adjacent receipts throughout:

```sh
bun run qualify:postgresql:installed
ALCHEMY_TEST_DEV=true sh examples/cloudflare-do-sqlite/Run.sh "$EFFECT_JOBS_ARCHIVE"
```

`qualify:release` runs the OTLP probes on Node and Bun from the installed
portable consumer. The [release contract](../specs/release-qualification.md)
describes the other installed checks and separate hosted requirements.

## GitHub Actions

[CI](../.github/workflows/ci.yml) runs on pull requests, manual dispatch and
the nightly schedule at 03:23 UTC. The [selector](../scripts/CiScope.ts)
compares the PR test merge to its first parent and treats renames as deletion
plus addition. Shared code, unknown paths and empty diffs select all regular
suites. Manual and nightly runs also select `lifecycle`.

| Suite | Coverage |
| --- | --- |
| `core` | Always: static checks, application build, workspace and website unit tests, examples and telemetry. |
| `playground` | SQLite scenario and operator qualification, Chromium controls and dashboard, provider cleanup smoke test. |
| `native` | Dashboard build and local Alchemy Durable Object on workerd. |
| `website` | Reference generation check, site types, built guide, routes, alignment, islands and static assets served locally through the Workers asset layer. |
| `landing` | Landing page layout and interactive playback in Chromium. |
| `lifecycle` | All website test files in finite partitions, with explicit resource cleanup and natural process exit. |

Use `bun run verify:<suite>` to reproduce one row. The candidate job always
checks the tarball and both installed consumers. Driver changes also select
their storage checks. SQLite runs in the Bun matrix or separately when
PostgreSQL is absent. The candidate job exercises both source and packed
Durable Objects for SQLite changes. On Ubuntu runners the job can load a
temporary AppArmor profile for `unshare`; it removes that profile on exit.
PostgreSQL selects installed, Node, Bun, crash, smoke and coordinator checks.

`Verify` requires the candidate, selected checks and expected PostgreSQL
jobs to succeed. The workflow uses read-only repository access, pinned
actions and checkout without persisted credentials. It neither publishes
packages nor deploys infrastructure. A local pass covers the commands;
runner setup and artifact upload require a hosted run.

## Failure evidence

`bash -e -o pipefail` propagates command failures through `tee`. Application
jobs upload failure logs. The candidate and database jobs retain selected
logs, candidate digests and receipts or crash JUnit output for seven days.
The full local installed-consumer evidence is under `.toolchain/release`.
Never upload entire temporary database directories, local Alchemy state,
environment files, connection strings or unreviewed traces. Process death
can bypass teardown; use disposable runners and inspect ownership before
manual cleanup.
