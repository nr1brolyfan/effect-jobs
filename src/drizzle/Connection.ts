import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Iterable from "effect/Iterable"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import * as SqlError from "effect/sql/SqlError"
import * as String from "effect/String"
import type { Cleanup } from "../core/Cleanup.ts"
import { Invalid, StorageError, TransactionRequired } from "../core/Errors.ts"
import { Name } from "../core/Policy.ts"
import type * as Store from "../core/Store.ts"
import * as Telemetry from "../core/Telemetry.ts"
import * as Client from "../storage/Client.ts"
import * as Engine from "../storage/Engine.ts"
import type * as Queries from "../storage/Queries.ts"
import * as Wire from "./Wire.ts"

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
    const mixed = Iterable.some(
      context.mapUnsafe.keys(),
      (key) =>
        key !== client.transactionService.key &&
        (String.startsWith(key, "effect/sql/SqlClient/TransactionConnection/") ||
          String.startsWith(key, "@effect/sql-sqlite-do/SqliteClient/SqliteTransaction/"))
    )

    yield* Effect.fail(new TransactionRequired({ reason: "active" })).pipe(Effect.when(Effect.succeed(mixed)))

    return yield* Option.match(active, {
      onNone: () => Effect.undefined,
      onSome: (connection) =>
        SqlClient.activeTransactionConnection(connection).pipe(
          Effect.mapError(() => new TransactionRequired({ reason: "ended" })),
          Effect.as(connection)
        )
    })
  })

class ApplicationFailure<E> extends Data.Class<{ readonly error: E }> {}

/** Separate transaction-control failures from the application's own error channel. */
const unknown = (reason: StorageError["reason"]) =>
  new StorageError({ operation: "transaction", outcome: "Unknown", reason })

const transactionFailure = <E>(
  reason: Cause.Reason<ApplicationFailure<E> | SqlError.SqlError | StorageError>
): Cause.Reason<E | StorageError> => {
  const failure = (error: unknown) =>
    Cause.makeFailReason<E | StorageError>(
      Option.match(
        Option.liftPredicate(
          error,
          (value): value is ApplicationFailure<E> => value instanceof ApplicationFailure
        ),
        {
          onSome: (value) => value.error,
          onNone: () => unknown(Wire.reason(error))
        }
      )
    ).annotate(Cause.reasonAnnotations(reason))

  return Match.value(reason).pipe(
    Match.tagsExhaustive({
      Fail: ({ error }) => failure(error),
      // A rollback defect also promotes the wrapped body failure to Die.
      // Restore its typed channel while preserving independent defects.
      Die: (die) =>
        Boolean.match(die.defect instanceof ApplicationFailure || SqlError.isSqlError(die.defect), {
          onTrue: () => failure(die.defect),
          onFalse: () => die
        }),
      Interrupt: (interrupt) => interrupt
    })
  )
}

// The pinned PostgreSQL driver skips ROLLBACK when a connection has already
// closed. In that case withTransaction returns only the original body failure.
// Preserve the original cause and add the missing control uncertainty.
const ready = Schema.is(Schema.Struct({ target: Schema.Struct({ state: Schema.Literal("ready") }) }))

const observe = (client: SqlClient.SqlClient) =>
  Boolean.match(client.driver === "drizzle-postgres", {
    onFalse: () => Effect.void,
    onTrue: () =>
      Effect.flatMap(Effect.serviceOption(client.transactionService), (active) =>
        Boolean.match(
          Option.exists(active, (connection) => ready(connection[0])),
          {
            onTrue: () => Effect.void,
            onFalse: () => Effect.fail(unknown("Connection"))
          }
        )
      )
  })

const begin =
  (client: SqlClient.SqlClient): Client.Transaction =>
  <A, E, R>(body: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const enabled = yield* References.TracerEnabled
      // When the socket closes during ROLLBACK, the pinned transaction
      // finalizer can replace the application's exit with a SQL defect.
      // Retain that exit per evaluation, including defects and interrupts.
      const original = yield* Ref.make<Cause.Cause<E>>(Cause.empty)

      const guarded = body.pipe(
        Effect.withTracerEnabled(enabled),
        Effect.onExit((exit) =>
          Exit.match(exit, {
            onSuccess: () => Effect.void,
            onFailure: (cause) => Ref.set(original, cause).pipe(Effect.andThen(() => observe(client)))
          })
        ),
        Effect.mapError((error) => new ApplicationFailure({ error }))
      )

      // Normalize the driver's exit even when interruption triggered rollback.
      // The driver's own span may contain raw SQL; only trace the guarded body.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            restore(client.withTransaction(guarded).pipe(Effect.withTracerEnabled(false)))
          )

          return yield* Exit.match(exit, {
            onSuccess: Effect.succeed,
            onFailure: (cause) => {
              const failure = Cause.fromReasons(
                Array.map(cause.reasons, transactionFailure<E | StorageError>)
              )

              return Effect.flatMap(Ref.get(original), (saved) => {
                // A SQL defect after a successful body can mean failed cleanup or
                // connection release. Never turn it into a recoverable COMMIT failure.
                const combined = Cause.combine(saved, failure)

                const control = Boolean.match(
                  saved.reasons.length === 0 &&
                    Array.some(
                      cause.reasons,
                      (reason) => Cause.isDieReason(reason) && SqlError.isSqlError(reason.defect)
                    ),
                  {
                    onTrue: () =>
                      Cause.combine(combined, Cause.die(new Error("SQL transaction finalizer failed"))),
                    onFalse: () => combined
                  }
                )

                return Effect.failCause(control).pipe(
                  Effect.onError((cause) => Telemetry.recordStorageErrors(cause))
                )
              })
            }
          })
        })
      )
    })

const scan: Client.Transaction = (read) =>
  read.pipe(Effect.onError((cause) => Telemetry.recordStorageErrors(cause)))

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
      ...Boolean.match(db.$client.driver === "drizzle-postgres", {
        onTrue: () => ({ scan }),
        onFalse: () => ({})
      }),
      ...Option.match(Option.fromNullishOr(wake), {
        onNone: () => ({}),
        onSome: (schedule) => {
          const wake = (at: number) => Telemetry.invoke(schedule(at))

          return { wake }
        }
      })
    })

    return yield* Engine.make({
      client,
      queries: queries(db, space),
      ...Option.match(Option.fromNullishOr(options.cleanup), {
        onNone: () => ({}),
        onSome: (cleanup) => ({ cleanup })
      })
    })
  })
