import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as String from "effect/String"
import { assert, expect } from "vitest"
import { runQualification } from "./Runner.js"

it.live("ordinary child exits retain numeric status and both output streams", () =>
  Effect.gen(function* () {
    const name = `runner-exit-${randomUUID()}`
    const log = resolve("apps/website/dist/evidence/test-continuation", `${name}.log`)

    yield* Effect.acquireUseRelease(
      Effect.promise(() => mkdtemp(resolve(tmpdir(), "qualification-exit-"))),
      (directory) =>
        Effect.gen(function* () {
          const entry = resolve(directory, "exit.mjs")

          yield* Effect.promise(() =>
            writeFile(entry, 'console.log("out"); console.error("err"); process.exitCode = 1')
          )

          expect(yield* Effect.promise(() => runQualification(name, entry))).toStrictEqual({
            exitCode: 1,
            stdout: "out\n",
            stderr: "err\n"
          })

          assert.strictEqual(yield* Effect.promise(() => readFile(log, "utf8")), "out\nerr\n")
        }),
      (directory) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => rm(log, { force: true }))
          yield* Effect.promise(() => rm(directory, { recursive: true, force: true }))
        })
    )
  })
)

it.live("timeout and spawn failures identify the child and leave actionable logs", () =>
  Effect.gen(function* () {
    const name = `runner-infrastructure-${randomUUID()}`
    const log = resolve("apps/website/dist/evidence/test-continuation", `${name}.log`)

    yield* Effect.acquireUseRelease(
      Effect.promise(() => mkdtemp(resolve(tmpdir(), "qualification-infrastructure-"))),
      (directory) =>
        Effect.gen(function* () {
          const entry = resolve(directory, "hang.mjs")

          yield* Effect.promise(() =>
            writeFile(entry, 'console.log("started"); console.error("waiting"); setInterval(() => {}, 1_000)')
          )

          const timeout = 1_000
          const timedOut = `${name}: ${process.execPath} ${entry}: timed out after ${timeout} ms (sent SIGTERM); see ${log}`

          yield* Effect.promise(() =>
            expect(runQualification(name, entry, process.env, { timeout })).rejects.toSatisfy(
              (error: unknown) => {
                assert(error instanceof Error)
                assert.strictEqual(error.message, timedOut)
                assert(error.cause instanceof Error && "signal" in error.cause)
                assert.strictEqual(error.cause.signal, "SIGTERM")

                return true
              }
            )
          )

          const timeoutLog = yield* Effect.promise(() => readFile(log, "utf8"))
          assert(String.includes(timeoutLog, timedOut))
          assert(String.endsWith(timeoutLog, "started\nwaiting\n"))

          const executable = resolve(directory, "missing-node")
          const spawnFailed = `${name}: ${executable} ${entry}: ENOENT; see ${log}`

          yield* Effect.promise(() =>
            expect(runQualification(name, entry, process.env, { executable })).rejects.toSatisfy(
              (error: unknown) => {
                assert(error instanceof Error)
                assert.strictEqual(error.message, spawnFailed)
                assert(error.cause instanceof Error && "code" in error.cause)
                assert.strictEqual(error.cause.code, "ENOENT")

                return true
              }
            )
          )

          assert(String.includes(yield* Effect.promise(() => readFile(log, "utf8")), spawnFailed))
        }),
      (directory) =>
        Effect.gen(function* () {
          yield* Effect.promise(() => rm(log, { force: true }))
          yield* Effect.promise(() => rm(directory, { recursive: true, force: true }))
        })
    )
  })
)
