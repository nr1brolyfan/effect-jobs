import { type Action, Command } from "@effect-jobs/playground-contracts/Dashboard"
import type { Run } from "effect-jobs"
import * as Array from "effect/Array"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { useRef, useState } from "react"
import { Button, Field } from "../../ui/Primitives.tsx"
import { requestKey } from "./Runtime.ts"

const reasons = {
  Retry: "Provider recovered",
  Pause: "Investigate",
  Resume: "Release",
  Cancel: "Duplicate",
  Reschedule: "Run now"
} satisfies Record<Action, Command["reason"]>

export const available = (state: Run.State): ReadonlyArray<Action> =>
  Match.value(state).pipe(
    Match.whenOr("Succeeded", "Expired", "CancelRequested", () => [] as const),
    Match.whenOr("Failed", "Defected", "Cancelled", () => ["Retry"] as const),
    Match.whenOr("Paused", "PauseRequested", () => ["Resume", "Cancel"] as const),
    Match.whenOr("Scheduled", "Retrying", () => ["Reschedule", "Pause", "Cancel"] as const),
    Match.whenOr("Queued", "Running", "WaitingForChildren", () => ["Pause", "Cancel"] as const),
    Match.exhaustive
  )

export function OperatorControls(props: {
  run: Run.Status
  sandbox: string
  disabled: boolean
  send: (command: Command) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [command, setCommand] = useState<Command>()
  const { run, sandbox } = props

  return (
    <>
      <div className="tools">
        {Array.map(available(run._tag), (action) => (
          <Button
            key={action}
            disabled={props.disabled}
            onClick={() => {
              setCommand({
                action,
                sandbox,
                target: run.id,
                revision: run.revision,
                reason: reasons[action],
                key: requestKey()
              })

              dialog.current?.showModal()
            }}
          >
            {Match.value(action).pipe(
              Match.when("Reschedule", () => "Run now"),
              Match.orElse((value) => value)
            )}
          </Button>
        ))}
      </div>
      <dialog ref={dialog} aria-labelledby="confirm-title">
        <h2 id="confirm-title">
          {command?.action} {run.name}?
        </h2>
        <p>Revision {command?.revision}</p>
        {command && (
          <Field label="Audit reason">
            <select
              value={command.reason}
              onChange={(event) => {
                const reason = event.target.value

                Schema.asserts(Command.fields.reason, reason)
                setCommand({ ...command, reason })
              }}
            >
              {Array.map(Command.fields.reason.literals, (reason) => (
                <option key={reason}>{reason}</option>
              ))}
            </select>
          </Field>
        )}
        {command?.action === "Retry" && (
          <p>This creates a new run and may duplicate side effects. The original run stays unchanged.</p>
        )}
        {command?.action === "Cancel" && <p>Cancellation cannot undo work already performed.</p>}
        {command?.revision !== run.revision && (
          <p>The run changed. Close this dialog and review its latest state.</p>
        )}
        <div className="tools">
          <Button onClick={() => dialog.current?.close()}>Go back</Button>
          <Button
            variant="primary"
            disabled={props.disabled || command?.revision !== run.revision}
            onClick={() => {
              dialog.current?.close()

              Option.match(Option.fromNullishOr(command), {
                onNone: () => undefined,
                onSome: (value) => props.send(value)
              })
            }}
          >
            Confirm
          </Button>
        </div>
      </dialog>
    </>
  )
}
