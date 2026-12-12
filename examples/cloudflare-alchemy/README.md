# Tenant billing with native Alchemy callbacks

This standalone application uses Alchemy and `@alchemy.run/cloudflare`
**2.0.0-beta.85**, Effect and platform peers **4.1.3**, Drizzle **1.0.0-rc.6-effect-jobs.1**, TypeScript **6.0.3**,
npm **11.12.1**, Node **24.15.0**, and local Miniflare/workerd pinned by `package-lock.json`.
The example uses TypeScript 6 to satisfy Alchemy’s `capnp-es` compiler peer range;
the root library retains its TypeScript 7 baseline. A frozen `npm ci` and
`npm ls --all` validate this isolated graph.
It has its own dependency graph; Alchemy is not a library runtime dependency.

`alchemy.run.ts` defines a real Effect-native Worker and Durable Object with
local Alchemy state. `src/Coordinator.ts` shows the two construction phases:
stable configuration and Hyperdrive binding at construction, callback registration at per-instance init,
and SQL acquisition inside each actual callback. `src/Application.ts` provides the coordinator implementation Layer inside Worker
construction and invokes its Effect-returning RPC methods
from HTTP handling. It obtains the RPC stub inside each request, retaining only
the namespace during construction. Application methods do not call `Effect.runPromise`.

`src/Database.ts` declares the app-owned Hyperdrive resource with a local dev
origin and explicitly provides the native ConnectBinding Layer. Its accessor
reads fresh connection credentials during each invocation. Qualification neither
plans nor provisions the resource. The origin URL is validated behind a bounded
configuration error; secret values are never put in a diagnostic. Production
Hyperdrive uses its normal TLS policy; local dev explicitly disables origin TLS.

`src/Domain.ts` declares one lazy `definitions` Effect and `DefinitionsLayer`.
That setup evaluates `Job.make({ name, payload })` and pipeable producer assembly,
then creates the pure group/catalog and complete handler installation. Importing
Domain starts no setup or work; Job contracts contain no routing or policy.
`openInvocation` acquires one definitions Layer and shares the exact resolved graph
with production, handlers, worker and schedule throughout that invocation.

`src/Invocation.ts` explicitly creates the invocation's DrizzlePostgresClient, native
transaction adapter, `jobs`, configured producer, storage, handlers and worker.
The caller closes its Scope before returning; no SQL client, transaction Context
or pool survives into another RPC, alarm or hibernation. `createPool` sets finite
connection, acquisition, lock, statement and idle-transaction timeouts;
`DrizzlePostgresClient.fromPool` borrows that pool in the invocation's Scope.

**Managed Hyperdrive deployment:** configure the database-side limits on the
dedicated origin role for this database. Hyperdrive can use the origin session's
defaults instead of forwarding the Worker's startup settings. For this example
set `statement_timeout` to `2s`, `lock_timeout` to `1s` and
`idle_in_transaction_session_timeout` to `5s` (for example with `ALTER ROLE …
IN DATABASE … SET …` in host-managed provisioning). Verify all three with
`current_setting(...)` **from the Worker via its binding** on fresh connections
before serving traffic. A successful direct connection or local Miniflare test
does not verify the managed origin settings. No runtime role changes are needed.

## Check declared routes before rollout

In application CI, compare the routes your producers can select with the
contracts your configured workers cover. Make this comparison separately for
each environment and jobs storage. Read the producer and worker declarations
from that deployment's configuration. For a selectable producer slot, include
every allowed queue. For each worker, pair each configured queue with every
name and version in its catalog.

```ts
type Route = readonly [queue: string, name: string, version: number]

const missingRoutes = (produced: readonly Route[], consumed: readonly Route[]) => {
  const covered = new Set(consumed.map((route) => JSON.stringify(route)))
  return produced.filter((route) => !covered.has(JSON.stringify(route)))
}

// Example declarations for one environment and one jobs storage.
const produced = [["billing", "invoice.deliver", 2]] as const
const v1Only = [["billing", "invoice.deliver", 1]] as const
const bothVersions = [...v1Only, ["billing", "invoice.deliver", 2]] as const
missingRoutes(produced, v1Only) // [["billing", "invoice.deliver", 2]] — CI fails
missingRoutes(produced, bothVersions) // [] — CI passes
```

