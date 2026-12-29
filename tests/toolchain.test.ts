import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const root = fileURLToPath(new URL("../", import.meta.url))

const probe = (source: string, tool: "tsc" | "oxlint") => {
  const temporaryRoot = join(root, ".toolchain")
  mkdirSync(temporaryRoot, { recursive: true })
  const directory = mkdtempSync(join(temporaryRoot, "probe-"))

  try {
    const file = join(directory, "probe.ts")
    const project = join(directory, "tsconfig.json")
    writeFileSync(file, source)

    writeFileSync(
      project,
      JSON.stringify({
        extends: "../../tsconfig.json",
        files: ["probe.ts"],
        include: []
      })
    )

    const args =
      tool === "tsc"
        ? ["--project", project, "--noEmit", "--pretty", "false"]
        : ["vp", "lint", "--tsconfig", project, "--deny-warnings", "--no-ignore", file]

    const result = spawnSync(
      join(root, "node_modules", ".bin", tool === "tsc" ? tool : "effect-tsgo"),
      args,
      {
        cwd: root,
        encoding: "utf8",
        timeout: 20_000
      }
    )

    expect(result.error).toBeUndefined()
    expect(result.signal).toBeNull()

    return { status: result.status, output: result.stdout + result.stderr }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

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

  for (const code of ["TS2322", "TS4111", "TS2375", "TS4114", "TS7029", "TS7030"]) {
    expect(result.output, result.output).toContain(code)
  }
}, 30_000)

it("rejects a floating Effect through type-aware Oxlint", () => {
  const result = probe('import { Effect } from "effect"\nEffect.succeed(1)\n', "oxlint")
  expect(result.status).not.toBe(0)
  expect(result.output).toContain("effecttsgo(floating-effect)")
}, 30_000)

it("accepts a properly yielded Effect through type-aware Oxlint", () => {
  const result = probe(
    'import { Effect } from "effect"\nexport const program = Effect.gen(function* () { return yield* Effect.succeed(1) })\n',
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

  for (const rule of [
    "no-unsafe-assignment",
    "no-unsafe-call",
    "no-unsafe-member-access",
    "no-unsafe-return",
    "no-unsafe-argument",
    "consistent-type-assertions",
    "no-non-null-assertion"
  ]) {
    expect(result.output, result.output).toContain(rule)
  }
}, 30_000)

it("rejects alternative test runners through Oxlint", () => {
  const result = probe('import "node:test"\nimport "bun:test"\n', "oxlint")
  expect(result.status).not.toBe(0)
  expect(result.output.match(/no-restricted-imports/g)).toHaveLength(2)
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

  for (const rule of [
    "restrict-template-expressions",
    "no-base-to-string",
    "no-dupe-keys",
    "no-unnecessary-condition"
  ]) {
    expect(result.output, result.output).toContain(rule)
  }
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

it("allows intentional loops and primitive labels", () => {
  const result = probe(
    `export function read(next: () => number) {
       while (true) {
         const count = next()

         if (count > 0) {
           return \`count=\${count} ready=\${count > 1}\`
         }
       }
     }`,
    "oxlint"
  )

  expect(result.status, result.output).toBe(0)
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
  expect(result.output.match(/typescript\(ban-ts-comment\)/g)).toHaveLength(2)
  expect(result.output).toContain("switch-exhaustiveness-check")
}, 30_000)
