// @effect-diagnostics unstableApiUsage:off
import assert from "node:assert/strict"
import { Connection, createPool, PgError } from "drizzle-orm/postgres/client"
import { Effect, Logger, Redacted, References } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { openInvocation } from "../src/Invocation.js"
import { handleIssue } from "../src/Issue.js"

const database = process.env.EXAMPLE_TEST_DATABASE_URL
assert(database)

const settings = {
  databaseUrl: Redacted.make(database),
  providerUrl: "https://unused.invalid"
}

const requestId = "synthetic-commit-reply-loss"
const details = "synthetic-private-commit-detail"
let commits = 0
let prearms = 0
let nudges = 0
const logs = []

const issue = handleIssue(
  () => ({
    prearm: () =>
      Effect.sync(() => {
        prearms++
      }),
    wake: () =>
      Effect.sync(() => {
        nudges++
      })
  }),
  (tenantId, input, reportCommit) =>
    Effect.gen(function* () {
      const invocation = yield* openInvocation(settings)

      return yield* invocation.issue(tenantId, input, reportCommit)
    })
)

// oxlint-disable-next-line typescript/unbound-method -- The fault injection forwards the original receiver.
const query = Connection.prototype.query
const issuing = new WeakSet()

Connection.prototype.query = async function (sql, ...args) {
  const result = await query.call(this, sql, ...args)

  if (sql.includes("INSERT INTO alchemy_example.receipts")) {
    issuing.add(this)
  }

  // Readiness also uses transactions. Lose only the invoice transaction's reply.
  if (sql === "commit" && issuing.delete(this)) {
    assert.equal(result.command, "COMMIT", "fault must follow a real PostgreSQL COMMIT")
    commits++
    throw new PgError({ code: "08006", message: details })
  }

  return result
}

try {
  const response = HttpServerResponse.toWeb(
    await Effect.runPromise(
      issue.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://example.invalid/issue", {
              method: "POST",
              headers: { authorization: "Bearer development-bob" },
              body: JSON.stringify({ invoiceId: "invoice-b", requestId })
            })
          )
        ),
        Effect.provide(
          Logger.layer([
            Logger.make((options) => {
              if (options.message[0] === "billing issue completed") {
                logs.push({
                  annotations: options.fiber.getRef(References.CurrentLogAnnotations),
                  causes: options.cause.reasons
                })
              }
            })
          ])
        )
      )
    )
  )

  assert.equal(response.status, 503)
  assert.equal(await response.text(), "")
  assert.equal(commits, 1)
  assert.equal(prearms, 1)
  assert.equal(nudges, 0)

  assert.deepEqual(logs, [
    {
      annotations: {
        phase: "issue",
        commit: "unconfirmed",
        wake: "not-attempted",
        status: 503,
        outcome: "response-prepared"
      },
      causes: []
    }
  ])
} finally {
  Connection.prototype.query = query
}

const reader = createPool({
  url: database,
  max: 1,
  connectTimeout: 2000,
  reconnect: false
})

try {
  const { rows } = await reader.query(
    `SELECT i.issued, j.state, r.job_id, j.id
     FROM alchemy_example.receipts r
     JOIN alchemy_example.invoices i USING (tenant_id, invoice_id)
     JOIN alchemy_example.jobs j ON j.operation_id = r.operation_id
     WHERE r.operation_id = $1`,
    [`tenant-b/${requestId}`],
    { mode: "object" }
  )

  assert.equal(rows.length, 1)
  const [receipt] = rows
  assert.equal(receipt.issued, true)
  assert.equal(receipt.state, "Pending")
  assert.equal(receipt.job_id, receipt.id)
} finally {
  await reader.end()
}

console.log(
  "real PG COMMIT with synthetic lost reply: empty 503, unconfirmed diagnostic, durable receipt, no replay or nudge PASS"
)
