import { createHook } from "node:async_hooks"
import { execFile } from "node:child_process"
import { mkdir, writeFile, readdir } from "node:fs/promises"
import { resolve } from "node:path"
import { setImmediate } from "node:timers/promises"
import { promisify } from "node:util"
// Finite host/resource qualification. Run with the pinned Node release.
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Clock from "effect/Clock"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Order from "effect/Order"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert } from "vitest"
import { childFailure } from "./Runner.ts"

const evidence = resolve("apps/website/dist/evidence/test-continuation")
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const writeEvidence = Effect.fnUntraced(function* (name: string, value: unknown) {
  const json = yield* encode(value)
  yield* Effect.promise(() => writeFile(resolve(evidence, name), json + "\n"))
})

const parent = Effect.gen(function* () {
  const directory = "apps/website/tests/modernization"
  const entries = yield* Effect.promise(() => readdir(directory))

  const files = Array.sort(
    Array.filter(entries, (file) => /\.(?:unit\.ts|e2e\.ts|browser\.tsx)$/.test(file)),
    Order.String
  )

  const original = [
    "Dashboard.e2e.ts",
    "Docs.unit.ts",
    "Extraction.unit.ts",
    "Field.browser.tsx",
    "StaticAssets.unit.ts",
    "Theme.unit.ts"
  ]

  const laterAdapters = ["DateTime.e2e.ts", "SiteAdapters.e2e.ts"]

  Array.forEach([...original, ...laterAdapters], (file) => {
    assert(files.includes(file), `Missing registered provider test module: ${file}`)
  })

  const smoke = process.argv.includes("--smoke")

  const groups = Boolean.match(smoke, {
    onTrue: () => [["Theme.unit.ts", "Field.browser.tsx", "DateTime.e2e.ts"]],
    onFalse: () => [
      Array.filter(files, (file) => !laterAdapters.includes(file)),
      ...Array.map(laterAdapters, (file) => [file])
    ]
  })

  const results = yield* Effect.forEach(groups, (group, index) =>
    Effect.gen(function* () {
      const partition = Array.map(group, (file) => `${directory}/${file}`)
      const started = yield* Clock.monotonicTimeNanos

      const { stdout, stderr, exitCode, termination } = yield* Effect.tryPromise({
        try: () =>
          promisify(execFile)(process.execPath, [import.meta.filename, "--child", ...partition], {
            timeout: 120_000,
            maxBuffer: 16 * 1024 * 1024
          }),
        catch: childFailure
      }).pipe(
        Effect.match({
          onSuccess: ({ stdout, stderr }) => ({ stdout, stderr, exitCode: 0, termination: null }),
          onFailure: (failure) => {
            const exitCode = Option.getOrNull(
              Option.liftPredicate(failure.code, (code) => typeof code === "number")
            )

            const termination = Boolean.match(!!failure.killed || !!failure.signal || exitCode === null, {
              onTrue: () => failure.error.message,
              onFalse: () => null
            })

            return { stdout: failure.stdout, stderr: failure.stderr, exitCode, termination }
          }
        })
      )

      yield* Effect.promise(() =>
        writeFile(resolve(evidence, `provider-partition-${index}.log`), stdout + stderr)
      )

      const ended = yield* Clock.monotonicTimeNanos

      return {
        partition,
        elapsedMillis: Math.round(Number(ended - started) / 1_000_000),
        exitCode,
        termination,
        resourcesReleased: String.includes(stdout, "PROVIDER_RESOURCES_RELEASED"),
        closeWarning: /close timed out|error during close/.test(stdout + stderr)
      }
    })
  )

  yield* writeEvidence("provider-partitions.json", results)

  assert(
    Array.every(
      results,
      (result) => result.termination === null && result.resourcesReleased && !result.closeWarning
    ),
    "Every complete partition must close resources and exit naturally within the unchanged bound"
  )

  yield* Console.log(
    `All three projects, ${Boolean.match(smoke, { onTrue: () => "smoke", onFalse: () => "every test file" })}: explicit close, resource absence and natural child exit PASS`
  )

  assert(
    Array.every(results, (result) => result.exitCode === 0),
    "Test failures remain failures; inspect provider-partitions.json"
  )
})

const child = Effect.gen(function* () {
  const timers = new Map<number, unknown>()

  const hook = createHook({
    init(id, type, _trigger, resource: unknown) {
      Boolean.match(type === "Timeout", {
        onTrue: () => timers.set(id, resource),
        onFalse: () => undefined
      })
    },
    destroy(id) {
      timers.delete(id)
    }
  }).enable()

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      hook.disable()
    })
  )

  const { createVitest } = yield* Effect.promise(() => import("vitest/node"))

  const selectedFiles = Array.drop(
    Array.dropWhile(process.argv, (arg) => arg !== "--child"),
    1
  )

  assert(selectedFiles.length > 0)

  const outcome = yield* Effect.acquireUseRelease(
    Effect.promise(() =>
      createVitest("test", {
        run: true,
        project: ["website-unit", "website-browser", "website-e2e"],
        reporters: ["default"]
      })
    ),
    (host) =>
      Effect.exit(
        Effect.gen(function* () {
          const result = yield* Effect.promise(() => host.start(selectedFiles))

          assert.deepEqual(
            Array.sort(
              Array.map(result.testModules, (module) => module.moduleId),
              Order.String
            ),
            Array.sort(
              Array.map(selectedFiles, (file) => resolve(file)),
              Order.String
            ),
            "Every selected test module must execute"
          )

          assert.deepEqual(result.unhandledErrors, [])

          Array.forEach(result.testModules, (module) => {
            assert.strictEqual(module.state(), "passed", module.moduleId)
            const tests = [...module.children.allTests()]
            assert(tests.length > 0, `No tests ran in ${module.moduleId}`)

            Array.forEach(tests, (test) => {
              assert.strictEqual(test.result().state, "passed", `${module.moduleId}: ${test.fullName}`)
            })
          })

          assert.strictEqual(process.exitCode ?? 0, 0)
        })
      ),
    (host) => Effect.promise(() => host.close())
  )

  // Two event-loop turns let native close/destroy callbacks complete. No timeout,
  // force-exit, GC, unref or framework warning suppression participates.
  yield* Effect.promise(() => setImmediate())
  yield* Effect.promise(() => setImmediate())
  const resources = Array.filter(process.getActiveResourcesInfo(), (type) => type !== "PipeWrap")
  assert.deepEqual(resources, [])

  Array.forEach(timers.values(), (timer) => {
    assert(typeof timer === "object" && timer !== null && "hasRef" in timer)
    assert(typeof timer.hasRef === "function")
    const referenced: unknown = Reflect.apply(timer.hasRef, timer, [])
    assert.strictEqual(referenced, false)
  })

  yield* writeEvidence(`provider-resources-${process.pid}.json`, {
    resources,
    referencedTimers: 0,
    node: process.version
  })

  yield* Console.log("PROVIDER_RESOURCES_RELEASED")

  return yield* outcome
}).pipe(Effect.scoped)

const main = Effect.gen(function* () {
  yield* Effect.promise(() => mkdir(evidence, { recursive: true }))
  yield* Boolean.match(process.argv.includes("--child"), { onTrue: () => child, onFalse: () => parent })
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone Node entry point owns the provider runtime.
const completion = Effect.runPromise(main)

// oxlint-disable-next-line effect-jobs/no-await -- Node must exit naturally after the provider releases its resources.
await completion
