import * as stylex from "@stylexjs/stylex"
import { useId, type MouseEventHandler, type ReactNode } from "react"
import { Icon, type IconName } from "../../../ui/Primitives.js"
import { styles } from "./DetailSection.stylex.js"

export function Heading(props: {
  readonly icon: IconName
  readonly title: string
  readonly children?: ReactNode
}) {
  return (
    <div {...stylex.props(styles.header)}>
      <h2 {...stylex.props(styles.heading)}>
        <span {...stylex.props(styles.symbol)}>
          <Icon name={props.icon} />
        </span>
        {props.title}
      </h2>
      {props.children}
    </div>
  )
}

export function Metrics(props: {
  readonly items: ReadonlyArray<{
    readonly label: string
    readonly value: ReactNode
    readonly limit?: number
  }>
}) {
  return (
    <dl {...stylex.props(styles.metrics)}>
      {props.items.map((item) => (
        <div key={item.label} {...stylex.props(styles.metric)}>
          <dt {...stylex.props(styles.label)}>{item.label}</dt>
          <dd {...stylex.props(styles.number)}>
            {item.value}
            {item.limit !== undefined && <span {...stylex.props(styles.limit)}> / {item.limit}</span>}
          </dd>
        </div>
      ))}
    </dl>
  )
}

export function Actions(props: { readonly children: ReactNode }) {
  return <div {...stylex.props(styles.actions)}>{props.children}</div>
}

export function Action(props: {
  readonly icon: IconName
  readonly title: string
  readonly description: string
  readonly disabled: boolean
  readonly onClick: MouseEventHandler<HTMLButtonElement>
}) {
  const id = useId()

  return (
    <button
      {...stylex.props(styles.action)}
      type="button"
      aria-label={props.title}
      aria-describedby={id}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <Icon name={props.icon} />
      <span {...stylex.props(styles.description)}>
        <strong {...stylex.props(styles.title)}>{props.title}</strong>
        <span id={id} {...stylex.props(styles.caption)}>
          {props.description}
        </span>
      </span>
      <Icon name="chevron" size={15} />
    </button>
  )
}
