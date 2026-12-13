/* oxlint-disable effecttsgo/unstable-api-usage -- Pinned atom-react is the supported Effect Atom subscription API. */
import { useAtomValue } from "@effect/atom-react"
import * as stylex from "@stylexjs/stylex"
import { Button } from "../../ui/Primitives.js"
import type { State } from "./Atoms.js"
import { styles } from "./Dashboard.stylex.js"
import type { Runtime } from "./Runtime.js"

export const CommandStatus = (
  props: Pick<State, "pending" | "busy" | "notice"> & {
    readonly detail?: boolean
    readonly onReceipt: () => void
  }
) => {
  const { pending, notice } = props

  if (!pending && !notice) {
    return null
  }

  return (
    <section aria-label="Command status" {...stylex.props(styles.notice, !props.detail && styles.listNotice)}>
      <div role="status">
        {notice}
        {pending && (
          <div {...stylex.props(styles.request)}>
            Pending {pending.kind} request: {pending.request.requestId}
            {"command" in pending && (
              <>
                {" "}
                · {pending.command.action} · Job{" "}
                {"jobId" in pending.command ? pending.command.jobId : pending.command.rootJobId}
              </>
            )}
          </div>
        )}
      </div>
      {pending && (
        <Button disabled={props.busy} onClick={props.onReceipt}>
          {!props.detail
            ? "Check exact request receipt"
            : pending.kind === "repair"
              ? "Check repair receipt"
              : `Check exact ${pending.kind} receipt`}
        </Button>
      )}
    </section>
  )
}

export const ListCommandStatus = (props: { readonly runtime: Runtime }) => {
  const commands = useAtomValue(props.runtime.views.commands)
  const detail = useAtomValue(props.runtime.atoms.detail)
  const detailError = useAtomValue(props.runtime.atoms.detailError)

  // The modal owns the single live region while it is open.
  return detail || detailError ? null : (
    <CommandStatus {...commands} onReceipt={() => void props.runtime.run(props.runtime.receipt)} />
  )
}
