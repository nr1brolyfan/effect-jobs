import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import { expect } from "vitest"
import { createAssets } from "../../../playground-worker/src/assets/StaticAssets.ts"
import { addedLines, extractRegion, extractExample } from "../../src/components/docs/ExtractExample.ts"

it("source regions fail closed for absent, duplicate, reversed or unclosed markers", () => {
  const source = "before\n// #region handler\nchecked source\n// #endregion handler\nafter"
  expect(extractRegion(source, "handler")).toBe("checked source")
  expect(extractRegion(source)).toBe(source)

  Array.forEach(
    [source + source, "// #region handler", "// #endregion handler\n// #region handler", "unmarked"],
    (input) => {
      expect(() => extractRegion(input, "handler")).toThrow()
    }
  )

  expect(() => extractRegion(source, "../private")).toThrow()
})

it.live("example boundary rejects non-source and absolute paths before reading", () =>
  Effect.gen(function* () {
    yield* Effect.promise(() => expect(extractExample("/private.ts")).rejects.toThrow(/relative TypeScript/))

    yield* Effect.promise(() =>
      expect(extractExample("credentials.json")).rejects.toThrow(/relative TypeScript/)
    )
  })
)

it.live("static serving keeps dashboard policy, reserves APIs and serves docs with no database", () =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "effect-jobs-site-"))),
    (directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => mkdir(join(directory, "docs")))
        yield* Effect.promise(() => mkdir(join(directory, "api")))
        yield* Effect.promise(() => writeFile(join(directory, "docs/index.html"), "<h1>Static docs</h1>"))
        yield* Effect.promise(() => writeFile(join(directory, "index.html"), "<h1>Landing</h1>"))
        yield* Effect.promise(() => writeFile(join(directory, "api/private.html"), "never served"))
        yield* Effect.promise(() => writeFile(join(directory, "jobs.html"), "never served"))

        const fetch = createAssets({
          siteDirectory: directory,
          dashboard: {
            "/demo": ["Read only", "text/html"],
            "/Client.js": ["dashboard", "text/javascript"]
          }
        })

        const request = (path: string, method = "GET") =>
          fetch(new Request("http://localhost" + path, { method }))

        expect(yield* Effect.promise(() => request("/").text())).toBe("<h1>Landing</h1>")
        expect(yield* Effect.promise(() => request("/docs").text())).toBe("<h1>Static docs</h1>")
        expect(yield* Effect.promise(() => request("/docs/").text())).toBe("<h1>Static docs</h1>")
        expect(yield* Effect.promise(() => request("/docs", "HEAD").text())).toBe("")
        expect(request("/docs", "POST").status).toBe(405)
        expect(request("/api/private").status).toBe(404)
        expect(request("/jobs").status).toBe(404)
        expect(request("/jobs.html").status).toBe(404)
        expect(request("/api").status).toBe(404)
        expect(request("/demo.html").status).toBe(404)
        expect(request("/missing").status).toBe(404)
        expect(yield* Effect.promise(() => request("/demo").text())).toBe("Read only")

        expect(request("/Client.js").headers.get("Content-Security-Policy") ?? "").toMatch(
          /script-src 'self'/
        )

        expect(request("/docs").headers.get("Content-Security-Policy") ?? "").toMatch(/object-src 'none'/)
        expect(request("/.env").status).toBe(404)
      }),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
  )
)

it.live("source extraction uses the configured root after bundling and rejects traversal/symlinks", () =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "effect-jobs-examples-"))),
    (directory) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => mkdir(join(directory, "examples")))

        yield* Effect.promise(() =>
          writeFile(
            join(directory, "examples/Checked.ts"),
            "// #region ready\nexport const ready = true\n// #endregion ready"
          )
        )

        yield* Effect.promise(() => writeFile(join(directory, "Private.ts"), "private"))

        yield* Effect.promise(() =>
          symlink(join(directory, "Private.ts"), join(directory, "examples/Escape.ts"))
        )

        const root = pathToFileURL(join(directory, "examples/"))

        expect(yield* Effect.promise(() => extractExample("Checked.ts", "ready", root))).toBe(
          "export const ready = true"
        )

        yield* Effect.promise(() =>
          expect(extractExample("../Private.ts", undefined, root)).rejects.toThrow(/escapes/)
        )

        yield* Effect.promise(() =>
          expect(extractExample("Escape.ts", undefined, root)).rejects.toThrow(/escapes/)
        )

        yield* Effect.promise(() =>
          expect(extractExample("Checked.ts", "missing", root)).rejects.toThrow(/marker pair/)
        )
      }),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
  )
)

it("insertions preserve context, repeated lines, deletion-only changes and clean text", () => {
  expect(addedLines("a\nb\nc", "a\nx\nb\nc")).toStrictEqual([2])
  expect(addedLines("a\nb\nc", "a\nc")).toStrictEqual([])
  expect(addedLines("a\nb\na", "a\nx\nb\na\ny")).toStrictEqual([2, 5])
  expect(addedLines("a\nb", "a\n\nb")).toStrictEqual([])
  expect(addedLines("a\nb", "a\nb")).toStrictEqual([])
})
