import { makeHealth } from "./internal/Health.js"
/**
 * PostgreSQL storage and transaction bridge using application-owned connections.
 */
import { JobOperators, type JobOperatorsService } from "../JobOperators.js"
import { makeOperators } from "./internal/Operators.js"
import { PostgreSqlFailure, PostgreSqlInvalidHandle } from "./PostgreSqlTransaction.js"
import { Cause, type Duration, Context, DateTime, Effect, Layer, Schema } from "effect"
import { JobPersistenceError, JobEnqueue, type JobEnqueueService } from "../JobEnqueue.js"
import type { JobsTransaction } from "../JobTransaction.js"
import { PostgreSqlApplication, type PostgreSqlError } from "./PostgreSqlTransaction.js"
import {
  PostgreSqlConfigurationError,
  attemptHistoryTableName,
  relations,
  repeatableOccurrencesRelation,
  repeatableRelation,
  tables,
  type TableOptions,
  type Tables
} from "./PostgreSqlSchema.js"
import {
  JobStoreProtocolError,
  type JobCleanupService,
  type JobStoreService
} from "../JobStore.js"
import {
  insertPreparing,
  JobsTransactionTypeId,
  withJoinedTransaction
} from "../internal/JobTransaction.js"
import { insertOrCompare } from "./internal/Producer.js"
import { makeCleanup, makeStore } from "./internal/Store.js"
import { ready } from "./internal/Readiness.js"
import { durationMillis } from "../internal/policy/Retry.js"
import * as Storage from "../JobStorage.js"
import * as Schedule from "../JobSchedule.js"
import { makeSchedule } from "./internal/Schedule.js"
import type { Bindings, Input, JobProducer } from "../JobProducer.js"
import { PositiveMillis } from "../JobPolicy.js"
import {
  makeDue,
  makeInspect,
  makeRegister,
  makeTick,
  type Registration
} from "./internal/Repeatable.js"
import {
  captureSettings,
  makeAttemptHistory,
  makeHistoryWriter,
  readyHistory,
  type AttemptHistoryCapture,
  type AttemptHistoryService
} from "./internal/AttemptHistory.js"

export type {
  AttemptHistoryCapture,
  AttemptHistoryCursor,
  AttemptHistoryEntry,
  AttemptHistoryPage,
  AttemptHistoryRead,
  AttemptHistoryService
} from "./internal/AttemptHistory.js"
export {
  RepeatableRegistrationConflict,
  RepeatableTickConflict,
  type Registration as RepeatableRegistration
} from "./internal/Repeatable.js"

/** Options for the explicit PostgreSQL repeatable scheduler. @category models */
export interface RepeatableOptions extends TableOptions {
  readonly operationResponseBudget: Duration.Duration
}

/** Typed slot input for a schedule; identity and availability come from the schedule. @category models */
export type RepeatableInput<D extends Bindings, K extends keyof D & string> = {
  [S in K]: Omit<Input<D, S>, "operationId" | "availableAt">
}[K] & { readonly slot: K }

/** Construct a fixed-interval scheduler. Requires the separately applied repeatable
 * migration and a qualified PostgreSqlApplication. Does not start work or run DDL.
 * @category constructors
 */
export const makeRepeatable = (options: RepeatableOptions) =>
  Effect.gen(function* () {
    const adapter = yield* PostgreSqlApplication
    const mapping = yield* Effect.try({
      try: () => tables(options),
      catch: (error) => error as PostgreSqlConfigurationError
    })
    yield* Effect.try({
      try: () => [repeatableRelation(mapping), repeatableOccurrencesRelation(mapping)],
      catch: (error) => error as PostgreSqlConfigurationError
    })
    const operationResponseBudgetMillis = durationMillis(options.operationResponseBudget)
    if (!Schema.is(PositiveMillis)(operationResponseBudgetMillis)) {
      return yield* new PostgreSqlConfigurationError({ field: "operationResponseBudget" })
    }
    const settings = { mapping, adapter, operationResponseBudgetMillis }
    const register = makeRegister(settings)
    const due = makeDue(settings)
    const commit = makeTick(settings)
    return {
      /** Read the schedule and its latest retained occurrences by schedule key. */
      inspect: makeInspect(settings),
      /** Prepare once, then write or compare the immutable schedule definition. */
      register: <D extends Bindings, const K extends keyof D & string>(
        producer: JobProducer<string, D>,
        schedule: Registration,
        input: RepeatableInput<NoInfer<D>, K>
      ) =>
        Effect.gen(function* () {
          const prepared = yield* producer.prepare<K>({
            ...input,
            operationId: schedule.key
          } as Input<D, K> & { readonly slot: K })
          return yield* register(schedule, prepared)
        }),
      /** Select at most limit schedules. Each outcome belongs to a separate commit. */
      tick: (request: { readonly limit: number }) =>
        Effect.gen(function* () {
          const candidates = yield* due(request.limit)
          return yield* Effect.forEach(candidates, (candidate) =>
            commit(candidate).pipe(
              Effect.map((occurrence) =>
                occurrence === undefined
                  ? undefined
                  : {
                      jobId: occurrence.jobId,
                      scheduledFor: DateTime.makeUnsafe(occurrence.scheduledAt),
                      nextTickAt:
                        occurrence.nextTickAt === null
                          ? null
                          : DateTime.makeUnsafe(occurrence.nextTickAt)
                    }
              ),
              Effect.result,
              Effect.map((outcome) => ({ key: candidate.key, outcome }))
            )
          )
        })
    }
  })

