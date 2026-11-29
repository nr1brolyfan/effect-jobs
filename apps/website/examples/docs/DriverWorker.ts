import { Effect, Layer, Schema } from "effect"
import * as Job from "effect-jobs/Job"
import * as JobApi from "effect-jobs/JobApi"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
import * as JobGroup from "effect-jobs/JobGroup"
import * as JobProducer from "effect-jobs/JobProducer"
import * as JobQueue from "effect-jobs/JobQueue"
import { JobStorage } from "effect-jobs/JobStorage"
import * as JobWorker from "effect-jobs/JobWorker"
import type * as PostgreSqlJobs from "effect-jobs/PostgreSqlJobs"
import * as Testing from "effect-jobs/testing"

const { queue, group, api, producer } = Effect.runSync(
  Effect.gen(function* () {
    const queue = yield* JobQueue.make("driver-example")
    const job = yield* Job.make({ name: "driver.example", payload: Schema.String })
    const group = yield* JobGroup.make("driver", { example: job })
    const api = yield* JobApi.make("driver").pipe(JobApi.addGroup(group))
    const producer = yield* JobProducer.make("driver.example").pipe(
      JobProducer.withSlot("run", job, { queue })
    )
    return { queue, group, api, producer }
  })
)

export const submit = (payload: string) =>
  producer.enqueueStandalone({ slot: "run", operationId: "driver-example", payload })

// #region worker
export const drain = (handle: (payload: string) => Effect.Effect<void>) => {
  const handlers = JobGroup.handlers(group, (builder) =>
    builder.handle("example", ({ payload }) => handle(payload))
  )
  const worker = JobWorker.layer(api, { queues: [{ queue, concurrency: 1 }] }).pipe(
    Layer.provide(handlers)
  )
  return JobWorker.drain(queue, { maxJobs: 1, recoveryLimit: 1 }).pipe(
    Effect.provide(worker)
  )
}
// #endregion worker

// #region choices
export const postgres = (jobs: PostgreSqlJobs.Service) =>
  Layer.merge(
    Layer.succeed(JobStorage, jobs.storage),
    Layer.succeed(JobEnqueue, jobs.producer)
  )

export const inMemory = Testing.memoryLayer
// #endregion choices

// #region run
export const runExample = <E, R>(
  storage: Layer.Layer<JobStorage | JobEnqueue, E, R>,
  handle: (payload: string) => Effect.Effect<void>
) =>
  Effect.gen(function* () {
    yield* submit("report")
    return yield* drain(handle)
  }).pipe(Effect.provide(storage))
// #endregion run
