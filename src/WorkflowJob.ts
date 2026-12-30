/** Optional Effect Workflow integration. The workflow engine owns replay and suspension. */
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Match from "effect/Match"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import * as Activity from "effect/workflow/Activity"
import * as DurableDeferred from "effect/workflow/DurableDeferred"
import * as Workflow from "effect/workflow/Workflow"
import * as WorkflowEngine from "effect/workflow/WorkflowEngine"
import { access, type Client } from "./core/Client.js"
import { Invalid, StorageError, type SubmitError, type RunFailed } from "./core/Errors.js"
import * as Handle from "./core/Handle.js"
import type * as Job from "./core/Job.js"
import { transaction } from "./core/Jobs.js"
import * as Model from "./core/Model.js"
import * as Policy from "./core/Policy.js"
import { Store, type OperationError, type Delivery, type Notification, type Service } from "./core/Store.js"
import * as Telemetry from "./core/Telemetry.js"
import type * as Time from "./core/Time.js"

/** A journal-safe submission failure. Do not retry an uncertain business operation. */
export class SubmissionFailed extends Schema.TaggedError<
  SubmissionFailed,
  { readonly brand: unique symbol }
>()("SubmissionFailed", {
  step: Policy.Name,
  reason: Schema.Literals(["Conflict", "Invalid", "TransactionRequired", "Unknown", "NotCommitted"])
}) {}

export type Options = Partial<Time.Schedule> & Omit<Job.SubmitOptions, "delay" | "at" | "key">
type Arguments<I> = [I] extends [void] ? [input?: I, options?: Options] : [input: I, options?: Options]
type Requirements<J extends Job.Contract> =
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance
  | Client
  | J["input"]["EncodingServices"]
  | J["success"]["DecodingServices"]
  | J["error"]["DecodingServices"]

const receipt = (name: string) => DurableDeferred.make(name, { success: Model.Receipt })
const prefix = (job: Model.Reference) => `jobs/v1/${Model.identity(job)}:`

const corrupt = () =>
  new StorageError({ operation: "decode", outcome: "NotCommitted", reason: "InvalidData" })

const cancellations = Metric.counter("effect_jobs_workflow_cancellation_failures_total", {
  incremental: true
})

const failures = Metric.counter("effect_jobs_workflow_delivery_failures_total", { incremental: true })
const delivered = Metric.counter("effect_jobs_workflow_delivered_total", { incremental: true })

// A response lost after COMMIT can leave the workflow without its activity
// result. Only adopt the exact provisional ID and token on a fresh transaction.
const register = <J extends Job.Contract>(
  job: J,
  token: string,
  storage: Service,
  submit: Effect.Effect<Handle.Of<J>, SubmitError, Client | J["input"]["EncodingServices"]>
) =>
  Effect.gen(function* () {
    const provisional = yield* Ref.make(Option.none<string>())

    const body = submit.pipe(
      Effect.map((run) => run.id),
      Effect.tap((id) => Ref.set(provisional, Option.some(id)))
    )

    return yield* transaction(body).pipe(
      Effect.catchTag(
        "StorageError",
        Effect.fnUntraced(function* (error) {
          const candidate = Option.filter(yield* Ref.get(provisional), () => error.outcome === "Unknown")

          return yield* Option.match(candidate, {
            onNone: () => Effect.fail(error),
            onSome: Effect.fnUntraced(function* (id: string) {
              const row = yield* Effect.option(storage.read({ name: job.name, version: job.version, id }))

              return yield* Option.match(
                Option.filter(row, (value) => value.details.signal === token),
                {
                  onNone: () => Effect.fail(error),
                  onSome: (value) => Effect.succeed(value.id)
                }
              )
            })
          })
        })
      )
    )
  })

/**
 * One stable step per logical operation. Only submission is an activity. The
 * deferred stores the complete encoded outcome, so replay needs no live job.
 */
