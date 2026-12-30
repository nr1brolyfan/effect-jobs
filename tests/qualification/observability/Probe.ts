import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { assert } from "chai"
import * as effect from "effect"
import * as http from "effect/http"
import * as otlp from "effect/observability"
import { entry, Job, Jobs, testing, TestJobs } from "./Library.ts"

export { effect, http, otlp }

// Keep Effect, its service keys and the application on the same consumer installation.
const { Array, Config, Effect, Layer, Match, Ref, Schema, String } = effect
const flag = (name: string) => Config.String(name).pipe(Config.withDefault(""))

const provenance = Effect.gen(function* () {
  const packed = yield* flag("OBS_PACKED")
  const source = yield* flag("OBS_SOURCE")

  const mode = Match.value([!!packed, !!source] as const).pipe(
    Match.when([true, Match.any], () => "packed" as const),
    Match.when([false, true], () => "source" as const),
    Match.orElse(() => "built" as const)
  )

  const consumer = yield* Match.value(mode).pipe(
    Match.when("packed", () => flag("OBS_CONSUMER_ROOT")),
    Match.orElse(() => Effect.succeed("."))
  )

  assert(consumer, "Packed verification requires OBS_CONSUMER_ROOT")
  const parent = pathToFileURL(resolve(consumer, "package.json")).href

  Match.value(mode).pipe(
    Match.when("packed", () => {
      const installed = new URL("node_modules/effect-jobs/", parent).href

      assert(
        String.startsWith(entry, installed) && String.startsWith(testing, installed),
        "Expected an installed consumer"
      )

      const runtime = new URL("node_modules/effect/", parent).href

      Array.forEach(["effect", "effect/http", "effect/observability"], (name) => {
        assert(String.startsWith(import.meta.resolve(name), runtime), `Expected installed ${name}`)
      })
    }),
    Match.when("source", () => {
      assert.strictEqual(entry, new URL("src/index.ts", parent).href)
      assert.strictEqual(testing, new URL("src/TestJobs.ts", parent).href)
    }),
    Match.when("built", () => {
      assert.strictEqual(entry, new URL("dist/index.js", parent).href)
      assert.strictEqual(testing, new URL("dist/TestJobs.js", parent).href)
    }),
    Match.exhaustive
  )

  return { mode, entry, testing }
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Both standalone probes require synchronous module provenance before startup.
export const libraryProvenance = Effect.runSync(provenance)

const Work = Job.make("Synthetic", { input: Schema.String, success: Schema.String })
const services = Layer.merge(Jobs.client(Work), Jobs.Admin.layer).pipe(Layer.provideMerge(TestJobs.layer))

export const runJob = Effect.gen(function* () {
  const calls = yield* Ref.make(0)

  const handler = Work.handle(
    Effect.fnUntraced(function* (input) {
      yield* Ref.update(calls, effect.Number.increment)
      yield* Effect.annotateCurrentSpan("secret", input)

      return "PRIVATE_SUCCESS"
    }),
    { concurrency: { limit: 1, key: () => "PRIVATE_SLOT" } }
  )

  const submit = Work.submit("PRIVATE_INPUT", { key: "PRIVATE_KEY", metadata: { note: "PRIVATE_MESSAGE" } })
  const rollback = Jobs.transaction(Effect.andThen(submit, Effect.fail("PRIVATE_FAILURE")))
  assert.strictEqual(yield* Effect.flip(rollback), "PRIVATE_FAILURE")
  const admin = yield* Jobs.Admin
  assert.strictEqual((yield* admin.diagnostics()).depth, 0)
  const run = yield* Jobs.transaction(submit)
  const pending = yield* admin.diagnostics({ publish: true })
  assert.strictEqual(pending.depth, 1)
  assert.strictEqual(pending.next, null)
  const report = yield* Jobs.drain().pipe(Effect.provide(Jobs.worker(handler, { id: "PRIVATE_WORKER" })))
  assert.strictEqual(report.started, 1)
  const invoked = yield* Ref.get(calls)
  assert.strictEqual(invoked, 1)
  const state = (yield* run.status)._tag
  assert.strictEqual(state, "Succeeded")
  assert.strictEqual(yield* run.await, "PRIVATE_SUCCESS")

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
