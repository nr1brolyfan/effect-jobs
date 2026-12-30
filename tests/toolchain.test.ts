import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Arr from "effect/Array"
import * as Str from "effect/String"
import { expect, it, onTestFinished } from "vitest"

const root = fileURLToPath(new URL("../", import.meta.url))

const probe = (source: string, tool: "tsc" | "oxlint") => {
  const temporaryRoot = join(root, ".toolchain")
  mkdirSync(temporaryRoot, { recursive: true })
  const directory = mkdtempSync(join(temporaryRoot, "probe-"))

  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, "probe.ts")
  const project = join(directory, "tsconfig.json")
  writeFileSync(file, source)
  writeFileSync(project, '{"extends":"../../tsconfig.json","files":["probe.ts"],"include":[]}')

  const commands = {
    tsc: ["tsc", "--project", project, "--noEmit", "--pretty", "false"],
    oxlint: ["effect-tsgo", "vp", "lint", "--tsconfig", project, "--deny-warnings", "--no-ignore", file]
  } as const

  const [command, ...args] = commands[tool]

  const result = spawnSync(join(root, "node_modules", ".bin", command), args, {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000
  })

  expect(result.error).toBeUndefined()
  expect(result.signal).toBeNull()

  return { status: result.status, output: result.stdout + result.stderr }
}

const expectDiagnostics = (output: string, rules: ReadonlyArray<string>) =>
  Arr.forEach(rules, (rule) => {
    expect(output, output).toContain(rule)
  })

it("accepts a properly yielded Effect with the patched compiler", () => {
  const result = probe(
    'import { Effect } from "effect"\nexport const program = Effect.gen(function* () { return yield* Effect.succeed(1) })\n',
    "tsc"
  )

  expect(result.status, result.output).toBe(0)
}, 30_000)

it("rejects a floating Effect through the patched compiler", () => {
  const result = probe('import { Effect } from "effect"\nEffect.succeed(1)\n', "tsc")
  expect(result.status).not.toBe(0)
  expect(result.output).toMatch(/floatingEffect|floating.effect|not yielded/i)
}, 30_000)

it("preserves ordinary TypeScript type checking", () => {
  const result = probe("export const value: string = 1\n", "tsc")
  expect(result.status).not.toBe(0)
  expect(result.output).toContain("TS2322")
}, 30_000)

it("rejects unchecked lookups, ambiguous optionals and incomplete control flow", () => {
  const result = probe(
    `declare const options: Record<string, string>
     export const label: string = options["label"]
     export const key = options.key
     export const input: { at?: number } = { at: undefined }
     class Base { run() {} }
     export class Worker extends Base { run() {} }
     export function next(n: number) {
       switch (n) {
         case 0: n++
         case 1: return n
       }
     }`,
    "tsc"
  )

  expect(result.status).not.toBe(0)

  expectDiagnostics(result.output, ["TS2322", "TS4111", "TS2375", "TS4114", "TS7029", "TS7030"])
}, 30_000)

it("rejects a floating Effect through type-aware Oxlint", () => {
  const result = probe('import { Effect } from "effect"\nEffect.succeed(1)\n', "oxlint")
  expect(result.status).not.toBe(0)
  expect(result.output).toContain("effecttsgo(floating-effect)")
}, 30_000)

it("rejects named Effect module imports through type-aware Oxlint", () => {
  const result = probe('import { Effect } from "effect"\nexport const program = Effect.void\n', "oxlint")
  expect(result.status).not.toBe(0)
  expect(result.output).toContain("effecttsgo(prefer-namespace-import)")
}, 30_000)

it("accepts a properly yielded Effect through type-aware Oxlint", () => {
  const result = probe(
    'import * as Effect from "effect/Effect"\nexport const program = Effect.gen(function* () { return yield* Effect.succeed(1) })\n',
    "oxlint"
  )

  expect(result.status, result.output).toBe(0)
}, 30_000)

