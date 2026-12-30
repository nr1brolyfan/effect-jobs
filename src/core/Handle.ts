import { Effect, Match, Option, Schema, Stream } from "effect"
import { access, Client } from "./Client.js"
import * as Codec from "./Codec.js"
import {
  type AccessError,
  type ChangeError,
  Invalid,
  NotFound,
  RunFailed,
  StorageError,
  type SubmitError
} from "./Errors.js"
import * as Model from "./Model.js"
import { SelectiveRetry } from "./Operation.js"
import { Rollback } from "./Store.js"
import * as Telemetry from "./Telemetry.js"
import * as Time from "./Time.js"

export type ReadError = AccessError | Invalid

export interface Run<Success, Error, R = never> {
  readonly id: string
  readonly status: Effect.Effect<Model.Status, ReadError, Client>
  readonly progress: Effect.Effect<Model.Progress | null, ReadError, Client>
  readonly await: Effect.Effect<Success, Error | ReadError | RunFailed, Client | R>
  readonly events: Stream.Stream<Model.Event, ReadError, Client>
  readonly eventsAfter: (cursor: number) => Stream.Stream<Model.Event, ReadError, Client>
  readonly children: Stream.Stream<Model.Status, ReadError, Client>
  readonly cancel: Effect.Effect<Model.Status, ChangeError, Client>
  readonly pause: Effect.Effect<Model.Status, ChangeError, Client>
  readonly resume: Effect.Effect<Model.Status, ChangeError, Client>
  readonly reschedule: (schedule: Time.Schedule) => Effect.Effect<Model.Status, ChangeError, Client>
  readonly retry: (
    options?: typeof SelectiveRetry.Type
  ) => Effect.Effect<Run<Success, Error, R>, ChangeError, Client>
}

export type Of<J extends Codec.Contract> = Run<
  J["success"]["Type"],
  J["error"]["Type"],
  J["success"]["DecodingServices"] | J["error"]["DecodingServices"]
>

export const decode = Effect.fnUntraced(function* <J extends Codec.Contract>(
  job: J,
  row: Model.Receipt
): Effect.fn.Return<
  J["success"]["Type"],
  J["error"]["Type"] | StorageError | RunFailed,
  J["success"]["DecodingServices"] | J["error"]["DecodingServices"]
> {
  const { failure, result } = row

  if (row.state === "Succeeded" && result !== null) {
    return yield* Codec.decode<J["success"]>(job.success, result)
  }

  if (row.state === "Failed" && failure === "Domain" && result !== null) {
    const error = yield* Codec.decode<J["error"]>(job.error, result)

    return yield* Effect.fail<J["error"]["Type"]>(error)
  }

  const reason = Match.value(row.state).pipe(
    Match.when("Failed", () =>
      failure === null || failure === "Domain" ? ("InvalidData" as const) : failure
    ),
    Match.whenOr("Expired", "Cancelled", "Defected", (state) => state),
    Match.orElse(() => "InvalidData" as const)
  )

  return yield* new RunFailed({ id: row.id, reason })
})

/** Handles keep only portable schemas and the durable ID. Rebinding requires the matching catalog. */
export const make = <J extends Codec.Contract>(job: J, id: string): Of<J> => {
  const address = { name: job.name, version: job.version, id }

  const clientForRun = Effect.gen(function* () {
    if (!Schema.is(Model.Id)(id)) {
      return yield* new NotFound()
    }

    return yield* access(job)
  })

  const load = Effect.flatMap(clientForRun, (client) => client.storage.read(address))
  const status = Effect.map(load, Model.status)

  const change = (command: Model.Command) =>
    Effect.flatMap(clientForRun, (client) => client.storage.change(address, command))

  const eventsAfter = (cursor: number) =>
    Stream.paginate(
      cursor,
      Effect.fnUntraced(function* (after) {
        if (!Schema.is(Model.Count)(after)) {
          return yield* new Invalid({ field: "cursor" })
        }

        const client = yield* clientForRun
        const events = yield* client.storage.events(address, after)
        const last = events.at(-1)

        if (
          events.some(
            (event, index) =>
              event.id !== id ||
              event.cursor !== after + index + 1 ||
              Model.identity(event) !== Model.identity(job)
          )
        ) {
          return yield* new StorageError({ operation: "decode", outcome: "NotCommitted" })
        }

        if (!last) {
          const row = yield* load

          if (after > row.revision) {
            return yield* new Invalid({ field: "cursor" })
          }

          if (Model.terminal(row.state) && after === row.revision) {
            return [events, Option.none<number>()] as const
          }

          yield* Effect.sleep("100 millis")
        }

        return [
          events,
          last && Model.terminal(last.state) ? Option.none<number>() : Option.some(last?.cursor ?? after)
        ] as const
      })
    )

  return {
    id,
    status,
    progress: Effect.map(status, (value) => value.progress),
    await: Effect.gen(function* () {
      while (true) {
        const row = yield* load

        if (Model.terminal(row.state)) {
          return yield* decode(job, Model.receipt(row))
        }

        yield* Effect.sleep("100 millis")
      }
    }),
    events: eventsAfter(0),
    eventsAfter,
    children: Stream.paginate(
      0,
      Effect.fnUntraced(function* (after) {
        const client = yield* clientForRun
        yield* client.storage.read(address)
        const page = yield* client.storage.list({ parentId: id }, after)

        return [page.items, Option.fromNullishOr(page.next)] as const
      })
    ),
    cancel: change(Model.Command.Cancel()),
    pause: change(Model.Command.Pause()),
    resume: change(Model.Command.Resume()),
    reschedule: Effect.fnUntraced(function* (schedule) {
      if (!Time.isSchedule(schedule)) {
        return yield* new Invalid({ field: "delay/at" })
      }

      return yield* change(Model.Command.Reschedule({ schedule }))
    }),
    retry: Effect.fnUntraced(function* (options) {
      if (options !== undefined && !Schema.is(SelectiveRetry)(options)) {
        return yield* new Invalid({ field: "children" })
      }

      const next = yield* change(Model.Command.Retry({ failedChildren: options !== undefined }))

      return make(job, next.id)
    })
  }
}

export const submit = Effect.fnUntraced(
  function* <J extends Codec.Contract>(
    job: J,
    input: J["input"]["Type"],
    options: Codec.SubmitOptions = {},
    signal: string | null = null
  ): Effect.fn.Return<Of<J>, SubmitError, Client | J["input"]["EncodingServices"]> {
    const client = yield* Client

    const prepare = (now: number) =>
      client.contracts.has(job)
        ? Codec.prepare(job, input, options, now, signal)
        : Effect.fail(new Invalid({ field: "catalog" }))

    const id = yield* client.storage.submit(client.mode, prepare)

    yield* Effect.annotateCurrentSpan({
      "job.id": id,
      "job.name": job.name,
      "job.version": job.version,
      "job.mode": client.mode,
      "job.workflow": signal !== null
    })

    return make(job, id)
  },
  Telemetry.observe("Jobs.submit"),
  Effect.onError(() => Effect.flatten(Rollback))
)
