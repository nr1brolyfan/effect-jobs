# Crash after delivery

Run from the root with repository dependencies, Node and Docker with
`postgres:16.15-alpine` already available:

```sh
node node_modules/vitest/vitest.mjs run --config tests/postgresql/vitest.config.ts Crash
```

The test starts a disposable loopback database and forks a Node worker. The
handler commits to a provider ledger on an independent connection and blocks
before settlement. After observing the commit, the parent sends `SIGKILL`,
checks that the lease still excludes competitors, and polls for recovery
using the parent's Effect Clock. Once recovery commits, a replacement worker
holds the second claim while the test attempts renewal and settlement with
the old claim.

The test requires two requests, one provider ledger entry, one recovery and
one successful settlement. The provider enforces uniqueness by business key.
The test models process loss with a live database; the runtime suite covers
lost commit responses separately.
