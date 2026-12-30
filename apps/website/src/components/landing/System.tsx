import { RegistryProvider, useAtom } from "@effect/atom-react"
import * as stylex from "@stylexjs/stylex"
import { pipe } from "effect"
import * as Array from "effect/Array"
import * as Bool from "effect/Boolean"
import * as Match from "effect/Match"
import * as MutableRef from "effect/MutableRef"
import * as Option from "effect/Option"
import * as Atom from "effect/reactivity/Atom"
import * as Str from "effect/String"
import { createElement, useEffect, useRef, useState } from "react"
import { useVisibility } from "../illustrations/Playback.ts"
import { registerPlaybackHost } from "../illustrations/PlaybackHost.ts"
import { required } from "../illustrations/Required.ts"
import { styles } from "./LandingStyles.ts"
import { frames, explanations, stateOf, type FrameValue } from "./Storyboard.ts"

registerPlaybackHost("ej-job-system")
interface Props {
  readonly submitSource: string
  readonly handlerSource: string
}
const reports = ["Monthly revenue", "Usage summary", "Invoice export", "Audit archive"]
const playbackAtom = Atom.make({ frame: 0, selected: 0, playing: false })

const classes = (base: string, generated?: string) =>
  Array.join(
    Array.filter([base, generated], (name): name is string => !!name),
    " "
  )

const escapeSource = (source: string) =>
  pipe(source, Str.replaceAll("&", "&amp;"), Str.replaceAll("<", "&lt;"), Str.replaceAll(">", "&gt;"))

