import { Effect, Schema } from "effect"
import * as Api from "effect-jobs/JobApi"
import * as Group from "effect-jobs/JobGroup"
import * as Producer from "effect-jobs/JobProducer"
import * as Queue from "effect-jobs/JobQueue"
import { JobStorage } from "effect-jobs/JobStorage"
import { FinalizationResult } from "effect-jobs/JobStore"
import * as Worker from "effect-jobs/JobWorker"

export const delivery = Effect.gen(function* () {
  const queue = yield* Queue.make("invoices")
  const group = yield* Group.make("billing", {
    deliver: { name: "invoice.deliver", version: 1, payload: Schema.String }
  })
  const api = yield* Api.make("billing").pipe(Api.addGroup(group))
  const producer = yield* Producer.make("invoice.issue").pipe(
    Producer.withSlot("mail", group.definitions.deliver, { queue })
  )
  yield* producer.enqueueStandalone({
    slot: "mail",
    operationId: "issue-42",
    payload: "invoice-42"
  })

  // #region lost-reply
  const storage = yield* JobStorage
  const receipts: string[] = []
  const lostReply = JobStorage.of({
    ...storage,
    store: {
      ...storage.store,
      finalize: (request) =>
        storage.store.finalize(request).pipe(Effect.as(FinalizationResult.Unknown())),
      reconcileFinalization: (request) =>
        storage.store.reconcileFinalization(request).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              receipts.push(result._tag)
            })
          )
        )
    }
  })
  // #endregion lost-reply

  // #region drain
  const delivered: string[] = []
  const handlers = Group.handlers(group, (builder) =>
    builder.handle("deliver", (input) =>
      Effect.sync(() => {
        delivered.push(input.payload)
      })
    )
  )
  const worker = yield* Worker.make(api, { queues: [{ queue }] }).pipe(
    Effect.provide(handlers),
    Effect.provideService(JobStorage, lostReply)
  )
  yield* Worker.drain(queue, { maxJobs: 2 }).pipe(
    Effect.provideService(Worker.JobWorker, worker)
  )
  return { delivered, receipts }
  // #endregion drain
})
