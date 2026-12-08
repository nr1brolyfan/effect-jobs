import { DateTime, Effect, Schema } from "effect"
import { InvalidJobInput } from "../../JobContract.js"
import type { ChildDefinitions, FlowDefinition } from "../../JobFlow.js"
import {
  OperationName,
  QueueName,
  SlotName,
  validateOperationId
} from "../../JobIdentity.js"
import { encodeJobPayload } from "../../JobPayloadCodec.js"
import { defaultPolicy, JobPolicy } from "../../JobPolicy.js"
import type { JobQueue } from "../../JobQueue.js"
import { JobInstant } from "../Time.js"
import { childOperation } from "./Plan.js"

export interface RootInput<Payload> {
  readonly operation: string
  readonly operationId: string
  readonly slot?: string
  readonly queue: JobQueue
  readonly payload: Payload
  readonly policy?: JobPolicy
  readonly availableAt?: DateTime.Utc
}

const checkedIdentity = Schema.decodeUnknownEffect(
  Schema.Struct({
    operation: OperationName,
    slot: SlotName,
    queue: QueueName
  }),
  { onExcessProperty: "error" }
)
const checkedPolicy = Schema.decodeUnknownEffect(JobPolicy, { onExcessProperty: "error" })

export const prepareRoot = <S extends Schema.Top, C extends ChildDefinitions>(
  flow: FlowDefinition<S, string, number, C>,
  input: RootInput<S["Type"]>
) =>
  Effect.gen(function* () {
    if (input === null || typeof input !== "object") {
      return yield* new InvalidJobInput({ field: "producer" })
    }
    const identity = yield* checkedIdentity({
      operation: input.operation,
      slot: input.slot === undefined ? "root" : input.slot,
      queue: input.queue?.name
    }).pipe(Effect.mapError(() => new InvalidJobInput({ field: "producer" })))
    if (identity.operation === childOperation) {
      return yield* new InvalidJobInput({ field: "producer" })
    }
    const { operationId, payload, availableAt } = input
    yield* validateOperationId(operationId)
    if (availableAt !== undefined && !Schema.is(JobInstant)(availableAt)) {
      return yield* new InvalidJobInput({ field: "availableAt" })
    }
    const policy = yield* checkedPolicy(
      input.policy === undefined ? defaultPolicy : input.policy
    ).pipe(Effect.mapError(() => new InvalidJobInput({ field: "policy" })))
    const encoded = yield* encodeJobPayload(flow.input, payload)
    return {
      catalog: { queue: identity.queue, name: flow.name, version: flow.version },
      producer: { operation: identity.operation, operationId, slot: identity.slot },
      policy,
      encoded,
      ...(availableAt === undefined
        ? {}
        : { availableAt: DateTime.toEpochMillis(availableAt) })
    }
  })
