import { spawn } from "node:child_process"
import { once } from "node:events"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { text } from "node:stream/consumers"
import { assert } from "chai"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as HashMap from "effect/HashMap"
import * as HashSet from "effect/HashSet"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import * as Disposable from "../../../tests/runtime/Database.ts"
import { DeliverInvoice } from "../src/Domain.js"

const root = resolve(import.meta.dirname, "..")
const decode = Schema.decodeEffect(Schema.fromJsonString(DeliverInvoice.input))

const qualify = Effect.gen(function* () {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "effect-jobs-hyperdrive-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
  )

  const service = yield* Effect.acquireRelease(Effect.sync(Disposable.postgres), (db) =>
    Effect.sync(db.close)
  )

  const requests = yield* Ref.make(HashMap.empty<string, { readonly body: string; readonly count: number }>())
  const redirects = yield* Ref.make(HashSet.empty<string>())
  const forwarded = yield* Ref.make(0)
  const failure = yield* Ref.make<unknown>(undefined)

  const deliver = Effect.fnUntraced(function* (request: IncomingMessage, response: ServerResponse) {
    const key = request.headers["idempotency-key"]
    assert.ok(typeof key === "string" && key.length > 0)
    assert.strictEqual(request.method, "POST")
    const body = yield* Effect.tryPromise(() => text(request))
    const input = yield* decode(body)

    const count = yield* Ref.modify(requests, (entries) => {
      const next = Option.match(HashMap.get(entries, key), {
        onNone: () => 1,
        onSome: (previous) => {
          assert.strictEqual(previous.body, body)

          return previous.count + 1
        }
      })

      return [next, HashMap.set(entries, key, { body, count: next })]
    })

    yield* Boolean.match(String.startsWith(input.invoiceId, "redirect-"), {
      onTrue: () =>
        Effect.gen(function* () {
          yield* Ref.update(redirects, HashSet.add(input.invoiceId))

          const status = Boolean.match(input.invoiceId === "redirect-303", {
            onTrue: () => 303,
            onFalse: () => 307
          })

          response.writeHead(status, { location: "/forwarded" }).end()
        }),
      // The provider accepted the first attempt but the response is inconclusive.
      onFalse: () =>
        Effect.sync(() => {
          const status = Boolean.match(input.invoiceId === "invoice-a" && count === 1, {
            onTrue: () => 503,
            onFalse: () => 204
          })

          response.writeHead(status).end()
        })
    })
  })

  const context = yield* Effect.context<never>()

  const receive = (request: IncomingMessage, response: ServerResponse) => {
    const handle = Boolean.match(request.url === "/deliver", {
      onTrue: () => deliver(request, response),
      onFalse: () =>
        Effect.gen(function* () {
          yield* Ref.update(forwarded, Number.increment)
          response.writeHead(400).end()
        })
    })

    const respond = Effect.catchCause(handle, (cause) =>
      Effect.gen(function* () {
        yield* Ref.set(failure, cause)
        response.writeHead(500).end()
      })
    )

    // oxlint-disable-next-line effect-jobs/no-run-effect -- Node invokes this listener outside the qualification fiber.
    Effect.runForkWith(context)(respond)
  }

  const provider = yield* Effect.acquireRelease(
    Effect.sync(() => createServer(receive)),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections()
        server.close()
      })
  )

  provider.listen(0, "127.0.0.1")
  yield* Effect.tryPromise(() => once(provider, "listening"))
  const address = provider.address()
  assert.ok(address && typeof address !== "string")
  const home = join(directory, "home")
  mkdirSync(home)
  mkdirSync(join(directory, "tmp"))
  symlinkSync(join(root, "node_modules"), join(directory, "node_modules"))

  yield* Effect.forEach(
    ["package.json", "alchemy.run.ts", "src", "tests/Qualification.ts"],
    (file) =>
      Effect.sync(() => {
        cpSync(join(root, file), join(directory, file), { recursive: true })
      }),
    { discard: true }
  )

  const test = spawn(
    "timeout",
    [
      "--kill-after=5s",
      "75s",
      "bun",
      "--no-env-file",
      "node_modules/@alchemy.run/test/bin/alchemy-test.ts",
      "--concurrency",
      "1",
      "--retry",
      "0",
      "tests/Qualification.ts"
    ],
    {
      cwd: directory,
      env: {
        PATH: Option.getOrUndefined(yield* Config.option(Config.String("PATH"))),
        TMPDIR: join(directory, "tmp"),
        HOME: home,
        CI: "true",
        ALCHEMY_TEST_DEV: "true",
        ALCHEMY_TELEMETRY_DISABLED: "1",
        EXAMPLE_DATABASE_URL: service.childUrl(),
        EXAMPLE_PROVIDER_URL: `http://127.0.0.1:${address.port}/deliver`
      },
      stdio: ["ignore", "inherit", "inherit"]
    }
  )

  const code: unknown = (yield* Effect.tryPromise(() => once(test, "exit")))[0]
  const entries = yield* Ref.get(requests)
  assert.strictEqual(yield* Ref.get(failure), undefined)
  assert.strictEqual(code, 0)
  assert.strictEqual(HashMap.size(entries), 5)
  assert.strictEqual(yield* Ref.get(forwarded), 0)
  assert.deepEqual(new Set(yield* Ref.get(redirects)), new Set(["redirect-303", "redirect-307"]))

  const expected = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.String.check(Schema.isUUID(4)), Schema.String])))
  )(readFileSync(join(directory, "expected.json"), "utf8"))

  assert.strictEqual(new Map(expected).size, HashMap.size(entries))

  yield* Effect.forEach(
    expected,
    ([id, invoice]) =>
      Effect.gen(function* () {
        const request = Option.getOrUndefined(HashMap.get(entries, id))
        assert.ok(request)
        const data = yield* decode(request.body)
        assert.strictEqual(data.invoiceId, invoice)

        assert.strictEqual(
          data.tenantId,
          Boolean.match(invoice === "invoice-b", { onTrue: () => "tenant-b", onFalse: () => "tenant-a" })
        )

        assert.strictEqual(
          request.count,
          Boolean.match(data.invoiceId === "invoice-a", { onTrue: () => 2, onFalse: () => 1 })
        )
      }),
    { discard: true }
  )
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- The standalone qualification process owns this scope.
const completed = Effect.runPromise(Effect.scoped(qualify))

// oxlint-disable-next-line effect-jobs/no-await -- Keep the CLI alive through cleanup and propagate failures to its exit status.
await completed
