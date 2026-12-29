import { RegistryProvider, useAtom } from "@effect/atom-react"
/* oxlint-disable effecttsgo/unstable-api-usage -- Owner-selected Effect 4.0.5 Atom/React API. */
import * as stylex from "@stylexjs/stylex"
import { Match } from "effect"
import * as Atom from "effect/reactivity/Atom"
import { createElement, useEffect, useRef, useState } from "react"
import { useVisibility } from "../illustrations/Playback.js"
import { registerPlaybackHost } from "../illustrations/PlaybackHost.js"
import { required } from "../illustrations/Required.js"
import { styles } from "./LandingStyles.js"
import { frames, explanations, stateOf, type FrameValue } from "./Storyboard.js"

registerPlaybackHost("ej-job-system")
interface Props {
  readonly submitSource: string
  readonly handlerSource: string
}
const reports = ["Monthly revenue", "Usage summary", "Invoice export", "Audit archive"]
const playbackAtom = Atom.make({ frame: 0, selected: 0, playing: false })

const escapeSource = (source: string) =>
  source.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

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
  const region = state === "Queued" || state === "Awaiting request" ? "submit" : "handler"

  const update = (next: typeof playback) => {
    const report = reports[next.selected]
    const value = frames[next.frame]?.[next.selected]

    if (report === undefined || value === undefined) {
      return
    }

    setPlayback(next)
    setAnnouncement(`${report}: ${stateOf(value)}. Step ${next.frame + 1} of ${frames.length}.`)
  }

  const select = (index: number) => update({ ...playback, selected: index, playing: false })

  const workerLabel = (worker: number) => {
    const job = values.findIndex((value) => value === `Running:${worker}`)

    return job < 0 ? "ready" : `report 0${job + 1}`
  }

  const detail = (value: FrameValue, index: number) => {
    return Match.value(stateOf(value)).pipe(
      Match.when(
        "Running",
        () => `Worker ${Number(value.split(":")[1]) + 1} · attempt ${index === 1 && frame >= 9 ? 2 : 1}`
      ),
      Match.when("Retrying", () => "Confirmed failure · waiting for stored delay"),
      Match.when("Succeeded", () => "Finalization confirmed"),
      Match.when("Queued", () => "Committed · waiting for a worker"),
      Match.when("Awaiting request", () => "No job submitted yet"),
      Match.exhaustive
    )
  }

  // Observation and one bounded timeout are browser FFI, owned by this React effect.
  const initialized = useRef(false)

  useEffect(() => {
    if (!environment.ready || initialized.current) {
      return
    }

    initialized.current = true
    setPlayback((current) => ({ ...current, playing: !environment.reduced }))
  }, [environment.ready, environment.reduced, setPlayback])

  const running = playback.playing && environment.visible && !environment.reduced

  useEffect(() => {
    if (!running || frame === frames.length - 1) {
      return
    }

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
  }, [running, frame, setPlayback])

  return createElement(
    "ej-job-system",
    {
      ref: root,
      className: ["system", stylex.props(styles.element).className].join(" "),
      "aria-label": "Illustrated report jobs lifecycle",
      "data-playing": String(running)
    },
    <>
      <div
        className={["system-heading", stylex.props(styles.systemHeading).className].filter(Boolean).join(" ")}
      >
        <div>
          <span
            className={["tiny-mark", stylex.props(styles.tinyMark).className].filter(Boolean).join(" ")}
            aria-hidden="true"
          ></span>
          <strong {...stylex.props(styles.systemHeading2)}>reports</strong>
          <span
            className={["system-subtitle", stylex.props(styles.systemSubtitle).className]
              .filter(Boolean)
              .join(" ")}
          >
            {" "}
            / execution map
          </span>
        </div>
        <span className={["simulation", stylex.props(styles.simulation).className].filter(Boolean).join(" ")}>
          DETERMINISTIC ILLUSTRATION
        </span>
      </div>
      <div className={["system-body", stylex.props(styles.systemBody).className].filter(Boolean).join(" ")}>
        <div
          className={["flow-header", stylex.props(styles.flowHeader).className].filter(Boolean).join(" ")}
          aria-hidden="true"
        >
          <span>01 / REQUESTS</span>
          <span>02 / DURABLE QUEUE</span>
          <span>03 / WORKERS × 2</span>
          <span>04 / RESULT</span>
        </div>
        <div
          className={["flow-map", stylex.props(styles.flowMap).className].filter(Boolean).join(" ")}
          aria-hidden="true"
        >
          <div
            className={["request-node", stylex.props(styles.resultNode).className].filter(Boolean).join(" ")}
          >
            API
            <br />
            <small {...stylex.props(styles.flowMap2)}>report requests</small>
          </div>
          <div
            className={["wire", stylex.props(running && styles.packet, styles.wire).className]
              .filter(Boolean)
              .join(" ")}
          >
            <span {...stylex.props(styles.wire2)}>→</span>
          </div>
          <div
            className={["queue-node", stylex.props(styles.resultNode2).className].filter(Boolean).join(" ")}
          >
            <span>PostgreSQL</span>
            <small {...stylex.props(styles.flowMap2)}>reports queue</small>
            <div
              className={["queue-lines", stylex.props(styles.queueLines).className].filter(Boolean).join(" ")}
            >
              <i {...stylex.props(styles.queueLines2)}></i>
              <i {...stylex.props(styles.queueLines2)}></i>
              <i {...stylex.props(styles.queueLines2)}></i>
              <i {...stylex.props(styles.queueLines2)}></i>
            </div>
          </div>
          <div
            className={["wire", stylex.props(running && styles.packet, styles.wire3).className]
              .filter(Boolean)
              .join(" ")}
          >
            <span {...stylex.props(styles.wire2)}>→</span>
          </div>
          <div
            className={["worker-pair", stylex.props(styles.workerPair).className].filter(Boolean).join(" ")}
          >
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
          <div
            className={["wire", stylex.props(running && styles.packet, styles.wire).className]
              .filter(Boolean)
              .join(" ")}
          >
            <span {...stylex.props(styles.wire2)}>→</span>
          </div>
          <div
            className={["result-node", stylex.props(styles.resultNode4).className].filter(Boolean).join(" ")}
          >
            ✓<small {...stylex.props(styles.flowMap2)}>Succeeded</small>
          </div>
          <div className={["retry-wire", stylex.props(styles.retryWire).className].filter(Boolean).join(" ")}>
            ↶ <span {...stylex.props(styles.retryWire2)}>Retrying · wait until available</span>
          </div>
        </div>
        <div
          className={["job-and-code", stylex.props(styles.jobAndCode).className].filter(Boolean).join(" ")}
        >
          <div className={["jobs", stylex.props(styles.jobs).className].filter(Boolean).join(" ")}>
            <div
              className={["panel-label", stylex.props(styles.panelLabel).className].filter(Boolean).join(" ")}
            >
              <span>SELECT A REPORT</span>
              <span data-capacity>
                {values.filter((value) => stateOf(value) === "Running").length} / 2 active
              </span>
            </div>
            {values.map((value, i) => {
              const report = required(reports[i], "report title")
              const jobState = stateOf(value)

              return (
                <button
                  type="button"
                  className={[
                    "job",
                    stylex.props(styles.element2, (selected === i) === true && styles.jobSelected).className
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  data-job={i}
                  aria-pressed={selected === i}
                  disabled={!environment.ready}
                  key={report}
                  onClick={() => select(i)}
                >
                  <>
                    <span
                      className={["job-number", stylex.props(styles.jobNumber).className]
                        .filter(Boolean)
                        .join(" ")}
                    >
                      0{i + 1}
                    </span>
                    <span
                      className={["job-title", stylex.props(styles.jobTitle).className]
                        .filter(Boolean)
                        .join(" ")}
                    >
                      {report}
                      <small {...stylex.props(styles.jobTitle2)} data-detail>
                        {detail(value, i)}
                      </small>
                    </span>
                    <span
                      className={[
                        "state",
                        stylex.props(
                          styles.state,
                          jobState === "Running" && styles.elementActiveSelected,
                          jobState === "Succeeded" && styles.elementSucceededSelected,
                          jobState === "Retrying" && styles.elementRetryingSelected
                        ).className
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      data-state={jobState}
                    >
                      {jobState}
                    </span>
                  </>
                </button>
              )
            })}
          </div>
          <div className={["code-panel", stylex.props(styles.codePanel).className].filter(Boolean).join(" ")}>
            <div
              className={["panel-label", stylex.props(styles.panelLabel2).className]
                .filter(Boolean)
                .join(" ")}
            >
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
                {region === "submit" ? props.submitSource : props.handlerSource}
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
          className={["playback", stylex.props(styles.playback).className].filter(Boolean).join(" ")}
          hidden={!environment.ready}
        >
          <div
            className={["playback-buttons", stylex.props(styles.playbackButtons).className]
              .filter(Boolean)
              .join(" ")}
          >
            <button
              {...stylex.props(styles.element6)}
              type="button"
              data-toggle
              onClick={() => update({ ...playback, playing: !playback.playing })}
              disabled={environment.reduced || frame === frames.length - 1}
            >
              {playback.playing ? "Pause" : "Play"}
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
          className={["sr-only", stylex.props(styles.srOnly).className].filter(Boolean).join(" ")}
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
      <div
        className={["system-footnote", stylex.props(styles.systemFootnote).className]
          .filter(Boolean)
          .join(" ")}
      >
        <span {...stylex.props(styles.systemFootnote2)}>●</span> Four synthetic jobs. Two worker slots. Select
        a report to inspect its current operation.
      </div>
      <p className={["no-script", stylex.props(styles.noScript).className].filter(Boolean).join(" ")}>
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
