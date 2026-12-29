import type { Snapshot } from "@effect-jobs/playground-contracts/Dashboard"
import { Effect, Option, Schema } from "effect"
import { Run } from "effect-jobs"
import { useEffect, useRef, useState } from "react"
import * as Http from "../../integration/Http.js"

const storageKey = "playground.pending"

const selected = () => {
  const id = new URL(location.href).searchParams.get("id")

  return Schema.is(Run.Id)(id) ? id : null
}

export const useDashboard = (demo: boolean) => {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [id, setId] = useState(selected)
  const [offline, setOffline] = useState(false)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)

  const [pending, setPending] = useState(() =>
    demo
      ? undefined
      : Option.getOrUndefined(Schema.decodeUnknownOption(Http.pending)(sessionStorage.getItem(storageKey)))
  )

  const authority = useRef<string | null>(null)
  const sending = useRef(false)
  const stopSubmission = useRef<() => void>(() => {})
  const refreshNow = () => setRefresh((value) => value + 1)

  const select = (value: string | null) => {
    history.pushState(null, "", value ? `?id=${value}` : location.pathname)
    setId(value)
  }

  useEffect(() => {
    const pop = () => setId(selected())
    window.addEventListener("popstate", pop)

    return () => {
      window.removeEventListener("popstate", pop)
      stopSubmission.current()
    }
  }, [])

  useEffect(() => {
    const revoke = () => {
      stopSubmission.current()
      setSnapshot(undefined)
      setOffline(true)
      setMessage("Sandbox changed or expired. Reload to reconnect.")
    }

    const poll = Effect.gen(function* () {
      if (!demo && !authority.current) {
        yield* Http.issue.pipe(Effect.timeout("8 seconds"))
      }

      while (true) {
        const result = yield* Http.read(demo, id).pipe(
          Effect.catchTags({
            Refused: (error) =>
              error.status === 401 || error.status === 403 ? Effect.fail(error) : Effect.succeed(null)
          }),
          Effect.catchIf(
            (error) => !(error instanceof Http.Refused),
            () => Effect.succeed(null)
          )
        )

        setOffline(!result)

        if (result) {
          if (
            (result.sandbox === null) !== demo ||
            (authority.current && result.sandbox !== authority.current)
          ) {
            return revoke()
          }

          authority.current = result.sandbox
          setSnapshot(result)
          setPending((current) => (current?.sandbox === result.sandbox ? current : undefined))
        }

        yield* Effect.sleep(demo ? "3 seconds" : "1 second")
      }
    }).pipe(Effect.catch(() => Effect.sync(revoke)))

    const stop = Effect.runCallback(poll)

    return () => stop()
  }, [demo, id, refresh])

  const send = (request: Http.Request, lookup = false) => {
    if (
      sending.current ||
      demo ||
      !snapshot ||
      request.sandbox !== snapshot.sandbox ||
      (pending && !lookup)
    ) {
      return
    }

    sending.current = true
    setBusy(true)
    setPending(request)
    sessionStorage.setItem(storageKey, JSON.stringify(request))

    const clear = () => {
      sessionStorage.removeItem(storageKey)
      setPending(undefined)
    }

    stopSubmission.current = Effect.runCallback(
      Http.submit(request, lookup).pipe(
        Effect.match({
          onFailure: (error) => {
            if (
              !lookup &&
              error instanceof Http.Refused &&
              [400, 401, 403, 409, 429].includes(error.status)
            ) {
              clear()
              setMessage(`Request refused (${error.status}). Refresh the sandbox.`)
            } else {
              setMessage("Outcome unknown. Check the original receipt before continuing.")
            }
          },
          onSuccess: (result) => {
            clear()
            setMessage(result.message)
            select(result.id)
          }
        }),
        Effect.ensuring(
          Effect.sync(() => {
            sending.current = false
            setBusy(false)
            refreshNow()
          })
        )
      )
    )
  }

  return { snapshot, id, select, offline, busy, pending, message, send, refreshNow }
}
