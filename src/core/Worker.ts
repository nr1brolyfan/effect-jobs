import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Tracer from "effect/Tracer"
import * as Catalog from "./Catalog.ts"
import type { Contract } from "./Codec.ts"
import * as Contenders from "./Contenders.ts"
import { Invalid, StorageError } from "./Errors.ts"
import * as Executor from "./Executor.ts"
import type * as Job from "./Job.ts"
import * as Model from "./Model.ts"
import * as Policy from "./Policy.ts"
import * as Routing from "./Routing.ts"
import {
  type Cursor,
  type Observation,
  type OperationError,
  type ScheduleWake,
  Store,
  type Ticket
} from "./Store.ts"
import * as Telemetry from "./Telemetry.ts"
import * as Time from "./Time.ts"
import type { Trigger } from "./Trigger.ts"

export interface WorkerOptions {
  readonly id?: string
  readonly capacity?: number
  readonly lease?: Duration.Input
  readonly heartbeat?: Duration.Input
  readonly pollInterval?: Duration.Input
  readonly shutdown?: Duration.Input
}

export interface DrainOptions {
  readonly limit?: number
  readonly budget?: Duration.Input
}

export interface Report extends Observation {
  readonly started: number
  readonly settled: number
  readonly recovered: number
  readonly triggered: number
  readonly exhausted: boolean
}

export interface Service {
  readonly drain: (options?: DrainOptions) => Effect.Effect<Report, Invalid | OperationError>
  readonly run: Effect.Effect<never, Invalid | OperationError>
  readonly nextWakeUp: Effect.Effect<Observation["nextWakeUp"], OperationError>
  /** Reconcile a co-located scheduler under the same storage transaction as the fresh read. */
  readonly synchronize: (schedule: ScheduleWake) => Effect.Effect<Observation["nextWakeUp"], OperationError>
}

export class Worker extends Context.Service<Worker, Service>()("effect-jobs/Worker") {}

export const Batch = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))

const makeCursors = () => ({
  candidates: MutableRef.make(Option.none<Cursor>()),
  routes: MutableRef.make(0)
})

const ScanCursors = Context.Reference<Option.Option<ReturnType<typeof makeCursors>>>(
  "effect-jobs/Worker/ScanCursors",
  { defaultValue: Option.none }
)

/** Rebuild the worker on each pass while retaining only its bounded scan positions. */
export const resumeScans = <E, R>(installation: Layer.Layer<Worker, E, R>) =>
  installation.pipe(Layer.provide(Layer.succeed(ScanCursors, Option.some(makeCursors()))))

type Component<R> = Catalog.Binding<Contract, R> | Trigger<R>
type Requirements<C> =
  C extends Trigger<infer R> ? R : Exclude<Catalog.Requirements<C>, Scope.Scope | Tracer.ParentSpan>

// Keep dependencies of the installed handlers, but never pin the installing
// request's parent span, annotations or resource scope for a later invocation.
const services = Context.omit(
  ScanCursors,
  Scope.Scope,
  Clock.Clock,
  Tracer.Tracer,
  References.CurrentLoggers,
  References.MinimumLogLevel,
  References.CurrentLogAnnotations,
  References.CurrentLogSpans,
  References.TracerEnabled,
  References.TracerSpanAnnotations,
  References.TracerSpanLinks,
  Metric.MetricRegistry,
  Metric.CurrentMetricAttributes
)

const configure = Effect.fnUntraced(function* (options: WorkerOptions) {
  // oxlint-disable-next-line effecttsgo/crypto-random-uuid-in-effect -- Generate a secure identifier without adding an unstable crypto service to the portable worker.
  const id = options.id ?? globalThis.crypto.randomUUID()
  const capacity = options.capacity ?? 10
  const lease = yield* Time.millis(options.lease ?? "1 minute", "lease")
  const heartbeat = yield* Time.millis(options.heartbeat ?? Math.floor(lease / 3), "heartbeat")
  const poll = yield* Time.millis(options.pollInterval ?? "1 second", "pollInterval")
  const shutdown = yield* Time.millis(options.shutdown ?? "30 seconds", "shutdown", true)

  yield* Effect.fail(new Invalid({ field: "worker" })).pipe(
    Effect.when(
      Effect.succeed(!Schema.is(Policy.Key)(id) || !Schema.is(Batch)(capacity) || heartbeat >= lease)
    )
  )

  return { id, capacity, lease, heartbeat, poll, shutdown }
})

