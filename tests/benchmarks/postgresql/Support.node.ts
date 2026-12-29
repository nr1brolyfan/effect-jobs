import assert from "node:assert/strict"
import { test } from "node:test"
import { plan } from "./Support.ts"

await test("requires explicit execution and bounds the workload", () => {
  assert.equal(plan([]).run, false)
  assert.deepEqual(plan(["--run", "--smoke"]), { run: true, duration: 5, rate: 20, workers: 3, total: 100 })

  for (const args of [
    ["--url", "foreign"],
    ["--rate", "NaN"],
    ["--duration", "Infinity"],
    ["--duration", "0"],
    ["--rate", "0.5"],
    ["--workers", "9"],
    ["--duration", "3600", "--rate", "500"]
  ]) {
    assert.throws(() => plan(args))
  }
})
