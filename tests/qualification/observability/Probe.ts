import assert from "node:assert/strict"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import * as effect from "effect"
import * as http from "effect/http"
import * as otlp from "effect/observability"
import { entry, Job, Jobs, testing, TestJobs } from "./Library.ts"

export { effect, http, otlp }

// Keep Effect, its service keys and the application on the same consumer installation.
const mode = process.env["OBS_PACKED"] ? "packed" : process.env["OBS_SOURCE"] ? "source" : "built"
const consumer = mode === "packed" ? process.env["OBS_CONSUMER_ROOT"] : "."
assert(consumer, "Packed verification requires OBS_CONSUMER_ROOT")
const root = resolve(consumer)
const parent = pathToFileURL(resolve(root, "package.json")).href

if (mode === "packed") {
  const installed = new URL("node_modules/effect-jobs/", parent).href
  assert(entry.startsWith(installed) && testing.startsWith(installed), "Expected an installed consumer")
  const runtime = new URL("node_modules/effect/", parent).href

  for (const name of ["effect", "effect/http", "effect/observability"]) {
    assert(import.meta.resolve(name).startsWith(runtime), `Expected installed ${name}`)
  }
} else if (mode === "source") {
  assert.equal(entry, new URL("src/index.ts", parent).href)
  assert.equal(testing, new URL("src/TestJobs.ts", parent).href)
} else {
  assert.equal(entry, new URL("dist/index.js", parent).href)
  assert.equal(testing, new URL("dist/TestJobs.js", parent).href)
}

export const libraryProvenance = { mode, entry, testing }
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
