import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import * as Option from "effect/Option"
import { ArrowRight } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { LabNode, LabPlayback, LabSlider } from "./LabUI.tsx"
import { drainTrace, initialLimits, jobLabel, type Limits } from "./WorkerDrainTrace.ts"
import "./WorkerDrainVisual.css"

const phases = { claim: "Claimed", run: "Running", finalize: "Finalizing" }

const fields = [
  { name: "capacity", label: "Capacity", max: 8 },
  { name: "limit", label: "Limit per drain", max: 16 },
  { name: "workers", label: "Workers", max: 3 }
] as const

export default function WorkerDrainVisual() {
  const [limits, setLimits] = useState(initialLimits)
  const [step, setStep] = useState(0)
  const [playing, setPlaying] = useState(false)
  const { frames, peak, durationSeconds, jobsPerMinute } = useMemo(() => drainTrace(limits), [limits])
  const current = frames[step] ?? frames[0]
  const last = frames.length - 1
  const ended = step === last

  useEffect(() => {
    setPlaying(!window.matchMedia("(prefers-reduced-motion: reduce)").matches)
  }, [])

  useEffect(() => {
    return Boolean.match(playing && !ended, {
      onFalse: () => undefined,
      onTrue: () => {
        const timer = window.setTimeout(
          () => setStep(step + 1),
          Boolean.match(step <= 2, { onTrue: () => 850, onFalse: () => 500 })
        )

        return () => window.clearTimeout(timer)
      }
    })
  }, [ended, playing, step, frames])

  const change = (name: keyof Limits, value: number) => {
    setLimits((previous) => ({ ...previous, [name]: value }))
    setStep(Boolean.match(name === "limit" || name === "workers", { onTrue: () => 1, onFalse: () => 3 }))
    setPlaying(!window.matchMedia("(prefers-reduced-motion: reduce)").matches)
  }

  return (
    <figure className="wd" aria-label="Simulated PostgreSQL worker drain">
      <div className="wd-settings" role="group" aria-label="Drain settings">
        {Array.map(fields, (field) => (
          <LabSlider
            key={field.name}
            label={field.label}
            max={field.max}
            value={limits[field.name]}
            onChange={(value) => change(field.name, value)}
          />
        ))}
      </div>

      <div className="wd-stage" data-workers={limits.workers}>
        <LabNode
          title="PostgreSQL"
          icon="database"
          label="PostgreSQL queue"
          className="wd-db"
          meta={<code>jobs</code>}
        >
          <dl>
            <div>
              <dt>Ready</dt>
              <dd>{current.pending}</dd>
            </div>
            <div>
              <dt>Running</dt>
              <dd data-tone="violet">{current.active}</dd>
            </div>
            <div>
              <dt>Succeeded</dt>
              <dd data-tone="green">{current.completed}</dd>
            </div>
            <div>
              <dt>Expired leases</dt>
              <dd data-tone="amber">{current.expired}</dd>
            </div>
            <div>
              <dt>Recovered this run</dt>
              <dd>{current.recovered}</dd>
            </div>
          </dl>
        </LabNode>

        <div className="wd-workers">
          {Array.map(current.workers, (worker, index) => {
            const running = Array.filter(worker.slots, (job) => job?.phase === "run").length

            const finished =
              (worker.started === limits.limit || ended) && Array.every(worker.slots, (job) => job === null)

            return (
              <div key={index} className="wd-worker-row">
                <div className="wd-link" aria-hidden="true">
                  <div className="wd-wire" />
                  {Array.map(worker.packets, (packet, position) => (
                    <div
                      className="wd-flight"
                      key={`${step}-${packet.kind}-${packet.text}`}
                      data-direction={Boolean.match(packet.kind === "claim" || packet.kind === "recovered", {
                        onTrue: () => "out",
                        onFalse: () => "back"
                      })}
                      data-kind={packet.kind}
                      style={{
                        top: `calc(var(--wd-junction) + ${(position - (worker.packets.length - 1) / 2) * 24}px)`
                      }}
                    >
                      <span>{packet.text}</span>
                      {packet.kind === "claim" && (
                        <small>
                          {packet.ordinal}/{limits.limit}
                        </small>
                      )}
                      <ArrowRight />
                    </div>
                  ))}
                </div>
                <LabNode
                  title={`Worker ${index + 1}`}
                  icon="worker"
                  className="wd-worker"
                  active={running > 0}
                  meta={
                    <span>
                      {Boolean.match(finished, {
                        onTrue: () => "Drain finished",
                        onFalse: () => `${running} running`
                      })}
                    </span>
                  }
                >
                  <div className="wd-worker-body">
                    <div className="wd-slots" aria-label="Execution slots">
                      {Array.map(worker.slots, (job, slot) => {
                        const { title, label } = Option.match(Option.fromNullishOr(job), {
                          onNone: () => ({ title: "Free permit", label: "·" }),
                          onSome: ({ id, phase }) => ({
                            title: `${jobLabel(id)} · ${phases[phase]}`,
                            label: jobLabel(id)
                          })
                        })

                        return (
                          <span key={slot} data-phase={job?.phase ?? "free"} title={title}>
                            {label}
                          </span>
                        )
                      })}
                    </div>
                    <dl>
                      <div>
                        <dt>Started this drain</dt>
                        <dd>
                          {worker.started}
                          <span> / {limits.limit}</span>
                        </dd>
                      </div>
                      <div>
                        <dt>Recovered this drain</dt>
                        <dd>
                          {worker.recovered}
                          <span> / {limits.limit}</span>
                        </dd>
                      </div>
                    </dl>
                  </div>
                </LabNode>
              </div>
            )
          })}
        </div>
      </div>

      <div className="wd-legend" aria-label="Packet legend">
        <span data-tone="amber">
          <i /> Recovery request / result
        </span>
        <span data-tone="violet">
          <i /> Claimed job
        </span>
        <span data-tone="green">
          <i /> Finalize job
        </span>
      </div>

      <div className="wd-stats" role="group" aria-label="Simulated drain statistics">
        <div>
          <strong>{Math.round(jobsPerMinute)}</strong>
          <span>
            jobs/min <small>· simulated</small>
          </span>
        </div>
        <div>
          <strong>{durationSeconds.toFixed(1)} s</strong>
          <span>drain time</span>
        </div>
        <div>
          <strong>{peak}</strong>
          <span>peak running</span>
        </div>
      </div>

      <figcaption className="wd-footer">
        <div>
          <div
            className="wd-status"
            aria-live={Boolean.match(playing && !ended, {
              onTrue: () => "off" as const,
              onFalse: () => "polite" as const
            })}
          >
            {Match.value({ ended, step }).pipe(
              Match.when({ ended: true }, () => `Drain complete · ${current.completed} completed`),
              Match.when({ step: 0 }, () => "Ready to drain"),
              Match.when({ step: 1 }, () => "Recovering expired leases"),
              Match.when({ step: 2 }, () => `${current.recovered} recovered · claims next`),
              Match.orElse(() => `${current.running} running · ${current.completed} completed`)
            )}
          </div>
          <div className="wd-plan">
            {Boolean.match(ended, {
              onTrue: () =>
                Boolean.match(current.pending > 0, {
                  onTrue: () => `${current.pending} ready for the next drain`,
                  onFalse: () => "No ready jobs left"
                }),
              onFalse: () =>
                `This drain: up to ${limits.limit * limits.workers} starts across ${limits.workers} ${Boolean.match(limits.workers === 1, { onTrue: () => "worker", onFalse: () => "workers" })}`
            })}
          </div>
        </div>
        <LabPlayback
          playing={playing}
          ended={ended}
          onToggle={() => {
            Boolean.match(ended, { onTrue: () => setStep(0), onFalse: () => undefined })

            setPlaying(ended || !playing)
          }}
          onNext={() => {
            setPlaying(false)
            setStep(step + 1)
          }}
          onReset={() => {
            setPlaying(false)
            setStep(0)
          }}
        />
      </figcaption>
    </figure>
  )
}