Fail CI if any route is missing. Deploy Alchemy/Cloudflare handlers for both
versions first, then switch the producer to v2. Keep v1 handlers until old jobs
no longer need them. CI verifies declared coverage. Whether a consumer is
deployed, running or healthy requires runtime evidence.

## Tenant and transaction authority

The example's DEVELOPMENT admission maps `Bearer development-alice` to tenant-a
and `Bearer development-bob` to tenant-b. These public synthetic credentials are
for local tests only. Replace that function with application authentication
before exposing this application. JSON accepts only `invoiceId` and `requestId`;
a body `tenantId` is rejected. A lookup joins the enabled tenant configuration
and invoice on both tenant and invoice ID. A route, queue or DO name is never an
authorization decision. One shared `billing` queue and one wake coordinator serve
both tenants; neither is a mandatory library topology.

An application transaction locks/creates its receipt, validates replay content,
updates the invoice and enqueues the job inside one `client.withTransaction`.
The native jobs adapter captures that exact invocation-owned client. The
enqueue result is provisional until the outer transaction commits. The stable
operation ID includes the admitted tenant and caller's bounded request ID.
The acknowledged receipt response can be read again after response loss. A new
request ID denotes a new operation. Unknown transaction results are unconfirmed;
no blind mutation replay is performed by the application or callback.
The HTTP response stays `200` with `{ jobId }` on success, empty `403` for
admission rejection, empty `400` for invalid input, and empty `503` for typed
prearm or issue failures. A `503` alone does not establish rollback. The local
`billing issue completed` Effect log records the phase, commit knowledge, nudge
acknowledgement and response preparation separately. `unconfirmed` means
staging finished but the invocation did not observe a commit acknowledgement;
use the durable receipt to reconcile. An unconfirmed nudge after acknowledged
commit is degraded latency and still returns the receipt. Response preparation
does not prove delivery to the caller.
Applications own migrations, tenant configuration, IDs, receipt retention and
pool policy. The example performs no automatic runtime DDL. `tests/Migrate.mjs`
is explicit disposable-fixture setup, not a production migration runner.

The handler rechecks tenant/invoice authority and calls the configured HTTP
provider with the durable job ID as idempotency key. Ambiguous HTTP errors become
OutcomeUnknown; a redirect is never followed or credited as delivery. Confirmed
tenant/invoice denial becomes Dead. `tests/DevelopmentProvider.mjs`
is a synthetic idempotent HTTP sink: equal key/content has one effect, changed
content conflicts. Its Map is not durable across restarts. A real external
provider must durably retain and reconcile equal-content keys for the entire
possible recovery/retention window. The jobs library cannot provide exactly-once
external delivery or physical tenant/region isolation.

## Wake protocol and liveness

Alchemy `makeCallback` exclusively owns the native alarm. SQLite stores Alchemy's
callback metadata; PostgreSQL remains the only jobs/payload/lifecycle authority.
No custom SQL claims, finalizations, retry loop, manual `setAlarm`/`deleteAlarm`,
second coordinator or detached fibers implement the job lifecycle.

Before accepting production, traffic explicitly calls `prearm()` on the named
DO. If scheduling fails, production is not accepted. Only after PostgreSQL commit
does a best-effort nudge shorten the latency. External prearm/nudge checks and
updates share one native DO storage transaction; nested Alchemy status/schedule
calls join that transaction, including native alarm reconciliation. A per-instance
semaphore also serializes sibling fibers across the complete operation. Prearm
only creates absent work. Nudge replaces work only when its requested deadline
precedes the existing effective deadline (`max(scheduledAt, retryAt)`). Replays
retain the earlier deadline/version, so sustained traffic needs no quiet interval
for delivery. The callback's final hint schedule also retains any earlier wake.
PostgreSQL and DO scheduling are
not one transaction. A lost nudge leaves the durable repair wake. The first
traffic path bootstraps a dormant instance; declaring a DO alone activates nothing.
For pre-existing jobs or replacement namespaces, explicitly invoke the authorized
application bootstrap path before routing producers. If native alarms/state are
administratively removed, an operator/traffic repair must bootstrap again. No
remote repair service is installed by this example.

