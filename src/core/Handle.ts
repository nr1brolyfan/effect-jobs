import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { access, Client } from "./Client.ts"
import * as Codec from "./Codec.ts"
import {
  type AccessError,
  type ChangeError,
  Invalid,
  NotFound,
  RunFailed,
  StorageError,
  type SubmitError
} from "./Errors.ts"
import * as Model from "./Model.ts"
import { SelectiveRetry } from "./Operation.ts"
import { Rollback, type SubmissionResult } from "./Store.ts"
import * as Telemetry from "./Telemetry.ts"
import * as Time from "./Time.ts"

export type ReadError = AccessError | Invalid

export interface Run<Success, Error, R = never> {
  readonly id: string
  /** Whether this namespace retains the given ID, name and version, in any execution state. */
  readonly exists: Effect.Effect<boolean, Exclude<ReadError, NotFound>, Client>
  readonly status: Effect.Effect<Model.Status, ReadError, Client>
  readonly progress: Effect.Effect<Model.Status["progress"], ReadError, Client>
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

/** `submission` is `Inserted` for a new run or `Existing` for a matching keyed submission. */
export type Submitted<J extends Codec.Contract> = Of<J> & SubmissionResult

export const decode = Effect.fnUntraced(function* <J extends Codec.Contract>(
  job: J,
  row: Model.Receipt
): Effect.fn.Return<
  J["success"]["Type"],
  J["error"]["Type"] | StorageError | RunFailed,
  J["success"]["DecodingServices"] | J["error"]["DecodingServices"]
> {
  const failure = Option.fromNullishOr(row.failure)
  const result = Option.fromNullishOr(row.result)

  const unavailable = () => {
    const reason = Match.value(row.state).pipe(
      Match.when("Failed", () =>
        failure.pipe(
          Option.filter((value) => value !== "Domain"),
          Option.getOrElse(() => "InvalidData" as const)
        )
      ),
      Match.whenOr("Expired", "Cancelled", "Defected", (state) => state),
      Match.orElse(() => "InvalidData" as const)
    )

    return Effect.fail(new RunFailed({ id: row.id, reason }))
  }

  return yield* Option.match(result, {
    onNone: unavailable,
    onSome: (encoded) =>
      Match.value(row.state).pipe(
        Match.when("Succeeded", () => Codec.decode<J["success"]>(job.success, encoded)),
        Match.when("Failed", () =>
          Boolean.match(Option.contains(failure, "Domain"), {
            onTrue: () =>
              Effect.flatMap(Codec.decode<J["error"]>(job.error, encoded), Effect.fail<J["error"]["Type"]>),
            onFalse: unavailable
          })
        ),
        Match.orElse(unavailable)
      )
  })
})

/** Handles keep only portable schemas and the durable ID. Rebinding requires the matching catalog. */
export const make = <J extends Codec.Contract>(job: J, id: string): Of<J> => {
  const address = { name: job.name, version: job.version, id }

  const clientForRun = Effect.gen(function* () {
    yield* Effect.fail(new NotFound()).pipe(Effect.when(Effect.succeed(!Schema.is(Model.Id)(id))))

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
        yield* Effect.fail(new Invalid({ field: "cursor" })).pipe(
          Effect.when(Effect.succeed(!Schema.is(Model.Count)(after)))
        )

        const client = yield* clientForRun
        const events = yield* client.storage.events(address, after)

        const invalid = Array.some(
          events,
          (event, index) =>
            event.id !== id ||
            event.cursor !== after + index + 1 ||
            Model.identity(event) !== Model.identity(job)
        )

        yield* Effect.fail(
          new StorageError({ operation: "decode", outcome: "NotCommitted", reason: "InvalidData" })
        ).pipe(Effect.when(Effect.succeed(invalid)))

        const next = yield* Option.match(Array.last(events), {
          onSome: (last) =>
            Effect.succeed(Option.filter(Option.some(last.cursor), () => !Model.terminal(last.state))),
          onNone: () =>
            Effect.gen(function* () {
              const row = yield* load

              yield* Effect.fail(new Invalid({ field: "cursor" })).pipe(
                Effect.when(Effect.succeed(after > row.revision))
              )

              return yield* Effect.as(Effect.sleep("100 millis"), after).pipe(
                Effect.when(Effect.succeed(!Model.terminal(row.state) || after !== row.revision))
              )
            })
        })

        return [events, next] as const
      })
    )

  const exists = Effect.flatMap(access(job), (client) => client.storage.exists(address))

  const progress = Effect.map(status, (value) => value.progress)

  const awaitResult = Effect.gen(function* () {
    const row = yield* Effect.repeat(load, {
      until: (current) =>
        Boolean.match(Model.terminal(current.state), {
          onTrue: () => Effect.succeed(true),
          onFalse: () => Effect.as(Effect.sleep("100 millis"), false)
        })
    })

    return yield* decode(job, Model.receipt(row))
  })

  const reschedule: Of<J>["reschedule"] = Effect.fnUntraced(function* (schedule) {
    yield* Effect.fail(new Invalid({ field: "delay/at" })).pipe(
      Effect.when(Effect.succeed(!Time.isSchedule(schedule)))
    )

    return yield* change(Model.Command.Reschedule({ schedule }))
  })

  const retry: Of<J>["retry"] = Effect.fnUntraced(function* (options) {
    yield* Effect.fail(new Invalid({ field: "children" })).pipe(
      Effect.when(Effect.succeed(options !== undefined && !Schema.is(SelectiveRetry)(options)))
    )

    const next = yield* change(Model.Command.Retry({ failedChildren: options !== undefined }))

    return make(job, next.id)
  })

  const children = Stream.paginate(
    0,
    Effect.fnUntraced(function* (after) {
      const client = yield* clientForRun
      yield* client.storage.read(address)
      const page = yield* client.storage.list({ parentId: id }, after)

      return [page.items, Option.fromNullishOr(page.next)] as const
    })
  )

  return {
    id,
    exists,
    status,
    progress,
    await: awaitResult,
    events: eventsAfter(0),
    eventsAfter,
    children,
    cancel: change(Model.Command.Cancel()),
    pause: change(Model.Command.Pause()),
    resume: change(Model.Command.Resume()),
    reschedule,
    retry
  }
}

export const submit = Effect.fnUntraced(
  function* <J extends Codec.Contract>(
    job: J,
    input: J["input"]["Type"],
    options: Codec.SubmitOptions = {},
    signal: Option.Option<string> = Option.none()
  ): Effect.fn.Return<Submitted<J>, SubmitError, Client | J["input"]["EncodingServices"]> {
    const client = yield* Client

    const prepare = (now: number) =>
      Boolean.match(client.contracts.has(job), {
        onTrue: () => Codec.prepare(job, input, options, now, signal),
        onFalse: () => Effect.fail(new Invalid({ field: "catalog" }))
      })

    const { id, submission } = yield* client.storage.submit(client.mode, prepare)

    yield* Effect.annotateCurrentSpan({
      "job.id": id,
      "job.name": job.name,
      "job.version": job.version,
      "job.mode": client.mode,
      "job.submission": submission,
      "job.workflow": Option.isSome(signal)
    })

    return { ...make(job, id), submission }
  },
  Telemetry.observe("Jobs.submit"),
  Effect.onError(() => Effect.flatten(Rollback))
)
