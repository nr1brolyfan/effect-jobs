import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import { Clock3 } from "lucide-react"
import { useState, type CSSProperties } from "react"
import { LabNode, LabSlider } from "./LabUI.tsx"
import "./LeaseBudgetVisual.css"

const initial = { heartbeat: 2000, lease: 3000, reserve: 700, elapsed: 100 }

const fields = [
  { name: "heartbeat", label: "Heartbeat interval", min: 500, max: 4000 },
  { name: "lease", label: "Lease duration", min: 500, max: 6000 },
  { name: "reserve", label: "Storage latency", min: 100, max: 2000 },
  { name: "elapsed", label: "Scheduling delay", min: 0, max: 3000 }
] as const

const ms = (value: number) => `${value} ms`

export default function LeaseBudgetVisual() {
  const [values, setValues] = useState(initial)
  const { heartbeat, lease, reserve, elapsed } = values
  const remaining = lease - elapsed
  const headroom = remaining - heartbeat - reserve
  const compatible = lease > heartbeat
  const usable = compatible && headroom > 0

  const timing = Boolean.match(usable, {
    onTrue: () => ({ tone: "green", label: "Before expiry" }),
    onFalse: () => ({ tone: "amber", label: "At or after expiry" })
  })

  const scale = Math.max(lease, elapsed + heartbeat + reserve)
  const width = (duration: number) => `${(duration / scale) * 100}%`
  const timeline: CSSProperties & { "--lb-expiry": string } = { "--lb-expiry": width(lease) }

  const { decision, plan } = Match.value({ compatible, remaining, headroom }).pipe(
    Match.when({ compatible: false }, () => ({
      decision: "Heartbeat interval too long",
      plan: "Choose a shorter heartbeat interval."
    })),
    Match.when({ remaining: (value: number) => value <= 0 }, () => ({
      decision: "Lease expired",
      plan: "Recovery can start during the scheduling delay."
    })),
    Match.when({ headroom: 0 }, () => ({
      decision: "Renewal can race with recovery",
      plan: "Recovery becomes possible exactly at expiry."
    })),
    Match.when({ headroom: (value: number) => value < 0 }, () => ({
      decision: "Renewal can race with recovery",
      plan: `Missing ${ms(-headroom)} of headroom before expiry.`
    })),
    Match.orElse(() => ({ decision: "Renewal arrives in time", plan: `${ms(headroom)} before expiry.` }))
  )

  return (
    <figure className="wd lb" aria-label="First heartbeat simulator">
      <div className="wd-settings" role="group" aria-label="Timing settings">
        {Array.map(fields, (field) => (
          <LabSlider
            key={field.name}
            label={field.label}
            min={field.min}
            max={field.max}
            step={100}
            value={values[field.name]}
            format={ms}
            onChange={(value) => setValues((previous) => ({ ...previous, [field.name]: value }))}
          />
        ))}
      </div>
      <div className="lb-nodes">
        <LabNode title="PostgreSQL" icon="database" label="PostgreSQL lease">
          <dl>
            <div>
              <dt>Lease expires at</dt>
              <dd>{ms(lease)}</dd>
            </div>
            <div>
              <dt>Lease after delay alone</dt>
              <dd>{ms(Math.max(0, remaining))}</dd>
            </div>
          </dl>
        </LabNode>
        <div className="lb-bridge" aria-hidden="true">
          <span>Claim</span>
        </div>
        <LabNode title="Worker" icon="worker" label="Worker decision">
          <dl>
            <div>
              <dt>Heartbeat + latency</dt>
              <dd>{ms(heartbeat + reserve)}</dd>
            </div>
            <div>
              <dt>Renewal timing</dt>
              <dd data-tone={timing.tone}>{timing.label}</dd>
            </div>
          </dl>
        </LabNode>
      </div>
      <div className="lb-timeline" aria-hidden="true" style={timeline}>
        <div className="lb-axis">
          <span>Claim · 0 ms</span>
          <span>{ms(scale)}</span>
        </div>
        <div className="lb-lanes">
          <div className="lb-lane">
            <span className="lb-lease" style={{ width: width(lease) }} />
          </div>
          <div className="lb-lane">
            <span className="lb-elapsed" style={{ width: width(elapsed) }} />
            <span className="lb-attempt" style={{ width: width(heartbeat) }} />
            <span className="lb-response" style={{ width: width(reserve) }} />
          </div>
        </div>
        <div className="wd-legend">
          <span>
            <i className="lb-lease" /> Lease
          </span>
          <span>
            <i className="lb-elapsed" /> Delay
          </span>
          <span>
            <i className="lb-attempt" /> Heartbeat
          </span>
          <span>
            <i className="lb-response" /> Storage latency
          </span>
        </div>
      </div>
      <figcaption className="wd-footer">
        <div role="status">
          <div className="wd-status" data-tone={timing.tone}>
            {decision}
          </div>
          <div className="wd-plan">{plan}</div>
        </div>
        <div className="lb-clock">
          <Clock3 aria-hidden="true" /> Arrival at {ms(elapsed + heartbeat + reserve)}
        </div>
      </figcaption>
    </figure>
  )
}
