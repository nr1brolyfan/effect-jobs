import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { posix } from "node:path"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import * as ts from "typescript/unstable/ast"
import { assert } from "vitest"
import manifest from "../package.json" with { type: "json" }
import { parseImports, type Source } from "./release-imports.ts"

// Each row can depend on earlier layers. Adapters only meet at composition roots.
const layers = {
  codec: [],
  domain: [],
  uuid: [],
  store: ["domain"],
  core: ["domain", "store", "codec", "uuid"],
  queries: ["domain", "store"],
  client: ["domain", "store"],
  engine: ["domain", "store", "codec", "client", "queries", "uuid"],
  memory: ["domain", "store", "client", "queries"],
  testing: ["store", "engine", "memory"],
  drizzle: ["domain", "store", "queries"],
  connection: ["domain", "store", "client", "engine", "queries", "drizzle"],
  postgres: ["domain", "store", "queries", "connection", "drizzle"],
  sqlite: ["domain", "store", "queries", "connection", "drizzle"],
  alchemy: ["domain", "store", "core", "sqlite"],
  cli: ["core"],
  workflow: ["domain", "store", "core"]
} as const

type Layer = keyof typeof layers

const moduleLayer = Match.type<string>().pipe(
  Match.whenOr("JobPayload.ts", "JobPayloadCodec.ts", () => "codec" as const),
  Match.when("index.ts", () => "core" as const),
  Match.when("core/Store.ts", () => "store" as const),
  Match.when("core/Uuid.ts", () => "uuid" as const),
  Match.when("storage/Client.ts", () => "client" as const),
  Match.when("storage/Queries.ts", () => "queries" as const),
  Match.when("storage/Memory.ts", () => "memory" as const),
  Match.when("TestJobs.ts", () => "testing" as const),
  Match.when("drizzle/Connection.ts", () => "connection" as const),
  Match.whenOr("drizzle/PostgresTables.ts", "Postgres.ts", () => "postgres" as const),
  Match.whenOr("drizzle/SqliteTables.ts", "Sqlite.ts", () => "sqlite" as const),
  Match.when("Alchemy.ts", () => "alchemy" as const),
  Match.when("Cli.ts", () => "cli" as const),
  Match.when("WorkflowJob.ts", () => "workflow" as const),
  Match.when(
    (name) =>
      /^core\/(Cleanup|Diagnostics|Errors|Model|Operation|Policy|Retry|Schedule|Telemetry|Time)\.ts$/.test(
        name
      ),
    () => "domain" as const
  ),
  Match.when(String.startsWith("core/"), () => "core" as const),
  Match.when(String.startsWith("internal/codec/"), () => "codec" as const),
  Match.when(String.startsWith("storage/"), () => "engine" as const),
  Match.when(String.startsWith("drizzle/"), () => "drizzle" as const),
  Match.orElse((name) => assert.fail(`Classify new library module src/${name}`))
)

const classify = (file: string): Layer => moduleLayer(String.slice(file, "src/".length))

const peers: Partial<Record<Layer, ReadonlyArray<string>>> = {
  uuid: ["effect/crypto/SecureRandom"],
  cli: ["effect/cli/Argument", "effect/cli/Command", "effect/cli/Flag"],
  workflow: [
    "effect/workflow/Activity",
    "effect/workflow/DurableDeferred",
    "effect/workflow/Workflow",
    "effect/workflow/WorkflowEngine"
  ],
  connection: ["effect/sql/SqlClient", "effect/sql/SqlError"],
  drizzle: ["drizzle-orm", "effect/sql/SqlError"],
  postgres: ["drizzle-orm", "drizzle-orm/pg-core", "drizzle-orm/postgres/effect"],
  sqlite: [
    "drizzle-orm",
    "drizzle-orm/effect-core",
    "drizzle-orm/sqlite-core",
    "drizzle-orm/sqlite-core/effect"
  ],
  alchemy: ["alchemy/Callback", "alchemy/RuntimeContext"]
}

const checkLibrary = (file: string, from: Layer, specifier: string, sources: ReadonlySet<string>) => {
  const edge = `${file} (${from}) -> ${specifier}`

  Boolean.match(String.startsWith(specifier, "."), {
    onFalse: () =>
      assert(
        specifier === "effect" ||
          /^effect\/[A-Z]\w*$/.test(specifier) ||
          Array.contains(peers[from] ?? [], specifier),
        `Forbidden dependency: ${edge}`
      ),
    onTrue: () => {
      const path = posix.join(posix.dirname(file), specifier)
      assert(String.startsWith(path, "src/") && sources.has(path), `Invalid internal import: ${edge}`)
      const to = classify(path)
      const allowed: ReadonlyArray<Layer> = layers[from]
      assert(from === to || Array.contains(allowed, to), `Forbidden layer dependency: ${edge} (${to})`)

      assert(
        from !== "client" || Array.contains(["src/core/Errors.ts", "src/core/Store.ts"], path),
        `Transaction client depends on domain logic: ${edge}`
      )

      assert(
        from !== "queries" ||
          /^src\/core\/(Diagnostics|Errors|Model|Operation|Schedule|Store|Time)\.ts$/.test(path),
        `Query contract depends on implementation: ${edge}`
      )
    }
  })
}

