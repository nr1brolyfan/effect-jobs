/** Install in the per-instance Effect of an Alchemy SQLite Durable Object. */
import * as Alchemy from "alchemy/Callback"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type { Cleanup } from "./core/Cleanup.ts"
import { Invalid, StorageError } from "./core/Errors.ts"
import * as Policy from "./core/Policy.ts"
import { Store, type OperationError } from "./core/Store.ts"
import * as Telemetry from "./core/Telemetry.ts"
import * as Time from "./core/Time.ts"
import { Batch, Worker, drain, resumeScans, type DrainOptions } from "./core/Worker.ts"
import * as Sqlite from "./Sqlite.ts"

interface Pass extends DrainOptions {
  /** Cooldown for immediately due work after a bounded pass. Default: one second. */
  readonly cooldown?: Duration.Input
}

export interface Options extends Pass {
  /** One complete handler catalog per namespace in this object. */
  readonly namespace?: string
  readonly cleanup?: Cleanup
}

export interface CoordinatorOptions extends Pass {
  /** An independent recurring sweep of the remote database. Defaults to one minute. */
  readonly repairInterval?: Duration.Input
}

export interface Coordinator {
  /** Persist a recurring repair before admitting a business transaction. */
  readonly arm: Effect.Effect<void, StorageError, RuntimeContext>
  /** Request a pass after commit. Correctness does not depend on this call. */
  readonly wake: Effect.Effect<void, StorageError, RuntimeContext>
}

export interface DurableJobs {
  readonly layer: Layer.Layer<Store | Worker>
  /** Requested time. Alchemy can apply additional backoff after delivery failures. */
  readonly pending: Effect.Effect<number | null, StorageError>
  /** Reconcile from durable work and reset callback backoff, even if a stale row still exists. */
  readonly repair: Effect.Effect<number | null, OperationError>
}

const failed = () => new StorageError({ operation: "wakeup", outcome: "Unknown", reason: "Other" })
const id = "drain"
const fullStorage = Schema.is(Schema.Struct({ storage: Schema.ObjectKeyword }))

// Alchemy beta.88, Workers/Workerd/AlarmCallback.ts: even a new progress
// value inherits the caller's retry delay if its unrelated cursor is higher.
// Isolate only a live sibling's pass, retaining the storage transaction and
// Alchemy's rejection of schedules from invocations that already ended.
const alarmPass = Context.Reference<
  { readonly active: boolean; readonly row: { readonly callback: string } } | undefined
>("alchemy/Cloudflare/CurrentAlarmPass", { defaultValue: () => undefined })

const scheduleIndependent = <A, E, R>(name: string, write: Effect.Effect<A, E, R>) =>
  Effect.flatMap(alarmPass, (pass) =>
    Boolean.match(pass?.active === true && pass.row.callback !== name, {
      onTrue: () => Effect.provideService(write, alarmPass, undefined),
      onFalse: () => write
    })
  )

const configure = Effect.fnUntraced(function* (options: Pass) {
  const limit = options.limit ?? 10
  const budget = yield* Time.millis(options.budget ?? "20 seconds", "budget")
  const cooldown = yield* Time.millis(options.cooldown ?? "1 second", "cooldown")

  yield* Effect.fail(new Invalid({ field: "limit" })).pipe(
    Effect.when(Effect.succeed(!Schema.is(Batch)(limit)))
  )

  return { limit, budget, cooldown }
})

// Alchemy acknowledges a successful callback and logs the cause of a failed
// one. Keep the delivery recoverable without exposing driver diagnostics.
const callbackFailure = <A, E, R>(pass: Effect.Effect<A, E, R>) =>
  pass.pipe(
    Effect.catchCause((cause) =>
      Boolean.match(Cause.hasInterrupts(cause), {
        onTrue: () => Effect.interrupt,
        onFalse: () => Effect.die(failed())
      })
    )
  )

/**
 * Register one multiplexed callback. The application owns the SQLite schema,
 * database and object scope. Provide Cloudflare.DurableObjectCallbacks once
 * around initialization so all callbacks use the same Alchemy alarm.
 */
