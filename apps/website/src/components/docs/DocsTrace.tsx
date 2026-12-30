import * as Array from "effect/Array"
import * as Boolean from "effect/Boolean"
import * as Option from "effect/Option"
import { ArrowRight } from "lucide-react"
import { useEffect, useState } from "react"
import { required } from "../illustrations/Required.ts"
import { LabNode, LabPlayback, type LabIcon } from "./LabUI.tsx"
import "./DocsTrace.css"

export type TraceFrame = {
  readonly label: string
  readonly detail: string
  readonly nodes: readonly [readonly string[], readonly string[], readonly string[]]
  readonly packet?: {
    readonly from: 0 | 1 | 2
    readonly to: 0 | 1 | 2
    readonly label: string
    readonly tone?: "violet" | "amber" | "green"
  }
}
type Scenario = { readonly title: string; readonly frames: readonly TraceFrame[] }
export type Trace = {
  readonly title: string
  readonly nodes: readonly {
    readonly title: string
    readonly icon: LabIcon
    readonly fields: readonly string[]
  }[]
  readonly scenarios: readonly Scenario[]
}

export default function DocsTrace(props: { readonly trace: Trace }) {
  const [selected, select] = useState(0)
  const [step, seek] = useState(0)
  const [playing, play] = useState(false)
  const { frames } = required(props.trace.scenarios[selected], "scenario")
  const frame = required(frames[step], "frame")
  const last = step === frames.length - 1
  const packet = frame.packet

  const edge = Option.match(Option.fromNullishOr(packet), {
    onNone: () => -1,
    onSome: ({ from, to }) => Math.min(from, to)
  })

  useEffect(() => {
    return Boolean.match(playing && !last, {
      onFalse: () => undefined,
      onTrue: () => {
        const next = window.setTimeout(() => seek(step + 1), 1350)

        return () => window.clearTimeout(next)
      }
    })
  }, [playing, last, step, selected])

  return (
    <figure className="wd dt" aria-label={props.trace.title}>
      {props.trace.scenarios.length > 1 && (
        <div className="dt-modes wd-actions" role="group" aria-label="Scenario">
          {Array.map(props.trace.scenarios, (scenario, index) => (
            <button
              key={scenario.title}
              type="button"
              aria-pressed={selected === index}
              onClick={() => {
                select(index)
                seek(0)
                play(false)
              }}
            >
              {scenario.title}
            </button>
          ))}
        </div>
      )}
      <div className="dt-stage">
        {Array.map(props.trace.nodes, (node, index) => {
          const values = required(frame.nodes[index], node.title)

          return (
            <div className="dt-cell" key={node.title}>
              <LabNode
                className="dt-node"
                title={node.title}
                icon={node.icon}
                highlight={Option.fromNullishOr(packet).pipe(
                  Option.filter(({ from, to }) => from === index || to === index),
                  Option.map(({ tone }) => tone ?? ("violet" as const)),
                  Option.getOrUndefined
                )}
              >
                <dl>
                  {Array.map(node.fields, (field, i) => (
                    <div key={field}>
                      <dt>{field}</dt>
                      <dd>{values[i]}</dd>
                    </div>
                  ))}
                </dl>
              </LabNode>
              {index < props.trace.nodes.length - 1 && (
                <div className="dt-edge" aria-hidden="true">
                  <div className="dt-wire" />
                  {edge === index && packet && (
                    <div
                      key={`${selected}-${step}`}
                      className="dt-packet"
                      data-direction={Boolean.match(packet.from < packet.to, {
                        onTrue: () => "out",
                        onFalse: () => "back"
                      })}
                      data-tone={packet.tone ?? "violet"}
                    >
                      <span>{packet.label}</span>
                      <ArrowRight />
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <figcaption className="wd-footer dt-caption">
        <div
          className="dt-reading"
          aria-live={Boolean.match(playing && !last, {
            onTrue: () => "off" as const,
            onFalse: () => "polite" as const
          })}
        >
          <div className="wd-status">
            <span className="dt-counter">
              {step + 1}/{frames.length}
            </span>{" "}
            {frame.label}
          </div>
          <div className="wd-plan">{frame.detail}</div>
        </div>
        <LabPlayback
          playing={playing}
          ended={last}
          atStart={step === 0}
          onToggle={() => {
            Boolean.match(last, { onTrue: () => seek(0), onFalse: () => undefined })

            play(last || !playing)
          }}
          onNext={() => {
            play(false)
            seek(step + 1)
          }}
          onPrevious={() => {
            play(false)
            seek(step - 1)
          }}
          onReset={() => {
            seek(0)
            play(false)
          }}
        />
      </figcaption>
    </figure>
  )
}
