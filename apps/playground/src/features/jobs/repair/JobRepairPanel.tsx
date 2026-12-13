import { Dialog } from "@base-ui/react/dialog"
import type { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import {
  hasRecordedRejection,
  type JobRepairCommand,
  type JobResolutionCommand,
  type Investigation
} from "@effect-jobs/playground-contracts/Repairs"
import * as Definitions from "@effect-jobs/playground-contracts/ScenarioPayloads"
import {
  sealSyntheticDocument,
  openSyntheticDocument
} from "@effect-jobs/playground-contracts/SyntheticCryptoFixture"
import * as stylex from "@stylexjs/stylex"
import { Effect, Exit, Match, Schema } from "effect"
import { useLayoutEffect, useId, useRef } from "react"
import { Button, Field } from "../../../ui/Primitives.js"
import { useFormAtom } from "../FormAtoms.js"
import { repairApplicability } from "../OperatorEligibility.js"
import * as BrowserDocumentCrypto from "../payload/BrowserDocumentCrypto.js"
import { useSyntheticDocumentSession } from "../payload/SyntheticDocumentSession.js"
import { styles } from "./JobRepairPanel.stylex.js"
import * as PayloadDiff from "./PayloadDiff.js"
import * as Editor from "./PayloadEditor.js"

export interface Props {
  readonly detail: JobDetail
  readonly readOnly: boolean
  readonly blocked?: boolean
  readonly pending: JobRepairCommand | null
  readonly onSubmit: (command: JobRepairCommand) => void
  readonly onReceipt: () => void
  readonly onResolve: (command: JobResolutionCommand) => void
}

// Ephemeral form state only. The existing Atom integrator owns request/outcome
// identity, immutable pending commands, network and authoritative refresh.
export const JobRepairPanel = (props: Props) => {
  const identity = `${props.detail.sandbox.sandboxId}:${props.detail.sandbox.generation}:${props.detail.job.jobId}`

  return <RepairForm key={identity} {...props} />
}

const RepairForm = (props: Props) => {
  const { detail, readOnly, blocked = false, pending, onSubmit, onReceipt, onResolve } = props

  const session = useSyntheticDocumentSession()

  const synthetic =
    detail.payload._tag === "Available" &&
    detail.payload.encryption === "SyntheticDocumentV1" &&
    BrowserDocumentCrypto.isSyntheticCatalog(detail.job.catalog)

  const [sealing, setSealing] = useFormAtom(false)
  const [cryptoError, setCryptoError] = useFormAtom("")

  const lifetime = useRef({
    revision: 0,
    mounted: true,
    controller: null as AbortController | null
  })

  const [action, setAction] = useFormAtom<
    "redrive" | "corrected-redrive" | "manual-close" | "reconcile-applied" | null
  >(null)

  const [reason, setReason] = useFormAtom("")
  const [investigation, setInvestigation] = useFormAtom<Investigation["_tag"]>("Unconfirmed")
  const [investigationReason, setInvestigationReason] = useFormAtom("")
  const [confirmed, setConfirmed] = useFormAtom(false)
  const [unknownConfirmed, setUnknownConfirmed] = useFormAtom(false)
  const [editor, setEditor] = useFormAtom<Editor.Draft>("")
  const [snapshot, setSnapshot] = useFormAtom<string | null>(null)
  const description = useId()
  const trigger = useRef<HTMLButtonElement | null>(null)
  const panel = useRef<HTMLElement | null>(null)
  const submitted = useRef(false)
  const versionKey = `${detail.job.lifecycleVersion}:${detail.problem?.version ?? 0}:${readOnly}:${synthetic ? session?.revision : "plain"}`
  const currentVersion = useRef(versionKey)
  currentVersion.current = versionKey

  const close = () => {
    lifetime.current.revision++
    lifetime.current.controller?.abort()
    lifetime.current.controller = null
    setSealing(false)
    setCryptoError("")
    setAction(null)
    setReason("")
    setInvestigation("Unconfirmed")
    setInvestigationReason("")
    setConfirmed(false)
    setUnknownConfirmed(false)
    setEditor("")
    setSnapshot(null)
  }

  useLayoutEffect(() => {
    lifetime.current.mounted = true
    window.addEventListener("pagehide", close)
    window.addEventListener("popstate", close)

    return () => {
      lifetime.current.mounted = false
      lifetime.current.revision++
      lifetime.current.controller?.abort()
      window.removeEventListener("pagehide", close)
      window.removeEventListener("popstate", close)
    }
  }, [])

  useLayoutEffect(() => {
    if (action !== null && snapshot !== versionKey) {
      close()
    }
  }, [versionKey, action, snapshot])

  const correction =
    action === "corrected-redrive"
      ? PayloadDiff.parseReplacement(detail, Editor.serialize(editor), session?.document ?? null)
      : null

  const resolving = action === "manual-close" || action === "reconcile-applied"

  const recordedFailure = hasRecordedRejection({
    state: detail.job.state,
    accepted: detail.provider?.accepted,
    invocations: detail.provider?.invocations ?? 0,
    failureCode: detail.job.lastFailureCode
  })

  const checkedInvestigation = Match.value(investigation).pipe(
    Match.when("KnownFailure", (_tag) => (recordedFailure ? { _tag } : null)),
    Match.when("ConfirmedNotApplied", (_tag) =>
      detail.job.state === "Isolated" && PayloadDiff.validReason(investigationReason)
        ? { _tag, reason: investigationReason }
        : null
    ),
    Match.when("AcceptDuplicateRisk", (_tag) =>
      PayloadDiff.validReason(investigationReason) ? { _tag, reason: investigationReason } : null
    ),
    Match.when("Unconfirmed", () => null),
    Match.exhaustive
  )

  const disabled =
    sealing ||
    readOnly ||
    blocked ||
    pending !== null ||
    snapshot !== versionKey ||
    !PayloadDiff.validReason(reason) ||
    (resolving
      ? action === "manual-close" && detail.problem?.outcomeKnowledge === "Unknown" && !unknownConfirmed
      : !confirmed ||
        !checkedInvestigation ||
        (action === "corrected-redrive" && (!correction?.valid || correction.changes?.length === 0)))

  const resetPayload = () => {
    const text =
      synthetic && session?.document && detail.payload._tag === "Available"
        ? JSON.stringify({ ...(detail.payload.encoded as object), document: session.document }, null, 2)
        : detail.payload._tag === "Available" && detail.payload.encryption === "None"
          ? JSON.stringify(detail.payload.encoded, null, 2)
          : ""

    const preview = PayloadDiff.parseReplacement(detail, text, session?.document ?? null)
    setEditor(preview.valid ? Editor.fields(preview) : text)
    setCryptoError("")
  }

  const begin = (next: NonNullable<typeof action>, button: HTMLButtonElement) => {
    trigger.current = button
    submitted.current = false
    setSnapshot(versionKey)
    setAction(next)

    if (next === "corrected-redrive") {
      resetPayload()
    }
  }

  const submit = () => {
    if (disabled || action === null || submitted.current) {
      return
    }

    submitted.current = true
    // Identity allocated once on deliberate submission, then handed immediately
    // to Atom ownership. Unknown receipts never regenerate this identity.
    const requestId = crypto.randomUUID()

    if (resolving) {
      if (!detail.problem) {
        return
      }

      onResolve({
        sandbox: detail.sandbox,
        requestId,
        rootJobId: detail.problem.rootJobId,
        expectedResolutionVersion: detail.problem.version,
        reason,
        action: action as "manual-close" | "reconcile-applied",
        ...(unknownConfirmed ? { confirmUnknownOutcome: true as const } : {})
      })
    } else {
      if (!checkedInvestigation || (detail.job.state !== "Dead" && detail.job.state !== "Isolated")) {
        return
      }

      const base = {
        sandbox: detail.sandbox,
        requestId,
        jobId: detail.job.jobId,
        expectedState: detail.job.state,
        expectedLifecycleVersion: detail.job.lifecycleVersion,
        expectedResolutionVersion: detail.problem?.version ?? 0,
        reason,
        confirmDuplicateEffects: true as const,
        investigation: checkedInvestigation
      }

      if (action === "corrected-redrive" && correction?.valid) {
        if (correction.document) {
          if (!session?.document) {
            return
          }

          const ticket = lifetime.current.revision
          const sessionRevision = session.revision
          const controller = new AbortController()
          lifetime.current.controller = controller
          setSealing(true)
          setCryptoError("")
          // Explicit submit owns WebCrypto FFI. Only the freshly authenticated
          // encoded representation crosses into Atom/network command ownership.
          const correctedDocument = correction.document

          const work = Effect.gen(function* () {
            const envelope = yield* sealSyntheticDocument(correctedDocument)
            yield* openSyntheticDocument(envelope)

            return yield* Schema.decodeUnknownEffect(Schema.toEncoded(Definitions.SyntheticExportPayload))(
              { ...correction.payload, document: envelope },
              { onExcessProperty: "error" }
            )
          })

          Effect.runFork(
            work.pipe(
              Effect.exit,
              Effect.map((exit) => {
                if (
                  !lifetime.current.mounted ||
                  lifetime.current.revision !== ticket ||
                  currentVersion.current !== versionKey ||
                  !session.current(sessionRevision) ||
                  controller.signal.aborted
                ) {
                  return
                }

                lifetime.current.controller = null
                setSealing(false)

                if (Exit.isSuccess(exit)) {
                  onSubmit({ ...base, action, payload: exit.value })
                  session.revoke()
                  close()
                } else {
                  submitted.current = false
                  setCryptoError("Encryption verification failed. Try again or relock.")
                }
              })
            ),
            { signal: controller.signal }
          )

          return
        }

        onSubmit({ ...base, action, payload: correction.payload })
      } else if (action === "redrive") {
        onSubmit({ ...base, action })
      }
    }

    close()
  }

  const { redrive, correct, resolve } = repairApplicability(detail, readOnly)

  if (!redrive && !correct && !resolve && (readOnly || !pending)) {
    return null
  }

  return (
    <section ref={panel} tabIndex={-1} {...stylex.props(styles.panel)} aria-label="Repair and resolution">
      <h3 {...stylex.props(styles.heading)}>Repair and resolution</h3>
      {(redrive || correct) && (
        <p {...stylex.props(styles.explanation)}>
          {detail.provider
            ? `Provider calls: ${detail.provider.invocations} · ${detail.provider.accepted ? "accepted" : recordedFailure ? "rejected" : "no acceptance recorded"}. `
            : "No provider evidence retained. "}
          {detail.problem?.outcomeKnowledge === "Unknown" &&
            "Investigate the external outcome before repeating work. "}
          If the effect already happened, reconcile it instead.
        </p>
      )}
      {pending && (
        <div role="status">
          <p>
            The outcome of request {pending.requestId} is unconfirmed. Check its exact receipt before taking
            another action.
          </p>
          <Button disabled={blocked} onClick={onReceipt}>
            Check repair receipt
          </Button>
        </div>
      )}
      <>
        <div {...stylex.props(styles.actions)}>
          {redrive && (
            <Button
              disabled={blocked || pending !== null}
              onClick={(event) => begin("redrive", event.currentTarget)}
            >
              Redrive as new job
            </Button>
          )}
          {correct && (
            <Button
              disabled={blocked || pending !== null || (synthetic && !session?.document)}
              onClick={(event) => begin("corrected-redrive", event.currentTarget)}
            >
              Correct and redrive
            </Button>
          )}
          {resolve && (
            <Button
              disabled={blocked || pending !== null}
              onClick={(event) => begin("reconcile-applied", event.currentTarget)}
            >
              Reconcile applied effect
            </Button>
          )}
          {resolve && (
            <Button
              disabled={blocked || pending !== null}
              onClick={(event) => begin("manual-close", event.currentTarget)}
            >
              Close problem
            </Button>
          )}
        </div>
        {correct && synthetic && !session?.document && (
          <p {...stylex.props(styles.explanation)}>Unlock the payload to correct and redrive.</p>
        )}
      </>
      <Dialog.Root
        open={action !== null && !readOnly && pending === null}
        onOpenChange={(open) => {
          if (!open) {
            close()
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop {...stylex.props(styles.backdrop)} />
          <Dialog.Popup
            finalFocus={() =>
              trigger.current?.isConnected && !trigger.current.disabled ? trigger.current : panel.current
            }
            {...stylex.props(styles.popup)}
          >
            <Dialog.Title {...stylex.props(styles.heading)}>
              {resolving ? "Resolve this problem" : "Confirm a new repair job"}
            </Dialog.Title>
            <Dialog.Description id={description} {...stylex.props(styles.explanation)}>
              {resolving
                ? "This records an operator assertion and never changes execution state or provider evidence."
                : `External effects may repeat. The linked job gets a fresh budget and ${action === "corrected-redrive" ? "the full replacement below" : "the original payload"}. The source stays unchanged.`}
            </Dialog.Description>
            <form
              {...stylex.props(styles.form)}
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault()
                submit()
              }}
            >
              {correction && (
                <Editor.PayloadEditor
                  draft={editor}
                  preview={correction}
                  disabled={sealing}
                  onChange={setEditor}
                  onReset={resetPayload}
                />
              )}
              {(cryptoError || sealing) && (
                <div role="status">{cryptoError || "Encrypting and verifying…"}</div>
              )}
              <Field label="Reason (synthetic context only)">
                <textarea
                  value={reason}
                  disabled={sealing}
                  maxLength={512}
                  onChange={(event) => setReason(event.target.value)}
                />
              </Field>
              {!resolving && (
                <>
                  <Field label="Investigation">
                    <select
                      value={investigation}
                      disabled={sealing}
                      onChange={(event) => {
                        const next = event.target.value

                        if (
                          next === "Unconfirmed" ||
                          next === "KnownFailure" ||
                          next === "ConfirmedNotApplied" ||
                          next === "AcceptDuplicateRisk"
                        ) {
                          setInvestigation(next)
                        }
                      }}
                    >
                      <option value="Unconfirmed">Investigation incomplete</option>
                      {recordedFailure && (
                        <option value="KnownFailure">Recorded known failure (server verifies)</option>
                      )}
                      {detail.job.state === "Isolated" && (
                        <option value="ConfirmedNotApplied">Investigated: effects not applied</option>
                      )}
                      <option value="AcceptDuplicateRisk">Investigated: accept duplicate risk</option>
                    </select>
                  </Field>
                  {investigation === "AcceptDuplicateRisk" && (
                    <span {...stylex.props(styles.explanation)}>
                      The original outcome will stay unknown. A successful successor will not close this
                      problem automatically.
                    </span>
                  )}
                  {(investigation === "ConfirmedNotApplied" || investigation === "AcceptDuplicateRisk") && (
                    <Field label="Investigation reason">
                      <textarea
                        value={investigationReason}
                        disabled={sealing}
                        maxLength={512}
                        onChange={(event) => setInvestigationReason(event.target.value)}
                      />
                    </Field>
                  )}
                  <Field label="I confirm possible duplicate effects">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      disabled={sealing}
                      onChange={(event) => setConfirmed(event.target.checked)}
                    />
                  </Field>
                </>
              )}
              {action === "manual-close" && detail.problem?.outcomeKnowledge === "Unknown" && (
                <Field label="I acknowledge unresolved external effects">
                  <input
                    type="checkbox"
                    checked={unknownConfirmed}
                    onChange={(event) => setUnknownConfirmed(event.target.checked)}
                  />
                </Field>
              )}
              <div {...stylex.props(styles.actions)}>
                {synthetic && action === "corrected-redrive" && (
                  <Button
                    onClick={() => {
                      session?.revoke()
                      close()
                    }}
                  >
                    Relock
                  </Button>
                )}
                <Dialog.Close render={<Button />}>Keep current problem</Dialog.Close>
                <Button type="submit" disabled={disabled} variant="primary">
                  {resolving ? "Record resolution" : "Submit repair"}
                </Button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  )
}
