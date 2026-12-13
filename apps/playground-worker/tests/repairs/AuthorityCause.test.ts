import * as Fixtures from "@effect-jobs/playground-contracts/Fixtures"
import { Repairs } from "@effect-jobs/playground-contracts/Repairs"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import { Cause, Effect, Exit, Layer, Redacted } from "effect"
import { JobEnqueue } from "effect-jobs/JobEnqueue"
import * as SqlClient from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
// @effect-diagnostics unstableApiUsage:off
// Exercise pinned native SQL transactions with a deterministic, finite driver.
import { describe, expect, it } from "vitest"
import * as Authority from "../../src/persistence/authority/PostgreSqlAuthority.js"
import * as OperatorTransactions from "../../src/persistence/authority/PostgreSqlOperatorTransactions.js"
import * as RepairTransactions from "../../src/persistence/authority/PostgreSqlRepairTransactions.js"
import { LocalPrivate } from "../../src/persistence/authority/PrivateMode.js"
import { CommandTransactionFailure } from "../../src/persistence/commands/Transactions.js"
import * as Documents from "../../src/scenarios/PrivateDocument.js"
import * as Http from "../../src/server/HttpApplication.js"
import { Application } from "../../src/server/Services.js"
import { runPromise } from "../scenarios/Setup.js"
import * as SqlFixture from "../SqlFixture.js"

const sqlFailure = () =>
  new SqlError({ reason: new ConnectionError({ cause: "private-provider-diagnostic" }) })

const fixture = (failure?: Cause.Cause<SqlError>, rollbackFails = false, failInTraffic = false) =>
  Effect.gen(function* () {
    const statements: string[] = []

    const row = {
      sandbox_id: Fixtures.sandbox.ref.sandboxId,
      generation: 1,
      expires_at: 100000,
      db_now: 1000,
      retained_jobs: 0,
      demo_owned: !failInTraffic
    }

    const execute: Connection["execute"] = (text) =>
      Effect.suspend(() => {
        statements.push(text)

        if (text === "ROLLBACK" && rollbackFails) {
          return Effect.fail(sqlFailure())
        }

        if (["BEGIN", "COMMIT", "ROLLBACK"].includes(text)) {
          return Effect.succeed([])
        }

        if (failure && (!failInTraffic || text.includes("operation='PrivateTraffic'"))) {
          return Effect.failCause(failure)
        }

        return Effect.succeed([row])
      })

    const sql = yield* SqlFixture.client(SqlFixture.connection(execute))
    const pg = SqlFixture.postgres(sql)

    const services = yield* Authority.make("authority_cause", pg).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provide(Layer.mock(JobEnqueue, {})),
      Effect.provide(Documents.keysLayer)
    )

    return { authority: services.authority, transactions: services.transactions, sql, statements }
  })

const operations = ["issue", "describe", "authenticate"] as const
const access = { sandbox: Fixtures.sandbox }