const install = Effect.fnUntraced(function* <R>(entries: ReadonlyArray<Component<R>>, config: WorkerOptions) {
  const storage = yield* Store
  const options = yield* configure(config)
  const context = services(yield* Effect.context<R>()).pipe(Context.omit(Tracer.ParentSpan))
  const bindings = Array.filter(entries, (entry) => entry._tag !== "Trigger")
  const triggers = Array.filter(entries, (entry) => entry._tag === "Trigger")
  yield* Catalog.check(bindings)
  const handlers = Catalog.flatten(bindings)
  const jobs = Array.map(handlers, (handler) => handler.job)
  yield* Catalog.validate("Worker", jobs)

  yield* Effect.fail(new Invalid({ field: "worker.handlers" })).pipe(
    Effect.when(
      Effect.succeed(
        jobs.length === 0 ||
          new Set(Array.map(triggers, (trigger) => trigger.id)).size !== triggers.length ||
          Array.some(triggers, (trigger) => !jobs.includes(trigger.job))
      )
    )
  )

  const compiled = new Map<string, Job.Compiled<R>>(
    yield* Effect.forEach(handlers, (handler) =>
      Effect.map(handler.compile, (job) => [Model.identity(handler.job), job] as const)
    )
  )

  const definitions = yield* Effect.forEach(triggers, (trigger) => trigger.prepare)

  yield* Effect.suspend(() => storage.installTriggers(definitions)).pipe(
    Effect.when(Effect.succeed(definitions.length > 0))
  )

  const capacity = yield* Semaphore.make(options.capacity)
  const withPage = Contenders.forStore(storage)
  const observe = storage.nextWakeUp(jobs)

  const routing = (scope: Scope.Scope) =>
    Routing.make(scope, storage, compiled, options.capacity, options.poll)

  const cursors = Option.getOrElse(yield* ScanCursors, makeCursors)

  const cycle = Effect.fnUntraced(function* (
    input: DrainOptions,
    routes: ReturnType<typeof routing>,
    stopping?: () => boolean
  ) {
    const limit = input.limit ?? options.capacity

    yield* Effect.fail(new Invalid({ field: "limit" })).pipe(
      Effect.when(Effect.succeed(!Schema.is(Batch)(limit)))
    )

    const budget = yield* Option.match(Option.fromUndefinedOr(input.budget), {
      onNone: () => Effect.succeed(Option.none<number>()),
      onSome: (duration) => Effect.asSome(Time.millis(duration, "budget"))
    })

    // Keep progress accessible even when a timed drain interrupts the scan.
    const nextRoute = MutableRef.make(MutableRef.getAndSet(cursors.routes, 0))
    const counts = MutableRef.make({ recovered: 0, triggered: 0, started: 0, settled: 0 })
    const remaining = () => limit - MutableRef.get(counts).started
    const scans = MutableRef.make(Math.max(100, 4 * limit))
    const routeScans = MutableRef.make(MutableRef.get(scans))
    // Busy keys that fill a complete scan must not hide independent work on every poll.
    const cursor = MutableRef.make(MutableRef.getAndSet(cursors.candidates, Option.none()))
    const resume = MutableRef.make(Option.isSome(MutableRef.get(cursor)))

    const onClaim = () => {
      MutableRef.update(counts, (c) => ({ ...c, started: c.started + 1 }))
    }

    const dispatch = Effect.fnUntraced(function* (candidates: ReadonlyArray<Ticket>) {
      const before = MutableRef.get(counts).started
      const waiting = yield* Clock.monotonicTimeNanos

      const run = Effect.fnUntraced(function* (ticket: Ticket) {
        yield* Option.match(
          Option.fromUndefinedOr(compiled.get(Model.identity(ticket.row))).pipe(
            Option.filter(() => !stopping?.())
          ),
          {
            onNone: () => Effect.void,
            onSome: Effect.fnUntraced(function* (handler) {
              yield* Telemetry.acquired(waiting)
              const outcome = yield* Executor.run(storage, options, handler, ticket, onClaim)

              MutableRef.update(counts, (c) => ({
                ...c,
                settled: c.settled + Number(outcome !== undefined && outcome !== "Lost")
              }))
            })
          }
        )
      })

      yield* withPage("claim", candidates, (attempt) =>
        Effect.forEach(candidates, (ticket) => capacity.withPermit(attempt(ticket, run(ticket))), {
          concurrency: options.capacity,
          discard: true
        })
      )

      MutableRef.set(
        cursor,
        Option.filter(Array.last(candidates), () => MutableRef.get(counts).started === before)
      )
    })

    const work = Effect.gen(function* () {
      // Check the external Store's batch contract before publishing metrics
      // or continuing into dispatch with an invalid maintenance report.
      const bounded = Effect.filterOrFail<number, StorageError>(
        Schema.is(Model.Count.check(Schema.isLessThanOrEqualTo(limit))),
        () => new StorageError({ operation: "decode", outcome: "Unknown", reason: "InvalidData" })
      )

      const recovered = yield* storage.recover(jobs, limit).pipe(bounded, Telemetry.observe("Jobs.recover"))
      MutableRef.update(counts, (c) => ({ ...c, recovered }))
      yield* Metric.update(Telemetry.recoveries, recovered).pipe(Telemetry.record)
      const triggered = yield* storage.tick(jobs, limit).pipe(bounded)
      MutableRef.update(counts, (c) => ({ ...c, triggered }))
      yield* Metric.update(Telemetry.occurrences, triggered).pipe(Telemetry.record)

      const began = yield* Clock.monotonicTimeNanos
      const observedAt = MutableRef.make(Option.none<number>())
      const now = () => Option.getOrElse(MutableRef.get(observedAt), () => Time.maximum)
      yield* routes.flush
      const after = MutableRef.make((yield* routes.rotate) ?? MutableRef.get(nextRoute))
      const wrap = MutableRef.make(MutableRef.get(after) > 0)

      const rotate = Effect.map(routes.rotate, (position) => {
        MutableRef.update(after, (current) => position ?? current)

        return true
      })

      // Share one speculative wait across the whole scan. A due input can
      // use the full drain budget while no other work has started.
      const waitForDecoder = Effect.gen(function* () {
        const due = Array.filter(
          Array.fromIterable(routes.active.values()),
          ({ ticket }) => Model.ready(ticket.row.state) && ticket.row.availableAt <= now()
        )

        const elapsed = Number((yield* Clock.monotonicTimeNanos) - began) / 1e6
        const first = due.length > 0 && MutableRef.get(counts).started === 0

        const wait = Boolean.match(first, {
          onTrue: () =>
            Option.getOrElse(
              budget,
              () => Array.reduce(due, 0, (max, entry) => Math.max(max, entry.timeout)) - elapsed
            ),
          onFalse: () => options.poll - elapsed
        })

        const retry = yield* Match.value(
          first && routes.resume() !== undefined && MutableRef.get(routeScans) > 0
        ).pipe(
          Match.when(true, () => {
            const slice = Option.match(budget, { onNone: routes.slice, onSome: (duration) => duration / 2 })

            return Effect.flatMap(
              Effect.timeoutOption(routes.wait("drain"), slice),
              Option.match({
                onNone: () => rotate,
                onSome: () => Effect.succeed(true)
              })
            )
          }),
          Match.orElse(() =>
            Boolean.match(wait > 0, {
              onTrue: () => Effect.map(Effect.timeoutOption(routes.wait("drain"), wait), Option.isSome),
              onFalse: () => Effect.succeed(false)
            })
          )
        )

        yield* Effect.sync(() => MutableRef.set(cursor, Option.none())).pipe(
          Effect.when(Effect.succeed(retry))
        )

        return retry
      })

      const onEmpty = (more: boolean, empty: boolean) => {
        const idle = MutableRef.get(counts).started === 0
        const canScan = MutableRef.get(scans) > 0
        const canRoute = MutableRef.get(routeScans) > 0

        return Match.value(true).pipe(
          Match.when(
            () => MutableRef.get(resume) && Option.isSome(MutableRef.get(cursor)) && idle && canScan,
            () => {
              MutableRef.set(cursor, Option.none())
              MutableRef.set(resume, false)

              return Effect.succeed(true)
            }
          ),
          Match.when(
            () => more && canRoute,
            () => Effect.succeed(true)
          ),
          Match.when(
            () => MutableRef.get(wrap) && idle && empty && canRoute && !routes.active.size,
            () => {
              MutableRef.set(wrap, false)
              MutableRef.set(after, 0)

              return Effect.succeed(true)
            }
          ),
          Match.when(
            () => routes.resume() !== undefined && routes.active.size <= options.capacity && canRoute,
            () => rotate
          ),
          Match.when(
            () => !stopping && routes.active.size > 0 && canScan,
            () => waitForDecoder
          ),
          Match.orElse(() => Effect.succeed(false))
        )
      }

      const scan = Effect.gen(function* () {
        // Spending the last routing scan must still leave room to flush a
        // completed decoder, select its candidate and claim it.
        const requested = Math.max(remaining(), 32)
        const amount = Math.min(MutableRef.get(routeScans), requested)
        const position = MutableRef.get(after)

        const pending = yield* Boolean.match(amount > 0, {
          onTrue: () => storage.pendingRoutes(jobs, amount, position),
          onFalse: () => Effect.succeed<ReadonlyArray<Ticket>>([])
        })

        MutableRef.update(routeScans, (n) => n - pending.length)
        const more = amount > 0 && pending.length >= amount

        yield* routes.reconcile(pending, position, more).pipe(Effect.when(Effect.succeed(amount > 0)))

        yield* observe.pipe(
          Effect.map((o) => MutableRef.set(observedAt, Option.some(o.observedAt))),
          Effect.when(
            Effect.succeed(
              Option.isNone(MutableRef.get(observedAt)) &&
                Array.some(pending, ({ row }) => row.availableAt > row.updatedAt)
            )
          )
        )

        yield* withPage("route", pending, (attempt) =>
          Effect.forEach(pending, (ticket) => attempt(ticket, routes.start(ticket, now())), {
            concurrency: options.capacity,
            discard: true
          })
        )

        yield* Effect.sync(() => {
          const end = Option.match(Array.last(pending), {
            onNone: () => position,
            onSome: (ticket) => ticket.sequence
          })

          MutableRef.set(after, end)
          MutableRef.set(nextRoute, Boolean.match(more, { onTrue: () => end, onFalse: () => 0 }))
        }).pipe(Effect.when(Effect.succeed(amount > 0)))

        yield* routes.flush

        const candidates = yield* storage.candidates(
          jobs,
          Math.min(remaining(), MutableRef.get(scans)),
          Option.getOrUndefined(MutableRef.get(cursor))
        )

        MutableRef.update(scans, (n) => n - Math.max(candidates.length, 1))

        return yield* Boolean.match(candidates.length === 0, {
          onTrue: () => onEmpty(more, pending.length === 0),
          onFalse: () => Effect.as(dispatch(candidates), true)
        })
      })

      const scanning = MutableRef.make(true)

      yield* Effect.whileLoop({
        while: () =>
          MutableRef.get(scanning) && remaining() > 0 && MutableRef.get(scans) > 0 && !stopping?.(),
        body: () => scan,
        step: (again) => MutableRef.set(scanning, again)
      })

      yield* routes.flush
    }).pipe(Effect.updateContext((current: Context.Context<never>) => Context.merge(current, context)))

    const timedOut = yield* Option.match(budget, {
      onNone: () => Effect.as(work, false),
      onSome: (duration) => Effect.map(Effect.timeoutOption(work, duration), Option.isNone)
    })

    const progress = MutableRef.get(counts)
    const routesExhausted = MutableRef.get(routeScans) <= 0
    const scansExhausted = MutableRef.get(scans) <= 0

    yield* Effect.sync(() => {
      const next = MutableRef.get(nextRoute)

      MutableRef.set(
        cursors.routes,
        Boolean.match(progress.started === 0, {
          onTrue: () => routes.resume() ?? next,
          onFalse: () => next
        })
      )
    }).pipe(Effect.when(Effect.succeed(routesExhausted || timedOut)))

    Option.match(
      Option.filter(MutableRef.get(cursor), () => scansExhausted),
      {
        onNone: () => undefined,
        onSome: ({ sequence, row }) =>
          MutableRef.set(
            cursors.candidates,
            Option.some({
              sequence,
              row: { priority: row.priority, availableAt: row.availableAt }
            })
          )
      }
    )

    yield* Effect.annotateCurrentSpan({ ...progress, timedOut })

    return {
      ...progress,
      ...(yield* observe),
      exhausted: timedOut || remaining() === 0 || scansExhausted || routesExhausted
    } satisfies Report
  }, Telemetry.observe("Jobs.drain"))

  const drain = (options: DrainOptions = {}) => Effect.scopedWith((scope) => cycle(options, routing(scope)))

  const run = Effect.gen(function* () {
    const routes = routing(yield* Effect.scope)
    const stopping = MutableRef.make(false)

    return yield* Effect.forever(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(cycle({}, routes, () => MutableRef.get(stopping)))

        const report = yield* Fiber.join(fiber).pipe(
          Effect.onInterrupt(() => {
            MutableRef.set(stopping, true)

            return Effect.asVoid(Effect.timeoutOption(Fiber.await(fiber), options.shutdown))
          })
        )

        const delay = Option.fromNullishOr(report.nextWakeUp).pipe(
          Option.filter((at) => at > report.observedAt),
          Option.match({
            onNone: () => options.poll,
            onSome: (at) => Math.min(at - report.observedAt, options.poll)
          })
        )

        yield* Effect.suspend(() =>
          Boolean.match(routes.active.size > 0, {
            onTrue: () => Effect.asVoid(Effect.timeoutOption(routes.wait("poll"), delay)),
            onFalse: () => Effect.sleep(delay)
          })
        ).pipe(Effect.when(Effect.succeed(report.started === 0)))
      }),
      { disableYield: true }
    )
  }).pipe(Effect.scoped)

  const time = (observation: Observation) => observation.nextWakeUp

  return Worker.of({
    drain,
    nextWakeUp: Effect.map(observe, time),
    run,
    synchronize: (schedule) => Effect.map(storage.nextWakeUp(jobs, schedule), time)
  })
})

type ValidWorker<C extends ReadonlyArray<Component<unknown>>> = [
  Exclude<C[number], Trigger<unknown>>
] extends [never]
  ? never
  : Catalog.NonOverlapping<C>

export function worker<const C extends readonly [Component<unknown>, ...Array<Component<unknown>>]>(
  ...entries: C & ValidWorker<C>
): Layer.Layer<Worker, Invalid | OperationError, Store | Requirements<C[number]>>
export function worker<const C extends readonly [Component<unknown>, ...Array<Component<unknown>>]>(
  ...entries: [...C, WorkerOptions] & ValidWorker<C>
): Layer.Layer<Worker, Invalid | OperationError, Store | Requirements<C[number]>>

export function worker<R>(...entries: Array<Component<R> | WorkerOptions>) {
  const components = Array.filter(entries, (entry) => "_tag" in entry)

  const options = Option.getOrElse(
    Array.findFirst(entries, (entry): entry is WorkerOptions => !("_tag" in entry)),
    () => ({})
  )

  return Layer.effect(Worker, install(components, options))
}

export const drain = (options?: DrainOptions) => Effect.flatMap(Worker, (worker) => worker.drain(options))
export const run = Effect.flatMap(Worker, (worker) => worker.run)