export const durableObject = Effect.fnUntraced(function* <E, R>(
  db: Sqlite.Database,
  installation: Layer.Layer<Worker, E, R>,
  options: Options = {}
): Effect.fn.Return<
  DurableJobs,
  Invalid | E | OperationError,
  Alchemy.Callbacks | RuntimeContext | Scope.Scope | Exclude<R, Store>
> {
  yield* Effect.fail(new Invalid({ field: "database" })).pipe(
    Effect.when(
      Effect.succeed(
        db.$client.driver !== "sqlite-do" || !("config" in db.$client) || !fullStorage(db.$client.config)
      )
    )
  )

  const namespace = options.namespace ?? "default"
  const { limit, budget, cooldown } = yield* configure(options)
  const runtime = yield* RuntimeContext

  const within = <A>(effect: Effect.Effect<A, Alchemy.CallbackError, RuntimeContext>) =>
    effect.pipe(Effect.provideService(RuntimeContext, runtime), Effect.mapError(failed))

  // Alchemy invokes this only after instance initialization and durably
  // pre-arms recovery before entry. Failed passes must stay unacknowledged.
  const name = `effect-jobs/${namespace}`

  const callback: Alchemy.Callback<null> = yield* Alchemy.makeCallback(name, () =>
    Effect.suspend(() => run).pipe(callbackFailure)
  )

  const status = within(callback.getStatus(id))
  const pending = Effect.map(status, (value) => value?.scheduledAt ?? null)

  const schedule = (at: number, current: Alchemy.CallbackStatus | undefined) => {
    const progress = (current?.progress ?? 0) + 1

    return scheduleIndependent(name, within(callback.schedule(id, { at, progress, payload: null })))
  }

  // The Drizzle transaction already owns this object's storage. An earlier
  // producer can advance a future wake. An already due wake may be recovering
  // from a real delivery failure; even a backdated submission must leave it alone.
  const wake = Effect.fnUntraced(function* (at: number) {
    const current = yield* status

    const advance = () => schedule(Math.max(at, 1), current)

    yield* Option.match(Option.fromNullishOr(current), {
      onNone: advance,
      onSome: ({ scheduledAt }) =>
        Boolean.match(at >= scheduledAt, {
          onTrue: () => Effect.void,
          onFalse: () =>
            Effect.suspend(advance).pipe(
              Effect.when(Effect.map(Clock.currentTimeMillis, (now) => scheduledAt > now))
            )
        })
    })
  })

  const storage = yield* Sqlite.make(db, {
    namespace,
    wake,
    ...(options.cleanup && { cleanup: options.cleanup })
  })

  const context = yield* Layer.build(installation.pipe(Layer.provide(Layer.succeed(Store, storage)))).pipe(
    Telemetry.invoke
  )

  const worker = Context.get(context, Worker)

  // Read the next deadline and replace (or cancel) the callback under one
  // storage transaction. A later commit can still move it earlier. The
  // completed generation resets Alchemy's failure counter for the next pass.
  const reconcile = (phase: "initialize" | "completed" | "repair") =>
    worker.synchronize(
      Effect.fnUntraced(function* (next) {
        const current = yield* status

        yield* Option.match(Option.fromNullishOr(next), {
          onNone: () =>
            Boolean.match(current !== undefined, {
              onTrue: () => within(callback.cancel(id)),
              onFalse: () => Effect.void
            }),
          onSome: Effect.fnUntraced(function* (deadline: number) {
            const now = yield* Clock.currentTimeMillis

            const at = Boolean.match(deadline <= now, {
              onTrue: () =>
                now + Boolean.match(phase === "completed", { onTrue: () => cooldown, onFalse: () => 1 }),
              onFalse: () => deadline
            })

            const keep = phase === "initialize" && current !== undefined && current.scheduledAt <= at
            yield* Boolean.match(keep, { onTrue: () => Effect.void, onFalse: () => schedule(at, current) })
          })
        })
      })
    )

  const run: Effect.Effect<number | null, OperationError | Invalid> = Effect.andThen(
    worker.drain({ limit, budget }),
    reconcile("completed")
  )

  yield* reconcile("initialize")

  return {
    layer: Layer.succeedContext(Context.add(context, Store, storage)),
    pending,
    repair: reconcile("repair")
  }
}, Telemetry.observe("Jobs.Alchemy.durableObject"))

/**
 * Register an alarm coordinator for a remote store such as PostgreSQL over
 * Hyperdrive. `installation` is built in a fresh scope per pass. The independent
 * repair schedule covers lost responses, missed nudges and crashed invocations.
 */
