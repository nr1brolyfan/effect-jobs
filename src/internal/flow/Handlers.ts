import { Context, Data, Effect, Schema, Scope, Tracer } from "effect"
import type { HandlerInput, JobPayloadCodecError } from "../../JobContract.js"
import type { JobFailure } from "../../JobFailure.js"
import type { ChildDefinitions, FlowDefinition, Results } from "../../JobFlow.js"
import { JobAddress, QueueName } from "../../JobIdentity.js"
import type { JobQueue } from "../../JobQueue.js"
import { decodeJobPayload } from "../../JobPayloadCodec.js"
import { addressKey, type FlowHandler, type JobHandler } from "../worker/Handler.js"
import { makePlan, type PlanBuilder, type PlanGroup } from "./Plan.js"
import { bindResults, encodeResult, type FlowResultReadError } from "./Results.js"

type ChildResultSchema<Child> = Child extends {
  readonly result?: infer S extends Schema.Top
}
  ? S
  : never
// An optional declaration can still encode a result at runtime when the schema is present.
type ChildValue<C extends ChildDefinitions, K extends keyof C> = [
  ChildResultSchema<C[K]>
] extends [never]
  ? void
  : ChildResultSchema<C[K]>["Type"]
type ResultSchema<C extends ChildDefinitions> = ChildResultSchema<C[keyof C]>

type ChildCallbacks<C extends ChildDefinitions> = {
  readonly [K in keyof C]: (
    input: HandlerInput<C[K]["job"]["payload"]["Type"]>
    // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Existential upper bound; H captures each actual requirement separately.
  ) => Effect.Effect<ChildValue<C, K>, JobFailure, unknown>
}
type ChildServices<H> = {
  [K in keyof H]: H[K] extends (
    ...args: never[]
  ) => Effect.Effect<infer _A, infer _E, infer R>
    ? R
    : never
}[keyof H]

export interface HandlerCallbacks<
  S extends Schema.Top,
  C extends ChildDefinitions,
  F,
  A,
  H extends ChildCallbacks<C>
> {
  readonly fanOut: (
    input: HandlerInput<S["Type"]>,
    plan: PlanBuilder<FlowDefinition<S, string, number, C>["children"]>
  ) => Effect.Effect<ReadonlyArray<PlanGroup>, JobFailure, F>
  readonly collect: (
    input: HandlerInput<S["Type"]>,
    results: Results<C>
  ) => Effect.Effect<void, JobFailure | FlowResultReadError | JobPayloadCodecError, A>
  readonly children: H & ChildCallbacks<C>
}

export class InvalidFlowHandlers extends Data.TaggedError("InvalidFlowHandlers")<{
  readonly reason: "invalid-handlers" | "invalid-queue" | "conflicting-child-handler"
}> {}

const InstalledId: unique symbol = Symbol("effect-jobs/JobFlow/Installed")
export interface InstalledHandlers {
  readonly [InstalledId]: typeof InstalledId
}
const installations = new WeakMap<
  InstalledHandlers,
  {
    readonly parent: JobAddress
    readonly root: FlowHandler
    readonly children: ReadonlyArray<{
      readonly alias: string
      readonly handler: JobHandler
    }>
    readonly handlers: ReadonlyArray<JobHandler | FlowHandler>
  }
>()
export const installedHandlers = (installed: InstalledHandlers) =>
  installations.get(installed)

export const install = <
  S extends Schema.Top,
  const C extends ChildDefinitions,
  F = never,
  A = never,
  H extends ChildCallbacks<NoInfer<C>> = ChildCallbacks<NoInfer<C>>
