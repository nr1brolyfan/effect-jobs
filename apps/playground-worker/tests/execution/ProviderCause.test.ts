import { sandbox } from "@effect-jobs/playground-contracts/Fixtures"
import { Cause, Effect, Exit } from "effect"
import { JobId } from "effect-jobs/JobId"
import { SqlClient } from "effect/sql/SqlClient"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import { describe, expect, it } from "vitest"
import * as Provider from "../../src/execution/PostgreSqlProvider.js"
import { FakeProvider, type ProviderCommand } from "../../src/providers/FakeProvider.js"
import * as Handlers from "../../src/scenarios/Handlers.js"
import * as Plan from "../../src/scenarios/Plan.js"
import { definitions, runPromise } from "../scenarios/Setup.js"
import * as SqlFixture from "../SqlFixture.js"

const queryError = new SqlError({ reason: new ConnectionError({ cause: "synthetic query" }) })
const rollbackError = new SqlError({ reason: new ConnectionError({ cause: "synthetic rollback" }) })

const command: ProviderCommand = {
  sandbox: sandbox.ref,
  producer: { operation: "playground.synthetic", operationId: "probe", slot: "welcome-email" },
  workload: "welcome-email",
  behavior: "success",
  semanticProjection: new Uint8Array([42])
}

const setup = (rollbackFails: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlFixture.client(
      SqlFixture.connection((text) => {
        if (text === "ROLLBACK" && rollbackFails) {
          return Effect.fail(rollbackError)
        }

        return ["BEGIN", "COMMIT", "ROLLBACK"].includes(text) ? Effect.succeed([]) : Effect.fail(queryError)
      })
    )

    const provider = yield* Provider.make("provider_test").pipe(Effect.provideService(SqlClient, sql))

    return { sql, provider }
  })

describe("PostgreSQL provider failures", () => {
  it.each([false, true])(
    "bounds query errors and retains rollback defects (rollback fails: %s)",
    async (rollbackFails) => {
      const { sql, provider } = await Effect.runPromise(setup(rollbackFails))
      const raw = await Effect.runPromiseExit(sql.withTransaction(sql.unsafe("SELECT 1")))
      const actual = await Effect.runPromiseExit(provider.execute(command))
      expect.assert(Exit.isFailure(raw) && Exit.isFailure(actual))

      // The pinned transaction manager promotes the body failure on failed rollback.
      // The application restores only that body and preserves the exact cleanup error.
      expect(raw.cause.reasons.map((reason) => reason._tag)).toEqual(
        rollbackFails ? ["Die", "Die"] : ["Fail"]
      )

      expect(actual.cause.reasons.map((reason) => reason._tag)).toEqual(
        rollbackFails ? ["Fail", "Die"] : ["Fail"]
      )

      const failure = actual.cause.reasons.find(Cause.isFailReason)
      expect(failure?.error._tag).toBe("ResponseLost")
      expect(Object.keys(failure!.error)).toEqual(["_tag"])

      if (rollbackFails) {
        expect(raw.cause.reasons.filter(Cause.isDieReason).map((reason) => reason.defect)).toEqual([
          queryError,
          rollbackError
        ])

        expect(actual.cause.reasons.find(Cause.isDieReason)?.defect).toBe(rollbackError)
      }
    }
  )

  it("keeps every defect and interruption through provider and handler translation", async () => {
    const defect = new Error("synthetic rollback defect")
    const interruption = Cause.makeInterruptReason(777)

    const failure = Cause.fromReasons([
      Cause.makeFailReason(queryError),
      Cause.makeDieReason(defect),
      interruption,
      Cause.makeFailReason(queryError)
    ])

    // Inject at the transaction boundary so both occurrences of the same
    // query error reach the provider without deduplication in the driver.
    const sql = await Effect.runPromise(
      SqlFixture.client(SqlFixture.connection(() => Effect.die("unexpected SQL")))
    )

    const transaction = Object.assign(sql, { withTransaction: () => Effect.failCause(failure) })

    const provider = await Effect.runPromise(
      Provider.make("provider_test").pipe(Effect.provideService(SqlClient, transaction))
    )

    const result = await Effect.runPromiseExit(provider.execute(command))
    expect.assert(Exit.isFailure(result))
    expect(result.cause.reasons).toHaveLength(4)
    const fails = result.cause.reasons.filter(Cause.isFailReason)
    expect(fails).toHaveLength(2)

    for (const reason of fails) {
      expect(reason.error._tag).toBe("ResponseLost")
      expect(Object.keys(reason.error)).toEqual(["_tag"])
    }

    expect(fails[0]!.error).not.toBe(fails[1]!.error)
    expect(result.cause.reasons.find(Cause.isDieReason)?.defect).toBe(defect)
    expect(result.cause.reasons.find(Cause.isInterruptReason)).toBe(interruption)

    const [job] = await runPromise(
      Plan.plan({ sandbox: sandbox.ref, requestId: "mixed", scenario: "success", count: 1 }, sandbox.ref, 0)
    )

    const handler = await Effect.runPromiseExit(
      Handlers.execute("welcome-email")({
        payload: job!.payload,
        context: {
          jobId: JobId.make("provider-probe"),
          catalog: definitions.catalogFor(definitions.WelcomeEmail),
          producer: command.producer,
          nextFinalizationNumber: 1
        }
      }).pipe(Effect.provideService(FakeProvider, provider))
    )

    expect.assert(Exit.isFailure(handler))
    expect(handler.cause.reasons).toHaveLength(4)
    expect(handler.cause.reasons.find(Cause.isDieReason)?.defect).toBe(defect)
    expect(handler.cause.reasons.find(Cause.isInterruptReason)?.fiberId).toBe(777)

    expect(handler.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error._tag)).toEqual([
      "OutcomeUnknown",
      "OutcomeUnknown"
    ])
  })
})
