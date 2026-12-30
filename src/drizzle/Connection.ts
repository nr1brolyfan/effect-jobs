import { Cause, Effect, Option, References, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { isSqlError, type SqlError } from "effect/sql/SqlError"
import type { Cleanup } from "../core/Cleanup.js"
import { Invalid, StorageError, TransactionRequired } from "../core/Errors.js"
import { Name } from "../core/Policy.js"
import type * as Store from "../core/Store.js"
import * as Telemetry from "../core/Telemetry.js"
import * as Client from "../storage/Client.js"
import * as Engine from "../storage/Engine.js"
import type * as Queries from "../storage/Queries.js"

export interface Options {
  /** One application-owned tenant or shard. Defaults to "default". */
  readonly namespace?: string
  /** Schedule an earlier wake-up in the same commit, e.g. through an Alchemy DO callback. */
  readonly wake?: (at: number) => Effect.Effect<void, StorageError>
  /** Install one domain retention policy for this namespace. */
  readonly cleanup?: Cleanup
}

export interface Database {
  readonly $client: SqlClient.SqlClient
}

const current = (client: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<never>()
    const active = yield* Effect.serviceOption(client.transactionService)

    // Effect 4.2 gives each physical client its own transaction key. Reject mixed-client
    // scopes even when this particular client has no binding in the current fiber.
    for (const key of context.mapUnsafe.keys()) {
      if (
        key !== client.transactionService.key &&
        (key.startsWith("effect/sql/SqlClient/TransactionConnection/") ||
          key.startsWith("@effect/sql-sqlite-do/SqliteClient/SqliteTransaction/"))
      ) {
        return yield* new TransactionRequired({ reason: "active" })
      }
    }

    if (Option.isNone(active)) {
      return undefined
    }

    yield* SqlClient.activeTransactionConnection(active.value).pipe(
      Effect.mapError(() => new TransactionRequired({ reason: "ended" }))
    )

    return active.value
  })

class ApplicationFailure<E> {
  readonly error: E
  constructor(error: E) {
    this.error = error
  }
}

/** Separate transaction-control failures from the application's own error channel. */
const unknown = () => new StorageError({ operation: "transaction", outcome: "Unknown" })

const transactionFailure = <E>(
  reason: Cause.Reason<ApplicationFailure<E> | SqlError | StorageError>
): Cause.Reason<E | StorageError> => {
  if (Cause.isFailReason(reason)) {
    const error = reason.error instanceof ApplicationFailure ? reason.error.error : unknown()

    return Cause.makeFailReason<E | StorageError>(error).annotate(Cause.reasonAnnotations(reason))
  }

  // Effect promotes a failed rollback to a defect. Keep independent failures
  // and interruptions, without exposing SQL or treating rollback as confirmed.
  return Cause.isDieReason(reason) && isSqlError(reason.defect)
    ? Cause.makeFailReason(unknown()).annotate(Cause.reasonAnnotations(reason))
    : reason
}

// The pinned PostgreSQL driver skips ROLLBACK when a connection has already
// closed. In that case withTransaction returns only the original body failure.
// Preserve the original cause and add the missing control uncertainty.
const ready = Schema.is(Schema.Struct({ target: Schema.Struct({ state: Schema.Literal("ready") }) }))

const observe = (client: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    if (client.driver !== "drizzle-postgres") {
      return
    }

    const active = yield* Effect.serviceOption(client.transactionService)

    if (Option.isNone(active) || !ready(active.value[0])) {
      return yield* unknown()
    }
  })

const begin =
  (client: SqlClient.SqlClient): Client.Transaction =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.flatMap(References.TracerEnabled, (enabled) => {
      // When the socket closes during ROLLBACK, the pinned transaction
      // finalizer can replace the application's exit with a SQL defect.
      // Retain that exit per evaluation, including defects and interrupts.
      let original: Cause.Cause<E> = Cause.empty

      const guarded = body.pipe(
        Effect.withTracerEnabled(enabled),
        Effect.onExit((exit) => {
          if (exit._tag === "Success") {
            return Effect.void
          }

          original = exit.cause

          return observe(client)
        }),
        Effect.mapError((error) => new ApplicationFailure(error))
      )

      // Normalize the driver's exit even when interruption triggered rollback.
      // The driver's own span may contain raw SQL; only trace the guarded body.
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            restore(client.withTransaction(guarded).pipe(Effect.withTracerEnabled(false)))
          )

          if (exit._tag === "Success") {
            return exit.value
          }

          const failure = Cause.fromReasons(exit.cause.reasons.map(transactionFailure<E | StorageError>))

          return yield* Effect.failCause(Cause.combine(original, failure))
        })
      )
    })

export const make = <D extends Database>(
  db: D,
  options: Options,
  queries: (db: D, space: string) => Queries.Service
): Effect.Effect<Store.Service, Invalid> =>
  Effect.gen(function* () {
    const space = yield* Schema.decodeEffect(Name)(options.namespace ?? "default").pipe(
      Effect.mapError(() => new Invalid({ field: "namespace" }))
    )

    const { wake } = options

    const client = Client.make({
      identity: db.$client,
      defaultMode: "joined",
      current: current(db.$client),
      begin: begin(db.$client),
      ...(wake ? { wake: (at: number) => Telemetry.invoke(wake(at)) } : {})
    })

    return Engine.make({
      client,
      queries: queries(db, space),
      ...(options.cleanup ? { cleanup: options.cleanup } : {})
    })
  })