const persistenceError = (error: PostgreSqlError): JobPersistenceError =>
  new JobPersistenceError({
    reason:
      error._tag === "PostgreSqlFailure"
        ? "storage-failure"
        : error.reason === "active-transaction"
          ? "active-transaction"
          : error.reason === "inactive-handle"
            ? "transaction-required"
            : "unqualified-storage",
    commitKnowledge:
      error._tag === "PostgreSqlFailure" ? error.commitKnowledge : "NotCommitted"
  })

/** Translate only native persistence Fail reasons; preserve all other Cause reasons. */
const neutralProducer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.fromReasons<Exclude<E, PostgreSqlError> | JobPersistenceError>(
          cause.reasons.map((reason) => {
            if (
              Cause.isFailReason(reason) &&
              (reason.error instanceof PostgreSqlFailure ||
                reason.error instanceof PostgreSqlInvalidHandle)
            ) {
              return Cause.makeFailReason(persistenceError(reason.error))
            }
            // The two native Fail variants were exhausted above. Defects/interruption
            // are retained by identity, and arbitrary application errors stay generic.
            return reason as Cause.Reason<Exclude<E, PostgreSqlError>>
          })
        )
      )
    )
  )

/** Ambient production inside a bridge is bound to its validated callback invocation. */
const transactionProducer = (
  tx: JobsTransaction<PostgreSqlError>
): JobEnqueueService => ({
  enqueue: (prepared) => insertPreparing(tx, prepared).pipe(neutralProducer),
  enqueueStandalone: () =>
    tx[JobsTransactionTypeId].assertActive.pipe(
      Effect.andThen(
        Effect.fail(
          new JobPersistenceError({
            reason: "active-transaction",
            commitKnowledge: "NotCommitted"
          })
        )
      )
    )
})

const neutralOperators = (
  operators: JobOperatorsService<PostgreSqlError>
): JobOperatorsService<JobPersistenceError> => ({
  retryNow: (expected) =>
    operators
      .retryNow(expected)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.failCause(
            Cause.map(cause, (error) =>
              error instanceof PostgreSqlFailure ||
              error instanceof PostgreSqlInvalidHandle
                ? persistenceError(error)
                : error
            )
          )
        )
      ),
  cancel: (expected) =>
    operators
      .cancel(expected)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.failCause(
            Cause.map(cause, (error) =>
              error instanceof PostgreSqlFailure ||
              error instanceof PostgreSqlInvalidHandle
                ? persistenceError(error)
                : error
            )
          )
        )
      ),
  redrive: (definition, request) =>
    operators
      .redrive(definition, request)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.failCause(
            Cause.map(cause, (error) =>
              error instanceof PostgreSqlFailure ||
              error instanceof PostgreSqlInvalidHandle
                ? persistenceError(error)
                : error
            )
          )
        )
      ),
  correctedRedrive: (definition, request) =>
    operators
      .correctedRedrive(definition, request)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.failCause(
            Cause.map(cause, (error) =>
              error instanceof PostgreSqlFailure ||
              error instanceof PostgreSqlInvalidHandle
                ? persistenceError(error)
                : error
            )
          )
        )
      )
})

/**
 * Storage mapping and its single positive operation response budget.
 *
 * @category models
 */
