import { mkdtempDisposableSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { expect, test } from "vitest"
import * as Baseline from "./UnlockBaseline.ts"

test("both historical receipt branches use the pinned baseline build contract", () => {
  using root = mkdtempDisposableSync(resolve(tmpdir(), "historical-client-path-"))
  const files = ["apps/website/dist/Client.js", "apps/playground-worker/dist/Worker.js"]

  for (const file of files) {
    mkdirSync(resolve(root.path, file, ".."), { recursive: true })
    writeFileSync(resolve(root.path, file), file)
  }

  const baseline = { ...Baseline.artifacts(root.path), twoHexFieldsAnd123Rejected: true }
  const receipt = JSON.stringify({ baseline })
  expect(Baseline.verify(root.path, receipt)).toEqual(baseline)

  expect(() =>
    Baseline.verify(root.path, JSON.stringify({ baseline: { ...baseline, head: "wrong" } }))
  ).toThrow()

  for (const file of files) {
    writeFileSync(resolve(root.path, file), "tampered")
    expect(() => Baseline.verify(root.path, receipt)).toThrow()
    writeFileSync(resolve(root.path, file), file)
  }
})
