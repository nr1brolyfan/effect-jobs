# Cloudflare demo

`https://demo.effect-jobs.dev/demo` uses one Worker, static dashboard assets
and one SQLite Durable Object (`Demo`, instance `public`). The Worker accepts
public reads and same-origin WebSocket upgrades. `/jobs` and operator routes
are available only in the [local playground](../../../docs/playground.md).

From the repository root with the [pinned tools](../../../docs/ci.md):

```sh
bun install --frozen-lockfile --ignore-scripts
bun run workspace:prepare
bun run --cwd apps/playground build
node apps/playground-worker/tests/hosted/EdgeDemo.ts
```

The test runs workerd with disposable SQLite storage and denied outbound HTTP.
It restarts the object and checks that old cursors and details still work.

Run Alchemy from `apps/playground-worker/edge`. Keep `.alchemy` state private
and persistent. The Worker owns the custom hostname; never attach a tunnel
or another DNS target to it at the same time.

```sh
node ../../../node_modules/alchemy/bin/cli.js plan --stage production --profile default --env-file /dev/null
node ../../../node_modules/alchemy/bin/cli.js deploy --stage production --profile default --env-file /dev/null
curl -fsS --retry 6 https://demo.effect-jobs.dev/api/demo
```

The first API read arms the alarm. Expect 503 until the alarm has executed
the initial jobs, including an encrypted export and a corrected successor.
Only the generator can enqueue. Its provider records synthetic effects locally;
no purchases, payments or emails leave the object. The daily generation rotates
after a replacement passes those checks. Cleanup removes up to 50 retired
terminal jobs per alarm. Each generation allows five seed batches, a burst
of 20 batches and another batch per two elapsed minutes. Viewers accelerate
alarm checks from 150 to 8 seconds; at most 16 live sockets are admitted.
Check Workers and Durable Objects usage in Cloudflare, especially SQLite
rows read by filtered lists. For rollback, redeploy the previous compatible
revision using the same state, Worker, class and object name. Destroying
the namespace can permanently delete its SQLite data and cursor key.
