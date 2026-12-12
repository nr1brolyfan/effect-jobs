// @effect-diagnostics unstableApiUsage:off
import { describe, expect, it } from "vitest"
import {
  Duration,
  Cause,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Option,
  Stream
} from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as PgClient from "@effect/sql-pg/PgClient"
import * as Native from "../../../src/postgresql/PostgreSqlNative.js"
import { PostgreSqlFailure } from "../../../src/postgresql/PostgreSqlTransaction.js"

class DomainFailure extends Data.TaggedError("DomainFailure")<{}> {}

const fixture = (failedControl?: "BEGIN" | "ROLLBACK" | "COMMIT" | "release") =>
  Effect.gen(function* () {
    const statements: string[] = []
    const controlError = new SqlError({
      reason: new ConnectionError({
        cause: "private-control",
        message: "private-control"
      })
    })
    const execute: Connection["execute"] = (text) =>
      Effect.suspend(() => {
        statements.push(text)
        return text === failedControl ? Effect.fail(controlError) : Effect.succeed([])
      })
    const connection: Connection = {
      execute,
      executeUnprepared: execute,
      executeRaw: (text, values) => execute(text, values, undefined),
      executeStream: () => Stream.empty,
      executeValues: () => Effect.die("Unexpected values query"),
      executeValuesUnprepared: () => Effect.die("Unexpected values query")
    }
    const client = yield* SqlClient.make({
      driver: "test",
      acquirer: Effect.succeed(connection),
      transactionAcquirer: Effect.acquireRelease(Effect.succeed(connection), () =>
        failedControl === "release" ? Effect.die(controlError) : Effect.void
      ),
      compiler: PgClient.makeCompiler(),
      spanAttributes: []
    }).pipe(Effect.provide(Reactivity.layer))
    return {
      adapter: Native.make({ client, operationTimeout: Duration.millis(1000) }),
      client,
      statements
    }
  })

describe("owned native transaction Cause preservation", () => {
  it.each(["established", "standalone"] as const)(
    "retains original mixed reasons and uncertain rollback on %s",
    async (mode) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* fixture("ROLLBACK")
          // A body can use the native SQL error type in either channel.
          const error = new SqlError({
            reason: new ConnectionError({ cause: "private-body-fail" })
          })
          const defect = new SqlError({
            reason: new ConnectionError({ cause: "private-body-die" })
          })
          const original = Cause.combine(Cause.fail(error), Cause.die(defect))
          let calls = 0
          const body = () =>
            Effect.suspend(() => {
              calls++
              return Effect.failCause(original)
            })
          const result = yield* Effect.exit(
            mode === "established"
              ? db.adapter.withTransaction(body)
              : db.adapter.ownedTransaction(body)
          )
          expect(Exit.isFailure(result)).toBe(true)
          if (Exit.isFailure(result)) {
            expect(result.cause.reasons.slice(0, 2)).toEqual(original.reasons)
            expect(result.cause.reasons.slice(2)).toEqual([
              expect.objectContaining({
                _tag: "Fail",
                error: new PostgreSqlFailure({ commitKnowledge: "Unknown" })
              })
            ])
            expect(Cause.pretty(result.cause)).not.toContain("private-control")
          }
          expect(calls).toBe(1)
          expect(db.statements).toEqual(["BEGIN", "ROLLBACK"])
        })
      )
    }
  )

  it("joins an active client without acquiring or issuing nested controls", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* fixture()
        const error = new DomainFailure()
        const result = yield* Effect.exit(
          db.client.withTransaction(
            Effect.gen(function* () {
              const active = Effect.serviceOption(db.client.transactionService)
              const outer = Option.getOrThrow(yield* active)
              yield* db.adapter.withTransaction(() =>
                Effect.gen(function* () {
                  expect(Option.getOrThrow(yield* active)).toBe(outer)
                })
              )
              expect(db.statements).toEqual(["BEGIN"])
              return yield* error
            })
          )
        )
        expect(result).toEqual(Exit.fail(error))
        expect(db.statements).toEqual(["BEGIN", "ROLLBACK"])
      })
    ))

  it("keeps the original interruption and sanitizes failed rollback", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* fixture("ROLLBACK")
        const entered = yield* Deferred.make<void>()
        const fiber = yield* Effect.forkChild(
          db.adapter.ownedTransaction(() =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          )
        )
        yield* Deferred.await(entered)
        const result = yield* Fiber.interrupt(fiber).pipe(
          Effect.andThen(Fiber.await(fiber))
        )
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) {
          expect(result.cause.reasons.map((reason) => reason._tag)).toEqual([
            "Interrupt",
            "Fail"
          ])
          expect(result.cause.reasons[1]).toMatchObject({
            error: new PostgreSqlFailure({ commitKnowledge: "Unknown" })
          })
          expect(Cause.pretty(result.cause)).not.toContain("private-control")
        }
        expect(db.statements).toEqual(["BEGIN", "ROLLBACK"])
      })
    ))

  it("keeps a failed COMMIT unknown without replay or inferred rollback", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* fixture("COMMIT")
        let calls = 0
        const result = yield* Effect.exit(
          db.adapter.ownedTransaction(() =>
            Effect.sync(() => {
              calls++
              return "written"
            })
          )
        )
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) {
          expect(result.cause.reasons).toEqual([
            expect.objectContaining({
              _tag: "Fail",
              error: new PostgreSqlFailure({ commitKnowledge: "Unknown" })
            })
          ])
        }
        expect(calls).toBe(1)
        expect(db.statements).toEqual(["BEGIN", "COMMIT"])
      })
    )
  })

  it("reports failed BEGIN without entering the callback or inferring rollback", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* fixture("BEGIN")
        const result = yield* Effect.exit(
          db.adapter.ownedTransaction(() => Effect.die("Unexpected callback"))
        )
        expect(result).toEqual(
          Exit.fail(new PostgreSqlFailure({ commitKnowledge: "Unknown" }))
        )
        expect(db.statements).toEqual(["BEGIN"])
      })
    ))

  it("keeps a failed release unknown without retrying COMMIT or issuing ROLLBACK", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* fixture("release")
        const result = yield* Effect.exit(db.adapter.ownedTransaction(() => Effect.void))
        expect(result).toEqual(
          Exit.fail(new PostgreSqlFailure({ commitKnowledge: "Unknown" }))
        )
        expect(db.statements).toEqual(["BEGIN", "COMMIT"])
      })
    ))
})
