import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { posix } from "node:path"
import { Schema } from "effect"
import * as ts from "typescript/unstable/ast"
import manifest from "../package.json" with { type: "json" }
import { parseImports, type Source } from "./release-imports.ts"

// Each row can depend on earlier layers. Adapters only meet at composition roots.
const layers = {
  codec: [],
  domain: [],
  store: ["domain"],
  core: ["domain", "store", "codec"],
  queries: ["domain", "store"],
  client: ["domain", "store"],
  engine: ["domain", "store", "codec", "client", "queries"],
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

const classify = (file: string): Layer => {
  const name = file.slice("src/".length)

  switch (name) {
    case "JobPayload.ts":
    case "JobPayloadCodec.ts":
      return "codec"
    case "index.ts":
      return "core"
    case "core/Store.ts":
      return "store"
    case "storage/Client.ts":
      return "client"
    case "storage/Queries.ts":
      return "queries"
    case "storage/Memory.ts":
      return "memory"
    case "TestJobs.ts":
      return "testing"
    case "drizzle/Connection.ts":
      return "connection"
    case "drizzle/PostgresTables.ts":
    case "Postgres.ts":
      return "postgres"
    case "drizzle/SqliteTables.ts":
    case "Sqlite.ts":
      return "sqlite"
    case "Alchemy.ts":
      return "alchemy"
    case "Cli.ts":
      return "cli"
    case "WorkflowJob.ts":
      return "workflow"
  }

  if (
    /^core\/(Cleanup|Diagnostics|Errors|Model|Operation|Policy|Retry|Schedule|Telemetry|Time)\.ts$/.test(name)
  ) {
    return "domain"
  }

  if (name.startsWith("core/")) {
    return "core"
  }

  if (name.startsWith("internal/codec/")) {
    return "codec"
  }

  if (name.startsWith("storage/")) {
    return "engine"
  }

  if (name.startsWith("drizzle/")) {
    return "drizzle"
  }

  assert.fail(`Classify new library module ${file}`)
}

const peers: Partial<Record<Layer, ReadonlyArray<string>>> = {
  cli: ["effect/cli"],
  workflow: ["effect/workflow"],
  connection: ["effect/sql/SqlClient", "effect/sql/SqlError"],
  drizzle: ["drizzle-orm"],
  postgres: ["drizzle-orm", "drizzle-orm/pg-core", "drizzle-orm/postgres/effect"],
  sqlite: [
    "drizzle-orm",
    "drizzle-orm/effect-core",
    "drizzle-orm/sqlite-core",
    "drizzle-orm/sqlite-core/effect"
  ],
  alchemy: ["alchemy/Callback", "alchemy/RuntimeContext"]
}

const checkLibrary = (file: string, specifier: string, sources: ReadonlySet<string>) => {
  const from = classify(file)
  const edge = `${file} (${from}) -> ${specifier}`

  if (!specifier.startsWith(".")) {
    assert(specifier === "effect" || peers[from]?.includes(specifier), `Forbidden dependency: ${edge}`)

    return
  }

  const path = posix.join(posix.dirname(file), specifier.replace(/\.js$/, ".ts"))
  assert(path.startsWith("src/") && sources.has(path), `Invalid internal import: ${edge}`)
  const to = classify(path)
  const allowed: ReadonlyArray<Layer> = layers[from]
  assert(from === to || allowed.includes(to), `Forbidden layer dependency: ${edge} (${to})`)

  if (from === "client") {
    assert(
      ["src/core/Errors.ts", "src/core/Store.ts"].includes(path),
      `Transaction client depends on domain logic: ${edge}`
    )
  }

  if (from === "queries") {
    assert(
      /^src\/core\/(Diagnostics|Errors|Model|Operation|Schedule|Store|Time)\.ts$/.test(path),
      `Query contract depends on implementation: ${edge}`
    )
  }
}

const member = (node: ts.Node) => {
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLikeNode(node.argumentExpression)) {
    return node.argumentExpression.text
  }

  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isPropertySignatureDeclaration(node) ||
    ts.isMethodSignatureDeclaration(node) ||
    ts.isImportSpecifier(node) ||
    ts.isBindingElement(node)
  ) {
    const name =
      ts.isImportSpecifier(node) || ts.isBindingElement(node) ? (node.propertyName ?? node.name) : node.name

    return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined
  }

  return undefined
}

