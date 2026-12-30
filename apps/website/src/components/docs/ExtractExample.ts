// Build-time source-file FFI: snippets are never separately maintained copies.
import { readFile, realpath } from "node:fs/promises"
import { resolve, relative, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as String from "effect/String"

class ExampleExtractionError extends Data.TaggedError("ExampleExtractionError")<{
  readonly message: string
}> {}

const requireExample = (valid: boolean, message: string) =>
  Effect.when(Effect.fail(new ExampleExtractionError({ message })), Effect.succeed(!valid))

const readRegion = Effect.fnUntraced(function* (source: string, region: string) {
  yield* requireExample(/^[A-Za-z][A-Za-z0-9_-]*$/.test(region), "Invalid example region")

  const lines = String.split(String.replaceAll(source, "\r\n", "\n"), "\n")

  const marker = (name: string) => {
    const matches = Array.filter(
      Array.makeBy(lines.length, (index) => index),
      (index) => String.trim(lines[index] ?? "") === name
    )

    return Option.filter(Array.head(matches), () => matches.length === 1)
  }

  const bounds = Option.gen(function* () {
    const first = yield* marker("// #region " + region)
    const last = yield* marker("// #endregion " + region)

    return { first, last }
  }).pipe(Option.filter(({ first, last }) => last > first))

  const { first, last } = yield* Effect.fromOption(
    bounds,
    () =>
      new ExampleExtractionError({
        message: "Example region must have one ordered matching marker pair: " + region
      })
  )

  return Array.join(Array.drop(Array.take(lines, last), first + 1), "\n")
})

const regionText = (source: string, region?: string) =>
  Option.match(Option.fromUndefinedOr(region), {
    onNone: () => Effect.succeed(source),
    onSome: (name) => readRegion(source, name)
  })

export const extractRegion = (source: string, region?: string) =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Synchronous source consumers require text or a marker error.
  Effect.runSync(regionText(source, region))

export const loadExample = Effect.fnUntraced(function* (
  sourcePath: string,
  region?: string,
  examplesDirectory?: URL
) {
  yield* requireExample(
    typeof sourcePath === "string" && String.endsWith(sourcePath, ".ts") && !isAbsolute(sourcePath),
    "Example sourcePath must be a relative TypeScript path"
  )

  const directory = yield* Effect.fromOption(
    Option.fromUndefinedOr(examplesDirectory),
    () => new ExampleExtractionError({ message: "Example root is required" })
  )

  const root = yield* Effect.promise(() => realpath(fileURLToPath(directory)))
  const file = yield* Effect.promise(() => realpath(resolve(root, sourcePath)))
  const local = relative(root, file)

  yield* requireExample(
    local !== ".." && !String.startsWith(local, "../") && !isAbsolute(local),
    "Example sourcePath escapes examples/docs"
  )

  return yield* regionText(yield* Effect.promise(() => readFile(file, "utf8")), region)
})

export const extractExample = (sourcePath: string, region?: string, examplesDirectory?: URL) =>
  // oxlint-disable-next-line effect-jobs/no-run-effect -- Astro and standalone extraction checks consume this Promise API.
  Effect.runPromise(loadExample(sourcePath, region, examplesDirectory))

// Longest common subsequence keeps unchanged lines unmarked, including repeats.
// Both stages come from checked canonical regions; no display-only source copy.
export const addedLines = (before: string, after: string) => {
  const previous = String.split(before, "\n")
  const current = String.split(after, "\n")
  const columns = Array.map(current, (line, j) => ({ line, j }))

  const lengths = Array.scanRight(previous, Array.empty<number>(), (below, old) =>
    Array.scanRight(columns, 0, (right, { line, j }) =>
      Boolean.match(old === line, {
        onTrue: () => 1 + (below[j + 1] ?? 0),
        onFalse: () => Math.max(below[j] ?? 0, right)
      })
    )
  )

  const lengthAt = (i: number, j: number) => lengths[i]?.[j] ?? 0

  const steps = Array.unfold({ i: 0, j: 0 }, ({ i, j }) =>
    Option.liftPredicate({ i, j }, () => i < previous.length && j < current.length).pipe(
      Option.map(() => {
        const same = previous[i] === current[j]
        const skipOld = lengthAt(i + 1, j) >= lengthAt(i, j + 1)

        return [
          Option.liftPredicate(j, () => same),
          { i: i + Number(same || skipOld), j: j + Number(same || !skipOld) }
        ] as const
      })
    )
  )

  const unchanged = new Set(Array.getSomes(steps))

  return Array.map(
    Array.filter(columns, ({ line, j }) => !unchanged.has(j) && String.trim(line) !== ""),
    ({ j }) => j + 1
  )
}
