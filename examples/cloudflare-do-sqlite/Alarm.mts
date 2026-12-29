import { Clock, Effect, Schema } from "effect"
import { addTimestamp, recoveryMarginMillis } from "effect-jobs/JobLifecycle"
import { EpochMillis } from "effect-jobs/JobPolicy"

const currentTime = Clock.currentTimeMillis.pipe(Effect.flatMap(Schema.decodeEffect(EpochMillis)))

const decode = Schema.decodeUnknownEffect(
  Schema.Struct({
    publication: EpochMillis.pipe(Schema.NullOr),
    available: EpochMillis.pipe(Schema.NullOr),
    expiry: EpochMillis.pipe(Schema.NullOr)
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

  const schedule = (now: number, delay: number) =>
    addTimestamp(now, delay).pipe(Effect.fromResult, Effect.flatMap(earlier))

  // Persist the fallback before any write, even if the wake dies before refresh.
  const protect = currentTime.pipe(Effect.flatMap((now) => schedule(now, repairMillis)))

  const refresh = Effect.gen(function* () {
    const now = yield* currentTime

    const row = yield* Effect.try(() =>
      storage.sql
        .exec(
          `SELECT (SELECT min(next_at) FROM jobRepeats) AS publication,
          (SELECT min(availableAt) FROM jobs
            WHERE queue=? AND state IN ('Pending','RetryScheduled')) AS available,
          (SELECT min(leaseExpiresAt) FROM jobs WHERE queue=? AND state='Active') AS expiry`,
          queue,
          queue
        )
        .one()
    )

    const { publication, available, expiry } = yield* decode(row)

    const recovery =
      expiry === null ? null : yield* addTimestamp(expiry, recoveryMarginMillis).pipe(Effect.fromResult)

    let delay = repairMillis

    for (const at of [publication, available, recovery]) {
      if (at !== null) {
        // An overdue cursor may belong to a persistently failing key.
        delay = Math.min(delay, Math.max(1_000, at - now))
      }
    }

    yield* schedule(now, delay)
  })

  return { protect, refresh }
}
