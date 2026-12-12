# Sandbox live invalidations

`BrowserLive` consumes hints from the Worker's `SandboxLive` Durable Object.
The [Worker](../../../playground-worker/src/Worker.ts) binds its `LIVE`
namespace to the upgrade adapter and the post-commit notifier. PostgreSQL
and authorized HTTP reads remain authoritative. Hints contain only scope,
sequence and invalidation reason, never job payloads or execution results.

Bind visibility changes to the current session, dispose it on unmount and
create a new instance after a generation change. A snapshot replaces the
active list and detail views.

## Ordering, limits and costs

Subscribe before the initial snapshot. Server `ready` always triggers another
HTTP read. A hint arriving during a read invalidates that read's revision: its
result is discarded, then replaced by a fresh read. Reconnect and every five
seconds while visible also trigger a read, repairing lost/coalesced hints without
assuming an ordered durable feed. Sequence is per connection, not a database
commit cursor. There is no reliable/exactly-once delivery claim.

Each object admits at most 16 viewers. Hints collapse into one stored dirty bit
and a one-second alarm; no per-job or per-client event queue grows. Each viewer
has at most one unacknowledged signal. A viewer that has not acknowledged for ten
seconds closes; incoming frames are at most 1024 characters and only exact ACK
objects are accepted. Attachment schemas restore scope, expiry, sequence and ACK
state after hibernation. Closing sockets do not count as viewers. Authority is
revalidated by each alarm, with a two-second operation timeout; expiry can advance
the next alarm. Admission authorization also has a two-second timeout.

Alarms run every five seconds with viewers, and are deleted without viewers.
They emit reconciliation hints rather than opening a PG connection. Browser
reads have a four-second timeout, one in-flight read, and a 250ms minimum spacing
(maximum four starts/second under a burst). Browser fallback reconciliation runs
every five seconds. It can coincide with a server hint and cause an additional
coalesced read. Reconnect uses at most five attempts per visibility lifetime,
with 0.5/1/2/4/8-second delays and a three-second ready timeout; capped HTTP reads
continue after retries are exhausted. No jitter fleet policy is qualified here.
Hiding/unmounting cancels reads/timers and closes the socket. Expiry or stale
generation ends the lifetime, requiring new authority to restart.

Hibernation retains connections, not free execution. Viewer-driven alarms and
authority reads still wake the object and can incur charges. There are no
persistent PG LISTEN connections, Electric/LiveStore dependencies, or handler
diagnostics mixed into snapshot truth.

## Local qualification

```sh
bun run vp test run apps/playground-worker/tests/live apps/playground/tests/runtime
bun run test:playground:native
```

See the [local playground guide](../../../../docs/playground.md) for the full
integration harness. Local tests do not establish hosted fleet costs or behavior
during distributed partitions.

Runtime API references: [Cloudflare state and hibernation API](https://developers.cloudflare.com/durable-objects/api/state/)
and [hibernation server example](https://developers.cloudflare.com/durable-objects/examples/websocket-hibernation-server/).
