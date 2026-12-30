import { createHash } from "node:crypto"
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as String from "effect/String"
import { assert } from "vitest"

export const checkSnippets = () => {
  const root = resolve(import.meta.dirname, "../../../..")
  const sources = join(root, "apps/website/examples/docs")
  const content = join(root, "apps/website/src/content/docs")
  const hash = (value: string) => createHash("sha256").update(value).digest("hex")

  const regions = (text: string) => {
    type Region = { readonly name: string; readonly start: number }
    const lines = String.split(String.replaceAll(text, "\r\n", "\n"), "\n")

    const { active, found } = Array.reduce(
      lines,
      { active: Option.none<Region>(), found: new Map<string, string>() },
      (state, line, i) =>
        Option.match(
          Option.fromNullishOr(/^\s*\/\/ #(region|endregion) ([A-Za-z][A-Za-z0-9_-]*)\s*$/.exec(line)),
          {
            onNone: () => state,
            onSome: ([, kind, name]) => {
              assert(name, "missing region name")

              return Boolean.match(kind === "region", {
                onTrue: () => {
                  assert(Option.isNone(state.active) && !state.found.has(name), "duplicate/nested region")

                  return { found: state.found, active: Option.some({ name, start: i + 1 }) }
                },
                onFalse: () => {
                  const current = state.active
                  assert(Option.isSome(current) && current.value.name === name, "unmatched region closure")

                  const text = Array.join(
                    Array.take(Array.drop(lines, current.value.start), i - current.value.start),
                    "\n"
                  )

                  return {
                    active: Option.none<Region>(),
                    found: new Map([...state.found, [name, text] as const])
                  }
                }
              })
            }
          }
        )
    )

    assert(Option.isNone(active), "unclosed region")

    return found
  }

  Array.forEach(
    ["// #region a", "// #endregion a", "// #region a\n// #region a\n", "// #region a\n// #endregion b"],
    (text) => {
      assert.throws(() => regions(text))
    }
  )

  const sourcesWithRegions = Array.map(
    Array.filter(readdirSync(sources, { recursive: true, encoding: "utf8" }), (f) =>
      String.endsWith(f, ".ts")
    ),
    (file) => {
      const bytes = readFileSync(join(sources, file), "utf8")
      const extracted = regions(bytes)

      return { file, extracted, sha256: hash(bytes) }
    }
  )

  const files = new Map(Array.map(sourcesWithRegions, ({ file, extracted }) => [file, extracted] as const))

  const inventory = Array.map(sourcesWithRegions, ({ file, sha256, extracted }) => ({
    file,
    sha256,
    regions: Record.fromEntries(
      Array.map(
        [...extracted],
        ([name, text]) => [name, { sha256: hash(text), lines: String.split(text, "\n").length }] as const
      )
    )
  }))

  const checkEmbeds = (file: string, text: string) => {
    const embeds = [...String.matchAll(text, /<CodeExample\b([^>]*?)\/>/g)]

    Array.forEach(embeds, (match) => {
      const attributes = match[1]
      assert(attributes !== undefined, `${file}: missing snippet attributes`)

      const attribute =
        /\s+(sourcePath|region|appendRegion|beforeSourcePath|beforeRegion|role)\s*=\s*(?:"([^"]*)"|'([^']*)')/y

      const parse = (props: ReadonlyMap<string, string>): ReadonlyMap<string, string> =>
        Boolean.match(String.trim(String.slice(attributes, attribute.lastIndex)) === "", {
          onTrue: () => props,
          onFalse: () => {
            const prop = attribute.exec(attributes)
            assert(prop, `${file}: expected a static CodeExample prop`)
            const name = prop[1]
            const value = prop[2] ?? prop[3]
            assert(name && value !== undefined, `${file}: expected a quoted snippet prop`)
            assert(!props.has(name), `${file}: duplicate snippet prop ${name}`)

            return parse(new Map([...props, [name, value] as const]))
          }
        })

      const props = parse(new Map())

      const source = props.get("sourcePath")
      const before = props.get("beforeSourcePath")

      const checkSource = (path: string | undefined, prop: string) => {
        const regions = path && files.get(path)
        assert(regions, `${file}: unknown canonical file (${prop})`)

        return regions
      }

      const checkRegion = (sourceRegions: ReadonlyMap<string, string>, prop: string) => {
        const region = props.get(prop)

        Option.map(Option.fromNullishOr(region), (region) => {
          assert(sourceRegions.has(region), `${file}: unknown canonical region (${prop})`)
        })
      }

      const sourceRegions = checkSource(source, "sourcePath")
      checkRegion(sourceRegions, "region")
      checkRegion(sourceRegions, "appendRegion")

      Boolean.match(before !== undefined || props.has("beforeRegion"), {
        onFalse: () => undefined,
        onTrue: () => {
          checkRegion(checkSource(before, "beforeSourcePath"), "beforeRegion")
        }
      })
    })

    assert.strictEqual(
      Array.fromIterable(String.matchAll(text, /<CodeExample\b/g)).length,
      embeds.length,
      `${file}: unrecognized snippet syntax`
    )

    return embeds.length
  }

  const control = `<CodeExample sourcePath="ReportWorkflow.ts" region="standalone" appendRegion="submit" beforeSourcePath="ReportOperators.ts" beforeRegion="actions" />`
  assert.strictEqual(checkEmbeds("control", control), 1)

  Array.forEach(
    [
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
    ] as const,
    ([old, replacement, expected]) => {
      assert.throws(() => checkEmbeds("control", String.replace(control, old, replacement)), expected)
    }
  )

  const checked = Array.reduce(
    Array.filter(readdirSync(content, { recursive: true, encoding: "utf8" }), (f) =>
      String.endsWith(f, ".mdx")
    ),
    0,
    (count, file) => {
      const text = readFileSync(join(content, file), "utf8")
      const total = count + checkEmbeds(file, text)

      return Boolean.match(String.startsWith(file, "reference/"), {
        onFalse: () => total,
        onTrue: () => {
          // Only audited, emitted declaration pages may use these fences. Reference.ts
          // --check compares their complete bytes to the fresh TypeScript emit.
          const emitted =
            String.startsWith(file, "reference/modules/") &&
            String.includes(text, "{/* Generated by tests/docs-reference/Reference.ts. */}")

          const authored = Boolean.match(emitted, {
            onTrue: () =>
              String.replace(text, /^```ts title="(?:Type|Referenced) declaration"\n[\s\S]*?^```$/gm, ""),
            onFalse: () => text
          })

          assert(
            !/^```(?:ts|typescript)\b/m.test(authored),
            `${file}: executable-looking TypeScript must come from checked sources`
          )

          return total
        }
      })
    }
  )

  assert(checked > 0, "No reference snippet embeds checked")
  mkdirSync(join(root, "apps/website/dist/docs-reference"), { recursive: true })

  writeFileSync(
    join(root, "apps/website/dist/docs-reference/snippets.json"),
    Result.match(
      Schema.encodeResult(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({ inventory, checked }),
      { onSuccess: (bytes) => bytes, onFailure: (error) => assert.fail(error.message) }
    ) + "\n"
  )

  process.stdout.write(
    `${checked} canonical reference snippet embeds and ${inventory.length} source inventories checked; malformed markers and renderer reference negative controls PASS\n`
  )
}

Boolean.match(process.argv[1] === import.meta.filename, {
  onTrue: () => NodeRuntime.runMain(Effect.sync(checkSnippets)),
  onFalse: () => undefined
})