it("rejects unsafe flows from any, unchecked casts and non-null assertions", () => {
  const result = probe(
    `declare function accept(id: string): void
     const parsed = JSON.parse("{}")
     export const run = () => parsed.job()
     accept(parsed)
     export const cast = parsed as string
     export const first = (items: string[]) => items[0]!`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)

  expectDiagnostics(result.output, [
    "no-unsafe-assignment",
    "no-unsafe-call",
    "no-unsafe-member-access",
    "no-unsafe-return",
    "no-unsafe-argument",
    "consistent-type-assertions",
    "no-non-null-assertion"
  ])
}, 30_000)

it("rejects alternative test runners through Oxlint", () => {
  const result = probe('import "node:test"\nimport "bun:test"\n', "oxlint")
  expect(result.status).not.toBe(0)
  expect(Arr.fromIterable(Str.matchAll(result.output, /no-restricted-imports/g))).toHaveLength(2)
}, 30_000)

it("rejects explicit any through Oxlint", () => {
  const result = probe("export const identity = (value: any) => value\n", "oxlint")
  expect(result.status).not.toBe(0)
  expect(result.output).toContain("no-explicit-any")
}, 30_000)

it("rejects unsafe interpolation, default stringification, duplicate keys and redundant checks", () => {
  const result = probe(
    `declare const label: string | undefined
     export const text = \`label: \${label}\`
     export const key = String({ id: 1 })
     export const options = { limit: 1, limit: 2 }
     export const redundant = (id: string) => id !== undefined`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)

  expectDiagnostics(result.output, [
    "restrict-template-expressions",
    "no-base-to-string",
    "no-dupe-keys",
    "no-unnecessary-condition"
  ])
}, 30_000)

it("rejects an empty Effect pipe and a Promise returned from Effect.sync", () => {
  const result = probe(
    `import { Effect } from "effect"
     export const empty = Effect.succeed(1).pipe()
     export const nested = Effect.sync(() => Promise.resolve(1))`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)
  expect(result.output).toContain("unnecessary-pipe")
  expect(result.output).toContain("lazy-promise-in-effect-sync")
}, 30_000)

it("rejects imperative control flow and mutation", () => {
  const result = probe(
    `export function read(next: () => number) {
       let count = 0
       const values: number[] = []

       while (true) {
         count = next()
         values.push(count)

         if (count > 0) {
           return count > 1 ? values : []
         }
       }
     }`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)
  expect(result.output).toContain("no-loop")
  expect(result.output).toContain("no-let")
  expect(result.output).toContain("no-if")
  expect(result.output).toContain("no-ternary")
  expect(result.output).toContain("no-mutation")
  expect(result.output).toContain("no-mutating-method")
}, 30_000)

it("rejects throwing, promises, unsafe reads, runtime calls and node assertions", () => {
  const result = probe(
    `import { Effect, Option } from "effect"
     import { getOrThrow as extract } from "effect/Result"
     import assert from "node:assert/strict"
     export const dynamic = import("node:assert")
     export const required: unknown = require("assert/strict")
     export const run = async (item: Option.Option<string>): Promise<string | null> => {
       try {
         assert(extract)
         await Promise.resolve()
         return Effect.runSync(Effect.succeed(Option["getOrThrow"](item)))
       } finally {
         throw new Error()
       }
     }`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)
  expect(Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-node-assert\)/g))).toHaveLength(3)
  expect(result.output).toContain("async-function")
  expect(result.output).toContain("no-restricted-globals")
  expect(result.output).toContain("no-restricted-types")
  expect(result.output).toContain("no-await")
  expect(result.output).toContain("no-try")
  expect(result.output).toContain("no-throw")
  expect(result.output).toContain("no-run-effect")
  expect(result.output).toContain("no-domain-null")
  expect(Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-unsafe-get\)/g))).toHaveLength(2)
}, 30_000)

