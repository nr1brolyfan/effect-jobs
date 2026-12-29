import { Cause, Clock, Duration, Effect, Equal, Metric } from "effect"
import { Invalid } from "./Errors.js"
import * as Job from "./Job.js"
import * as Model from "./Model.js"
import type * as Store from "./Store.js"

const claims = Metric.counter("jobs.claims")
const duration = Metric.timer("jobs.duration")
const latency = Metric.timer("jobs.queue.latency")
const outcomes = Metric.counter("jobs.settlements")
const lost = Metric.counter("jobs.lease.lost")

export interface Options {
  readonly id: string
  readonly lease: number
  readonly heartbeat: number
}

const halted = (state: Model.State) =>
  state === "Expired" ? Model.Settlement.Expired() : Model.Settlement.Stopped()

const monitor = Effect.fnUntraced(function* (storage: Store.Service, claim: Model.Claim, options: Options) {
  while (true) {
    yield* Effect.sleep(options.heartbeat)
    const state = yield* storage.renew(claim, options.lease)

    if (state !== "Running") {
      return halted(state)
    }
  }
})

const execute = Effect.fn("Jobs.execute")(function* <R>(
  storage: Store.Service,
  claim: Model.Claim,
  options: Options,
  handler: Job.Compiled<R>
) {
  yield* Effect.annotateCurrentSpan({
    "job.name": claim.name,
    "job.version": claim.version,
    "job.attempt": claim.attempt,
    "job.queue": claim.execution.settings.queue
  })

  const current = Job.Current.of({
    id: claim.id,
    attempt: claim.attempt,
    metadata: claim.metadata,
    checkCancellation: Effect.flatMap(storage.check(claim), (state) =>
      state === "Running" ? Effect.void : Effect.fail(new Job.Halted())
    ),
    progress: (value) => storage.progress(claim, value)
  })

  const invalid = Effect.succeed(Model.Settlement.Failure({ failure: "InvalidData", result: null }))

  const invoke = handler.prepare(claim.input, claim.execution).pipe(
    Effect.matchEffect({ onFailure: () => invalid, onSuccess: (prepared) => prepared.invoke(claim) }),
    Effect.provideService(Job.Current, current),
    Effect.catchCauseIf(
      (cause) => Cause.hasDies(cause) && !Cause.hasInterrupts(cause),
      () => Effect.succeed(Model.Settlement.Defect())
    ),
    Effect.timeoutOrElse({
      duration: claim.execution.settings.timeout,
      orElse: () => Effect.succeed(Model.Settlement.Failure({ failure: "Timeout", result: null }))
    })
  )

  const started = yield* Clock.currentTimeMillis
  const settlement = yield* Effect.raceFirst(invoke, monitor(storage, claim, options))
  const status = yield* storage.settle(claim, settlement)
  yield* Metric.update(duration, Duration.millis(Math.max(0, (yield* Clock.currentTimeMillis) - started)))
  yield* Metric.update(Metric.withAttributes(outcomes, { state: status._tag }), 1)

  return status
})

export const run = Effect.fnUntraced(function* <R>(
  storage: Store.Service,
  options: Options,
  handler: Job.Compiled<R>,
  ticket: Store.Ticket,
  onClaim: () => void
) {
  const retry = ticket.row.details.execution?.settings.retry

  if (retry?.custom && !Equal.equals(retry, handler.settings.retry)) {
    return yield* new Invalid({ field: "worker.retryVersion" })
  }

  const claim = yield* storage
    .claim({ ticket, worker: options.id, lease: options.lease })
    .pipe(Effect.withSpan("Jobs.claim"))

  if (!claim) {
    return undefined
  }

  onClaim()
  yield* Metric.update(claims, 1)
  yield* Metric.update(latency, Duration.millis(Math.max(0, claim.lastAttemptAt - ticket.row.availableAt)))

  return yield* execute(storage, claim, options, handler).pipe(
    Effect.catchTags({ LeaseLost: () => Effect.as(Metric.update(lost, 1), "Lost" as const) })
  )
})

/** Decode outside the transaction. Invalid input is terminal and cannot block the head of the queue. */
export const route = Effect.fnUntraced(function* <R>(
  storage: Store.Service,
  handlers: ReadonlyMap<string, Job.Compiled<R>>,
  ticket: Store.Ticket
) {
  const handler = handlers.get(Model.identity(ticket.row))

  if (handler) {
    const policy = yield* handler.prepare(ticket.input, null).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null)),
        onSuccess: (prepared) => Effect.succeed(prepared.execution)
      })
    )

    yield* storage.route(ticket, policy)
  }
})
