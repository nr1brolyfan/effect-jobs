/** Optional Effect Workflow integration. The workflow engine owns replay and suspension. */
import { Cause, Effect, Exit, Metric, Option, Schema } from "effect"
import { Activity, DurableDeferred, Workflow, WorkflowEngine } from "effect/workflow"
import { access, type Client } from "./core/Client.js"
import { Invalid, StorageError, type SubmitError, type RunFailed } from "./core/Errors.js"
import * as Handle from "./core/Handle.js"
import type * as Job from "./core/Job.js"
import { transaction } from "./core/Jobs.js"
import * as Model from "./core/Model.js"
import * as Policy from "./core/Policy.js"
import { Store, type OperationError, type Notification, type Service } from "./core/Store.js"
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
const corrupt = () => new StorageError({ operation: "decode", outcome: "NotCommitted" })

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
  Effect.suspend(() => {
    let provisional: string | undefined

    const body = Effect.map(submit, (run) => {
      provisional = run.id

      return run.id
    })

    return transaction(body).pipe(
      Effect.catchTags({
        StorageError: Effect.fnUntraced(function* (error) {
          if (error.outcome === "Unknown" && provisional !== undefined) {
            const row = yield* Effect.option(
              storage.read({ name: job.name, version: job.version, id: provisional })
            )

            if (Option.isSome(row) && row.value.details.signal === token) {
              return row.value.id
            }
          }

          return yield* error
        })
      })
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
  if (!Schema.is(Policy.Name)(step)) {
    return yield* new Invalid({ field: "step" })
  }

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
        register(job, token, client.storage, Handle.submit(job, args[0], { ...args[1], key }, token))
      ),
      Effect.mapError(
        (error: SubmitError) =>
          new SubmissionFailed({
            step,
            reason: error._tag === "StorageError" ? error.outcome : error._tag
          })
      )
    )
  })

  let waiting = true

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
      waiting && Exit.isFailure(exit)
        ? client.storage
            .release(address, token, null)
            .pipe(Effect.catch(() => Metric.update(cancellations, 1).pipe(Telemetry.record)))
        : Effect.void
    )

    return address
  }).pipe(Effect.uninterruptible)

  yield* Effect.annotateCurrentSpan({
    "job.id": address.id,
    "job.name": job.name,
    "job.version": job.version
  })

  const consume = Effect.fnUntraced(function* (outcome: Model.Receipt) {
    waiting = false

    if (outcome.id !== address.id || Model.identity(outcome) !== Model.identity(job)) {
      return yield* corrupt()
    }

    yield* Effect.uninterruptible(client.storage.release(address, token, outcome))

    return yield* Handle.decode(job, outcome)
  })

  // Keep the journal read and consumption in one activity. A sibling can
  // otherwise suspend the workflow between reading a rejection and decoding it.
  const cached = yield* Workflow.wrapActivityResult(
    Effect.gen(function* () {
      const engine = yield* WorkflowEngine.WorkflowEngine
      const exit = yield* engine.deferredResult(deferred).pipe(Effect.withTracerEnabled(false))

      return Option.isSome(exit) ? Option.some(yield* consume(yield* exit.value)) : Option.none()
    }),
    () => false
  )

  if (Option.isSome(cached)) {
    return cached.value
  }

  // Register and re-read outside the activity: await must be free to suspend,
  // and a delivery between the two reads must still be observed.
  const outcome = yield* DurableDeferred.await(deferred).pipe(Effect.withTracerEnabled(false))

  return yield* Workflow.wrapActivityResult(consume(outcome), () => false)
}, Telemetry.observe("WorkflowJob.execute"))

const send = Effect.fnUntraced(function* (storage: Service, id: string, pending?: Notification) {
  const delivery = yield* storage.delivery(id)

  if (delivery === undefined) {
    // An overlapping dispatcher or the workflow itself has already released it.
    return false
  }

  const { notification, receipt: outcome } = delivery

  if (pending && (pending.token !== notification.token || pending.state !== notification.state)) {
    return yield* corrupt()
  }

  const parsed = yield* Schema.decodeEffect(DurableDeferred.TokenParsed.FromString)(notification.token).pipe(
    Effect.mapError(corrupt)
  )

  if (!parsed.deferredName.startsWith(prefix(outcome))) {
    return yield* corrupt()
  }

  yield* DurableDeferred.succeed(receipt(parsed.deferredName), {
    token: DurableDeferred.Token.make(notification.token),
    value: outcome
  }).pipe(Effect.withTracerEnabled(false))

  yield* storage.acknowledge(notification)
  yield* Metric.update(delivered, 1).pipe(Telemetry.record)

  return true
})

/** Explicit repair for a lost wake. Requires administration of this namespace and workflow engine. */
export const redeliver = Effect.fnUntraced(function* (id: string) {
  if (!Schema.is(Model.Id)(id)) {
    return yield* new Invalid({ field: "id" })
  }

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

  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    return yield* new Invalid({ field: "limit" })
  }

  if (options.after !== undefined && !Schema.is(Model.Id)(options.after)) {
    return yield* new Invalid({ field: "after" })
  }

  const storage = yield* Store
  const pending = yield* storage.notifications(limit + 1, options.after)
  let sent = 0
  let failed = 0

  for (const notification of pending.slice(0, limit)) {
    const success = yield* send(storage, notification.id, notification).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        () => {
          failed++

          return Effect.as(Metric.update(failures, 1).pipe(Telemetry.record), false)
        }
      )
    )

    if (success) {
      sent++
    }
  }

  return { delivered: sent, failed, next: pending.length > limit ? (pending[limit - 1]?.id ?? null) : null }
}, Telemetry.observe("WorkflowJob.dispatch"))
