/** Portable declarations for versioned fan-out/join contracts. */
import { Data, Effect, Schema } from "effect"
import type { JobDefinition } from "./Job.js"
import { JobName, JobVersion, QueueName } from "./JobIdentity.js"
import { defaultPolicy, JobPolicy } from "./JobPolicy.js"
import * as Queue from "./JobQueue.js"
import type { JobQueue } from "./JobQueue.js"
import { prepareProjection } from "./internal/codec/ProtectedProjection.js"
import { ChildName, maximumChildren } from "./internal/flow/Plan.js"
import type { BoundResults } from "./internal/flow/Results.js"
import { install } from "./internal/flow/Handlers.js"
import type { InstalledHandlers as Installed } from "./internal/flow/Handlers.js"

/** Fixed child routes, with an optional result Schema for each child contract.
 * @category models
 */
export type ChildDefinitions = Readonly<
  Record<
    string,
    {
      readonly job: JobDefinition
      readonly queue: JobQueue
      readonly policy?: JobPolicy
      readonly result?: Schema.Top
    }
  >
>

/** Default: run collect after every child settles, even if some did not complete successfully.
 * @category models
 */
export type JoinPolicy = typeof Join.Type
const Join = Schema.Literals(["allSettled", "allSucceeded"])

type Resolved<C extends ChildDefinitions> = {
  readonly [K in keyof C]: C[K] & { readonly policy: JobPolicy }
}
const FlowTypeId: unique symbol = Symbol("effect-jobs/JobFlow")

/** A flow is not an ordinary `JobDefinition`, and cannot
 * be registered with a plain worker or producer as an ordinary job.
 * @category models
 */
export interface FlowDefinition<
  Input extends Schema.Top,
  Name extends string,
  Version extends number,
  C extends ChildDefinitions
> {
  readonly [FlowTypeId]: typeof FlowTypeId
  readonly name: Name
  readonly version: Version
  readonly input: Input
  readonly children: Resolved<C>
  readonly join: JoinPolicy
}

/** Paged outcomes inferred from the child alias. Callers never supply a decoder.
 * @category models
 */
export type Results<C extends ChildDefinitions> = BoundResults<C>

export { FlowProgressReadError } from "./internal/flow/Progress.js"
export type { ChildProgress, FlowProgress } from "./internal/flow/Progress.js"

/** Rejected declaration, without input values or Schema diagnostic data.
 * @category errors
 */
export class InvalidFlowDefinition extends Data.TaggedError("InvalidFlowDefinition")<{
  readonly reason:
    | "invalid-declaration"
    | "too-many-aliases"
    | "nested-flow"
    | "unsupported-schema"
    | "conflicting-result"
  readonly alias?: string
}> {}

const PayloadSchema = Schema.declare(Schema.isSchema)
const Definition = Schema.Struct({
  name: JobName,
  version: JobVersion,
  payload: PayloadSchema
})
const Child = Schema.Struct({
  job: Definition,
  // JobQueue carries its own non-persisted symbol brand. Read the queue contract
  // without asking the enclosing strict struct to reject that brand.
  queue: Schema.declare(Schema.is(Schema.Struct({ name: QueueName }))),
  policy: JobPolicy.pipe(Schema.optionalKey),
  result: PayloadSchema.pipe(Schema.optionalKey)
})
const declaration = Schema.decodeUnknownEffect(
  Schema.Struct({
    name: JobName,
    version: JobVersion.pipe(Schema.optionalKey),
    payload: PayloadSchema,
    children: Schema.Record(ChildName, Child),
    join: Join.pipe(Schema.optionalKey)
  }),
  { onExcessProperty: "error" }
)

/** Declare an immutable flow, defaulting to version 1 and `allSettled`. Evaluation
 * validates its schemas without running their codecs; it does not install a worker,
 * enqueue a parent, or provision storage. Install with `handlers` and use a
 * compatible flow runtime, such as the experimental PostgreSQL adapter.
 * @category constructors
 */
export const make = <
  const Name extends string,
  const C extends ChildDefinitions,
  Input extends Schema.Top,
  const Version extends number = 1
>(
  options: {
    readonly name: Name
    readonly version?: Version
    readonly payload: Input
    readonly children: C
    readonly join?: JoinPolicy
  } & (1 extends Version ? unknown : { readonly version: Version })
): Effect.Effect<FlowDefinition<Input, Name, Version, C>, InvalidFlowDefinition> =>
  Effect.gen(function* () {
    const config = yield* declaration(options).pipe(
      Effect.mapError(() => new InvalidFlowDefinition({ reason: "invalid-declaration" }))
    )
    const version = config.version ?? 1
    const entries = Object.entries(config.children)
    if (entries.length > maximumChildren) {
      return yield* new InvalidFlowDefinition({ reason: "too-many-aliases" })
    }
    yield* prepareProjection(config.payload).pipe(
      Effect.mapError(() => new InvalidFlowDefinition({ reason: "unsupported-schema" }))
    )
    const jobResults = new Map<string, Map<number, Schema.Top | undefined>>()
    const bindings = yield* Effect.forEach(entries, (entry) =>
      Effect.gen(function* () {
        const [alias, child] = entry
        if (child.job.name === config.name && child.job.version === version) {
          return yield* new InvalidFlowDefinition({ reason: "nested-flow", alias })
        }
        const versions =
          jobResults.get(child.job.name) ?? new Map<number, Schema.Top | undefined>()
        if (
          versions.has(child.job.version) &&
          versions.get(child.job.version) !== child.result
        ) {
          return yield* new InvalidFlowDefinition({ reason: "conflicting-result", alias })
        }
        versions.set(child.job.version, child.result)
        jobResults.set(child.job.name, versions)
        yield* prepareProjection(child.job.payload).pipe(
          Effect.mapError(
            () => new InvalidFlowDefinition({ reason: "unsupported-schema", alias })
          )
        )
        if (child.result !== undefined) {
          yield* prepareProjection(child.result).pipe(
            Effect.mapError(
              () => new InvalidFlowDefinition({ reason: "unsupported-schema", alias })
            )
          )
        }
        const policy = child.policy ?? defaultPolicy
        const queue = yield* Queue.make(child.queue.name).pipe(
          Effect.mapError(
            () => new InvalidFlowDefinition({ reason: "invalid-declaration", alias })
          )
        )
        return [
          alias,
          Object.freeze({
            job: Object.freeze({ ...child.job }),
            queue,
            policy: Object.freeze({
              ...policy,
              retrySchedule: Object.freeze({ ...policy.retrySchedule }),
              completedRetention: Object.freeze({ ...policy.completedRetention }),
              deadRetention: Object.freeze({ ...policy.deadRetention })
            }),
            ...(child.result === undefined ? {} : { result: child.result })
          })
        ] as const
      })
    )
    return Object.freeze<FlowDefinition<Input, Name, Version, C>>({
      [FlowTypeId]: FlowTypeId,
      // The decoder validates exact, untransformed identity and schema fields.
      name: config.name as Name,
      version: version as Version,
      input: config.payload as Input,
      children: Object.freeze(Object.fromEntries(bindings)) as Resolved<C>,
      join: config.join ?? "allSettled"
    })
  })

/** Captured flow and child handlers, ready for a configured flow worker.
 * @category models
 */
export type InstalledHandlers = Installed

/** Install the parent phases and one handler per child alias. Callbacks run only
 * inside a bounded worker invocation. Schema and handler services are captured here.
 * @category constructors
 */
export const handlers = install