The logical queue selects PostgreSQL work. The application separately chooses
the wake target, including the Durable Object namespace, name, jurisdiction and
shard where applicable. A queue name does not encode that target. When switching
routes, bootstrap the new target's fallback before routing producers to it. Keep
the old target and fallback active until old producers cannot refill the queue
and delayed, retry-scheduled or active work that can require recovery has
cleared. A matching replay keeps its original queue, so a nudge sent to the new
target alone is insufficient. If enqueue joins an application transaction,
send any immediate nudge only after the outer commit succeeds and retain the
fallback wake.

Follow one wake through [`src/Wake.ts`](./src/Wake.ts),
[`src/Coordinator.ts`](./src/Coordinator.ts) and [`src/Invocation.ts`](./src/Invocation.ts).

1. The callback durably replaces the current callback ID with a repair wake
   before opening PostgreSQL or running jobs.
2. Inside a fresh invocation Scope, acquire the PostgreSQL client and jobs services.
3. Drain at most four jobs and recover at most four leases.
4. Observe the same `JobApi` as the worker, with a sample of up to twenty pending
   rows plus the storage port's lookahead. Release the database Scope.
5. Use the drain result and the observation to schedule an earlier wake if needed.

If database acquisition, drain or observation fails, the prearmed repair wake
remains pending. The DO alarm and PostgreSQL changes commit independently.
The application owns resource lifetime, alarm scheduling and repair policy.
The local `billing callback ended without completion` warning identifies the
callback phase and distinguishes the invocation's own deadline, interruption,
and other failures. It does not acknowledge the callback or replace the repair
policy. Both app logs carry only bounded annotations; they omit payload,
credentials, identifiers and raw causes.

The application-owned Durable Object coordinator schedules wakeups for the
billing queue. Group membership places no requirement on coordinator count.
Concurrency belongs to one worker instance on one queue. Concurrent drains
of that instance and queue share its permit, including across groups. Separate
instances each have their own limit. The example configures one permit per
worker instance. A twelve-second invocation budget
bounds normal drain orchestration; library attempt/lease and bounded reconciliation
rules still apply. Client acquisition/connection are limited to two seconds,
statements to two seconds, locks to one second and idle transactions to five
seconds, with a 2.5-second native operation budget and 500ms response reserve.
These are local configured bounds, not proof of deadlines under a network/server
crash or an uninterruptible foreign finalizer.

The next delay uses `timestamp - observedAt` from PostgreSQL, with a one-second
minimum for due or nearly due timestamps. `MoreWork` continues after one second.
An idle, saturated sample rechecks within five seconds, sooner if a known
availability or recovery deadline warrants it. A saturated sample with
`nextAvailableAt: null` leaves availability unknown. The 60-second repair
interval covers backoff and bounds idle waits when the sample is unsaturated.
The five-second recheck is an example policy.

The pinned Alchemy source replaces each callback row with a fresh version.
Acknowledgement deletes only `(callback, id, deliveredVersion)`, preserving a
same-ID replacement. `Wake.ts` uses one constant ID, so pending metadata remains
bounded at one row. Tests verify the real implementation, including native
workerd alarm delivery, failure, interruption and acknowledgement. Controlled
sibling races yield after the real status read, trace SQL reads/writes to their
native transaction and check both prearm/nudge orders and nudges with different
request clocks. A 240-request run delivers callbacks during sustained 500ms traffic,
without stopping nudges to make progress.

Self-scheduling inherits Alchemy's attempt budget; changing ID/deadline is not
progress. After eight attempts it parks but retains hourly recovery. This example
deliberately accepts that bounded hourly latency after parking, including idle
periods. An external nudge that advances the effective wake starts a fresh budget;
a replay preserving an earlier wake leaves its budget unchanged. It does not fabricate a
progress cursor from wake counts to bypass backoff. The callback retry policy is
one-second initial exponential backoff, eight attempts and one-hour parked
recovery. Under interruption, native Cloudflare alarm retries are an additional
host assumption. Do not abort with `retryAlarm:false`. Liveness requires eventual
host delivery and database/provider recovery; there is no production latency SLA.

## Local qualification and development

