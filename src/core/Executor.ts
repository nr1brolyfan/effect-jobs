import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as SynchronizedRef from "effect/SynchronizedRef"
import { Invalid } from "./Errors.ts"
import * as Job from "./Job.ts"
import * as Model from "./Model.ts"
import type * as Store from "./Store.ts"
import * as Telemetry from "./Telemetry.ts"

export interface Options {
  readonly id: string
  readonly lease: number
  readonly heartbeat: number
}

const halted = (state: Model.State) =>
  Match.value(state).pipe(
    Match.when("Expired", () => Model.Settlement.Expired()),
    Match.orElse(() => Model.Settlement.Stopped())
  )

const monitor = Effect.fnUntraced(function* (
  storage: Store.Service,
  claim: Model.Claim,
  options: Options,
  phase: SynchronizedRef.SynchronizedRef<Store.ClaimPhase>
) {
  const heartbeat = Effect.gen(function* () {
    yield* Effect.sleep(options.heartbeat)

    return yield* SynchronizedRef.modifyEffect(phase, (current) =>
      Effect.map(storage.renew(claim, options.lease, current), (state) => [state, current] as const)
    )
  })

  return halted(yield* Effect.repeat(heartbeat, { while: (state) => state === "Running" }))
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

  const checkCancellation = Effect.flatMap(storage.check(claim), (state) =>
    Boolean.match(state === "Running", {
      onTrue: () => Effect.void,
      onFalse: () => Effect.fail(new Job.Halted())
    })
  )

  const progress: Job.Current["Service"]["progress"] = (value) => storage.progress(claim, value)

  const current = Job.Current.of({
    id: claim.id,
    attempt: claim.attempt,
    metadata: claim.metadata,
    checkCancellation,
    progress
  })

  const failed = (failure: "InvalidData" | "Timeout") => Effect.succeed(Model.failureWithoutResult(failure))

  // Serialize the last freshness check with heartbeats. A queued renewal
  // must not apply preparation rules after the handler has started.
  const phase = yield* SynchronizedRef.make<Store.ClaimPhase>("preparing")

  const beforeInvoke = SynchronizedRef.modifyEffect(phase, (current) =>
    Effect.map(storage.check(claim, "preparing"), (state) =>
      Match.value(state).pipe(
        Match.when("Running", () => [state, "running"] as const),
        Match.orElse(() => [state, current] as const)
      )
    )
  )

  const invoke = handler.prepare(claim.input, claim.execution).pipe(
    Effect.matchEffect({
      onFailure: () => failed("InvalidData"),
      // Both the claim commit and input decoding can outlast the lease.
      onSuccess: (prepared) =>
        Effect.flatMap(beforeInvoke, (state) =>
          Boolean.match(state === "Running", {
            onTrue: () => prepared.invoke(claim),
            onFalse: () => Effect.succeed(halted(state))
          })
        )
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
      orElse: () => failed("Timeout")
    })
  )

  // An actual interruption of the handler fiber cannot be caught in that
  // fiber. Observe its exit from the race participant that owns its lifetime.
  const attempt = Effect.gen(function* () {
    const child = yield* Effect.forkChild(invoke, { startImmediately: true })
    const exit = yield* Fiber.await(child)

    return yield* Boolean.match(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause), {
      onTrue: () => Effect.undefined,
      onFalse: () => exit
    })
  })

  const settlement = yield* Effect.raceFirst(attempt, monitor(storage, claim, options, phase))

  return yield* Option.match(Option.fromNullishOr(settlement), {
    onNone: () => Effect.undefined,
    onSome: Effect.fnUntraced(function* (settlement) {
      const status = yield* storage.settle(claim, settlement).pipe(Telemetry.observe("Jobs.settle"))

      const retry = Match.value(settlement).pipe(
        Match.tag("Retry", ({ reason }) =>
          Option.getOrUndefined(
            Option.filter(Option.some(reason), () => status.retries === claim.retryAttempt)
          )
        ),
        Match.orElse(() => undefined)
      )

      yield* Telemetry.settled(status, retry)

      yield* Effect.annotateCurrentSpan({
        "job.state": status._tag,
        ...Option.match(Option.fromNullishOr(status.parentId), {
          onNone: () => ({}),
          onSome: (id) => ({ "job.parent": id })
        }),
        ...Option.match(Option.fromNullishOr(status.failure), {
          onNone: () => ({}),
          onSome: (failure) => ({ "job.failure": failure })
        }),
        ...Option.match(Option.fromNullishOr(retry), {
          onNone: () => ({}),
          onSome: (reason) => ({ "job.retry": reason, "job.retry_at": status.availableAt })
        }),
        ...Match.value(settlement).pipe(
          Match.tag("Children", ({ plan }) => ({ "job.children": plan.inputs.length })),
          Match.orElse(() => ({}))
        )
      })

      return status
    })
  })
})

export const run = Effect.fnUntraced(function* <R>(
  storage: Store.Service,
  options: Options,
  handler: Job.Compiled<R>,
  ticket: Store.Ticket,
  onClaim: () => void
) {
  const retry = ticket.row.details.execution?.settings.retry

  yield* Effect.when(
    Effect.fail(new Invalid({ field: "worker.retryVersion" })),
    Effect.succeed(retry?.custom === true && !Equal.equals(retry, handler.settings.retry))
  )

  const claim = yield* storage.claim({ ticket, worker: options.id, lease: options.lease }).pipe(
    Effect.tap((value) =>
      Effect.annotateCurrentSpan(
        Option.match(Option.fromNullishOr(value), {
          onSome: (claim) => ({ "job.id": claim.id, "job.attempt": claim.attempt }),
          onNone: () => ({ "job.skipped": true })
        })
      )
    ),
    Telemetry.observe("Jobs.claim")
  )

  return yield* Option.match(Option.fromNullishOr(claim), {
    onNone: () => Effect.undefined,
    onSome: Effect.fnUntraced(function* (claim) {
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
  })
})

/** Only completed decoding can authorize a routing write, including InvalidData. */
export const decode = <R>(handler: Job.Compiled<R>, ticket: Store.Ticket) =>
  // oxlint-disable-next-line effect-jobs/no-domain-null -- Unrouted tickets have no saved execution in the compiled handler protocol.
  handler.prepare(ticket.input, null).pipe(
    Effect.scoped,
    Telemetry.invoke,
    Effect.matchCauseEffect({
      onFailure: (cause) =>
        Boolean.match(Cause.hasInterrupts(cause), {
          onTrue: () => Effect.interrupt,
          onFalse: () => Effect.succeedNone
        }),
      onSuccess: (prepared) => Effect.succeedSome(prepared.execution)
    }),
    Effect.map(Option.getOrNull),
    Telemetry.observe("Jobs.route")
  )
