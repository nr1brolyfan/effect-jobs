# Release qualification for 0.2.0

Qualify one clean source tree and one immutable `effect-jobs@0.2.0`
archive. Follow the [execution contract](execution.md), including the cutover
and recovery procedure. Previous alpha receipts cannot establish compatibility.
Preserve registered migration bytes and recovery tests. Applications own DDL.

## Artifact

Use Node 24.15.0, npm 11.12.1, Bun 1.4.2, TypeScript 7.0.2 and frozen workspace
dependencies. Build from an empty `dist` in an isolated checkout. Run the
repository verification and applicable CI suites before packing. Record the
commit, tree, tool versions, lock hashes and command exits. Run builds and
qualification serially against stable files.

`release:pack` takes a fresh `EFFECT_JOBS_ARTIFACT_DIRECTORY`. Preserve the
tarball, `artifact.json` (SHA256, SHA512 and npm integrity) and `npm-pack.json`
inventory together. Set `EFFECT_JOBS_ARCHIVE` to the absolute archive path.
For independent verification set `EFFECT_JOBS_SHA256` from the trusted handoff.
`release:check` compares these hashes, repository metadata and packed bytes,
restricts files and lifecycle scripts, and parses the emitted JS and declaration
graphs without importing the archive. No publication command is part of these
checks. Repack in a new directory and repeat qualification after changes.

## Installed consumers

Run `test:release-imports`, `release:check`, `qualify:release` and
`qualify:api:installed`. Use the same archive for every installed gate. The
consumers create separate temporary npm projects, install with strict peers
and lifecycle scripts disabled, repeat with `npm ci`, inspect `npm ls --all`
and verify the locked tarball path and integrity. Require a single Effect
4.2.2 resolved from both application and package. Retain the generated locks,
fixtures, logs and successful receipts under `.toolchain/release`.

- The portable project imports `effect-jobs`, `/testing`, `/workflow` and
  `/cli` without Alchemy, Drizzle, PostgreSQL drivers or Vitest. The root
  exposes only `Job`, `Jobs`, `Payload`, `Policy`, `Retry`, `Run` and `Trigger`.
  Use `import * as TestJobs from "effect-jobs/testing"`.
- The adapter project adds `/postgres`, `/sqlite` and `/alchemy`. Pin Alchemy
  `2.0.0-beta.88` and install the Drizzle RC.7 preview `0.0.0-preview-2d5cc5b`
  from the [commit URL](https://pkg.pr.new/drizzle-team/drizzle-orm/drizzle-orm@2d5cc5bb70c47cbba6ce7c9f1a04503073b91caf).
  Check one copy, exact URL and SHA512 integrity against
  `tests/qualification/DrizzleSnapshot.ts` and the workspace lock. A moving
  preview or registry RC requires fresh qualification. Alchemy declarations
  also require the Node platform and React types in this fixture.
- Check strict NodeNext declarations including dependencies with
  `skipLibCheck:false`, exact optional properties and unchecked indexed access.
  Keep the adapter application check separate. Require the expected negative
  compiler diagnostics for retired exports, handler coverage, input, result
  and Effect environment types. Unrelated diagnostics fail the gate.
- Run Node and Bun against installed exports. Check private path rejection,
  timer and network guards during import, protected payload deduplication,
  transaction rollback, bounded drain, typed results and event order.
  TestClock verifies creation time, first schedule and the due boundary in
  both projects. `node tests/qualification/creation-time/Installed.ts` isolates
  this check. Adapter imports inspect migration definitions without applying DDL.
- Run `qualify:sqlite:installed` in a separate Bun project. Reinstall from
  the frozen Bun lock, compile strict NodeNext declarations, apply the schema
  to in-memory SQLite, test joined rollback and verify Workflow delivery and replay.

## Independent runtime evidence

Run the current CI inventory, including real disposable PostgreSQL Node/Bun
and crash recovery tests, SQLite and local Alchemy/workerd qualification.
Include installed PostgreSQL, documentation, CLI, application, browser and
observability checks for the integrated tree. Record source and packed results
separately. Use independent database reads to verify same-session writes,
rollback, fencing, uncertain outcomes without replay, recovery and retention.
Cover scheduling, resource limits, families, Workflow replay and administrative
authority. Check telemetry for private values. Preserve failure logs and
negative controls; an unrun, skipped or blocked gate cannot count as a pass.

Validate resource ownership before use or cleanup. Close owned pools,
listeners, processes, containers and temporary privileges. Keep credentials
out of logs. Hosted Alchemy smoke requires separate authorization and an
exact-candidate pass before publication unless the owner explicitly accepts an
exception. Record untested infrastructure and fault scenarios. Local results
never authorize publication, deployment, tagging, push or merge.