export const execute = Effect.fnUntraced(function* <J extends Job.Contract>(
  step: string,
  job: J,
  ...args: Arguments<NoInfer<Job.Input<J>>>
): Effect.fn.Return<
  Job.Success<J>,
  Job.Error<J> | Invalid | SubmissionFailed | OperationError | RunFailed,
  Requirements<J>
> {
  yield* Effect.fail(new Invalid({ field: "step" })).pipe(
    Effect.when(Effect.succeed(!Schema.is(Policy.Name)(step)))
  )

  const client = yield* access(job)
  const name = `${prefix(job)}${step}`
  const deferred = receipt(name)
  const token = yield* DurableDeferred.token(deferred)

  const submission = Activity.make({
    name,
    success: Model.Id,
    error: SubmissionFailed,
    execute: Activity.idempotencyKey(name).pipe(
      Effect.flatMap((key) =>
        register(
          job,
          token,
          client.storage,
          Handle.submit(job, args[0], { ...args[1], key }, Option.some(token))
        )
      ),
      Effect.mapError(
        (error: SubmitError) =>
          new SubmissionFailed({
            step,
            reason: Match.value(error).pipe(
              Match.tag("StorageError", (e) => e.outcome),
              Match.orElse((e) => e._tag)
            )
          })
      )
    )
  })

  const waiting = yield* Ref.make(true)

  const address = yield* Effect.gen(function* () {
    // A cached failure can finish synchronously before Effect.all starts its
    // siblings. Let each start, then defer interruption until it owns a finalizer.
    yield* Effect.yieldNow

    // Activity.retry changes the journal slot, but this step still has one
    // submission key and one deferred. Replay the original slot even after cleanup.
    const id = yield* Effect.provideService(submission, Activity.CurrentAttempt, 1)
    const address = { id, name: job.name, version: job.version }

    // Each replay needs its own finalizer: superseded scopes close with success.
    yield* Workflow.addFinalizer((exit) =>
      Effect.gen(function* () {
        const cancel = (yield* Ref.get(waiting)) && Exit.isFailure(exit)

        yield* Boolean.match(cancel, {
          onTrue: () =>
            client.storage
              .release(address, token, null)
              .pipe(Effect.catch(() => Metric.update(cancellations, 1).pipe(Telemetry.record))),
          onFalse: () => Effect.void
        })
      })
    )

    return address
  }).pipe(Effect.uninterruptible)

  yield* Effect.annotateCurrentSpan({
    "job.id": address.id,
    "job.name": job.name,
    "job.version": job.version
  })

  const consume = Effect.fnUntraced(function* (outcome: Model.Receipt) {
    yield* Ref.set(waiting, false)

    yield* Effect.fail(corrupt()).pipe(
      Effect.when(
        Effect.succeed(outcome.id !== address.id || Model.identity(outcome) !== Model.identity(job))
      )
    )

    yield* Effect.uninterruptible(client.storage.release(address, token, outcome))

    return yield* Handle.decode(job, outcome)
  })

  // Keep the journal read and consumption in one activity. A sibling can
  // otherwise suspend the workflow between reading a rejection and decoding it.
  const cached = yield* Workflow.wrapActivityResult(
    Effect.gen(function* () {
      const engine = yield* WorkflowEngine.WorkflowEngine
      const exit = yield* engine.deferredResult(deferred).pipe(Effect.withTracerEnabled(false))

      return yield* Option.match(exit, {
        onNone: () => Effect.succeedNone,
        onSome: (result) => result.pipe(Effect.flatMap(consume), Effect.asSome)
      })
    }),
    () => false
  )

  return yield* Option.match(cached, {
    onSome: (value) => Effect.succeed(value),
    onNone: () =>
      Effect.gen(function* () {
        // Register and re-read outside the activity: await must be free to suspend,
        // and a delivery between the two reads must still be observed.
        const outcome = yield* DurableDeferred.await(deferred).pipe(Effect.withTracerEnabled(false))

        return yield* Workflow.wrapActivityResult(consume(outcome), () => false)
      })
  })
}, Telemetry.observe("WorkflowJob.execute"))

const deliver = Effect.fnUntraced(function* (storage: Service, delivery: Delivery, pending?: Notification) {
  const { notification, receipt: outcome } = delivery

  yield* Effect.fail(corrupt()).pipe(
    Effect.when(
      Effect.succeed(
        pending !== undefined &&
          (pending.token !== notification.token || pending.state !== notification.state)
      )
    )
  )

  const parsed = yield* Schema.decodeEffect(DurableDeferred.TokenParsed.FromString)(notification.token).pipe(
    Effect.mapError(corrupt)
  )

  yield* Effect.fail(corrupt()).pipe(
    Effect.when(Effect.succeed(!String.startsWith(parsed.deferredName, prefix(outcome))))
  )

  yield* DurableDeferred.succeed(receipt(parsed.deferredName), {
    token: DurableDeferred.Token.make(notification.token),
    value: outcome
  }).pipe(Effect.withTracerEnabled(false))

  yield* storage.acknowledge(notification)
  yield* Metric.update(delivered, 1).pipe(Telemetry.record)

  return true
})

const send = Effect.fnUntraced(function* (storage: Service, id: string, pending?: Notification) {
  const delivery = yield* storage.delivery(id)

  return yield* Option.match(Option.fromNullishOr(delivery), {
    // An overlapping dispatcher or the workflow itself has already released it.
    onNone: () => Effect.succeed(false),
    onSome: (value) => deliver(storage, value, pending)
  })
})

/** Explicit repair for a lost wake. Requires administration of this namespace and workflow engine. */
export const redeliver = Effect.fnUntraced(function* (id: string) {
  yield* Effect.fail(new Invalid({ field: "id" })).pipe(Effect.when(Effect.succeed(!Schema.is(Model.Id)(id))))

  return yield* send(yield* Store, id)
}, Telemetry.observe("WorkflowJob.redeliver"))

export interface DispatchOptions {
  readonly limit?: number
  readonly after?: string
}

/**
 * Deliver a bounded page outside of storage transactions. A failed send or
 * acknowledgement leaves its obligation in storage. Continue with `next`
 * and start the next sweep from the beginning, including after a restart.
 */
export const dispatch = Effect.fnUntraced(function* (options: DispatchOptions = {}) {
  const limit = options.limit ?? 50

  yield* Effect.fail(new Invalid({ field: "limit" })).pipe(
    Effect.when(Effect.succeed(!Number.isInteger(limit) || limit < 1 || limit > 500))
  )

  yield* Effect.fail(new Invalid({ field: "after" })).pipe(
    Effect.when(Effect.succeed(options.after !== undefined && !Schema.is(Model.Id)(options.after)))
  )

  const storage = yield* Store
  const pending = yield* storage.notifications(limit + 1, options.after)
  const page = Array.take(pending, limit)

  const counts = yield* Effect.reduce(
    page,
    () => ({ delivered: 0, failed: 0 }),
    (counts, notification) =>
      send(storage, notification.id, notification).pipe(
        Effect.map((success) =>
          Boolean.match(success, {
            onTrue: () => ({ ...counts, delivered: counts.delivered + 1 }),
            onFalse: () => counts
          })
        ),
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          () =>
            Metric.update(failures, 1).pipe(
              Telemetry.record,
              Effect.as({ ...counts, failed: counts.failed + 1 })
            )
        )
      )
  )

  const next = Array.last(page).pipe(
    Option.filter(() => pending.length > limit),
    Option.map((notification) => notification.id),
    Option.getOrNull
  )

  return { ...counts, next }
}, Telemetry.observe("WorkflowJob.dispatch"))
