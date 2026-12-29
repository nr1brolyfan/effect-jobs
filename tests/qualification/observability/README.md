# Synthetic OTLP qualification

Use the [pinned tools](../../../docs/ci.md) and Effect 4.2.2. Run from the
repository root. Each run creates a fresh directory under
`.toolchain/observability`, or set `OBS_OUTPUT` to an empty directory.

```sh
# Source, Bun only
OBS_SOURCE=1 node tests/qualification/observability/Run.ts
# Current build, Node and Bun
bun run qualify:observability
# Separate consumer with the package and Effect already installed
OBS_PACKED=1 OBS_CONSUMER_ROOT=/path/to/consumer bun run qualify:observability
```

`Run.ts` limits each probe to 30 seconds. Check `receipt.json` and the
per-runtime files for completed cases, resolved modules and measurements.
Source runs use the workspace's `src` entrypoints. Packed runs copy the
probes into a temporary directory inside the writable consumer root. Each
runtime resolves the application and Effect through its own module loader.
The probes check the resolved paths and the runner removes the temporary
directory on exit.
All listeners use ephemeral IPv4 loopback ports. No external collector,
database or credentials are required.

`Probe.ts` runs a rolled-back submission, a committed submission, an explicit
diagnostic sample, a worker drain and an audited queue pause on one isolated
`TestJobs` store. It checks the business failure, one invocation and the
stored result. `Consumer.ts` uses Effect's OTLP JSON exporters and compares
local captures with bodies received over HTTP. It queries those received
frames for the matching execution span and debug log, transaction failure,
operator span, counters, gauge values and millisecond histograms. Private
canaries must stay absent and the application failure must remain visible.
The receipt records synthetic wire data; production retention requires
independent verification.

`BoundedSink.ts` is an application fixture. It admits 32 pending log/span
records including unfinished spans. Coalesced frames release the actual
record count. It retains up to 64 queued bodies / 512 KiB, 64 KiB per body,
one in-flight request, 64 captures / 1 MiB and 64 response receipts. The
worker allows 75 ms per request, no retry or redirects and a 350 ms shutdown
drain before dropping remaining work. These bounds cover explicit buffers
with controlled synthetic attributes. They do not bound arbitrary host
objects or runtime memory.

An upstream 202 acknowledges local handling, including drops. Check actual
HTTP replies and `synthetic_telemetry_admission_total` and
`synthetic_telemetry_delivery_total` by outcome. `Sustained.ts` tests
independent byte, item, oversize and source controls, real job spans and
3,000 callbacks per stalled or offline listener. It requires continued work,
multiple transport failures, bounded shutdown and accounting for every
admission, including shutdown loss.

Run the complementary `tests/execution` suites `Telemetry`, `ObserverMetadata`
and `ExporterIsolation` for retry, mixed causes, context isolation, rejected
requests, disconnects and synchronous sink defects. The database runtime
suites use `tests/runtime/Storage.ts` to check real driver span boundaries.
