import assert from "node:assert/strict"
import { join } from "node:path"
import { Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import { Effect, Schedule, Schema } from "effect"

assert.equal(process.env["HOME"], join(process.cwd(), "home"))
assert.equal(process.env["ALCHEMY_TEST_DEV"], "true")
const Test = await import("@alchemy.run/test/Alchemy")
assert.equal(Test.resolveDev({}), true)
const { default: dashboard } = await import("../../edge/Worker.js")
const { defaultProviderMode } = await import("alchemy/ProviderMode")
const Cloudflare = await import("@alchemy.run/cloudflare")
const Alchemy = await import("alchemy")

const local = Test.make({
  providers: Cloudflare.providers(),
  state: Alchemy.localState(),
  stage: "qualification"
})

const stack = Alchemy.Stack(
  "PlaygroundLocal",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    assert.equal(yield* defaultProviderMode, "local")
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
    assert.equal(url.protocol, "http:")
    assert.ok(["localhost", "127.0.0.1"].includes(url.hostname))
    url.hostname = "127.0.0.1"
    const get = (path: string) => Effect.tryPromise(() => fetch(new URL(path, url), { redirect: "error" }))
    assert.equal((yield* get("/demo")).status, 200)
    assert.equal((yield* get("/Client.js")).status, 200)
    assert.equal((yield* get("/api/jobs")).status, 404)

    const read = Effect.gen(function* () {
      const response = yield* get("/api/demo")
      assert.equal(response.status, 200)

      const snapshot = yield* Schema.decodeEffect(Schema.fromJsonString(Snapshot))(
        yield* Effect.tryPromise(() => response.text())
      )

      assert.equal(snapshot.sandbox, null)

      return snapshot.runs.find((run) => run.name === "orders.email")
    })

    const initial = yield* read
    assert.ok(initial)

    const final = yield* read.pipe(
      Effect.repeat({
        schedule: Schedule.spaced("1 second"),
        until: (run) => run?._tag === "Succeeded"
      }),
      Effect.timeout("25 seconds")
    )

    assert.equal(final?.id, initial.id)
    assert.equal(final?.attempt, 2)
  })
)

local.afterAll(local.destroy(stack))
