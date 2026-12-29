import { Context, Duration, Effect, Fiber, Layer, Metric, Option, Schema, Semaphore } from "effect"
import * as Catalog from "./Catalog.js"
import type { Contract } from "./Codec.js"
import { Invalid } from "./Errors.js"
import * as Executor from "./Executor.js"
import type * as Job from "./Job.js"
import * as Model from "./Model.js"
import * as Policy from "./Policy.js"
import { type Cursor, type Observation, type OperationError, type ScheduleWake, Store } from "./Store.js"
import * as Time from "./Time.js"
import type { Trigger } from "./Trigger.js"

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
  readonly nextWakeUp: Effect.Effect<number | null, OperationError>
  /** Reconcile a co-located scheduler under the same storage transaction as the fresh read. */
  readonly synchronize: (schedule: ScheduleWake) => Effect.Effect<number | null, OperationError>
}

export class Worker extends Context.Service<Worker, Service>()("effect-jobs/Worker") {}

export const Batch = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))
const recoveries = Metric.counter("jobs.recoveries")
const occurrences = Metric.counter("jobs.trigger.occurrences")

type Component<R> = Catalog.Binding<Contract, R> | Trigger<R>
type Requirements<C> = C extends Trigger<infer R> ? R : Catalog.Requirements<C>

const configure = Effect.fnUntraced(function* (options: WorkerOptions) {
  const id = options.id ?? globalThis.crypto.randomUUID()
  const capacity = options.capacity ?? 10
  const lease = yield* Time.millis(options.lease ?? "1 minute", "lease")
  const heartbeat = yield* Time.millis(options.heartbeat ?? Math.floor(lease / 3), "heartbeat")
  const poll = yield* Time.millis(options.pollInterval ?? "1 second", "pollInterval")
  const shutdown = yield* Time.millis(options.shutdown ?? "30 seconds", "shutdown", true)

  if (!Schema.is(Policy.Key)(id) || !Schema.is(Batch)(capacity) || heartbeat >= lease) {
    return yield* new Invalid({ field: "worker" })
  }

  return { id, capacity, lease, heartbeat, poll, shutdown }
})

