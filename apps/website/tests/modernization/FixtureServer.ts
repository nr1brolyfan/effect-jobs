import { execFile } from "node:child_process"
import { readFile, mkdtemp, rm, mkdir } from "node:fs/promises"
import { createServer, type RequestListener } from "node:http"
import { resolve } from "node:path"
import { promisify } from "node:util"
import * as Config from "effect/Config"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FiberSet from "effect/FiberSet"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Scope from "effect/Scope"

const playground = resolve(import.meta.dirname, "../../../playground")

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone browser scripts consume these fixtures through Promise APIs.
export const runFixture = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

// Vite's compiler runs in an awaited child, so its compiler services cannot
// outlive a Vitest worker. The parent owns output cleanup on every exit path.
const build = Effect.fnUntraced(function* (entry: string) {
  yield* Effect.promise(() => mkdir(resolve(process.cwd(), ".toolchain"), { recursive: true }))

  return yield* Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(resolve(process.cwd(), ".toolchain/typed-fixture-"))),
    Effect.fnUntraced(function* (directory: string) {
      yield* Effect.promise(() =>
        promisify(execFile)(
          process.execPath,
          [resolve(playground, "tests/fixtures/BuildFixture.ts"), entry, directory],
          { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }
        )
      )

      return {
        script: yield* Effect.promise(() => readFile(resolve(directory, "Fixture.js"))),
        css: yield* Effect.promise(() => readFile(resolve(directory, "Jobs.css")))
      }
    }),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
  )
})

export const buildFixture = (entry: string) => runFixture(build(entry))

// oxlint-disable-next-line typescript/no-restricted-types -- Existing Node fixture listeners may return a rejecting Promise.
type Listener = (...args: Parameters<RequestListener>) => void | Promise<void>

class FixtureRequestFailure extends Data.TaggedError("FixtureRequestFailure")<{
  readonly message: string
  readonly cause: unknown
}> {}

class FixtureAddressFailure extends Data.TaggedError("FixtureAddressFailure")<{
  readonly message: string
}> {}

const start = Effect.fnUntraced(function* (listener: Listener) {
  const scope = yield* Scope.make()
  const release = Scope.close(scope, Exit.void)
  const pending = yield* FiberSet.make().pipe(Effect.provideService(Scope.Scope, scope))
  const run = yield* FiberSet.runtime(pending)()
  const failure = yield* Ref.make(Option.none<FixtureRequestFailure>())

  const server = createServer((request, response) => {
    run(
      Effect.tryPromise({
        // oxlint-disable-next-line no-restricted-globals -- Normalize synchronous and asynchronous Node listeners on the same microtask.
        try: () => Promise.resolve().then(() => listener(request, response)),
        catch: (cause) =>
          new FixtureRequestFailure({
            message: `Fixture request failed: ${request.method ?? "?"} ${request.url ?? "?"}`,
            cause
          })
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* Ref.update(
              failure,
              Option.orElse(() => Option.some(error))
            )

            response.destroy()
          })
        )
      )
    )
  })

  yield* Effect.callback<void, Error>((resume) => {
    server.once("error", (error) => resume(Effect.fail(error)))
    server.listen(0, "127.0.0.1", () => resume(Effect.void))
  }).pipe(Effect.onError(() => release))

  const address = yield* Option.match(
    Option.fromNullishOr(server.address()).pipe(Option.filter((value) => typeof value !== "string")),
    {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void))
        }).pipe(
          Effect.andThen(release),
          Effect.andThen(
            Effect.fail(new FixtureAddressFailure({ message: "Expected an ephemeral TCP fixture listener" }))
          )
        )
    }
  )

  const close = Effect.gen(function* () {
    yield* Effect.callback<void, Error>((resume) => {
      server.close((error) =>
        resume(Option.match(Option.fromNullishOr(error), { onNone: () => Effect.void, onSome: Effect.fail }))
      )

      server.closeAllConnections()
    })

    yield* FiberSet.awaitEmpty(pending)
    yield* Option.match(yield* Ref.get(failure), { onNone: () => Effect.void, onSome: Effect.fail })
  }).pipe(Effect.ensuring(release))

  const closeServer = () => runFixture(close)

  return { origin: `http://127.0.0.1:${address.port}`, close: closeServer }
})

export const serve = (listener: Listener) => runFixture(start(listener))

export const launch = () =>
  runFixture(
    Effect.gen(function* () {
      const { chromium } = yield* Effect.promise(() => import("@playwright/test"))
      const path = yield* Config.option(Config.String("UI_CHROMIUM_PATH"))

      return yield* Effect.promise(() =>
        chromium.launch({
          headless: true,
          ...Option.match(path, {
            onNone: () => ({}),
            onSome: (executablePath) => ({ executablePath })
          })
        })
      )
    })
  )

export const serveFixture = (entry: string, mount: "fixture" | "jobs" = "fixture") =>
  runFixture(
    Effect.gen(function* () {
      const { script, css } = yield* build(entry)
      const root = { fixture: '<div id="fixture"></div>', jobs: '<main id="jobs"></main>' }[mount]

      return yield* start((request, response) => {
        const path = new URL(request.url ?? "/", "http://localhost").pathname

        const asset = Match.value(path).pipe(
          Match.when("/Fixture.js", () => ({ type: "text/javascript", body: script })),
          Match.when("/Jobs.css", () => ({ type: "text/css", body: css })),
          Match.orElse(() => ({
            type: "text/html",
            body:
              '<!doctype html><html lang="en"><head><title>Typed component fixture</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/Jobs.css"></head><body>' +
              root +
              '<script type="module" src="/Fixture.js"></script></body></html>'
          }))
        )

        response.setHeader("Content-Type", asset.type)
        response.end(asset.body)
      })
    })
  )
