import { expect, test } from "vitest"
import { assertComplete } from "../postgresql/MatrixReport.js"

const report = () => ({
  success: true,
  numPassedTests: 13,
  testResults: [
    "apps/playground-worker/tests/demo/Publication.test.ts",
    "apps/playground-worker/tests/details-integration/PersistenceDetails.pg.test.ts",
    "apps/playground-worker/tests/operators/MigrationEnforcement.pg.test.ts",
    "tests/postgresql/Jobs.test.ts",
    "tests/postgresql/Repeat.test.ts",
    "tests/postgresql/CreationTime.test.ts",
    "tests/postgresql/AttemptHistory.test.ts",
    "tests/postgresql/Flow.test.ts",
    "tests/postgresql/NativeEnqueueCause.test.ts",
    "tests/postgresql/Observability.test.ts",
    "tests/postgresql/Schema.test.ts",
    "tests/postgresql/operators/Operators.test.ts",
    "tests/qualification/d6-pg/qualification.test.ts"
  ].map((name) => ({
    name: `/repo/${name}`,
    status: "passed",
    assertionResults: [{ status: "passed", fullName: "example" }]
  }))
})

test("matrix accepts only complete successful reports", () => {
  expect(() => assertComplete(report(), "/repo/")).not.toThrow()

  for (const status of ["pending", "skipped", "todo", "failed"]) {
    const result = report()
    result.testResults[0]!.assertionResults[0]!.status = status
    expect(() => assertComplete(result, "/repo/")).toThrow()
  }

  const missing = report()
  missing.testResults.pop()
  expect(() => assertComplete(missing, "/repo/")).toThrow()
  const empty = report()
  empty.testResults[0]!.assertionResults = []
  expect(() => assertComplete(empty, "/repo/")).toThrow()
  const failed = report()
  failed.success = false
  expect(() => assertComplete(failed, "/repo/")).toThrow()
})
