/** Compose the same bounded flow worker over a backend's integrated ports. */
import { Effect } from "effect"
import type { InstalledHandlers } from "../../JobFlow.js"
import type { JobAddress } from "../../JobIdentity.js"
import type { JobQueue } from "../../JobQueue.js"
import type { JobStoreService } from "../../JobStore.js"
import {
  JobWorker,
  JobWorkerConfigurationError,
  type DrainLimits,
  type Options
} from "../../JobWorker.js"
import { WorkerCapability } from "../worker/Capability.js"
import { drain, resolveQueues } from "../worker/GroupWorker.js"
import { addressKey, type FlowRuntime } from "../worker/Handler.js"
import { makeWithHandlers } from "../worker/Runtime.js"
import { installedHandlers } from "./Handlers.js"

export const makeWorker = <E, R, F>(
  makePorts: (parent: JobAddress) => {
    readonly store: JobStoreService<E, R>
    readonly flow: FlowRuntime<F>
  },
  budget: number,
  installed: InstalledHandlers,
  options: Options
) =>
  Effect.gen(function* () {
    const installation = installedHandlers(installed)
    if (installation === undefined) {
      return yield* new JobWorkerConfigurationError({ field: "catalog" })
    }
    const { parent, handlers } = installation
    const queues = yield* resolveQueues(options)
    const installedQueues = new Set(handlers.map((entry) => entry.catalog.queue))
    if (queues.some((entry) => !installedQueues.has(entry.queue.name))) {
      return yield* new JobWorkerConfigurationError({ field: "queues" })
    }
    const { store, flow } = makePorts(parent)
    const byAddress = new Map(handlers.map((entry) => [addressKey(entry.catalog), entry]))
    const runtime = yield* makeWithHandlers(
      store,
      { catalog: handlers, operationResponseBudgetMillis: budget },
      { immutable: true, find: (catalog) => byAddress.get(addressKey(catalog)) },
      flow
    )
    for (const entry of queues) {
      yield* runtime[WorkerCapability].permits({
        queue: entry.queue,
        localConcurrency: entry.concurrency
      })
    }
    return Object.freeze({
      drain: (queue: JobQueue, limits?: DrainLimits) =>
        drain(queue, limits).pipe(Effect.provideService(JobWorker, runtime))
    })
  })
