import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { publicModules } from "../../../scripts/SourceExports.ts"
import type { PreparedJob } from "../../../src/JobContract.js"
import type { JobStoreService } from "../../../src/JobStore.js"

const root = resolve(process.env.OBS_CONSUMER_ROOT ?? ".")
const require = createRequire(resolve(root, "package.json"))
const load = (name: string) => import(pathToFileURL(require.resolve(name)).href)

// Keep the exporter, service keys, fixtures and worker on the selected consumer's Effect.
export const effect: typeof import("effect") = await load("effect")
export const http: typeof import("effect/http") = await load("effect/http")
export const otlp: typeof import("effect/observability") = await load("effect/observability")
export const sql: typeof import("effect/sql/SqlClient") = await load("effect/sql/SqlClient")
export const errors: typeof import("effect/sql/SqlError") = await load("effect/sql/SqlError")

const libraryRoot = process.env.OBS_PACKED ? resolve(root, "node_modules/effect-jobs") : root
const exports = publicModules(JSON.parse(readFileSync(resolve(libraryRoot, "package.json"), "utf8")))
const modules: Record<string, string> = {}
export const libraryProvenance = {
  root: libraryRoot,
  mode: process.env.OBS_PACKED ? "packed" : process.env.OBS_SOURCE ? "source" : "built",
  modules
}

interface Library {
  Job: typeof import("../../../src/Job.js")
  JobQueue: typeof import("../../../src/JobQueue.js")
  JobProducer: typeof import("../../../src/JobProducer.js")
  JobEnqueue: typeof import("../../../src/JobEnqueue.js")
  JobPolicy: typeof import("../../../src/JobPolicy.js")
  JobGroup: typeof import("../../../src/JobGroup.js")
  JobWorker: typeof import("../../../src/JobWorker.js")
  PostgreSqlNative: typeof import("../../../src/postgresql/PostgreSqlNative.js")
  JobStorage: typeof import("../../../src/JobStorage.js")
  JobApi: typeof import("../../../src/JobApi.js")
  JobPayloadCodec: typeof import("../../../src/JobPayloadCodec.js")
  JobId: typeof import("../../../src/JobId.js")
  JobContract: typeof import("../../../src/JobContract.js")
  JobStore: typeof import("../../../src/JobStore.js")
}

export const library = <K extends keyof Library>(name: K): Promise<Library[K]> => {
  const entry = exports.find((module) => module.subpath === `./${name}`)
  assert(entry, `Missing public import target for ${name}`)
  const path = resolve(libraryRoot, libraryProvenance.mode === "source" ? entry.source : entry.import)
  modules[name] = path

  return import(pathToFileURL(path).href)
}

export const [Job, Queue, Policy, Group, Worker, Storage, JobApi, Contract, Identity, Store] =
  await Promise.all([
    library("Job"),
    library("JobQueue"),
    library("JobPolicy"),
    library("JobGroup"),
    library("JobWorker"),
    library("JobStorage"),
    library("JobApi"),
    library("JobContract"),
    library("JobId"),
    library("JobStore")
  ])
const { Effect } = effect

// Exactly one synthetic claim. Both workloads use the real worker and handler.
export const singleJob = (id: string, prepared: PreparedJob) => {
  const jobId = Identity.JobId.make(id)
  let claimed = false
  let finalized = false

  const store: JobStoreService = {
    recoverExpired: () => Effect.succeed(0),
    claim: (request) =>
      Effect.sync(() => {
        if (claimed) {
          return Store.ClaimResult.Empty()
        }

        claimed = true

        const ownership = {
          jobId,
          leaseToken: request.leaseToken,
          leaseExpiresAt: 1725000060000,
          lifecycleVersion: 1
        }

        return Store.ClaimResult.Claimed({
          claim: {
            ownership,
            prepared,
            snapshot: {
              ...ownership,
              state: "Active",
              policy: prepared.policy,
              availableAt: 1725000000000,
              updatedAt: 1725000000010,
              finalizedAttempts: 0,
              stalledCount: 0,
              completedAt: null,
              lastFailureCode: null
            }
          }
        })
      }),
    finalize: (request) =>
      Effect.sync(() => {
        assert.equal(request.ownership.jobId, jobId)
        assert.equal(request.finalization._tag, "Complete")
        finalized = true

        return Store.FinalizationResult.Applied()
      }),
    release: () => Effect.succeed(Store.FinalizationResult.Applied()),
    reconcileClaim: () => Effect.succeed(Store.ClaimReconciliation.Unknown()),
    reconcileFinalization: () => Effect.succeed(Store.FinalizationReconciliation.Unknown())
  }

  return {
    store,
    get finalized() {
      return finalized
    }
  }
}
