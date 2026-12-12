import assert from "node:assert/strict"
import { Schema } from "effect"

const decodeReport = Schema.decodeUnknownSync(
  Schema.Struct({
    success: Schema.Boolean,
    numPassedTests: Schema.Int,
    testResults: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        status: Schema.String,
        assertionResults: Schema.Array(Schema.Struct({ status: Schema.String, fullName: Schema.String }))
      })
    )
  })
)

export const assertComplete = (input: unknown, root: string) => {
  const result = decodeReport(input)
  assert.equal(result.success, true)

  const expected = [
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
  ]

  assert.deepEqual(
    result.testResults.map((file) => file.name).sort(),
    expected.map((path) => root + path).sort()
  )

  for (const file of result.testResults) {
    assert(file.assertionResults.length > 0, `Empty suite: ${file.name}`)
    assert.equal(file.status, "passed")

    for (const test of file.assertionResults) {
      assert.equal(test.status, "passed", `Non-passing test: ${test.fullName}`)
    }
  }

  return result.numPassedTests
}
