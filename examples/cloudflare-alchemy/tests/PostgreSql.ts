// Requires the surrounding qualification runner's one disposable, owned database.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createPool } from "drizzle-orm/postgres/client"
import * as Schema from "effect/Schema"
import { migration } from "./Migrate.ts"
assert(process.env.EXAMPLE_TEST_DATABASE_URL)

const admin = createPool({
  url: process.env.EXAMPLE_TEST_DATABASE_URL,
  connectTimeout: 2000,
  max: 1,
  reconnect: false
})

let created = false

try {
  await admin.query("CREATE SCHEMA alchemy_example")
  created = true

  for (const statement of migration.split(";").filter((sql) => sql.trim())) {
    await admin.query(statement)
  }

  for (const script of [
    ".toolchain/Cleanup.mjs",
    "tests/Run.ts",
    "tests/FullApp.ts",
    "tests/FlowRuntime.ts",
    ".toolchain/Commit.mjs"
  ]) {
    const result = spawnSync("node", [script], {
      timeout: 120000,
      encoding: "utf8",
      env: process.env
    })

    assert.ifError(result.error)
    assert.equal(result.status, 0, `${script} failed: ${(result.stdout ?? "") + (result.stderr ?? "")}`)
    console.log(result.stdout)
  }

  assert.deepEqual(
    (
      await admin.query("SELECT issued FROM alchemy_example.invoices WHERE invoice_id='invoice-reject'", [], {
        mode: "object"
      })
    ).rows,
    [{ issued: false }]
  )

  assert.deepEqual(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM alchemy_example.receipts WHERE operation_id='tenant-a/rollback-request'",
        [],
        { mode: "object" }
      )
    ).rows,
    [{ n: 0 }]
  )

  const rows: unknown = (
    await admin.query(
      "SELECT i.issued, r.job_id, j.state FROM alchemy_example.invoices i JOIN alchemy_example.receipts r USING(tenant_id,invoice_id) JOIN alchemy_example.jobs j ON j.id=r.job_id",
      [],
      { mode: "object" }
    )
  ).rows

  assert(
    Schema.is(
      Schema.Array(
        Schema.Struct({ issued: Schema.Literal(true), state: Schema.String, job_id: Schema.NonEmptyString })
      )
    )(rows)
  )

  assert.deepEqual(
    rows.map((row) => row.state).sort((a, b) => a.localeCompare(b)),
    ["Active", "Active", "Completed", "Completed", "Pending"]
  )

  assert.deepEqual(
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name='effect-jobs-alchemy-example'",
        [],
        { mode: "object" }
      )
    ).rows,
    [{ n: 0 }]
  )

  console.log("real PG domain/receipt/job atomic result and zero surviving invocation SQL sessions PASS")
} finally {
  try {
    if (created) {
      await admin.query("DROP SCHEMA alchemy_example CASCADE")
    }
  } finally {
    await admin.end()
  }
}