const member = Match.type<ts.Node>().pipe(
  Match.when(ts.isElementAccessExpression, (node) =>
    Option.liftPredicate(node.argumentExpression, ts.isStringLiteralLikeNode)
  ),
  Match.whenOr(ts.isImportSpecifier, ts.isBindingElement, (node) => named(node.propertyName ?? node.name)),
  Match.whenOr(
    ts.isPropertyAccessExpression,
    ts.isPropertySignatureDeclaration,
    ts.isMethodSignatureDeclaration,
    (node) => named(node.name)
  ),
  Match.orElse(() => Option.none())
)

function named(value: ts.Node | undefined) {
  return Option.fromNullishOr(value).pipe(
    Option.filter((name) => ts.isIdentifier(name) || ts.isStringLiteral(name))
  )
}

const inspect = (filename: string, node: ts.Node) => {
  Option.map(member(node), ({ text }) => {
    assert(
      !/^src\/(storage\/Queries|Postgres|Sqlite|drizzle\/(?!Connection\.))/.test(filename) ||
        !Array.contains(["transaction", "withTransaction", "begin", "commit", "rollback", "savepoint"], text),
      `${filename}: ${text} belongs to the transaction client`
    )

    const test =
      /\.(test|spec|integration|runtime|unit|e2e|browser)\.[cm]?[jt]sx?$/.test(filename) ||
      filename === "tests/runtime/Storage.ts"

    assert(!test || text !== "only", `${filename}: focused tests skip coverage`)

    assert(
      !test || !/^run(Promise|Sync)(Exit)?(With)?$/.test(text),
      `${filename}: use it.effect or it.live instead of ${text}`
    )
  })
}

const consumer = /^(apps|packages|examples)\//
const runner = /^(node:test|bun:test|@jest\/globals|jest|mocha|ava|tap)(\/|$)/

const checkConsumer = (filename: string, specifier: string, edge: string) => {
  const path = posix.join(posix.dirname(filename), specifier)
  assert(!/^(src|dist)\//.test(path), `Use a public entrypoint: ${edge}`)

  assert(
    !String.startsWith(specifier, "effect-jobs/") ||
      Array.some(
        Record.keys(manifest.exports),
        (path) => path === String.replace(specifier, /^effect-jobs/, ".")
      ),
    `Private subpath: ${edge}`
  )

  assert(
    !String.includes(filename, "/src/") ||
      (!/^(vitest|@vitest|@effect\/vitest|effect\/testing|effect-jobs\/testing)(\/|$)/.test(specifier) &&
        !String.includes(path, "/tests/")),
    `Production import of test code: ${edge}`
  )
}

export const checkSources = (sources: ReadonlyArray<Source>) => {
  const order = Record.keys(layers)

  Array.forEach(Record.toEntries(layers), ([layer, dependencies]) => {
    Array.forEach(dependencies, (dependency) => {
      assert(
        order.indexOf(dependency) < order.indexOf(layer),
        `Invalid layer order: ${layer} -> ${dependency}`
      )
    })
  })

  const files = new Set(Array.map(sources, ({ filename }) => filename))
  // The installed consumer enumerates package subpaths, including intentionally missing ones.

  const graph = parseImports(sources, inspect, (file) => file === "tests/qualification/release/Inert.mts")

  Array.forEach(graph, ({ filename, imports }) => {
    const layer = Option.liftPredicate(filename, String.startsWith("src/")).pipe(Option.map(classify))

    Array.forEach(imports, (specifier) => {
      const edge = `${filename} -> ${specifier}`
      assert(!runner.test(specifier), `Use Vitest: ${edge}`)

      Option.match(layer, {
        onSome: (from) => checkLibrary(filename, from, specifier, files),
        onNone: () =>
          Boolean.match(consumer.test(filename), {
            onTrue: () => checkConsumer(filename, specifier, edge),
            onFalse: () => undefined
          })
      })
    })
  })
}

const decodeScripts = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
    })
  )
)

export const checkScripts = (file: Source) => {
  const scripts: Readonly<Record<string, string>> = Result.match(decodeScripts(file.source), {
    onFailure: (error) => assert.fail(error.message),
    onSuccess: (parsed) => parsed.scripts ?? {}
  })

  Array.forEach(Record.toEntries(scripts), ([name, command]) => {
    assert(
      !/(?:^|[\s;&|/])(?:node\b[^;&|]*\s--test|bun\s+(?:--\S+\s+)*test|jest|mocha|ava|tap)(?:[\s;&|=]|$)/.test(
        command
      ),
      `${file.filename}#${name}: use Vitest`
    )
  })
}

Boolean.match(import.meta.main, {
  onFalse: () => undefined,
  onTrue: () => {
    const names = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      encoding: "utf8"
    })

    const sources = Array.flatMap(String.split(names, "\0"), (filename) =>
      Match.value(filename).pipe(
        Match.when(
          (name) => !existsSync(name),
          () => []
        ),
        Match.when(
          (name) => /(^|\/)package\.json$/.test(name),
          (name) => {
            checkScripts({ filename: name, source: readFileSync(name, "utf8") })

            return []
          }
        ),
        Match.when(
          (name) => /\.[cm]?[jt]sx?$/.test(name),
          (name) => [{ filename: name, source: readFileSync(name, "utf8") }]
        ),
        Match.orElse(() => [])
      )
    )

    checkSources(sources)
  }
})
