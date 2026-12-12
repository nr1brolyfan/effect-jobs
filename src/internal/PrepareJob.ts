import { DateTime, Effect, Schema } from "effect"
import { InvalidJobInput, type PreparedJob } from "../JobContract.js"
import { validateOperationId } from "../JobIdentity.js"
import { encodeJobPayload } from "../JobPayloadCodec.js"
import { JobPolicy } from "../JobPolicy.js"
import type { Bindings, Input } from "../JobProducer.js"
import { JobInstant } from "./Time.js"

export const snapshotPolicy = (policy: JobPolicy): JobPolicy => {
  const snapshot = { ...policy }
  return Object.freeze({
    ...snapshot,
    retrySchedule: Object.freeze({ ...snapshot.retrySchedule }),
    completedRetention: Object.freeze({ ...snapshot.completedRetention }),
    deadRetention: Object.freeze({ ...snapshot.deadRetention })
  })
}

export const prepareFor = <D extends Bindings>(operation: string, slots: D) =>
  Effect.fnUntraced(function* <const K extends keyof D & string>(
    input: Input<D, K> & { readonly slot: K }
  ) {
    const slot = input.slot
    const operationId = input.operationId
    const availability = input.availableAt
    const payload = input.payload
    if (!Object.hasOwn(slots, slot) || typeof operationId !== "string") {
      return yield* new InvalidJobInput({ field: "producer" })
    }
    yield* validateOperationId(operationId)
    if (availability !== undefined && !Schema.is(JobInstant)(availability)) {
      return yield* new InvalidJobInput({ field: "availableAt" })
    }
    const availableAt =
      availability === undefined ? undefined : DateTime.toEpochMillis(availability)
    const binding = slots[slot]!
    const destination = input.queue
    const configured = input.policy
    if (
      "queues" in binding
        ? typeof destination !== "string" ||
          !binding.queues!.some((queue) => queue.name === destination)
        : "queue" in input
    ) {
      return yield* new InvalidJobInput({ field: "catalog" })
    }
    const policy = configured === undefined ? binding.policy! : snapshotPolicy(configured)
    if (configured !== undefined && !Schema.is(JobPolicy)(policy)) {
      return yield* new InvalidJobInput({ field: "policy" })
    }
    const queueName = "queues" in binding ? destination! : binding.queue.name
    const producer = Object.freeze({ operation, operationId, slot })
    const encoded = yield* encodeJobPayload<D[K]["job"]["payload"]>(
      binding.job.payload,
      payload
    )
    return Object.freeze({
      catalog: Object.freeze({
        queue: queueName,
        name: binding.job.name,
        version: binding.job.version
      }),
      producer,
      policy,
      encoded,
      ...(availableAt === undefined ? {} : { availableAt })
    }) satisfies PreparedJob
  })
