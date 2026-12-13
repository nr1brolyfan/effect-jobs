import { Effect, Schema } from "effect"

const timestamp = Schema.Int.check(Schema.isGreaterThan(0))

const decode = Schema.decodeUnknownEffect(
  Schema.Struct({
    observedAt: timestamp,
    publication: timestamp.pipe(Schema.NullOr),
    available: timestamp.pipe(Schema.NullOr),
    recovery: timestamp.pipe(Schema.NullOr)
  })
)

/** One ordinary queue, all of whose jobs are handled by this object.
 * The native alarm is shared by producers, the scheduler and the worker. */
export const make = (storage: DurableObjectStorage, queue: string, repairMillis = 60_000) => {
  const earlier = (deadline: number) =>
    Effect.tryPromise(() =>
      storage.transaction(async (tx) => {
        const current = await tx.getAlarm()

        if (current === null || deadline < current) {
          await tx.setAlarm(deadline)
        }
      })
    ).pipe(Effect.andThen(Effect.tryPromise(() => storage.sync())))

  // Persist the fallback before any write, even if the wake dies before refresh.
  const protect = Effect.suspend(() => earlier(Date.now() + repairMillis))

  const refresh = Effect.gen(function* () {
    const now = Date.now()

    const row = yield* Effect.try(() =>
      storage.sql
        .exec(
          `SELECT CAST(round(unixepoch('subsec') * 1000) AS INTEGER) AS observedAt,
          (SELECT min(next_at) FROM jobRepeats) AS publication,
          (SELECT min(availableAt) FROM jobs
            WHERE queue=? AND state IN ('Pending','RetryScheduled')) AS available,
          (SELECT min(leaseExpiresAt) FROM jobs WHERE queue=? AND state='Active') AS recovery`,
          queue,
          queue
        )
        .one()
    )

    const hints = yield* decode(row)
    let delay = repairMillis

    for (const at of [hints.publication, hints.available, hints.recovery]) {
      if (at !== null) {
        // An overdue cursor may belong to a persistently failing key.
        delay = Math.min(delay, Math.max(1000, at - hints.observedAt))
      }
    }

    yield* earlier(now + delay)
  })

  return { protect, refresh }
}