export const coordinator = Effect.fnUntraced(function* <E, R>(
  name: string,
  installation: Layer.Layer<Worker, E, R>,
  options: CoordinatorOptions = {}
): Effect.fn.Return<Coordinator, Invalid, Alchemy.Callbacks | Exclude<R, Scope.Scope> | RuntimeContext> {
  yield* Effect.fail(new Invalid({ field: "name" })).pipe(
    Effect.when(Effect.succeed(!Schema.is(Policy.Name)(name)))
  )

  const { limit, budget, cooldown } = yield* configure(options)
  const interval = yield* Time.millis(options.repairInterval ?? "1 minute", "repairInterval")
  const callbackName = `effect-jobs/remote/${name}`
  const lock = yield* Semaphore.make(1)
  const generation = yield* Ref.make(0)
  // Both one-shot wakes and repairs continue the same instance's scan.
  const worker = resumeScans(installation)

  const request = (current: Alchemy.CallbackStatus | undefined) =>
    scheduleIndependent(
      callbackName,
      callback.schedule(id, { after: 0, progress: (current?.progress ?? 0) + 1, payload: id })
    )

  const pass = Effect.fnUntraced(function* (source: string) {
    const before = yield* Ref.get(generation)

    const report = yield* drain({ limit, budget }).pipe(
      Effect.provide(worker, { local: true }),
      Effect.timeout(budget + 5_000)
    )

    yield* lock.withPermit(
      Effect.gen(function* () {
        const current = yield* callback.getStatus(id)

        // A producer can leave a due row in place while this pass is running.
        // Only a successful pass can advance that row past delivery backoff.
        yield* Boolean.match(before !== (yield* Ref.get(generation)), {
          onTrue: () => request(current),
          onFalse: () =>
            Option.match(Option.fromNullishOr(report.nextWakeUp), {
              // Retire stale retries before Alchemy acknowledges the pass.
              onNone: () =>
                Boolean.match(current !== undefined, {
                  onTrue: () => callback.cancel(id),
                  onFalse: () => Effect.void
                }),
              onSome: Effect.fnUntraced(function* (deadline: number) {
                // Repair can be backing off beyond its interval. Schedule a one-shot
                // wake using the interval observed by the drain.
                const wait = deadline - report.observedAt
                const now = yield* Clock.currentTimeMillis
                const at = now + Boolean.match(wait > 0, { onTrue: () => wait, onFalse: () => cooldown })

                // A past requested time can hide a later retry. A successful sweep
                // can replace it, while an earlier future wake still takes priority.
                const keep =
                  source !== id &&
                  current !== undefined &&
                  now < current.scheduledAt &&
                  current.scheduledAt <= at

                yield* Boolean.match(keep, {
                  onTrue: () => Effect.void,
                  onFalse: () =>
                    callback.schedule(id, { at, progress: (current?.progress ?? 0) + 1, payload: id })
                })
              })
            })
        })
      })
    )
  })

  const callback: Alchemy.Callback<string> = yield* Alchemy.makeCallback(callbackName, (source: string) =>
    pass(source).pipe(callbackFailure)
  )

  const arm = lock
    .withPermit(
      Effect.gen(function* () {
        const repair = yield* callback.getStatus("repair")

        yield* Boolean.match(repair === undefined, {
          onTrue: () =>
            scheduleIndependent(
              callbackName,
              callback.schedule("repair", { every: interval, payload: "repair" })
            ),
          onFalse: () => Effect.void
        })
      })
    )
    .pipe(Effect.mapError(failed))

  const wake = lock
    .withPermit(
      Effect.gen(function* () {
        yield* Ref.update(generation, Number.increment)
        const current = yield* callback.getStatus(id)

        const needed = yield* Option.match(Option.fromNullishOr(current), {
          onNone: () => Effect.succeed(true),
          onSome: ({ scheduledAt }) => Effect.map(Clock.currentTimeMillis, (now) => scheduledAt > now)
        })

        yield* Boolean.match(needed, { onTrue: () => request(current), onFalse: () => Effect.void })
      })
    )
    .pipe(Effect.mapError(failed))

  return { arm, wake }
}, Telemetry.observe("Jobs.Alchemy.coordinator"))
