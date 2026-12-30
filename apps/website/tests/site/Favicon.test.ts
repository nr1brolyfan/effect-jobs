import { readFile } from "node:fs/promises"
import { it } from "@effect/vitest"
import * as Array from "effect/Array"
import * as Effect from "effect/Effect"
import { assert, expect } from "vitest"
import { createAssets } from "../../../playground-worker/src/assets/StaticAssets.ts"

const assets = new URL("../../public/", import.meta.url)

it.live("vector favicon uses the header badge geometry, colours and font", () =>
  Effect.gen(function* () {
    const svg = yield* Effect.promise(() => readFile(new URL("favicon.svg", assets), "utf8"))

    const styles = yield* Effect.promise(() =>
      readFile(new URL("../../src/components/docs/ShellStyles.ts", import.meta.url), "utf8")
    )

    Array.forEach(["#2c2933", "#edecea", "#c9b7f5"], (color) => {
      expect(svg).toContain(color)
      expect(styles).toContain(color)
    })

    expect(svg).toContain('viewBox="0 0 34 34"')
    expect(svg).toContain('rx="9"')
    expect(svg).toContain('font-family="Georgia, serif"')
    expect(svg).toContain('>e<tspan fill="#c9b7f5">j</tspan>')
    assert(!/<(?:script|foreignObject|image)\b|(?:href|src)=/.test(svg))
  })
)

it.live("ICO contains complete legacy-compatible 32-bit frames at 16, 32 and 48 pixels", () =>
  Effect.gen(function* () {
    const ico = yield* Effect.promise(() => readFile(new URL("favicon.ico", assets)))
    expect(ico.readUInt16LE(0)).toBe(0)
    expect(ico.readUInt16LE(2)).toBe(1)
    expect(ico.readUInt16LE(4)).toBe(3)

    const end = Array.reduce([16, 32, 48], 54, (offset, size, index) => {
      const entry = 6 + index * 16
      const bytes = 40 + size * size * 4 + Math.ceil(size / 32) * 4 * size
      expect(ico[entry]).toBe(size)
      expect(ico[entry + 1]).toBe(size)
      expect(ico.readUInt16LE(entry + 4)).toBe(1)
      expect(ico.readUInt16LE(entry + 6)).toBe(32)
      expect(ico.readUInt32LE(entry + 8)).toBe(bytes)
      expect(ico.readUInt32LE(entry + 12)).toBe(offset)
      expect(ico.readUInt32LE(offset)).toBe(40)
      expect(ico.readInt32LE(offset + 4)).toBe(size)
      expect(ico.readInt32LE(offset + 8)).toBe(size * 2)
      expect(ico.readUInt16LE(offset + 14)).toBe(32)

      return offset + bytes
    })

    expect(end).toBe(ico.length)
  })
)

it.live("Apple touch icon is a standard 180-pixel PNG", () =>
  Effect.gen(function* () {
    const png = yield* Effect.promise(() => readFile(new URL("apple-touch-icon.png", assets)))
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a")
    expect(png.subarray(12, 16).toString()).toBe("IHDR")
    expect(png.readUInt32BE(16)).toBe(180)
    expect(png.readUInt32BE(20)).toBe(180)
    expect(png[24]).toBe(8)
    assert(png[25] === 2 || png[25] === 6)
  })
)

it.live("landing and docs advertise SVG, ICO and Apple touch variants", () =>
  Effect.gen(function* () {
    const landing = yield* Effect.promise(() =>
      readFile(new URL("../../src/pages/index.astro", import.meta.url), "utf8")
    )

    const config = yield* Effect.promise(() =>
      readFile(new URL("../../astro.config.ts", import.meta.url), "utf8")
    )

    Array.forEach(["favicon.svg", "favicon.ico", "apple-touch-icon.png"], (name) => {
      expect(landing).toContain(`/${name}`)
      expect(config).toContain(`/${name}`)
    })
  })
)

it.live("local assets serve the same icon bytes with image MIME types", () =>
  Effect.gen(function* () {
    const serve = createAssets({
      siteDirectory: new URL("../../public/", import.meta.url).pathname,
      dashboard: {}
    })

    yield* Effect.forEach(
      [
        ["favicon.svg", "image/svg+xml"],
        ["favicon.ico", "image/vnd.microsoft.icon"],
        ["apple-touch-icon.png", "image/png"]
      ] as const,
      ([name, type]) =>
        Effect.gen(function* () {
          const response = serve(new Request("http://localhost/" + name))
          expect(response.status).toBe(200)
          expect(response.headers.get("content-type")).toBe(type)
          const actual = yield* Effect.promise(() => response.arrayBuffer())
          const expected = yield* Effect.promise(() => readFile(new URL(name, assets)))
          expect(Buffer.from(actual)).toStrictEqual(expected)
        })
    )
  })
)
