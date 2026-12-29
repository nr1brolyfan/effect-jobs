import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { Run } from "effect-jobs"
import { test } from "vitest"

const theme = await readFile(new URL("../../../playground/src/ui/Theme.stylex.ts", import.meta.url), "utf8")

// Source literals let the contrast checks run before foundation has
// installed React/StyleX. These checks do not qualify compilation or DOM behavior.
const palette = new Map<string, string>()

for (const [, name, hex] of theme.matchAll(/(\w+):\s*"(#[0-9a-f]{6})"/g)) {
  assert(name && hex)
  palette.set(name, hex)
}

const color = (name: string) => {
  const hex = palette.get(name)
  assert(hex, `Missing theme color: ${name}`)

  return hex
}

const tones = ["completed", "active", "pending", "warning", "failure", "paused", "cancelled"]

for (const state of Run.State.literals) {
  assert(theme.includes(`${state}:`), state)
}

const luminance = (hex: string) => {
  const linear = (offset: number) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255

    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  }

  return linear(1) * 0.2126 + linear(3) * 0.7152 + linear(5) * 0.0722
}

const contrast = (foreground: string, background: string) => {
  const a = luminance(foreground)
  const b = luminance(background)

  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

test("small semantic and state text has at least 4.5:1 contrast on supported surfaces", () => {
  for (const surface of ["canvas", "surface", "raised"]) {
    for (const text of ["text", "muted", ...tones]) {
      const ratio = contrast(color(text), color(surface))
      assert.ok(ratio >= 4.5, `${text} on ${surface}: ${ratio.toFixed(2)}:1`)
    }
  }

  assert.ok(contrast(color("accentText"), color("accent")) >= 4.5)
  assert.ok(contrast(color("accentText"), color("completed")) >= 4.5)

  console.log(
    `Minimum state contrast on badge surface: ${Math.min(...tones.map((state) => contrast(color(state), color("surface")))).toFixed(2)}:1`
  )
})

test("focus indication has at least 3:1 contrast against each supported dark surface", () => {
  for (const surface of ["canvas", "surface", "raised"]) {
    assert.ok(contrast(color("focus"), color(surface)) >= 3)
  }
})