const install = Effect.fnUntraced(function* <R>(entries: ReadonlyArray<Component<R>>, config: WorkerOptions) {
  const storage = yield* Store
  const options = yield* configure(config)
  const context = yield* Effect.context<R>()
  const bindings = entries.filter((entry) => entry._tag !== "Trigger")
  const triggers = entries.filter((entry) => entry._tag === "Trigger")
  yield* Catalog.check(bindings)
  const handlers = Catalog.flatten(bindings)
  const jobs = handlers.map((handler) => handler.job)
  yield* Catalog.validate("Worker", jobs)

  if (
    jobs.length === 0 ||
    new Set(triggers.map((trigger) => trigger.id)).size !== triggers.length ||
    triggers.some((trigger) => !jobs.includes(trigger.job))
  ) {
    return yield* new Invalid({ field: "worker.handlers" })
  }

  const compiled = new Map<string, Job.Compiled<R>>()

  for (const handler of handlers) {
    compiled.set(Model.identity(handler.job), yield* handler.compile)
  }

  const definitions = yield* Effect.forEach(triggers, (trigger) => trigger.prepare)

  for (const definition of definitions) {
    yield* storage.upsertTrigger(definition, false)
  }

  const capacity = yield* Semaphore.make(options.capacity)
  const observe = storage.nextWakeUp(jobs)
  let continuation: Cursor | undefined

  const cycle = Effect.fn("Jobs.drain")(function* (input: DrainOptions, stopping: () => boolean) {
    const limit = input.limit ?? options.capacity

    if (!Schema.is(Batch)(limit)) {
      return yield* new Invalid({ field: "limit" })
    }

    const budget = input.budget === undefined ? undefined : yield* Time.millis(input.budget, "budget")
    let recovered = 0
    let triggered = 0
    let remaining = limit
    let started = 0
    let settled = 0
    let scans = Math.max(100, 4 * limit)
    // Busy keys that fill a complete scan must not hide independent work on every poll.
    let cursor = continuation
    let resume = cursor !== undefined
    continuation = undefined

    const onClaim = () => {
      remaining--
      started++
    }

    const work = Effect.gen(function* () {
      recovered = yield* storage.recover(jobs, limit)
      triggered = yield* storage.tick(jobs, limit)
      yield* Metric.update(recoveries, recovered)
      yield* Metric.update(occurrences, triggered)

      while (remaining > 0 && scans > 0 && !stopping()) {
        const amount = Math.min(scans, Math.max(remaining, 32))
        const pending = yield* storage.pendingRoutes(jobs, amount)

        yield* Effect.forEach(pending, (ticket) => Executor.route(storage, compiled, ticket), {
          concurrency: options.capacity,
          discard: true
        })

        const candidates = yield* storage.candidates(jobs, Math.min(remaining, amount), cursor)
        scans -= Math.max(pending.length, candidates.length, 1)

        if (candidates.length === 0) {
          if (resume && cursor && !started && scans > 0) {
            cursor = undefined
            resume = false
            continue
          }

          if (pending.length >= amount) {
            continue
          }

          break
        }

        const before = started

        yield* Effect.forEach(
          candidates,
          (ticket) =>
            capacity.withPermit(
              Effect.suspend(() => {
                const handler = compiled.get(Model.identity(ticket.row))

                return !handler || stopping()
                  ? Effect.undefined
                  : Executor.run(storage, options, handler, ticket, onClaim).pipe(
                      Effect.tap((outcome) =>
                        Effect.sync(() => {
                          if (outcome !== undefined && outcome !== "Lost") {
                            settled++
                          }
                        })
                      )
                    )
              })
            ),
          { concurrency: options.capacity, discard: true }
        )

        cursor = started !== before ? undefined : candidates.at(-1)
      }
    }).pipe(Effect.provideContext(context))

    const timedOut =
      budget === undefined
        ? yield* Effect.as(work, false)
        : Option.isNone(yield* Effect.timeoutOption(work, budget))

    if (cursor && scans <= 0) {
      continuation = {
        sequence: cursor.sequence,
        row: {
          priority: cursor.row.priority,
          availableAt: cursor.row.availableAt
        }
      }
    }

    return {
      started,
      settled,
      recovered,
      triggered,
      ...(yield* observe),
      exhausted: timedOut || remaining === 0 || scans <= 0
    } satisfies Report
  })

  const drain = (options: DrainOptions = {}) => cycle(options, () => false)

  const run = Effect.gen(function* () {
    let stopping = false

    while (true) {
      const fiber = yield* Effect.forkChild(cycle({}, () => stopping))

      const report = yield* Fiber.join(fiber).pipe(
        Effect.onInterrupt(() => {
          stopping = true

          return Effect.asVoid(Effect.timeoutOption(Fiber.await(fiber), options.shutdown))
        })
      )

      if (report.started === 0) {
        const delay =
          report.nextWakeUp === null || report.nextWakeUp <= report.observedAt
            ? options.poll
            : Math.min(report.nextWakeUp - report.observedAt, options.poll)

        yield* Effect.sleep(delay)
      }
    }
  })

  const time = (observation: Observation) => observation.nextWakeUp

  return Worker.of({
    drain,
    nextWakeUp: Effect.map(observe, time),
    run,
    synchronize: (schedule) => Effect.map(storage.nextWakeUp(jobs, schedule), time)
  })
})

export function worker<const C extends readonly [Component<unknown>, ...Array<Component<unknown>>]>(
  ...entries: C
): Layer.Layer<Worker, Invalid | OperationError, Store | Requirements<C[number]>>
export function worker<const C extends readonly [Component<unknown>, ...Array<Component<unknown>>]>(
  ...entries: [...C, WorkerOptions]
): Layer.Layer<Worker, Invalid | OperationError, Store | Requirements<C[number]>>

export function worker<R>(...entries: Array<Component<R> | WorkerOptions>) {
  const components = entries.filter((entry) => "_tag" in entry)
  const options = entries.find((entry): entry is WorkerOptions => !("_tag" in entry)) ?? {}

  return Layer.effect(Worker, install(components, options))
}

export const drain = (options?: DrainOptions) => Effect.flatMap(Worker, (worker) => worker.drain(options))
export const run = Effect.flatMap(Worker, (worker) => worker.run)
