# Embed the jobs CLI

`effect-jobs/cli` builds a `jobs` command for an application-owned executable.
The application selects the storage namespace, authenticates the operator and
grants administrative access to the **whole namespace**. A queue filter or run
ID cannot restrict that access.

```ts
import * as Effect from "effect/Effect"
import * as Command from "effect/cli/Command"
import { Jobs } from "effect-jobs"
import * as Cli from "effect-jobs/cli"
import { authorizeOperator } from "./auth.js"

const jobs = Cli.make(Effect.gen(function* () {
  const actor = yield* authorizeOperator
  const admin = yield* Effect.provide(Jobs.Admin, Jobs.Admin.layer)
  return { actor, admin }
}))

export const run = Command.runWith(jobs, { version: "1.0.0", renderErrors: false })
export const inspectQueue = run(["queue", "status", "mail"])
```

Here `authorizeOperator` is an application Effect that fails on denial and
returns a stable, opaque actor reference on success. Supply `Jobs.Store` for
the authorized namespace and the platform services required by `effect/cli`
when running the Effect. Keep the store alive for the entire invocation.
`Cli.make` evaluates the authorization Effect for each data command, including
receipt lookups and replays. There is no actor flag.

Pass arguments after the executable name to `run`. You can also mount `jobs`
under another command with `Command.withSubcommands`. The examples below
assume your executable is named `jobs`.

## Inspect work

```sh
jobs runs --queue mail --status Queued --limit 10
jobs diagnostics --queue mail --limit 100
jobs status "$id"
jobs events "$id" --after 0 --limit 25
jobs history --target "$id" --limit 5
jobs receipt --key incident-42-hold
jobs queue status mail
```

Successful data commands write one JSON value through Effect `Console.log`.
`diagnostics` reports backlog, leases, waiting families and pending workflow
deliveries. A non-null `next` means the counts cover only a page. Resume
with `--after` and the same filters. To identify missing consumers, return
`supported: catalog.jobs` alongside `actor` and `admin` in the authorization
Effect. See [queue diagnostics](../specs/execution.md#queue-diagnostics).

`runs`, `events` and `history` return arrays of up to `--limit` entries
(default 20, range 1–100). The filters are optional and state names are
case-sensitive. `runs` and `history` show the first matches in insertion order.
History accepts a run ID, queue name or trigger ID. For more events, pass the
last `cursor` as `--after`; each invocation reads through the revision observed
at the start. Use the `Jobs.Admin` streams for larger inspections.

Help and parser diagnostics are text. Handle failures in the calling Effect
and check success before parsing output. `renderErrors: false` suppresses
error details; usage text can still appear. Keep secrets out of arguments,
identifiers, request keys and reasons. The CLI omits actor and reason from
receipt output. The underlying audit record retains both.

## Change a run

Read `status` first and supply its `revision` for each change. These are
independent examples; refresh the revision before making another decision.

```sh
jobs pause "$id" --revision "$rev" --key incident-42-hold --reason incident-42
jobs resume "$id" --revision "$rev" --key incident-42-release --reason resolved
jobs cancel "$id" --revision "$rev" --key incident-42-stop --reason duplicate
jobs retry "$id" --revision "$rev" --key incident-42-retry --reason repaired
jobs reschedule "$id" --delay 60000 --revision "$rev" --key incident-42-move --reason maintenance
```

Run changes return the recorded status. Retry returns the successor's status;
use `--failed-children` for a retry of failed children. Reschedule accepts
exactly one of `--delay` (milliseconds) or `--at` (UTC epoch milliseconds).
On a revision conflict, inspect the run again before issuing a new request.

## Control queues and triggers

```sh
jobs queue pause mail --key hold-mail --reason maintenance
jobs queue resume mail --key release-mail --reason restored
jobs trigger pause hourly --key hold-hourly --reason maintenance
jobs trigger resume hourly --key release-hourly --reason restored
jobs trigger remove hourly --key remove-hourly --reason retired
```

These commands return the request key and `Applied` on success. Check current
queue state separately. A statically installed trigger can be recreated on the
next installation; pause it for a durable suspension.

Use a unique, stable `--key` per decision and a non-sensitive `--reason`.
After an uncertain response, look up the receipt in a fresh session. `null`
does not prove rollback. Replay only the identical request with the same actor
and key; the recorded outcome can differ from current state. See
[administrative authority and replay](../specs/execution.md#administrative-authority-and-replay).
