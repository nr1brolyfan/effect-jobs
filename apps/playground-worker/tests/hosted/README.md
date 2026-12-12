# Hosted Cloudflare qualification

Run manually from a clean, dedicated worktree on Linux with Node 24.15.0,
Bun 1.4.2 and the locked dependencies. Use the authorized Alchemy `default`
profile for the docs account, with an existing workers.dev subdomain, Worker
and Durable Object management, and Workers Observability read access.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
bun run test:browser:install
bun run qualify:cloudflare:hosted --run
```

`--run` performs real cloud writes. It builds and checks the static site,
then uses an isolated Alchemy stack with two random-stage workers.dev names,
one SQLite Durable Object and no custom domains or previews. Use a single run
per checkout so the checked Astro output stays stable. The docs are public;
the fault trigger requires a random bearer token. All four configuration
values are synthetic, with an unroutable PostgreSQL host. No database is used.

- **B3:** Check the deployed binding types and compare a runtime digest of the
  values read by the playground's `configuration` against the generated input.
- **B11:** Schedule a real alarm through `DurableWake.make`. Its first pass
  injects a private error; the retry clears the wake. Query stored Workers Logs
  for the active version's successful POST, callback error and `WakeUnavailable`
  on the same alarm request, and a later alarm on the same object. Check the
  entire returned event set for the marker and credentials, including nested
  fields. Truncated or incomplete result pages fail qualification.
- **B13:** Verify effective logging settings, assets-only deployment metadata,
  exact HTML bytes, security headers, redirect and 404 responses. Query the
  static Worker's stored events separately. Cloudflare may list a fetch handler
  for assets with no uploaded modules. [Static assets can bypass script
  execution](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/);
  application telemetry is inapplicable without a user script. An empty result
  is not proof of log delivery or redaction.

The JSON result contains safe observations only. Keep the stage name from
stderr until cleanup is verified. Interrupts request shutdown at a safe
boundary; allow the active Alchemy command and teardown to finish. On a
hard stop or failed cleanup, keep the same checkout, profile and private
`tests/hosted/.alchemy/<stage>` state. Once the original process has stopped:

```sh
bun run qualify:cloudflare:hosted --cleanup <stage>
```

Cleanup checks ownership, destroys through Alchemy, verifies absence of both
Workers and the namespace, then removes the private run directory. `CLEANED`
only confirms cleanup. Treat an unverified teardown as outstanding; inspect
the exact stage before retrying. Never publish state, CLI output or raw logs.
