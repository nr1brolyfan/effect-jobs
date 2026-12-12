// @effect-diagnostics unstableApiUsage:off
// The native HTTP/SQL APIs are intentionally pinned to Effect 4.1.0.
import * as Cloudflare from "@alchemy.run/cloudflare"
import type { HttpEffect } from "alchemy/Http"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect } from "effect"
import CoordinatorLayer, { BillingCoordinator } from "./Coordinator.js"
import { openInvocation } from "./Invocation.js"
import { handleIssue } from "./Issue.js"
import { SharedConfig } from "./SharedConfig.js"

export class InvoiceApplication extends Cloudflare.Worker<
  InvoiceApplication,
  { readonly fetch: HttpEffect<RuntimeContext> }
>()("InvoiceApplication") {}

export default InvoiceApplication.make(
  {
    main: import.meta.url,
    compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] }
  },
  Effect.gen(function* () {
    const coordinators = yield* BillingCoordinator
    const config = yield* SharedConfig

    return {
      // A real traffic path bootstraps the dormant DO before accepting production.
      fetch: handleIssue(
        () => coordinators.getByName("billing"),
        (tenantId, input, reportCommit) =>
          Effect.gen(function* () {
            const invocation = yield* openInvocation(config)

            return yield* invocation.issue(tenantId, input, reportCommit)
          })
      )
    }
  }).pipe(Effect.provide(CoordinatorLayer))
)