function Simulation(props: Props) {
  const root = useRef<HTMLElement>(null)
  const [playback, setPlayback] = useAtom(playbackAtom)

  const environment = useVisibility(
    root,
    () => setPlayback({ frame: 0, selected: 0, playing: false }),
    () => setPlayback((current) => ({ ...current, playing: false }))
  )

  const [announcement, setAnnouncement] = useState("")
  const { frame, selected } = playback
  const values: ReadonlyArray<FrameValue> = required(frames[frame], "report frame")
  const state = stateOf(required(values[selected], "selected report"))

  const region = Bool.match(state === "Queued" || state === "Awaiting request", {
    onTrue: () => "submit",
    onFalse: () => "handler"
  })

  const update = (next: typeof playback) => {
    const report = reports[next.selected]
    const value = frames[next.frame]?.[next.selected]

    Option.match(Option.all([Option.fromUndefinedOr(report), Option.fromUndefinedOr(value)]), {
      onNone: () => undefined,
      onSome: ([title, status]) => {
        setPlayback(next)
        setAnnouncement(`${title}: ${stateOf(status)}. Step ${next.frame + 1} of ${frames.length}.`)
      }
    })
  }

  const select = (index: number) => update({ ...playback, selected: index, playing: false })

  const workerLabel = (worker: number) => {
    const job = Array.findFirstIndex(values, (value) => value === `Running:${worker}`)

    return Option.match(job, { onNone: () => "ready", onSome: (i) => `report 0${i + 1}` })
  }

  const detail = (value: FrameValue, index: number) => {
    return Match.value(stateOf(value)).pipe(
      Match.when(
        "Running",
        () =>
          `Worker ${Number(Str.split(value, ":")[1]) + 1} · attempt ${1 + Number(index === 1 && frame >= 9)}`
      ),
      Match.when("Retrying", () => "Confirmed failure · waiting for stored delay"),
      Match.when("Succeeded", () => "Finalization confirmed"),
      Match.when("Queued", () => "Committed · waiting for a worker"),
      Match.when("Awaiting request", () => "No job submitted yet"),
      Match.exhaustive
    )
  }

  // Observation and one bounded timeout are browser FFI, owned by this React effect.
  const [initialized] = useState(() => MutableRef.make(false))

  useEffect(() => {
    Bool.match(environment.ready && !MutableRef.getAndSet(initialized, true), {
      onFalse: () => undefined,
      onTrue: () => {
        setPlayback((current) => ({ ...current, playing: !environment.reduced }))
      }
    })
  }, [initialized, environment.ready, environment.reduced, setPlayback])

  const running = playback.playing && environment.visible && !environment.reduced

  useEffect(() => {
    return Bool.match(running && frame !== frames.length - 1, {
      onFalse: () => undefined,
      onTrue: () => {
        // oxlint-disable-next-line effecttsgo/global-timers -- React cleanup synchronously cancels the browser playback timeout.
        const timer = setTimeout(
          () =>
            setPlayback((current) => ({
              ...current,
              frame: current.frame + 1,
              playing: current.frame + 1 < frames.length - 1
            })),
          2200
        )

        return () => clearTimeout(timer)
      }
    })
  }, [running, frame, setPlayback])

  return createElement(
    "ej-job-system",
    {
      ref: root,
      className: Array.join(["system", stylex.props(styles.element).className ?? ""], " "),
      "aria-label": "Illustrated report jobs lifecycle",
      "data-playing": String(running)
    },
    <>
      <div className={classes("system-heading", stylex.props(styles.systemHeading).className)}>
        <div>
          <span
            className={classes("tiny-mark", stylex.props(styles.tinyMark).className)}
            aria-hidden="true"
          ></span>
          <strong {...stylex.props(styles.systemHeading2)}>reports</strong>
          <span className={classes("system-subtitle", stylex.props(styles.systemSubtitle).className)}>
            {" "}
            / execution map
          </span>
        </div>
        <span className={classes("simulation", stylex.props(styles.simulation).className)}>
          DETERMINISTIC ILLUSTRATION
        </span>
      </div>
      <div className={classes("system-body", stylex.props(styles.systemBody).className)}>
        <div className={classes("flow-header", stylex.props(styles.flowHeader).className)} aria-hidden="true">
          <span>01 / REQUESTS</span>
          <span>02 / DURABLE QUEUE</span>
          <span>03 / WORKERS × 2</span>
          <span>04 / RESULT</span>
        </div>
        <div className={classes("flow-map", stylex.props(styles.flowMap).className)} aria-hidden="true">
          <div className={classes("request-node", stylex.props(styles.resultNode).className)}>
            API
            <br />
            <small {...stylex.props(styles.flowMap2)}>report requests</small>
          </div>
          <div className={classes("wire", stylex.props(running && styles.packet, styles.wire).className)}>
            <span {...stylex.props(styles.wire2)}>→</span>
          </div>
          <div className={classes("queue-node", stylex.props(styles.resultNode2).className)}>
            <span>PostgreSQL</span>
            <small {...stylex.props(styles.flowMap2)}>reports queue</small>
            <div className={classes("queue-lines", stylex.props(styles.queueLines).className)}>
              <i {...stylex.props(styles.queueLines2)}></i>
              <i {...stylex.props(styles.queueLines2)}></i>
              <i {...stylex.props(styles.queueLines2)}></i>
              <i {...stylex.props(styles.queueLines2)}></i>
            </div>
          </div>
          <div className={classes("wire", stylex.props(running && styles.packet, styles.wire3).className)}>
            <span {...stylex.props(styles.wire2)}>→</span>
          </div>
          <div className={classes("worker-pair", stylex.props(styles.workerPair).className)}>
            <div
              {...stylex.props(styles.resultNode3)}
              data-worker="0"
              data-busy={values.includes("Running:0")}
            >
              W1{" "}
              <span
                {...stylex.props(
                  styles.workerPair2,
                  values.includes("Running:0") && styles.workerPairSelected,
                  running && values.includes("Running:0") && styles.workerPulse
                )}
              >
                {workerLabel(0)}
              </span>
            </div>
            <div
              {...stylex.props(styles.resultNode3)}
              data-worker="1"
              data-busy={values.includes("Running:1")}
            >
              W2{" "}
              <span
                {...stylex.props(
                  styles.workerPair2,
                  values.includes("Running:1") && styles.workerPairSelected,
                  running && values.includes("Running:1") && styles.workerPulse
                )}
              >
                {workerLabel(1)}
              </span>
            </div>
          </div>
          <div className={classes("wire", stylex.props(running && styles.packet, styles.wire).className)}>
            <span {...stylex.props(styles.wire2)}>→</span>
          </div>
          <div className={classes("result-node", stylex.props(styles.resultNode4).className)}>
            ✓<small {...stylex.props(styles.flowMap2)}>Succeeded</small>
          </div>
          <div className={classes("retry-wire", stylex.props(styles.retryWire).className)}>
            ↶ <span {...stylex.props(styles.retryWire2)}>Retrying · wait until available</span>
          </div>
        </div>
        <div className={classes("job-and-code", stylex.props(styles.jobAndCode).className)}>
          <div className={classes("jobs", stylex.props(styles.jobs).className)}>
            <div className={classes("panel-label", stylex.props(styles.panelLabel).className)}>
              <span>SELECT A REPORT</span>
              <span data-capacity>
                {Array.filter(values, (value) => stateOf(value) === "Running").length} / 2 active
              </span>
            </div>
            {Array.map(values, (value, i) => {
              const report = required(reports[i], "report title")
              const jobState = stateOf(value)

              return (
                <button
                  type="button"
                  className={classes(
                    "job",
                    stylex.props(styles.element2, (selected === i) === true && styles.jobSelected).className
                  )}
                  data-job={i}
                  aria-pressed={selected === i}
                  disabled={!environment.ready}
                  key={report}
                  onClick={() => select(i)}
                >
                  <>
                    <span className={classes("job-number", stylex.props(styles.jobNumber).className)}>
                      0{i + 1}
                    </span>
                    <span className={classes("job-title", stylex.props(styles.jobTitle).className)}>
                      {report}
                      <small {...stylex.props(styles.jobTitle2)} data-detail>
                        {detail(value, i)}
                      </small>
                    </span>
                    <span
                      className={classes(
                        "state",
                        stylex.props(
                          styles.state,
                          jobState === "Running" && styles.elementActiveSelected,
                          jobState === "Succeeded" && styles.elementSucceededSelected,
                          jobState === "Retrying" && styles.elementRetryingSelected
                        ).className
                      )}
                      data-state={jobState}
                    >
                      {jobState}
                    </span>
                  </>
                </button>
              )
            })}
          </div>
          <div className={classes("code-panel", stylex.props(styles.codePanel).className)}>
            <div className={classes("panel-label", stylex.props(styles.panelLabel2).className)}>
              <span data-code-title>
                0{selected + 1} / {reports[selected]}
              </span>
              <span>PARTIAL · ReportWorkflow.ts</span>
            </div>
            <pre
              {...stylex.props(styles.element3)}
              tabIndex={0}
              aria-label={`Partial ${region} source for the selected report`}
            >
              <code {...stylex.props(styles.element4)} data-code>
                {Bool.match(region === "submit", {
                  onTrue: () => props.submitSource,
                  onFalse: () => props.handlerSource
                })}
              </code>
            </pre>
            <p {...stylex.props(styles.codePanel2)} data-explanation>
              {explanations[state]}
            </p>
            <a {...stylex.props(styles.element5)} href="/docs#your-first-job">
              Build the checked report workflow →
            </a>
          </div>
        </div>
        <div
          className={classes("playback", stylex.props(styles.playback).className)}
          hidden={!environment.ready}
        >
          <div className={classes("playback-buttons", stylex.props(styles.playbackButtons).className)}>
            <button
              {...stylex.props(styles.element6)}
              type="button"
              data-toggle
              onClick={() => update({ ...playback, playing: !playback.playing })}
              disabled={environment.reduced || frame === frames.length - 1}
            >
              {Bool.match(playback.playing, { onTrue: () => "Pause", onFalse: () => "Play" })}
            </button>
            <button
              {...stylex.props(styles.element6)}
              type="button"
              data-next
              onClick={() =>
                update({
                  ...playback,
                  frame: Math.min(frame + 1, frames.length - 1),
                  playing: false
                })
              }
              disabled={frame === frames.length - 1}
            >
              Next step <span aria-hidden="true">→</span>
            </button>
            <button
              {...stylex.props(styles.element6)}
              type="button"
              data-restart
              onClick={() => update({ ...playback, frame: 0, playing: false })}
            >
              Restart
            </button>
          </div>
          <span data-step>
            Step {frame + 1} / {frames.length}
          </span>
        </div>
        <p
          className={classes("sr-only", stylex.props(styles.srOnly).className)}
          data-announcement
          aria-live="polite"
          aria-atomic="true"
        >
          {announcement}
        </p>
      </div>
      <template
        data-source="submit"
        dangerouslySetInnerHTML={{
          __html: `<code>${escapeSource(props.submitSource)}</code>`
        }}
      />
      <template
        data-source="handler"
        dangerouslySetInnerHTML={{
          __html: `<code>${escapeSource(props.handlerSource)}</code>`
        }}
      />
      <div className={classes("system-footnote", stylex.props(styles.systemFootnote).className)}>
        <span {...stylex.props(styles.systemFootnote2)}>●</span> Four synthetic jobs. Two worker slots. Select
        a report to inspect its current operation.
      </div>
      <p className={classes("no-script", stylex.props(styles.noScript).className)}>
        Queued → Running → Succeeded. A confirmed retry waits in Retrying until due, then can be claimed as
        Running again.
      </p>
    </>
  )
}

export default function System(props: Props) {
  return (
    <RegistryProvider>
      <Simulation {...props} />
    </RegistryProvider>
  )
}
