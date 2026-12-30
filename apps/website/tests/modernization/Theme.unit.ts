import { readFile } from "node:fs/promises"
import { it } from "@effect/vitest"
import { Run } from "effect-jobs"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Num from "effect/Number"
import * as String from "effect/String"
import { assert } from "vitest"

const loadColor = Effect.gen(function* () {
  const theme = yield* Effect.promise(() =>
    readFile(new URL("../../../playground/src/ui/Theme.stylex.ts", import.meta.url), "utf8")
  )

  // Source literals let the contrast checks run before foundation has
  // installed React/StyleX. These checks do not qualify compilation or DOM behavior.
  const palette = new Map<string, string>()

  Array.forEach(String.matchAll(theme, /(\w+):\s*"(#[0-9a-f]{6})"/g), ([, name, hex]) => {
    assert(name && hex)
    palette.set(name, hex)
  })

  const color = (name: string) => {
    const hex = palette.get(name)
    assert(hex, `Missing theme color: ${name}`)

    return hex
  }

  Array.forEach(Run.State.literals, (state) => {
    assert(String.includes(theme, `${state}:`), state)
  })

  return color
})

const tones = ["completed", "active", "pending", "warning", "failure", "paused", "cancelled"] as const

const luminance = (hex: string) => {
  const linear = (offset: number) => {
    const channel = Number.parseInt(String.slice(hex, offset, offset + 2), 16) / 255

    return Boolean.match(channel <= 0.04045, {
      onTrue: () => channel / 12.92,
      onFalse: () => ((channel + 0.055) / 1.055) ** 2.4
    })
  }

  return linear(1) * 0.2126 + linear(3) * 0.7152 + linear(5) * 0.0722
}

const contrast = (foreground: string, background: string) => {
  const a = luminance(foreground)
  const b = luminance(background)

  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

it.live("small semantic and state text has at least 4.5:1 contrast on supported surfaces", () =>
  Effect.gen(function* () {
    const color = yield* loadColor

    Array.forEach(["canvas", "surface", "raised"], (surface) => {
      Array.forEach(["text", "muted", ...tones], (text) => {
        const ratio = contrast(color(text), color(surface))
        assert.ok(ratio >= 4.5, `${text} on ${surface}: ${ratio.toFixed(2)}:1`)
      })
    })

    assert.ok(contrast(color("accentText"), color("accent")) >= 4.5)
    assert.ok(contrast(color("accentText"), color("completed")) >= 4.5)

    yield* Console.log(
      `Minimum state contrast on badge surface: ${Array.min(
        Array.map(tones, (state) => contrast(color(state), color("surface"))),
        Num.Order
      ).toFixed(2)}:1`
    )
  })
)

it.live("focus indication has at least 3:1 contrast against each supported dark surface", () =>
  Effect.gen(function* () {
    const color = yield* loadColor

    Array.forEach(["canvas", "surface", "raised"], (surface) => {
      assert.ok(contrast(color("focus"), color(surface)) >= 3)
    })
  })
)
