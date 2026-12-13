# Read-only demo on a VPS

`https://demo.effect-jobs.dev/` redirects to `/demo`. A single Bun process
serves the dashboard, public GET API and WebSocket on `127.0.0.1:8790`.
Cloudflared connects outbound from the same host. The Alchemy stack manages
the tunnel and one proxied CNAME separately from the [docs stack](../../website/hosting/README.md).
The private `/jobs` surface is available in [local preview](../../../docs/playground.md).

## Build and qualify

Use the [pinned tools](../../../docs/ci.md) from the repository root.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
bun run --cwd apps/playground build
bun run playground:check
bun run playground:lint
bun run test:browser:install
docker pull postgres:16.15-alpine
bun --no-env-file apps/playground-worker/tests/hosted/PublicDemo.ts
```

The test uses disposable PostgreSQL and Chromium on loopback. It checks
publication, a live socket, lookup, direct links, denial of private operations,
and reopening a retained job after restarting the service.

## Install

Use a dedicated PostgreSQL database for synthetic demo data only. Keep the
database and keys across releases. Build the checked revision on Linux and
install the prepared workspace, including dependencies, library, contracts
and dashboard build outputs, under `/opt/effect-jobs/current`. Run it as
`effect-jobs-demo` with read access to that tree and Bun 1.4.2 installed
at `/usr/local/bin/bun`.

1. For a **new database only**, supply `DEMO_DATABASE_URL` with a schema
   owner's connection URI and run `bun --no-env-file apps/playground-worker/hosting/Main.ts init`.
   It creates `effect_jobs_demo` and applies the registry in one transaction.
   An existing schema fails initialization. Never run this as a service hook.
2. Give the service role `CONNECT` on the database, `USAGE` on the schema,
   `SELECT, INSERT, UPDATE, DELETE` on its tables and `USAGE, SELECT` on its
   sequences. Use its URI as `DEMO_DATABASE_URL` in `/etc/effect-jobs/demo.env`
   (root-owned, mode `0600`). Set `DEMO_ENCRYPTION_KEY`, `DEMO_FINGERPRINT_KEY`
   and `DEMO_CURSOR_KEY` to three independent 32-byte secrets encoded as
   lowercase hex, e.g. generate each with `openssl rand -hex 32`.
3. Install [effect-jobs-demo.service](effect-jobs-demo.service) in
   `/etc/systemd/system`, run `systemctl daemon-reload` and
   `systemctl enable --now effect-jobs-demo`. Use one replica. The four
   queue loops and [generator](../src/demo/README.md) run independently of
   visitors. On restart PostgreSQL supplies the published generation and
   recoverable work. HTTP requests never initialize or migrate the database.
4. Check readiness locally:

   ```sh
   curl -fsS -H 'Host: demo.effect-jobs.dev' -H 'X-Forwarded-Proto: https' \
     http://127.0.0.1:8790/api/demo
   ```

   Expect `503` during the initial seed, then `200` with all mutation
   capabilities disabled. API admission is bounded to eight concurrent
   requests and 600 requests per minute per process. Live connections are
   bounded to 16 viewers; the client also polls.

## Cloudflare

Run Alchemy under Node 24.15.0 from `apps/playground-worker/hosting` on the
operator machine. The stack resolves the existing `effect-jobs.dev` zone by
name in the expected account. Check the existing DNS and tunnel inventory
and review the plan before deploying. Keep `.alchemy` state private and
persistent across releases.

```sh
node ../../../node_modules/alchemy/bin/cli.js plan --stage production --profile default --env-file /dev/null
node ../../../node_modules/alchemy/bin/cli.js deploy --stage production --profile default --env-file /dev/null
```

Expect only `effect-jobs-public-demo` and `demo.effect-jobs.dev`. Do not
adopt existing resources. Store the connector token for that tunnel in the
VPS secret store. Run `cloudflared tunnel run --token-file /etc/cloudflared/demo.token`
as a supervised service with that private file readable only by the connector.
Preserve the host and HTTPS forwarding headers and enable WebSockets. Bypass
edge caching for this subdomain. Verify `/`, `/demo`, `/api/demo`, the live
connection, and `404` for `/jobs` and POST `/api/demo/scenarios`.

For application rollback, restore the previous prepared workspace and restart
the service with the same database and keys. To withdraw public access, stop
the connector. For teardown, inspect the destroy plan against the recorded
tunnel and DNS identities and use the same Alchemy stage, profile and state.
