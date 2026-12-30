import { join } from "node:path"
import { Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import * as Array from "effect/Array"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { assert } from "vitest"

const register = Effect.gen(function* () {
  assert.strictEqual(yield* Config.String("HOME"), join(process.cwd(), "home"))
  assert.strictEqual(yield* Config.String("ALCHEMY_TEST_DEV"), "true")
  const Test = yield* Effect.promise(() => import("@alchemy.run/test/Alchemy"))
  assert.strictEqual(Test.resolveDev({}), true)
  const { default: dashboard } = yield* Effect.promise(() => import("../../edge/Worker.ts"))
  const { defaultProviderMode } = yield* Effect.promise(() => import("alchemy/ProviderMode"))
  const Cloudflare = yield* Effect.promise(() => import("@alchemy.run/cloudflare"))
  const Alchemy = yield* Effect.promise(() => import("alchemy"))

  const local = Test.make({
    providers: Cloudflare.providers(),
    state: Alchemy.localState(),
    stage: "qualification"
  })

  const stack = Alchemy.Stack(
    "PlaygroundLocal",
    { providers: Cloudflare.providers(), state: Alchemy.localState() },
    Effect.gen(function* () {
      assert.strictEqual(yield* defaultProviderMode, "local")
      const worker = yield* dashboard

      return { url: worker.url }
    })
  )

  local.test(
    "local workerd serves only public projections and alarms complete a retry",
    Effect.gen(function* () {
      const worker = yield* local.deploy(stack)
      assert.ok(worker.url)
      const url = new URL(worker.url)
      assert.strictEqual(url.protocol, "http:")
      assert.ok(["localhost", "127.0.0.1"].includes(url.hostname))
      const localOrigin = `http://127.0.0.1:${url.port || "80"}`

      const get = (path: string) =>
        HttpClient.get(new URL(path, localOrigin)).pipe(
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })
        )

      assert.strictEqual((yield* get("/demo")).status, 200)
      assert.strictEqual((yield* get("/Client.js")).status, 200)
      assert.strictEqual((yield* get("/api/jobs")).status, 404)

      const read = Effect.gen(function* () {
        const response = yield* get("/api/demo")
        assert.strictEqual(response.status, 200)

        const snapshot = yield* Schema.decodeEffect(Schema.fromJsonString(Snapshot))(yield* response.text)

        assert.strictEqual(snapshot.sandbox, null)

        return Option.getOrUndefined(Array.findFirst(snapshot.runs, (run) => run.name === "orders.email"))
      })

      const initial = yield* read
      assert.ok(initial)

      const final = yield* read.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("1 second"),
          until: Predicate.isTagged("Succeeded")
        }),
        Effect.timeout("25 seconds")
      )

      assert.ok(final)
      assert.strictEqual(final.id, initial.id)
      assert.strictEqual(final.attempt, 2)
    })
  )

  local.afterAll(local.destroy(stack))
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Alchemy discovers tests during module evaluation.
const registered = Effect.runPromise(register)
// oxlint-disable-next-line effect-jobs/no-await -- The test module must finish registration before Alchemy collects it.
await registered
