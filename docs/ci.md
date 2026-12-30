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
loads the [Effect lint configuration](../tools/lint/oxlint.ts).

## Effect lint

The [local Oxlint plugin](../tools/lint/Functional.ts) supplements the
type-aware Effect rules. Use the same conventions in source files, tests,
scripts, applications and examples:

- Branch with `Match.exhaustive`, `Boolean.match`, `Option.match` or
  `Result.match`. For effects, use `Effect.matchEffect`, `Effect.when`
  or a more specific combinator. Avoid `if`, `switch` and ternaries.
- `effect-jobs/no-manual-tag-comparison` rejects direct equality and inequality
  checks on `_tag`. Use `Match.tag` with `Match.exhaustive` or the enum's
  `$match` for branching. For a predicate, prefer `$is`, `Option.isSome`,
  `Exit.isFailure` or `Predicate.isTagged`. Reads for telemetry and projections
  are allowed. Validate untrusted data with `Schema` before matching.
- `effect-jobs/no-manual-tag-construction` rejects object literals with a
  string or template literal `_tag`. Use `Data.taggedEnum` constructors,
  `Data.TaggedError`, `Schema.TaggedError` or a schema constructor.
  Patterns in `Match.when` and assertion matchers can contain literal tags.
  `effect-jobs/no-manual-tagged-union` warns on unions with distinct inline
  literal tags. Use `Data.TaggedEnum` or `Schema.TaggedUnion`. CI denies warnings.

  ```ts
  type Decision = Data.TaggedEnum<{ Stop: {}; After: { readonly delay: number } }>
  const Decision = Data.taggedEnum<Decision>()
  const later = Decision.After({ delay: 500 })
  const isDelayed = Decision.$is("After")
  ```

- `effect-jobs/no-catch-tag` requires `catchTags` for `Effect`, `Stream` and
  `HttpClient`, including single-case recovery. Use
  `Effect.catchTags({ NotFound: recover })` and add other keys as needed.
  Multiple keys can share a named handler. `Layer` and `Channel` only expose
  the singular form in the pinned Effect version.
- Use `const`, immutable updates, `Array`, `Record`, `String` and `Number`
  from Effect. Use `Effect.forEach` for effectful iteration, `Effect.whileLoop`
  for repeated work and `Ref` for shared state. Check behavior on sparse
  arrays, empty strings and objects with getters when changing APIs.
- Use `Option` for absence. The null rule covers `src/core` and playground
  contracts. Keep SQL and wire representations stable; decode nullable
  fields with `Schema.OptionFromNullOr` where appropriate. Handle failed
  lookups explicitly instead of extracting with `getOrThrow` or `getUnsafe`.
- Keep failures in `Effect` or `Result`. Use `Effect.try` for synchronous
  foreign code, `Effect.tryPromise` for rejecting APIs and scoped finalizers
  for cleanup. Avoid native `async`, `await`, `Promise`, `try` and `throw`.
  Run effects at the host entry point. Use Vitest assertions and `it.effect`
  or `it.live` in tests.
- Use `Clock` for application time, `Random` for jitter and a secure source
  for identifiers. Durable transitions read the invoking fiber's clock through
  `Queries.now`. Use `TestClock` to exercise the same time boundaries on all stores.
  Prefer `Config`, `Console`, `HttpClient` and `Schema.fromJsonString`
  with effectful encoders and decoders for external data.
- Import Effect modules by namespace, e.g. `import * as Effect from "effect/Effect"`.
  The language service setting `namespaceImportPackages: ["effect"]` selects
  the package for the `effecttsgo/prefer-namespace-import` lint rule.
- Use Drizzle builders for queries and projections. `effect-jobs/no-raw-sql`
  checks SQL tags, `sql.raw`, SQL client `unsafe` calls, and common SQL
  statement literals. Justify dialect-specific expressions, migration DDL
  and fault injection at the statement. A literal migration array counts as
  one batch. Keep registered statement bytes unchanged.
- Define methods and Effect programs as local constants before assembling
  an object. `effect-jobs/no-inline-object-implementation` checks object
  definitions, returned objects and service constructors such as `Store.of`
  and `Layer.succeed`. Keep callbacks local to combinators such as
  `Option.match`. Use the service's field type when a parameter needs context:

  ```ts
  const examine: Service["examine"] = Effect.fnUntraced(function* (id) {
    return yield* storage.read(id)
  })

  return { examine }
  ```

- Use the source extension (`.ts` or `.tsx`) for relative TypeScript imports.
  The compiler rewrites runtime paths during emit. `scripts/Declarations.ts`
  aligns relative declaration imports with the JavaScript shipped in `dist`.

