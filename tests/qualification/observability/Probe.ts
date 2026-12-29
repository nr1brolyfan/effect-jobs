import assert from "node:assert/strict"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

// Keep Effect, its service keys and the application on the same consumer installation.
const mode = process.env["OBS_PACKED"] ? "packed" : process.env["OBS_SOURCE"] ? "source" : "built"
const consumer = mode === "packed" ? process.env["OBS_CONSUMER_ROOT"] : "."
assert(consumer, "Packed verification requires OBS_CONSUMER_ROOT")
const root = resolve(consumer)
const parent = pathToFileURL(resolve(root, "package.json")).href
const moduleUrl = (name: string) => import.meta.resolve(name, parent)
const entry = mode === "source" ? new URL("src/index.ts", parent).href : moduleUrl("effect-jobs")
const testing = mode === "source" ? new URL("src/TestJobs.ts", parent).href : moduleUrl("effect-jobs/testing")

if (mode === "packed") {
  const installed = new URL("node_modules/effect-jobs/", parent).href
  assert(entry.startsWith(installed) && testing.startsWith(installed), "Expected an installed consumer")
}

export const libraryProvenance = { mode, entry, testing }
export const effect: typeof import("effect") = await import(moduleUrl("effect"))
export const http: typeof import("effect/http") = await import(moduleUrl("effect/http"))
export const otlp: typeof import("effect/observability") = await import(moduleUrl("effect/observability"))
const { Job, Jobs }: typeof import("../../../src/index.js") = await import(entry)
const TestJobs: typeof import("../../../src/TestJobs.js") = await import(testing)
const { Effect, Layer, Schema } = effect

const Work = Job.make("Synthetic", { input: Schema.String, success: Schema.String })
const services = Layer.merge(Jobs.client(Work), Jobs.Admin.layer).pipe(Layer.provideMerge(TestJobs.layer))

export const runJob = Effect.gen(function* () {
  let invoked = 0

  const handler = Work.handle(
    Effect.fnUntraced(function* (input) {
      invoked++
      yield* Effect.annotateCurrentSpan("secret", input)

      return "PRIVATE_SUCCESS"
    }),
    { concurrency: { limit: 1, key: () => "PRIVATE_SLOT" } }
  )

  const submit = Work.submit("PRIVATE_INPUT", { key: "PRIVATE_KEY", metadata: { note: "PRIVATE_MESSAGE" } })
  const rollback = Jobs.transaction(Effect.andThen(submit, Effect.fail("PRIVATE_FAILURE")))
  assert.equal(yield* Effect.flip(rollback), "PRIVATE_FAILURE")
  const admin = yield* Jobs.Admin
  assert.equal((yield* admin.diagnostics()).depth, 0)
  const run = yield* Jobs.transaction(submit)
  const pending = yield* admin.diagnostics({ publish: true })
  assert.equal(pending.depth, 1)
  assert.equal(pending.next, null)
  const report = yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler, { id: "PRIVATE_WORKER" })))
  assert.equal(report.started, 1)
  assert.equal(invoked, 1)
  const state = (yield* run.status)._tag
  assert.equal(state, "Succeeded")
  assert.equal(yield* run.await, "PRIVATE_SUCCESS")

  yield* admin.pause("default", {
    key: "PRIVATE_COMMAND",
    actor: "PRIVATE_USER",
    reason: "PRIVATE_REASON"
  })

  return { invoked, state, id: run.id, observedAt: pending.observedAt }
}).pipe(
  Effect.provide(services),
  Effect.annotateSpans("request", "PRIVATE_REQUEST"),
  Effect.annotateLogs("user", "PRIVATE_LOG"),
  Effect.withLogSpan("PRIVATE_SPAN"),
  Effect.provideService(effect.Metric.CurrentMetricAttributes, { tenant: "PRIVATE_TENANT" })
)
