/** Compose the same bounded flow worker over a backend's integrated ports. */
import { Effect } from "effect"
import type { InstalledHandlers } from "../../JobFlow.js"
import type { JobAddress } from "../../JobIdentity.js"
import * as Queue from "../../JobQueue.js"
import type { JobQueue } from "../../JobQueue.js"
import type { JobStoreService } from "../../JobStore.js"
import {
  JobWorker,
  JobWorkerConfigurationError,
  type DrainLimits
} from "../../JobWorker.js"
import { WorkerCapability } from "../worker/Capability.js"
import { drain } from "../worker/GroupWorker.js"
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
  concurrency = 1
) =>
  Effect.gen(function* () {
    const installation = installedHandlers(installed)
    if (
      installation === undefined ||
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > 64
    ) {
      return yield* new JobWorkerConfigurationError({
        field: installation === undefined ? "catalog" : "queues"
      })
    }
    const { parent, handlers } = installation
    const { store, flow } = makePorts(parent)
    const byAddress = new Map(handlers.map((entry) => [addressKey(entry.catalog), entry]))
    const runtime = yield* makeWithHandlers(
      store,
      { catalog: handlers, operationResponseBudgetMillis: budget },
      { immutable: true, find: (catalog) => byAddress.get(addressKey(catalog)) },
      flow
    )
    const queues = new Set(handlers.map((entry) => entry.catalog.queue))
    for (const name of queues) {
      const queue = yield* Queue.make(name)
      yield* runtime[WorkerCapability].permits({ queue, localConcurrency: concurrency })
    }
    return Object.freeze({
      drain: (queue: JobQueue, limits?: DrainLimits) =>
        drain(queue, limits).pipe(Effect.provideService(JobWorker, runtime))
    })
  })
