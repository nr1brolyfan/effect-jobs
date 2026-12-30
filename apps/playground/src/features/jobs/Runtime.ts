import type { Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import { Run } from "effect-jobs"
import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Effect from "effect/Effect"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Number from "effect/Number"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { useEffect, useState } from "react"
import * as Http from "../../integration/Http.js"

const storageKey = "playground.pending"

// oxlint-disable-next-line effecttsgo/crypto-random-uuid -- React click handlers need a synchronous browser UUID; Effect 4.2.2's SecureRandom API is unstable.
export const requestKey = () => crypto.randomUUID()

const selected = () => {
  const id = new URL(location.href).searchParams.get("id")

  return Option.getOrNull(Option.liftPredicate(Schema.is(Run.Id))(id))
}

export const useDashboard = (demo: boolean) => {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [id, setId] = useState(selected)
  const [offline, setOffline] = useState(false)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)

  const [pending, setPending] = useState(() =>
    Boolean.match(demo, {
      onTrue: () => undefined,
      onFalse: () =>
        Option.getOrUndefined(Schema.decodeUnknownOption(Http.pending)(sessionStorage.getItem(storageKey)))
    })
  )

  const [authority] = useState(() => MutableRef.make<string | null>(null))
  const [sending] = useState(() => MutableRef.make(false))
  const [stopSubmission] = useState(() => MutableRef.make<() => void>(() => {}))
  const refreshNow = () => setRefresh(Number.increment)

  const select = (value: string | null) => {
    history.pushState(
      null,
      "",
      Option.fromNullishOr(value).pipe(
        Option.filter((id) => !!id),
        Option.match({ onSome: (id) => `?id=${id}`, onNone: () => location.pathname })
      )
    )

    setId(value)
  }

  useEffect(() => {
    const pop = () => setId(selected())
    window.addEventListener("popstate", pop)

    return () => {
      window.removeEventListener("popstate", pop)
      MutableRef.get(stopSubmission)()
    }
  }, [])

  useEffect(() => {
    const revoke = () => {
      MutableRef.get(stopSubmission)()
      setSnapshot(undefined)
      setOffline(true)
      setMessage("Sandbox changed or expired. Reload to reconnect.")
    }

    const read = Http.read(demo, id).pipe(
      Effect.catch((error) =>
        Match.value(error).pipe(
          Match.when(
            (value): value is Http.Refused =>
              value instanceof Http.Refused && (value.status === 401 || value.status === 403),
            (value) => Effect.fail(value)
          ),
          Match.orElse(() => Effect.succeed(null))
        )
      )
    )

    const tick = Effect.gen(function* () {
      const result = yield* read
      const previous = MutableRef.get(authority)

      setOffline(!result)

      yield* Option.match(Option.fromNullishOr(result), {
        onNone: () => Effect.void,
        onSome: (snapshot) =>
          Effect.succeed(snapshot).pipe(
            Effect.filterOrFail(
              (value) => (value.sandbox === null) === demo && (!previous || value.sandbox === previous),
              () => "Sandbox changed"
            ),
            Effect.tap((value) =>
              Effect.sync(() => {
                MutableRef.set(authority, value.sandbox)
                setSnapshot(value)

                setPending((current) =>
                  Option.fromNullishOr(current).pipe(
                    Option.filter((request) => request.sandbox === value.sandbox),
                    Option.getOrUndefined
                  )
                )
              })
            )
          )
      })

      yield* Effect.sleep(
        Boolean.match(demo, { onTrue: () => "3 seconds" as const, onFalse: () => "1 second" as const })
      )
    })

    const poll = Http.issue.pipe(
      Effect.timeout("8 seconds"),
      Effect.when(Effect.sync(() => !demo && !MutableRef.get(authority))),
      Effect.andThen(Effect.forever(tick)),
      Effect.catch(() => Effect.sync(revoke))
    )

    const stop = Effect.runCallback(poll)

    return () => stop()
  }, [demo, id, refresh])

  const send = (request: Http.Request, lookup = false) => {
    const blocked =
      MutableRef.get(sending) ||
      demo ||
      !snapshot ||
      request.sandbox !== snapshot.sandbox ||
      (!!pending && !lookup)

    return Boolean.match(blocked, {
      onTrue: () => undefined,
      onFalse: () => {
        MutableRef.set(sending, true)
        setBusy(true)
        setPending(request)

        sessionStorage.setItem(
          storageKey,
          // oxlint-disable-next-line effect-jobs/no-run-effect -- Persist the receipt synchronously in the React event handler before starting a cancellable submission.
          Effect.runSync(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(request))
        )

        const clear = () => {
          sessionStorage.removeItem(storageKey)
          setPending(undefined)
        }

        MutableRef.set(
          stopSubmission,
          Effect.runCallback(
            Http.submit(request, lookup).pipe(
              Effect.match({
                onFailure: (error) => {
                  Match.value(error).pipe(
                    Match.when(
                      (value): value is Http.Refused =>
                        !lookup &&
                        value instanceof Http.Refused &&
                        Array.contains([400, 401, 403, 409, 429], value.status),
                      (error) => {
                        clear()
                        setMessage(`Request refused (${error.status}). Refresh the sandbox.`)
                      }
                    ),
                    Match.orElse(() => {
                      setMessage("Outcome unknown. Check the original receipt before continuing.")
                    })
                  )
                },
                onSuccess: (result) => {
                  clear()
                  setMessage(result.message)
                  select(result.id)
                }
              }),
              Effect.ensuring(
                Effect.sync(() => {
                  MutableRef.set(sending, false)
                  setBusy(false)
                  refreshNow()
                })
              )
            )
          )
        )
      }
    })
  }

  return { snapshot, id, select, offline, busy, pending, message, send, refreshNow }
}
