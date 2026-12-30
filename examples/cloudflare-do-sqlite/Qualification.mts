import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { assert } from "chai"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Ref from "effect/Ref"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"

const initialize = Effect.gen(function* () {
  assert.strictEqual(yield* Config.String("ALCHEMY_TEST_DEV"), "true", "run the local launcher")
  assert.strictEqual(yield* Config.String("ALCHEMY_TELEMETRY_DISABLED"), "1")
  assert.strictEqual(yield* Config.String("CI"), "true")
  assert.strictEqual(yield* Config.String("HOME"), join(process.cwd(), "home"))
  assert.strictEqual(existsSync(".alchemy/state"), false)
  assert.strictEqual(existsSync(".env"), false)

  const Test = yield* Effect.promise(() => import("@alchemy.run/test/Alchemy"))
  assert.strictEqual(Test.resolveDev({}), true)

  const AlchemyInvoice = Effect.promise(() => import("alchemy"))

  const CloudflareInvoice = Effect.promise(() => import("@alchemy.run/cloudflare"))

  const WorkerInvoice = Effect.promise(() => import("./Worker.mjs"))

  const modules = yield* Effect.all(
    {
      Alchemy: AlchemyInvoice,
      Cloudflare: CloudflareInvoice,
      Worker: WorkerInvoice
    },
    { concurrency: "unbounded" }
  )

  return { ...modules, Test, deployedUrl: yield* Ref.make(Option.none<URL>()) }
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Alchemy registration must complete during module loading.
const registration = Effect.runPromise(initialize)
// oxlint-disable-next-line effect-jobs/no-await -- The test runner discovers hooks only after this guarded bootstrap.
const { Alchemy, Cloudflare, Worker, Test, deployedUrl } = await registration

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

test(
  "reconciles an unacknowledged invoice and identifies duplicate submissions after alarm delivery",
  Effect.gen(function* () {
    const worker = yield* deploy(stack)
    assert.match(worker.workerId, /^dev:/)
    assert.deepEqual(Record.keys(worker.namespaces), ["InvoiceJobs"])
    assert.ok(worker.url)
    const url = new URL(worker.url)
    assert.ok(url.hostname === "localhost" || url.hostname === "127.0.0.1")
    assert.ok(url.port)
    assert.strictEqual(url.href, `http://${url.hostname}:${url.port}/`)
    const local = new URL(`http://127.0.0.1:${url.port}/`)
    yield* Ref.set(deployedUrl, Option.some(local))

    const request = (method: "GET" | "POST") =>
      Effect.gen(function* () {
        const response = yield* Effect.tryPromise((signal) =>
          // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Exercise Bun fetch against workerd with redirect rejection and a shared timeout.
          fetch(new URL("/invoices/42", local), {
            method,
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)])
          })
        )

        const body = yield* Effect.tryPromise(() => response.text())
        assert.strictEqual(response.status, 200, body)

        return body
      })

    assert.strictEqual(yield* request("GET"), "null")
    // Discard the acknowledgement. Only the test observer keeps its digest.
    const expected = yield* request("POST").pipe(Effect.map(digest))
    const read = request("GET").pipe(Effect.flatMap(decode))
    const { run } = yield* read
    assert.strictEqual(digest(run), expected)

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
    assert.strictEqual(existsSync(".alchemy/state/InvoiceExample/packed-example"), false)

    yield* Option.match(yield* Ref.get(deployedUrl), {
      onNone: () => Effect.void,
      onSome: (url) =>
        Effect.acquireUseRelease(
          Effect.sync(() =>
            createConnection({
              host: url.hostname,
              port: Number(url.port),
              signal: AbortSignal.timeout(2_000)
            })
          ),
          (socket) =>
            Effect.tryPromise(() => once(socket, "connect")).pipe(
              Effect.match({
                onFailure: ({ cause }) => assert.include(cause, { code: "ECONNREFUSED" }),
                onSuccess: () => assert.fail("The listener still accepts connections")
              })
            ),
          (socket) => Effect.sync(() => socket.destroy())
        )
    })

    yield* Effect.logInfo("destroy removed stack state and closed the HTTP listener")
  }),
  { timeout: 15_000 }
)
