import { expect, it } from "vitest"
import { additions, identify, snapshot } from "../tools/lint/Check.ts"

const finding = (line: number) => ({
  filename: "src/Job.ts",
  code: "effect-jobs(no-if)",
  message: "Use Match",
  labels: [{ span: { line, column: 1 } }] as const
})

it("only accepts the existing occurrences on unchanged lines, even when moved", () => {
  const existing = snapshot(identify([finding(1)], () => "if (x) {"))
  const moved = identify([finding(2)], () => "\nif (x) {")
  expect(snapshot(moved)).toBe(existing)
  expect(additions(existing, moved)).toEqual([])
  const duplicate = identify([finding(1), finding(2)], () => "if (x) {\nif (x) {")
  expect(additions(existing, duplicate)).toEqual([duplicate[1]])
  const changed = identify([finding(1)], () => "if (y) {")
  expect(additions(existing, changed)).toEqual(changed)
})

it("never transfers exceptions across files, rules or columns", () => {
  const issue = finding(1)
  const existing = snapshot(identify([issue], () => "if (x) {"))

  const changed = identify(
    [
      { ...issue, filename: "src/Worker.ts" },
      { ...issue, code: "effect-jobs(no-loop)" },
      { ...issue, labels: [{ span: { line: 1, column: 4 } }] }
    ],
    () => "if (x) {"
  )

  expect(additions(existing, changed)).toEqual(changed)
  expect(snapshot([])).toBe("")
})

it.each(["test", "unit", "e2e"])("keeps .%s suites out of the legacy list", (kind) => {
  const findings = identify([{ ...finding(1), filename: `tests/Job.${kind}.ts` }], () => "if (x) {")
  expect(additions(snapshot(findings), findings)).toEqual(findings)
})
