# Qualifying effect-jobs 0.2.0

Use an isolated checkout of the reviewed commit, with no stale build output.
Read the [release gates](../specs/release-qualification.md),
[CI instructions](ci.md) and [cutover procedure](../specs/execution.md).
Plan recovery before switching applications from alpha.6.

## Version policy

Publish regular releases to `latest`. Keep `alpha` on the historical package.
Use `next` for explicitly requested previews such as `0.3.0-next.0`.
Before 1.0, use patches for compatible changes and a minor release for
breaking changes or substantial new functionality. Document breaking changes
and cutover steps in the changelog. Keep registered migration bytes and
recovery paths for retained jobs across releases.

## Local checks

With Node 24.15.0, npm 11.12.1 and Bun 1.4.2:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run verify:full
bun run build
export EFFECT_JOBS_ARTIFACT_DIRECTORY="$(mktemp -d)"
bun run release:pack
export EFFECT_JOBS_ARCHIVE="$EFFECT_JOBS_ARTIFACT_DIRECTORY/effect-jobs-0.2.0.tgz"
bun run release:check
bun run qualify:release
bun run qualify:api:installed
bun run qualify:sqlite:installed
bun run qualify:postgresql:installed
```

Save the whole artifact directory in durable storage. Keep `artifact.json`
beside the tarball. For a received candidate, export `EFFECT_JOBS_SHA256`
from the independently recorded digest before checking it. Run the remaining
runtime, installed, documentation and application gates from the release
contract on the same inputs. Report each failure and skipped check, including
hosted status, and provide cleanup evidence. Include the commit and tree IDs,
lock hashes, inventory, SHA256, SHA512, integrity and receipts in the handoff.

## Extended local checks

For this release, run the [lifecycle properties](../tests/execution/README.md)
and [multi-process recovery test](../tests/integration/worker-stress/README.md).
Then run the [PostgreSQL soak](../tests/benchmarks/postgresql/README.md)
on an otherwise idle machine. Keep routine CI on the short smoke workload.

```sh
EFFECT_JOBS_LIFECYCLE_EXTENDED=1 bun run test --project workspace tests/execution/Lifecycle.test.ts
bun run test:postgresql:stress
bun run soak:postgresql --run --duration 1800 --rate 100 --workers 3
```

## Owner decisions

Local qualification stops before publication. Hosted qualification uses
Alchemy in an isolated stage and requires separate permission. Review the
exact-candidate hosted result or document an explicit owner exception.

Only the authorized owner should check registry identity, MFA, ownership,
existing versions and current tags. Stop if the version already exists.
After approval, verify the handoff digest again and publish the exact archive
with scripts disabled, public access, registry `https://registry.npmjs.org`
and tag `latest`. Keep `alpha` unchanged. Never share credentials or OTPs.

Compare registry `dist.integrity` with the handoff and confirm both tags.
In a new empty consumer install `effect-jobs@0.2.0` and `effect@4.2.2`
from the registry with scripts disabled, inspect the installed versions and
import `effect-jobs` and `effect-jobs/testing`. Record this registry result
separately. Tagging, deployment and release announcements need their own
approval.
