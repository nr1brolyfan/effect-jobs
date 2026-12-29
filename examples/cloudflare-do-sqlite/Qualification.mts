import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { Effect, Schedule, Schema } from "effect"

assert.equal(process.env["ALCHEMY_TEST_DEV"], "true", "run the local launcher")
assert.equal(process.env["ALCHEMY_TELEMETRY_DISABLED"], "1")
assert.equal(process.env["CI"], "true")
assert.equal(process.env["HOME"], join(process.cwd(), "home"))
assert.equal(existsSync(".alchemy/state"), false)
assert.equal(existsSync(".env"), false)

const Test = await import("@alchemy.run/test/Alchemy")
assert.equal(Test.resolveDev({}), true)

const [Alchemy, Cloudflare, Worker] = await Promise.all([
  import("alchemy"),
  import("@alchemy.run/cloudflare"),
  import("./Worker.mjs")
])

const providers = Cloudflare.providers()
const state = Alchemy.localState()
const { test, deploy, destroy, afterAll } = Test.make({ providers, state, stage: "packed-example" })

const stack = Alchemy.Stack(
  "InvoiceExample",
  { providers, state },
  Effect.gen(function* () {
    const worker = yield* Worker.default

    return { url: worker.url, workerId: worker.workerId, namespaces: worker.durableObjectNamespaces }
  })
)

const receipt = Schema.Struct({
  run: Schema.String.check(Schema.isUUID(4)),
  state: Schema.String,
  attempt: Schema.Int,
  result: Schema.String.pipe(Schema.NullOr),
  records: Schema.Array(Schema.Struct({ run: Schema.String, invoice: Schema.String }))
})

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(receipt))
const digest = (id: string) => createHash("sha256").update(id).digest("hex")
let listener: URL | undefined

test(
  "reconciles an unacknowledged invoice and identifies duplicate submissions after alarm delivery",
  Effect.gen(function* () {
    const worker = yield* deploy(stack)
    assert.match(worker.workerId, /^dev:/)
    assert.deepEqual(Object.keys(worker.namespaces), ["InvoiceJobs"])
    assert.ok(worker.url)
    const url = new URL(worker.url)
    assert.ok(url.hostname === "localhost" || url.hostname === "127.0.0.1")
    assert.ok(url.port)
    assert.equal(url.href, `http://${url.hostname}:${url.port}/`)
    url.hostname = "127.0.0.1"
    listener = url

    const request = (method: "GET" | "POST") =>
      Effect.tryPromise(async (signal) => {
        const response = await fetch(new URL("/invoices/42", url), {
          method,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)])
        })

        const body = await response.text()
        assert.equal(response.status, 200, body)

        return body
      })

    assert.equal(yield* request("GET"), "null")
    // Discard the acknowledgement. Only the test observer keeps its digest.
    const expected = yield* request("POST").pipe(Effect.map(digest))
    const read = request("GET").pipe(Effect.flatMap(decode))
    const { run } = yield* read
    assert.equal(digest(run), expected)

    const completed = yield* read.pipe(
      Effect.repeat({ while: (row) => row.state !== "Succeeded", schedule: Schedule.spaced(100) }),
      Effect.timeout("10 seconds")
    )

    assert.deepEqual(completed, {
      run,
      state: "Succeeded",
      attempt: 1,
      result: "delivered:42",
      records: [{ run, invoice: "42" }]
    })

    const ids = yield* Effect.all([request("POST"), request("POST")], { concurrency: 2 })
    assert.deepEqual(ids, [run, run])
    assert.deepEqual(yield* read, completed)
  }),
  { timeout: 40_000 }
)

afterAll(
  Effect.gen(function* () {
    yield* destroy(stack)
    assert.equal(existsSync(".alchemy/state/InvoiceExample/packed-example"), false)
    const url = listener

    if (url) {
      yield* Effect.promise(async () => {
        const socket = createConnection({
          host: url.hostname,
          port: Number(url.port),
          signal: AbortSignal.timeout(2_000)
        })

        try {
          await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" })
        } finally {
          socket.destroy()
        }
      })
    }
  }),
  { timeout: 15_000 }
)
