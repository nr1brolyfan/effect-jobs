import * as stylex from "@stylexjs/stylex"
import * as Option from "effect/Option"
import { useId } from "react"
import { styles } from "./DateTime.stylex.ts"
import { formatDateTime } from "./DateTimeFormat.ts"
import * as Popover from "./Popover.tsx"

export interface DateTimeProps {
  readonly value: number | null | undefined
  readonly seconds?: boolean
  readonly compact?: boolean
  readonly label?: string
}

export function DateTime(props: DateTimeProps) {
  const { value, seconds = true, label = "Timestamp" } = props

  const headingId = useId()

  return Option.match(Option.fromUndefinedOr(formatDateTime(value, { seconds })), {
    onNone: () => (
      <span {...stylex.props(styles.absent)}>
        {Option.match(Option.fromNullishOr(value), {
          onNone: () => "Not recorded",
          onSome: () => "Invalid timestamp"
        })}
      </span>
    ),
    onSome: (formatted) => (
      <Popover.Root>
        <Popover.Trigger
          variant="timestamp"
          {...stylex.props(styles.trigger, props.compact && styles.compact)}
          type="button"
          aria-label={`${label}: ${formatted.compact} (${formatted.timeZone}). Show exact local and UTC time`}
        >
          <time dateTime={formatted.iso} {...stylex.props(styles.time)}>
            {Option.fromNullishOr(value).pipe(
              Option.filter(() => props.compact ?? false),
              Option.match({ onSome: (millis) => shortTime.format(millis), onNone: () => formatted.compact })
            )}
          </time>
          <span {...stylex.props(styles.hint)} aria-hidden="true">
            local
          </span>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner sideOffset={8}>
            <Popover.Popup aria-labelledby={headingId}>
              <div {...stylex.props(styles.details)}>
                <h3 {...stylex.props(styles.heading)} id={headingId}>
                  {label}
                </h3>
                <dl {...stylex.props(styles.list)}>
                  <dt {...stylex.props(styles.term)}>Local · {formatted.timeZone}</dt>
                  <dd {...stylex.props(styles.value)}>
                    <time dateTime={formatted.iso}>{formatted.local}</time>
                  </dd>
                  <dt {...stylex.props(styles.term)}>UTC</dt>
                  <dd {...stylex.props(styles.value)}>
                    <time dateTime={formatted.iso}>{formatted.utc}</time>
                  </dd>
                  <dt {...stylex.props(styles.term)}>ISO 8601 · UTC</dt>
                  <dd {...stylex.props(styles.iso)}>{formatted.iso}</dd>
                </dl>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    )
  })
}

const shortTime = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23"
})
