import * as Definitions from "@effect-jobs/playground-contracts/ScenarioPayloads"
import type { Document } from "@effect-jobs/playground-contracts/SyntheticCryptoFixture"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { useId } from "react"
import { Button, Field } from "../../../ui/Primitives.js"
import { styles } from "./JobRepairPanel.stylex.js"
import type * as PayloadDiff from "./PayloadDiff.js"

type Preview = ReturnType<typeof PayloadDiff.parseReplacement>
type Payload = Definitions.Payload | Definitions.SyntheticReadablePayload

// Keep partially typed numbers as strings. Empty and invalid edits must never
// silently become zero or leave an older valid replacement ready for submission.
export type Draft =
  | string
  | (Omit<Payload, "seed" | "sequence"> & {
      readonly seed: string
      readonly sequence: string
      readonly document?: Document
    })

export const fields = (preview: Extract<Preview, { valid: true }>): Draft => ({
  ...preview.payload,
  seed: String(preview.payload.seed),
  sequence: String(preview.payload.sequence)
})

const numeric = (text: string) => (/^\d+$/.test(text) ? Number(text) : null)

export const serialize = (draft: Draft) =>
  typeof draft === "string"
    ? draft
    : JSON.stringify(
        {
          ...draft,
          seed: numeric(draft.seed),
          sequence: numeric(draft.sequence)
        },
        null,
        2
      )

export function PayloadEditor(props: {
  readonly draft: Draft
  readonly preview: Preview
  readonly disabled: boolean
  readonly onChange: (draft: Draft) => void
  readonly onReset: () => void
}) {
  const { draft, preview, disabled, onChange } = props
  const id = useId()
  const json = typeof draft === "string"

  return (
    <div {...stylex.props(styles.replacement)}>
      <div {...stylex.props(styles.toolbar)}>
        <strong>Replacement payload</strong>
        <div {...stylex.props(styles.actions)}>
          <Button
            disabled={disabled || !preview.valid}
            aria-pressed={!json}
            variant={json ? "ghost" : "secondary"}
            onClick={() => preview.valid && json && onChange(fields(preview))}
          >
            Fields
          </Button>
          <Button
            disabled={disabled || (!json && !preview.valid)}
            aria-pressed={json}
            variant={json ? "secondary" : "ghost"}
            onClick={() => onChange(serialize(draft))}
          >
            JSON
          </Button>
          <Button disabled={disabled} variant="ghost" onClick={props.onReset}>
            Reset payload
          </Button>
        </div>
      </div>
      {json ? (
        <Field label="Validated synthetic replacement JSON">
          <textarea
            {...stylex.props(styles.editor)}
            rows={10}
            value={draft}
            aria-invalid={!preview.valid}
            onChange={(event) => onChange(event.target.value)}
            spellCheck={false}
            disabled={disabled}
            autoComplete="off"
          />
        </Field>
      ) : (
        <>
          <div {...stylex.props(styles.fields)}>
            <Field label="Provider behavior">
              <select
                disabled={disabled}
                value={draft.behavior}
                onChange={(event) => {
                  const behavior = event.target.value

                  if (Schema.is(Definitions.Behavior)(behavior)) {
                    onChange({ ...draft, behavior })
                  }
                }}
              >
                {Definitions.Behavior.literals.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </Field>
            {(["seed", "sequence"] as const).map((field) => {
              const invalid = !Schema.is(Definitions.Payload.fields[field])(numeric(draft[field]))
              const errorId = `${id}-${field}`

              return (
                <div key={field}>
                  <Field label={field === "seed" ? "Seed" : "Sequence"}>
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      disabled={disabled}
                      value={draft[field]}
                      aria-invalid={invalid}
                      aria-describedby={invalid ? errorId : undefined}
                      onChange={(event) => onChange({ ...draft, [field]: event.target.value })}
                    />
                  </Field>
                  {invalid && (
                    <span id={errorId} {...stylex.props(styles.error)}>
                      {field === "seed"
                        ? "Enter an integer from 0 to 4294967295."
                        : "Enter an integer from 1 to 10."}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
          {draft.document && (
            <Field label="Document note (up to 256 characters)">
              <textarea
                autoComplete="off"
                spellCheck={false}
                value={draft.document.note}
                disabled={disabled}
                aria-invalid={
                  !Schema.is(Definitions.SyntheticReadablePayload.fields.document.fields.note)(
                    draft.document.note
                  )
                }
                onChange={(event) =>
                  draft.document &&
                  onChange({ ...draft, document: { ...draft.document, note: event.target.value } })
                }
              />
            </Field>
          )}
          <span {...stylex.props(styles.explanation)}>
            Identity locked · {draft.actor} / {draft.tenant} / {draft.order} · v{draft.version}
          </span>
        </>
      )}
      <div role="status" {...stylex.props(!preview.valid && styles.error)}>
        {!preview.valid ? (
          `Validation: ${preview.rule}`
        ) : preview.changes === null ? (
          "Source diff unavailable"
        ) : preview.changes.length === 0 ? (
          "Change a field or use plain redrive to keep the original payload."
        ) : (
          <ul {...stylex.props(styles.changes)}>
            {preview.changes.map((change) => (
              <li key={change.path}>
                {change.kind}: {change.path}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
