import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from "node:fs"
import { resolve } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import { assert } from "vitest"

const base = resolve(".toolchain/observability")
const receipt = Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ status: Schema.Literal("PASS") })))
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))
const optional = (name: string) => Config.option(Config.String(name)).pipe(Effect.map(Option.getOrUndefined))

const main = Effect.gen(function* () {
  const requested = yield* optional("OBS_OUTPUT")
  const OBS_SOURCE = yield* optional("OBS_SOURCE")

  yield* Effect.sync(() => mkdirSync(base, { recursive: true })).pipe(
    Effect.when(Effect.succeed(!requested || !!OBS_SOURCE))
  )

  const output = Option.fromNullishOr(requested).pipe(
    Option.filter((path) => !!path),
    Option.match({ onSome: (path) => resolve(path), onNone: () => mkdtempSync(resolve(base, "run-")) })
  )

  mkdirSync(output, { recursive: true })
  assert.strictEqual(readdirSync(output).length, 0, "Use a fresh evidence directory")
  yield* Console.log(`Telemetry evidence: ${output}`)
  const PATH = yield* optional("PATH")
  const TMPDIR = yield* optional("TMPDIR")
  const OBS_PACKED = yield* optional("OBS_PACKED")
  const OBS_CONSUMER_ROOT = yield* optional("OBS_CONSUMER_ROOT")
  assert(!OBS_PACKED || (OBS_CONSUMER_ROOT && !OBS_SOURCE))
  const completed = yield* Ref.make<ReadonlyArray<string>>([])

  const probes = Effect.gen(function* () {
    // Preserve the consumer loader and the relative depth of source imports.
    const prefix = Option.fromNullishOr(OBS_PACKED && OBS_CONSUMER_ROOT).pipe(
      Option.filter((root) => !!root),
      Option.map((root) => resolve(root, ".observability-")),
      Option.orElse(() =>
        Option.fromNullishOr(OBS_SOURCE).pipe(
          Option.filter((source) => !!source),
          Option.map(() => resolve(base, "source-"))
        )
      )
    )

    const directory = yield* Option.match(prefix, {
      onNone: () => Effect.succeed(import.meta.dirname),
      onSome: (path) =>
        Effect.gen(function* () {
          const fixture = yield* Effect.acquireRelease(
            Effect.sync(() => mkdtempDisposableSync(path)),
            (fixture) => Effect.sync(() => fixture.remove())
          )

          const library = Boolean.match(!!OBS_SOURCE, {
            onTrue: () => "Source.ts",
            onFalse: () => "Library.ts"
          })

          copyFileSync(resolve(import.meta.dirname, library), resolve(fixture.path, "Library.ts"))

          yield* Effect.forEach(
            ["Probe.ts", "BoundedSink.ts", "Consumer.ts", "Sustained.ts"],
            (name) =>
              Effect.sync(() =>
                copyFileSync(resolve(import.meta.dirname, name), resolve(fixture.path, name))
              ),
            { discard: true }
          )

          return fixture.path
        })
    })

    const runtimes = Boolean.match(!!OBS_SOURCE, { onTrue: () => ["bun"], onFalse: () => ["node", "bun"] })

    yield* Effect.forEach(
      runtimes,
      (runtime) =>
        Effect.forEach(
          ["Consumer", "Sustained"],
          Effect.fnUntraced(function* (probe) {
            const file = `${runtime}-${probe}.json`
            const target = resolve(output, file)

            const result = spawnSync(runtime, [resolve(directory, `${probe}.ts`)], {
              env: { PATH, TMPDIR, OBS_SOURCE, OBS_PACKED, OBS_CONSUMER_ROOT, OBS_RECEIPT: target },
              stdio: "inherit",
              timeout: 30_000,
              killSignal: "SIGKILL"
            })

            assert.isUndefined(result.error, result.error?.message)
            assert.strictEqual(result.status, 0, `${runtime} ${probe}: ${result.signal ?? "nonzero exit"}`)
            yield* receipt(readFileSync(target, "utf8"))
            yield* Ref.update(completed, Array.append(file))
          }),
          { discard: true }
        ),
      { discard: true }
    )
  })

  yield* probes.pipe(
    Effect.scoped,
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        const status = Boolean.match(Exit.isSuccess(exit), { onTrue: () => "PASS", onFalse: () => "FAIL" })
        const body = yield* encode({ status, completed: yield* Ref.get(completed) }).pipe(Effect.orDie)
        writeFileSync(resolve(output, "receipt.json"), body)
      })
    )
  )
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Synchronous CLI propagates failures after recording evidence and disposing fixtures.
Effect.runSync(main)
