# Repeatable jobs — MVP proposal

Repeatable jobs durably enqueue occurrences of a configured job. The existing
worker executes them as ordinary jobs. This is a write-side scheduler, separate
from the read-only `JobSchedule` wake hints, ordinary delayed enqueue, and worker
polling. No work starts on import or layer creation.

## Schedule and missed ticks

- MVP: a stable schedule key, immutable first eligible instant and positive
  fixed interval, bound to an application-defined producer slot and payload.
  Use checked integer milliseconds in the supported timestamp range. Cron,
  time zones and DST are out of scope for this first slice.
- Use storage time to decide what is due. At equality, the occurrence is due.
  The cadence is anchored to the first instant, not to the last tick or handler
  completion. A scheduled instant is eligibility, not a guarantee of start time.
- Proposed default and only MVP misfire policy: coalesce to the **latest due
  instant**. For a minute schedule due at 12:00, a tick at 12:03:10 enqueues
  12:03, skips 12:00–12:02 and advances to 12:04. No unbounded catch-up loop.
- A schedule must be created explicitly. Re-registering the same definition
  does not reset its cursor. Changing definition under the same key must not
  silently reinterpret or rewind it. Replacement, deletion and historical
  cleanup must not let a stale tick revive an old schedule generation.

## Definition binding

Registration prepares the declared producer slot and payload through the same
typed codec path as ordinary enqueue. Store the immutable prepared template with
the schedule, not a callback, unencoded payload, or services needed to encode
it. A scheduler taking over after restart reads that same template; it does not
substitute a newer application default. Compare complete schedule configuration
and canonical semantic payload on repeated registration, not ciphertext or the
current cursor. The first stored bytes remain authoritative on a match.

Occurrence identity is library-derived from generation and nominal instant,
within the bound operation and slot. If an enqueue identity already exists with
the same cursor still locked, fail the tick without advancing rather than
treating a matching ordinary enqueue as proof of a committed tick.

## Atomic tick

1. Select a bounded due page and durably move the selected rows to the back
   of the selection order. This changes neither the occurrence cursor nor the
   generation. A schedule which repeatedly fails a tick must not block other
   due schedules or require process memory to rotate out of the first page.
2. For an observed schedule, capture its key, generation and expected cursor.
   At the mutation boundary, serialize that row, check it is unchanged and
   sample authoritative time. Compute the latest due instant and next cursor
   from that time, with checked arithmetic. A stale or no-longer-due tick is a
   no-op. Never skip an occurrence because the definition or artifact is invalid.
   If the next instant exceeds the supported range, commit the final scheduled
   occurrence with an exhausted cursor; do not wrap or clamp the next instant.
3. Enqueue using one stable producer identity per `(schedule, generation,
   nominal instant)` and advance the cursor **in the same durable transaction**.
   Neither write may commit alone. Commit acknowledgement is the success
   boundary. Reuse existing producer preparation and semantic equality; an
   integrity conflict rolls back rather than advancing the cursor. An occurrence
   that is retried as a job keeps its original identity.
4. Unknown settlement stays unknown: do not replay unfenced writes. Report it
   and let the next tick observe the durable cursor and compete under the same
   fence. Do not depend on retention of a finished job for permanent schedule
   deduplication; an advanced cursor already bars a stale tick from revisiting it.

This provides at most one committed enqueue per occurrence under the same
schedule generation. It does not provide exactly-once handler execution or
external effects. Failure handling, lease fencing and retention of the enqueued
job remain unchanged.

## Runtime and qualification

- Apply `PostgreSqlSchema.repeatableMigration(mapping)` to the same mapped
  schema as the jobs tables. Build `PostgreSqlJobs.makeRepeatable` with that
  mapping, the same response budget, and the qualified application adapter.

  ```ts
  const scheduler = yield* PostgreSqlJobs.makeRepeatable(options)
  yield* scheduler.register(producer, {
    key: "refresh-reports",
    firstTickAt,
    every: Duration.minutes(1)
  }, { slot: "refresh", payload: "daily" })

  const outcomes = yield* scheduler.tick({ limit: 20 })
  const view = yield* scheduler.inspect({ key: "refresh-reports", limit: 20 })
  ```

  `tick` returns per-schedule outcomes from independent transactions. A stale
  candidate is a successful no-op. An unknown commit remains an explicit
  failure for that candidate; it does not erase earlier acknowledged commits.
  The host chooses when to call `tick` and how to observe its results.
  Public timestamps use `DateTime.Utc` and intervals use `Duration`. Persisted
  time and the pure planner use exact milliseconds. The optional migration also
  creates an occurrence relation that links the schedule key and nominal instant
  to the job in the same commit; job retention removes that link. `inspect` reads
  the newest retained occurrences and current job states, up to the supplied limit.

- First implementation: PostgreSQL, additive application-applied migration, and
  one explicit bounded tick Effect. Existing applications that do not configure
  repeatable jobs do not require the new relation. Keep producer, scheduler, and
  worker ownership separate.
- The same tick contract must fit a Node/Bun polling loop or a short Cloudflare
  invocation. DO SQLite uses the same-object transaction and its qualified
  settlement boundary. PostgreSQL qualification is not proof of DO support.
- Real-backend tests: concurrent and stale ticks; both rollback directions;
  lost response after commit; persistence across restart and job cleanup;
  exact-time eligibility, misfire and no cadence drift; bounded selection;
  migration on a populated pre-feature store. Qualify each backend independently.