it("preserves the original defect beside a failed scenario admission", async () => {
  const defect = new Error("synthetic transaction defect")

  await runPromise(
    Effect.gen(function* () {
      const db = yield* fixture(Cause.combine(Cause.fail(sqlFailure()), Cause.die(defect)))
      const request = { sandbox: Fixtures.sandbox.ref, requestId: "mixed-admission" }

      const result = yield* Effect.exit(
        db.transactions.owned(access, request, "Scenario", () => Effect.die("unexpected transaction body"))
      )

      expect(Exit.isFailure(result)).toBe(true)

      if (Exit.isFailure(result)) {
        expect(result.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail", "Die"])
        expect(result.cause.reasons.find(Cause.isDieReason)?.defect).toBe(defect)
      }

      expect(db.statements.at(-1)).toBe("ROLLBACK")
    })
  )
})

describe.each(["operator", "repair"] as const)("%s receipt transaction", (kind) => {
  const defect = Cause.die({ reason: "sql fixture defect" })
  const interrupted = Cause.interrupt(41)

  it.each([defect, interrupted])("preserves mixed SQL failure reasons", async (other) => {
    await runPromise(
      Effect.gen(function* () {
        const db = yield* fixture(Cause.combine(Cause.fail(sqlFailure()), other))
        const request = { sandbox: Fixtures.sandbox.ref, requestId: "receipt-probe" }

        const result = yield* Effect.gen(function* () {
          if (kind === "operator") {
            const transactions = yield* OperatorTransactions.make("authority_cause")

            return yield* transactions.lookup(access, request).pipe(Effect.asVoid)
          }

          const transactions = yield* RepairTransactions.make("authority_cause")

          return yield* transactions.lookup(access, request, "Repair").pipe(Effect.asVoid)
        }).pipe(Effect.provideService(SqlClient.SqlClient, db.sql), Effect.exit)

        expect(Exit.isFailure(result)).toBe(true)

        if (Exit.isFailure(result)) {
          expect(result.cause.reasons).toEqual([
            Cause.makeFailReason(new CommandTransactionFailure({ commitKnowledge: "Unknown" })),
            ...other.reasons
          ])

          expect(result.cause.reasons[1]).toBe(other.reasons[0])
        }

        expect(db.statements.filter((text) => text === "BEGIN")).toHaveLength(1)
        expect(db.statements.filter((text) => text === "ROLLBACK")).toHaveLength(1)
        expect(db.statements).not.toContain("COMMIT")
      })
    )
  })
})

describe("authority preserves bounded native failure reasons", () => {
  it("preserves expected domain codes together with rollback defects", async () => {
    await runPromise(
      Effect.gen(function* () {
        const db = yield* fixture(undefined, true)

        const result = yield* Effect.exit(
          db.authority.describe({
            sandbox: {
              ...Fixtures.sandbox,
              ref: { ...Fixtures.sandbox.ref, generation: 2 }
            }
          })
        )

        expect(Exit.isFailure(result)).toBe(true)

        if (Exit.isFailure(result)) {
          expect(result.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail", "Die"])
          const first = result.cause.reasons[0]!

          if (Cause.isFailReason(first)) {
            expect(first.error).toEqual(new PlaygroundError({ code: "stale-generation" }))
          }
        }

        expect(db.statements.filter((text) => text === "ROLLBACK")).toHaveLength(1)
      })
    )
  })

  it.each(operations)("preserves successful %s without replay", async (operation) => {
    await runPromise(
      Effect.gen(function* () {
        const db = yield* fixture()

        const value = yield* operation === "issue"
          ? db.authority.issue()
          : operation === "describe"
            ? db.authority.describe(access)
            : db.authority.authenticate(Redacted.make("a".repeat(64)))

        expect(value).toBeDefined()

        expect(db.statements.filter((text) => text === "BEGIN")).toHaveLength(
          operation === "authenticate" ? 0 : 1
        )

        expect(db.statements.filter((text) => text === "COMMIT")).toHaveLength(
          operation === "authenticate" ? 0 : 1
        )
      })
    )
  })

  for (const operation of operations) {
    it.each([
      ["Fail", () => Cause.fail(sqlFailure()), ["Fail"]],
      ["Die", () => Cause.die(new Error("private-caller-defect")), ["Die"]],
      [
        "Fail+Die",
        () => Cause.combine(Cause.fail(sqlFailure()), Cause.die("private-caller-defect")),
        ["Fail", "Die"]
      ],
      [
        "Fail+Interrupt",
        () => Cause.combine(Cause.fail(sqlFailure()), Cause.interrupt(41)),
        ["Fail", "Interrupt"]
      ]
    ] as const)(`${operation} retains %s structure and bounded diagnostics`, async (_name, make, tags) => {
      await runPromise(
        Effect.gen(function* () {
          const original = make()
          const db = yield* fixture(original)

          const result = yield* Effect.exit(
            operation === "issue"
              ? db.authority.issue().pipe(Effect.asVoid)
              : operation === "describe"
                ? db.authority.describe(access).pipe(Effect.asVoid)
                : db.authority.authenticate(Redacted.make("a".repeat(64))).pipe(Effect.asVoid)
          )

          expect(Exit.isFailure(result)).toBe(true)

          if (Exit.isFailure(result)) {
            expect(result.cause.reasons.map((reason) => reason._tag)).toEqual(tags)

            for (const reason of result.cause.reasons) {
              if (Cause.isFailReason(reason)) {
                expect(reason.error).toEqual(new PlaygroundError({ code: "unavailable" }))
              }

              if (Cause.isDieReason(reason)) {
                expect(reason.defect).toEqual(new Error("Sandbox authority defect"))
              }

              if (Cause.isInterruptReason(reason)) {
                expect(reason).toBe(original.reasons.find(Cause.isInterruptReason))
              }
            }

            expect(JSON.stringify(result.cause)).not.toContain("private-")
          }

          expect(db.statements.filter((text) => text === "BEGIN")).toHaveLength(
            operation === "authenticate" ? 0 : 1
          )
        })
      )
    })
  }

  it.each([
    ["Die", Cause.die("private-traffic-defect")],
    ["Interrupt", Cause.interrupt(41)]
  ] as const)("describe preserves Fail+%s during private traffic refresh", async (tag, other) => {
    await runPromise(
      Effect.gen(function* () {
        const db = yield* fixture(Cause.combine(Cause.fail(sqlFailure()), other), false, true)
        const result = yield* Effect.exit(db.authority.describe(access))
        expect(Exit.isFailure(result)).toBe(true)

        if (Exit.isFailure(result)) {
          const [failure] = result.cause.reasons
          expect(result.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail", tag])

          expect(failure && Cause.isFailReason(failure) && failure.error).toEqual(
            new PlaygroundError({ code: "unavailable" })
          )

          expect(JSON.stringify(result.cause)).not.toContain("private-")
        }

        expect(db.statements.filter((text) => text === "BEGIN")).toHaveLength(1)
        expect(db.statements.filter((text) => text === "ROLLBACK")).toHaveLength(1)
        expect(db.statements).not.toContain("COMMIT")
      })
    )
  })

  it.each(["issue", "describe"] as const)(
    "%s retains native rollback Die and HTTP exports only unavailable",
    async (operation) => {
      await runPromise(
        Effect.gen(function* () {
          const db = yield* fixture(Cause.fail(sqlFailure()), true)

          const execute = () =>
            operation === "issue"
              ? db.authority.issue().pipe(Effect.asVoid)
              : db.authority.describe(access).pipe(Effect.asVoid)

          const result = yield* Effect.exit(execute())
          expect(Exit.isFailure(result)).toBe(true)

          if (Exit.isFailure(result)) {
            expect(result.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail", "Die"])
          }

          expect(db.statements.filter((text) => text === "ROLLBACK")).toHaveLength(1)
          const repairs = yield* Repairs.pipe(Effect.provide(Layer.mock(Repairs, {})))
          const origin = "https://playground.example"
          const token = "b".repeat(64)

          const headers = {
            Origin: origin,
            "Content-Type": "application/json",
            ...(operation === "describe"
              ? {
                  Cookie: `__Host-playground=${"a".repeat(64)}; __Host-playground-csrf=${token}`,
                  "X-Playground-CSRF": token
                }
              : {})
          }

          const response = yield* Http.handle(
            new Request(`${origin}/api/sandbox${operation === "issue" ? "/issue" : ""}`, {
              method: "POST",
              headers
            }),
            origin,
            () => true
          ).pipe(
            Effect.provide(
              Layer.mock(Application, {
                repairs,
                issue: db.authority.issue,
                authenticate: () => Effect.succeed(access),
                describe: db.authority.describe
              })
            ),
            Effect.provideService(LocalPrivate, true)
          )

          expect(response.status).toBe(503)
          const text = yield* Effect.promise(() => response.text())
          expect(JSON.parse(text)).toEqual({ code: "unavailable" })
          expect(response.headers.has("Set-Cookie")).toBe(false)
          expect(db.statements.filter((text) => text === "ROLLBACK")).toHaveLength(2)
        })
      )
    }
  )
})
