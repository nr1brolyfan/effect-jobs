import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { checkScripts, checkSources } from "../scripts/Architecture.ts"

const file = (filename: string, source = "") => ({ filename, source })

it("allows a service to use a store contract and an adapter to supply queries", () => {
  checkSources([
    file("src/core/Worker.ts", 'import type { Service } from "./Store.ts"'),
    file("src/core/Store.ts", 'import * as Effect from "effect/Effect"'),
    file("src/core/Uuid.ts", 'import * as SecureRandom from "effect/crypto/SecureRandom"'),
    file("src/storage/Queries.ts"),
    file("src/Postgres.ts", 'import "drizzle-orm/pg-core"; import "./storage/Queries.ts"'),
    file("apps/example/src/Worker.ts", 'import "effect-jobs/postgres"'),
    file("tests/suite.test.ts", 'import { it } from "@effect/vitest"; it.live("test", () => job)')
  ])
})

it.each([
  ["src/core/Worker.ts", 'export * from "../storage/Engine.ts"', "src/storage/Engine.ts"],
  ["src/core/Store.ts", 'import type { Client } from "./Client.ts"', "src/core/Client.ts"],
  ["src/storage/Engine.ts", 'import("./Memory.ts")', "src/storage/Memory.ts"],
  ["src/storage/Family.ts", 'import "../core/Job.ts"', "src/core/Job.ts"],
  ["src/storage/Queries.ts", 'import type { Service } from "./Client.ts"', "src/storage/Client.ts"],
  ["src/storage/Client.ts", 'import "../core/Model.ts"', "src/core/Model.ts"],
  ["src/Postgres.ts", 'import "./drizzle/SqliteTables.ts"', "src/drizzle/SqliteTables.ts"],
  ["src/Sqlite.ts", 'export type T = import("./Postgres.ts").T', "src/Postgres.ts"]
])("rejects a forbidden edge from %s", (source, code, target) => {
  expect(() => checkSources([file(source, code), file(target)])).toThrow(/dependency|depends on/)
})

it("checks intermediate modules even when reached only through a type re-export", () => {
  expect(() =>
    checkSources([
      file("src/core/Worker.ts", 'export type * from "./Bridge.ts"'),
      file("src/core/Bridge.ts", 'import type { Sql } from "drizzle-orm"')
    ])
  ).toThrow(/Bridge\.ts.*drizzle-orm/)
})

it.each([
  ["src/core/Job.ts", 'import "node:fs"'],
  ["src/core/Errors.ts", 'import "effect/sql/SqlError"'],
  ["src/core/Errors.ts", 'import "effect/workflow/Workflow"'],
  ["src/core/Errors.ts", 'import "effect/testing/TestClock"'],
  ["src/core/Worker.ts", 'import("cloudflare:workers")'],
  ["src/core/Worker.ts", 'import "effect/crypto/SecureRandom"'],
  ["src/core/Uuid.ts", 'import "node:crypto"'],
  ["src/core/Job.ts", "import(adapter)"],
  ["src/storage/Engine.ts", 'require("pg")'],
  ["src/Sqlite.ts", 'import "drizzle-orm/pg-core"'],
  ["src/Sqlite.ts", 'db["transaction"](body)'],
  ["src/storage/Queries.ts", "interface Service { withTransaction(): void }"],
  ["src/Postgres.ts", 'import "effect/testing"'],
  ["apps/demo/src/Main.ts", 'import "../../../src/index.ts"'],
  ["packages/demo/src/index.ts", 'import "vitest"'],
  ["examples/test.ts", 'import "effect-jobs/dist/index.js"'],
  ["tests/check.ts", 'const test = await import("node:test")'],
  ["tests/check.ts", 'export * from "node:test/reporters"'],
  ["tests/check.ts", 'require("bun:test")'],
  ["tests/check.test.ts", 'it.effect.only("focus", task)'],
  ["tests/check.test.ts", 'import { runPromise as run } from "effect/Effect"'],
  ["tests/check.integration.ts", "E.runSyncExit(task)"]
])("blocks %s: %s", (name, code) => {
  expect(() => checkSources([file(name, code)])).toThrow(name)
})

it.effect.each([
  "node --test",
  "node --import tsx --test test.ts",
  "bun test",
  "bun --bun test",
  "npx jest",
  "mocha"
])("rejects alternate runner %s in package scripts", (command) =>
  Effect.gen(function* () {
    const source = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))({
      scripts: { test: command }
    })

    expect(() => checkScripts(file("package.json", source))).toThrow(/use Vitest/)
  })
)
