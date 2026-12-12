import { Data, Effect, Schema } from "effect"
import type { JobDefinition } from "../../Job.js"
import type { EncodedJobPayload } from "../../JobContract.js"
import type { JobId } from "../../JobId.js"
import { OperationId, type JobAddress, type ProducerIdentity } from "../../JobIdentity.js"
import { encodeJobPayload } from "../../JobPayloadCodec.js"
import type { JobPolicy } from "../../JobPolicy.js"
import type { JobQueue } from "../../JobQueue.js"
import type { SingleKey } from "../DeclarationTypes.js"

export const maximumChildren = 128
export const maximumPlanBytes = 512 * 1024
export const childOperation = "effect-jobs.flow-child"

export const ChildName = Schema.String.pipe(
  Schema.check(Schema.isMinLength(1), Schema.isMaxLength(60), Schema.isPattern(/^[a-z0-9][a-z0-9.-]*$/u))
)

const decodeItems = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ key: ChildName, payload: Schema.Unknown })),
  { onExcessProperty: "error" }
)

export class InvalidFlowPlan extends Data.TaggedError("InvalidFlowPlan")<{
  readonly reason:
    | "invalid-parent"
    | "invalid-groups"
    | "invalid-group"
    | "duplicate-alias"
    | "duplicate-key"
    | "invalid-items"
    | "too-many-children"
    | "plan-too-large"
}> {}

/** Resolved child bindings from a validated, immutable flow declaration. */
export type ChildBindings = Readonly<
  Record<
    string,
    {
      readonly job: JobDefinition
      readonly queue: JobQueue
      readonly policy: JobPolicy
      readonly result?: Schema.Top
    }
  >
>

type Alias<C extends ChildBindings> = keyof C & string

const PlanGroupTypeId: unique symbol = Symbol("effect-jobs/flow/PlanGroup")
export interface PlanGroup {
  readonly [PlanGroupTypeId]: typeof PlanGroupTypeId
}

interface ChildItem<Payload> {
  readonly key: string
  readonly payload: Payload
}

export interface PlanBuilder<C extends ChildBindings> {
  /** Describes one group of children for the returned plan; does not enqueue them. */
  readonly group: <const K extends Alias<C>>(
    alias: K & NoInfer<SingleKey<K>>,
    items: ReadonlyArray<ChildItem<C[K]["job"]["payload"]["Type"]>>
  ) => PlanGroup
}

export interface PreparedChild {
  readonly alias: string
  readonly key: string
  readonly ordinal: number
  readonly producer: ProducerIdentity<typeof childOperation>
  readonly catalog: JobAddress
  readonly policy: JobPolicy
  readonly resultRequired: boolean
  readonly encoded: EncodedJobPayload
}

/** One builder per fan-out invocation. Tokens from another invocation do not belong
 * to this plan. No job ID allocation, storage access, or worker authority here. */
export const makePlan = <const C extends ChildBindings>(children: C) => {
  const groups = new WeakMap<
    object,
    {
      readonly alias: Alias<C>
      readonly items: ReadonlyArray<unknown>
    }
  >()

  const builder = Object.freeze<PlanBuilder<C>>({
    group: (alias, items) => {
      const token = Object.freeze<PlanGroup>({ [PlanGroupTypeId]: PlanGroupTypeId })
      groups.set(token, { alias, items })

      return token
    }
  })

  const prepare = Effect.fnUntraced(function* (parentJobId: JobId, input: unknown) {
    if (!Schema.is(OperationId)(parentJobId)) {
      return yield* new InvalidFlowPlan({ reason: "invalid-parent" })
    }

    if (!Array.isArray(input) || input.length > maximumChildren) {
      return yield* new InvalidFlowPlan({ reason: "invalid-groups" })
    }

    const seenAliases = new Set<string>()

    const plan: Array<
      ChildItem<unknown> & {
        readonly alias: Alias<C>
        readonly binding: C[Alias<C>]
      }
    > = []

    const groupCount = input.length

    for (let index = 0; index < groupCount; index++) {
      const group = groups.get(input[index])

      if (
        group === undefined ||
        !Schema.is(ChildName)(group.alias) ||
        !Object.hasOwn(children, group.alias)
      ) {
        return yield* new InvalidFlowPlan({ reason: "invalid-group" })
      }

      if (seenAliases.has(group.alias)) {
        return yield* new InvalidFlowPlan({ reason: "duplicate-alias" })
      }

      seenAliases.add(group.alias)

      if (!Array.isArray(group.items)) {
        return yield* new InvalidFlowPlan({ reason: "invalid-items" })
      }

      if (group.items.length > maximumChildren - plan.length) {
        return yield* new InvalidFlowPlan({ reason: "too-many-children" })
      }

      const items = yield* decodeItems(group.items).pipe(
        Effect.mapError(() => new InvalidFlowPlan({ reason: "invalid-items" }))
      )

      const seenKeys = new Set<string>()

      for (const item of items) {
        if (seenKeys.has(item.key)) {
          return yield* new InvalidFlowPlan({ reason: "duplicate-key" })
        }

        seenKeys.add(item.key)

        plan.push({
          key: item.key,
          payload: item.payload,
          alias: group.alias,
          binding: children[group.alias]
        })
      }
    }

    let remainingBytes = maximumPlanBytes

    const prepared = yield* Effect.forEach(
      plan,
      (item, ordinal) =>
        Effect.gen(function* () {
          const schema: C[Alias<C>]["job"]["payload"] = item.binding.job.payload
          const encoded = yield* encodeJobPayload(schema, item.payload)

          // Names are ASCII. Count both artifacts plus the plan membership keys.
          remainingBytes -=
            encoded.payloadBytes.byteLength +
            encoded.semanticProjectionBytes.byteLength +
            item.alias.length +
            item.key.length

          if (remainingBytes < 0) {
            return yield* new InvalidFlowPlan({ reason: "plan-too-large" })
          }

          const child: PreparedChild = {
            alias: item.alias,
            key: item.key,
            ordinal,
            producer: Object.freeze({
              operation: childOperation,
              operationId: parentJobId,
              slot: `c${item.alias.length}.${item.alias}.${item.key}`
            }),
            catalog: Object.freeze({
              queue: item.binding.queue.name,
              name: item.binding.job.name,
              version: item.binding.job.version
            }),
            policy: item.binding.policy,
            resultRequired: item.binding.result !== undefined,
            encoded
          }

          return Object.freeze(child)
        }),
      { concurrency: 1 }
    )

    return Object.freeze(prepared)
  })

  return { builder, prepare }
}
