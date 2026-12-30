import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import * as Record from "effect/Record"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert } from "vitest"
import manifest from "../../package.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "../..")

// Keep imports exactly as printed. Mirror only the public entry points, resolving
// them to the live checkout even when a release build exists in dist.
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))
export const qualify = Effect.fnUntraced(function* (
  files: ReadonlyMap<string, string>,
  programs: Record<string, string>,
  options: { readonly skipLibCheck?: boolean } = {}
) {
  const cwd = yield* Effect.acquireRelease(
    Effect.sync(() => fs.mkdtempSync(join(import.meta.dirname, ".examples-"))),
    (cwd) => Effect.sync(() => fs.rmSync(cwd, { force: true, recursive: true }))
  )

  const pkg = join(cwd, "node_modules", manifest.name)
  fs.mkdirSync(pkg, { recursive: true })
  fs.symlinkSync(join(root, "src"), join(pkg, "src"), "dir")

  const entries = Array.map(Record.toEntries(manifest.exports), ([name, entry]) => {
    const source = String.replace(entry.import, /^\.\/dist\/(.+)\.js$/, "./src/$1.ts")
    assert.match(source, /^\.\/src\/\w+\.ts$/)
    assert(fs.existsSync(join(pkg, source)), source)

    return [name, source] as const
  })

  fs.writeFileSync(
    join(pkg, "package.json"),
    yield* json({ type: "module", name: manifest.name, exports: Record.fromEntries(entries) })
  )

  fs.writeFileSync(join(cwd, "package.json"), yield* json({ type: "module" }))

  fs.writeFileSync(
    join(cwd, "tsconfig.json"),
    yield* json({
      extends: "../../../tsconfig.json",
      compilerOptions: { plugins: [], ...options },
      include: ["*.ts"]
    })
  )

  Array.forEach(Array.fromIterable(files), ([file, content]) => {
    assert.match(file, /^\w+\.ts$/)
    fs.writeFileSync(join(cwd, file), content)
  })

  execFileSync(join(root, "node_modules/.bin/tsc"), ["-p", ".", "--noEmit"], {
    cwd,
    stdio: "inherit",
    timeout: 120_000
  })

  Array.forEach(Record.toEntries(programs), ([program, expected]) => {
    assert(files.has(program))

    const output = execFileSync("bun", ["--no-env-file", "--no-install", program], {
      cwd,
      encoding: "utf8",
      timeout: 30_000
    })

    assert.strictEqual(String.trim(output), expected, program)
  })
}, Effect.scoped)
