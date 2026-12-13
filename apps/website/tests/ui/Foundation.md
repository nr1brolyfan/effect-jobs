# React dashboard foundation

The dashboard uses a registry per mounted React session. `Atoms.ts` owns writable
filters, pagination, selection, authoritative snapshots, command uncertainty,
errors, notices and connection state. `stateAtom` derives a read snapshot from
those atoms; there is no controller snapshot or retained DOM view.

`Runtime.ts` owns a live Effect Scope, HTTP operation fibers, browser listeners,
clock and reconciliation timers, and a replaceable child Scope for WebSocket
resources. Mount cleanup interrupts outstanding operations and disposes the
registry. `Mount.tsx` allocates the runtime in an effect, so development StrictMode
recreates the complete lifetime. Pagehide unmounts React and closes the Scope.
Fixture builds use development React to exercise that setup/cleanup cycle.

`JobsTable.tsx` renders a semantic table. Pagination, state, catalog and resolution
filters are server operations. ID lookup opens a job beyond the current page.
Statistics come from the global API snapshot. Details
render the actual privacy-safe DTO, including exact availability and browser-clock
retry eligibility countdown. Unknown commands retain the exact receipt request
and block further writes.

## Compilation

`bun run --cwd apps/playground build` builds the production client with Vite
and compiled StyleX. The local worker serves `Client.js` and `Jobs.css`.
`bun run playground:fixtures` builds the development fixtures.

## Focused checks

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
bun run playground:lint
bun run playground:check
bun run --cwd apps/playground build
bun run test:website
```

The packed consumer checks installed declarations with `skipLibCheck:false`
and separately checks application callers. See [release qualification](../../../../specs/release-qualification.md)
and the [runtime gates](../../../../docs/playground.md).
