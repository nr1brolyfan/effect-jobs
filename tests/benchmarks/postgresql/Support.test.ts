import * as Array from "effect/Array"
import { expect, test } from "vitest"
import { plan } from "./Support.ts"

test("requires explicit execution and bounds the workload", () => {
  expect(plan([]).run).toBe(false)

  expect(plan(["--run", "--smoke"])).toStrictEqual({
    run: true,
    duration: 5,
    rate: 20,
    workers: 3,
    total: 100
  })

  Array.forEach(
    [
      ["--url", "foreign"],
      ["--rate", "NaN"],
      ["--duration", "Infinity"],
      ["--duration", "0"],
      ["--rate", "0.5"],
      ["--workers", "9"],
      ["--duration", "3600", "--rate", "500"]
    ],
    (args) => {
      expect(() => plan(args)).toThrow()
    }
  )
})
