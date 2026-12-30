import * as Effect from "effect/Effect"
import { type Job, Jobs } from "../../../src/index.ts"
import type { EncodedJobPayload } from "../../../src/internal/codec/Artifact.ts"

// Inject the stored bytes directly so producer validation cannot mask a read failure.
export const seed = Effect.fnUntraced(function* (job: Job.Contract, encoded: EncodedJobPayload) {
  const store = yield* Jobs.Store
  const decoder = new TextDecoder()

  const { id } = yield* store.submit("standalone", (now) =>
    Effect.succeed({
      name: job.name,
      version: job.version,
      queue: job.queue,
      availableAt: now,
      deadline: null,
      metadata: {},
      priority: 0,
      key: null,
      signal: null,
      input: {
        json: decoder.decode(encoded.payloadBytes),
        projection: decoder.decode(encoded.semanticProjectionBytes)
      }
    })
  )

  return id
})
