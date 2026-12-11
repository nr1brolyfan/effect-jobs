/** Effect SQL native PostgreSQL integration. No pool or migration ownership. */
// The native SQL contract is pinned to Effect 4.1.3.
// @effect-diagnostics unstableApiUsage:off
import { Cause, Effect, Exit, Layer, Option, Schema, Tracer, type Duration } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { isSqlError, type SqlError } from "effect/sql/SqlError"
import { durationMillis } from "../internal/policy/Retry.js"
import { EpochMillis } from "../JobPolicy.js"
import { PostgreSqlConfigurationError } from "./PostgreSqlSchema.js"
import {
  PostgreSqlApplication,
  PostgreSqlFailure,
  PostgreSqlInvalidHandle
} from "./PostgreSqlTransaction.js"
import type {
  ApplicationAdapter,
  PostgreSqlError,
  TransactionQuery
} from "./PostgreSqlTransaction.js"

/** Pass the same application-owned client to Drizzle and jobs: the bundled
 * DrizzlePostgresClient on rc.6 or the qualified PgClient from `@effect/sql-pg@4.1.3`.
 * Other SQL drivers/clients require
 * separate qualification; structural type compatibility is not a driver guarantee.
 * @category models
 */
export interface Options {
  readonly client: Pick<SqlClient, "transactionService" | "withTransaction">
  /** Finite query/body response deadline. Native control/release paths must also be
   * bounded by the application's configured client timeouts. */
  readonly operationTimeout: Duration.Duration
}

// The pinned clients consume the command tag internally. These exact diagnostics
// are emitted only by their checked COMMIT path when PostgreSQL replies ROLLBACK.
// Neither ordinary SQLSTATE failures at COMMIT nor subsequent cleanup prove this.
const acknowledgedCommitRollback = (driver: unknown, error: SqlError) => {
  const reason = error.reason
  if (
    reason._tag !== "UnknownError" ||
    !(reason.cause instanceof Error) ||
    Object.getPrototypeOf(reason.cause) !== Error.prototype
  ) {
    return false
  }
  return (
    (driver === "pg" &&
      reason.operation === "commit" &&
      reason.message === "PgClient: COMMIT rolled back an aborted transaction" &&
      reason.cause.message === "COMMIT rolled back an aborted transaction") ||
    (driver === "drizzle-postgres" &&
      reason.operation === "transaction" &&
      reason.message ===
        "COMMIT rolled back the transaction, because a statement in it failed earlier and its error was caught. Nothing in the transaction was saved." &&
      reason.cause.message === reason.message)
  )
}

/** Construct an adapter without borrowing connections or reading keys/env.
 * Ambient enqueue resolves this client's transactionService, with no fallback.
 * The transaction owner must sequence operations and await them in its callback;
 * retaining/forking transaction contexts outside that callback is unsupported.
 * Standalone rejects active same-client transactions and returns after native
 * checked COMMIT. Provider control failures retain Unknown; no automatic replay.
 * @category constructors
 */