From the repository root, build the library, then install this standalone package
with `npm ci --prefix examples/cloudflare-alchemy --ignore-scripts`. The local
file dependency is packed by npm (`.npmrc` sets `install-links=true`), keeping
the root development tree outside this standalone graph. Refresh it after changing
the library build. The SQL overrides keep Alchemy's optional peer resolution on
Effect 4.1.3; the PostgreSQL runtime installs neither `pg` nor `@effect/sql-pg`.
Esbuild 0.28.2 satisfies Vite 8.1.0's peer. Use Node
24.15.0 for the complete local gates.

Run `bun run qualify:cloudflare:alchemy`. This checks the actual installed Alchemy
public types, uses the root-pinned lint tool, builds the stack without evaluating it, bundles the installed
callback/storage/bridge code and runs local workerd. The full entrypoint is built by Alchemy.Bundle (including its runtime-phase
pruning), not an esbuild approximation of Alchemy resource initialization.
`tests/FullApp.mjs` boots the maintained Worker/DO Layers through the actual
Alchemy bridges. It also checks the relative
wake policy, admission and the synthetic provider's idempotency/conflict behavior.
`tests/Build.mjs` imports Alchemy internals ONLY for qualification and leaves their
bytes unchanged. `react-devtools-core` is external to the test build because it is
an optional devtools dependency on an unused infrastructure path; the resulting
workerd bundle loads successfully without importing it.

`bun run --cwd examples/cloudflare-alchemy test:postgresql` additionally requires
`EXAMPLE_TEST_DATABASE_URL` from the surrounding task-owned disposable-PG runner.
It executes explicit migrations, real atomic production/receipt replay, a
cross-tenant rejection and bounded workerd drain through both the focused callback
harness and the complete maintained Worker/DO entrypoint, then checks durable results and
zero surviving SQL sessions. The callback harness also verifies that an idle
saturated PostgreSQL sample schedules a finite recheck and a later wake claims
the supported job once due. It checks that 303 and 307 replies leave the job
Active with no finalized attempt and make no request to the redirect destination.
The commit fixture drops the driver's reply after a real `COMMIT` and checks
the empty 503, local diagnostic, durable receipt, and absence of replay or nudge.
The cleanup fixture observes a real pool closing its connections on each of
success, typed failure, defect and interruption. A separate experimental flow probe uses
the installed `PostgreSqlFlow` API on its own mapping. It settles two children
without nudging the parent, checks the committed `Pending` / `Collect` state,
then only reads PostgreSQL until the native workerd repair alarm runs `collect`
once with both typed results. That probe waits for the real one-minute repair
cadence. A second scenario enqueues once, stops the workerd host after
`WaitingChildren` commits with both children still pending, and starts a fresh
host with the same alarm storage. No request goes to the replacement host; the
native repair alarm must drain both queues and complete the flow. SQLite holds
only Alchemy's wake metadata, not the flow. Without the private database
environment, the ordinary runtime test explicitly reports PG **NotTested**,
never PASS.

Development uses `bun run --cwd examples/cloudflare-alchemy dev` with
`EXAMPLE_DATABASE_URL` and `EXAMPLE_PROVIDER_URL` supplied privately to Alchemy.
Alchemy binds configuration as secrets. Use a disposable local PostgreSQL and a
local development provider, run app-owned migrations explicitly, and exercise
traffic with the development credentials. No Wrangler configuration is needed.
The author qualification does not run dev/plan/deploy against an account,
bootstrap Cloudflare state, provision resources or mutate Cloudflare credentials.

Hosted deployment, full `alchemy dev` orchestration, multi-region behavior,
external production providers, real process/network/server crashes and migration
rollout remain **NotTested**. Type checking, the stack bundle, actual Alchemy bridge
and callback workerd tests, and local PG are distinct evidence scopes.

Source references: [durable objects](https://alchemy.run/cloudflare/compute/durable-objects/),
[layers](https://alchemy.run/infrastructure-as-effects/layers/) and
[runtime](https://alchemy.run/infrastructure-as-effects/runtime/). The qualification
uses the installed pinned `Callback.ts`, `AlarmCallback.ts`,
`DurableObjectAlarmStorage.ts`, `DurableObjectBridge.ts` and `ExecutionMemo.ts`;
current website examples alone are not the API oracle.
