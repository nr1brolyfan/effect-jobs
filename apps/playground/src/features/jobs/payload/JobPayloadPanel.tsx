import type { JobDetail } from "@effect-jobs/playground-contracts/Jobs"
import type { Document } from "@effect-jobs/playground-contracts/SyntheticCryptoFixture"
import * as stylex from "@stylexjs/stylex"
import { Effect, Exit } from "effect"
import { memo, useLayoutEffect, useRef } from "react"
import { Button, Field, Icon, Panel } from "../../../ui/Primitives.js"
import { styles as primitiveStyles } from "../../../ui/Primitives.stylex.js"
import { Heading } from "../details/DetailSection.js"
import { styles as propertyStyles } from "../details/PropertyGrid.stylex.js"
import { useFormAtom } from "../FormAtoms.js"
import * as BrowserDocumentCrypto from "./BrowserDocumentCrypto.js"
import { styles } from "./JobPayloadPanel.stylex.js"
import { useSyntheticDocumentSession } from "./SyntheticDocumentSession.js"

const highlight = (line: string) => {
  // Static JSON token grammar; React escapes every token, including markup strings.
  const tokens = line.split(
    /("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\btrue\b|\bfalse\b|\bnull\b)/g
  )

  return tokens.map((token, index) =>
    index % 2 === 0 ? (
      token
    ) : (
      <span
        key={index}
        {...stylex.props(
          token.startsWith('"')
            ? tokens[index + 1]?.trimStart().startsWith(":")
              ? styles.key
              : styles.string
            : styles.literal
        )}
      >
        {token}
      </span>
    )
  )
}

// Line numbers are decorative. Text selection and the clipboard retain the
// original indentation and newlines, even when a long JSON string wraps.
const HighlightedJson = memo(function HighlightedJson(props: { readonly value: unknown }) {
  const lines = JSON.stringify(props.value, null, 2).split("\n")

  return lines.map((line, index) => (
    <span key={index} {...stylex.props(styles.line)}>
      <span aria-hidden="true" data-line={index + 1} {...stylex.props(styles.gutter)} />
      <span>
        {highlight(line)}
        {index < lines.length - 1 && "\n"}
      </span>
    </span>
  ))
})

const PayloadContent = (inputProps: { readonly detail: JobDetail; readonly canCopyEncoded: boolean }) => {
  const session = useSyntheticDocumentSession()

  const lockedStatus =
    inputProps.detail.payload._tag === "Unavailable"
      ? "Payload unavailable."
      : inputProps.detail.payload.encryption === "None"
        ? "Encoded payload."
        : "Locked."

  const [plaintext, setPlaintext] = useFormAtom<Document | null>(null)
  const [status, setStatus] = useFormAtom(lockedStatus)
  const [busy, setBusy] = useFormAtom(false)
  const [copyBusy, setCopyBusy] = useFormAtom(false)
  const code = useRef<HTMLInputElement>(null)
  const encryption = useRef<HTMLInputElement>(null)
  const fingerprint = useRef<HTMLInputElement>(null)

  useLayoutEffect(() => {
    if (status !== "Payload copied.") {
      return
    }

    const controller = new AbortController()

    Effect.runFork(
      Effect.sleep("2 seconds").pipe(
        Effect.map(() => setStatus(plaintext ? "Unlocked · verified locally." : lockedStatus))
      ),
      { signal: controller.signal }
    )

    return () => controller.abort()
  }, [status, plaintext, lockedStatus, setStatus])

  const lifetime = useRef({
    revision: 0,
    mounted: true,
    controller: null as AbortController | null
  })

  const clearInputs = () => {
    for (const input of [code.current, encryption.current, fingerprint.current]) {
      if (input) {
        input.value = ""
      }
    }
  }

  const revoke = () => {
    session?.revoke()
    lifetime.current.revision++
    lifetime.current.controller?.abort()
    lifetime.current.controller = null
    setCopyBusy(false)
    clearInputs()
  }

  const relock = () => {
    revoke()
    setPlaintext(null)
    setBusy(false)
    setStatus(lockedStatus)
  }

  useLayoutEffect(() => {
    lifetime.current.mounted = true
    window.addEventListener("pagehide", relock)
    window.addEventListener("popstate", relock)

    return () => {
      lifetime.current.mounted = false
      revoke()
      window.removeEventListener("pagehide", relock)
      window.removeEventListener("popstate", relock)
    }
  }, [])

  const payload = inputProps.detail.payload

  const synthetic =
    payload._tag === "Available" &&
    payload.encryption === "SyntheticDocumentV1" &&
    BrowserDocumentCrypto.isSyntheticCatalog(payload.catalog)

  const compatible =
    payload._tag === "Available" &&
    payload.encryption === "PrivateDocumentV1" &&
    payload.catalog.queue === "playground-private" &&
    payload.catalog.name === "playground.private-data-export" &&
    payload.catalog.version === 1

  useLayoutEffect(() => {
    if (synthetic && session && session.document === null) {
      setPlaintext(null)
      setStatus(lockedStatus)
    }
  }, [synthetic, session?.document])

  const unlock = () => {
    if (payload._tag !== "Available" || busy || (!synthetic && !compatible)) {
      return
    }

    // Read local input only for this operation. No client or shared Atom receives these values.
    const work = synthetic
      ? BrowserDocumentCrypto.unlockSyntheticDocument(payload.encoded, code.current?.value ?? "")
      : BrowserDocumentCrypto.unlockPrivateDocument(
          payload.encoded,
          encryption.current?.value ?? "",
          fingerprint.current?.value ?? ""
        )

    revoke()
    setPlaintext(null)
    const revision = lifetime.current.revision
    const controller = new AbortController()
    lifetime.current.controller = controller
    setBusy(true)
    setStatus("Verifying…")

    // React event/Web Crypto boundary; cancellation plus revision blocks stale completions.
    void Effect.runPromiseExit(work, { signal: controller.signal }).then((exit) => {
      if (!lifetime.current.mounted || revision !== lifetime.current.revision || controller.signal.aborted) {
        return
      }

      lifetime.current.controller = null
      setBusy(false)

      if (Exit.isSuccess(exit)) {
        if (synthetic) {
          session?.unlock(exit.value)
        }

        setPlaintext(exit.value)
        setStatus("Unlocked · verified locally.")
      } else {
        setPlaintext(null)

        setStatus(
          synthetic ? "Locked · authentication failed. Demo code: 123." : "Locked · authentication failed."
        )
      }
    })
  }

  // Only the allowlisted synthetic fixture may export a locally decrypted document.
  // Real private envelopes keep their existing encoded-only copy policy.
  const displayed =
    payload._tag === "Available" &&
    plaintext !== null &&
    typeof payload.encoded === "object" &&
    payload.encoded !== null &&
    !Array.isArray(payload.encoded)
      ? Object.fromEntries([...Object.entries(payload.encoded), ["document", plaintext]])
      : payload._tag === "Available"
        ? payload.encoded
        : null

  const canCopy = synthetic || inputProps.canCopyEncoded

  const copyPayload = () => {
    if (payload._tag !== "Available" || !canCopy || copyBusy || busy) {
      return
    }

    const revision = lifetime.current.revision
    setCopyBusy(true)
    setStatus("Copying payload…")

    // Explicit browser gesture/Clipboard FFI; no shared Atom, server or storage receives JSON.
    void Effect.runPromiseExit(
      Effect.tryPromise({
        try: () =>
          navigator.clipboard.writeText(JSON.stringify(synthetic ? displayed : payload.encoded, null, 2)),
        catch: () => new BrowserDocumentCrypto.PayloadUnlockError({ reason: "unavailable" })
      })
    ).then((exit) => {
      if (!lifetime.current.mounted || revision !== lifetime.current.revision) {
        return
      }

      setCopyBusy(false)
      setStatus(Exit.isSuccess(exit) ? "Payload copied." : "Clipboard unavailable.")
    })
  }

  return (
    <Panel {...stylex.props(propertyStyles.panel)} aria-label="Job payload">
      <Heading title="Payload" icon="json">
        {payload._tag === "Available" && canCopy && (
          <Button variant="ghost" aria-label="Copy payload" onClick={copyPayload} disabled={copyBusy || busy}>
            {status === "Payload copied." ? (
              <span {...stylex.props(styles.copied)}>
                <Icon name="check" size={16} /> Copied
              </span>
            ) : (
              <>
                <Icon name="copy" size={16} /> {compatible && plaintext ? "Copy encrypted" : "Copy"}
              </>
            )}
          </Button>
        )}
      </Heading>
      {payload._tag === "Unavailable" ? (
        <span
          {...stylex.props(styles.note)}
          aria-label={`Payload unavailable: ${payload.reason.replaceAll("-", " ")}.`}
          title={`Payload unavailable: ${payload.reason.replaceAll("-", " ")}.`}
        >
          —
        </span>
      ) : (
        <>
          <pre
            {...stylex.props(styles.code, plaintext !== null && styles.plaintext)}
            tabIndex={0}
            aria-label={plaintext === null ? "Encoded payload" : "Readable payload"}
            onCopy={plaintext !== null && !synthetic ? (event) => event.preventDefault() : undefined}
            onCut={plaintext !== null && !synthetic ? (event) => event.preventDefault() : undefined}
            draggable={false}
          >
            <HighlightedJson value={displayed} />
          </pre>
          {synthetic || compatible ? (
            <>
              {compatible ? (
                <p {...stylex.props(styles.note)}>PrivateDocumentV1 · local keys required.</p>
              ) : null}
              <form
                {...stylex.props(styles.form, synthetic && styles.unlockRow)}
                autoComplete="off"
                onSubmit={(event) => {
                  event.preventDefault()
                  unlock()
                }}
              >
                {synthetic ? (
                  <label {...stylex.props(styles.codeField)}>
                    <span {...stylex.props(styles.srOnly)}>Demo unlock code</span>
                    <input
                      {...stylex.props(primitiveStyles.control)}
                      placeholder="Demo code: 123"
                      ref={code}
                      type="password"
                      autoComplete="off"
                      maxLength={128}
                    />
                  </label>
                ) : (
                  <>
                    <Field label="Local encryption key (hex)">
                      <input
                        ref={encryption}
                        type="password"
                        autoComplete="off"
                        maxLength={64}
                        spellCheck={false}
                      />
                    </Field>
                    <Field label="Local fingerprint key (hex)">
                      <input
                        ref={fingerprint}
                        type="password"
                        autoComplete="off"
                        maxLength={64}
                        spellCheck={false}
                      />
                    </Field>
                  </>
                )}
                <div {...stylex.props(styles.actions)}>
                  <Button type="submit" disabled={busy}>
                    <Icon name="unlocked" size={16} />
                    Unlock locally
                  </Button>
                  <Button onClick={relock} variant="ghost">
                    <Icon name="locked" size={16} /> Relock
                  </Button>
                </div>
              </form>
            </>
          ) : payload.encryption !== "None" ? (
            <p {...stylex.props(styles.note)}>
              Unlock unavailable: unsupported catalog or encryption format.
            </p>
          ) : null}
        </>
      )}
      {payload._tag === "Available" ? (
        <p
          role="status"
          {...stylex.props(
            status.includes("authentication failed") || status === "Clipboard unavailable."
              ? styles.note
              : styles.srOnly
          )}
        >
          {status}
        </p>
      ) : null}
    </Panel>
  )
}

// Integration must unmount this panel on close/expiry. identityKey includes mode,
// selected detail identity and generation; no plaintext belongs in return context.
export const JobPayloadPanel = (inputProps: {
  readonly detail: JobDetail
  readonly identityKey: string
  readonly allowCopyEncoded?: boolean
}) => {
  const { detail, identityKey, allowCopyEncoded = false } = inputProps

  return (
    <PayloadContent
      key={JSON.stringify([identityKey, detail.sandbox, detail.job.jobId, detail.payload])}
      detail={detail}
      canCopyEncoded={allowCopyEncoded}
    />
  )
}
