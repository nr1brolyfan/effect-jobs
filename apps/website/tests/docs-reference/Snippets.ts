import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

export const checkSnippets = () => {
  const root = resolve(import.meta.dirname, "../../../..")
  const sources = join(root, "apps/website/examples/docs")
  const content = join(root, "apps/website/src/content/docs")
  const hash = (value: string) => createHash("sha256").update(value).digest("hex")

  const regions = (text: string) => {
    const found = new Map<string, string>()
    let active: { readonly name: string; readonly start: number } | undefined
    const lines = text.replaceAll("\r\n", "\n").split("\n")

    for (const [i, line] of lines.entries()) {
      const marker = /^\s*\/\/ #(region|endregion) ([A-Za-z][A-Za-z0-9_-]*)\s*$/.exec(line)

      if (!marker) {
        continue
      }

      const [, kind, name] = marker
      assert(name, "missing region name")

      if (kind === "region") {
        assert(!active && !found.has(name), "duplicate/nested region")
        active = { name, start: i + 1 }
      } else {
        assert(active && active.name === name, "unmatched region closure")
        found.set(active.name, lines.slice(active.start, i).join("\n"))
        active = undefined
      }
    }

    assert(!active, "unclosed region")

    return found
  }

  for (const text of [
    "// #region a",
    "// #endregion a",
    "// #region a\n// #region a\n",
    "// #region a\n// #endregion b"
  ]) {
    assert.throws(() => regions(text))
  }

  const inventory: Array<{
    file: string
    sha256: string
    regions: Record<string, { sha256: string; lines: number }>
  }> = []

  const files = new Map(
    readdirSync(sources, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .map((file) => {
        const bytes = readFileSync(join(sources, file), "utf8")
        const extracted = regions(bytes)

        inventory.push({
          file,
          sha256: hash(bytes),
          regions: Object.fromEntries(
            [...extracted].map(([name, text]) => [
              name,
              { sha256: hash(text), lines: text.split("\n").length }
            ])
          )
        })

        return [file, extracted] as const
      })
  )

  const checkEmbeds = (file: string, text: string) => {
    const embeds = [...text.matchAll(/<CodeExample\b([^>]*?)\/>/g)]

    for (const match of embeds) {
      const props = new Map<string, string>()
      const attributes = match[1]
      assert(attributes !== undefined, `${file}: missing snippet attributes`)

      const attribute =
        /\s+(sourcePath|region|appendRegion|beforeSourcePath|beforeRegion|role)\s*=\s*(?:"([^"]*)"|'([^']*)')/y

      while (attributes.slice(attribute.lastIndex).trim() !== "") {
        const prop = attribute.exec(attributes)
        assert(prop, `${file}: expected a static CodeExample prop`)
        const name = prop[1]
        const value = prop.at(2) ?? prop.at(3)
        assert(name && value !== undefined, `${file}: expected a quoted snippet prop`)
        assert(!props.has(name), `${file}: duplicate snippet prop ${name}`)
        props.set(name, value)
      }

      const source = props.get("sourcePath")
      const before = props.get("beforeSourcePath")

      const checkSource = (path: string | undefined, prop: string) => {
        const regions = path && files.get(path)
        assert(regions, `${file}: unknown canonical file (${prop})`)

        return regions
      }

      const checkRegion = (sourceRegions: ReadonlyMap<string, string>, prop: string) => {
        const region = props.get(prop)

        if (region !== undefined) {
          assert(sourceRegions.has(region), `${file}: unknown canonical region (${prop})`)
        }
      }

      const sourceRegions = checkSource(source, "sourcePath")
      checkRegion(sourceRegions, "region")
      checkRegion(sourceRegions, "appendRegion")

      if (before !== undefined || props.has("beforeRegion")) {
        checkRegion(checkSource(before, "beforeSourcePath"), "beforeRegion")
      }
    }

    assert.equal(
      (text.match(/<CodeExample\b/g) ?? []).length,
      embeds.length,
      `${file}: unrecognized snippet syntax`
    )

    return embeds.length
  }

  const control = `<CodeExample sourcePath="ReportWorkflow.ts" region="standalone" appendRegion="submit" beforeSourcePath="ReportOperators.ts" beforeRegion="actions" />`
  assert.equal(checkEmbeds("control", control), 1)

  for (const [old, replacement, expected] of [
    ['region="standalone"', 'region="missing"', /canonical region \(region\)/],
    ['appendRegion="submit"', 'appendRegion="actions"', /canonical region \(appendRegion\)/],
    [
      'beforeSourcePath="ReportOperators.ts"',
      'beforeSourcePath="missing.ts"',
      /canonical file \(beforeSourcePath\)/
    ],
    ['beforeRegion="actions"', 'beforeRegion="standalone"', /canonical region \(beforeRegion\)/],
    ['beforeSourcePath="ReportOperators.ts"', "", /canonical file \(beforeSourcePath\)/],
    ['appendRegion="submit"', 'appendRegion={"submit"}', /expected a static CodeExample prop/]
  ] as const) {
    assert.throws(() => checkEmbeds("control", control.replace(old, replacement)), expected)
  }

  let checked = 0

  for (const file of readdirSync(content, { recursive: true, encoding: "utf8" }).filter((f) =>
    f.endsWith(".mdx")
  )) {
    const text = readFileSync(join(content, file), "utf8")
    checked += checkEmbeds(file, text)

    if (file.startsWith("reference/")) {
      // Only audited, emitted declaration pages may use these fences. Reference.ts
      // --check compares their complete bytes to the fresh TypeScript emit.
      const emitted =
        file.startsWith("reference/modules/") &&
        text.includes("{/* Generated by tests/docs-reference/Reference.ts. */}")

      const authored = emitted
        ? text.replace(/^```ts title="(?:Type|Referenced) declaration"\n[\s\S]*?^```$/gm, "")
        : text

      assert(
        !/^```(?:ts|typescript)\b/m.test(authored),
        `${file}: executable-looking TypeScript must come from checked sources`
      )
    }
  }

  assert(checked > 0, "No reference snippet embeds checked")
  mkdirSync(join(root, "apps/website/dist/docs-reference"), { recursive: true })

  writeFileSync(
    join(root, "apps/website/dist/docs-reference/snippets.json"),
    JSON.stringify({ inventory, checked }, null, 2) + "\n"
  )

  console.log(
    `${checked} canonical reference snippet embeds and ${inventory.length} source inventories checked; malformed markers and renderer reference negative controls PASS`
  )
}

if (process.argv[1] === import.meta.filename) {
  checkSnippets()
}
