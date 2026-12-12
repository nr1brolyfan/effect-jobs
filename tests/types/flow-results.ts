import { Context, Effect, Schema } from "effect"
import type { JobDefinition } from "../../src/Job.js"
import * as Flow from "../../src/JobFlow.js"
import type { JobQueue } from "../../src/JobQueue.js"

class Encode extends Context.Service<Encode, {}>()("tests/flow/Encode") {}
class Decode extends Context.Service<Decode, {}>()("tests/flow/Decode") {}
class Render extends Context.Service<Render, string>()("tests/flow/Render") {}
class Notify extends Context.Service<Notify, {}>()("tests/flow/Notify") {}

type Children = {
  readonly render: {
    readonly job: JobDefinition<typeof Schema.String>
    readonly queue: JobQueue
    readonly result?: Schema.Codec<string, string, Decode, Encode>
  }
  readonly notify: {
    readonly job: JobDefinition<typeof Schema.String>
    readonly queue: JobQueue
  }
}

declare const flow: Flow.FlowDefinition<typeof Schema.String, "report.build", 1, Children>
declare const queue: JobQueue

const callbacks = {
  fanOut: () => Effect.succeed([]),
  collect: () => Effect.void,
  children: { render: () => Render, notify: () => Effect.asVoid(Notify) }
}

const installed = Flow.handlers(flow, queue, callbacks)
type Assert<T extends true> = T
export type PreservedServices = Assert<
  [Encode | Decode | Render | Notify] extends [Effect.Services<typeof installed>]
    ? [Effect.Services<typeof installed>] extends [Encode | Decode | Render | Notify]
      ? true
      : false
    : false
>

type RenderCallback = Parameters<
  typeof Flow.handlers<typeof Schema.String, Children>
>[2]["children"]["render"]
// The schema may be present and then requires a string.
export type RejectsVoidWithOptionalResult = Assert<
  (() => typeof Effect.void) extends RenderCallback ? false : true
>