it("detects renamed destructuring, collection methods and elapsed time", () => {
  const result = probe(
    `import { Option as O } from "effect"
     import * as H from "effect/HashMap"
     export const { getOrThrowWith: extract } = O
     export const lookup = H.getUnsafe
     export const { parse: decode } = JSON
     export const { env: config } = process
     export const { random: jitter } = Math
     export const { Promise: P } = globalThis
     export const start = performance.now()
     export const last = (xs: number[]) => xs["at"](-1)
     export const add = (xs: number[]) => xs["push"](1)`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)

  expectDiagnostics(result.output, [
    "no-unsafe-get",
    "no-global-time",
    "prefer-collection",
    "no-mutating-method"
  ])

  expect(Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-global-alias\)/g))).toHaveLength(4)
  expect(Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-unsafe-get\)/g))).toHaveLength(2)
}, 30_000)

it("checks Effect APIs in generators and standalone code", () => {
  const result = probe(
    `import { Effect, Schema } from "effect"
     export const parse = Schema.decodeUnknownSync(Schema.String)
     export const random = Math.random()
     export const now = Date.now()
     export const program = Effect.gen(function* () {
       const raw = Schema.encodeSync(Schema.String)("value")
       const json = JSON.stringify(raw)
       const id = globalThis.crypto.randomUUID()

       return yield* Effect.succeed([json, id].map((s) => s.trim()))
     })`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)
  expect(result.output).toContain("schema-sync)")
  expect(result.output).toContain("schema-sync-in-effect")
  expect(result.output).toContain("global-json-in-effect")
  expect(result.output).toContain("global-random")
  expect(result.output).toContain("global-date")
  expect(result.output).toContain("crypto-random-uuid-in-effect")
  expect(result.output).toContain("prefer-effect-array")
  expect(result.output).toContain("prefer-effect-string")
}, 30_000)

it("allows Effect methods, primitive labels and one explained exception", () => {
  const result = probe(
    `import * as A from "effect/Array"
     import * as Effect from "effect/Effect"
     import * as Fiber from "effect/Fiber"
     import * as Order from "effect/Order"
     import * as Schema from "effect/Schema"
     import * as Str from "effect/String"
     export const ordered = A.sort([2, 1], Order.Number)
     export const host = (api: { getUnsafe: () => string }) => api.getUnsafe()
     export const prefix = Str.slice("abc", 0, 1)
     export const waiting = Fiber.await
     export const parse = Schema.decodeUnknownResult(Schema.String)
     export const label = (count: number) => \`count=\${count} ready=\${count > 1}\`

     export const foreign = () => {
       // oxlint-disable-next-line effect-jobs/no-throw -- Reproduce a synchronous failure from the host.
       throw new Error("host")
     }

     export const read = Effect.try({ try: foreign, catch: () => "foreign" })`,
    "oxlint"
  )

  expect(result.status, result.output).toBe(0)
}, 30_000)

it("rejects raw SQL tags, escape hatches, query text and migration batches", () => {
  const result = probe(
    `import { sql as fragment } from "drizzle-orm"
     import * as Drizzle from "drizzle-orm"
     declare const db: { exec: (query: string) => void }
     declare const sql: { unsafe: (query: string) => void }
     declare const text: string
     export const expression = fragment<number>\`1\`
     export const query = Drizzle.sql\`SELECT * FROM jobs\`
     export const dynamic = fragment.raw(text)
     export const other = Drizzle.sql["raw"]("delete from jobs")
     sql.unsafe(text)
     db.exec("BEGIN IMMEDIATE")
     export const clock = "SELECT now()"
     export const cte = "WITH ids AS (SELECT id FROM jobs) SELECT * FROM ids"
     export const find = \`SELECT id FROM jobs WHERE key = \${text}\`
     export const migration = ["CREATE TABLE jobs (id int)", "CREATE INDEX ids ON jobs(id)"]`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)

  expect(
    Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-raw-sql\)/g)),
    result.output
  ).toHaveLength(10)
}, 30_000)

