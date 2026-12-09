import { Effect, Schema } from "effect"
import { PositiveMillis } from "../../JobPolicy.js"
import {
  JobWorkerConfigurationError,
  WorkerCapability
} from "../../internal/worker/Capability.js"
import { resolveQueues } from "../../internal/worker/GroupWorker.js"
import {
  addressKey,
  type FlowHandler,
  type JobHandler
} from "../../internal/worker/Handler.js"
import { makeWithHandlers } from "../../internal/worker/Runtime.js"
import type { ApplicationAdapter, TransactionQuery } from "../PostgreSqlTransaction.js"
import { tables, type Tables } from "../PostgreSqlSchema.js"
import * as Flow from "./Flow.js"
import { relations } from "./FlowSchema.js"
import { readyMixed, type MixedRoles } from "./MixedReadiness.js"
import {
  claimedRoute,
  makeMixedRouting,
  routeKey,
  type MixedRoute
} from "./MixedRouting.js"
import { makeMixedStore } from "./Store.js"

interface Options {
  readonly queues: Parameters<typeof resolveQueues>[0]["queues"]
  readonly mapping: Tables
  readonly operationResponseBudgetMillis: number
  readonly roles: MixedRoles
  readonly entries: ReadonlyArray<{
    readonly route: MixedRoute
    readonly handler: JobHandler | FlowHandler
  }>
}

/** Private startup entry point. The application owns migrations, grants and worker lifetime. */
export const make = (
  adapter: ApplicationAdapter & {
    readonly readClaimObservation?: TransactionQuery["query"]
  },
  options: Options
) =>
  Effect.gen(function* () {
    const budget = options.operationResponseBudgetMillis
    if (!Schema.is(PositiveMillis)(budget)) {
      return yield* new JobWorkerConfigurationError({
        field: "operationResponseBudgetMillis"
      })
    }
    const queues = yield* resolveQueues(options)
    const mapping = tables(options.mapping)
    const mapped = relations(mapping)
    const handlers = new Map<string, JobHandler | FlowHandler>()
    const addresses = new Map<string, JobHandler | FlowHandler>()
    for (const { route, handler } of options.entries) {
      const address = addressKey(route.catalog)
      if (
        address !== addressKey(handler.catalog) ||
        (route._tag === "Root") !== "fanOut" in handler
      ) {
        return yield* new JobWorkerConfigurationError({ field: "catalog" })
      }
      handlers.set(routeKey(route), handler)
      addresses.set(address, handler)
    }
    const routing = yield* Effect.try({
      try: () =>
        makeMixedRouting(
          mapped,
          options.entries.map((entry) => entry.route)
        ),
      catch: () => new JobWorkerConfigurationError({ field: "catalog" })
    })
    yield* readyMixed(adapter, mapping, options.roles)
    const flow = Flow.make(adapter, mapping, budget, "mixed")
    const store = makeMixedStore(
      adapter,
      mapped.jobs,
      mapped.payloads,
      budget,
      flow,
      routing
    )
    const worker = yield* makeWithHandlers(
      store,
      {
        catalog: [...addresses.values()],
        operationResponseBudgetMillis: budget,
        claimOwnsResponseBudget: true
      },
      {
        immutable: true,
        find: (catalog) => addresses.get(addressKey(catalog)),
        findClaim: (catalog, claim) => {
          const route = claimedRoute(claim)
          return route !== undefined && addressKey(route.catalog) === addressKey(catalog)
            ? handlers.get(routeKey(route))
            : undefined
        }
      },
      {
        ...flow,
        finalizeResult: store.finalize,
        reconcileResult: store.reconcileFinalization
      }
    )
    const runtime = worker[WorkerCapability]
    for (const entry of queues) {
      yield* runtime.ready(entry.queue.name)
      yield* runtime.permits({ queue: entry.queue, localConcurrency: entry.concurrency })
    }
    return worker
  })
