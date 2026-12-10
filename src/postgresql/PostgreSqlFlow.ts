/** Experimental PostgreSQL runtime for parent–child flows. */
import { Effect, Schema } from "effect"
import type { Duration } from "effect"
import type { ChildDefinitions, FlowDefinition, InstalledHandlers } from "../JobFlow.js"
import { PositiveMillis } from "../JobPolicy.js"
import type { Options as WorkerOptions } from "../JobWorker.js"
import { observe } from "../JobTelemetry.js"
import { prepareRoot, type RootInput as FlowRootInput } from "../internal/flow/Root.js"
import { makeWorker } from "../internal/flow/Worker.js"
import { insertPreparing } from "../internal/JobTransaction.js"
import { durationMillis } from "../internal/policy/Retry.js"
import { PostgreSqlConfigurationError, tables } from "./PostgreSqlSchema.js"
import type { TableOptions, Tables } from "./PostgreSqlSchema.js"
import { PostgreSqlApplication } from "./PostgreSqlTransaction.js"
import * as FlowStorage from "./internal/Flow.js"
import { makeFlowCleanup } from "./internal/FlowCleanup.js"
import type { CleanupLimits as FlowCleanupLimits } from "./internal/FlowCleanup.js"
import * as FlowProducer from "./internal/FlowProducer.js"
import { makeFlowProgress } from "./internal/FlowProgress.js"
import { readyFlow } from "./internal/FlowReadiness.js"
import * as FlowSchema from "./internal/FlowSchema.js"
import { makeCleanup, makeStore } from "./internal/Store.js"

/** Mapping and shared positive time reserve used for PostgreSQL storage and worker calls.
 * @category models
 */
export interface Options extends TableOptions {
  readonly operationResponseBudget: Duration.Duration
}

/** Input to the enqueue callback. Reuse the producer tuple on a business retry.
 * @category models
 */
export type RootInput<Payload> = FlowRootInput<Payload>

/** Limits both the number of root candidates and cascading membership deletes.
 * @category models
 */
export type CleanupLimits = FlowCleanupLimits

/** DDL for the selected flow layout. Apply once after the ordinary jobs migration;
 * do not run ordinary writers and workers against the flow mapping.
 * @category operations
 */
export const migration = (mapping: Tables) => FlowSchema.migration(mapping)

const bindingFor = (flow: {
  readonly name: string
  readonly version: number
  readonly join: "allSettled" | "allSucceeded"
}) => ({ name: flow.name, version: flow.version, join: flow.join })

/** Compose a flow producer, bounded worker, live inspection and cleanup over one PostgreSQL mapping.
 * Performs read-only readiness checks; does not migrate, start workers, or own the pool.
 * `withTransaction` delegates to the configured adapter; `joinTransaction` requires an
 * exact active application handle. Their enqueue callback is valid only in that scope.
 * @category constructors
 */
export const make = (options: Options) =>
  Effect.gen(function* () {
    const adapter = yield* PostgreSqlApplication
    const mapping = yield* Effect.try({
      try: () => tables(options),
      catch: (error) => error as PostgreSqlConfigurationError
    })
    const budget = durationMillis(options.operationResponseBudget)
    if (!Schema.is(PositiveMillis)(budget)) {
      return yield* new PostgreSqlConfigurationError({ field: "operationResponseBudget" })
    }
    const relations = yield* Effect.try({
      try: () => FlowSchema.relations(mapping),
      catch: (error) => error as PostgreSqlConfigurationError
    })
    yield* readyFlow(adapter, mapping)
    const storage = FlowStorage.make(adapter, mapping, budget)
    const production = FlowProducer.make(adapter, mapping, budget)
    type Transaction = Parameters<Parameters<typeof production.withTransaction>[1]>[0]
    const inTransaction =
      <S extends Schema.Top, C extends ChildDefinitions>(
        flow: FlowDefinition<S, string, number, C>,
        tx: Transaction
      ) =>
      (input: RootInput<S["Type"]>) =>
        insertPreparing(tx, prepareRoot(flow, input)).pipe(
          observe("enqueue", "provisional")
        )
    type Enqueue<S extends Schema.Top, C extends ChildDefinitions> = ReturnType<
      typeof inTransaction<S, C>
    >
    const withTransaction = <S extends Schema.Top, C extends ChildDefinitions, A, E, R>(
      flow: FlowDefinition<S, string, number, C>,
      body: (enqueue: Enqueue<S, C>) => Effect.Effect<A, E, R>
    ) =>
      production.withTransaction(bindingFor(flow), (tx) => body(inTransaction(flow, tx)))
    const joinTransaction = <S extends Schema.Top, C extends ChildDefinitions, A, E, R>(
      handle: unknown,
      flow: FlowDefinition<S, string, number, C>,
      body: (enqueue: Enqueue<S, C>) => Effect.Effect<A, E, R>
    ) =>
      production.joinTransaction(handle, bindingFor(flow), (tx) =>
        body(inTransaction(flow, tx))
      )
    const worker = (installed: InstalledHandlers, options: WorkerOptions) =>
      makeWorker(
        (parent) => {
          const store = makeStore(
            adapter,
            relations.jobs,
            relations.payloads,
            budget,
            undefined,
            storage,
            parent
          )
          return {
            store,
            flow: {
              ...storage,
              finalizeResult: store.finalize,
              reconcileResult: store.reconcileFinalization
            }
          }
        },
        budget,
        installed,
        options
      )
    return Object.freeze({
      withTransaction,
      joinTransaction,
      worker,
      /** Read one root and its live child metadata without a lease or result decoding. */
      inspect: makeFlowProgress(adapter, relations),
      cleanup: makeCleanup(adapter, relations.jobs, relations).cleanup,
      cleanupFlows: makeFlowCleanup(adapter, mapping)
    })
  })