export const make = (options: Options): ApplicationAdapter => {
  const operationTimeoutMillis = durationMillis(options.operationTimeout)
  if (!Schema.is(EpochMillis)(operationTimeoutMillis)) {
    throw new PostgreSqlConfigurationError({ field: "operationTimeout" })
  }
  const { client } = options
  const driver = "driver" in client ? client.driver : undefined
  // Protect the native transaction and its direct transaction-control spans. Restore the host tracer
  // inside the callback: application spans retain their own failure semantics.
  // Controls still see the original Exit, including rollback/release failures.
  const ownedNative = <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const host = yield* Tracer.Tracer
      let transactionSpan: Tracer.Span | undefined
      const tracer = Tracer.make({
        context: host.context,
        span(options) {
          const span = host.span(options)
          const isTransaction =
            transactionSpan === undefined && options.name === "sql.transaction"
          if (
            !isTransaction &&
            !(
              transactionSpan !== undefined &&
              Option.isSome(options.parent) &&
              options.parent.value === transactionSpan &&
              options.kind === "client"
            )
          ) {
            return span
          }
          const protectedSpan: Tracer.Span = {
            _tag: span._tag,
            name: span.name,
            get spanId() {
              return span.spanId
            },
            get traceId() {
              return span.traceId
            },
            parent: span.parent,
            annotations: span.annotations,
            get attributes() {
              return span.attributes
            },
            get links() {
              return span.links
            },
            sampled: span.sampled,
            kind: span.kind,
            get status() {
              return span.status
            },
            end(time, exit) {
              span.attribute(
                "jobs.native.outcome",
                Exit.isSuccess(exit) ? "success" : "unknown"
              )
              span.end(time, Exit.succeed(undefined))
            },
            attribute: (key, value) => span.attribute(key, value),
            event: (name, time, attributes) => span.event(name, time, attributes),
            addLinks: (links) => span.addLinks(links)
          }
          if (isTransaction) {
            transactionSpan = protectedSpan
          }
          return protectedSpan
        }
      })
      // Capture the callback Exit before native controls and release can combine
      // it with their own reasons. Keep the driver's interruptibility; project
      // the settled cause under the mask even when the caller has interrupted.
      let bodyExit: Exit.Exit<A, E> | undefined
      const transaction = client
        .withTransaction(
          body.pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                bodyExit = exit
              })
            ),
            Effect.withTracer(host)
          )
        )
        .pipe(Effect.withTracer(tracer))
      return yield* Effect.uninterruptibleMask((restore) =>
        restore(transaction).pipe(
          Effect.catchCause((cause) => {
            const original =
              bodyExit && Exit.isFailure(bodyExit) ? bodyExit.cause.reasons : []
            // Effect 4.1 can promote a body Fail to Die when a finalizer dies.
            const isBodyReason = (
              reason: Cause.Reason<E>,
              current: Cause.Reason<E | SqlError> | undefined
            ) =>
              reason === current ||
              (current !== undefined &&
                Cause.isFailReason(reason) &&
                Cause.isDieReason(current) &&
                reason.error === current.defect)
            const hasBodyPrefix = original.every((reason, index) =>
              isBodyReason(reason, cause.reasons[index])
            )
            // Combining with a finalizer can also deduplicate original reasons.
            const lifecycle = hasBodyPrefix
              ? cause.reasons.slice(original.length)
              : cause.reasons.filter(
                  (reason) =>
                    !original.some((bodyReason) => isBodyReason(bodyReason, reason))
                )
            return Effect.failCause(
              Cause.fromReasons<E | PostgreSqlFailure>([
                ...original,
                ...lifecycle.map((reason, index): Cause.Reason<E | PostgreSqlFailure> => {
                  const error = Cause.isFailReason(reason)
                    ? reason.error
                    : Cause.isDieReason(reason)
                      ? reason.defect
                      : undefined
                  if (!isSqlError(error)) {
                    return reason as Cause.Reason<E>
                  }
                  const rolledBack =
                    index === 0 &&
                    bodyExit !== undefined &&
                    Exit.isSuccess(bodyExit) &&
                    Cause.isFailReason(reason) &&
                    acknowledgedCommitRollback(driver, error)
                  return Cause.makeFailReason(
                    new PostgreSqlFailure({
                      commitKnowledge: rolledBack ? "NotCommitted" : "Unknown"
                    })
                  )
                })
              ])
            )
          })
        )
      )
    })
  const ambient: Effect.Effect<TransactionQuery, PostgreSqlError> = Effect.gen(
    function* () {
      const active = yield* Effect.serviceOption(client.transactionService)
      if (Option.isNone(active)) {
        return yield* new PostgreSqlInvalidHandle({ reason: "inactive-handle" })
      }
      const connection = active.value[0]
      return {
        query: (text, values = []) =>
          Effect.gen(function* () {
            const current = yield* Effect.serviceOption(client.transactionService)
            if (Option.isNone(current) || current.value[0] !== connection) {
              return yield* new PostgreSqlInvalidHandle({ reason: "inactive-handle" })
            }
            return yield* connection.execute(text, values, undefined).pipe(
              Effect.map((rows) =>
                rows.map((row) =>
                  Object.fromEntries(
                    Object.entries(row).map((entry) => [
                      entry[0],
                      typeof entry[1] === "bigint" ? entry[1].toString() : entry[1]
                    ])
                  )
                )
              ),
              Effect.catchCause((cause) =>
                Effect.failCause(
                  Cause.map(
                    cause,
                    (error) =>
                      new PostgreSqlFailure({
                        commitKnowledge:
                          error.reason._tag === "ConnectionError" ||
                          error.reason._tag === "StatementTimeoutError" ||
                          error.reason._tag === "LockTimeoutError"
                            ? "Unknown"
                            : "NotCommitted"
                      })
                  )
                )
              ),
              Effect.timeoutOrElse({
                duration: operationTimeoutMillis,
                orElse: () =>
                  Effect.fail(new PostgreSqlFailure({ commitKnowledge: "Unknown" }))
              })
            )
          })
      } satisfies TransactionQuery
    }
  )
  const withTransaction: ApplicationAdapter["withTransaction"] = (body) =>
    Effect.gen(function* () {
      const active = yield* Effect.serviceOption(client.transactionService)
      const run = Effect.flatMap(ambient, (query) => Effect.suspend(() => body(query)))
      return yield* Option.isSome(active) ? run : ownedNative(run)
    })
  return {
    ambient,
    // Explicit handles are not used to infer binding on this adapter.
    validate: () =>
      Effect.fail(new PostgreSqlInvalidHandle({ reason: "unqualified-handle" })),
    withTransaction,
    ownedTransaction: (body) =>
      Effect.gen(function* () {
        const active = yield* Effect.serviceOption(client.transactionService)
        if (Option.isSome(active)) {
          return yield* new PostgreSqlInvalidHandle({ reason: "active-transaction" })
        }
        return yield* ownedNative(
          Effect.flatMap(ambient, (query) =>
            Effect.suspend(() => body(query)).pipe(
              Effect.timeoutOrElse({
                duration: operationTimeoutMillis,
                orElse: () =>
                  Effect.fail(new PostgreSqlFailure({ commitKnowledge: "Unknown" }))
              })
            )
          )
        )
      })
  }
}
/** Supply the application-owned native client explicitly; starts no work.
 * @category layers
 */
export const layer = (options: Options) =>
  Layer.sync(PostgreSqlApplication, () => make(options))
