import { ScenarioCommand, ScenarioId } from "@effect-jobs/playground-contracts/Scenarios"
/* oxlint-disable effecttsgo/unstable-api-usage -- Pinned atom-react 4.0.5 is the supported Effect Atom subscription API. */
import { useAtomValue } from "@effect/atom-react"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { useId, useRef } from "react"
import { Button, Field, Icon } from "../../ui/Primitives.js"
import { styles, layout } from "./Dashboard.stylex.js"
import { classes } from "./DashboardClasses.js"
import { useFormAtom } from "./FormAtoms.js"
import type { Runtime } from "./Runtime.js"

export const ScenarioLauncher = (props: { readonly runtime: Runtime }) => {
  const commands = useAtomValue(props.runtime.views.commands)
  const sandbox = useAtomValue(props.runtime.atoms.sandbox)
  const now = useAtomValue(props.runtime.now)
  const state = { ...commands, sandbox }
  const unavailable = state.busy || state.pending !== undefined || sandbox.expiresAt <= now
  const [scenario, setScenario] = useFormAtom<ScenarioId>("success")
  const [amount, setAmount] = useFormAtom("1")
  const count = Number(amount)
  const valid = Schema.is(ScenarioCommand.fields.count)(count)
  const [open, setOpen] = useFormAtom(false)
  const id = useId()
  const control = useRef<HTMLSelectElement>(null)

  return (
    <>
      <Button
        variant="primary"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen(!open)

          if (!open) {
            requestAnimationFrame(() => control.current?.focus())
          }
        }}
      >
        <Icon name={open ? "close" : "plus"} />
        Create jobs
      </Button>
      <section
        id={id}
        hidden={!open}
        {...classes("scenario-panel", layout.scenario)}
        aria-label="Scenario launcher"
      >
        <div {...stylex.props(layout.scenarioBody)}>
          <Field label="Fake provider behavior">
            <select
              ref={control}
              value={scenario}
              onChange={(event) => {
                const next = event.target.value

                if (Schema.is(ScenarioId)(next)) {
                  setScenario(next)
                }
              }}
            >
              {ScenarioId.literals.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Jobs (1–10)">
            <input
              type="number"
              min={1}
              max={10}
              value={amount}
              aria-invalid={!valid}
              onChange={(event) => setAmount(event.target.value)}
            />
          </Field>
          <Button
            variant="primary"
            disabled={
              unavailable ||
              !valid ||
              !state.sandbox.capabilities.runScenario ||
              (state.sandbox.capacity?.mode === "bounded" &&
                (state.sandbox.capacity.retainedJobs + count > 100 ||
                  state.sandbox.capacity.admittedCommands >= 200))
            }
            onClick={() =>
              void props.runtime.run(props.runtime.command("scenario", crypto.randomUUID(), scenario, count))
            }
          >
            Run scenario
          </Button>
          <Button
            disabled={
              unavailable ||
              !state.sandbox.capabilities.resetSandbox ||
              (state.sandbox.capacity?.mode === "bounded" &&
                (state.sandbox.capacity.retainedJobs > 94 || state.sandbox.capacity.admittedCommands > 198))
            }
            onClick={() => {
              if (
                window.confirm(
                  "Start a new generation with 6 starter jobs? Old jobs and receipts remain. Running jobs are not cancelled."
                )
              ) {
                void props.runtime.run(props.runtime.command("reset", crypto.randomUUID(), "success", 1))
              }
            }}
          >
            Reset my sandbox
          </Button>
          {state.pending && (
            <Button disabled={state.busy} onClick={() => void props.runtime.run(props.runtime.receipt)}>
              Check exact request receipt
            </Button>
          )}
          {!valid && <p role="alert">Enter a whole number from 1 to 10.</p>}
          {state.pending && (
            <p {...stylex.props(styles.notice)}>
              Pending {state.pending.kind} request: {state.pending.request.requestId}
            </p>
          )}
          <p role="status" {...stylex.props(styles.notice)}>
            {state.notice}
          </p>
        </div>
      </section>
    </>
  )
}
