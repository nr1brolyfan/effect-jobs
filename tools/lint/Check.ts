import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { Array, Console, Effect, Order, Record, Schema, String } from "effect"

const Diagnostic = Schema.Struct({
  filename: Schema.String,
  code: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("oxlint"))),
  message: Schema.String,
  labels: Schema.NonEmptyArray(
    Schema.Struct({ span: Schema.Struct({ line: Schema.Int, column: Schema.Int }) })
  )
})

const decode = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ diagnostics: Schema.Array(Diagnostic) }))
)

const targets = {
  core: ["src", "tests", "scripts"],
  apps: ["apps", "packages/playground-contracts", "tools/lint", "vite.config.ts"]
}

// Keep the line number out of the identity: an unrelated insertion above a finding is harmless.
// Include the column and occurrence so a second copy cannot spend the same exception.
export const identify = (
  diagnostics: ReadonlyArray<typeof Diagnostic.Type>,
  read: (path: string) => string
) =>
  Array.flatMap(Record.toEntries(Array.groupBy(diagnostics, (d) => d.filename)), ([file, issues]) => {
    const lines = String.split(read(file), /\r?\n/)

    const groups = Array.groupBy(issues, ({ labels, code }) => {
      const { line, column } = labels[0].span

      const hash = createHash("sha256")
        .update(`${column}:${lines[line - 1] ?? ""}`)
        .digest("hex")

      return `${file} ${code} ${String.slice(hash, 0, 16)}`
    })

    return Array.flatMap(Record.toEntries(groups), ([key, matches]) =>
      Array.map(matches, (diagnostic, index) => ({ key: `${key}:${index}`, diagnostic }))
    )
  })

type Finding = ReturnType<typeof identify>[number]

export const snapshot = (findings: ReadonlyArray<Finding>) => {
  const groups = Array.groupBy(findings, ({ diagnostic: d }) => `${d.filename} ${d.code}`)

  return Array.join(
    Array.sort(
      Array.map(Record.toEntries(groups), ([prefix, entries]) => {
        const ids = Array.map(entries, ({ key }) => String.slice(key, prefix.length + 1))

        return `${prefix} ${Array.join(Array.sort(ids, Order.String), " ")}\n`
      }),
      Order.String
    ),
    ""
  )
}

export const additions = (previous: string, findings: ReadonlyArray<Finding>) => {
  const known = new Set(
    Array.flatMap(String.split(previous, /\r?\n/), (row) => {
      const [file, rule, ...ids] = String.split(row, " ")

      return Array.map(ids, (id) => `${file} ${rule} ${id}`)
    })
  )

  // Migrated suites must stay clean even if someone manually adds an entry.
  return Array.filter(
    findings,
    ({ key, diagnostic }) => /\.(test|unit|e2e)\.[cm]?[jt]sx?$/.test(diagnostic.filename) || !known.has(key)
  )
}

const when = (condition: boolean) => Effect.when(Effect.succeed(condition))

const check = Effect.gen(function* () {
  const scope = yield* Schema.decodeUnknownEffect(Schema.Literals(["core", "apps"]))(process.argv[2])
  const path = new URL(`./legacy-${scope}.txt`, import.meta.url)
  const previous = readFileSync(path, "utf8")

  const result = spawnSync(
    "node_modules/.bin/effect-tsgo",
    ["vp", "lint", "--deny-warnings", "--format=json", ...targets[scope]],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] }
  )

  yield* Effect.fail(result.error?.message ?? `Oxlint stopped: ${result.signal ?? "unexpected status"}`).pipe(
    when(result.error !== undefined || (result.status !== 0 && result.status !== 1))
  )

  const { diagnostics } = yield* decode(result.stdout)

  yield* Effect.fail("Oxlint failed without diagnostics").pipe(
    when(result.status !== 0 && diagnostics.length === 0)
  )

  const findings = identify(diagnostics, (file) => readFileSync(file, "utf8"))
  const added = additions(previous, findings)

  yield* Effect.forEach(added, ({ diagnostic: d }) => {
    const { line, column } = d.labels[0].span

    return Console.error(`${d.filename}:${line}:${column} ${d.code}: ${d.message}`)
  })

  yield* Effect.fail(`${added.length} new lint findings`).pipe(when(added.length > 0))

  const current = snapshot(findings)
  const prune = process.argv[3] === "--prune"

  yield* Effect.fail(`Remove resolved findings with node tools/lint/Check.ts ${scope} --prune`).pipe(
    when(current !== previous && !prune)
  )

  yield* Effect.sync(() => writeFileSync(path, current)).pipe(when(current !== previous && prune))
  yield* Console.log(`${scope}: no new lint findings (${findings.length} remaining)`)
})

// oxlint-disable-next-line effect-jobs/no-run-effect -- Node invokes this synchronous CI entry point.
Effect.runSync(check.pipe(when(import.meta.main)))
