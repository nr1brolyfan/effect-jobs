// The Base UI slider follows the shadcn-cssinjs slider (MIT; see apps/playground/src/ui/Primitives.LICENSE).
import { Slider } from "@base-ui/react/slider"
import * as Boolean from "effect/Boolean"
import * as Match from "effect/Match"
import { ArrowLeft, ArrowRight, Bot, Database, Mail, Pause, Play, RotateCcw, Send } from "lucide-react"
import type { ReactNode } from "react"
import "./LabUI.css"

const icons = { database: Database, worker: Bot, producer: Send, provider: Mail }
export type LabIcon = keyof typeof icons

export function LabNode(props: {
  readonly title: string
  readonly label?: string
  readonly meta?: ReactNode
  readonly icon: LabIcon
  readonly className?: string
  readonly highlight?: "amber" | "violet" | "green" | undefined
  readonly active?: boolean
  readonly children: ReactNode
}) {
  const Icon = icons[props.icon]
  const extraClass = props.className ?? ""

  return (
    <section
      className={Boolean.match(extraClass !== "", {
        onTrue: () => `wd-node ${extraClass}`,
        onFalse: () => "wd-node"
      })}
      aria-label={props.label ?? props.title}
      data-icon={props.icon}
      data-highlight={props.highlight}
      data-active={props.active}
    >
      <header>
        <Icon aria-hidden="true" />
        <strong>{props.title}</strong>
        {props.meta}
      </header>
      {props.children}
    </section>
  )
}

export function LabSlider(props: {
  readonly label: string
  readonly min?: number
  readonly max: number
  readonly step?: number
  readonly value: number
  readonly format?: (value: number) => string
  readonly onChange: (value: number) => void
}) {
  return (
    <div className="wd-setting">
      <div className="wd-setting-title" aria-hidden="true">
        <span>{props.label}</span>
        <b>{(props.format ?? String)(props.value)}</b>
      </div>
      <Slider.Root
        value={props.value}
        min={props.min ?? 1}
        max={props.max}
        step={props.step ?? 1}
        onValueChange={props.onChange}
      >
        <Slider.Control className="wd-control">
          <Slider.Track className="wd-track">
            <Slider.Indicator className="wd-fill" />
          </Slider.Track>
          <Slider.Thumb
            className="wd-thumb"
            getAriaLabel={() => props.label}
            getAriaValueText={(_, current) => (props.format ?? String)(current)}
          />
        </Slider.Control>
      </Slider.Root>
    </div>
  )
}

export function LabPlayback(props: {
  readonly playing: boolean
  readonly ended: boolean
  readonly atStart?: boolean
  readonly onToggle: () => void
  readonly onNext: () => void
  readonly onPrevious?: () => void
  readonly onReset: () => void
}) {
  const active = props.playing && !props.ended

  return (
    <div className="wd-actions" role="group" aria-label="Playback">
      {props.onPrevious && (
        <button type="button" disabled={props.atStart} aria-label="Previous event" onClick={props.onPrevious}>
          <ArrowLeft aria-hidden="true" />
        </button>
      )}
      <button type="button" className="wd-primary" onClick={props.onToggle}>
        {Boolean.match(active, {
          onTrue: () => <Pause aria-hidden="true" />,
          onFalse: () => <Play aria-hidden="true" />
        })}
        {Match.value(props).pipe(
          Match.when({ ended: true }, () => "Replay"),
          Match.when({ playing: true }, () => "Pause"),
          Match.orElse(() => "Play")
        )}
      </button>
      <button type="button" disabled={props.ended} onClick={props.onNext}>
        Step <ArrowRight aria-hidden="true" />
      </button>
      <button type="button" aria-label="Reset playback" onClick={props.onReset}>
        <RotateCcw aria-hidden="true" />
      </button>
    </div>
  )
}
