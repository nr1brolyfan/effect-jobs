import { names } from "@effect-jobs/playground-contracts/Cookies"
import { Command, Launch, matches, Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import { Jobs, Run } from "effect-jobs"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as String from "effect/String"

export type Request = Command | Launch
export const pending = Schema.fromJsonString(Schema.Union([Command, Launch]))

export class Refused extends Data.TaggedError("Refused")<{ readonly status: number }> {}

const csrf = () => {
  const prefix = names(location.origin, true).csrf + "="

  return Array.findFirst(String.split(document.cookie, "; "), String.startsWith(prefix)).pipe(
    Option.map(String.slice(prefix.length)),
    Option.getOrElse(() => "")
  )
}

const post = (value: Request | null) =>
  Effect.gen(function* () {
    const body = yield* Option.match(Option.fromNullishOr(value), {
      onNone: () => Effect.succeed("null"),
      onSome: (request) =>
        Schema.encodeEffect(pending)(request).pipe(Effect.mapError((error) => new Cause.UnknownError(error)))
    })

    const token = yield* Effect.try(csrf)

    return { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF": token }, body }
  })

const options = (value?: Request | null): Effect.Effect<RequestInit, Cause.UnknownError> =>
  Match.value(value).pipe(
    Match.when(undefined, () => Effect.succeed({})),
    Match.orElse(post)
  )

const send = (url: string, value?: Request | null) =>
  options(value).pipe(
    Effect.flatMap((init) =>
      Effect.tryPromise((signal) =>
        // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- Browser fetch preserves relative URLs, same-origin cookies, redirect rejection and the fiber abort signal.
        fetch(url, { signal, credentials: "same-origin", cache: "no-store", redirect: "error", ...init })
      )
    ),
    Effect.filterOrFail(
      (response) => response.ok && response.status !== 202,
      (response) => new Refused({ status: response.status })
    )
  )

const text = (response: Response) => Effect.tryPromise(() => response.text())
export const issue = send("/api/jobs/session", null)
export const read = (demo: boolean, id: string | null) =>
  send(
    Boolean.match(demo, { onTrue: () => "/api/demo", onFalse: () => "/api/jobs" }) +
      Option.fromNullishOr(id).pipe(
        Option.filter(String.isNonEmpty),
        Option.match({ onNone: () => "", onSome: (value) => `?id=${encodeURIComponent(value)}` })
      )
  ).pipe(
    Effect.flatMap(text),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))),
    Effect.timeout("8 seconds")
  )

const launch = Effect.fnUntraced(function* (request: Launch, lookup: boolean) {
  const response = yield* send(
    Boolean.match(lookup, { onTrue: () => "/api/jobs/launched", onFalse: () => "/api/jobs/launch" }),
    request
  )

  const id = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Run.Id))(yield* text(response))

  return { id, message: "Scenario accepted" }
})

const operate = Effect.fnUntraced(function* (request: Command, lookup: boolean) {
  const response = yield* send(
    Boolean.match(lookup, { onTrue: () => "/api/jobs/receipt", onFalse: () => "/api/jobs/operator" }),
    request
  )

  const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Jobs.Receipt))(
    yield* text(response)
  )

  yield* Effect.fail(new Refused({ status: 503 })).pipe(
    Effect.when(Effect.succeed(!matches(request, receipt)))
  )

  return { id: receipt.result?.id ?? request.target, message: `${request.action}: ${receipt.outcome}` }
})

export const submit = (request: Request, lookup: boolean) =>
  Match.value(request).pipe(
    Match.when(
      (value): value is Launch => "scenario" in value,
      (value) => launch(value, lookup)
    ),
    Match.orElse((value) => operate(value, lookup)),
    Effect.timeout("8 seconds")
  )
