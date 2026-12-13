/* oxlint-disable effecttsgo/unstable-api-usage -- Pinned atom-react 4.0.5 is the supported Effect Atom subscription API. */
import { useAtomValue } from "@effect/atom-react"
import { DateTime } from "../../ui/DateTime.js"
import { Button, Icon } from "../../ui/Primitives.js"
import { layout } from "./Dashboard.stylex.js"
import { classes } from "./DashboardClasses.js"
import type { Runtime } from "./Runtime.js"

export const SessionStatus = (props: { readonly runtime: Runtime; readonly demo: boolean }) => {
  const status = useAtomValue(props.runtime.views.status)
  const sandbox = useAtomValue(props.runtime.atoms.sandbox)
  const loading = useAtomValue(props.runtime.atoms.loading)
  const pending = useAtomValue(props.runtime.atoms.pending)
  const historical = useAtomValue(props.runtime.atoms.historical)
  const busy = useAtomValue(props.runtime.atoms.busy)
  const state = { ...status, sandbox, loading, pending }

  return (
    <div {...classes("session-bar", layout.session)}>
      <p
        role="status"
        {...classes("connection-status", layout.connection)}
        data-connection={state.connection}
      >
        <span
          aria-hidden="true"
          {...classes("live-indicator", layout.indicator, state.connection === "connected" && layout.live)}
        />
        {state.connection}
        {state.error ? ` · ${state.error}` : ""}
        {state.connection === "stale" ? " · Last successful data retained; it may be outdated." : ""}
      </p>
      <details {...classes("sandbox-scope", layout.scope)}>
        <summary {...classes("scope-summary", layout.summary)}>Session</summary>
        <div {...classes("scope-info", layout.scopeText)}>
          {props.demo ? "Public demo" : "Own sandbox"}: {state.sandbox.ref.sandboxId} · generation{" "}
          {state.sandbox.ref.generation} · expires{" "}
          <DateTime value={state.sandbox.expiresAt} label="Session expires" />
        </div>
      </details>
      <Button
        variant="ghost"
        aria-label="Refresh reads"
        title="Refresh reads"
        aria-disabled={state.loading || undefined}
        onClick={() => {
          if (!props.runtime.snapshot().loading) {
            void props.runtime.run(props.runtime.refresh)
          }
        }}
      >
        <Icon name="refresh" />
      </Button>
      {historical && (
        <Button disabled={busy} onClick={() => void props.runtime.run(props.runtime.historicalReceipt)}>
          Check {historical.kind} receipt from generation {historical.request.sandbox.generation}
        </Button>
      )}
      {state.error === "sandbox-expired" && (
        <Button disabled={state.pending !== undefined} onClick={() => location.reload()}>
          Recover session
        </Button>
      )}
    </div>
  )
}
