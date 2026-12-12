/** Explicit opt-in to a fresh PostgreSQL layout for standalone jobs and flows. */
import { Effect, Schema, type Duration } from "effect"
import type { Groups, JobApi } from "../JobApi.js"
import type { ChildDefinitions, FlowDefinition, InstalledHandlers } from "../JobFlow.js"
import { PositiveMillis } from "../JobPolicy.js"
import type { JobQueue } from "../JobQueue.js"
import { observe } from "../JobTelemetry.js"
import {
  JobWorker,
  JobWorkerConfigurationError,
  type DrainLimits,
  type JobWorkerService,
  type Options as WorkerOptions
} from "../JobWorker.js"
import { installedHandlers } from "../internal/flow/Handlers.js"
import { prepareRoot, type RootInput } from "../internal/flow/Root.js"
import { insertPreparing } from "../internal/JobTransaction.js"
import { durationMillis } from "../internal/policy/Retry.js"
import {
  bindGroupHandlers,
  drain,
  resolveGroupHandlers,
  resolveQueues
} from "../internal/worker/GroupWorker.js"
import type { FlowHandler, JobHandler } from "../internal/worker/Handler.js"
import { PostgreSqlConfigurationError, tables } from "./PostgreSqlSchema.js"
import type { TableOptions, Tables } from "./PostgreSqlSchema.js"
import { makeFlowCleanup } from "./internal/FlowCleanup.js"
import * as FlowProducer from "./internal/FlowProducer.js"
import { makeFlowProgress } from "./internal/FlowProgress.js"
import { relations } from "./internal/FlowSchema.js"
import * as MixedNative from "./internal/MixedNative.js"
import { readyMixed, type MixedRoles } from "./internal/MixedReadiness.js"
import type { MixedRoute } from "./internal/MixedRouting.js"
import * as MixedSchema from "./internal/MixedSchema.js"
import * as MixedWorker from "./internal/MixedWorker.js"
import { makeCleanup } from "./internal/Store.js"

export { MixedReadinessError } from "./internal/MixedReadiness.js"

/** Application-owned PostgreSQL client, explicit response budget and runtime login.
 * The role must have access to the fresh mixed mapping. Supply legacy logins to
 * verify they have no access to that mapping.
 * @category models
 */
export interface Options extends TableOptions, MixedNative.Options, MixedRoles {
  readonly operationResponseBudget: Duration.Duration
}

/** Optional ordinary catalog and versioned flow installations. A worker
 * needs at least one route and a supported handler on each configured queue.
 * @category models
 */
export interface Handlers<A extends JobApi<string, Groups> = JobApi<string, {}>> {
  readonly jobs?: A
  readonly flows?: ReadonlyArray<InstalledHandlers>
}

/** Complete DDL for a fresh mixed mapping in an application-created schema.
 * Apply using the migration owner and grant the dedicated runtime login separately.
 * @category operations
 */
export const migration = (mapping: Tables) => MixedSchema.migration(mapping)

/** Validate an isolated PostgreSQL mapping with a qualified native PgClient, and
 * compose scoped producers, worker setup and inspection. The application owns the
 * connection pool, migrations and worker lifetime. No polling starts here.
 * @category constructors
 */
export const make = (options: Options) =>
  Effect.gen(function* () {
    const budget = durationMillis(options.operationResponseBudget)
    if (!Schema.is(PositiveMillis)(budget)) {
      return yield* new PostgreSqlConfigurationError({ field: "operationResponseBudget" })
    }
    const mapping = yield* Effect.try({
      try: () => tables(options),
      catch: (error) => error as PostgreSqlConfigurationError
    })
    const mapped = yield* Effect.try({
      try: () => relations(mapping),
      catch: (error) => error as PostgreSqlConfigurationError
    })
    const adapter = yield* Effect.try({
      try: () => MixedNative.make(options),
      catch: (error) => error as PostgreSqlConfigurationError
    })
    const roles: MixedRoles = {
      runtimeRole: options.runtimeRole,
      legacyRoles: [...(options.legacyRoles ?? [])]
    }
    yield* readyMixed(adapter, mapping, roles)
    const production = FlowProducer.make(adapter, mapping, budget, "mixed")
    type Transaction = Parameters<Parameters<typeof production.withTransaction>[1]>[0]
    const withTransaction = <A, E, R>(
      body: (transaction: Transaction) => Effect.Effect<A, E, R>
    ) => production.withTransaction(undefined, body)
    const enqueueRoot =
      <S extends Schema.Top, C extends ChildDefinitions>(
        flow: FlowDefinition<S, string, number, C>,
        transaction: Transaction
      ) =>
      (input: RootInput<S["Type"]>) =>
        insertPreparing(transaction, prepareRoot(flow, input)).pipe(
          observe("enqueue", "provisional")
        )
    type EnqueueRoot<S extends Schema.Top, C extends ChildDefinitions> = ReturnType<
      typeof enqueueRoot<S, C>
    >
    const withFlowTransaction = <
      S extends Schema.Top,
      C extends ChildDefinitions,
      A,
      E,
      R
    >(
      flow: FlowDefinition<S, string, number, C>,
      body: (enqueue: EnqueueRoot<S, C>) => Effect.Effect<A, E, R>
    ) =>
      production.withTransaction(
        { name: flow.name, version: flow.version, join: flow.join },
        (tx) => body(enqueueRoot(flow, tx))
      )
    const worker = <A extends JobApi<string, Groups> = JobApi<string, {}>>(
      installed: Handlers<A>,
      workerOptions: WorkerOptions
    ) =>
      Effect.gen(function* () {
        const queues = yield* resolveQueues(workerOptions)
        const groups =
          installed.jobs === undefined ? [] : yield* resolveGroupHandlers(installed.jobs)
        const entries: Array<{
          readonly route: MixedRoute
          readonly handler: JobHandler | FlowHandler
        }> = bindGroupHandlers(groups, queues).map((handler) => ({
          route: { _tag: "Standalone", catalog: handler.catalog },
          handler
        }))
        for (const flow of installed.flows ?? []) {
          const installation = installedHandlers(flow)
          if (installation === undefined) {
            return yield* new JobWorkerConfigurationError({ field: "catalog" })
          }
          const { parent, root, children } = installation
          entries.push({ route: { _tag: "Root", catalog: parent }, handler: root })
          for (const { alias, handler } of children) {
            entries.push({
              route: { _tag: "Child", catalog: handler.catalog, parent, alias },
              handler
            })
          }
        }
        const runtime = yield* MixedWorker.make(adapter, {
          queues,
          mapping,
          roles,
          operationResponseBudgetMillis: budget,
          entries
        })
        const run = (queue: JobQueue, limits?: DrainLimits) =>
          drain(queue, limits).pipe(Effect.provideService(JobWorker, runtime))
        const worker: JobWorkerService & { readonly drain: typeof run } = {
          ...runtime,
          drain: run
        }
        return Object.freeze(worker)
      })
    return Object.freeze({
      withTransaction,
      withFlowTransaction,
      worker,
      inspect: makeFlowProgress(adapter, mapped),
      cleanup: makeCleanup(adapter, mapped.jobs, mapped).cleanup,
      cleanupFlows: makeFlowCleanup(adapter, mapping)
    })
  })
