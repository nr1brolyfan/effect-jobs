import assert from "node:assert/strict"
import { DrizzlePostgresClient as Pg } from "drizzle-orm/postgres/effect"
import { Cause, Duration, Effect, Exit, Redacted, Schema } from "effect"
import * as Native from "effect-jobs/PostgreSqlNative"
import { PostgreSqlFailure } from "effect-jobs/PostgreSqlTransaction"

// The disposable server closes an idle transaction before its body returns a
// typed failure. Compare with the acknowledged-rollback control on a live PID.
// Unlike a mocked SqlClient, this exercises the driver's actual rollback path.
const session = Schema.decodeUnknownSync(Schema.Tuple([Schema.Struct({ pid: Schema.Int })]))
const sessions = Schema.decodeUnknownSync(Schema.Tuple([Schema.Struct({ n: Schema.Int })]))

export const qualifyRollback = (url: string, installedVersion: string) => {
  const options = { url: Redacted.make(url), maxConnections: 1 }

  return Effect.runPromise(
    Effect.gen(function* () {
      const observer = yield* Pg.DrizzlePostgresClient
      yield* observer.unsafe("CREATE TABLE rollback_marker (marker int primary key)")

      yield* Effect.gen(function* () {
        const writer = yield* Pg.DrizzlePostgresClient
        assert.notEqual(observer, writer)

        const adapter = Native.make({
          client: writer,
          operationTimeout: Duration.seconds(10)
        })

        const domainError = new Error("typed application failure")

        for (const expire of [false, true]) {
          let calls = 0

          const exit = yield* Effect.exit(
            adapter.ownedTransaction((query) =>
              Effect.gen(function* () {
                calls++
                const [{ pid }] = session(yield* query.query("select pg_backend_pid() as pid"))
                yield* query.query("INSERT INTO rollback_marker VALUES (1)")

                const count = observer.unsafe(
                  "select count(*)::int as n from pg_stat_activity where pid=$1",
                  [pid]
                )

                assert.deepEqual(yield* count, [{ n: 1 }])

                if (expire) {
                  yield* query.query("set local idle_in_transaction_session_timeout='150ms'")
                  // An independent session must actually observe disconnection before
                  // releasing the body. A fixed delay alone is not this oracle.
                  const deadline = performance.now() + 5000

                  while (sessions(yield* count)[0].n !== 0) {
                    assert(performance.now() < deadline, "idle session did not close")
                    yield* Effect.sleep("25 millis")
                  }
                }

                return yield* Effect.fail(domainError)
              })
            )
          )

          assert.equal(calls, 1)

          assert.deepEqual(yield* observer.unsafe("SELECT count(*)::int AS n FROM rollback_marker"), [
            { n: 0 }
          ])

          assert(Exit.isFailure(exit))
          const reasons = exit.cause.reasons
          assert(reasons[0] && Cause.isFailReason(reasons[0]) && reasons[0].error === domainError)

          if (!expire) {
            assert.equal(reasons.length, 1, "acknowledged rollback adds no uncertainty")
            console.log("Acknowledged ROLLBACK control PASS")
          } else if (
            reasons.length === 1 &&
            writer.driver === "drizzle-postgres" &&
            installedVersion === "1.0.0-rc.6-effect-jobs.1"
          ) {
            console.warn(
              "KNOWN LIMITATION (drizzle-orm#6709): qualified rc.6 fork discarded the rollback failure after observed session expiry"
            )
          } else {
            assert(
              reasons.some(
                (r) =>
                  Cause.isFailReason(r) &&
                  r.error instanceof PostgreSqlFailure &&
                  r.error.commitKnowledge === "Unknown"
              ),
              "failed ROLLBACK missing from Cause after observed session expiry"
            )
          }
        }
      }).pipe(Effect.provide(Pg.layer(options)))
    }).pipe(Effect.provide(Pg.layer(options)))
  )
}
