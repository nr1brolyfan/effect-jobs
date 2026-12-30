import { execFile } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { promisify } from "node:util"
import * as Boolean from "effect/Boolean"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"

class QualificationFailure extends Data.TaggedError("QualificationFailure")<{
  readonly message: string
  readonly cause: Error | undefined
}> {}

const field = (error: Error, key: string, fallback?: unknown) =>
  Boolean.match(key in error, {
    onTrue: (): unknown => Reflect.get(error, key),
    onFalse: () => fallback
  })

export const childFailure = (error: unknown) => {
  const invalid = (): never => {
    // oxlint-disable-next-line effect-jobs/no-throw -- The synchronous child-process adapter must rethrow unrecognized values by identity.
    throw error
  }

  return Match.value(error).pipe(
    Match.when(Predicate.isError, (cause) =>
      Match.value({
        code: field(cause, "code"),
        signal: field(cause, "signal"),
        killed: field(cause, "killed"),
        stdout: field(cause, "stdout", ""),
        stderr: field(cause, "stderr", "")
      }).pipe(
        Match.when(
          {
            code: (value: unknown) => value == null || typeof value === "number" || typeof value === "string",
            signal: (value: unknown) => value == null || typeof value === "string",
            killed: (value: unknown) => value === undefined || typeof value === "boolean",
            stdout: Predicate.isString,
            stderr: Predicate.isString
          },
          (fields) => ({ error: cause, ...fields })
        ),
        Match.orElse(invalid)
      )
    ),
    Match.orElse(invalid)
  )
}

const qualify = Effect.fnUntraced(function* (
  name: string,
  entry: string,
  env: NodeJS.ProcessEnv,
  options: {
    readonly executable?: string
    readonly timeout?: number
  } = {}
) {
  const { executable = process.execPath, timeout = 85_000 } = options
  const directory = resolve("apps/website/dist/evidence/test-continuation")
  yield* Effect.promise(() => mkdir(directory, { recursive: true }))
  const log = resolve(directory, `${name}.log`)

  const execution = promisify(execFile)(executable, [entry], {
    env,
    timeout,
    maxBuffer: 32 * 1024 * 1024
  })

  const { stdout, stderr, exitCode, failure } = yield* Effect.tryPromise({
    try: () => execution,
    catch: childFailure
  }).pipe(
    Effect.match({
      onSuccess: (output) => ({ ...output, exitCode: 0, failure: undefined }),
      onFailure: (failure) => {
        return { stdout: failure.stdout, stderr: failure.stderr, exitCode: failure.code, failure }
      }
    })
  )

  return yield* Match.value(exitCode).pipe(
    Match.when(
      (code): code is number => typeof code === "number" && !execution.child.killed,
      (code) =>
        Effect.promise(() => writeFile(log, stdout + stderr)).pipe(
          Effect.as({ exitCode: code, stdout, stderr })
        )
    ),
    Match.orElse(() =>
      Effect.gen(function* () {
        const reason = Match.value(exitCode).pipe(
          Match.when(Predicate.isString, (code) => code),
          Match.orElse(() =>
            Boolean.match(execution.child.killed, {
              onTrue: () => `timed out after ${timeout} ms (sent SIGTERM)`,
              onFalse: () => `terminated by ${failure?.signal ?? "unknown signal"}`
            })
          )
        )

        const message = `${name}: ${executable} ${entry}: ${reason}; see ${log}`

        const detail = Option.match(Option.fromNullishOr(failure), {
          onNone: () => "",
          onSome: (value) => `${value.error.message}\n`
        })

        yield* Effect.promise(() => writeFile(log, `${message}\n${detail}${stdout}${stderr}`))

        return yield* Effect.fail(new QualificationFailure({ message, cause: failure?.error }))
      })
    )
  )
})

export const runQualification = (
  name: string,
  entry: string,
  env = process.env,
  options?: Parameters<typeof qualify>[3]
) =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Standalone qualification scripts await this child-process adapter.
  Effect.runPromise(qualify(name, entry, env, options))
