import { names } from "@effect-jobs/playground-contracts/Cookies"
import { Command, Launch, matches, Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import { Data, Effect, Schema } from "effect"
import { Jobs, Run } from "effect-jobs"

export type Request = Command | Launch
export const pending = Schema.fromJsonString(Schema.Union([Command, Launch]))

export class Refused extends Data.TaggedError("Refused")<{ readonly status: number }> {}

const csrf = () => {
  const prefix = names(location.origin, true).csrf + "="

  return (
    document.cookie
      .split("; ")
      .find((cookie) => cookie.startsWith(prefix))
      ?.slice(prefix.length) ?? ""
  )
}

const send = (url: string, value?: Request | null) =>
  Effect.tryPromise((signal) =>
    fetch(url, {
      signal,
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(value === undefined
        ? {}
        : {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-CSRF": csrf() },
            body: value === null ? "null" : Schema.encodeSync(pending)(value)
          })
    })
  ).pipe(
    Effect.flatMap((response) =>
      response.ok && response.status !== 202
        ? Effect.succeed(response)
        : Effect.fail(new Refused({ status: response.status }))
    )
  )

const text = (response: Response) => Effect.tryPromise(() => response.text())
export const issue = send("/api/jobs/session", null)
export const read = (demo: boolean, id: string | null) =>
  send((demo ? "/api/demo" : "/api/jobs") + (id ? `?id=${encodeURIComponent(id)}` : "")).pipe(
    Effect.flatMap(text),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))),
    Effect.timeout("8 seconds")
  )

export const submit = Effect.fnUntraced(function* (request: Request, lookup: boolean) {
  if ("scenario" in request) {
    const response = yield* send(lookup ? "/api/jobs/launched" : "/api/jobs/launch", request)
    const id = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Run.Id))(yield* text(response))

    return { id, message: "Scenario accepted" }
  }

  const response = yield* send(lookup ? "/api/jobs/receipt" : "/api/jobs/operator", request)

  const receipt = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Jobs.Receipt))(
    yield* text(response)
  )

  if (!matches(request, receipt)) {
    return yield* new Refused({ status: 503 })
  }

  return { id: receipt.result?.id ?? request.target, message: `${request.action}: ${receipt.outcome}` }
}, Effect.timeout("8 seconds"))
