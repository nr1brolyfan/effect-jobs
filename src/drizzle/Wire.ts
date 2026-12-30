import { flow } from "effect"
import * as Array from "effect/Array"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as SqlError from "effect/sql/SqlError"
import { StorageError } from "../core/Errors.ts"
import * as Model from "../core/Model.ts"
import * as Operation from "../core/Operation.ts"
import * as Schedule from "../core/Schedule.ts"
import { Timestamp } from "../core/Time.ts"
import * as Queries from "../storage/Queries.ts"

const reasons = {
  ConnectionError: "Connection",
  DeadlockError: "Deadlock",
  SerializationError: "Serialization",
  LockTimeoutError: "LockTimeout",
  StatementTimeoutError: "StatementTimeout",
  UniqueViolation: "Constraint",
  ConstraintError: "Constraint",
  AuthenticationError: "Authentication",
  AuthorizationError: "Authorization",
  SqlSyntaxError: "Other",
  UnknownError: "Other"
} satisfies Record<SqlError.SqlErrorReason["_tag"], StorageError["reason"]>

// Drizzle wraps a failed query in EffectDrizzleQueryError with a Cause.
// Keep only the reason; its SQL, parameters and driver exception are private.
export const reason = (error: unknown): StorageError["reason"] =>
  Option.liftPredicate(error, SqlError.isSqlError).pipe(
    Option.orElse(() =>
      Option.liftPredicate(error, Predicate.isTagged("EffectDrizzleQueryError")).pipe(
        Option.filter(Predicate.hasProperty("cause")),
        Option.map((query) => query.cause),
        Option.filter(Cause.isCause),
        Option.filter((cause) => cause.reasons.length === 1),
        Option.flatMap(Cause.findErrorOption),
        Option.filter(SqlError.isSqlError)
      )
    ),
    Option.match({ onSome: (sql) => reasons[sql.reason._tag], onNone: () => "Other" })
  )

const queryError = (operation: "read" | "write") => (error: unknown) =>
  new StorageError({ operation, outcome: "NotCommitted", reason: reason(error) })

// Effect SQL otherwise exposes raw query results and driver errors to the
// tracer before we have an opportunity to decode or sanitize them.
export const read = flow(Effect.withTracerEnabled(false), Effect.mapError(queryError("read")))
export const write = flow(Effect.withTracerEnabled(false), Effect.mapError(queryError("write")))

export const rows = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const decode = flow(Schema.decodeUnknownEffect(Schema.Array(schema)), Effect.mapError(Queries.corrupt))

  return <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>) => query.pipe(read, Effect.flatMap(decode))
}

export const count = <E>(query: Effect.Effect<ReadonlyArray<{ readonly total: number }>, E>) =>
  query.pipe(
    read,
    Effect.flatMap((rows) =>
      Schema.decodeUnknownEffect(Model.Count)(rows[0]?.total).pipe(Effect.mapError(Queries.corrupt))
    )
  )

const entry = Schema.Struct({
  ...Queries.Entry.fields,
  owner: Schema.String.pipe(Schema.NullOr),
  generation: Model.Count
}).check(
  Schema.makeFilter(
    (value) => value.row.details.worker === value.owner && value.row.details.generation === value.generation
  )
)

export const entries = rows(entry)
export const event = Schema.Struct({
  id: Model.Id,
  cursor: Model.Count,
  body: Schema.fromJsonString(Model.Event)
}).check(Schema.makeFilter((value) => value.body.id === value.id && value.body.cursor === value.cursor))
export const schedule = Schema.Struct({
  ...Model.Reference.fields,
  id: Schema.String,
  due: Timestamp.pipe(Schema.NullOr),
  paused: Schema.Boolean,
  body: Schema.fromJsonString(Schedule.Record)
}).check(
  Schema.makeFilter((value) => {
    const { definition } = value.body

    return (
      definition.id === value.id &&
      definition.job.name === value.name &&
      definition.job.version === value.version &&
      value.due === value.body.due &&
      value.paused === value.body.paused
    )
  })
)
export const notification = Schema.Struct({ id: Model.Id, token: Schema.String, state: Model.State })
export const operation = Schema.Struct({
  sequence: Model.Count.check(Schema.isGreaterThan(0)),
  id: Schema.String,
  target: Schema.String,
  body: Schema.fromJsonString(Operation.Receipt)
}).check(
  Schema.makeFilter((row) => row.id === row.body.request.key && row.target === row.body.request.target)
)
export const encodeOperation = (value: Operation.Receipt) =>
  Schema.encodeEffect(Schema.fromJsonString(Operation.Receipt))(value).pipe(Effect.mapError(Queries.corrupt))
export const time = Schema.Struct({ at: Timestamp.pipe(Schema.NullOr) })
// Routing freezes the job, shared policy and parent limits for every subsequent attempt.
export const requirements = (space: string, row: Model.Row) =>
  Array.map(
    Array.filter(row.details.execution?.rules ?? [], (rule) => rule.algorithm === "concurrency"),
    (rule) => ({ space, id: row.id, meter: rule.id, capacity: rule.limit })
  )

const rowEncoder = Schema.encodeEffect(Model.Row)
const eventEncoder = Schema.encodeEffect(Schema.fromJsonString(Model.Event))
export const encodeRow = (row: Model.Row) =>
  rowEncoder(row).pipe(
    Effect.map((encoded) => ({ ...encoded, owner: row.details.worker, generation: row.details.generation })),
    Effect.mapError(Queries.corrupt)
  )
export const encodeEvent = (value: Model.Event) => eventEncoder(value).pipe(Effect.mapError(Queries.corrupt))
export const encodeTrigger = (record: Schedule.Record) =>
  Schema.encodeEffect(Schema.fromJsonString(Schedule.Record))(record).pipe(Effect.mapError(Queries.corrupt))

export const returned = <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>): Queries.Query<boolean> =>
  query.pipe(
    write,
    Effect.map((rows) => rows.length === 1)
  )

// Unlike a conditional write, a skipped row here must abort the transition.
export const requireRows =
  (expected: number) =>
  <E>(query: Effect.Effect<ReadonlyArray<unknown>, E>): Queries.Query<void> =>
    query.pipe(
      write,
      Effect.filterOrFail((rows) => rows.length === expected, Queries.writeError),
      Effect.asVoid
    )

export const earliest = (times: ReadonlyArray<number | null>) => {
  const available = Array.filter(times, Predicate.isNotNull)

  return Array.match(available, { onEmpty: () => null, onNonEmpty: Array.min(Number.Order) })
}
