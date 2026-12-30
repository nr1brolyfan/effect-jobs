import { spawn } from "node:child_process"
import { once } from "node:events"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { chromium, type Page } from "@playwright/test"
import { assert } from "chai"
import * as Config from "effect/Config"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as String from "effect/String"

class PreviewOutputError extends Data.TaggedError("PreviewOutputError")<{ readonly cause: unknown }> {
  override readonly message = "Failed reading preview output"
}

// Each qualification owns a fresh loopback port, Bun process and browser.
export const withPreview = (test: (page: Page, origin: string) => Effect.Effect<void>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const PATH = Option.getOrUndefined(yield* Config.option(Config.String("PATH")))
      const TMPDIR = Option.getOrUndefined(yield* Config.option(Config.String("TMPDIR")))

      const { child, lines } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = spawn(
            "bun",
            [
              "--no-env-file",
              resolve(import.meta.dirname, "../../../playground-worker/hosting/Main.ts"),
              "--disposable"
            ],
            {
              stdio: ["ignore", "pipe", "inherit"],
              env: { PATH, TMPDIR }
            }
          )

          const closed = once(child, "close")
          const lines = createInterface({ input: child.stdout })

          return { child, lines, closed }
        }),
        ({ child, lines, closed }) =>
          Effect.promise(() => {
            lines.close()
            child.kill()

            return closed
          })
      )

      yield* Effect.forkScoped(
        Effect.delay(
          Effect.sync(() => child.kill()),
          30000
        )
      )

      const origin = yield* Stream.fromAsyncIterable(
        lines,
        (cause) => new PreviewOutputError({ cause })
      ).pipe(
        Stream.map((line) => String.match(line, /http:\/\/127\.0\.0\.1:\d+/)),
        Stream.filter(Option.isSome),
        Stream.map((match) => match.value[0]),
        Stream.runHead,
        Effect.map(Option.getOrUndefined)
      )

      assert.ok(origin, "Local preview failed to start")

      const browser = yield* Effect.acquireRelease(
        Effect.promise(() => chromium.launch()),
        (browser) => Effect.promise(() => browser.close())
      )

      const page = yield* Effect.promise(() => browser.newPage())
      const errors = MutableRef.make<ReadonlyArray<string>>([])
      page.setDefaultTimeout(7500)
      page.on("pageerror", (error) => MutableRef.update(errors, (messages) => [...messages, error.message]))
      yield* test(page, origin)
      assert.deepStrictEqual(MutableRef.get(errors), [])
    })
  )
