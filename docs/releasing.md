# Qualifying effect-jobs 0.1.0-alpha.7

Use an isolated checkout of the reviewed commit, with no stale build output.
Read the [release gates](../specs/release-qualification.md),
[CI instructions](ci.md) and [cutover procedure](../specs/execution.md).
This alpha breaks the previous API. Plan recovery before switching applications.

## Local checks

With Node 24.15.0, npm 11.12.1 and Bun 1.4.2:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run verify
bun run build
export EFFECT_JOBS_ARTIFACT_DIRECTORY="$(mktemp -d)"
bun run release:pack
export EFFECT_JOBS_ARCHIVE="$EFFECT_JOBS_ARTIFACT_DIRECTORY/effect-jobs-0.1.0-alpha.7.tgz"
bun run release:check
bun run qualify:release
bun run qualify:api:installed
```

Save the whole artifact directory in durable storage. Keep `artifact.json`
beside the tarball. For a received candidate, export `EFFECT_JOBS_SHA256`
from the independently recorded digest before checking it. Run the remaining
runtime, installed, documentation and application gates from the release
contract on the same inputs. Report each failure and skipped check, including
hosted status, and provide cleanup evidence. Include the commit and tree IDs,
lock hashes, inventory, SHA256, SHA512, integrity and receipts in the handoff.

## Owner decisions

Local qualification stops before publication. Hosted qualification uses
Alchemy in an isolated stage and requires separate permission. Review the
exact-candidate hosted result or document an explicit owner exception.

Only the authorized owner should check registry identity, MFA, ownership,
existing versions and current tags. Stop if the version already exists.
After approval, verify the handoff digest again and publish the exact archive
with scripts disabled, public access, registry `https://registry.npmjs.org`
and tag `alpha`. Keep `latest` unchanged. Never share credentials or OTPs.

Compare registry `dist.integrity` with the handoff and confirm both tags.
In a new empty consumer install `effect-jobs@0.1.0-alpha.7` and `effect@4.2.2`
from the registry with scripts disabled, inspect the installed versions and
import `effect-jobs` and `effect-jobs/testing`. Record this registry result
separately. Tagging, deployment and release announcements need their own
approval.
