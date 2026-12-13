import type { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import type { SandboxView } from "@effect-jobs/playground-contracts/Sandbox"
import * as stylex from "@stylexjs/stylex"
import { useEffect, useRef } from "react"
import { Button, Panel } from "../../ui/Primitives.js"
import * as Section from "./details/DetailSection.js"
import { styles as propertyStyles } from "./details/PropertyGrid.stylex.js"
import { useFormAtom } from "./FormAtoms.js"
import { styles } from "./OperatorControls.stylex.js"
import * as Eligibility from "./OperatorEligibility.js"
import type { Runtime } from "./Runtime.js"

const labels = {
  "retry-now": "Retry now",
  cancel: "Cancel job"
} as const

export const OperatorControls = (props: {
  readonly runtime: Runtime
  readonly detail: JobDetail
  readonly sandbox: SandboxView
  readonly now: number
  readonly blocked: boolean
}) => {
  const [action, setAction] = useFormAtom<keyof typeof labels | undefined>(undefined)
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const available = Eligibility.eligibility(props.detail, props.sandbox, props.now)

  const actionApplicable =
    action === "cancel" ? available.cancel.enabled : action === "retry-now" && available.retryNow.enabled

  useEffect(() => {
    if (action !== undefined && !actionApplicable) {
      setAction(undefined)

      return
    }

    const element = dialog.current

    if (action !== undefined && element && !element.open) {
      element.showModal()
    }

    return () => {
      if (element?.open) {
        element.close()
      }
    }
  }, [action, actionApplicable])

  const dismiss = () => {
    dialog.current?.close()
    setAction(undefined)
    trigger.current?.focus({ preventScroll: true })
  }

  const confirm = () => {
    if (action === undefined || props.blocked) {
      return
    }

    const state = props.runtime.snapshot()

    if (
      state.detail?.job.jobId !== props.detail.job.jobId ||
      state.detail.job.lifecycleVersion !== props.detail.job.lifecycleVersion ||
      state.sandbox.ref.sandboxId !== props.sandbox.ref.sandboxId ||
      state.sandbox.ref.generation !== props.sandbox.ref.generation
    ) {
      dismiss()

      return
    }

    void props.runtime.run(props.runtime.operate(action, crypto.randomUUID()))
    dismiss()
  }

  if (!available.retryNow.enabled && !available.cancel.enabled) {
    return null
  }

  return (
    <Panel {...stylex.props(propertyStyles.panel)} aria-label="Job operators">
      <Section.Heading icon="settings" title="Job actions" />
      <Section.Actions>
        {(["retry-now", "cancel"] as const).map((value) => {
          const entry = value === "retry-now" ? available.retryNow : available.cancel

          return entry.enabled ? (
            <Section.Action
              key={value}
              title={labels[value]}
              icon={value === "retry-now" ? "redrive" : "stop"}
              description={value === "retry-now" ? "Skip the remaining delay." : "Stop future execution."}
              disabled={props.blocked}
              onClick={(event) => {
                trigger.current = event.currentTarget
                setAction(value)
              }}
            />
          ) : null
        })}
      </Section.Actions>
      <dialog
        ref={dialog}
        aria-labelledby="operator-confirm-title"
        aria-describedby="operator-confirm-warning"
        {...stylex.props(styles.dialog)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation()
          }
        }}
        onCancel={(event) => {
          event.preventDefault()
          dismiss()
        }}
      >
        <h3 id="operator-confirm-title" {...stylex.props(styles.heading)}>
          {action === undefined ? "Confirm operator" : labels[action]}
        </h3>
        <p id="operator-confirm-warning" {...stylex.props(styles.warning)}>
          {action === "cancel"
            ? "Prevent future execution of this pending or scheduled job? Cancellation cannot undo effects that already happened. Active execution cannot be safely interrupted."
            : "Make this future scheduled retry eligible now? The same job ID, retry budget and payload are preserved. This does not guarantee immediate execution."}
        </p>
        <div {...stylex.props(styles.actions)}>
          <Button autoFocus onClick={dismiss}>
            Keep current job
          </Button>
          <Button disabled={props.blocked} onClick={confirm}>
            Confirm action
          </Button>
        </div>
      </dialog>
    </Panel>
  )
}