it("rejects inline methods and Effect implementations in object definitions and services", () => {
  const result = probe(
    `import * as E from "effect/Effect"
     import * as Layer from "effect/Layer"
     import * as Context from "effect/Context"
     import { pipe } from "effect/Function"
     const key = Symbol()
     const read = E.succeed(1)
     class Store extends Context.Service<Store, { read: () => number }>()("Store") {}
     export const make = () => {
       return {
         examine: E.fnUntraced(function* () { return yield* E.succeed(1) }),
         traced: E.fn("traced")(function* () { return yield* E.succeed(2) }),
         count: E.gen(function* () { return yield* E.succeed(3) }).pipe(E.asVoid),
         run: () => 1,
         nested: { save: function () {} },
         ["remove"]: () => 2,
         [key]: () => 3,
         mapped: read.pipe(E.map((n) => n + 1)),
         piped: pipe(E.sync(() => 4), E.asVoid),
         refresh() {}
       }
     }
     export const implicit = () => ({ fetch: E.sync(() => 1) } as const)
     export const live = Layer.succeed(Store, { read: () => 1 })
     export const service = Store.of({ read: () => 2 })`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)

  expect(
    Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-inline-object-implementation\)/g)),
    result.output
  ).toHaveLength(13)
}, 30_000)

it("accepts named implementations, combinator callbacks, builders and justified SQL", () => {
  const result = probe(
    `import * as Effect from "effect/Effect"
     import * as Option from "effect/Option"
     import { eq, sql } from "drizzle-orm"
     import { integer, sqliteTable } from "drizzle-orm/sqlite-core"
     const jobs = sqliteTable("jobs", { id: integer("id") })
     const examine = Effect.fnUntraced(function* () { return yield* Effect.succeed(1) })
     const read = () => Option.match(Option.some(1), { onSome: (n) => n + 1, onNone: () => 0 })
     export const make = () => ({ examine, read, inspect: examine, get count() { return read() } })
     export const filter = eq(jobs.id, 1)
     export const metadata = { valid: Effect.isEffect(examine()) }
     export const label = "Select the job to inspect."
     export const raw = String.raw\`a path\`
     // oxlint-disable-next-line effect-jobs/no-raw-sql -- Bootstrap the test schema.
     export const create = sql\`create table jobs(id integer)\``,
    "oxlint"
  )

  expect(result.status, result.output).toBe(0)
}, 30_000)

it("rejects manual tag checks, literal variants and inline tagged unions", () => {
  const result = probe(
    `import * as Effect from "effect/Effect"
     import * as Match from "effect/Match"
     export type State = { readonly _tag: "Ready" } | { "_tag": "Done"; value: number }
     declare const state: State
     declare const maybe: State | undefined
     export const ready = state._tag === "Ready"
     export const reversed = "Done" !== maybe?.["_tag"]
     export const loose = (state["_tag"] as string) == "Ready"
     export const dynamic = maybe?._tag != state._tag
     export const make = (value: number) => ({ _tag: "Done" as const, value })
     export const refused = Effect.fail({ ["_tag"]: "Rejected" })
     export const nested = { body: { "_tag": \`Ready\` } }
     export const mapped = Match.value(state).pipe(
       Match.when({ _tag: "Ready" }, () => ({ _tag: "Done", value: 1 }))
     )
     const reused = { _tag: "Ready" }
     export const output = reused`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)

  expect(
    Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-manual-tag-comparison\)/g)),
    result.output
  ).toHaveLength(4)

  expect(
    Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-manual-tag-construction\)/g)),
    result.output
  ).toHaveLength(5)

  expect(
    Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-manual-tagged-union\)/g)),
    result.output
  ).toHaveLength(1)
}, 30_000)

