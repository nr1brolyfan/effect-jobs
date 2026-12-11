import "./styles/Jobs.css"
import { Cause, Effect, References, Schedule } from "effect"
import { PlaygroundError } from "@effect-jobs/playground-contracts/Services"
import * as Http from "./integration/HttpClient.js"
import * as Mount from "./features/jobs/Mount.js"

const root = document.getElementById("jobs")
if (root) {
  const demo =
    location.pathname === "/demo" || location.pathname.startsWith("/demo/jobs/")
  const client = demo ? Http.demoClient : Http.client
  if (demo) {
    root.textContent = "Preparing public demo…"
  }
  const pagehide = Effect.callback<never>((resume) => {
    const interrupt = () => resume(Effect.interrupt)
    window.addEventListener("pagehide", interrupt, { once: true })
    return Effect.sync(() => window.removeEventListener("pagehide", interrupt))
  })
  const bootstrap = Effect.gen(function* () {
    let phase: "describe" | "issue" | "mount" = "describe"
    const issue = Effect.suspend(() => {
      phase = "issue"
      return Http.issue()
    })
    const authority = demo
      ? client
          .describe()
          .pipe(
            Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }),
            Effect.timeout("45 seconds")
          )
      : document.cookie.includes(`${Http.csrfCookieName}=`)
        ? client
            .describe()
            .pipe(
              Effect.catch((error) =>
                error.code === "not-found" || error.code === "sandbox-expired"
                  ? issue
                  : Effect.fail(error)
              )
            )
        : issue
    // The bootstrap listener ends on mount. Mount owns the dashboard pagehide
    // listener and StrictMode lifetimes after this synchronous handoff.
    yield* authority.pipe(
      Effect.tap((sandbox) =>
        Effect.sync(() => {
          phase = "mount"
          Mount.mount(root, client, sandbox, {
            demo,
            liveUrl: `${location.origin.replace("https:", "wss:").replace("http:", "ws:")}/api/${demo ? "demo/" : ""}changes`
          })
        })
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause)
        }
        const reason = cause.reasons.length === 1 ? cause.reasons[0] : undefined
        const error = reason && Cause.isFailReason(reason) ? reason.error : undefined
        const failure =
          error instanceof PlaygroundError
            ? error.code
            : Cause.isTimeoutError(error)
              ? "timeout"
              : "unexpected"
        return Effect.sync(() => {
          root.textContent = demo
            ? "Public demo unavailable. Please reload to retry."
            : "Sandbox unavailable. Reload to reconcile authority."
        }).pipe(
          Effect.andThen(
            Effect.logWarning("Playground bootstrap failed").pipe(
              Effect.annotateLogs({ mode: demo ? "demo" : "private", phase, failure }),
              Effect.provideService(References.CurrentLogAnnotations, {}),
              Effect.provideService(References.CurrentLogSpans, [])
            )
          )
        )
      })
    )
  }).pipe(Effect.raceFirst(pagehide))
  Effect.runFork(bootstrap)
}