const inspect = (filename: string, node: ts.Node) => {
  const name = member(node)

  if (!name) {
    return
  }

  if (/^src\/(storage\/Queries|Postgres|Sqlite|drizzle\/(?!Connection\.))/.test(filename)) {
    assert(
      !["transaction", "withTransaction", "begin", "commit", "rollback", "savepoint"].includes(name),
      `${filename}: ${name} belongs to the transaction client`
    )
  }

  if (
    /\.(test|spec|integration|runtime|unit|e2e|browser)\.[cm]?[jt]sx?$/.test(filename) ||
    filename === "tests/runtime/Storage.ts"
  ) {
    assert(name !== "only", `${filename}: focused tests skip coverage`)

    assert(
      !/^run(Promise|Sync)(Exit)?(With)?$/.test(name),
      `${filename}: use it.effect or it.live instead of ${name}`
    )
  }
}

const consumer = /^(apps|packages|examples)\//
const runner = /^(node:test|bun:test|@jest\/globals|jest|mocha|ava|tap)(\/|$)/

export const checkSources = (sources: ReadonlyArray<Source>) => {
  const order = Object.keys(layers)

  for (const [layer, dependencies] of Object.entries(layers)) {
    for (const dependency of dependencies) {
      assert(
        order.indexOf(dependency) < order.indexOf(layer),
        `Invalid layer order: ${layer} -> ${dependency}`
      )
    }
  }

  const files = new Set(sources.map(({ filename }) => filename))

  // The installed consumer enumerates package subpaths, including intentionally missing ones.
  const graph = parseImports(sources, inspect, (file) => file === "tests/qualification/release/Inert.mts")

  for (const { filename, imports } of graph) {
    if (filename.startsWith("src/")) {
      classify(filename)
    }

    for (const specifier of imports) {
      const edge = `${filename} -> ${specifier}`
      assert(!runner.test(specifier), `Use Vitest: ${edge}`)

      if (filename.startsWith("src/")) {
        checkLibrary(filename, specifier, files)
      } else if (consumer.test(filename)) {
        const path = posix.join(posix.dirname(filename), specifier)
        assert(!/^(src|dist)\//.test(path), `Use a public entrypoint: ${edge}`)

        if (specifier.startsWith("effect-jobs/")) {
          assert(
            Object.hasOwn(manifest.exports, specifier.replace(/^effect-jobs/, ".")),
            `Private subpath: ${edge}`
          )
        }

        if (filename.includes("/src/")) {
          assert(
            !/^(vitest|@vitest|@effect\/vitest|effect\/testing|effect-jobs\/testing)(\/|$)/.test(specifier) &&
              !path.includes("/tests/"),
            `Production import of test code: ${edge}`
          )
        }
      }
    }
  }
}

const decodeScripts = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
    })
  )
)

export const checkScripts = (file: Source) => {
  for (const [name, command] of Object.entries(decodeScripts(file.source).scripts ?? {})) {
    assert.doesNotMatch(
      command,
      /(?:^|[\s;&|/])(?:node\b[^;&|]*\s--test|bun\s+(?:--\S+\s+)*test|jest|mocha|ava|tap)(?:[\s;&|=]|$)/,
      `${file.filename}#${name}: use Vitest`
    )
  }
}

if (import.meta.main) {
  const names = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8"
  })

  const sources: Source[] = []

  for (const filename of names.split("\0")) {
    if (!existsSync(filename)) {
      continue
    }

    if (/(^|\/)package\.json$/.test(filename)) {
      checkScripts({ filename, source: readFileSync(filename, "utf8") })
    } else if (/\.[cm]?[jt]sx?$/.test(filename)) {
      sources.push({ filename, source: readFileSync(filename, "utf8") })
    }
  }

  checkSources(sources)
}
