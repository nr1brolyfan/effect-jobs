/** Experimental same-object parent–child flows. The application owns routing,
 * migrations and scheduling. Do not mix ordinary jobs with this layout. */
import { Data, Effect, Schema, type Duration } from "effect"
import type { ChildDefinitions, FlowDefinition, InstalledHandlers } from "../JobFlow.js"
import { PositiveMillis } from "../JobPolicy.js"
import { observe } from "../JobTelemetry.js"
import type { Options as WorkerOptions } from "../JobWorker.js"
import { flowDdl, rootTransaction } from "../internal/do-sqlite/Flow.js"
import {
  makeFlowCleanup,
  type CleanupLimits as FlowCleanupLimits
} from "../internal/do-sqlite/FlowCleanup.js"
import { checkFlowLayout, readyFlow } from "../internal/do-sqlite/FlowReadiness.js"
import { makeFlowProgress } from "../internal/do-sqlite/FlowProgress.js"
import { makeFlowWorker } from "../internal/do-sqlite/FlowWorker.js"
import {
  ddl as baseDdl,
  SqliteSqlFault,
  type Storage as WorkerStorage,
  type TransactionStorage
} from "../internal/do-sqlite/Storage.js"
import { SqliteTransactionUnavailable } from "../internal/do-sqlite/Transaction.js"
import { prepareRoot, type RootInput as FlowRootInput } from "../internal/flow/Root.js"
import { insertPreparing } from "../internal/JobTransaction.js"
import { durationMillis } from "../internal/policy/Retry.js"

export { SqliteFlowNotReady } from "../internal/do-sqlite/FlowReadiness.js"
export { SqliteStoreUnavailable } from "../internal/do-sqlite/Store.js"
export {
  SqliteTransactionClosed,
  SqliteTransactionUnavailable,
  SqliteWriteFailed
} from "../internal/do-sqlite/Transaction.js"

/** Capabilities of one native SQLite Durable Object's storage. @category models */
export type Storage = WorkerStorage & TransactionStorage
/** Positive reserve shared by enqueue, worker claims and acknowledgement. @category models */
export interface Options {
  readonly operationResponseBudget: Duration.Duration
}
/** Typed root request; reuse the producer tuple on a business retry. @category models */
export type RootInput<Payload> = FlowRootInput<Payload>
/** Limits root candidates and cascading membership deletes. @category models */
export type CleanupLimits = FlowCleanupLimits

/** Invalid flow runtime configuration. @category errors */
export class SqliteFlowConfigurationError extends Data.TaggedError(
  "SqliteFlowConfigurationError"
)<{
  readonly field: "operationResponseBudget"
}> {}

/** Apply once to a new isolated object in an application-owned migration. @category operations */
export const ddl = `${baseDdl}${flowDdl}`

type NativeBody = Parameters<ReturnType<typeof rootTransaction>>[2]
type NativeTx = Parameters<NativeBody>[0]
type Write = Parameters<NativeBody>[1]
const enqueueFor =
  <S extends Schema.Top, C extends ChildDefinitions>(
    flow: FlowDefinition<S, string, number, C>,
    tx: NativeTx
  ) =>
  (input: RootInput<S["Type"]>) =>
    insertPreparing(tx, prepareRoot(flow, input)).pipe(observe("enqueue", "provisional"))

/** Check the layout and compose an inert flow runtime. `withTransaction` opens
 * one native transaction and resolves only after the storage sync barrier.
 * Keep callback IO limited to synchronous application SQL through `write` and
 * local payload preparation. Callbacks and their capabilities cannot escape.
 * An unavailable acknowledgement is Unknown: reconcile with your receipt or
 * retry the same business tuple, not a new operation.
 * @category constructors
 */
export const make = (native: Storage, options: Options) =>
  Effect.gen(function* () {
    const budget = durationMillis(options.operationResponseBudget)
    if (!Schema.is(PositiveMillis)(budget)) {
      return yield* new SqliteFlowConfigurationError({ field: "operationResponseBudget" })
    }
    yield* readyFlow(native)
    const unavailable = () =>
      new SqliteTransactionUnavailable({ commitKnowledge: "Unknown" })
    const acknowledge = Effect.tryPromise({
      try: () => native.sync(),
      catch: unavailable
    })
    const withTransaction = <S extends Schema.Top, C extends ChildDefinitions, A, E, R>(
      flow: FlowDefinition<S, string, number, C>,
      body: (
        enqueue: ReturnType<typeof enqueueFor<S, C>>,
        write: Write
      ) => Effect.Effect<A, E, R>
    ) =>
      rootTransaction(flow.join)(native, budget, (tx, write) =>
        Effect.gen(function* () {
          yield* Effect.fromResult(checkFlowLayout(native.sql)).pipe(
            Effect.mapError((error) =>
              error instanceof SqliteSqlFault ? unavailable() : error
            )
          )
          return yield* body(enqueueFor(flow, tx), write)
        })
      ).pipe(Effect.tap(() => acknowledge))

    return Object.freeze({
      withTransaction,
      /** Read one root and its live child metadata without a lease or result decoding. */
      inspect: makeFlowProgress(native.sql),
      worker: (installed: InstalledHandlers, options: WorkerOptions) =>
        makeFlowWorker(native, budget, installed, options),
      ...makeFlowCleanup(native)
    })
  })
