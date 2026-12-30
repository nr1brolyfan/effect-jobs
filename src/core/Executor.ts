import { Cause, Effect, Equal, Exit, Fiber, Metric } from "effect"
import { Invalid } from "./Errors.js"
import * as Job from "./Job.js"
import * as Model from "./Model.js"
import type * as Store from "./Store.js"
import * as Telemetry from "./Telemetry.js"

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

const execute = Effect.fnUntraced(function* <R>(
  storage: Store.Service,
  claim: Model.Claim,
  options: Options,
  handler: Job.Compiled<R>
) {
  yield* Effect.annotateCurrentSpan({
    "job.id": claim.id,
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
    Effect.matchEffect({
      onFailure: () => invalid,
      // Both the claim commit and input decoding can outlast the lease.
      onSuccess: (prepared) =>
        Effect.flatMap(storage.check(claim), (state) => {
          if (state !== "Running") {
            return Effect.succeed(halted(state))
          }

          return prepared.invoke(claim)
        })
    }),
    Effect.provideService(Job.Current, current),
    Effect.scoped,
    // Raw Scope finalizers run in the context that closes the scope.
    Telemetry.invoke,
    Effect.catchCauseIf(
      (cause) => Cause.hasDies(cause) && !Cause.hasInterrupts(cause),
      () => Effect.succeed(Model.Settlement.Defect())
    ),
    Effect.timeoutOrElse({
      duration: claim.execution.settings.timeout,
      orElse: () => Effect.succeed(Model.Settlement.Failure({ failure: "Timeout", result: null }))
    })
  )

  // An actual interruption of the handler fiber cannot be caught in that
  // fiber. Observe its exit from the race participant that owns its lifetime.
  const attempt = Effect.gen(function* () {
    const child = yield* Effect.forkChild(invoke, { startImmediately: true })
    const exit = yield* Fiber.await(child)

    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
      return undefined
    }

    return yield* exit
  })

  const settlement = yield* Effect.raceFirst(attempt, monitor(storage, claim, options))

  if (settlement === undefined) {
    return undefined
  }

  const status = yield* storage.settle(claim, settlement).pipe(Telemetry.observe("Jobs.settle"))

  const retry =
    settlement._tag === "Retry" && status.retries === claim.retryAttempt ? settlement.reason : undefined

  yield* Telemetry.settled(status, retry)

  yield* Effect.annotateCurrentSpan({
    "job.state": status._tag,
    ...(status.parentId === null ? {} : { "job.parent": status.parentId }),
    ...(status.failure === null ? {} : { "job.failure": status.failure }),
    ...(retry ? { "job.retry": retry, "job.retry_at": status.availableAt } : {}),
    ...(settlement._tag === "Children" ? { "job.children": settlement.plan.inputs.length } : {})
  })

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

  const claim = yield* storage.claim({ ticket, worker: options.id, lease: options.lease }).pipe(
    Effect.tap((value) =>
      Effect.annotateCurrentSpan(
        value ? { "job.id": value.id, "job.attempt": value.attempt } : { "job.skipped": true }
      )
    ),
    Telemetry.observe("Jobs.claim")
  )

  if (!claim) {
    return undefined
  }

  onClaim()
  yield* Metric.update(Telemetry.claims, 1).pipe(Telemetry.record)
  yield* Telemetry.admitted(ticket.row.availableAt, claim.lastAttemptAt)

  return yield* execute(storage, claim, options, handler).pipe(
    Telemetry.trackExecution,
    Telemetry.observe("Jobs.execute"),
    Effect.catchTags({
      LeaseLost: () => Effect.as(Metric.update(Telemetry.lost, 1).pipe(Telemetry.record), "Lost" as const)
    })
  )
})

/** Only completed decoding can authorize a routing write, including InvalidData. */
export const decode = <R>(handler: Job.Compiled<R>, ticket: Store.Ticket) =>
  handler.prepare(ticket.input, null).pipe(
    Effect.scoped,
    Telemetry.invoke,
    Effect.matchCauseEffect({
      onFailure: (cause) => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null)),
      onSuccess: (prepared) => Effect.succeed(prepared.execution)
    }),
    Telemetry.observe("Jobs.route")
  )
