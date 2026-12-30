# Architecture decisions — alpha.7

The [execution contract](execution.md) governs this breaking alpha. The
[design proposal](job-api-design-proposal.md) records alternatives and research.
The decision numbers below identify the enduring questions; their answers
apply to the new protocol. For recovery use the original
[owner decisions D1–D8](https://github.com/nr1brolyfan/effect-jobs/blob/ebe1ae9956c9b8f4256440cd9fea120ab1f99871/specs/architecture-decisions.md),
[worker and dependency lock](https://github.com/nr1brolyfan/effect-jobs/tree/ebe1ae9956c9b8f4256440cd9fea120ab1f99871)
and [cutover procedure](execution.md#cutover-and-recovery).

## D1 — One package, explicit installation

Keep the [portable root](../src/index.ts) independent of drivers, platform
bindings, secrets and handler implementations. One package lets producers
and workers share contracts without installing every optional integration.
The only subpaths are `/testing`, `/postgres`, `/sqlite`, `/workflow`,
`/alchemy` and `/cli`. All runtime operations use Effect; applications
provide Layers and own their scopes. Imports start no work.

The application owns domain authority, providers, receipts and deployment.
In particular, effect-auth owns subjects, challenges, OTP delivery and
registration invariants. Keep one durable execution authority; avoid parallel
domain-specific queues or dual writes. Alpha status carries no production
qualification. See [release qualification](release-qualification.md).

## D2 — Versioned contracts and handler isolation

Share input, success and domain error schemas. Keep provider services,
execution policy and implementation on the consumer. The library owns the
envelope, claim and settlement. `Job.Current` exposes attempt observations
and cooperative control without granting lease or acknowledgement authority.
Use [children](parent-child-flows.md) for a bounded ordered join. Use
[Effect Workflow](execution.md#effect-workflow) for replay, durable waits,
continuations and compensation across steps.

## D3 — Business identity and first-write semantics

Each ordinary submission key identifies one consequence within a namespace,
name and version. Include tenant, operation instance and consequence in a
stable application encoding where needed. A version change creates a new
deduplication scope. Coordinate upgrades with business receipts. The library
assigns the run ID; storage enforces uniqueness and compares the canonical
input projection. Matching submissions keep the original artifact, timing
and configuration. See the [core contract](core-contract.md).

## D4 — At-least-once execution

Short claims, renewable leases and fenced settlement let other workers make
progress during a handler call. The [invocation's Effect Clock](execution.md#clocks)
governs eligibility and expiry. Lease expiry permits recovery; committing
recovery revokes the claim.
Separate [retry and recovery budgets](retry-policy.md) bound different
failure modes. A lost response can coexist with a committed write or a
delivered external request. Reconcile durable evidence before repeating work.
Use provider idempotency that survives manual successors when necessary.

## D5 — Application-owned protection

The application chooses the envelope, sealing and opening services, and two
independently managed secrets for encryption and keyed semantic fingerprints.
Keep fingerprint semantics stable across producers through the comparison
window. Rotate encryption keys independently and preserve old decryption
keys for all retained artifacts, including copies and journals. Changing
fingerprint keys requires a coordinated transition: identical plaintext can
otherwise conflict. Never persist secret keys with the job.

Generic authenticated context binding is deferred. Preserve domain binding
such as an OTP's expected challenge, deriving trusted context independently
of the stored envelope. A marker alone proves neither authenticity nor
authorization. See [codec boundaries](core-contract.md#codec-boundaries).

## D6 — One transaction owner

Use `Jobs.transaction` with the application's Drizzle database for atomic
domain writes and joined submissions. Select standalone production explicitly
for an independent operation. Only the outer owner can decide whether to
replay business logic. See [driver requirements](drizzle-compatibility.md)
and [PostgreSQL failure evidence](postgresql-jobs.md).

## D7 — Shared transitions, separate storage generations

[One engine](../src/storage/Engine.ts) composes transactional queries for
memory and both SQL dialects. Applications own DDL and preserve registered
migration bytes. Install separate tables when upgrading from alpha.6. Never
reset a database, reinterpret old policies, or run an alpha.7 worker over
alpha.6 rows. Follow the [cutover procedure](execution.md#cutover-and-recovery)
when changing clock semantics on the same schema. Keep original
readers available for every outstanding version. Cloudflare infrastructure
uses [Alchemy](../src/Alchemy.ts); coordination cannot extend a database
transaction across objects or services.

## D8 — Explicit maintenance and authority

Only an authorized installation may issue [operator commands](operator-contract.md)
or perform [bounded cleanup](execution.md#bounded-cleanup). Protect domain
references in the same transaction, including receipt replay and challenge
lifetimes. Configure every cleanup path consistently. Deletion ends the
run's key protection and [event history](postgresql-attempt-history.md).
Operator evidence has a separate lifetime. Keep external artifacts available
for every retained consumer, including workflows and copied child results.
