import { Effect, flow, Predicate, Schema } from "effect"
import { StorageError } from "../core/Errors.js"
import * as Model from "../core/Model.js"
import * as Operation from "../core/Operation.js"
import * as Schedule from "../core/Schedule.js"
import { Timestamp } from "../core/Time.js"
import * as Queries from "../storage/Queries.js"

const readError = () => new StorageError({ operation: "read", outcome: "NotCommitted" })
// Effect SQL otherwise exposes raw query results and driver errors to the
// tracer before we have an opportunity to decode or sanitize them.
export const read = flow(Effect.withTracerEnabled(false), Effect.mapError(readError))
export const write = flow(Effect.withTracerEnabled(false), Effect.mapError(Queries.writeError))

export const rows =
  <S extends Schema.Codec<unknown, unknown>>(schema: S) =>
  <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>) =>
    query.pipe(
      read,
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(schema))),
      Effect.mapError((error) => (error instanceof StorageError ? error : Queries.corrupt()))
    )

export const count = <E>(query: Effect.Effect<ReadonlyArray<{ readonly total: number }>, E>) =>
  query.pipe(
    read,
    Effect.flatMap((rows) => Schema.decodeUnknownEffect(Model.Count)(rows[0]?.total)),
    Effect.mapError((error) => (error instanceof StorageError ? error : Queries.corrupt()))
  )

export const entry = Schema.Struct({
  ...Queries.Entry.fields,
  owner: Schema.String.pipe(Schema.NullOr),
  generation: Model.Count
}).check(
  Schema.makeFilter(
    (value) => value.row.details.worker === value.owner && value.row.details.generation === value.generation
  )
)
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
  (row.details.execution?.rules ?? [])
    .filter((rule) => rule.algorithm === "concurrency")
    .map((rule) => ({ space, id: row.id, meter: rule.id, capacity: rule.limit }))

export const encodeRow = (row: Model.Row) =>
  Schema.encodeEffect(Model.Row)(row).pipe(
    Effect.map((encoded) => ({ ...encoded, owner: row.details.worker, generation: row.details.generation })),
    Effect.mapError(Queries.corrupt)
  )
export const encodeEvent = (value: Model.Event) =>
  Schema.encodeEffect(Schema.fromJsonString(Model.Event))(value).pipe(Effect.mapError(Queries.corrupt))
export const encodeTrigger = (record: Schedule.Record) =>
  Schema.encodeEffect(Schema.fromJsonString(Schedule.Record))(record).pipe(Effect.mapError(Queries.corrupt))

export const returned = <A, E>(query: Effect.Effect<ReadonlyArray<A>, E>): Queries.Query<boolean> =>
  query.pipe(
    write,
    Effect.map((rows) => rows.length === 1)
  )

export const earliest = (times: ReadonlyArray<number | null>) => {
  const available = times.filter(Predicate.isNotNull)

  return available.length ? Math.min(...available) : null
}