export interface Options extends TableOptions {
  /** Positive integer reserve used by claim admission and worker execution. */
  readonly operationResponseBudget: Duration.Duration
  /** Per-instance worker capture. Defaults to off. */
  readonly attemptHistory?: AttemptHistoryCapture
}
/**
 * Configured persistence and callback bridge. Readiness, workers and cleanup are
 * explicit; migrations and pool lifetime remain application-owned.
 *
 * @category models
 */
export interface Service {
  /** Portable execution service captured with this jobs's admission budget. */
  readonly storage: Storage.JobStorageService
  /** Shared execution reserve, resolved once with this storage configuration. */
  readonly operationResponseBudgetMillis: number
  /** Explicit bounded schema/index introspection; never creates or migrates storage. */
  readonly ready: Effect.Effect<void, PostgreSqlError>
  readonly tables: Tables
  /** Configured ambient/standalone producer service. */
  readonly producer: JobEnqueueService
  readonly operators: JobOperatorsService<PostgreSqlError>
  /** Durable worker port; owned operations require acknowledged commit and reject ambient transactions. */
  readonly store: JobStoreService<PostgreSqlError>
  /** Optional, separately selected. Never installed implicitly or run by imports. */
  readonly cleanup: JobCleanupService<PostgreSqlError>
  /** Explicit read and cleanup operations against the optional migrated relation. */
  readonly attemptHistory: AttemptHistoryService
  /** Opt-in read-only bounded health sample; app selects ONE reporter per queue/storage. */
  readonly health: ReturnType<typeof makeHealth>
  /** Read-only queue wake hints; this raw port retains native PostgreSQL errors. */
  readonly schedule: Schedule.Reader<PostgreSqlError>
  /** Joins the adapter-registered exact active source/connection and supplies an
   * invocation-bound JobEnqueue service. No BEGIN/savepoint,
   * independent commit or replay. Sequence enqueue inside this callback; its capability
   * closes on exit and success remains provisional until outer commit.
   *
   * @example
   * ```ts
   * import { Effect, Schema } from "effect"
   * import type { Service } from "effect-jobs/PostgreSqlJobs"
   * import * as Job from "effect-jobs/Job"
   * import * as Queue from "effect-jobs/JobQueue"
   * import * as Producer from "effect-jobs/JobProducer"
   *
   * const InvoicePayload = Schema.Struct({ invoiceId: Schema.String })
   * const setup = Effect.gen(function* () {
   *   const queue = yield* Queue.make("billing")
   *   const definition = yield* Job.make({ name: "invoice.generate", payload: InvoicePayload })
   *   return yield* Producer.make("invoice.issue").pipe(
   *     Producer.withSlot("generate", definition, { queue })
   *   )
   * })
   *
   * // Call inside the application's owning transaction with its registered handle.
   * const enqueueInside = (
   *   jobs: Service, handle: unknown, producer: Effect.Success<typeof setup>,
   *   operationId: string, payload: typeof InvoicePayload.Type
   * ) => jobs.joinTransaction(handle, (tx) => producer.enqueueInTransaction(tx, {
   *   slot: "generate", operationId, payload
   * }))
   * ```
   */
  readonly joinTransaction: <A, E, R>(
    handle: unknown,
    body: (tx: JobsTransaction<PostgreSqlError>) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | PostgreSqlError, Exclude<R, JobEnqueue>>
  /** Delegates join-or-establish to the application manager, then supplies the scoped
   * enqueue capability. Does not reconcile or replay unknown application commits. */
  readonly withTransaction: <A, E, R>(
    body: (tx: JobsTransaction<PostgreSqlError>) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | PostgreSqlError, Exclude<R, JobEnqueue | JobOperators>>
}
/**
 * Context service produced by make or layerNoDeps; construction starts no SQL.
 *
 * @category services
 */
export class PostgreSqlJobs extends Context.Service<PostgreSqlJobs, Service>()(
  "effect-jobs/PostgreSqlJobs"
) {}

/**
 * Captures PostgreSqlApplication and validates mapping/budget. Fails with
 * PostgreSqlConfigurationError; performs no borrowing, readiness SQL, DDL,
 * worker startup or pool shutdown. Invoke jobs.ready explicitly before use.
 *
 * @category constructors
 */
export const make = (options: Options) =>
  Effect.gen(function* () {
    const adapter = yield* PostgreSqlApplication
    const mapping = yield* Effect.try({
      try: () => tables(options),
      catch: (error) => error as PostgreSqlConfigurationError
    })
    const operationResponseBudget = options.operationResponseBudget
    const budget = durationMillis(operationResponseBudget)
    const { jobs, payloads } = relations(mapping)
    const capture = yield* captureSettings(options.attemptHistory)
    const historyRelation = Effect.try({
      try: () => `"${mapping.schema}"."${attemptHistoryTableName(mapping)}"`,
      catch: () => new PostgreSqlConfigurationError({ field: "attemptHistory" })
    })
    const history = capture.mode === "off" ? undefined : yield* historyRelation
    const joinTransaction: Service["joinTransaction"] = (handle, body) =>
      adapter.validate(handle).pipe(
        Effect.flatMap((query) =>
          withJoinedTransaction(
            (prepared) => insertOrCompare(query, jobs, payloads, prepared, budget),
            (tx) =>
              Effect.suspend(() => body(tx)).pipe(
                Effect.provideService(JobEnqueue, transactionProducer(tx))
              )
          )
        )
      )
    const producer: JobEnqueueService = {
      enqueue: (prepared) =>
        Effect.gen(function* () {
          if (adapter.ambient === undefined) {
            return yield* new JobPersistenceError({
              reason: "unqualified-storage",
              commitKnowledge: "NotCommitted"
            })
          }
          const query = yield* adapter.ambient.pipe(
            Effect.catchCause((cause) =>
              Effect.failCause(Cause.map(cause, persistenceError))
            )
          )
          const value = yield* prepared
          return yield* insertOrCompare(query, jobs, payloads, value, budget).pipe(
            neutralProducer
          )
        }),
      enqueueStandalone: (prepared) =>
        adapter
          .ownedTransaction((query) =>
            Effect.gen(function* () {
              const value = yield* prepared
              return yield* insertOrCompare(query, jobs, payloads, value, budget)
            })
          )
          .pipe(neutralProducer)
    }
    const store = makeStore(
      adapter,
      jobs,
      payloads,
      budget,
      history === undefined || capture.mode === "off"
        ? undefined
        : makeHistoryWriter(history, capture)
    )
    const storage = yield* Storage.make({
      store,
      operationResponseBudget
    }).pipe(
      Effect.mapError((error) => new PostgreSqlConfigurationError({ field: error.field }))
    )
    const operators = makeOperators(adapter, jobs, payloads, budget)
    const neutral = neutralOperators(operators)
    const readiness = ready(adapter, jobs, payloads)
    return PostgreSqlJobs.of({
      operationResponseBudgetMillis: budget,
      storage,
      operators,
      producer,
      ready:
        history === undefined
          ? readiness
          : readiness.pipe(Effect.andThen(readyHistory(adapter, jobs, history))),
      attemptHistory: makeAttemptHistory(
        adapter,
        historyRelation.pipe(
          Effect.mapError(() => new JobStoreProtocolError({ reason: "invalid-input" }))
        )
      ),
      tables: mapping,
      store,
      cleanup: makeCleanup(adapter, jobs),
      health: makeHealth(adapter, jobs),
      schedule: makeSchedule(adapter, jobs),
      joinTransaction,
      withTransaction: (body) =>
        adapter.withTransaction((handle) =>
          adapter.ambient === undefined
            ? joinTransaction(handle, (tx) =>
                body(tx).pipe(
                  Effect.provide(
                    Context.make(JobEnqueue, transactionProducer(tx)).pipe(
                      Context.add(JobOperators, neutral)
                    )
                  )
                )
              )
            : adapter.ambient.pipe(
                Effect.flatMap((query) =>
                  withJoinedTransaction(
                    (prepared) =>
                      insertOrCompare(query, jobs, payloads, prepared, budget),
                    (tx) =>
                      body(tx).pipe(
                        Effect.provide(
                          Context.make(JobEnqueue, transactionProducer(tx)).pipe(
                            Context.add(JobOperators, neutral)
                          )
                        )
                      )
                  )
                )
              )
        )
    })
  })
/**
 * Produces PostgreSqlJobs while requiring PostgreSqlApplication. Supply a qualified
 * application adapter separately; neither the driver nor a transaction engine is bundled.
 *
 * @category layers
 */
export const layerNoDeps = (options: Options) =>
  Layer.unwrap(
    make(options).pipe(
      Effect.map((jobs) =>
        Layer.mergeAll(
          Layer.succeed(PostgreSqlJobs, jobs),
          Layer.succeed(JobEnqueue, jobs.producer),
          Layer.succeed(JobOperators, neutralOperators(jobs.operators)),
          Layer.succeed(Storage.JobStorage, jobs.storage),
          Schedule.layer(jobs.schedule)
        )
      )
    )
  )
