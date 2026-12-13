// Shared lazy declarations for the workload and its inert wiring test.
import { Duration, Effect, Schema } from "effect"
import * as Job from "effect-jobs/Job"
import * as Api from "effect-jobs/JobApi"
import * as Group from "effect-jobs/JobGroup"
import * as Policy from "effect-jobs/JobPolicy"
import * as Producer from "effect-jobs/JobProducer"
import * as Queue from "effect-jobs/JobQueue"
import type { Options } from "./Support.ts"

export const make = (options: Pick<Options, "queues" | "churnRetentionSeconds">) =>
  Effect.gen(function* () {
    const queues = yield* Effect.forEach(
      Array.from({ length: options.queues }, (_, index) => index),
      (index) => Queue.make(`soak.q${index}`)
    )

    // One pure contract per name/version, reused across queue routes.
    // parseOptions fixes this maintained workload to exactly two kinds.
    const kind0 = yield* Job.make({
      name: "soak.kind0",
      payload: Schema.Struct({ data: Schema.String })
    })

    const kind1 = yield* Job.make({
      name: "soak.kind1",
      payload: Schema.Struct({ data: Schema.String })
    })

    const definitions = [kind0, kind1]
    const routes = queues.flatMap((queue) => definitions.map((definition) => ({ queue, definition })))
    const group = yield* Group.make("soak", { kind0, kind1 })
    const catalog = yield* Api.make("soak").pipe(Api.addGroup(group))

    // Bind each concrete definition before collecting the heterogeneous routes.
    const makeProducers = (operation: string) =>
      Effect.forEach(queues, (queue) =>
        Effect.all([
          Producer.make(operation).pipe(Producer.withSlot("work", kind0, { queue })),
          Producer.make(operation).pipe(Producer.withSlot("work", kind1, { queue }))
        ])
      ).pipe(Effect.map((pairs) => pairs.flat()))

    const producers = {
      "soak.load": yield* makeProducers("soak.load"),
      "soak.history": yield* makeProducers("soak.history")
    }

    const churnPolicy = yield* Policy.make({
      completedRetention: Duration.seconds(options.churnRetentionSeconds)
    })

    return {
      queues,
      definitions,
      routes,
      group,
      catalog,
      producers,
      churnPolicy
    }
  })
