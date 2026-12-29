import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import { join, resolve } from "node:path"
import manifest from "../../package.json" with { type: "json" }

export const root = resolve(import.meta.dirname, "../..")

// Keep imports exactly as printed. Mirror only the public entry points, resolving
// them to the live checkout even when a release build exists in dist.
export const qualify = (
  files: ReadonlyMap<string, string>,
  programs: Record<string, string>,
  options: { readonly skipLibCheck?: boolean } = {}
) => {
  const cwd = fs.mkdtempSync(join(import.meta.dirname, ".examples-"))

  try {
    const pkg = join(cwd, "node_modules", manifest.name)
    fs.mkdirSync(pkg, { recursive: true })
    fs.symlinkSync(join(root, "src"), join(pkg, "src"), "dir")

    const entries = Object.entries(manifest.exports).map(([name, entry]) => {
      const source = entry.import.replace(/^\.\/dist\/(.+)\.js$/, "./src/$1.ts")
      assert.match(source, /^\.\/src\/\w+\.ts$/)
      assert(fs.existsSync(join(pkg, source)), source)

      return [name, source] as const
    })

    fs.writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ type: "module", name: manifest.name, exports: Object.fromEntries(entries) })
    )

    fs.writeFileSync(join(cwd, "package.json"), JSON.stringify({ type: "module" }))

    fs.writeFileSync(
      join(cwd, "tsconfig.json"),
      JSON.stringify({
        extends: "../../../tsconfig.json",
        compilerOptions: { plugins: [], ...options },
        include: ["*.ts"]
      })
    )

    for (const [file, content] of files) {
      assert.match(file, /^\w+\.ts$/)
      fs.writeFileSync(join(cwd, file), content)
    }

    execFileSync(join(root, "node_modules/.bin/tsc"), ["-p", ".", "--noEmit"], {
      cwd,
      stdio: "inherit",
      timeout: 120_000
    })

    for (const [program, expected] of Object.entries(programs)) {
      assert(files.has(program))

      const output = execFileSync("bun", ["--no-env-file", "--no-install", program], {
        cwd,
        encoding: "utf8",
        timeout: 30_000
      })

      assert.equal(output.trim(), expected, program)
    }
  } finally {
    fs.rmSync(cwd, { force: true, recursive: true })
  }
}
