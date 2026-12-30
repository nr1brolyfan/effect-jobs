# Local Alchemy SQLite Durable Object qualification

Use Linux with user, network and PID namespaces enabled, `unshare`, `ip` and GNU
`timeout`. The tested toolchain is Node 24.15.0, npm 11.12.1 and Bun 1.4.2.
Install from the repository root, then run:

```sh
bun install --frozen-lockfile --ignore-scripts
fixture=tests/qualification/do-sqlite-alchemy
npm ci --prefix "$fixture" --ignore-scripts --no-audit --no-fund
npm run --prefix "$fixture" check
ALCHEMY_TEST_DEV=true npm test --prefix "$fixture"
ALCHEMY_TEST_DEV=true npm test --prefix "$fixture"
```

Each invocation uses a new process, working directory, home, Alchemy file state
and workerd storage. The runner admits only its explicit environment, disables
telemetry and Bun dotenv loading, and enables only loopback in the child network
namespace. The PID namespace bounds the lifetime of the sidecar and workerd even
if the outer deadline terminates the run. Package installation is a separate
step. The fixture lock pins Alchemy, `@alchemy.run/test`, the Cloudflare provider
and its runtime to 2.0.0-beta.88, Effect to 4.2.2, Drizzle to the commit in
the [execution contract](../../../specs/execution.md), and workerd to 1.20261026.1.

The harness uses `Test.make` with the default RPC sidecar and the real provider.
The pinned provider's local account lookup uses its built-in fallback under
`CI=true` when no account ID is supplied. The Worker uses Alchemy's built-in
Rolldown pipeline and a native SQLite namespace. The host validates the provider
URL and sends HTTP to the literal loopback address with redirects disabled.
HTTP requests have a five-second deadline. The test and destroy hook are bounded
separately, with a 60-second process deadline and five-second kill grace.

One deployment starts with fresh SQLite tables on two objects. The fixture
copies the library source into its disposable workspace so the Worker and
the application share the exact same Effect, Alchemy and Drizzle instances.
Requests check domain, run and callback state after rollback, interruption,
a nested rollback, a caught key conflict and a forced reset. The Worker
advances an existing alarm when earlier work commits. The host then reads
state only; Alchemy callbacks drive all execution. Each pass has a budget and
a one-job limit. Other application callbacks share the single native alarm.
One submits an earlier job with its own callback progress set to the largest
safe integer. The test compares the native alarm with the requested wake and
requires both jobs to finish before their deadlines. This exercises the pinned
Alchemy `CurrentAlarmPass` context binding; recheck it on Alchemy upgrades.

Assertions cover retry, progress, lease renewal during a long handler,
recovery after the pass exceeds its budget, explicit repair of a missing
wake, and an object reset after a durable delivery. An independent delivery
table retains the original run ID and attempt. The test checks the new
instance epoch, the original delivery, the second claim and the typed result.
A backdated submission during recovery must preserve the prearmed retry time.

The following controls should exit nonzero. The first exits at the launcher
guard. The second fails after the state assertions and still reports successful
stack destruction, a closed listener and removal of the temporary directory.

```sh
ALCHEMY_TEST_DEV=false npm test --prefix "$fixture"
ALCHEMY_TEST_DEV=true JOBS_QUALIFICATION_FAIL=true npm test --prefix "$fixture"
```

This is a local qualification with a synthetic idempotent recipient. It does
not qualify a managed Cloudflare deployment or an external provider.