>(
  flow: FlowDefinition<S, string, number, C>,
  queue: JobQueue,
  callbacks: HandlerCallbacks<NoInfer<S>, NoInfer<C>, F, A, H>
) =>
  Effect.gen(function* () {
    type RIn =
      | S["DecodingServices"]
      | FlowDefinition<S, string, number, C>["children"][keyof C &
          string]["job"]["payload"]["EncodingServices"]
      | C[keyof C]["job"]["payload"]["DecodingServices"]
      | ResultSchema<C>["EncodingServices"]
      | ResultSchema<C>["DecodingServices"]
      | F
      | A
      | ChildServices<H>
    if (!Schema.is(QueueName)(queue?.name)) {
      return yield* new InvalidFlowHandlers({ reason: "invalid-queue" })
    }
    if (
      typeof callbacks?.fanOut !== "function" ||
      typeof callbacks.collect !== "function" ||
      callbacks.children === null ||
      typeof callbacks.children !== "object"
    ) {
      return yield* new InvalidFlowHandlers({ reason: "invalid-handlers" })
    }
    const { fanOut, collect } = callbacks
    const aliases = Object.keys(flow.children)
    if (
      Object.keys(callbacks.children).length !== aliases.length ||
      !aliases.every(
        (alias) =>
          Object.hasOwn(callbacks.children, alias) &&
          typeof callbacks.children[alias] === "function"
      )
    ) {
      return yield* new InvalidFlowHandlers({ reason: "invalid-handlers" })
    }
    const context = Context.omit(
      Scope.Scope,
      Tracer.ParentSpan
    )(yield* Effect.context<Exclude<RIn, Scope.Scope>>())
    const captured = <T, E>(effect: Effect.Effect<T, E, RIn>): Effect.Effect<T, E> =>
      // The invocation owns Scope and trace ancestry; the captured context supplies
      // the remaining handler and codec dependencies.
      // oxlint-disable-next-line effecttsgo/unsafe-effect-type-assertion -- The generic requirement union does not express the trace parent supplied by the worker.
      Effect.scoped(effect).pipe(Effect.provide(context)) as Effect.Effect<T, E>
    const parent: FlowHandler = {
      catalog: Object.freeze({
        queue: queue.name,
        name: flow.name,
        version: flow.version
      }),
      fanOut: (bytes, metadata) =>
        captured(
          Effect.gen(function* () {
            const payload = yield* decodeJobPayload(flow.input, bytes)
            const plan = makePlan(flow.children)
            const chosen = yield* fanOut({ payload, context: metadata }, plan.builder)
            return yield* plan.prepare(metadata.jobId, chosen)
          })
        ),
      collect: (bytes, metadata, reader) =>
        captured(
          decodeJobPayload(flow.input, bytes).pipe(
            Effect.flatMap((payload) =>
              collect(
                { payload, context: metadata },
                bindResults<C>(flow.children, reader)
              )
            )
          )
        )
    }
    const children = new Map<
      string,
      {
        readonly handler: JobHandler
        readonly callback: ChildCallbacks<C>[keyof C]
        readonly schema: Schema.Top
      }
    >()
    const childRoutes: Array<{ readonly alias: string; readonly handler: JobHandler }> =
      []
    for (const alias of aliases) {
      const binding = flow.children[alias]!
      const callback = callbacks.children[alias]!
      const catalog = Object.freeze({
        queue: binding.queue.name,
        name: binding.job.name,
        version: binding.job.version
      })
      const key = addressKey(catalog)
      const previous = children.get(key)
      if (
        !Schema.is(JobAddress)(catalog) ||
        (previous !== undefined &&
          (previous.callback !== callback || previous.schema !== binding.job.payload))
      ) {
        return yield* new InvalidFlowHandlers({ reason: "conflicting-child-handler" })
      }
      if (previous !== undefined) {
        childRoutes.push(Object.freeze({ alias, handler: previous.handler }))
        continue
      }
      const resultSchema = binding.result as ResultSchema<C> | undefined
      const payloadSchema: C[keyof C]["job"]["payload"] = binding.job.payload
      // The exact alias was checked at installation. Dynamic iteration forgets
      // which member of H this alias selected, but preserves the captured union.
      const invoke = callback as (
        input: HandlerInput<(typeof payloadSchema)["Type"]>
      ) => Effect.Effect<ChildValue<C, keyof C>, JobFailure, ChildServices<H>>
      const handler: JobHandler = {
        catalog,
        execute: (bytes, metadata) =>
          captured(
            Effect.gen(function* () {
              const payload = yield* decodeJobPayload(payloadSchema, bytes)
              const result = yield* invoke({ payload, context: metadata })
              if (resultSchema !== undefined) {
                return yield* encodeResult(resultSchema, result)
              }
            })
          )
      }
      Object.freeze(handler)
      children.set(key, { handler, callback, schema: binding.job.payload })
      childRoutes.push(Object.freeze({ alias, handler }))
    }
    const installed = Object.freeze<InstalledHandlers>({ [InstalledId]: InstalledId })
    installations.set(
      installed,
      Object.freeze({
        parent: parent.catalog,
        root: Object.freeze(parent),
        children: Object.freeze(childRoutes),
        handlers: Object.freeze([
          parent,
          ...Array.from(children.values(), (slot) => slot.handler)
        ])
      })
    )
    return installed
  })
