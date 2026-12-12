import { Cause, Context, Effect, Layer, Option } from "effect"
import type * as Cloudflare from "@alchemy.run/cloudflare"
import type { SandboxRef } from "@effect-jobs/playground-contracts/Sandbox"
import { diagnostic, reportFailure, reportInterrupted } from "../HttpDiagnostics.js"

export class LiveNotifications extends Context.Service<
  LiveNotifications,
  {
    readonly committed: (sandbox: SandboxRef) => Effect.Effect<void>
  }
>()("playground/LiveNotifications") {}

export type LiveNamespace = Pick<
  Cloudflare.DurableObject<{
    readonly notifyCommitted: (sandbox: SandboxRef) => Effect.Effect<void>
  }>,
  "getByName"
>
export const objectName = (sandbox: SandboxRef) =>
  JSON.stringify([sandbox.sandboxId, sandbox.generation])

export const layer = (namespace: LiveNamespace) =>
  Layer.succeed(LiveNotifications, {
    committed: (sandbox) =>
      namespace.getByName(objectName(sandbox)).notifyCommitted(sandbox)
  })

// Call ONLY after acknowledged outer commit or read-only receipt reconciliation.
// No library hook exists for claim/finalize/recovery. Missing hints are repaired by reads.
export const notifyCommitted = (sandbox: SandboxRef) =>
  Effect.gen(function* () {
    const notifications = yield* Effect.serviceOption(LiveNotifications)
    if (Option.isNone(notifications)) {
      return
    }

    let stage: "construct" | "dispatch" = "construct"
    const attempt = Effect.suspend(() => {
      const delivery = notifications.value.committed(sandbox)
      stage = "dispatch"
      return delivery
    })
    yield* attempt.pipe(
      Effect.onError((cause) => reportInterrupted("live-hint", stage, cause)),
      Effect.as(false),
      Effect.timeoutOrElse({
        duration: "1 second",
        orElse: () => Effect.succeed(true)
      }),
      Effect.catchCause((cause) => {
        return Cause.hasInterrupts(cause)
          ? Effect.failCause(cause)
          : Effect.as(reportFailure("live-hint", stage, cause), false)
      }),
      Effect.flatMap((timedOut) =>
        timedOut ? diagnostic("live-hint", "dispatch", "timeout") : Effect.void
      )
    )
  })