it("requires catchTags for Effect APIs with a plural form, including renamed imports", () => {
  const result = probe(
    `import * as E from "effect/Effect"
     import * as Fx from "effect"
     import { Stream as S } from "effect"
     import { catchTag as recover } from "effect/Effect"
     import * as Http from "effect/http/HttpClient"
     export const a = E.catchTag
     export const b = Fx.Effect["catchTag"]
     export const { catchTag: c } = S
     export const d = recover
     export const e = Http.catchTag
     declare const read: E.Effect<void, { readonly _tag: "Missing" }>
     export const f = read.pipe(E.catchTag("Missing", () => E.void))`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)

  expect(
    Arr.fromIterable(Str.matchAll(result.output, /effect-jobs\(no-catch-tag\)/g)),
    result.output
  ).toHaveLength(6)
}, 30_000)

it("allows Effect constructors, matching, assertion patterns, projections and unrelated APIs", () => {
  const result = probe(
    `import * as Data from "effect/Data"
     import * as Effect from "effect/Effect"
     import * as Layer from "effect/Layer"
     import * as M from "effect/Match"
     import * as Schema from "effect/Schema"
     import { expect } from "vitest"
     class Missing extends Data.TaggedError("Missing")<{}> {}
     export class Invalid extends Schema.TaggedError<Invalid>()("Invalid", { id: Schema.String }) {}
     export const shape = Schema.Struct({ _tag: Schema.tag("Success"), value: Schema.Number })
     export type Token = { readonly _tag: "Token" } | undefined
     type State = Data.TaggedEnum<{ Ready: {}; Done: { value: number } }>
     const State = Data.taggedEnum<State>()
     export const ready = State.Ready()
     export const check = State.$is("Ready")
     export const inspect = (state: State) => M.value(state).pipe(
       M.tag("Ready", () => 0),
       M.tag("Done", (done) => done.value),
       M.exhaustive
     )
     export const nested = M.value({ state: ready }).pipe(
       M.when({ state: { _tag: "Ready" } }, () => true),
       M.orElse(() => false)
     )
     const expected = { _tag: "Ready" }
     expect(ready).toMatchObject(expected)
     expect([ready]).toEqual([{ _tag: "Ready" }])
     export const label = ready._tag
     export const projection = { _tag: ready._tag }
     export const recovered = Effect.fail(new Missing()).pipe(Effect.catchTags({ Missing: () => Effect.void }))
     export const layerHandler = Layer.catchTag
     export const foreign = (Effect: { catchTag: string }) => Effect.catchTag
     export const property = (input: { name: string }) => input.name === "_tag"`,
    "oxlint"
  )

  expect(result.status, result.output).toBe(0)
}, 30_000)

it("requires a reason and a single rule on the next line", () => {
  const result = probe(
    `// oxlint-disable-next-line effect-jobs/no-if
     if (Math.PI) {
       // oxlint-disable-next-line effect-jobs/no-throw, effect-jobs/no-if -- Too broad.
       throw new Error()
     }`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)
  expect(result.output).toContain("require-disable-reason")
}, 30_000)

it("rejects blanket and stale exceptions", () => {
  const unused = probe(
    `// oxlint-disable-next-line effect-jobs/no-throw -- This line no longer throws.
     export const value = 1`,
    "oxlint"
  )

  expect(unused.status).not.toBe(0)
  expect(unused.output).toContain("Unused oxlint-disable directive")
  const blanket = probe("/* oxlint-disable */\nthrow new Error()", "oxlint")
  expect(blanket.status).not.toBe(0)
  expect(blanket.output).toContain("no-abusive-eslint-disable")
}, 30_000)

it("rejects silent suppressions and switches missing a union member", () => {
  const result = probe(
    `// @ts-ignore
     export const bad: string = 0
     // @ts-expect-error
     export const unexplained: number = "missing reason"
     export function handle(state: "Ready" | "Done") {
       switch (state) {
         case "Ready": return
       }
     }`,
    "oxlint"
  )

  expect(result.status).not.toBe(0)
  expect(Arr.fromIterable(Str.matchAll(result.output, /typescript\(ban-ts-comment\)/g))).toHaveLength(2)
  expect(result.output).toContain("switch-exhaustiveness-check")
  expect(result.output).toContain("no-switch")
}, 30_000)