Run `node_modules/.bin/effect-tsgo vp lint --deny-warnings path/to/file.ts`
to check an individual file. Both `bun run lint` and `bun run playground:lint`
fail on any lint warning or error. Standalone Playwright scripts use Chai
assertions directly because Playwright and Vitest both register global
matchers. The installed consumer probes also use Chai to verify the package
without installing Vitest.

For an unavoidable interop case, name one rule and explain why it applies
to the next line. Broad, unexplained and unused directives fail lint.

```ts
// oxlint-disable-next-line effect-jobs/no-throw -- Simulate a foreign getter throwing during validation.
throw defect
```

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
Oxlint checks remaining switches for exhaustiveness and rejects `@ts-ignore`
and `@ts-nocheck`. Use a described `@ts-expect-error` in a negative type test
so the test fails if the invalid call becomes legal.

The [Vite+ lint options](../vite.config.ts) allow numbers and booleans in
template strings. Narrow nullable values and decode untyped input before
interpolation. Select a meaningful field for object labels and keys.
When the condition check flags a runtime guard, keep validating external input at the boundary;
TypeScript's guarantees only hold for callers that respect the declared types.
Oxlint also rejects duplicate object keys and empty Effect pipes.

The five `typescript/no-unsafe-*` rules for assignments, arguments, calls,
member access and returns apply even when `any` comes from a dependency.
Treat parsed JSON and untyped messages as `unknown` until validated. Use
`Schema.decodeUnknownEffect` for decoding and `Schema.is` or `Schema.asserts`
when retaining the original value matters, for example when checking a full
response for unexpected fields. Use `satisfies` or a typed binding to check
constructed values. Type assertions and non-null assertions are errors;
`as const` is permitted. Preserve the runtime check when a JavaScript caller
can bypass an otherwise exhaustive union.

The playground, Astro, Cloudflare fixtures and the README program that
imports the Cloudflare provider use `skipLibCheck` for conflicting or missing
ambient declarations. The same strict checks still apply to their source.
[`tests/toolchain.test.ts`](../tests/toolchain.test.ts) compiles invalid
programs to verify the diagnostics used by CI.

## Architecture

`bun run lint` includes `bun run lint:architecture`. The
[source checker](../scripts/Architecture.ts) uses the pinned TypeScript
parser on tracked and non-ignored JavaScript and TypeScript files in a Git
checkout. It checks every dependency edge, including type imports,
re-exports, literal dynamic imports and `require`. Computed imports are
restricted to the installed package probe that enumerates export names.
An ordered list of layers makes cycles between layers invalid. Imports
within one layer can still be cyclic. The release checker also walks emitted
JavaScript and declarations from each public entrypoint.

| Area | Responsibility |
| --- | --- |
| `core/Store.ts` | Portable storage contract over domain types. |
| `core` services | Submission, execution and administration through the contract. |
| `storage/Engine.ts` and transitions | One state machine using the `Queries` and transaction `Client` ports. |
| `storage/Queries.ts` | Data operations, without ownership of transactions. |
| `storage/Client.ts` | Transaction lifetime, joining, rollback and wake coordination. |
| `drizzle/Connection.ts`, `TestJobs.ts` | Compose a concrete driver with the engine. |
| `Postgres.ts`, `Sqlite.ts` | Dialect-specific queries and schemas. Each dialect has its own import list. |

Add a new adapter as a separate layer and list its direct dependencies.
Keep driver imports out of the service and engine. Applications, examples
and workspace packages consume the exported package paths. Add a negative
case in [Architecture.test.ts](../tests/Architecture.test.ts) when changing
a boundary. Import checks cannot prove transactional or scheduling behavior.
Run the [same contract suite](../tests/runtime/Storage.ts) with fresh state
on each adapter, alongside driver-specific migration and isolation tests.

## Test runners

Use Vitest for pure tests and `@effect/vitest` for Effect programs.
`it.effect` supplies test services and a scope. Use `it.live` when a test
needs a real clock, network listener or database. Keep mutable state local
to a test. Use scoped acquisition for shared external resources and ensure
cleanup also runs if setup fails. Prefer `it.prop` or `it.effect.prop` for
invariants over generated inputs. Record the seed and keep explicit cases
for critical boundaries such as zero timestamps.

CI rejects `node:test`, `bun:test`, alternative test commands in package
scripts, focused tests and manual `runPromise` / `runSync` calls in suites.
Node and Bun remain execution targets. Independent installed consumers,
crash workers, benchmarks and local Alchemy provider tests keep their own
processes and lifecycle. Run `bun run test:release-imports` or
`bun run test:soak` to select the corresponding Vitest tests; the latter
checks the benchmark plan without starting a database.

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
bun run qualify:sqlite:installed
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
